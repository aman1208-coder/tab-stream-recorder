import { acquireMediaStream } from "./capture-adapter.js";
import { patchWebmDuration } from "./webm-duration-fix.js";

/**
 * @typedef {{
 *   audioContext: AudioContext,
 *   sourceNode: MediaStreamAudioSourceNode
 * }} AudioPassthrough
 *
 * @typedef {{
 *   tabId: number,
 *   title: string,
 *   opfsName: string,
 *   startedAt: number,
 *   stream: MediaStream,
 *   audioPassthrough: AudioPassthrough | null,
 *   recorder: MediaRecorder
 * }} ActiveRecorderEntry
 */

const CHUNK_TIMESLICE_MS = 2000;
const STORAGE_CHECK_CHUNK_INTERVAL = 5;
const MIN_FREE_DISK_BYTES = 150 * 1024 * 1024; // 150 MB
const HEADROOM_SECONDS = 30;
const DEFAULT_ESTIMATED_BYTES_PER_SEC = Math.ceil((2_500_000 + 128_000) / 8);

const MIME_CANDIDATES = [
  "video/mp4;codecs=avc1,opus",
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm",
];

/** @type {Set<string>} */
export const activeOpfsNames = new Set();

/** @type {Set<string>} */
const activeObjectUrls = new Set();

/** @type {Map<number, ActiveRecorderEntry>} */
export const sessions = new Map();

/** @type {Set<number>} */
const startingTabs = new Set();

/**
 * Create a `MediaRecorder` using the best supported container/codec combination.
 * Order: MP4 (AVC1+Opus) -> WebM (VP9+Opus) -> WebM (VP8+Opus) -> WebM -> browser default.
 *
 * @param {MediaStream} stream
 * @returns {MediaRecorder}
 */
export function createResilientRecorder(stream) {
  for (const mimeType of MIME_CANDIDATES) {
    if (
      typeof MediaRecorder !== "undefined" &&
      typeof MediaRecorder.isTypeSupported === "function" &&
      MediaRecorder.isTypeSupported(mimeType)
    ) {
      try {
        return new MediaRecorder(stream, { mimeType });
      } catch {
        // Candidate failed for this track configuration; fall through to next codec.
      }
    }
  }
  return new MediaRecorder(stream);
}

/**
 * Route captured tab audio through a Web Audio API `AudioContext` destination
 * so Chromium `tabCapture` keeps local tab playback audible to the user.
 *
 * @param {MediaStream} stream
 * @returns {Promise<AudioPassthrough | null>}
 */
export async function restoreAudio(stream) {
  if (stream.getAudioTracks().length === 0) {
    return null;
  }

  const audioContext = new AudioContext();
  if (audioContext.state === "suspended") {
    await audioContext.resume();
  }
  const sourceNode = audioContext.createMediaStreamSource(stream);
  sourceNode.connect(audioContext.destination);
  return { audioContext, sourceNode };
}

/**
 * Release all `MediaStream` tracks and Web Audio API nodes cleanly.
 *
 * @param {MediaStream | null} stream
 * @param {AudioPassthrough | null} audioPassthrough
 */
function releaseMediaResources(stream, audioPassthrough) {
  if (audioPassthrough) {
    try {
      audioPassthrough.sourceNode.disconnect();
    } catch {
      // Ignore disconnect errors on teardown.
    }
    if (audioPassthrough.audioContext.state !== "closed") {
      void audioPassthrough.audioContext.close().catch(() => {});
    }
  }

  if (stream) {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore already-stopped track errors.
      }
    }
  }
}

/**
 * Evaluate free storage space against the 150 MB floor + 30 seconds of bitrate headroom.
 *
 * @param {number} bytesWritten
 * @param {number} startedAt
 * @returns {Promise<{ low: boolean, freeBytes: number, requiredBytes: number }>}
 */
async function checkStorageHeadroom(bytesWritten, startedAt) {
  if (!navigator.storage || typeof navigator.storage.estimate !== "function") {
    return {
      low: false,
      freeBytes: Number.POSITIVE_INFINITY,
      requiredBytes: MIN_FREE_DISK_BYTES,
    };
  }

  try {
    const estimate = await navigator.storage.estimate();
    const quota = estimate.quota;
    const usage = estimate.usage;
    if (
      typeof quota !== "number" ||
      typeof usage !== "number" ||
      !Number.isFinite(quota) ||
      quota <= 0
    ) {
      return {
        low: false,
        freeBytes: Number.POSITIVE_INFINITY,
        requiredBytes: MIN_FREE_DISK_BYTES,
      };
    }

    const freeBytes = Math.max(0, quota - usage);
    const elapsedSec = Math.max(1, (Date.now() - startedAt) / 1000);
    const bytesPerSec =
      bytesWritten > 0 ? bytesWritten / elapsedSec : DEFAULT_ESTIMATED_BYTES_PER_SEC;
    const headroomBytes = Math.ceil(bytesPerSec * HEADROOM_SECONDS);
    const requiredBytes = MIN_FREE_DISK_BYTES + headroomBytes;

    return {
      low: freeBytes < requiredBytes,
      freeBytes,
      requiredBytes,
    };
  } catch {
    return {
      low: false,
      freeBytes: Number.POSITIVE_INFINITY,
      requiredBytes: MIN_FREE_DISK_BYTES,
    };
  }
}

