import { isChromiumTabCaptureSupported } from "./capture-adapter.js";

/**
 * @typedef {{ startedAt: number, title: string }} RecordingSession
 * @typedef {Record<string, RecordingSession>} ActiveSessionsMap
 * @typedef {{
 *   url: string,
 *   opfsName?: string,
 *   tabId: number,
 *   sourceContext: "offscreen" | "recorder-page"
 * }} PendingDownloadEntry
 * @typedef {{
 *   ok: boolean,
 *   drmDetected: boolean,
 *   restricted: boolean,
 *   reason?: string
 * }} DrmPreflightResult
 */

const OFFSCREEN_PATH = "offscreen.html";
const RECORDER_PAGE_PATH = "recorder-page.html";
const BADGE_COLOR = "#D93025";

const RESTRICTED_HOST_PATTERNS = [
  /^https:\/\/chromewebstore\.google\.com(\/|$)/i,
  /^https:\/\/chrome\.google\.com\/webstore(\/|$)/i,
  /^https:\/\/microsoftedge\.microsoft\.com\/addons(\/|$)/i,
  /^https:\/\/addons\.mozilla\.org(\/|$)/i,
];

/** @type {Promise<void> | null} */
let creatingOffscreen = null;

/** @type {number} */
let pendingStarts = 0;

/** @type {Promise<unknown>} */
let storageMutex = Promise.resolve();

/** @type {Map<number, PendingDownloadEntry>} */
const pendingDownloads = new Map();

/** @type {Map<number, number>} */
const fallbackRecorderTabs = new Map();

/** @type {Set<number>} */
const haltingDrmTabs = new Set();

/** @type {Set<number>} */
const warnedMinimizedWindows = new Set();

/**
 * Determine whether a URL belongs to a restricted browser or extension store origin.
 * @param {string | undefined} url
 * @returns {boolean}
 */
function isRestrictedUrl(url) {
  if (!url || typeof url !== "string") {
    return true;
  }
  if (!/^https?:\/\//i.test(url)) {
    return true;
  }
  return RESTRICTED_HOST_PATTERNS.some((pattern) => pattern.test(url));
}

/**
 * Self-contained frame scanner injected into `MAIN` world via `chrome.scripting.executeScript`
 * to check `window.__tsrDrmDetected` and recursively inspect open Shadow DOMs for `mediaKeys`.
 * @returns {boolean}
 */
function injectedScanFrameForDrm() {
  const win = /** @type {Window & typeof globalThis & { __tsrDrmDetected?: boolean }} */ (
    window
  );
  if (win.__tsrDrmDetected === true) {
    return true;
  }
  if (document.documentElement?.getAttribute("data-tsr-drm") === "true") {
    return true;
  }

  /**
   * @param {Document | ShadowRoot} root
   * @returns {boolean}
   */
  const scanOpenShadowTree = (root) => {
    const mediaElements = root.querySelectorAll("video, audio");
    for (const media of mediaElements) {
      if (/** @type {HTMLMediaElement} */ (media).mediaKeys !== null) {
        return true;
      }
    }
    const allElements = root.querySelectorAll("*");
    for (const el of allElements) {
      if (el.shadowRoot && scanOpenShadowTree(el.shadowRoot)) {
        return true;
      }
    }
    return false;
  };

  return scanOpenShadowTree(document);
}

/**
 * Self-contained mid-session DRM monitor injected into `ISOLATED` world (`allFrames: true`).
 * Listens for `__TSR_DRM_ACTIVE__` from `drm-hook.js`, observes DOM mutations, and polls
 * open Shadow DOM `video.mediaKeys` every 1.5s.
 */
