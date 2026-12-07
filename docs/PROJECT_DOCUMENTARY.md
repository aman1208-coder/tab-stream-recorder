# Project Documentary — Tab Stream Recorder (v1.2.0)

## 1. Executive Overview

**Tab Stream Recorder v1.2.0** is a production-grade, zero-bundler, cross-browser **Manifest V3** browser extension capable of recording multiple simultaneous tab audio/video streams—with optional echo-free microphone narration and instant pause/resume controls—directly to disk via OPFS without exhausting JavaScript heap memory, silencing local tab playback, producing unseekable WebM files, or violating DRM/EME content boundaries.

---

## 2. Core Engineering Challenges Solved

| MV3 / Browser Challenge | Root Cause | Engineering Solution |
| :--- | :--- | :--- |
| **Service Worker 30s Termination** | MV3 background workers lack DOM/media APIs and suspend when idle. | Offload `getUserMedia`, `AudioContext`, and `MediaRecorder` to a promise-locked `chrome.offscreen` document (`offscreen.html`) and persist session state in `chrome.storage.session`. |
| **Tab + Mic Mixing Without Echo** | Recording both tab audio and user microphone can either mute local tab speakers or cause mic speaker feedback. | Mix `tabSource` and `micSource` inside `AudioContext.createMediaStreamDestination()`; connect `tabSource` to `audioContext.destination` for audible tab playback while routing `micSource` **only** to `dest` (gracefully falling back to tab-only audio if mic access fails). |
| **Pause/Resume Skewing WebM Duration** | Wall-clock `Date.now() - startedAt` includes paused time, corrupting seek bar lengths on paused recordings. | Track `pausedAt` and cumulative `totalPausedMs` per session, freeze popup timers (`Paused — MM:SS`), switch toolbar badge to `#F9AB00` amber, and subtract total paused duration before running `patchWebmDuration()`. |
| **RAM Exhaustion on Long Recordings** | Holding `Blob[]` chunks in memory causes multi-GB heap growth and tab OOM crashes. | Stream 2-second chunks sequentially through a serialized `Promise` `writeQueue` into an **Origin Private File System (OPFS)** `FileSystemWritableFileStream` on disk. |
| **Disk Exhaustion Mid-Capture** | Unbounded disk writes can fill small SSD partitions and corrupt finalized files. | Pre-flight and periodic (every 5 chunks / ~10s) `navigator.storage.estimate()` checks trigger `LOW_STORAGE_HALT` when free space falls below `150 MB + Math.ceil((bitrate / 8) * 30)`. |
| **Unseekable Live WebM Downloads** | Browser `MediaRecorder` streams omit the Matroska/EBML `Duration` header because total length is unknown at start. | `patchWebmDuration(blob, durationMs)` parses only the first 64 KB EBML header, reads `TimecodeScale` (`0x2AD7B1`), injects/updates the 11-byte Float64 `Duration` (`0x4489` + `0x88` + Float64), and slices the remaining OPFS `File` with zero RAM copy. |
| **Closed Shadow DOM DRM Players** | Streaming players encapsulate `<video>` inside `attachShadow({ mode: 'closed' })`, hiding `video.mediaKeys` from `querySelectorAll`. | `drm-hook.js` runs in the `MAIN` world at `document_start`, hooking `HTMLMediaElement.prototype.setMediaKeys` to flag `window.__tsrDrmDetected` and dispatch `__TSR_DRM_ACTIVE__` immediately. |
| **Cross-Browser Non-Chromium Support** | Firefox and Safari do not implement `chrome.tabCapture` or `chrome.offscreen`. | `capture-adapter.js` detects capability at runtime and routes Firefox/Safari to `recorder-page.html`, acquiring streams via `navigator.mediaDevices.getDisplayMedia`. |

---

## 3. Six-Phase Evolution (v1.0 -> v1.2.0)

