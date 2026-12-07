# Architecture Guide — Tab Stream Recorder (v1.1.0)

## 1. High-Level 4-Layer MV3 Design

Manifest V3 replaces persistent background pages with ephemeral service workers that terminate after ~30 seconds of inactivity and lack DOM/media APIs (`MediaRecorder`, `AudioContext`, `URL.createObjectURL`). **Tab Stream Recorder** solves long-running, multi-gigabyte, multi-tab recording through four cleanly decoupled layers:

```mermaid
flowchart TD
    subgraph L1["Layer 1: Stateless Popup UI (popup/popup.html, popup/popup.js)"]
        Popup["Popup Controller<br/>500ms Shared Timer Loop<br/>Quality & Subfolder Prefs"]
    end

    subgraph L2["Layer 2: Background Service Worker / Event Page (background.js)"]
        BG["Session & Shortcut Orchestrator<br/>ensureOffscreen() Promise Lock<br/>DRM & Tab/Window Watchdogs<br/>Sanitized Download Manager"]
        SessionStore[("chrome.storage.session<br/>activeSessions")]
        LocalStore[("chrome.storage.local<br/>videoBitsPerSecond<br/>downloadSubfolder")]
    end

    subgraph L3["Layer 3: Capture Contexts & OPFS Engine"]
        Offscreen["offscreen.html + offscreen.js<br/>(Chromium tabCapture)"]
        Fallback["recorder-page.html + recorder-page.js<br/>(Firefox/Safari getDisplayMedia)"]
        Engine["recorder-engine.js<br/>Resilient Codec Selector<br/>AudioContext Passthrough<br/>2s Serialized OPFS writeQueue<br/>150MB + 30s Headroom Monitor"]
        Adapter["capture-adapter.js"]
        Ebml["webm-duration-fix.js<br/>64KB Header EBML Patcher"]
        OPFS[("Origin Private File System<br/>rec-{tabId}-{startedAt}.{ext}")]
    end

    subgraph L4["Layer 4: Content-Script EME Defense"]
        MainHook["drm-hook.js (MAIN World, document_start)<br/>HTMLMediaElement.prototype.setMediaKeys Hook"]
        IsoMon["Injected Mid-Session Monitor (ISOLATED World)<br/>__TSR_DRM_ACTIVE__ + MutationObserver + 1.5s Poll"]
    end

    Popup <-->|"START_RECORDING / STOP_RECORDING<br/>STOP_ALL_RECORDINGS / CHECK_DRM"| BG
    Popup <-->|"onChanged / get"| SessionStore
    Popup <-->|"set / get"| LocalStore
    BG <--> SessionStore
    BG --> LocalStore
    BG <-->|"INIT_RECORDER / HALT_RECORDER<br/>HALT_ALL_RECORDERS / CLEANUP_OPFS"| Offscreen
    BG <-->|"Fallback Tab + CLEANUP_OPFS"| Fallback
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

## 2. Layer Responsibilities

### Layer 1: Stateless Popup UI (`popup/popup.html`, `popup/popup.js`)

- Holds **zero authoritative state**; opening and closing the popup never interrupts recordings.
- Hydrates active sessions from `chrome.storage.session` (`activeSessions`) and user preferences (`videoBitsPerSecond`, `downloadSubfolder`) from `chrome.storage.local`.
- Runs an idle pre-flight `CHECK_DRM` query when opened on an unrecorded tab; displays `#warning` and disables `#toggleBtn` if DRM or a restricted URL is detected.
- Renders `#activeListSection` using XSS-safe `document.createElement` + `textContent` calls, updating all timers on a single shared `500ms` interval, supporting one-click tab/window focusing (`chrome.tabs.update` + `chrome.windows.update`), per-tab **Stop**, and **Stop All**.

### Layer 2: Background Orchestrator & Watchdogs (`background.js`)

