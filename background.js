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
 */

const OFFSCREEN_PATH = "offscreen.html";
const RECORDER_PAGE_PATH = "recorder-page.html";
const BADGE_COLOR = "#D93025";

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
  await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  await chrome.action.setBadgeText({ text: count > 0 ? String(count) : "" });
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
 * Start recording the specified tab via Chromium offscreen capture or fallback `recorder-page.html`.
 * @param {number} tabId
 * @param {string | undefined} providedTitle
 * @returns {Promise<{ ok: boolean, startedAt?: number, fallback?: boolean, recorderTabId?: number, error?: string }>}
 */
async function handleStartRecording(tabId, providedTitle) {
  const existing = await getActiveSessions();
  if (existing[String(tabId)]) {
    return { ok: false, error: "This tab is already being recorded." };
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

  return { ok: true };
}

/**
 * Stop recording the specified tab across offscreen or fallback capture contexts.
 * @param {number} tabId
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function handleStopRecording(tabId) {
  try {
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
 * Display a browser notification and clean up session state when `LOW_STORAGE_HALT` fires.
 * @param {{ tabId?: number, title?: string, reason?: string }} payload
 * @returns {Promise<{ ok: boolean }>}
 */
async function handleLowStorageHalt(payload) {
  const tabId = payload.tabId;
  if (typeof tabId === "number") {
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

  try {
    await chrome.notifications.create(`low-storage-${Date.now()}`, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: "Recording Stopped — Low Disk Space",
      message: notificationMessage,
    });
  } catch {
    // Ignore if host OS notification service is unavailable.
  }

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

chrome.tabs.onRemoved.addListener((closedTabId) => {
  for (const [recordedTabId, recorderPageTabId] of fallbackRecorderTabs.entries()) {
    if (closedTabId === recorderPageTabId) {
      fallbackRecorderTabs.delete(recordedTabId);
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
