/**
 * @typedef {{ startedAt: number, title: string }} RecordingSession
 * @typedef {Record<string, RecordingSession>} ActiveSessionsMap
 */

const statusPillEl = /** @type {HTMLDivElement} */ (document.getElementById("status-pill"));
const statusTextEl = /** @type {HTMLSpanElement} */ (document.getElementById("status-text"));
const warningEl = /** @type {HTMLDivElement} */ (document.getElementById("warning"));
const tabTitleEl = /** @type {HTMLDivElement} */ (document.getElementById("tab-title"));
const timerEl = /** @type {HTMLDivElement} */ (document.getElementById("timer"));
const toggleBtnEl = /** @type {HTMLButtonElement} */ (document.getElementById("toggleBtn"));
const activeCountEl = /** @type {HTMLDivElement} */ (document.getElementById("active-count"));
const errorBannerEl = /** @type {HTMLDivElement} */ (document.getElementById("error-banner"));

/** @type {number | null} */
let activeTabId = null;

/** @type {string} */
let activeTabTitle = "";

/** @type {ActiveSessionsMap} */
let activeSessions = {};

/** @type {number | null} */
let timerIntervalId = null;

/** @type {boolean} */
let isBusy = false;

/** @type {boolean} */
let isCheckingDrm = false;

/** @type {string} */
let warningMessage = "";

/**
 * Format elapsed milliseconds since `startedAt` as `MM:SS`.
 * @param {number} startedAt
 * @returns {string}
 */
function formatElapsed(startedAt) {
  const totalSeconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Display or clear an inline runtime error message in the popup.
 * @param {string} message
 */
function setError(message) {
  if (message) {
    errorBannerEl.textContent = message;
    errorBannerEl.classList.add("visible");
  } else {
    errorBannerEl.textContent = "";
    errorBannerEl.classList.remove("visible");
  }
}

/**
 * Stop the live `MM:SS` timer interval if running.
 */
function stopTimerLoop() {
  if (timerIntervalId !== null) {
    window.clearInterval(timerIntervalId);
    timerIntervalId = null;
  }
}

/**
 * Update the timer readout for the active tab's recording session.
 */
function refreshTimerDisplay() {
  if (activeTabId === null) {
    timerEl.textContent = "00:00";
    return;
  }
  const session = activeSessions[String(activeTabId)];
  if (!session) {
    timerEl.textContent = "00:00";
    return;
  }
  timerEl.textContent = formatElapsed(session.startedAt);
}

/**
 * Render the entire popup UI purely from `activeSessions`, preflight warning state, and active tab info.
 */
function render() {
  const totalActive = Object.keys(activeSessions).length;
  const currentSession =
    activeTabId !== null ? activeSessions[String(activeTabId)] : undefined;
  const isRecordingCurrent = Boolean(currentSession);

  if (currentSession?.title) {
    tabTitleEl.textContent = currentSession.title;
  } else if (activeTabTitle) {
    tabTitleEl.textContent = activeTabTitle;
  } else {
    tabTitleEl.textContent = "Unavailable tab";
  }

  if (!isRecordingCurrent && warningMessage) {
    warningEl.textContent = warningMessage;
    warningEl.classList.add("visible");
  } else {
    warningEl.textContent = "";
    warningEl.classList.remove("visible");
  }

  if (isRecordingCurrent) {
    statusPillEl.classList.add("recording");
    statusTextEl.textContent = "Recording";
    toggleBtnEl.classList.add("recording");
    toggleBtnEl.textContent = "Stop Recording";
    refreshTimerDisplay();
    if (timerIntervalId === null) {
      timerIntervalId = window.setInterval(refreshTimerDisplay, 250);
    }
    toggleBtnEl.disabled = isBusy || activeTabId === null;
  } else {
    statusPillEl.classList.remove("recording");
    statusTextEl.textContent = "Idle";
    toggleBtnEl.classList.remove("recording");
    toggleBtnEl.textContent = "Start Recording";
    stopTimerLoop();
    timerEl.textContent = "00:00";
    toggleBtnEl.disabled =
      isBusy || isCheckingDrm || activeTabId === null || Boolean(warningMessage);
  }

  if (totalActive === 0) {
    activeCountEl.textContent = "No active recordings";
  } else if (totalActive === 1) {
    activeCountEl.textContent = "1 tab recording in session";
  } else {
    activeCountEl.textContent = `${totalActive} tabs recording in session`;
  }
}

/**
 * Query `CHECK_DRM` from `background.js` when the current tab is idle.
 * @returns {Promise<void>}
 */
async function runIdleDrmPreflight() {
  if (activeTabId === null || activeSessions[String(activeTabId)]) {
    warningMessage = "";
    render();
    return;
  }

  isCheckingDrm = true;
  render();

  try {
    const check = await chrome.runtime.sendMessage({
      type: "CHECK_DRM",
      tabId: activeTabId,
    });

    if (check?.drmDetected) {
      warningMessage =
        check.reason || "DRM-protected media detected on this tab. Recording is blocked.";
    } else if (check?.restricted) {
      warningMessage =
        check.reason || "Browser internal pages and extension stores cannot be recorded.";
    } else {
      warningMessage = "";
    }
  } catch {
    warningMessage = "";
  } finally {
    isCheckingDrm = false;
    render();
  }
}

/**
 * Toggle recording state for the currently active tab.
 * @returns {Promise<void>}
 */
async function handleToggleClick() {
  if (activeTabId === null || isBusy || isCheckingDrm) {
    return;
  }

  setError("");
  isBusy = true;
  render();

  const isRecordingCurrent = Boolean(activeSessions[String(activeTabId)]);

  try {
    const response = isRecordingCurrent
      ? await chrome.runtime.sendMessage({
          type: "STOP_RECORDING",
          tabId: activeTabId,
        })
      : await chrome.runtime.sendMessage({
          type: "START_RECORDING",
          tabId: activeTabId,
          title: activeTabTitle,
        });

    if (!response || !response.ok) {
      if (response?.drmDetected || response?.restricted) {
        warningMessage =
          response.error || "Recording is disabled on DRM-protected or restricted pages.";
      } else {
        setError(response?.error || "Unable to toggle recording for this tab.");
      }
    } else if (response.fallback) {
      window.close();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setError(message);
  } finally {
    isBusy = false;
    render();
  }
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "session" || !changes.activeSessions) {
    return;
  }
  const wasRecordingCurrent =
    activeTabId !== null && Boolean(activeSessions[String(activeTabId)]);

  activeSessions = /** @type {ActiveSessionsMap} */ (
    changes.activeSessions.newValue ? { ...changes.activeSessions.newValue } : {}
  );

  const isNowRecordingCurrent =
    activeTabId !== null && Boolean(activeSessions[String(activeTabId)]);

  render();

  if (wasRecordingCurrent && !isNowRecordingCurrent) {
    void runIdleDrmPreflight();
  }
});

