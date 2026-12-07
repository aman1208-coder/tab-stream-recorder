# Phase 2 Prompt Playbook — OPFS Disk Streaming, Fallback Capture & WebM Duration Patcher

## Objective

Eliminate heap memory growth on multi-hour recordings by streaming chunks to the Origin Private File System (OPFS), add `getDisplayMedia` fallback support for Firefox and Safari, and patch live WebM EBML `Duration` headers so exported WebM files are immediately seekable.

---

## Prompt Specification

1. **Cross-Browser Capture Adapter (`capture-adapter.js`)**
   - Export `isChromiumTabCaptureSupported()` and `acquireMediaStream({ streamId })`.
   - Use `navigator.mediaDevices.getUserMedia` with `chromeMediaSource: 'tab'` when `streamId` is present; fall back to `navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 60 } }, audio: true })` otherwise.
2. **EBML WebM Duration Patcher (`webm-duration-fix.js`)**
   - Export `patchWebmDuration(blob, durationMs)` to inspect the leading header slice, locate the EBML `Info` (`0x1549A966`) section, read `TimecodeScale` (`0x2AD7B1`), and inject or update the 11-byte `Duration` (`0x4489` + `0x88` + Float64) element without loading large OPFS files into RAM.
3. **OPFS Streaming Recorder Engine (`recorder-engine.js`)**
   - Implement `createResilientRecorder` cascading across `video/mp4;codecs=avc1,opus`, `video/webm;codecs=vp9,opus`, `video/webm;codecs=vp8,opus`, `video/webm`, and browser default.
   - Stream 2-second `MediaRecorder` chunks to OPFS (`navigator.storage.getDirectory()` -> `getFileHandle` -> `createWritable()`) via a serialized `Promise` `writeQueue`.
   - Run pre-flight and periodic (every 5 chunks / ~10s) `navigator.storage.estimate()` checks, emitting `LOW_STORAGE_HALT` when free space drops below `150 MB + 30s bitrate headroom`.
   - Implement startup `sweepOrphanedOpfsFiles()` guarded by `activeOpfsNames`, `removeOpfsArtifact(url, opfsName)`, and Web Audio `restoreAudio(stream)`.
4. **Offscreen & Fallback Capture Pages (`offscreen.*`, `recorder-page.*`, `background.js`)**
   - Delegate `INIT_RECORDER`, `HALT_RECORDER`, and `CLEANUP_OPFS` in `offscreen.js` to `recorder-engine.js`.
   - Add CSP-compliant `recorder-page.html` and `recorder-page.js` for browsers without `chrome.tabCapture`, route fallback browsers from `background.js`, surface `LOW_STORAGE_HALT` notifications, and forward `CLEANUP_OPFS` on `chrome.downloads.onChanged`.

---

## Validation Gate

- `npm run lint`, `npm run typecheck`, and `npm run validate:ext` all exit with code `0`.
- Binary EBML unit test confirms 11-byte Float64 `Duration` injection, in-place re-patching, and custom `TimecodeScale` scaling.
