import { isChromiumTabCaptureSupported } from "./capture-adapter.js";

/**
 * @typedef {{
 *   startedAt: number,
 *   title: string,
 *   isPaused: boolean,
 *   pausedAt: number | null,
 *   totalPausedMs: number
 * }} RecordingSession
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
 * @typedef {{
 *   ok: boolean,
 *   startedAt?: number,
 *   fallback?: boolean,
 *   recorderTabId?: number,
 *   drmDetected?: boolean,
 *   restricted?: boolean,
 *   error?: string
 * }} StartCaptureResult
 */

const OFFSCREEN_PATH = "offscreen.html";
const RECORDER_PAGE_PATH = "recorder-page.html";
const RECORDING_BADGE_COLOR = "#D93025";
const PAUSED_BADGE_COLOR = "#F9AB00";
const FINALIZE_TIMEOUT_MS = 15000;
const DEFAULT_VIDEO_BITS_PER_SECOND = 4_000_000;
const DEFAULT_DOWNLOAD_SUBFOLDER = "TabRecordings";

const WINDOWS_RESERVED_DEVICE_PATTERN = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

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

/** @type {Map<number, ReturnType<typeof setTimeout>>} */
const finalizingTabs = new Map();

/** @type {Map<number, string>} */
const recentStoppedTitles = new Map();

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
 * Sanitize a tab title into an OS-safe filename segment (Windows, macOS, Linux).
 * Strips `<>:"/\|?*` and control characters, collapses underscores, trims edge dots/spaces,
 * and guards against Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`).
 *
 * @param {string | undefined | null} rawTitle
 * @param {number} [maxLength]
 * @returns {string}
 */
export function sanitizeFilenameSegment(rawTitle, maxLength = 60) {
  const source =
    typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim() : "Tab_Recording";

  const withoutControlChars = Array.from(source, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 || code === 127 ? "_" : ch;
  }).join("");

  let cleaned = withoutControlChars
    .replace(/[<>:"/\\|?*]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._\s]+|[._\s]+$/g, "")
    .slice(0, maxLength)
    .replace(/^[._\s]+|[._\s]+$/g, "");

  if (!cleaned) {
    cleaned = "Tab_Recording";
  }

  if (WINDOWS_RESERVED_DEVICE_PATTERN.test(cleaned)) {
    cleaned = `_${cleaned}`.slice(0, maxLength);
  }

  return cleaned;
}

/**
 * Sanitize a user-configured save subfolder relative to the browser's Downloads directory.
 * Strips `..` traversal tokens, leading/trailing dots and slashes, OS-illegal characters,
 * and Windows reserved device names.
 *
 * @param {string | undefined | null} rawFolder
 * @returns {string}
 */
export function sanitizeSubfolderPath(rawFolder) {
  if (typeof rawFolder !== "string" || !rawFolder.trim()) {
    return "";
  }

  const normalized = rawFolder.replace(/\\/g, "/");
  const segments = normalized.split("/");
  /** @type {string[]} */
  const safeSegments = [];

  for (const rawSegment of segments) {
    const trimmed = rawSegment.trim();
    if (!trimmed || trimmed === "." || trimmed === "..") {
      continue;
    }

    const withoutControl = Array.from(trimmed, (ch) => {
      const code = ch.charCodeAt(0);
      return code < 32 || code === 127 ? "_" : ch;
    }).join("");

    let cleaned = withoutControl
      .replace(/\.\.+/g, "_")
      .replace(/[<>:"/\\|?*]+/g, "_")
      .replace(/\s+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^[._\s]+|[._\s]+$/g, "")
      .slice(0, 40)
      .replace(/^[._\s]+|[._\s]+$/g, "");

    if (!cleaned || cleaned === "." || cleaned === "..") {
      continue;
    }

    if (WINDOWS_RESERVED_DEVICE_PATTERN.test(cleaned)) {
      cleaned = `_${cleaned}`.slice(0, 40);
    }

    safeSegments.push(cleaned);
  }

  return safeSegments.join("/");
}

/**
 * Format a local wall-clock `Date` as `YYYY-MM-DD_HH-mm-ss`.
 *
 * @param {Date} [date]
 * @returns {string}
 */
export function formatLocalTimestamp(date = new Date()) {
  /** @param {number} n */
  const pad = (n) => String(n).padStart(2, "0");
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const min = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `${yyyy}-${mm}-${dd}_${hh}-${min}-${ss}`;
}

/**
 * Build a sanitized relative download path `<SaveFolder>/<Sanitized_Title>_<YYYY-MM-DD_HH-mm-ss>.<ext>`.
 *
 * @param {string | undefined | null} tabTitle
 * @param {string | undefined | null} mimeType
 * @param {string | undefined | null} rawSubfolder
 * @returns {string}
 */
export function buildDownloadFilename(tabTitle, mimeType, rawSubfolder) {
  const ext =
    typeof mimeType === "string" && mimeType.toLowerCase().includes("mp4")
      ? "mp4"
      : "webm";
  const safeTitle = sanitizeFilenameSegment(tabTitle, 60);
  const timestamp = formatLocalTimestamp();
  const filename = `${safeTitle}_${timestamp}.${ext}`;
  const safeFolder = sanitizeSubfolderPath(rawSubfolder);
  return safeFolder ? `${safeFolder}/${filename}` : filename;
}

/**
 * Read the user's preferred `videoBitsPerSecond` and `includeMic` settings from `chrome.storage.local`.
 * @returns {Promise<{ videoBitsPerSecond: number, includeMic: boolean }>}
 */
async function getStoredCapturePreferences() {
  try {
    const stored = await chrome.storage.local.get(["videoBitsPerSecond", "includeMic"]);
    const numeric =
      typeof stored.videoBitsPerSecond === "number"
        ? stored.videoBitsPerSecond
        : Number(stored.videoBitsPerSecond);
    const videoBitsPerSecond =
      Number.isFinite(numeric) && numeric > 0
        ? Math.round(numeric)
        : DEFAULT_VIDEO_BITS_PER_SECOND;
    const includeMic = Boolean(stored.includeMic);
    return { videoBitsPerSecond, includeMic };
  } catch {
    return {
      videoBitsPerSecond: DEFAULT_VIDEO_BITS_PER_SECOND,
      includeMic: false,
    };
  }
}

/**
 * Track a tab whose MediaRecorder is flushing final OPFS chunks prior to `RECORDING_READY`
 * so the offscreen document is not closed prematurely during multi-tab stop/start transitions.
 * @param {number} tabId
 */
function markTabFinalizing(tabId) {
  const existing = finalizingTabs.get(tabId);
  if (existing !== undefined) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    finalizingTabs.delete(tabId);
    recentStoppedTitles.delete(tabId);
    void maybeCloseOffscreen();
  }, FINALIZE_TIMEOUT_MS);
  finalizingTabs.set(tabId, timer);
}

/**
 * Clear finalizing guard once `RECORDING_READY` arrives for `tabId`.
 * @param {number} tabId
 */
function clearTabFinalizing(tabId) {
  const existing = finalizingTabs.get(tabId);
  if (existing !== undefined) {
    clearTimeout(existing);
    finalizingTabs.delete(tabId);
  }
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
 * Update the extension toolbar badge count and color (`#F9AB00` amber when paused,
 * `#D93025` red when actively recording).
 *
 * @param {ActiveSessionsMap} activeSessions
 * @returns {Promise<void>}
 */
