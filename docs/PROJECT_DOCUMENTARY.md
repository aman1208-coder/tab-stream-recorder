# Project Documentary — Tab Stream Recorder (v1.1.0)

## 1. Executive Overview

**Tab Stream Recorder** was engineered as a production-grade, zero-dependency, cross-browser **Manifest V3** browser extension capable of recording multiple simultaneous tab audio/video streams for hours without exhausting JavaScript heap memory, breaking local tab audio playback, producing unseekable WebM files, or violating DRM/EME content boundaries.

Every line of runtime code runs natively as standard ES2022 modules—requiring **no bundler**—while enforcing strict static analysis through TypeScript's JSDoc checker (`tsc --checkJs`), ESLint v10 flat configuration, and Mozilla's `web-ext` linter.

---

## 2. Core Engineering Challenges Solved

| MV3 / Browser Challenge | Root Cause | Engineering Solution |
| :--- | :--- | :--- |
| **Service Worker 30s Termination** | MV3 background workers lack DOM/media APIs and suspend when idle. | Offload `getUserMedia`, `AudioContext`, and `MediaRecorder` to a promise-locked `chrome.offscreen` document (`offscreen.html`) and persist session metadata in `chrome.storage.session`. |
| **Tab Audio Muted During Capture** | Chromium's `chromeMediaSource: 'tab'` hijacks the tab's audio output graph. | `restoreAudio(stream)` routes captured audio tracks into a Web Audio API `AudioContext` connected directly to `audioContext.destination`. |
| **RAM Exhaustion on Long Recordings** | Holding `Blob[]` chunks in memory causes multi-GB heap growth and tab OOM crashes. | Stream 2-second chunks sequentially through a serialized `Promise` `writeQueue` into an **Origin Private File System (OPFS)** `FileSystemWritableFileStream` on disk. |
| **Disk Exhaustion Mid-Capture** | Unbounded disk writes can fill small SSD partitions and corrupt finalized files. | Pre-flight and periodic (every 5 chunks / ~10s) `navigator.storage.estimate()` checks trigger `LOW_STORAGE_HALT` when free space falls below `150 MB + Math.ceil((bitrate / 8) * 30)`. |
| **Unseekable Live WebM Downloads** | Browser `MediaRecorder` streams omit the Matroska/EBML `Duration` header because total length is unknown at start. | `patchWebmDuration(blob, durationMs)` parses only the first 64 KB EBML header, reads `TimecodeScale` (`0x2AD7B1`), injects/updates the 11-byte Float64 `Duration` (`0x4489` + `0x88` + Float64), and slices the remaining OPFS `File` with zero RAM copy. |
| **Closed Shadow DOM DRM Players** | Modern streaming players encapsulate `<video>` inside `attachShadow({ mode: 'closed' })`, hiding `video.mediaKeys` from `querySelectorAll`. | `drm-hook.js` runs in the `MAIN` world at `document_start`, hooking `HTMLMediaElement.prototype.setMediaKeys` to flag `window.__tsrDrmDetected` and dispatch `__TSR_DRM_ACTIVE__` immediately. |
| **Cross-Browser Non-Chromium Support** | Firefox and Safari do not implement `chrome.tabCapture` or `chrome.offscreen`. | `capture-adapter.js` detects capability at runtime and routes Firefox/Safari to `recorder-page.html`, acquiring streams via `navigator.mediaDevices.getDisplayMedia`. |

---

## 3. Five-Phase Evolution