function injectedStartMidSessionDrmMonitor() {
  const win = /** @type {Window & typeof globalThis & { __tsrStopDrmMonitor?: () => void }} */ (
    window
  );
  if (typeof win.__tsrStopDrmMonitor === "function") {
    win.__tsrStopDrmMonitor();
  }

  let triggered = false;

  /**
   * @param {Document | ShadowRoot} root
   * @returns {boolean}
   */
  const hasActiveDrmInTree = (root) => {
    if (document.documentElement?.getAttribute("data-tsr-drm") === "true") {
      return true;
    }
    const mediaElements = root.querySelectorAll("video, audio");
    for (const media of mediaElements) {
      if (/** @type {HTMLMediaElement} */ (media).mediaKeys !== null) {
        return true;
      }
    }
    const allElements = root.querySelectorAll("*");
    for (const el of allElements) {
      if (el.shadowRoot && hasActiveDrmInTree(el.shadowRoot)) {
        return true;
      }
    }
    return false;
  };

  const cleanup = () => {
    window.removeEventListener("__TSR_DRM_ACTIVE__", onDrmEvent);
    observer.disconnect();
    window.clearInterval(intervalId);
    delete win.__tsrStopDrmMonitor;
  };

  const notifyMidSessionDrm = () => {
    if (triggered) {
      return;
    }
    triggered = true;
    cleanup();
    void chrome.runtime
      .sendMessage({ type: "DRM_DETECTED_MID_SESSION" })
      .catch(() => {});
  };

  const onDrmEvent = () => {
    notifyMidSessionDrm();
  };

  const evaluateDom = () => {
    if (!triggered && hasActiveDrmInTree(document)) {
      notifyMidSessionDrm();
    }
  };

  const observer = new MutationObserver(() => {
    evaluateDom();
  });

  window.addEventListener("__TSR_DRM_ACTIVE__", onDrmEvent);

  const rootTarget = document.documentElement || document;
  observer.observe(rootTarget, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-tsr-drm"],
  });

  const intervalId = window.setInterval(evaluateDom, 1500);

  win.__tsrStopDrmMonitor = cleanup;
  evaluateDom();
}

/**
 * Self-contained teardown injected into `ISOLATED` world (`allFrames: true`) when capture ends.
 */
function injectedStopMidSessionDrmMonitor() {
  const win = /** @type {Window & typeof globalThis & { __tsrStopDrmMonitor?: () => void }} */ (
    window
  );
  if (typeof win.__tsrStopDrmMonitor === "function") {
    win.__tsrStopDrmMonitor();
  }
}

/**
 * Preflight check a tab across all frames for restricted URLs or active EME/DRM media keys.
 * @param {number} tabId
 * @returns {Promise<DrmPreflightResult>}
 */
async function checkTabForDrm(tabId) {
  /** @type {chrome.tabs.Tab} */
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return {
      ok: true,
      drmDetected: false,
      restricted: true,
      reason: "Unable to access the active tab.",
    };
  }

  if (isRestrictedUrl(tab.url)) {
    return {
      ok: true,
      drmDetected: false,
      restricted: true,
      reason: "Browser internal pages and extension stores cannot be recorded.",
    };
  }

  try {
    /** @type {chrome.scripting.InjectionResult<boolean>[]} */
    let frameResults;
    try {
      frameResults = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: "MAIN",
        func: injectedScanFrameForDrm,
      });
    } catch {
      frameResults = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: injectedScanFrameForDrm,
      });
    }

    const hasDrm = frameResults.some((entry) => entry?.result === true);
    if (hasDrm) {
      return {
        ok: true,
        drmDetected: true,
        restricted: false,
        reason: "DRM-protected media detected on this tab. Recording is blocked.",
      };
    }

    return {
      ok: true,
      drmDetected: false,
      restricted: false,
    };
  } catch {
    return {
      ok: true,
      drmDetected: false,
      restricted: true,
      reason: "This page restricts extension capture and cannot be recorded.",
    };
  }
}

/**
 * Attach mid-session DRM monitors across all frames of `tabId`.
 * @param {number} tabId
 * @returns {Promise<void>}
 */
async function startMidSessionDrmMonitor(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: injectedStartMidSessionDrmMonitor,
    });
  } catch {
    // Ignore frames or pages that navigated away before injection completed.
  }
}

/**
 * Remove mid-session DRM monitors across all frames of `tabId`.
 * @param {number} tabId
 * @returns {Promise<void>}
 */
async function stopMidSessionDrmMonitor(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: injectedStopMidSessionDrmMonitor,
    });
  } catch {
    // Ignore if tab was already closed or navigated to a restricted URL.
  }
}

