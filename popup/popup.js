/**
 * @typedef {{ startedAt: number, title: string }} RecordingSession
 * @typedef {Record<string, RecordingSession>} ActiveSessionsMap
 */

const TICK_INTERVAL_MS = 500;
const DEFAULT_VIDEO_BITRATE = 4_000_000;
const ALLOWED_BITRATES = new Set([2_000_000, 4_000_000, 8_000_000]);
const DEFAULT_SUBFOLDER = "TabRecordings";

const statusPillEl = /** @type {HTMLDivElement} */ (document.getElementById("status-pill"));
const statusTextEl = /** @type {HTMLSpanElement} */ (document.getElementById("status-text"));
const warningEl = /** @type {HTMLDivElement} */ (document.getElementById("warning"));
const tabTitleEl = /** @type {HTMLDivElement} */ (document.getElementById("tab-title"));
const timerEl = /** @type {HTMLDivElement} */ (document.getElementById("timer"));
const qualitySelectEl = /** @type {HTMLSelectElement} */ (
  document.getElementById("qualitySelect")
);
const subfolderInputEl = /** @type {HTMLInputElement} */ (
  document.getElementById("subfolderInput")
);
const toggleBtnEl = /** @type {HTMLButtonElement} */ (document.getElementById("toggleBtn"));
const activeListSectionEl = /** @type {HTMLElement} */ (
  document.getElementById("activeListSection")
);
const activeListHeadingEl = /** @type {HTMLSpanElement} */ (
  document.getElementById("activeListHeading")
);
const stopAllBtnEl = /** @type {HTMLButtonElement} */ (document.getElementById("stopAllBtn"));
const activeListEl = /** @type {HTMLDivElement} */ (document.getElementById("activeList"));
const errorBannerEl = /** @type {HTMLDivElement} */ (document.getElementById("error-banner"));

/** @type {number | null} */
let activeTabId = null;

/** @type {string} */
let activeTabTitle = "";

/** @type {ActiveSessionsMap} */
let activeSessions = {};

/** @type {number | null} */
let sharedTickIntervalId = null;

/** @type {Array<{ el: HTMLSpanElement, startedAt: number }>} */
let rowTimerTargets = [];

/** @type {boolean} */
let isBusy = false;

/** @type {boolean} */
let isCheckingDrm = false;

/** @type {string} */
let warningMessage = "";

/**
 * Normalize a stored bitrate preference to one of the supported presets.
 * @param {unknown} rawValue
 * @returns {number}
 */
function normalizeBitrate(rawValue) {
  const numeric = typeof rawValue === "number" ? rawValue : Number(rawValue);
  return ALLOWED_BITRATES.has(numeric) ? numeric : DEFAULT_VIDEO_BITRATE;
}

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
 * Stop the shared 500ms timer loop if running.
 */
function stopSharedTickLoop() {
  if (sharedTickIntervalId !== null) {
    window.clearInterval(sharedTickIntervalId);
    sharedTickIntervalId = null;
  }
}

/**
 * Shared 500ms tick updating both the primary tab readout and every row inside `#activeListSection`.
 */
function updateAllTimers() {
  if (activeTabId !== null && activeSessions[String(activeTabId)]) {
    timerEl.textContent = formatElapsed(activeSessions[String(activeTabId)].startedAt);
  } else {
    timerEl.textContent = "00:00";
  }

  for (const target of rowTimerTargets) {
    target.el.textContent = formatElapsed(target.startedAt);
  }
}

/**
 * Focus a recording tab (`chrome.tabs.update`) and bring its parent browser window
 * to the foreground (`chrome.windows.update`) before closing the popup.
 *
 * @param {number} tabId
 * @returns {Promise<void>}
 */
async function focusRecordingTab(tabId) {
  try {
    const updatedTab = await chrome.tabs.update(tabId, { active: true });
    let windowId = updatedTab?.windowId;
    if (typeof windowId !== "number") {
      const queriedTab = await chrome.tabs.get(tabId);
      windowId = queriedTab.windowId;
    }
    if (typeof windowId === "number") {
      await chrome.windows.update(windowId, { focused: true });
    }
    window.close();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setError(message);
  }
}

/**
 * Stop recording a specific tab from the Active Recordings list.
 *
 * @param {number} tabId
 * @param {HTMLButtonElement} buttonEl
 * @returns {Promise<void>}
 */
async function stopSessionFromList(tabId, buttonEl) {
  setError("");
  buttonEl.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "STOP_RECORDING",
      tabId,
    });
    if (!response || !response.ok) {
      buttonEl.disabled = false;
      setError(response?.error || "Unable to stop recording.");
    }
  } catch (err) {
    buttonEl.disabled = false;
    const message = err instanceof Error ? err.message : String(err);
    setError(message);
  }
}

/**
 * Stop all active recordings simultaneously via `STOP_ALL_RECORDINGS`.
 * @returns {Promise<void>}
 */
async function handleStopAllClick() {
  if (isBusy) {
    return;
  }
  setError("");
  stopAllBtnEl.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "STOP_ALL_RECORDINGS",
    });
    if (!response || !response.ok) {
      setError(response?.error || "Unable to stop all recordings.");
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setError(message);
  } finally {
    stopAllBtnEl.disabled = false;
  }
}

/**
 * Render the `#activeListSection` DOM rows safely using `textContent`.
 */