/**
 * Sweep orphaned OPFS recording files on startup without touching files in `activeOpfsNames`.
 * @returns {Promise<void>}
 */
export async function sweepOrphanedOpfsFiles() {
  if (!navigator.storage || typeof navigator.storage.getDirectory !== "function") {
    return;
  }

  try {
    const root = await navigator.storage.getDirectory();
    const iterableRoot = /** @type {{ entries?: () => AsyncIterable<[string, FileSystemHandle]> }} */ (
      /** @type {unknown} */ (root)
    );
    if (typeof iterableRoot.entries !== "function") {
      return;
    }

    for await (const [name, handle] of iterableRoot.entries()) {
      if (handle.kind === "file" && !activeOpfsNames.has(name)) {
        try {
          await root.removeEntry(name);
        } catch {
          // Ignore locked or already-removed file handles.
        }
      }
    }
  } catch {
    // Ignore if OPFS enumeration is unavailable in this environment.
  }
}

/**
 * Revoke a blob Object URL and delete its backing OPFS temporary file after download finishes.
 *
 * @param {string | undefined | null} url
 * @param {string | undefined | null} opfsName
 * @returns {Promise<void>}
 */
export async function removeOpfsArtifact(url, opfsName) {
  if (typeof url === "string" && url.length > 0) {
    if (activeObjectUrls.has(url)) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke error.
      }
      activeObjectUrls.delete(url);
    }
  }

  if (typeof opfsName === "string" && opfsName.length > 0) {
    activeOpfsNames.delete(opfsName);
    if (navigator.storage && typeof navigator.storage.getDirectory === "function") {
      try {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(opfsName);
      } catch {
        // Ignore if entry does not exist in this context or was already deleted.
      }
    }
  }
}

/**
 * Initialize a disk-backed OPFS recording session for a tab or display stream.
 *
 * @param {{
 *   tabId: number,
 *   streamId?: string,
 *   title?: string,
 *   sourceContext?: "offscreen" | "recorder-page",
 *   onStopCallback?: (info: { tabId: number, haltedForLowStorage: boolean }) => void
 * }} options
 * @returns {Promise<{
 *   ok: boolean,
 *   startedAt?: number,
 *   mimeType?: string,
 *   extension?: string,
 *   opfsName?: string,
 *   code?: string,
 *   error?: string
 * }>}
 */