1. **Workspace Bootstrap**: Initialized Node/npm tooling (`@types/chrome`, `typescript`, `eslint`, `globals`, `prettier`, `web-ext`, `pngjs`) and initial icon generation.
2. **Phase 1 — Core MV3 Offscreen Pipeline**: Dual-background `manifest.json`, promise-locked `ensureOffscreen()`, `chrome.storage.session` state tracking, `#D93025` toolbar badge updates, Web Audio passthrough, and stateless `MM:SS` popup UI.
3. **Phase 2 — OPFS Streaming, Cross-Browser Fallback & EBML Patching**: Added `capture-adapter.js`, `webm-duration-fix.js`, `recorder-engine.js` (codec cascade + OPFS `writeQueue` + low-storage watchdog + orphan sweep), and `recorder-page.html` / `recorder-page.js`.
4. **Phase 3 — Closed-Shadow EME DRM Defense & Lifecycle Watchdogs**: Added `drm-hook.js` (`MAIN` world `document_start`), `checkTabForDrm` pre-flight scanning, mid-session auto-halt (`DRM_DETECTED_MID_SESSION`), tab reload/navigation/removal watchdogs, window minimization alerts, and popup `#warning` gating.
5. **Phase 4 — Concurrent Multi-Tab Manager & Keyboard Shortcuts**: Enabled simultaneous multi-tab recording in one offscreen context (`sessions = new Map()`, `rec-${tabId}-${startedAt}.${ext}`), `Alt+Shift+R` and `Alt+Shift+X` commands, and popup `#activeListSection` with click-to-focus switching and **Stop All**.
6. **Phase 5 — Quality Presets, Sanitized Subfolder Exports & v1.1.0 Docs**: Added **Video Quality** (`2 / 4 / 8 Mbps`), **Save Folder** (`TabRecordings` default), bitrate-scaled disk headroom, cross-platform filename/subfolder sanitization, and full documentation.
7. **Phase 6 (v1.2.0) — Pause/Resume, Web Audio Microphone Mixing & Store Assets**: Added `togglePauseSession` / `togglePauseForTab` + `Alt+Shift+P` (`#F9AB00` amber badge & frozen `Paused — MM:SS` timers), echo-free Web Audio API microphone + tab mixing (`#micCheckbox`), and `scripts/generate-store-assets.mjs` generating `icon16.png`, `icon48.png`, `icon128.png`, and `store-assets/promo-1280x800.png`.

---

## 4. Module Inventory

| File | Context / World | Role |
| :--- | :--- | :--- |
| `manifest.json` | Extension Manifest | MV3 v1.2.0 permissions, `16`/`48`/`128` icons, dual background entry, `MAIN`-world content script, 3 keyboard commands, and Gecko settings. |
| `background.js` | Service Worker / Event Page | Session & pause orchestrator, `#D93025`/`#F9AB00` badge manager, offscreen lock, DRM & tab/window watchdogs, shortcuts, filename sanitization, and download cleanup. |
| `capture-adapter.js` | Shared ES Module | Runtime feature detection and `getUserMedia` (`tabCapture`) vs. `getDisplayMedia` stream acquisition. |
| `recorder-engine.js` | Offscreen / Fallback Page | Codec cascade, bitrate config, Web Audio tab + mic mixer, pause/resume duration tracking, serialized OPFS chunk writer, disk quota monitor, and `cleanupSession`. |
| `webm-duration-fix.js` | Offscreen / Fallback Page | O(1)-memory binary EBML parser and 11-byte Float64 `Duration` (`0x4489`) header patcher. |
| `offscreen.html` / `offscreen.js` | MV3 Offscreen Document | Headless Chromium capture host delegating `INIT_RECORDER`, `TOGGLE_PAUSE_RECORDING`, `HALT_RECORDER`, `HALT_ALL_RECORDERS`, and `CLEANUP_OPFS`. |
| `recorder-page.html` / `recorder-page.js` | Extension Tab | User-gesture capture page for Firefox and Safari fallback recording with pause/resume support. |
| `drm-hook.js` | Content Script (`MAIN`) | `document_start` hook on `HTMLMediaElement.prototype.setMediaKeys` catching closed Shadow DOM EME playback. |
| `popup/popup.html` / `popup/popup.js` | Toolbar Popup | Stateless control panel with DRM preflight banner, quality/folder/mic preferences, Pause/Resume button, and multi-tab Active Recordings manager. |
| `scripts/generate-store-assets.mjs` | Node.js Build Script | Signed-distance-field PNG generator producing `icons/icon16.png`, `icons/icon48.png`, `icons/icon128.png`, and `store-assets/promo-1280x800.png`. |

