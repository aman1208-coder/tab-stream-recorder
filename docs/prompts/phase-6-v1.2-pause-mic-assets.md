# Phase 6 (v1.2.0) Prompt Playbook — Pause/Resume, Web Audio Microphone Mixing & Store Assets

## Objective

Upgrade `tab-stream-recorder` to **v1.2.0** with `MediaRecorder` Pause/Resume orchestration (`Alt+Shift+P`, `#F9AB00` amber badge, frozen `Paused — MM:SS` timers, and pause-compensated WebM EBML durations), echo-free Web Audio API Microphone + Tab Audio mixing (`#micCheckbox`), and reproducible multi-size store icons plus a `1280×800` promotional banner.

---

## Prompt Specification

1. **Web Audio Mixing & Pause/Resume Engine (`recorder-engine.js`, `offscreen.js`, `recorder-page.js`)**
   - Accept `includeMic = false` in `startRecordingSession()`; acquire microphone audio with `echoCancellation`, `noiseSuppression`, and `autoGainControl` inside `try/catch` (gracefully falling back to tab-only audio on denial/unavailability).
   - Mix `tabSource` and `micSource` via `audioContext.createMediaStreamDestination()`: connect `tabSource` to both `dest` and `audioContext.destination` (for Chromium local playback) and connect `micSource` **only** to `dest` to avoid speaker feedback.
   - Track `micStream`, `pausedAt: null`, and `totalPausedMs: 0` on each `SessionContext`, export `togglePauseSession(tabId)` and `cleanupSession(tabId)`, subtract total paused time before calling `patchWebmDuration()`, and wire `TOGGLE_PAUSE_RECORDING` across `offscreen.js` and `recorder-page.js`.
2. **Background Orchestration & Shortcut (`manifest.json`, `background.js`)**
   - Bump `manifest.json` version to `1.2.0` and register `"pause-recording"` (`Alt+Shift+P` / `Command+Shift+P`).
   - Pass `includeMic` from `chrome.storage.local` into `INIT_RECORDER`, initialize `activeSessions` with `{ startedAt, title, isPaused: false, pausedAt: null, totalPausedMs: 0 }`, implement `togglePauseForTab(tabId)`, and transition toolbar badge colors between `#F9AB00` (amber, paused) and `#D93025` (red, recording).
3. **Popup UI Controls (`popup/popup.html`, `popup/popup.js`)**
   - Add `#micCheckbox` (**Record Microphone**) inside `#currentSection`, persisted in `chrome.storage.local` (`includeMic`) and disabled while recording.
   - Add `#pauseBtn` (**Pause / Resume**) alongside `#toggleBtn` when the active tab is recording, and freeze paused clocks as `Paused — MM:SS` inside `updateTimers()` across `#status` and `#activeListSection`.
4. **Store Icons & Promotional Banner (`scripts/generate-store-assets.mjs`, `package.json`, `manifest.json`)**
   - Generate `icons/icon16.png`, `icons/icon48.png`, `icons/icon128.png`, and `store-assets/promo-1280x800.png` via `pngjs`.
   - Register `16`, `48`, and `128` icon paths in `manifest.json` and exclude `scripts` and `store-assets` from `web-ext` validation/build zips.

---

## Validation Gate

- `npm run build:assets`, `npm run lint`, `npm run typecheck`, `npm run validate:ext`, and `npm run build:zip` all pass with exit code `0`.
