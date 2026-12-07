# Phase 1 Prompt Playbook — Core Manifest V3 Offscreen Tab Capture

## Objective

Establish the zero-bundler Manifest V3 extension foundation for `tab-stream-recorder`, implementing promise-locked offscreen tab capture, Web Audio API local playback passthrough, `chrome.storage.session` state management, `#D93025` toolbar badge counts, and a stateless `MM:SS` popup UI.

---

## Prompt Specification

1. **ESLint v10 Flat Configuration (`eslint.config.mjs`)**
   - Configure `@eslint/js` recommended rules with `globals` for `browser`, `webextensions`, `serviceworker`, and `es2022` so `npm run lint` validates ES modules cleanly without undefined `chrome` or `window` errors.
2. **Cross-Browser Manifest V3 (`manifest.json`, v1.1.0)**
   - Declare permissions: `tabCapture`, `offscreen`, `downloads`, `activeTab`, `storage`, `tabs`, `scripting`, `notifications`, `unlimitedStorage`.
   - Point `icons` and `action.default_icon` to `icons/icon128.png` and `action.default_popup` to `popup/popup.html`.
   - Configure dual background entry (`"service_worker": "background.js"`, `"scripts": ["background.js"]`, `"type": "module"`) and `browser_specific_settings.gecko` (`"id": "tab-stream-recorder@example.org"`, `"strict_min_version": "128.0"`).
3. **Background Service Worker (`background.js`)**
   - Implement promise-locked `ensureOffscreen()` (`chrome.runtime.getContexts` + `chrome.offscreen.createDocument` with reason `USER_MEDIA`) before calling `chrome.tabCapture.getMediaStreamId()`.
   - Handle `START_RECORDING` and `STOP_RECORDING`, persisting `{ startedAt, title }` inside `chrome.storage.session` (`activeSessions`) and syncing the `#D93025` toolbar badge.
   - Trigger file downloads on `RECORDING_READY` via `chrome.downloads.download()` and revoke temporary URLs on `chrome.downloads.onChanged`.
4. **Offscreen Media Capture (`offscreen.html` + `offscreen.js`)**
   - Acquire tab audio/video via `navigator.mediaDevices.getUserMedia` with `chromeMediaSource: 'tab'` and `chromeMediaSourceId: streamId`.
   - Route audio through `AudioContext` -> `audioContext.destination` so local tab playback stays audible.
   - Record media chunks via `MediaRecorder` and emit `RECORDING_READY` on stop.
5. **Stateless Popup UI (`popup/popup.html` + `popup/popup.js`)**
   - Hydrate `activeSessions` from `chrome.storage.session` on load, subscribe to `chrome.storage.onChanged`, render a live `MM:SS` elapsed timer, and toggle recording for the active tab.

---

## Validation Gate

- `npm run lint` passes with exit code `0`.
- `npm run validate:ext` passes with `0` errors.