---

## 5. QA Verification Matrix

| ID | Test Category | Scenario | Expected Outcome | Verification Method |
| :--- | :--- | :--- | :--- | :--- |
| **QA-01** | Static Analysis & Assets | Asset build + ESLint v10 + TypeScript `--checkJs` + `web-ext lint` + `.zip` build | Multi-size icons & 1280×800 promo generated; zero lint/TS/`web-ext` errors; clean `tab_stream_recorder-1.2.0.zip` excluding `scripts/` and `store-assets/`. | `npm run build:assets`, `npm run lint`, `npm run typecheck`, `npm run validate:ext`, `npm run build:zip` |
| **QA-02** | Chromium Capture & Audio | Start recording an active HTML5 video/audio tab in Chrome/Edge | Toolbar badge shows `1` (`#D93025`), local tab audio remains audible, stopping saves playable MP4/WebM file. | Manual Load Unpacked test |
| **QA-03** | Microphone + Tab Mixing | Enable **Record Microphone** (`#micCheckbox`) and narrate over playing tab audio | Exported video contains mixed tab + microphone voiceover; local speakers play tab audio only with zero microphone echo; denying mic permission falls back cleanly to tab-only audio. | Two-source Web Audio capture & mic-denied fallback test |
| **QA-04** | Pause / Resume & Active Duration | Record for 10s, press **Pause** (`#pauseBtn` or `Alt+Shift+P`) for 15s, **Resume** for 10s, then **Stop** | Badge turns `#F9AB00` amber while paused; `#status` and `#activeListSection` freeze at `Paused — 00:10`; resumed badge returns to `#D93025`; exported WebM duration is `~00:20` (not `00:35`). | Pause/resume duration & VLC seek bar check |
| **QA-05** | OPFS Memory Stability | Record a 30+ minute 1080p stream at 4 Mbps | Chunks flush every 2s to OPFS `rec-{tabId}-{ts}.{ext}`; offscreen JS heap remains flat (< 50 MB); temporary OPFS file removed after download completes. | Chrome DevTools Memory + OPFS inspector |
| **QA-06** | Preflight & Closed-Shadow DRM | Open popup on EME page or transition trailer -> closed-Shadow-DOM DRM mid-recording | Preflight displays `#warning` and disables `#toggleBtn`; mid-session `__TSR_DRM_ACTIVE__` halts capture, saves earlier non-DRM video, and notifies user. | EME preflight & mid-session transition test |
| **QA-07** | Low-Storage Watchdog | Free disk quota drops below `150 MB + Math.ceil((bitrate / 8) * 30)` | Emits `LOW_STORAGE_HALT`, stops `MediaRecorder` cleanly, downloads recorded footage up to halt point, and shows desktop notification. | Simulated low quota via `navigator.storage.estimate` |
| **QA-08** | Multi-Tab Concurrency | Record Tab A and Tab B simultaneously, pause Tab A, focus via popup row, then press `Alt+Shift+X` | `#activeListSection` shows live timer for Tab B and `Paused — MM:SS` for Tab A; clicking row focuses tab/window; **Stop All** exports both files without OPFS collision. | Multi-tab concurrent capture session |
| **QA-09** | Lifecycle Watchdogs | Minimize recording window; navigate recorded tab to `chrome://settings`; close recorded tab | Minimizing warns once per window; restricted navigation or tab closure stops capture cleanly and releases mic + tab tracks. | Window minimize + URL navigation test |
| **QA-10** | Quality & Subfolder Sanitization | Select `8 Mbps`, set folder to `../CON/My:Captures?`, and record a tab titled `AUX | Demo*` | Quality & Mic controls locked while recording; file exports cleanly to `Downloads/_CON/My_Captures/_AUX_Demo_<YYYY-MM-DD_HH-mm-ss>.<ext>`. | Custom subfolder & reserved-title export test |