export async function initRecorder({
  tabId,
  streamId,
  title,
  sourceContext = "offscreen",
  onStopCallback,
}) {
  if (sessions.has(tabId) || startingTabs.has(tabId)) {
    return { ok: false, error: "Recording is already active for this tab." };
  }

  startingTabs.add(tabId);

  const resolvedTitle = title && title.trim() ? title.trim() : `Tab ${tabId}`;
  const preflightTime = Date.now();
  const preflight = await checkStorageHeadroom(0, preflightTime);

  if (preflight.low) {
    const freeMb = Math.floor(preflight.freeBytes / (1024 * 1024));
    const reason = `Insufficient free disk space (${freeMb} MB available; requires 150 MB + 30s bitrate headroom).`;
    void chrome.runtime
      .sendMessage({
        type: "LOW_STORAGE_HALT",
        tabId,
        title: resolvedTitle,
        freeBytes: preflight.freeBytes,
        requiredBytes: preflight.requiredBytes,
        reason,
      })
      .catch(() => {});
    startingTabs.delete(tabId);
    return { ok: false, code: "LOW_STORAGE_HALT", error: reason };
  }

  /** @type {MediaStream | null} */
  let stream = null;
  /** @type {AudioPassthrough | null} */
  let audioPassthrough = null;
  /** @type {string} */
  let opfsName = "";
  /** @type {FileSystemWritableFileStream | null} */
  let writable = null;

  try {
    stream = await acquireMediaStream({ streamId });

    // Only route audio to AudioContext.destination for Chromium tabCapture where local tab audio is muted.
    if (typeof streamId === "string" && streamId.length > 0) {
      audioPassthrough = await restoreAudio(stream);
    }

    const recorder = createResilientRecorder(stream);
    const mimeType = recorder.mimeType || "video/webm";
    const extension = mimeType.toLowerCase().includes("mp4") ? "mp4" : "webm";

    const startedAt = Date.now();
    opfsName = `rec-${tabId}-${startedAt}.${extension}`;
    activeOpfsNames.add(opfsName);

    const opfsRoot = await navigator.storage.getDirectory();
    const fileHandle = await opfsRoot.getFileHandle(opfsName, { create: true });
    writable = await fileHandle.createWritable();

    const capturedStream = stream;
    const capturedAudioPassthrough = audioPassthrough;
    const capturedWritable = writable;
    const capturedOpfsName = opfsName;

    /** @type {Promise<void>} */
    let writeQueue = Promise.resolve();
    let bytesWritten = 0;
    let chunkCount = 0;
    let haltedForLowStorage = false;
    let writerClosed = false;

    /**
     * @param {number} freeBytes
     * @param {number} requiredBytes
     */
    const triggerLowStorageHalt = (freeBytes, requiredBytes) => {
      if (haltedForLowStorage) {
        return;
      }
      haltedForLowStorage = true;
      const freeMb = Math.floor(freeBytes / (1024 * 1024));
      const reason = `Recording stopped automatically because free disk space dropped to ${freeMb} MB (below 150 MB + 30s headroom).`;
      void chrome.runtime
        .sendMessage({
          type: "LOW_STORAGE_HALT",
          tabId,
          title: resolvedTitle,
          freeBytes,
          requiredBytes,
          reason,
        })
        .catch(() => {});
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // Ignore if recorder already transitioned to inactive.
        }
      }
    };

    recorder.ondataavailable = (event) => {
      if (!event.data || event.data.size === 0) {
        return;
      }
      const chunk = event.data;
      chunkCount += 1;
      const chunkIndex = chunkCount;

      writeQueue = writeQueue.then(async () => {
        if (writerClosed) {
          return;
        }
        try {
          await capturedWritable.write(chunk);
          bytesWritten += chunk.size;
        } catch {
          triggerLowStorageHalt(0, MIN_FREE_DISK_BYTES);
          return;
        }

        if (chunkIndex % STORAGE_CHECK_CHUNK_INTERVAL === 0 && !haltedForLowStorage) {
          const check = await checkStorageHeadroom(bytesWritten, startedAt);
          if (check.low) {
            triggerLowStorageHalt(check.freeBytes, check.requiredBytes);
          }
        }
      });
    };

    recorder.onstop = () => {
      sessions.delete(tabId);
      releaseMediaResources(capturedStream, capturedAudioPassthrough);
      if (typeof onStopCallback === "function") {
        try {
          onStopCallback({ tabId, haltedForLowStorage });
        } catch {
          // Ignore UI callback errors.
        }
      }

      void (async () => {
        try {
          await writeQueue;
          writerClosed = true;
          await capturedWritable.close();

          const recordedFile = await fileHandle.getFile();
          if (recordedFile.size === 0) {
            await removeOpfsArtifact(null, capturedOpfsName);
            return;
          }

          const durationMs = Math.max(1, Date.now() - startedAt);
          const finalBlob =
            extension === "webm"
              ? await patchWebmDuration(recordedFile, durationMs)
              : recordedFile;

          const url = URL.createObjectURL(finalBlob);
          activeObjectUrls.add(url);

          await chrome.runtime.sendMessage({
            type: "RECORDING_READY",
            tabId,
            title: resolvedTitle,
            url,
            opfsName: capturedOpfsName,
            mimeType,
            extension,
            durationMs,
            sourceContext,
          });
        } catch {
          await removeOpfsArtifact(null, capturedOpfsName);
        }
      })();
    };

    for (const track of capturedStream.getTracks()) {
      track.addEventListener("ended", () => {
        if (recorder.state !== "inactive") {
          try {
            recorder.stop();
          } catch {
            // Ignore already-stopped state.
          }
        }
      });
    }

    recorder.start(CHUNK_TIMESLICE_MS);

    sessions.set(tabId, {
      tabId,
      title: resolvedTitle,
      opfsName: capturedOpfsName,
      startedAt,
      stream: capturedStream,
      audioPassthrough: capturedAudioPassthrough,
      recorder,
    });

    return {
      ok: true,
      startedAt,
      mimeType,
      extension,
      opfsName: capturedOpfsName,
    };
  } catch (err) {
    releaseMediaResources(stream, audioPassthrough);
    if (writable) {
      try {
        await writable.abort();
      } catch {
        // Ignore abort error.
      }
    }
    if (opfsName) {
      await removeOpfsArtifact(null, opfsName);
    }
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  } finally {
    startingTabs.delete(tabId);
  }
}

/**
 * Halt an active recording session for `tabId`, flushing pending OPFS writes and triggering `RECORDING_READY`.
 *
 * @param {number} tabId
 * @returns {{ ok: boolean }}
 */
export function haltRecorder(tabId) {
  const active = sessions.get(tabId);
  if (active && active.recorder.state !== "inactive") {
    try {
      active.recorder.stop();
    } catch {
      // Ignore if already stopping.
    }
  }
  return { ok: true };
}

/**
 * Halt all active recording sessions in this capture context.
 *
 * @returns {{ ok: boolean, stoppedCount: number }}
 */
export function haltAllRecorders() {
  const activeEntries = Array.from(sessions.values());
  for (const entry of activeEntries) {
    if (entry.recorder.state !== "inactive") {
      try {
        entry.recorder.stop();
      } catch {
        // Ignore if already stopping.
      }
    }
  }
  return { ok: true, stoppedCount: activeEntries.length };
}