/**
 * Serialize mutations to `activeSessions` in `chrome.storage.session`.
 * @template T
 * @param {(sessions: ActiveSessionsMap) => Promise<T>} mutator
 * @returns {Promise<T>}
 */
function withActiveSessions(mutator) {
  const next = storageMutex.then(async () => {
    const stored = await chrome.storage.session.get("activeSessions");
    /** @type {ActiveSessionsMap} */
    const sessions = stored.activeSessions ? { ...stored.activeSessions } : {};
    return mutator(sessions);
  });
  storageMutex = next.catch(() => {});
  return next;
}

/**
 * Read current `activeSessions` map without mutating.
 * @returns {Promise<ActiveSessionsMap>}
 */
async function getActiveSessions() {
  const stored = await chrome.storage.session.get("activeSessions");
  return /** @type {ActiveSessionsMap} */ (
    stored.activeSessions ? { ...stored.activeSessions } : {}
  );
}

/**
 * Update the extension toolbar badge with the active recording count.
 * @param {ActiveSessionsMap} sessions
 * @returns {Promise<void>}
 */
async function updateBadge(sessions) {
  const count = Object.keys(sessions).length;
  if (count === 0) {
    warnedMinimizedWindows.clear();
  }
  await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  await chrome.action.setBadgeText({ text: count > 0 ? String(count) : "" });
}

/**
 * Send a browser notification safely without throwing if host notifications are disabled.
 * @param {string} id
 * @param {string} title
 * @param {string} message
 * @returns {Promise<void>}
 */
async function showNotification(id, title, message) {
  try {
    await chrome.notifications.create(id, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title,
      message,
    });
  } catch {
    // Ignore if OS notification service is unavailable.
  }
}

/**
 * Ensure the MV3 offscreen document exists before requesting a tab capture stream ID.
 * Uses a module-level promise lock to prevent concurrent `createDocument` races.
 * @returns {Promise<void>}
 */
async function ensureOffscreen() {
  if (!chrome.offscreen) {
    throw new Error("Offscreen API is unavailable in this browser.");
  }

  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);

  if (chrome.runtime.getContexts) {
    const existingContexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [offscreenUrl],
    });
    if (existingContexts.length > 0) {
      return;
    }
  }

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: [chrome.offscreen.Reason.USER_MEDIA],
    justification:
      "Capture tab audio and video streams via getUserMedia, OPFS streaming, and MediaRecorder.",
  });

  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

/**
 * Check whether any pending downloads still depend on the offscreen document.
 * @returns {boolean}
 */
function hasPendingOffscreenDownloads() {
  for (const entry of pendingDownloads.values()) {
    if (entry.sourceContext === "offscreen") {
      return true;
    }
  }
  return false;
}

/**
 * Close the offscreen document when no recordings or offscreen downloads remain active.
 * @returns {Promise<void>}
 */
async function maybeCloseOffscreen() {
  if (
    !chrome.offscreen ||
    creatingOffscreen ||
    pendingStarts > 0 ||
    hasPendingOffscreenDownloads()
  ) {
    return;
  }
  const sessions = await getActiveSessions();
  if (Object.keys(sessions).length > 0) {
    return;
  }
  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
    });
    if (existing.length === 0) {
      return;
    }
  }
  try {
    await chrome.offscreen.closeDocument();
  } catch {
    // Ignore if already closed or concurrent start occurred.
  }
}

/**
 * Sanitize a tab title into a safe download filename.
 * @param {string | undefined} rawTitle
 * @param {number} tabId
 * @param {string} [extension]
 * @returns {string}
 */
