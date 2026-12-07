# Phase 3 Prompt Playbook — Closed-Shadow EME DRM Detection & Lifecycle Watchdogs

## Objective

Respect encrypted media boundaries across open and `mode: 'closed'` Shadow DOM video players while hardening recording sessions against restricted URL navigation, page reloads, tab closures, and browser window minimization.

---

## Prompt Specification

1. **MAIN-World EME Hook (`drm-hook.js` & `manifest.json`)**
   - Register `drm-hook.js` under `content_scripts` with `"matches": ["http://*/*", "https://*/*"]`, `"run_at": "document_start"`, `"all_frames": true`, and `"world": "MAIN"`.
   - Intercept `HTMLMediaElement.prototype.setMediaKeys`; when `mediaKeys !== null`, set `window.__tsrDrmDetected = true` and dispatch `new CustomEvent('__TSR_DRM_ACTIVE__')`.
2. **Preflight & Mid-Session DRM Watchdogs (`background.js`)**
   - Implement `checkTabForDrm(tabId)` via `chrome.scripting.executeScript` (`allFrames: true`) checking `window.__tsrDrmDetected` and open Shadow DOM `video.mediaKeys !== null`, wired to `CHECK_DRM` and `START_RECORDING`.
   - Inject `startMidSessionDrmMonitor()` / `stopMidSessionDrmMonitor()` listening to `__TSR_DRM_ACTIVE__`, `MutationObserver`, and a `1.5s` interval; on `DRM_DETECTED_MID_SESSION`, halt capture for `sender.tab?.id` so earlier non-DRM footage is saved and alert the user via `chrome.notifications`.
3. **Tab & Window Lifecycle Watchdogs (`background.js`)**
   - Use `chrome.tabs.onUpdated` and `chrome.tabs.onRemoved` to stop capture on restricted URLs or closed tabs, synchronize `activeSessions[tabId].title`, and re-attach the DRM monitor after full page reloads.
   - Use `chrome.windows.onFocusChanged` to warn once per window via `chrome.notifications` if a window hosting an active recording is minimized.
4. **Popup Preflight Gating (`popup/popup.html` & `popup/popup.js`)**
   - Query `CHECK_DRM` on popup open when the current tab is idle, display `#warning`, and disable `#toggleBtn` on DRM-protected or restricted pages.

---

## Validation Gate

- `npm run lint`, `npm run typecheck`, and `npm run validate:ext` all exit with code `0`.