function renderActiveListSection() {
  const entries = Object.entries(activeSessions)
    .map(([key, session]) => ({
      tabId: Number(key),
      session,
    }))
    .filter((item) => Number.isFinite(item.tabId) && Boolean(item.session))
    .sort((a, b) => a.session.startedAt - b.session.startedAt);

  rowTimerTargets = [];
  activeListEl.replaceChildren();

  if (entries.length === 0) {
    activeListSectionEl.classList.remove("visible");
    stopAllBtnEl.classList.remove("visible");
    return;
  }

  activeListSectionEl.classList.add("visible");
  activeListHeadingEl.textContent = `Active Recordings (${entries.length})`;

  if (entries.length >= 2) {
    stopAllBtnEl.classList.add("visible");
  } else {
    stopAllBtnEl.classList.remove("visible");
  }

  for (const { tabId, session } of entries) {
    const rowEl = document.createElement("div");
    rowEl.className = tabId === activeTabId ? "active-row current" : "active-row";

    const focusBtnEl = document.createElement("button");
    focusBtnEl.type = "button";
    focusBtnEl.className = "session-focus-btn";
    focusBtnEl.title = "Switch to this recording tab";

    const titleWrapEl = document.createElement("span");
    titleWrapEl.className = "session-title-wrap";

    const dotEl = document.createElement("span");
    dotEl.className = "session-dot";

    const titleEl = document.createElement("span");
    titleEl.className = "session-title";
    titleEl.textContent = session.title || `Tab ${tabId}`;

    titleWrapEl.append(dotEl, titleEl);

    const rowTimerEl = document.createElement("span");
    rowTimerEl.className = "session-timer";
    rowTimerEl.textContent = formatElapsed(session.startedAt);
    rowTimerTargets.push({ el: rowTimerEl, startedAt: session.startedAt });

    focusBtnEl.append(titleWrapEl, rowTimerEl);
    focusBtnEl.addEventListener("click", () => {
      void focusRecordingTab(tabId);
    });

    const stopBtnEl = document.createElement("button");
    stopBtnEl.type = "button";
    stopBtnEl.className = "session-stop-btn";
    stopBtnEl.textContent = "Stop";
    stopBtnEl.addEventListener("click", (event) => {
      event.stopPropagation();
      void stopSessionFromList(tabId, stopBtnEl);
    });

    rowEl.append(focusBtnEl, stopBtnEl);
    activeListEl.append(rowEl);
  }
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

  qualitySelectEl.disabled = isRecordingCurrent;

  if (isRecordingCurrent) {
    statusPillEl.classList.add("recording");
    statusTextEl.textContent = "Recording";
    toggleBtnEl.classList.add("recording");
    toggleBtnEl.textContent = "Stop Recording";
    toggleBtnEl.disabled = isBusy || activeTabId === null;
  } else {
    statusPillEl.classList.remove("recording");
    statusTextEl.textContent = "Idle";
    toggleBtnEl.classList.remove("recording");
    toggleBtnEl.textContent = "Start Recording";
    toggleBtnEl.disabled =
      isBusy || isCheckingDrm || activeTabId === null || Boolean(warningMessage);
  }

  renderActiveListSection();
  updateAllTimers();

  if (totalActive > 0) {
    if (sharedTickIntervalId === null) {
      sharedTickIntervalId = window.setInterval(updateAllTimers, TICK_INTERVAL_MS);
    }
  } else {
    stopSharedTickLoop();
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

qualitySelectEl.addEventListener("change", () => {
  const videoBitsPerSecond = normalizeBitrate(qualitySelectEl.value);
  qualitySelectEl.value = String(videoBitsPerSecond);
  void chrome.storage.local.set({ videoBitsPerSecond });
});

subfolderInputEl.addEventListener("input", () => {
  const trimmed = subfolderInputEl.value.slice(0, 40).trim();
  void chrome.storage.local.set({ downloadSubfolder: trimmed });
});

subfolderInputEl.addEventListener("change", () => {
  const trimmed = subfolderInputEl.value.slice(0, 40).trim();
  subfolderInputEl.value = trimmed;
  void chrome.storage.local.set({ downloadSubfolder: trimmed });
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local") {
    if (changes.videoBitsPerSecond) {
      qualitySelectEl.value = String(normalizeBitrate(changes.videoBitsPerSecond.newValue));
    }
    if (
      changes.downloadSubfolder &&
      document.activeElement !== subfolderInputEl
    ) {
      const nextFolder =
        changes.downloadSubfolder.newValue === undefined
          ? DEFAULT_SUBFOLDER
          : String(changes.downloadSubfolder.newValue);
      subfolderInputEl.value = nextFolder;
    }
    return;
  }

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

stopAllBtnEl.addEventListener("click", () => {
  void handleStopAllClick();
});

window.addEventListener("unload", () => {
  stopSharedTickLoop();
});

/**
 * Initialize stateless popup state from the active tab, `chrome.storage.session`,
 * `chrome.storage.local` preferences, and `CHECK_DRM`.
 * @returns {Promise<void>}
 */
async function init() {
  try {
    const [tabs, storedSession, storedLocal] = await Promise.all([
      chrome.tabs.query({ active: true, currentWindow: true }),
      chrome.storage.session.get("activeSessions"),
      chrome.storage.local.get(["videoBitsPerSecond", "downloadSubfolder"]),
    ]);

    const videoBitsPerSecond = normalizeBitrate(storedLocal.videoBitsPerSecond);
    qualitySelectEl.value = String(videoBitsPerSecond);

    const downloadSubfolder =
      storedLocal.downloadSubfolder === undefined
        ? DEFAULT_SUBFOLDER
        : String(storedLocal.downloadSubfolder).slice(0, 40);
    subfolderInputEl.value = downloadSubfolder;

    if (
      storedLocal.videoBitsPerSecond === undefined ||
      storedLocal.downloadSubfolder === undefined
    ) {
      void chrome.storage.local.set({
        videoBitsPerSecond,
        downloadSubfolder,
      });
    }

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
      storedSession.activeSessions ? { ...storedSession.activeSessions } : {}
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