1. **Workspace Bootstrap**: Initialized Node/npm tooling (`@types/chrome`, `typescript`, `eslint`, `globals`, `prettier`, `web-ext`, `pngjs`) and programmatically generated the anti-aliased 128×128 record icon (`icons/icon128.png`).
2. **Phase 1 — Core MV3 Offscreen Pipeline**: Built the dual-background `manifest.json`, promise-locked `ensureOffscreen()`, `chrome.storage.session` state tracking, `#D93025` toolbar badge updates, Web Audio passthrough, and stateless `MM:SS` popup UI.
3. **Phase 2 — OPFS Streaming, Cross-Browser Fallback & EBML Patching**: Introduced `capture-adapter.js`, `webm-duration-fix.js`, `recorder-engine.js` (codec cascade + OPFS `writeQueue` + low-storage watchdog + orphan sweep), and `recorder-page.html` / `recorder-page.js`.
4. **Phase 3 — Closed-Shadow EME DRM Defense & Lifecycle Watchdogs**: Added `drm-hook.js` (`MAIN` world `document_start`), `checkTabForDrm` pre-flight scanning, mid-session `MutationObserver` + 1.5s polling + `__TSR_DRM_ACTIVE__` auto-halt (saving earlier non-DRM footage), tab reload/navigation/removal handlers, window minimization alerts, and popup `#warning` gating.
5. **Phase 4 — Concurrent Multi-Tab Manager & Keyboard Shortcuts**: Enabled simultaneous multi-tab recording in one offscreen context (`sessions = new Map()`, `rec-${tabId}-${startedAt}.${ext}`), registered `Alt+Shift+R` and `Alt+Shift+X` commands, and added the popup `#activeListSection` with click-to-focus tab/window switching and **Stop All**.
6. **Phase 5 — Quality Presets, Sanitized Subfolder Exports & Release Packaging**: Added persistent **Video Quality** (`2 / 4 / 8 Mbps`) and **Save Folder** (`TabRecordings` default) preferences, bitrate-scaled disk headroom, cross-platform filename/subfolder sanitization (including Windows reserved device-name protection), release `.zip` packaging, and complete documentation.

---

## 4. Module Inventory

| File | Context / World | Role |
| :--- | :--- | :--- |
| `manifest.json` | Extension Manifest | MV3 v1.1.0 permissions, dual background entry, `MAIN`-world content script, keyboard commands, and Gecko settings. |
| `background.js` | Service Worker / Event Page | Session orchestrator, offscreen lifecycle lock, DRM & tab/window watchdogs, shortcuts, filename sanitization, and download cleanup. |
| `capture-adapter.js` | Shared ES Module | Runtime feature detection and `getUserMedia` (`tabCapture`) vs. `getDisplayMedia` stream acquisition. |
| `recorder-engine.js` | Offscreen / Fallback Page | Codec cascade, bitrate config, Web Audio passthrough, serialized OPFS chunk writer, disk quota monitor, and OPFS cleanup. |
| `webm-duration-fix.js` | Offscreen / Fallback Page | O(1)-memory binary EBML parser and 11-byte Float64 `Duration` (`0x4489`) header patcher. |
| `offscreen.html` / `offscreen.js` | MV3 Offscreen Document | Headless Chromium capture host delegating `INIT_RECORDER`, `HALT_RECORDER`, `HALT_ALL_RECORDERS`, and `CLEANUP_OPFS`. |
| `recorder-page.html` / `recorder-page.js` | Extension Tab | User-gesture capture page for Firefox and Safari fallback recording. |
| `drm-hook.js` | Content Script (`MAIN`) | `document_start` hook on `HTMLMediaElement.prototype.setMediaKeys` catching closed Shadow DOM EME playback. |
| `popup/popup.html` / `popup/popup.js` | Toolbar Popup | Stateless control panel with DRM preflight banner, quality/folder preferences, and multi-tab Active Recordings manager. |

---

## 5. Security Boundary Audit

