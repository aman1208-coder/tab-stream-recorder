# Tab Stream Recorder (v1.2.0)

**Tab Stream Recorder** is a zero-bundler, cross-browser **Manifest V3** extension for recording browser tab audio, optional microphone narration, and video streams directly to disk via the **Origin Private File System (OPFS)** without heap memory bloat.

Built with native ES2022 modules, JSDoc + TypeScript (`tsc --checkJs`) static verification, ESLint v10 flat configuration, programmatic `pngjs` store asset generation, and Mozilla `web-ext` packaging.

![Tab Stream Recorder Promotional Banner](store-assets/promo-1280x800.png)

---

## Key Features

- **MV3 Offscreen Tab Capture & Cross-Browser Fallback**
  - **Chromium (Chrome, Edge, Brave)**: Captures tab audio and video silently via `chrome.tabCapture.getMediaStreamId()` inside a promise-locked `chrome.offscreen` document (`Reason.USER_MEDIA`) while routing captured tab audio to `audioContext.destination` so local playback remains audible.
  - **Firefox 128+ & Safari**: Automatically routes to a CSP-compliant `recorder-page.html` capture tab powered by `navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 60 } }, audio: true })`.
- **Web Audio API Microphone + Tab Audio Mixing (v1.2.0)**
  - Optional **Record Microphone** toggle (`#micCheckbox`) acquires voice input with echo cancellation, noise suppression, and auto-gain control (`try/catch` graceful fallback to tab-only audio if permission is denied or no mic is connected).
  - Mixes `tabSource` and `micSource` inside `AudioContext.createMediaStreamDestination()`—routing `tabSource` to both the recorder mix and local speakers while connecting `micSource` **exclusively** to the recorder mix to eliminate speaker echo.
- **Pause / Resume Recording with Exact Active Duration (v1.2.0)**
  - Pause and resume active recordings at any time from the popup (`#pauseBtn`) or via `Alt+Shift+P` (`Command+Shift+P` on macOS).
  - Toolbar badge transitions between `#D93025` (crimson, recording) and `#F9AB00` (amber, paused), popup timers freeze cleanly (`Paused — MM:SS`), and paused intervals (`totalPausedMs`) are subtracted before patching the WebM EBML `Duration` header.
- **Zero-RAM-Bloat OPFS Disk Streaming & Quota Guard**
  - Streams 2-second `MediaRecorder` chunks directly to disk (`navigator.storage.getDirectory()` -> `createWritable()`) through a serialized `Promise` `writeQueue`.
  - Runs pre-flight and periodic (~10s / every 5 chunks) `navigator.storage.estimate()` checks, halting cleanly with a `LOW_STORAGE_HALT` desktop notification if free disk space drops below `150 MB + Math.ceil((bitrate / 8) * 30)`.
  - Sweeps orphaned temporary OPFS files on startup (`sweepOrphanedOpfsFiles()`) while protecting active sessions (`activeOpfsNames`).
- **Seekable WebM Duration Header Patcher**
  - Parses the leading 64 KB EBML header (`Info` `0x1549A966` and `TimecodeScale` `0x2AD7B1`) and injects or updates the 11-byte Float64 `Duration` (`0x4489` + `0x88` + Float64) element without loading gigabyte OPFS files into RAM.
- **Closed-Shadow EME DRM Detection & Lifecycle Watchdogs**
  - `MAIN`-world `document_start` hook (`drm-hook.js`) intercepts `HTMLMediaElement.prototype.setMediaKeys` to detect encrypted playback immediately—even inside `mode: 'closed'` Shadow DOM players.
  - Blocks recording on DRM-protected or restricted pages during pre-flight (`CHECK_DRM`) and automatically stops mid-session (`DRM_DETECTED_MID_SESSION`) to preserve earlier non-DRM footage.
  - Monitors tab navigation, reloads, closures, and window minimization (`chrome.windows.onFocusChanged`).
- **Concurrent Multi-Tab Recording Manager**
  - Record multiple tabs simultaneously inside a single offscreen document with isolated OPFS files (`rec-${tabId}-${startedAt}.${ext}`) and live toolbar badge counts.
  - Stateless popup UI displays an **Active Recordings** list with shared 500ms `MM:SS` timers, click-to-focus tab/window switching, per-tab **Stop**, and **Stop All**.