- **Promise-Locked Offscreen Provisioning (`ensureOffscreen()`)**: Queries `chrome.runtime.getContexts` and serializes `chrome.offscreen.createDocument` behind a module-level `creatingOffscreen` promise so `offscreen.html`'s `onMessage` listener is guaranteed ready before `chrome.tabCapture.getMediaStreamId()` generates a short-lived consumer stream token.
- **Finalization Guard (`finalizingTabs`)**: Tracks tabs currently flushing OPFS write queues between `HALT_RECORDER` and `RECORDING_READY` so `maybeCloseOffscreen()` never tears down the offscreen document while another concurrent tab finishes encoding or downloading.
- **Lifecycle Watchdogs**:
  - `chrome.tabs.onUpdated`: Halts capture if a recorded tab navigates to a restricted URL, syncs live tab title updates to `activeSessions`, and re-injects the mid-session DRM monitor after full page reloads.
  - `chrome.tabs.onRemoved`: Halts capture and cleans up session state if a recorded tab (or fallback capture tab) closes.
  - `chrome.windows.onFocusChanged`: Warns the user once per window via `chrome.notifications` when a browser window hosting an active recording is minimized.
  - `chrome.commands.onCommand`: Handles global `toggle-recording` (`Alt+Shift+R`) and `stop-all-recordings` (`Alt+Shift+X`) shortcuts.
- **Cross-Platform Path Sanitization**: `sanitizeFilenameSegment`, `sanitizeSubfolderPath`, `formatLocalTimestamp`, and `buildDownloadFilename` produce clean `<SaveFolder>/<Sanitized_Title>_<YYYY-MM-DD_HH-mm-ss>.<ext>` paths and forward `CLEANUP_OPFS` upon `chrome.downloads.onChanged` completion/interruption.

### Layer 3: Capture Contexts, OPFS Engine & EBML Patcher

- **`capture-adapter.js`**: Abstracts Chromium's `chromeMediaSource: 'tab'` `getUserMedia` constraints versus standard `navigator.mediaDevices.getDisplayMedia` fallback for Firefox and Safari.
- **`recorder-engine.js`**:
  - **Codec Cascade (`createResilientRecorder`)**: Probes `video/mp4;codecs=avc1,opus` -> `video/webm;codecs=vp9,opus` -> `video/webm;codecs=vp8,opus` -> `video/webm` -> browser default with `videoBitsPerSecond`.
  - **Audio Passthrough (`restoreAudio`)**: Connects captured Chromium tab audio tracks to an `AudioContext.destination` so Chrome's tab-capture mute behavior does not silence local speakers.
  - **OPFS Disk Streaming**: Streams 2-second `MediaRecorder` chunks sequentially through a `Promise` `writeQueue` into `rec-${tabId}-${startedAt}.${ext}` inside OPFS, keeping JavaScript heap usage flat across multi-hour recordings.
  - **Storage Quota Protection**: Checks `navigator.storage.estimate()` pre-flight and every 5 chunks (~10s), stopping cleanly with `LOW_STORAGE_HALT` when free space drops below `150 MB + Math.ceil((bitrate / 8) * 30)`.
- **`webm-duration-fix.js`**: Inspects only the first 64 KB of a finalized OPFS `File`, walks EBML VINT headers (`EBML` `0x1A45DFA3` -> `Segment` `0x18538067` -> `Info` `0x1549A966`), reads `TimecodeScale` (`0x2AD7B1`), injects or updates the 11-byte Float64 `Duration` (`0x4489` + `0x88` + Float64), and returns a zero-copy `new Blob([beforeInfo, newInfoElement, blob.slice(infoEnd)])`.

### Layer 4: Multi-World EME DRM Detection (`drm-hook.js` + `background.js`)

- **`MAIN` World (`drm-hook.js`)**: Runs at `document_start` in `all_frames: true`, wrapping `HTMLMediaElement.prototype.setMediaKeys`. Even if a video player mounts inside a `attachShadow({ mode: 'closed' })` root where DOM traversal cannot reach the `<video>` node, calling `setMediaKeys(nonNull)` sets `window.__tsrDrmDetected = true`, marks `data-tsr-drm="true"`, and dispatches `CustomEvent('__TSR_DRM_ACTIVE__')`.
- **`ISOLATED` World Monitor**: Listens to `__TSR_DRM_ACTIVE__`, observes DOM mutations, and polls open Shadow DOM `media.mediaKeys !== null` every `1.5s`, notifying `background.js` via `DRM_DETECTED_MID_SESSION` to halt capture immediately while saving earlier non-DRM footage.

