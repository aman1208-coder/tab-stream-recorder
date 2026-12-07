# Architecture Guide — Tab Stream Recorder (v1.2.0)

## 1. High-Level 4-Layer MV3 Design

Manifest V3 replaces persistent background pages with ephemeral service workers that terminate after ~30 seconds of inactivity and lack DOM/media APIs (`MediaRecorder`, `AudioContext`, `URL.createObjectURL`). **Tab Stream Recorder v1.2.0** solves long-running, multi-gigabyte, multi-tab recording with pause/resume and microphone mixing through four decoupled layers:

```mermaid
flowchart TD
    subgraph L1["Layer 1: Stateless Popup UI (popup/popup.html, popup/popup.js)"]
        Popup["Popup Controller<br/>500ms Shared Timer Loop (Paused Freeze)<br/>Quality, Subfolder & Mic Prefs"]
    end

    subgraph L2["Layer 2: Background Service Worker / Event Page (background.js)"]
        BG["Session, Pause & Shortcut Orchestrator<br/>ensureOffscreen() Promise Lock<br/>#D93025 Red / #F9AB00 Amber Badge<br/>DRM & Tab/Window Watchdogs<br/>Sanitized Download Manager"]
        SessionStore[("chrome.storage.session<br/>activeSessions<br/>(isPaused, pausedAt, totalPausedMs)")]
        LocalStore[("chrome.storage.local<br/>videoBitsPerSecond<br/>downloadSubfolder<br/>includeMic")]
    end

    subgraph L3["Layer 3: Capture Contexts, Web Audio Mixer & OPFS Engine"]
        Offscreen["offscreen.html + offscreen.js<br/>(Chromium tabCapture)"]
        Fallback["recorder-page.html + recorder-page.js<br/>(Firefox/Safari getDisplayMedia)"]
        Engine["recorder-engine.js<br/>Tab + Mic AudioContext Mixer<br/>Pause/Resume Duration Tracker<br/>2s Serialized OPFS writeQueue<br/>150MB + 30s Headroom Monitor"]
        Adapter["capture-adapter.js"]
        Ebml["webm-duration-fix.js<br/>64KB Header EBML Patcher"]
        OPFS[("Origin Private File System<br/>rec-{tabId}-{startedAt}.{ext}")]
    end

    subgraph L4["Layer 4: Content-Script EME Defense"]
        MainHook["drm-hook.js (MAIN World, document_start)<br/>HTMLMediaElement.prototype.setMediaKeys Hook"]
        IsoMon["Injected Mid-Session Monitor (ISOLATED World)<br/>__TSR_DRM_ACTIVE__ + MutationObserver + 1.5s Poll"]
    end

    Popup <-->|"START / STOP / TOGGLE_PAUSE_RECORDING<br/>STOP_ALL_RECORDINGS / CHECK_DRM"| BG
    Popup <-->|"onChanged / get"| SessionStore
    Popup <-->|"set / get"| LocalStore
    BG <--> SessionStore
    BG --> LocalStore
    BG <-->|"INIT_RECORDER / TOGGLE_PAUSE_RECORDING<br/>HALT_RECORDER / HALT_ALL / CLEANUP_OPFS"| Offscreen
    BG <-->|"Fallback Tab + Pause + CLEANUP_OPFS"| Fallback
    Offscreen --> Engine
    Fallback --> Engine
    Engine --> Adapter
    Engine --> OPFS
    Engine --> Ebml
    Engine -->|"RECORDING_READY / LOW_STORAGE_HALT"| BG
    MainHook -->|"CustomEvent('__TSR_DRM_ACTIVE__')<br/>data-tsr-drm='true'"| IsoMon
    IsoMon -->|"DRM_DETECTED_MID_SESSION"| BG
    BG -->|"executeScript (allFrames: true)"| IsoMon
```

---

## 2. Web Audio API Tab + Microphone Mixing Graph (v1.2.0)

When `includeMic` is enabled, `recorder-engine.js` acquires microphone audio (`echoCancellation: true`, `noiseSuppression: true`, `autoGainControl: true`) inside a `try/catch` block (gracefully degrading to tab-only audio if denied or unavailable) and constructs an echo-free `AudioContext` mixing topology:

```mermaid
flowchart LR
    TabStream["Tab MediaStream<br/>(Audio + Video)"] -->|"Audio Track"| TabSource["MediaStreamAudioSourceNode<br/>(tabSource)"]
    MicStream["Mic MediaStream<br/>(getUserMedia Audio)"] -->|"Audio Track"| MicSource["MediaStreamAudioSourceNode<br/>(micSource)"]

    TabSource -->|"Recorded Mix"| MixDest["MediaStreamAudioDestinationNode<br/>(destNode)"]
    TabSource -->|"Chromium tabCapture Only<br/>(Local Playback Passthrough)"| Speakers["audioContext.destination<br/>(User Speakers)"]
    MicSource -->|"Recorded Mix ONLY<br/>(Never routed to speakers)"| MixDest

    TabStream -->|"Video Track"| Combined["Combined Recording MediaStream<br/>[...videoTracks, ...dest.stream.audioTracks]"]
    MixDest -->|"Mixed Audio Track"| Combined
    Combined --> Recorder["MediaRecorder -> OPFS writeQueue"]
```

- **Why `micSource` is never connected to `audioContext.destination`**: Connecting live microphone input to local speakers creates acoustic feedback/echo. Routing `micSource` solely to `destNode` mixes crystal-clear voiceover narration with tab audio in the recorded file while keeping speakers echo-free.
- **Full Resource Teardown (`cleanupSession(tabId)`)**: Disconnects `tabSource`, `micSource`, and `destNode`, closes `audioContext`, and stops all tracks across `session.stream`, `session.micStream`, and `session.recordingStream` so both tab-capture and OS microphone hardware indicators turn off immediately on stop.

