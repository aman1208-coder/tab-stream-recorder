# Phase 4 Prompt Playbook — Multi-Tab Recording Manager & Global Keyboard Shortcuts

## Objective

Enable simultaneous multi-tab recording within a single offscreen document without OPFS filename collisions, add global keyboard shortcuts, and upgrade the popup with an interactive **Active Recordings** control panel supporting click-to-focus tab/window switching.

---

## Prompt Specification

1. **Concurrent Multi-Tab Engine Isolation (`recorder-engine.js`)**
   - Store active captures in `sessions = new Map()` keyed by `tabId` and name OPFS files `rec-${tabId}-${startedAt}.${ext}` guarded inside `activeOpfsNames = new Set()`.
2. **Global Keyboard Shortcuts (`manifest.json`)**
   - Register `"toggle-recording"` (`Alt+Shift+R` / `Command+Shift+R`) and `"stop-all-recordings"` (`Alt+Shift+X` / `Command+Shift+X`) under `"commands"`.
3. **Background Multi-Tab Helpers & Command Listener (`background.js`)**
   - Refactor capture orchestration into `startCaptureForActiveTab()`, `stopCaptureForTab(tabId)`, and `stopAllCaptures()`.
   - Add `chrome.commands.onCommand` handling `toggle-recording` (with desktop notification feedback when blocked by DRM or restricted URLs) and `stop-all-recordings`.
   - Handle `STOP_ALL_RECORDINGS` and update `updateBadgeCount(activeSessions)` with exact active counts (`1`, `2`, ...) in `#D93025`.
4. **Popup Active Recordings Manager (`popup/popup.html` & `popup/popup.js`)**
   - Display `#activeListSection` whenever `Object.keys(activeSessions).length > 0`, rendering titles safely via `textContent`, updating live `MM:SS` timers on a shared `500ms` loop, and exposing individual **Stop** buttons plus **Stop All** when 2+ tabs are active.
   - Make each row clickable to focus the target tab (`chrome.tabs.update(tabId, { active: true })`) and bring its window forward (`chrome.windows.update(windowId, { focused: true })`) before closing the popup.

---

## Validation Gate

- `npm run lint`, `npm run typecheck`, and `npm run validate:ext` all exit with code `0`.