---

## 3. End-to-End Recording Data Flow

```mermaid
sequenceDiagram
    participant U as User / Popup
    participant BG as background.js
    participant Tab as Target Tab (MAIN + ISOLATED)
    participant Off as offscreen.js + recorder-engine.js
    participant OPFS as OPFS Disk File
    participant DL as chrome.downloads

    U->>BG: START_RECORDING (tabId)
    BG->>Tab: executeScript checkTabForDrm (allFrames)
    Tab-->>BG: { drmDetected: false, restricted: false }
    BG->>BG: Read videoBitsPerSecond + ensureOffscreen()
    BG->>BG: tabCapture.getMediaStreamId({ targetTabId })
    BG->>Off: INIT_RECORDER (tabId, streamId, videoBitsPerSecond)
    Off->>Off: Check 150MB + 30s headroom & acquireMediaStream
    Off->>Off: restoreAudio() + createResilientRecorder()
    Off->>OPFS: createWritable("rec-{tabId}-{ts}.{ext}")
    Off-->>BG: { ok: true, startedAt }
    BG->>BG: Save activeSessions & updateBadgeCount (#D93025)
    BG->>Tab: startMidSessionDrmMonitor()

    loop Every 2s chunk (storage check every 5 chunks)
        Off->>OPFS: writeQueue -> writable.write(chunk)
    end

    U->>BG: STOP_RECORDING (tabId) / Alt+Shift+R
    BG->>Tab: stopMidSessionDrmMonitor()
    BG->>Off: HALT_RECORDER (tabId)
    Off->>OPFS: await writeQueue -> writable.close()
    Off->>Off: patchWebmDuration(file, durationMs) + createObjectURL
    Off->>BG: RECORDING_READY (tabId, url, opfsName, mimeType)
    BG->>DL: downloads.download("<Folder>/<Title>_<Timestamp>.<ext>")
    DL-->>BG: downloads.onChanged (state: "complete")
    BG->>Off: CLEANUP_OPFS (url, opfsName)
    Off->>OPFS: revokeObjectURL(url) + root.removeEntry(opfsName)
    BG->>BG: maybeCloseOffscreen() if idle
```

---

## 4. Storage & State Partitioning

| Store | Key / Artifact | Lifecycle & Purpose |
| :--- | :--- | :--- |
| `chrome.storage.session` | `activeSessions` (`Record<tabId, { startedAt, title }>`) | Ephemeral in-memory browser session state surviving MV3 service worker restarts; drives toolbar badge and stateless popup UI. |
| `chrome.storage.local` | `videoBitsPerSecond`, `downloadSubfolder` | Persistent user preferences across browser restarts (`4000000` bps and `'TabRecordings'` defaults). |
| OPFS (`navigator.storage.getDirectory()`) | `rec-${tabId}-${startedAt}.${ext}` | Temporary disk-backed media buffer guarded by `activeOpfsNames`; deleted on `CLEANUP_OPFS` or swept on next startup if browser crashed. |

---

## 5. Security Boundaries

1. **Extension CSP Compliance**: All HTML documents (`popup/popup.html`, `offscreen.html`, `recorder-page.html`) load external `<script type="module">` files under MV3 `script-src 'self'`.
2. **XSS-Safe UI Rendering**: Tab titles come from untrusted web pages and are rendered strictly via `element.textContent` and sanitized before reaching `chrome.downloads.download`.
3. **Path Traversal & OS Device Hardening**: `sanitizeSubfolderPath` and `sanitizeFilenameSegment` strip `..`, slashes, control bytes (`0x00–0x1F`, `0x7F`), reserved punctuation (`<>:"/\|?*`), trailing dots/spaces, and Windows device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1–9`, `LPT1–9`).
4. **World Isolation**: `drm-hook.js` executes in `MAIN` world with zero `chrome.*` API capabilities and passes no untrusted event detail payloads across the `MAIN` -> `ISOLATED` boundary.
