# Phase 5 Prompt Playbook — Quality Selector, Sanitized Subfolder Exports & v1.1.0 Documentation

## Objective

Add persistent video bitrate presets and cross-platform sanitized download subfolders, finalize v1.1.0 architecture and QA documentation, and verify release `.zip` packaging.

---

## Prompt Specification

1. **Persistent Popup Preferences (`popup/popup.html` & `popup/popup.js`)**
   - Add **Video Quality** selector (`#qualitySelect`) with `2000000` (`720p — Balanced (2 Mbps)`), `4000000` (`1080p — High (4 Mbps)`, default), and `8000000` (`Source — Max (8 Mbps)`), persisted in `chrome.storage.local` (`videoBitsPerSecond`) and disabled while the active tab is recording.
   - Add **Save Folder** input (`#subfolderInput`, `maxlength="40"`, placeholder `"Downloads root"`), defaulting to `'TabRecordings'` and persisted in `chrome.storage.local` (`downloadSubfolder`).
2. **Bitrate-Aware Recorder Engine (`recorder-engine.js`)**
   - Accept `videoBitsPerSecond` (default `4_000_000`) in `startRecordingSession()`, pass it into `createResilientRecorder(stream, bitrate)`, and scale required free disk headroom to `150 MB + Math.ceil((bitrate / 8) * 30)`.
3. **Cross-Platform Filename & Subfolder Sanitization (`background.js`)**
   - Read `videoBitsPerSecond` from `chrome.storage.local` in `startCaptureForActiveTab()` and pass it to `offscreen.js`.
   - Implement `sanitizeFilenameSegment(rawTitle, maxLength = 60)` (stripping `<>:"/\|?*` + control chars, collapsing underscores, and guarding Windows reserved device names `CON`, `PRN`, `AUX`, `NUL`, `COM1–9`, `LPT1–9`), `sanitizeSubfolderPath(rawFolder)`, `formatLocalTimestamp()`, and `buildDownloadFilename(tabTitle, mimeType, rawSubfolder)`.
   - Capture the live session title in `RECORDING_READY` before deleting `activeSessions[msg.tabId]` and export to `<SaveFolder>/<Sanitized_Title>_<YYYY-MM-DD_HH-mm-ss>.<ext>`.
4. **Release Documentation & Packaging**
   - Author root `README.md`, `docs/ARCHITECTURE.md`, `docs/PROJECT_DOCUMENTARY.md`, and `docs/prompts/phase-1.md` through `docs/prompts/phase-5.md`.
   - Verify `npm run lint`, `npm run typecheck`, `npm run validate:ext`, and `npm run build:zip` succeed with exit code `0` while `web-ext-artifacts/` stays gitignored.

---

## Validation Gate

- `npm run lint`, `npm run typecheck`, `npm run validate:ext`, and `npm run build:zip` all pass with exit code `0`.
- `git status` confirms `web-ext-artifacts/` is ignored before committing and pushing to `origin main`.