toggleBtnEl.addEventListener("click", () => {
  void handleToggleClick();
});

window.addEventListener("unload", () => {
  stopTimerLoop();
});

/**
 * Initialize stateless popup state from the active tab, `chrome.storage.session`, and `CHECK_DRM`.
 * @returns {Promise<void>}
 */
async function init() {
  try {
    const [tabs, stored] = await Promise.all([
      chrome.tabs.query({ active: true, currentWindow: true }),
      chrome.storage.session.get("activeSessions"),
    ]);

    const currentTab = tabs[0];
    if (currentTab && typeof currentTab.id === "number") {
      const recorderBase = chrome.runtime.getURL("recorder-page.html");
      if (currentTab.url && currentTab.url.startsWith(recorderBase)) {
        const params = new URL(currentTab.url).searchParams;
        const targetId = Number.parseInt(params.get("tabId") || "", 10);
        activeTabId = Number.isFinite(targetId) ? targetId : currentTab.id;
        activeTabTitle = params.get("title") || currentTab.title || `Tab ${activeTabId}`;
      } else {
        activeTabId = currentTab.id;
        activeTabTitle = currentTab.title || currentTab.url || `Tab ${currentTab.id}`;
      }
    } else {
      activeTabId = null;
      activeTabTitle = "No active tab found";
    }

    activeSessions = /** @type {ActiveSessionsMap} */ (
      stored.activeSessions ? { ...stored.activeSessions } : {}
    );

    render();

    if (activeTabId !== null && !activeSessions[String(activeTabId)]) {
      await runIdleDrmPreflight();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setError(message);
    render();
  }
}

void init();

export {};