async function updateBadgeCount(activeSessions) {
  const entries = Object.values(activeSessions);
  const count = entries.length;
  if (count === 0) {
    warnedMinimizedWindows.clear();
  }
  const allPaused = count > 0 && entries.every((entry) => Boolean(entry?.isPaused));
  const color = allPaused ? PAUSED_BADGE_COLOR : RECORDING_BADGE_COLOR;
  await chrome.action.setBadgeBackgroundColor({ color });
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
      "Capture concurrent tab and microphone audio/video streams via getUserMedia, OPFS streaming, and MediaRecorder.",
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
 * Close the offscreen document when no recordings, finalizations, or offscreen downloads remain active.
 * @returns {Promise<void>}
 */
async function maybeCloseOffscreen() {
  if (
    !chrome.offscreen ||
    creatingOffscreen ||
    pendingStarts > 0 ||
    finalizingTabs.size > 0 ||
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
 * Resolve the currently focused tab (unwrapping `recorder-page.html?tabId=...` if focused).
 * @param {chrome.tabs.Tab} [candidateTab]
 * @returns {Promise<{ tabId: number, title: string } | null>}
 */
async function resolveTargetActiveTab(candidateTab) {
  /** @type {chrome.tabs.Tab | undefined} */
  let activeTab = candidateTab;
  if (!activeTab || typeof activeTab.id !== "number") {
    const lastFocused = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    activeTab = lastFocused[0];
  }
  if (!activeTab || typeof activeTab.id !== "number") {
    const currentWin = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTab = currentWin[0];
  }
  if (!activeTab || typeof activeTab.id !== "number") {
    return null;
  }

  const recorderBase = chrome.runtime.getURL(RECORDER_PAGE_PATH);
  if (activeTab.url && activeTab.url.startsWith(recorderBase)) {
    const params = new URL(activeTab.url).searchParams;
    const mappedId = Number.parseInt(params.get("tabId") || "", 10);
    const resolvedId = Number.isFinite(mappedId) ? mappedId : activeTab.id;
    const resolvedTitle = params.get("title") || activeTab.title || `Tab ${resolvedId}`;
    return { tabId: resolvedId, title: resolvedTitle };
  }

  return {
    tabId: activeTab.id,
    title: activeTab.title || activeTab.url || `Tab ${activeTab.id}`,
  };
}

/**
 * Start recording a specific `tabId` after passing preflight DRM & URL checks.
 * @param {number} tabId
 * @param {string} [providedTitle]
 * @param {{ videoBitsPerSecond?: number, includeMic?: boolean }} [explicitPrefs]
 * @returns {Promise<StartCaptureResult>}
 */
async function startCaptureForTab(tabId, providedTitle, explicitPrefs) {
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

  const [title, storedPrefs] = await Promise.all([
    resolveTabTitle(tabId, providedTitle),
    explicitPrefs &&
    typeof explicitPrefs.videoBitsPerSecond === "number" &&
    typeof explicitPrefs.includeMic === "boolean"
      ? Promise.resolve({
          videoBitsPerSecond: explicitPrefs.videoBitsPerSecond,
          includeMic: explicitPrefs.includeMic,
        })
      : getStoredCapturePreferences(),
  ]);

  const { videoBitsPerSecond, includeMic } = storedPrefs;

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
      videoBitsPerSecond,
      includeMic,
    });

    if (!offscreenResponse || !offscreenResponse.ok) {
      throw new Error(offscreenResponse?.error || "Offscreen recorder failed to initialize.");
    }

    const startedAt =
      typeof offscreenResponse.startedAt === "number"
        ? offscreenResponse.startedAt
        : Date.now();

    recentStoppedTitles.delete(tabId);

    await withActiveSessions(async (sessions) => {
      sessions[String(tabId)] = {
        startedAt,
        title,
        isPaused: false,
        pausedAt: null,
        totalPausedMs: 0,
      };
      await chrome.storage.session.set({ activeSessions: sessions });
      await updateBadgeCount(sessions);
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
 * Read `videoBitsPerSecond` and `includeMic` from `chrome.storage.local` and start recording the active tab.
 * @param {chrome.tabs.Tab} [activeTab]
 * @returns {Promise<StartCaptureResult>}
 */
async function startCaptureForActiveTab(activeTab) {
  const [resolved, prefs] = await Promise.all([
    resolveTargetActiveTab(activeTab),
    getStoredCapturePreferences(),
  ]);
  if (!resolved) {
    return {
      ok: false,
      restricted: true,
      error: "No active browser tab found to record.",
    };
  }
  return startCaptureForTab(resolved.tabId, resolved.title, prefs);
}

/**
 * Toggle pause/resume for a specific recording tab, updating `activeSessions` in
 * `chrome.storage.session` and switching the toolbar badge between `#F9AB00` (paused) and `#D93025` (recording).
 *
 * @param {number} tabId
 * @returns {Promise<{
 *   ok: boolean,
 *   isPaused?: boolean,
 *   pausedAt?: number | null,
 *   totalPausedMs?: number,
 *   error?: string
 * }>}
 */
async function togglePauseForTab(tabId) {
  const existingSessions = await getActiveSessions();
  if (!existingSessions[String(tabId)]) {
    return { ok: false, error: "This tab is not currently being recorded." };
  }

  const targetContext = isChromiumTabCaptureSupported() ? "offscreen" : "recorder-page";

  try {
    const response = await chrome.runtime.sendMessage({
      target: targetContext,
      type: "TOGGLE_PAUSE_RECORDING",
      tabId,
    });

    if (!response || !response.ok) {
      return {
        ok: false,
        error: response?.error || "Unable to toggle pause state for recording.",
      };
    }

    const isPaused = Boolean(response.isPaused);
    const pausedAt =
      isPaused && typeof response.pausedAt === "number"
        ? response.pausedAt
        : isPaused
          ? Date.now()
          : null;
    const totalPausedMs =
      typeof response.totalPausedMs === "number" ? response.totalPausedMs : 0;

    await withActiveSessions(async (sessions) => {
      const current = sessions[String(tabId)];
      if (current) {
        sessions[String(tabId)] = {
          ...current,
          isPaused,
          pausedAt,
          totalPausedMs,
        };
        await chrome.storage.session.set({ activeSessions: sessions });
      }
      await updateBadgeCount(sessions);
    });

    return {
      ok: true,
      isPaused,
      pausedAt,
      totalPausedMs,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * Stop recording a specific `tabId` across offscreen or fallback capture contexts.
 * @param {number} tabId
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function stopCaptureForTab(tabId) {
  try {
    void stopMidSessionDrmMonitor(tabId);

    const existing = await getActiveSessions();
    const activeEntry = existing[String(tabId)];
    const isChromium = isChromiumTabCaptureSupported();

    if (activeEntry?.title) {
      recentStoppedTitles.set(tabId, activeEntry.title);
    }

    if (activeEntry && isChromium) {
      markTabFinalizing(tabId);
    }

    const targetContext = isChromium ? "offscreen" : "recorder-page";
    try {
      await chrome.runtime.sendMessage({
        target: targetContext,
        type: "HALT_RECORDER",
        tabId,
      });
    } catch {
      clearTabFinalizing(tabId);
    }

    await withActiveSessions(async (sessions) => {
      if (sessions[String(tabId)]?.title) {
        recentStoppedTitles.set(tabId, sessions[String(tabId)].title);
      }
      if (sessions[String(tabId)]) {
        delete sessions[String(tabId)];
        await chrome.storage.session.set({ activeSessions: sessions });
      }
      await updateBadgeCount(sessions);
    });

    return { ok: true };
  } catch (err) {
    clearTabFinalizing(tabId);
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * Stop and save all currently active tab recordings simultaneously.
 * @returns {Promise<{ ok: boolean, stoppedCount: number, error?: string }>}
 */
async function stopAllCaptures() {
  try {
    const currentSessions = await getActiveSessions();
    const tabIds = Object.keys(currentSessions)
      .map((key) => Number(key))
      .filter((id) => Number.isFinite(id));

    if (tabIds.length === 0) {
      await updateBadgeCount({});
      return { ok: true, stoppedCount: 0 };
    }

    for (const id of tabIds) {
      const entry = currentSessions[String(id)];
      if (entry?.title) {
        recentStoppedTitles.set(id, entry.title);
      }
    }

    await Promise.allSettled(tabIds.map((id) => stopMidSessionDrmMonitor(id)));

    const isChromium = isChromiumTabCaptureSupported();
    if (isChromium) {
      for (const id of tabIds) {
        markTabFinalizing(id);
      }
    }

    const targetContext = isChromium ? "offscreen" : "recorder-page";
    try {
      await chrome.runtime.sendMessage({
        target: targetContext,
        type: "HALT_ALL_RECORDERS",
      });
    } catch {
      for (const id of tabIds) {
        clearTabFinalizing(id);
      }
    }

    await withActiveSessions(async (sessions) => {
      for (const [idKey, session] of Object.entries(sessions)) {
        const numericId = Number(idKey);
        if (Number.isFinite(numericId) && session?.title) {
          recentStoppedTitles.set(numericId, session.title);
        }
      }
      await chrome.storage.session.set({ activeSessions: {} });
      await updateBadgeCount({});
    });

    return { ok: true, stoppedCount: tabIds.length };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, stoppedCount: 0, error: message };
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

  recentStoppedTitles.delete(tabId);

  await withActiveSessions(async (sessions) => {
    sessions[String(tabId)] = {
      startedAt,
      title,
      isPaused: false,
      pausedAt: null,
      totalPausedMs: 0,
    };
    await chrome.storage.session.set({ activeSessions: sessions });
    await updateBadgeCount(sessions);
  });

  await startMidSessionDrmMonitor(tabId);

  return { ok: true };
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
    await stopCaptureForTab(tabId);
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
      if (sessions[String(tabId)]?.title) {
        recentStoppedTitles.set(tabId, sessions[String(tabId)].title);
      }
      if (sessions[String(tabId)]) {
        delete sessions[String(tabId)];
        await chrome.storage.session.set({ activeSessions: sessions });
      }
      await updateBadgeCount(sessions);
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
 * Trigger file download once `recorder-engine.js` emits `RECORDING_READY`,
 * capturing the tab's title before deleting `activeSessions[msg.tabId]` and applying
 * sanitized `<SaveFolder>/<Sanitized_Title>_<YYYY-MM-DD_HH-mm-ss>.<ext>` naming.
 *
 * @param {{
 *   tabId: number,
 *   url: string,
 *   opfsName?: string,
 *   title?: string,
 *   filename?: string,
 *   mimeType?: string,
 *   extension?: string,
 *   sourceContext?: "offscreen" | "recorder-page"
 * }} msg
 * @returns {Promise<{ ok: boolean, downloadId?: number, error?: string }>}
 */
async function handleRecordingReady(msg) {
  const { tabId, url, opfsName, title, filename, mimeType, extension } = msg;
  const sourceContext =
    msg.sourceContext === "recorder-page" ? "recorder-page" : "offscreen";

  clearTabFinalizing(tabId);
  fallbackRecorderTabs.delete(tabId);
  void stopMidSessionDrmMonitor(tabId);

  /** @type {string} */
  let capturedSessionTitle = "";

  await withActiveSessions(async (sessions) => {
    if (sessions[String(tabId)]?.title) {
      capturedSessionTitle = sessions[String(tabId)].title;
    }
    if (sessions[String(tabId)]) {
      delete sessions[String(tabId)];
      await chrome.storage.session.set({ activeSessions: sessions });
    }
    await updateBadgeCount(sessions);
  });

  const cachedStoppedTitle = recentStoppedTitles.get(tabId) || "";
  recentStoppedTitles.delete(tabId);

  const effectiveTitle =
    capturedSessionTitle || cachedStoppedTitle || title || `Tab_${tabId}`;

  let rawSubfolder = DEFAULT_DOWNLOAD_SUBFOLDER;
  try {
    const localPrefs = await chrome.storage.local.get("downloadSubfolder");
    rawSubfolder =
      localPrefs.downloadSubfolder === undefined
        ? DEFAULT_DOWNLOAD_SUBFOLDER
        : String(localPrefs.downloadSubfolder);
  } catch {
    rawSubfolder = DEFAULT_DOWNLOAD_SUBFOLDER;
  }

  const effectiveMimeType =
    mimeType || (extension === "mp4" ? "video/mp4" : "video/webm");

  const resolvedFilename =
    filename && filename.trim()
      ? filename.trim()
      : buildDownloadFilename(effectiveTitle, effectiveMimeType, rawSubfolder);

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

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "toggle-recording") {
    void (async () => {
      const target = await resolveTargetActiveTab(tab);
      if (!target) {
        await showNotification(
          `shortcut-no-tab-${Date.now()}`,
          "Unable to Record Tab",
          "No active browser tab was found."
        );
        return;
      }

      const sessions = await getActiveSessions();
      if (sessions[String(target.tabId)]) {
        await stopCaptureForTab(target.tabId);
        return;
      }

      const result = await startCaptureForActiveTab(tab);
      if (!result.ok) {
        const notifTitle = result.drmDetected
          ? "Recording Blocked — DRM Media Detected"
          : result.restricted
            ? "Recording Blocked — Restricted Page"
            : "Unable to Start Recording";
        await showNotification(
          `shortcut-blocked-${target.tabId}-${Date.now()}`,
          notifTitle,
          result.error || "Recording cannot be started on this tab."
        );
      }
    })();
    return;
  }

  if (command === "pause-recording") {
    void (async () => {
      const target = await resolveTargetActiveTab(tab);
      if (!target) {
        return;
      }
      const sessions = await getActiveSessions();
      if (sessions[String(target.tabId)]) {
        await togglePauseForTab(target.tabId);
      }
    })();
    return;
  }

  if (command === "stop-all-recordings") {
    void stopAllCaptures();
  }
});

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
      await stopCaptureForTab(tabId);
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
        await stopCaptureForTab(tabId);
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
        await updateBadgeCount(sessions);
      });
      return;
    }
  }

  void getActiveSessions().then((sessions) => {
    if (sessions[String(closedTabId)]) {
      void stopCaptureForTab(closedTabId);
    }
  });
});

chrome.windows.onFocusChanged.addListener(() => {
  void checkMinimizedRecordingWindows();
});

chrome.runtime.onInstalled.addListener(() => {
  void getActiveSessions().then((sessions) => updateBadgeCount(sessions));
});

chrome.runtime.onStartup.addListener(() => {
  void getActiveSessions().then((sessions) => updateBadgeCount(sessions));
});

void getActiveSessions().then((sessions) => updateBadgeCount(sessions));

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
    if (typeof message.tabId === "number") {
      void startCaptureForTab(message.tabId, message.title).then(sendResponse);
    } else {
      void startCaptureForActiveTab().then(sendResponse);
    }
    return true;
  }

  if (message.type === "TOGGLE_PAUSE_RECORDING") {
    if (typeof message.tabId !== "number") {
      sendResponse({ ok: false, error: "Invalid tabId for TOGGLE_PAUSE_RECORDING." });
      return false;
    }
    void togglePauseForTab(message.tabId).then(sendResponse);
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
    void stopCaptureForTab(message.tabId).then(sendResponse);
    return true;
  }

  if (message.type === "STOP_ALL_RECORDINGS") {
    void stopAllCaptures().then(sendResponse);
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