function buildRecordingFilename(rawTitle, tabId, extension = "webm") {
  const safeExt = extension === "mp4" ? "mp4" : "webm";
  const cleanedChars = Array.from(rawTitle || `tab-${tabId}`, (ch) =>
    ch.charCodeAt(0) < 32 ? "_" : ch
  ).join("");
  const base = cleanedChars
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_.]+|[-_.]+$/g, "")
    .slice(0, 60);
  const stem = base || `tab-${tabId}`;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${stem}-${stamp}.${safeExt}`;
}

/**
 * Resolve a tab's human-readable title.
 * @param {number} tabId
 * @param {string | undefined} providedTitle
 * @returns {Promise<string>}
 */
async function resolveTabTitle(tabId, providedTitle) {
  if (providedTitle && providedTitle.trim()) {
    return providedTitle.trim();
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab.title || `Tab ${tabId}`;
  } catch {
    return `Tab ${tabId}`;
  }
}

/**
 * Start recording the specified tab after passing preflight DRM & URL checks.
 * @param {number} tabId
 * @param {string | undefined} providedTitle
 * @returns {Promise<{
 *   ok: boolean,
 *   startedAt?: number,
 *   fallback?: boolean,
 *   recorderTabId?: number,
 *   drmDetected?: boolean,
 *   restricted?: boolean,
 *   error?: string
 * }>}
 */
async function handleStartRecording(tabId, providedTitle) {
  const existing = await getActiveSessions();
  if (existing[String(tabId)]) {
    return { ok: false, error: "This tab is already being recorded." };
  }

  const preflight = await checkTabForDrm(tabId);
  if (preflight.restricted) {
    return {
      ok: false,
      restricted: true,
      error: preflight.reason || "Restricted browser pages cannot be recorded.",
    };
  }
  if (preflight.drmDetected) {
    return {
      ok: false,
      drmDetected: true,
      error:
        preflight.reason || "DRM-protected media detected on this tab. Recording is blocked.",
    };
  }

  const title = await resolveTabTitle(tabId, providedTitle);

  if (!isChromiumTabCaptureSupported()) {
    const query = new URLSearchParams({
      tabId: String(tabId),
      title,
    });
    const recorderUrl = chrome.runtime.getURL(`${RECORDER_PAGE_PATH}?${query.toString()}`);
    const createdTab = await chrome.tabs.create({
      url: recorderUrl,
      active: true,
    });
    if (typeof createdTab.id === "number") {
      fallbackRecorderTabs.set(tabId, createdTab.id);
    }
    return {
      ok: true,
      fallback: true,
      recorderTabId: createdTab.id,
    };
  }

  pendingStarts += 1;
  try {
    await ensureOffscreen();

    const streamId = await chrome.tabCapture.getMediaStreamId({
      targetTabId: tabId,
    });

    if (!streamId) {
      throw new Error(
        chrome.runtime.lastError?.message || "Failed to obtain media stream ID for tab."
      );
    }

    const offscreenResponse = await chrome.runtime.sendMessage({
      target: "offscreen",
      type: "INIT_RECORDER",
      tabId,
      streamId,
      title,
    });

    if (!offscreenResponse || !offscreenResponse.ok) {
      throw new Error(offscreenResponse?.error || "Offscreen recorder failed to initialize.");
    }

    const startedAt =
      typeof offscreenResponse.startedAt === "number"
        ? offscreenResponse.startedAt
        : Date.now();

    await withActiveSessions(async (sessions) => {
      sessions[String(tabId)] = { startedAt, title };
      await chrome.storage.session.set({ activeSessions: sessions });
      await updateBadge(sessions);
    });

    await startMidSessionDrmMonitor(tabId);

    return { ok: true, startedAt };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  } finally {
    pendingStarts -= 1;
  }
}

/**
 * Register a started fallback session from `recorder-page.js` into `chrome.storage.session`.
 * @param {{ tabId: number, title?: string, startedAt?: number }} payload
 * @param {number | undefined} senderTabId
 * @returns {Promise<{ ok: boolean }>}
 */
async function handleRegisterFallbackSession(payload, senderTabId) {
  const { tabId } = payload;
  const startedAt = typeof payload.startedAt === "number" ? payload.startedAt : Date.now();
  const title = await resolveTabTitle(tabId, payload.title);

  if (typeof senderTabId === "number") {
    fallbackRecorderTabs.set(tabId, senderTabId);
  }

  await withActiveSessions(async (sessions) => {
    sessions[String(tabId)] = { startedAt, title };
    await chrome.storage.session.set({ activeSessions: sessions });
    await updateBadge(sessions);
  });

  await startMidSessionDrmMonitor(tabId);

  return { ok: true };
}

/**
 * Stop recording the specified tab across offscreen or fallback capture contexts.
 * @param {number} tabId
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function handleStopRecording(tabId) {
  try {
    void stopMidSessionDrmMonitor(tabId);

    const targetContext = isChromiumTabCaptureSupported() ? "offscreen" : "recorder-page";
    try {
      await chrome.runtime.sendMessage({
        target: targetContext,
        type: "HALT_RECORDER",
        tabId,
      });
    } catch {
      // Recorder context may already be closed if stream ended earlier.
    }

    await withActiveSessions(async (sessions) => {
      if (sessions[String(tabId)]) {
        delete sessions[String(tabId)];
        await chrome.storage.session.set({ activeSessions: sessions });
      }
      await updateBadge(sessions);
    });

    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * Halt capture immediately when DRM activates mid-session so earlier non-DRM footage is saved,
 * and notify the user via `chrome.notifications`.
 * @param {number | undefined} tabId
 * @returns {Promise<{ ok: boolean }>}
 */
async function handleMidSessionDrmDetected(tabId) {
  if (typeof tabId !== "number" || haltingDrmTabs.has(tabId)) {
    return { ok: false };
  }

  const sessions = await getActiveSessions();
  const session = sessions[String(tabId)];
  if (!session) {
    return { ok: false };
  }

  haltingDrmTabs.add(tabId);
  try {
    await handleStopRecording(tabId);
    await showNotification(
      `drm-halt-${tabId}-${Date.now()}`,
      "Recording Stopped — DRM Media Detected",
      `DRM-protected playback started in "${session.title}". Capture was stopped automatically and your earlier non-DRM recording is being saved.`
    );
    return { ok: true };
  } finally {
    haltingDrmTabs.delete(tabId);
  }
}

/**
 * Display a browser notification and clean up session state when `LOW_STORAGE_HALT` fires.
 * @param {{ tabId?: number, title?: string, reason?: string }} payload
 * @returns {Promise<{ ok: boolean }>}
 */
async function handleLowStorageHalt(payload) {
  const tabId = payload.tabId;
  if (typeof tabId === "number") {
    void stopMidSessionDrmMonitor(tabId);
    await withActiveSessions(async (sessions) => {
      if (sessions[String(tabId)]) {
        delete sessions[String(tabId)];
        await chrome.storage.session.set({ activeSessions: sessions });
      }
      await updateBadge(sessions);
    });
  }

  const notificationMessage =
    payload.reason ||
    `Recording for "${payload.title || "current tab"}" stopped cleanly because free disk space fell below 150 MB + 30s headroom.`;

  await showNotification(
    `low-storage-${Date.now()}`,
    "Recording Stopped — Low Disk Space",
    notificationMessage
  );

  return { ok: true };
}

/**
 * Forward `CLEANUP_OPFS` to the owning capture context (`offscreen` or `recorder-page`).
 * @param {"offscreen" | "recorder-page"} sourceContext
 * @param {string} url
 * @param {string | undefined} opfsName
 * @returns {Promise<void>}
 */
async function forwardCleanupOpfs(sourceContext, url, opfsName) {
  try {
    await chrome.runtime.sendMessage({
      target: sourceContext,
      type: "CLEANUP_OPFS",
      url,
      opfsName,
    });
  } catch {
    // Ignore if target context is already closed.
  }
}

/**
 * Trigger file download once `recorder-engine.js` emits `RECORDING_READY`.
 * @param {{
 *   tabId: number,
 *   url: string,
 *   opfsName?: string,
 *   title?: string,
 *   filename?: string,
 *   extension?: string,
 *   sourceContext?: "offscreen" | "recorder-page"
 * }} payload
 * @returns {Promise<{ ok: boolean, downloadId?: number, error?: string }>}
 */
async function handleRecordingReady(payload) {
  const { tabId, url, opfsName, title, filename, extension } = payload;
  const sourceContext =
    payload.sourceContext === "recorder-page" ? "recorder-page" : "offscreen";

  fallbackRecorderTabs.delete(tabId);
  void stopMidSessionDrmMonitor(tabId);

  await withActiveSessions(async (sessions) => {
    if (sessions[String(tabId)]) {
      delete sessions[String(tabId)];
      await chrome.storage.session.set({ activeSessions: sessions });
    }
    await updateBadge(sessions);
  });

  const resolvedFilename =
    filename && filename.trim()
      ? filename.trim()
      : buildRecordingFilename(title, tabId, extension || "webm");

  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename: resolvedFilename,
      saveAs: false,
    });
    pendingDownloads.set(downloadId, {
      url,
      opfsName,
      tabId,
      sourceContext,
    });
    return { ok: true, downloadId };
  } catch (err) {
    await forwardCleanupOpfs(sourceContext, url, opfsName);
    if (sourceContext === "offscreen") {
      await maybeCloseOffscreen();
    }
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * Inspect windows hosting active recordings and warn once per window if minimized.
 * @returns {Promise<void>}
 */
async function checkMinimizedRecordingWindows() {
  const sessions = await getActiveSessions();
  const tabIdStrings = Object.keys(sessions);
  if (tabIdStrings.length === 0) {
    warnedMinimizedWindows.clear();
    return;
  }

  /** @type {Map<number, string>} */
  const activeWindowTitles = new Map();

  for (const idStr of tabIdStrings) {
    const tabId = Number(idStr);
    if (!Number.isFinite(tabId)) {
      continue;
    }
    try {
      const tab = await chrome.tabs.get(tabId);
      if (typeof tab.windowId === "number" && !activeWindowTitles.has(tab.windowId)) {
        activeWindowTitles.set(tab.windowId, sessions[idStr]?.title || tab.title || `Tab ${tabId}`);
      }
    } catch {
      // Tab may have closed concurrently.
    }
  }

  for (const warnedWindowId of Array.from(warnedMinimizedWindows)) {
    if (!activeWindowTitles.has(warnedWindowId)) {
      warnedMinimizedWindows.delete(warnedWindowId);
    }
  }

  for (const [windowId, sessionTitle] of activeWindowTitles.entries()) {
    if (warnedMinimizedWindows.has(windowId)) {
      continue;
    }
    try {
      const win = await chrome.windows.get(windowId);
      if (win.state === "minimized") {
        warnedMinimizedWindows.add(windowId);
        await showNotification(
          `window-minimized-${windowId}-${Date.now()}`,
          "Recording Window Minimized",
          `The window recording "${sessionTitle}" was minimized. Keep the browser window unminimized to prevent frozen or throttled video frames.`
        );
      }
    } catch {
      // Ignore if window was closed concurrently.
    }
  }
}

chrome.downloads.onChanged.addListener((delta) => {
  const tracked = pendingDownloads.get(delta.id);
  if (!tracked) {
    return;
  }

  const state = delta.state?.current;
  if (state !== "complete" && state !== "interrupted") {
    return;
  }

  pendingDownloads.delete(delta.id);

  void forwardCleanupOpfs(tracked.sourceContext, tracked.url, tracked.opfsName).finally(
    () => {
      if (tracked.sourceContext === "offscreen") {
        void maybeCloseOffscreen();
      }
    }
  );
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  void (async () => {
    const sessions = await getActiveSessions();
    const currentSession = sessions[String(tabId)];
    if (!currentSession) {
      return;
    }

    const candidateUrl = changeInfo.url || tab.url;
    if (candidateUrl && isRestrictedUrl(candidateUrl)) {
      await handleStopRecording(tabId);
      await showNotification(
        `restricted-nav-${tabId}-${Date.now()}`,
        "Recording Stopped — Restricted Page",
        `Recording for "${currentSession.title}" stopped because the tab navigated to a restricted browser page.`
      );
      return;
    }

    const latestTitle =
      typeof changeInfo.title === "string" && changeInfo.title.trim()
        ? changeInfo.title.trim()
        : changeInfo.status === "complete" && tab.title && tab.title.trim()
          ? tab.title.trim()
          : "";

    if (latestTitle && latestTitle !== currentSession.title) {
      await withActiveSessions(async (mutableSessions) => {
        if (mutableSessions[String(tabId)]) {
          mutableSessions[String(tabId)] = {
            ...mutableSessions[String(tabId)],
            title: latestTitle,
          };
          await chrome.storage.session.set({ activeSessions: mutableSessions });
        }
      });
    }

    if (changeInfo.status === "complete") {
      const postLoadCheck = await checkTabForDrm(tabId);
      if (postLoadCheck.drmDetected) {
        await handleMidSessionDrmDetected(tabId);
        return;
      }
      if (postLoadCheck.restricted) {
        await handleStopRecording(tabId);
        return;
      }
      await startMidSessionDrmMonitor(tabId);
    }
  })();
});

chrome.tabs.onRemoved.addListener((closedTabId) => {
  for (const [recordedTabId, recorderPageTabId] of fallbackRecorderTabs.entries()) {
    if (closedTabId === recorderPageTabId) {
      fallbackRecorderTabs.delete(recordedTabId);
      void stopMidSessionDrmMonitor(recordedTabId);
      void withActiveSessions(async (sessions) => {
        if (sessions[String(recordedTabId)]) {
          delete sessions[String(recordedTabId)];
          await chrome.storage.session.set({ activeSessions: sessions });
        }
        await updateBadge(sessions);
      });
      return;
    }
  }

  void getActiveSessions().then((sessions) => {
    if (sessions[String(closedTabId)]) {
      void handleStopRecording(closedTabId);
    }
  });
});

chrome.windows.onFocusChanged.addListener(() => {
  void checkMinimizedRecordingWindows();
});

chrome.runtime.onInstalled.addListener(() => {
  void getActiveSessions().then((sessions) => updateBadge(sessions));
});

chrome.runtime.onStartup.addListener(() => {
  void getActiveSessions().then((sessions) => updateBadge(sessions));
});

void getActiveSessions().then((sessions) => updateBadge(sessions));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    !message ||
    typeof message !== "object" ||
    message.target === "offscreen" ||
    message.target === "recorder-page"
  ) {
    return false;
  }

  if (message.type === "CHECK_DRM") {
    if (typeof message.tabId !== "number") {
      sendResponse({
        ok: false,
        drmDetected: false,
        restricted: true,
        reason: "Invalid tabId for CHECK_DRM.",
      });
      return false;
    }
    void checkTabForDrm(message.tabId).then(sendResponse);
    return true;
  }

  if (message.type === "DRM_DETECTED_MID_SESSION") {
    const tabId = typeof sender.tab?.id === "number" ? sender.tab.id : message.tabId;
    void handleMidSessionDrmDetected(tabId).then(sendResponse);
    return true;
  }

  if (message.type === "START_RECORDING") {
    if (typeof message.tabId !== "number") {
      sendResponse({ ok: false, error: "Invalid tabId for START_RECORDING." });
      return false;
    }
    void handleStartRecording(message.tabId, message.title).then(sendResponse);
    return true;
  }

  if (message.type === "REGISTER_RECORDING_SESSION") {
    if (typeof message.tabId !== "number") {
      sendResponse({ ok: false, error: "Invalid tabId for REGISTER_RECORDING_SESSION." });
      return false;
    }
    void handleRegisterFallbackSession(message, sender.tab?.id).then(sendResponse);
    return true;
  }

  if (message.type === "STOP_RECORDING") {
    if (typeof message.tabId !== "number") {
      sendResponse({ ok: false, error: "Invalid tabId for STOP_RECORDING." });
      return false;
    }
    void handleStopRecording(message.tabId).then(sendResponse);
    return true;
  }

  if (message.type === "LOW_STORAGE_HALT") {
    void handleLowStorageHalt(message).then(sendResponse);
    return true;
  }

  if (message.type === "RECORDING_READY") {
    if (typeof message.tabId !== "number" || typeof message.url !== "string") {
      sendResponse({ ok: false, error: "Invalid payload for RECORDING_READY." });
      return false;
    }
    void handleRecordingReady(message).then(sendResponse);
    return true;
  }

  return false;
});