- **Configurable Quality, Sanitized Subfolder Exports & Store Assets**
  - Choose between **2 Mbps (720p — Balanced)**, **4 Mbps (1080p — High, default)**, and **8 Mbps (Source — Max)** persisted in `chrome.storage.local`.
  - Exports files cleanly to `<SaveFolder>/<Sanitized_Title>_<YYYY-MM-DD_HH-mm-ss>.<ext>` (defaulting to `TabRecordings/`), stripping illegal characters, path traversal sequences (`..`), and Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1–9`, `LPT1–9`).
  - Reproducible multi-size store icons (`16×16`, `48×48`, `128×128`) and `1280×800` promotional store banner generated via `npm run build:assets`.

---

## Installation

### Build, Lint & Package Scripts

```bash
npm install
npm run build:assets
npm run lint
npm run typecheck
npm run validate:ext
npm run build:zip
```

### Chrome / Edge / Brave (Unpacked MV3)

1. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
2. Enable **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select the `tab-stream-recorder` root folder.
4. Pin **Tab Stream Recorder** to the browser toolbar, open any `http://` or `https://` tab, configure quality/folder/microphone options, and click **Start Recording**.

### Firefox 128+ (Temporary Add-on or `web-ext`)

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...** and select `manifest.json` inside `tab-stream-recorder` (or run `npx web-ext run` from the project root).
3. Click the toolbar icon and press **Start Recording** to launch the fallback `getDisplayMedia` capture tab.

---

## Keyboard Shortcuts

| Command | Windows / Linux | macOS | Action |
| :--- | :--- | :--- | :--- |
| `toggle-recording` | `Alt+Shift+R` | `Command+Shift+R` | Start or stop recording the currently active tab (notifies if blocked by DRM or restricted URL) |
| `pause-recording` | `Alt+Shift+P` | `Command+Shift+P` | Pause or resume recording the currently active tab (`#F9AB00` amber badge when paused) |
| `stop-all-recordings` | `Alt+Shift+X` | `Command+Shift+X` | Stop and save all active tab recordings simultaneously |

Shortcuts can be customized at `chrome://extensions/shortcuts` or `about:addons` -> **Manage Extension Shortcuts**.

---

## Architecture Summary

Tab Stream Recorder is organized into a **4-layer Manifest V3 architecture**:

1. **Layer 1 — Stateless Popup UI (`popup/popup.html`, `popup/popup.js`)**: Renders exclusively from `chrome.storage.session` (`activeSessions`) and `chrome.storage.local` (`videoBitsPerSecond`, `downloadSubfolder`, `includeMic`), subscribing to `chrome.storage.onChanged`, freezing paused timers (`Paused — MM:SS`), and querying `CHECK_DRM` on idle tabs.
2. **Layer 2 — Background Orchestrator & Watchdogs (`background.js`)**: Manages promise-locked offscreen creation, `chrome.tabCapture.getMediaStreamId`, pause/resume state (`togglePauseForTab`), `#D93025` / `#F9AB00` badge transitions, fallback routing, DRM pre-flight & mid-session watchdogs, tab/window lifecycle events, keyboard shortcuts, sanitized download triggering, and `CLEANUP_OPFS` forwarding.
3. **Layer 3 — Capture Contexts, Web Audio Mixer & OPFS Engine (`offscreen.*`, `recorder-page.*`, `recorder-engine.js`, `capture-adapter.js`, `webm-duration-fix.js`)**: Acquires tab and optional microphone streams, mixes audio via `AudioContext.createMediaStreamDestination()` without local mic echo, pauses/resumes `MediaRecorder` while tracking `totalPausedMs`, streams 2s chunks to OPFS disk files, enforces free disk headroom, and patches WebM EBML duration metadata in O(1) memory.
4. **Layer 4 — EME DRM Content-Script Defense (`drm-hook.js` + `chrome.scripting` monitors)**: Hooks `HTMLMediaElement.prototype.setMediaKeys` at `document_start` in the `MAIN` world across all frames and bridges events to `ISOLATED`-world mid-session monitors.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/PROJECT_DOCUMENTARY.md`](docs/PROJECT_DOCUMENTARY.md) for deep-dive diagrams, data flows, and the full QA verification matrix.

---

## Security & Privacy Boundaries

- **Strict MV3 Content Security Policy (`script-src 'self'`)**: Zero inline scripts across `popup.html`, `offscreen.html`, and `recorder-page.html`; all dynamic UI text is rendered exclusively via `textContent` (`replaceChildren` + `createElement`) to prevent DOM XSS.
- **DRM / EME Respect**: Never decrypts, circumvents, or records Encrypted Media Extensions streams; recording is blocked pre-flight and halted immediately mid-session when `setMediaKeys` or `video.mediaKeys` becomes active.
- **Cross-World Privilege Separation**: Untrusted `MAIN`-world code (`drm-hook.js`) holds zero extension privileges and communicates solely via a payload-free `CustomEvent('__TSR_DRM_ACTIVE__')` and root attribute; privileged messaging runs exclusively in the `ISOLATED` world and extension pages.
- **Filesystem Path Traversal & Device-Name Hardening**: All download filenames and user-configured subfolders strip `..`, control characters, OS-illegal punctuation, and Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1–9`, `LPT1–9`).
- **100% Local Processing**: No external network requests, analytics, or telemetry; recordings stream directly from browser memory to local OPFS and the user's Downloads folder.
