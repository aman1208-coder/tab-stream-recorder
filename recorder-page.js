import {
  DEFAULT_VIDEO_BITS_PER_SECOND,
  haltAllRecorders,
  haltRecorder,
  removeOpfsArtifact,
  startRecordingSession,
  sweepOrphanedOpfsFiles,
  togglePauseSession,
} from "./recorder-engine.js";

const statusBadgeEl = /** @type {HTMLDivElement} */ (document.getElementById("status-badge"));
const statusLabelEl = /** @type {HTMLSpanElement} */ (document.getElementById("status-label"));
const targetTitleEl = /** @type {HTMLDivElement} */ (document.getElementById("target-title"));
const timerEl = /** @type {HTMLDivElement} */ (document.getElementById("timer"));
const startBtnEl = /** @type {HTMLButtonElement} */ (document.getElementById("start-btn"));
const stopBtnEl = /** @type {HTMLButtonElement} */ (document.getElementById("stop-btn"));
const hintTextEl = /** @type {HTMLDivElement} */ (document.getElementById("hint-text"));
const errorBoxEl = /** @type {HTMLDivElement} */ (document.getElementById("error-box"));

const params = new URLSearchParams(window.location.search);
const parsedTabId = Number.parseInt(params.get("tabId") || "", 10);

/** @type {number} */
let targetTabId = Number.isFinite(parsedTabId) ? parsedTabId : Date.now();

/** @type {string} */
const targetTitle = params.get("title") || "Display / Tab Stream";

/** @type {number | null} */
let startedAtMs = null;

/** @type {boolean} */
let isPausedState = false;

/** @type {number | null} */
let pausedAtMs = null;

/** @type {number} */
let totalPausedDurationMs = 0;

/** @type {number | null} */
let timerIntervalId = null;

targetTitleEl.textContent = targetTitle;

void sweepOrphanedOpfsFiles();

/**
 * Format active elapsed milliseconds (excluding paused intervals) as `MM:SS`.
 * @returns {string}
 */