---

## 3. Pause / Resume State & Active Footage Duration Math (v1.2.0)

Each `SessionContext` in `recorder-engine.js` (mirrored in `chrome.storage.session` `activeSessions`) tracks:

- `startedAt`: Epoch timestamp (`ms`) when `recorder.start(2000)` began.
- `isPaused`: Boolean flag (`false` when recording, `true` when paused).
- `pausedAt`: Epoch timestamp (`ms`) of the current pause start, or `null` when running.
- `totalPausedMs`: Cumulative milliseconds spent paused across all completed pause/resume cycles.

### Exact Active Duration Formula

1. **Live UI Timer (`updateTimers()` in `popup.js`)**:
   $$\text{activeElapsedMs} = \max\bigl(0,\; \text{now} - \text{startedAt} - \text{totalPausedMs} - (\text{isPaused} ? \text{now} - \text{pausedAt} : 0)\bigr)$$
   While paused, $\text{now}$ cancels out algebraically ($\text{pausedAt} - \text{startedAt} - \text{totalPausedMs}$), freezing the readout at `Paused — MM:SS` in `#status` and `#activeListSection`.
2. **EBML WebM Duration Header (`recorder.onstop`)**:
   $$\text{activeDurationMs} = \max\bigl(1,\; \text{stopTime} - \text{startedAt} - \bigl(\text{totalPausedMs} + (\text{pausedAt} \neq \text{null} ? \text{stopTime} - \text{pausedAt} : 0)\bigr)\bigr)$$
   Passed into `patchWebmDuration(recordedFile, activeDurationMs)` so the exported WebM container reflects the exact playable video duration rather than wall-clock time.

---

## 4. Layer Responsibilities

1. **Layer 1 — Stateless Popup UI (`popup/popup.html`, `popup/popup.js`)**: Hydrates `activeSessions` (`chrome.storage.session`) and user preferences (`videoBitsPerSecond`, `downloadSubfolder`, `includeMic` in `chrome.storage.local`); renders `#pauseBtn` alongside `#toggleBtn` during active capture; disables `#qualitySelect` and `#micCheckbox` while the active tab is recording.
2. **Layer 2 — Background Orchestrator (`background.js`)**: Coordinates `ensureOffscreen()`, `startCaptureForActiveTab()`, `togglePauseForTab(tabId)`, `stopCaptureForTab(tabId)`, and `stopAllCaptures()`; updates badge background (`#D93025` red vs. `#F9AB00` amber); handles `Alt+Shift+R`, `Alt+Shift+P`, and `Alt+Shift+X` shortcuts; enforces DRM & lifecycle watchdogs; and sanitizes download paths.
3. **Layer 3 — Capture Contexts & OPFS Engine (`offscreen.*`, `recorder-page.*`, `recorder-engine.js`, `capture-adapter.js`, `webm-duration-fix.js`)**: Manages stream acquisition, Web Audio mixing, `MediaRecorder` codec fallback, 2-second OPFS disk streaming, `150 MB + Math.ceil((bitrate / 8) * 30)` disk quota checks, and O(1)-memory EBML `Duration` patching.
4. **Layer 4 — EME DRM Defense (`drm-hook.js` + `background.js`)**: `MAIN`-world `HTMLMediaElement.prototype.setMediaKeys` hook at `document_start` + `ISOLATED`-world mid-session monitor.
5. **Build-Time Store Asset Pipeline (`scripts/generate-store-assets.mjs`)**: Deterministically renders anti-aliased `16×16`, `48×48`, and `128×128` icons (`icons/icon*.png`) and the `1280×800` promotional banner (`store-assets/promo-1280x800.png`) via SDF vector rasterization with `pngjs`; excluded from packaged extension `.zip` archives via `web-ext --ignore-files`.

---

## 5. Storage & State Partitioning

| Store | Key / Artifact | Lifecycle & Purpose |
| :--- | :--- | :--- |
| `chrome.storage.session` | `activeSessions` (`Record<tabId, { startedAt, title, isPaused, pausedAt, totalPausedMs }>`) | Ephemeral in-memory browser session state surviving MV3 service worker restarts; drives toolbar badge and stateless popup UI. |
| `chrome.storage.local` | `videoBitsPerSecond`, `downloadSubfolder`, `includeMic` | Persistent user preferences across browser restarts (`4000000` bps, `'TabRecordings'`, `false` defaults). |
| OPFS (`navigator.storage.getDirectory()`) | `rec-${tabId}-${startedAt}.${ext}` | Temporary disk-backed media buffer guarded by `activeOpfsNames`; deleted on `CLEANUP_OPFS` or swept on next startup. |

---

## 6. Security Boundaries

1. **Extension CSP Compliance**: All HTML documents load external `<script type="module">` files under MV3 `script-src 'self'`.
2. **XSS-Safe UI Rendering**: Untrusted tab titles are rendered strictly via `element.textContent`.
3. **Path Traversal & OS Device Hardening**: `sanitizeSubfolderPath` and `sanitizeFilenameSegment` strip `..`, slashes, control bytes, reserved punctuation (`<>:"/\|?*`), trailing dots/spaces, and Windows device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1–9`, `LPT1–9`).
4. **World Isolation**: `drm-hook.js` executes in `MAIN` world with zero `chrome.*` API capabilities and passes no untrusted event detail payloads across the `MAIN` -> `ISOLATED` boundary.