- **Content Security Policy**: Zero inline JavaScript or `eval`; all HTML pages reference local ES module scripts.
- **DOM Injection Safety**: Untrusted tab titles are never passed to `innerHTML`, `outerHTML`, or `insertAdjacentHTML`; all popup rows are constructed with `document.createElement` and `textContent`.
- **Cross-World Trust Model**: `drm-hook.js` runs in the untrusted page `MAIN` world with no access to extension APIs and emits only a boolean attribute and empty `CustomEvent` signal. Privileged `chrome.runtime.sendMessage` calls occur exclusively from `ISOLATED`-world scripts and extension origins.
- **Download Path Sanitization**: `sanitizeSubfolderPath` eliminates `..` directory traversal, leading/trailing dots and slashes, control characters, and illegal symbols; `sanitizeFilenameSegment` enforces length caps (`60` chars) and prefixes Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1–9`, `LPT1–9`).

---

## 6. QA Verification Matrix

| ID | Test Category | Scenario | Expected Outcome | Verification Method |
| :--- | :--- | :--- | :--- | :--- |
| **QA-01** | Static Analysis | ESLint v10 + TypeScript `--checkJs` + `web-ext lint` | Zero lint errors, zero TS type errors, zero `web-ext` errors, `.zip` artifact built cleanly. | `npm run lint`, `npm run typecheck`, `npm run validate:ext`, `npm run build:zip` |
| **QA-02** | Chromium Capture & Audio | Start recording an active HTML5 video/audio tab in Chrome/Edge | Toolbar badge shows `1` (`#D93025`), local tab audio remains audible, stopping saves playable MP4/WebM file. | Manual Load Unpacked test on HTML5 media page |
| **QA-03** | OPFS Memory Stability | Record a 30+ minute 1080p stream at 4 Mbps | Chunks flush every 2s to OPFS `rec-{tabId}-{ts}.{ext}`; offscreen JS heap remains flat (< 50 MB); temporary OPFS file removed after download completes. | Chrome DevTools Memory + Application -> OPFS inspector |
| **QA-04** | WebM Seekability | Record in WebM mode (or Firefox fallback) and scrub timeline in VLC / Chrome player | Patched 11-byte EBML `Duration` (`0x4489`) displays total duration immediately and allows instant timeline seeking. | Binary EBML unit verification + media player scrub test |
| **QA-05** | Preflight DRM Block | Open popup on a tab with active EME `mediaKeys` or `chrome://` URL | `CHECK_DRM` returns `drmDetected` / `restricted`; `#warning` banner appears and `#toggleBtn` is disabled. | Popup inspection on DRM demo player & `chrome://extensions` |
| **QA-06** | Closed-Shadow Mid-Session DRM | Start recording a non-DRM trailer that transitions into EME playback inside a `mode: 'closed'` Shadow DOM | `drm-hook.js` fires `__TSR_DRM_ACTIVE__`; `DRM_DETECTED_MID_SESSION` halts capture, downloads earlier non-DRM footage, and displays a desktop notification. | Mid-session EME transition test |
| **QA-07** | Low-Storage Watchdog | Free disk quota drops below `150 MB + Math.ceil((bitrate / 8) * 30)` | Emits `LOW_STORAGE_HALT`, stops `MediaRecorder` cleanly, saves recorded footage up to halt point, and shows desktop notification. | Simulated low quota via `navigator.storage.estimate` override |
| **QA-08** | Multi-Tab Concurrency | Record Tab A and Tab B simultaneously, focus via popup row, then click **Stop All** | Badge shows `2`; `#activeListSection` renders both live timers and **Stop All**; clicking a row focuses its tab & window; **Stop All** (`Alt+Shift+X`) exports both files cleanly without OPFS collision. | Two-tab concurrent capture session |
| **QA-09** | Lifecycle Watchdogs | Minimize recording window; navigate recorded tab to `chrome://settings`; close recorded tab | Minimizing warns once per window; navigating to restricted URL or closing tab stops capture cleanly and saves recorded video. | Window minimize + URL navigation test |
| **QA-10** | Quality & Subfolder Sanitization | Select `8 Mbps`, set folder to `../CON/My:Captures?`, and record a tab titled `AUX | Demo*` | Bitrate locked while recording; file downloads cleanly to `Downloads/_CON/My_Captures/_AUX_Demo_<YYYY-MM-DD_HH-mm-ss>.<ext>`. | Custom subfolder & reserved-title export test |