function formatActiveElapsed() {
  if (startedAtMs === null) {
    return "00:00";
  }
  const now = Date.now();
  const ongoingPause =
    isPausedState && pausedAtMs !== null ? Math.max(0, now - pausedAtMs) : 0;
  const activeMs = Math.max(0, now - startedAtMs - totalPausedDurationMs - ongoingPause);
  const totalSeconds = Math.floor(activeMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Show or clear an error banner.
 * @param {string} msg
 */
function setError(msg) {
  if (msg) {
    errorBoxEl.textContent = msg;
    errorBoxEl.classList.add("visible");
  } else {
    errorBoxEl.textContent = "";
    errorBoxEl.classList.remove("visible");
  }
}

/**
 * Stop the live timer loop.
 */
function stopTimer() {
  if (timerIntervalId !== null) {
    window.clearInterval(timerIntervalId);
    timerIntervalId = null;
  }
}

/**
 * Update UI state when recording transitions to stopped/finalizing.
 * @param {boolean} haltedForLowStorage
 */
function markRecordingStopped(haltedForLowStorage) {
  stopTimer();
  startedAtMs = null;
  isPausedState = false;
  pausedAtMs = null;
  totalPausedDurationMs = 0;
  statusBadgeEl.classList.remove("recording");
  statusLabelEl.textContent = haltedForLowStorage ? "Low Disk Halt" : "Saving...";
  stopBtnEl.classList.remove("visible");
  startBtnEl.classList.remove("hidden");
  startBtnEl.disabled = false;
  hintTextEl.textContent =
    "Finalizing recording and preparing your download. Keep this tab open until the download completes.";
}

/**
 * Start fallback `getDisplayMedia` capture via `recorder-engine.js`.
 * @returns {Promise<{ ok: boolean, startedAt?: number, error?: string }>}
 */
async function beginFallbackCapture() {
  setError("");
  startBtnEl.disabled = true;

  let videoBitsPerSecond = DEFAULT_VIDEO_BITS_PER_SECOND;
  let includeMic = false;
  try {
    const stored = await chrome.storage.local.get(["videoBitsPerSecond", "includeMic"]);
    if (typeof stored.videoBitsPerSecond === "number" && stored.videoBitsPerSecond > 0) {
      videoBitsPerSecond = stored.videoBitsPerSecond;
    }
    includeMic = Boolean(stored.includeMic);
  } catch {
    // Use defaults if storage lookup fails.
  }

  const result = await startRecordingSession({
    tabId: targetTabId,
    title: targetTitle,
    videoBitsPerSecond,
    includeMic,
    sourceContext: "recorder-page",
    onStopCallback: ({ haltedForLowStorage }) => {
      markRecordingStopped(haltedForLowStorage);
    },
  });

  if (!result.ok) {
    startBtnEl.disabled = false;
    setError(result.error || "Unable to start screen/tab capture.");
    return result;
  }

  startedAtMs = result.startedAt || Date.now();
  isPausedState = false;
  pausedAtMs = null;
  totalPausedDurationMs = 0;
  statusBadgeEl.classList.add("recording");
  statusLabelEl.textContent = "Recording";
  startBtnEl.classList.add("hidden");
  stopBtnEl.classList.add("visible");
  stopBtnEl.disabled = false;
  hintTextEl.textContent =
    "Recording directly to disk via OPFS. Click Stop & Save when finished, or pause/stop from the toolbar popup.";

  const updateClock = () => {
    if (startedAtMs !== null) {
      timerEl.textContent = formatActiveElapsed();
    }
  };
  updateClock();
  stopTimer();
  timerIntervalId = window.setInterval(updateClock, 250);

  void chrome.runtime
    .sendMessage({
      type: "REGISTER_RECORDING_SESSION",
      tabId: targetTabId,
      title: targetTitle,
      startedAt: startedAtMs,
    })
    .catch(() => {});

  return result;
}

startBtnEl.addEventListener("click", () => {
  void beginFallbackCapture();
});

stopBtnEl.addEventListener("click", () => {
  stopBtnEl.disabled = true;
  haltRecorder(targetTabId);
});

window.addEventListener("unload", () => {
  stopTimer();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") {
    return false;
  }

  if (message.target && message.target !== "recorder-page") {
    return false;
  }

  if (message.type === "INIT_RECORDER") {
    if (typeof message.tabId === "number") {
      targetTabId = message.tabId;
    }
    void beginFallbackCapture().then(sendResponse);
    return true;
  }

  if (message.type === "TOGGLE_PAUSE_RECORDING") {
    const pauseId = typeof message.tabId === "number" ? message.tabId : targetTabId;
    const pauseResult = togglePauseSession(pauseId);
    if (pauseResult.ok && pauseId === targetTabId) {
      isPausedState = Boolean(pauseResult.isPaused);
      pausedAtMs = pauseResult.pausedAt ?? null;
      totalPausedDurationMs =
        typeof pauseResult.totalPausedMs === "number" ? pauseResult.totalPausedMs : 0;
      statusLabelEl.textContent = isPausedState ? "Paused" : "Recording";
      timerEl.textContent = formatActiveElapsed();
    }
    sendResponse(pauseResult);
    return false;
  }

  if (message.type === "HALT_RECORDER") {
    const haltId = typeof message.tabId === "number" ? message.tabId : targetTabId;
    sendResponse(haltRecorder(haltId));
    return false;
  }

  if (message.type === "HALT_ALL_RECORDERS") {
    sendResponse(haltAllRecorders());
    return false;
  }

  if (message.type === "CLEANUP_OPFS") {
    void removeOpfsArtifact(message.url, message.opfsName)
      .then(() => {
        if (startedAtMs === null) {
          statusLabelEl.textContent = "Saved";
          hintTextEl.textContent =
            "Recording downloaded and temporary OPFS storage cleaned up. You may close this tab or start another recording.";
        }
        sendResponse({ ok: true });
      })
      .catch((err) => {
        const error = err instanceof Error ? err.message : String(err);
        sendResponse({ ok: false, error });
      });
    return true;
  }

  return false;
});
