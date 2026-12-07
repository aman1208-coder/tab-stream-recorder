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
 *   pausedAt: number | null,
 *   totalPausedMs: number,
 *   videoBitsPerSecond: number,
 *   includeMic: boolean,
 *   stream: MediaStream,
 *   recordingStream: MediaStream,
 *   micStream: MediaStream | null,
 *   audioContext: AudioContext | null,
 *   tabSource: MediaStreamAudioSourceNode | null,
 *   micSource: MediaStreamAudioSourceNode | null,
 *   destNode: MediaStreamAudioDestinationNode | null,
 *   recorder: MediaRecorder
 * }} SessionContext
 */

export const DEFAULT_VIDEO_BITS_PER_SECOND = 4_000_000;

const CHUNK_TIMESLICE_MS = 2000;
const STORAGE_CHECK_CHUNK_INTERVAL = 5;
const MIN_FREE_DISK_BYTES = 150 * 1024 * 1024; // 150 MB
const HEADROOM_SECONDS = 30;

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

/** @type {Map<number, SessionContext>} */
export const sessions = new Map();

/** @type {Set<number>} */
const startingTabs = new Set();

/**
 * Normalize a candidate bitrate in bits per second, falling back to `4_000_000` (4 Mbps).
 *
 * @param {unknown} rawBitrate
 * @returns {number}
 */
function normalizeBitrate(rawBitrate) {
  const numeric = typeof rawBitrate === "number" ? rawBitrate : Number(rawBitrate);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.round(numeric);
  }
  return DEFAULT_VIDEO_BITS_PER_SECOND;
}

/**
 * Create a `MediaRecorder` using the best supported container/codec combination and target bitrate.
 * Order: MP4 (AVC1+Opus) -> WebM (VP9+Opus) -> WebM (VP8+Opus) -> WebM -> browser default.
 *
 * @param {MediaStream} stream
 * @param {number} [bitrate]
 * @returns {MediaRecorder}
 */
export function createResilientRecorder(stream, bitrate = DEFAULT_VIDEO_BITS_PER_SECOND) {
  const videoBitsPerSecond = normalizeBitrate(bitrate);

  for (const mimeType of MIME_CANDIDATES) {
    if (
      typeof MediaRecorder !== "undefined" &&
      typeof MediaRecorder.isTypeSupported === "function" &&
      MediaRecorder.isTypeSupported(mimeType)
    ) {
      try {
        return new MediaRecorder(stream, { mimeType, videoBitsPerSecond });
      } catch {
        // Candidate failed for this track configuration; fall through to next codec.
      }
    }
  }

  try {
    return new MediaRecorder(stream, { videoBitsPerSecond });
  } catch {
    return new MediaRecorder(stream);
  }
}

/**
 * Standalone helper to route captured tab audio through a Web Audio API `AudioContext` destination.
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
 * Stop all tracks across tab, microphone, and mixed streams and close Web Audio graph resources.
 *
 * @param {{
 *   stream?: MediaStream | null,
 *   recordingStream?: MediaStream | null,
 *   micStream?: MediaStream | null,
 *   audioContext?: AudioContext | null,
 *   tabSource?: MediaStreamAudioSourceNode | null,
 *   micSource?: MediaStreamAudioSourceNode | null,
 *   destNode?: MediaStreamAudioDestinationNode | null
 * }} resources
 */
function releaseAudioAndStreamResources(resources) {
  const { stream, recordingStream, micStream, audioContext, tabSource, micSource, destNode } =
    resources;

  for (const node of [tabSource, micSource, destNode]) {
    if (node) {
      try {
        node.disconnect();
      } catch {
        // Ignore disconnect errors during teardown.
      }
    }
  }

  if (audioContext && audioContext.state !== "closed") {
    void audioContext.close().catch(() => {});
  }

  for (const mediaStream of [stream, micStream, recordingStream]) {
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore already-stopped track errors.
        }
      }
    }
  }
}

/**
 * Clean up an active or stopping `SessionContext` by `tabId`: stops all tracks on
 * `session.micStream` and `session.stream` and closes `session.audioContext`.
 *
 * @param {number} tabId
 */
export function cleanupSession(tabId) {
  const session = sessions.get(tabId);
  if (!session) {
    return;
  }
  sessions.delete(tabId);
  releaseAudioAndStreamResources(session);
}

/**
 * Evaluate free storage space against `150 MB + Math.ceil((bitrate / 8) * 30)`
 * (and observed active byte rate if higher).
 *
 * @param {number} bitrate
 * @param {number} bytesWritten
 * @param {number} activeElapsedMs
 * @returns {Promise<{ low: boolean, freeBytes: number, requiredBytes: number }>}
 */
async function checkStorageHeadroom(bitrate, bytesWritten, activeElapsedMs) {
  const targetBitrate = normalizeBitrate(bitrate);
  const configuredHeadroom = Math.ceil((targetBitrate / 8) * HEADROOM_SECONDS);
  const baseRequiredBytes = MIN_FREE_DISK_BYTES + configuredHeadroom;

  if (!navigator.storage || typeof navigator.storage.estimate !== "function") {
    return {
      low: false,
      freeBytes: Number.POSITIVE_INFINITY,
      requiredBytes: baseRequiredBytes,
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
        requiredBytes: baseRequiredBytes,
      };
    }

    const freeBytes = Math.max(0, quota - usage);
    const elapsedSec = Math.max(1, activeElapsedMs / 1000);
    const observedHeadroom =
      bytesWritten > 0 ? Math.ceil((bytesWritten / elapsedSec) * HEADROOM_SECONDS) : 0;
    const headroomBytes = Math.max(configuredHeadroom, observedHeadroom);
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
      requiredBytes: baseRequiredBytes,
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
 * Start a disk-backed OPFS recording session with optional Web Audio API microphone + tab audio mixing.
 *
 * @param {{
 *   tabId: number,
 *   streamId?: string,
 *   title?: string,
 *   videoBitsPerSecond?: number,
 *   includeMic?: boolean,
 *   sourceContext?: "offscreen" | "recorder-page",
 *   onStopCallback?: (info: { tabId: number, haltedForLowStorage: boolean }) => void
 * }} options
 * @returns {Promise<{
 *   ok: boolean,
 *   startedAt?: number,
 *   mimeType?: string,
 *   extension?: string,
 *   opfsName?: string,
 *   videoBitsPerSecond?: number,
 *   micActive?: boolean,
 *   code?: string,
 *   error?: string
 * }>}
 */
export async function startRecordingSession({
  tabId,
  streamId,
  title,
  videoBitsPerSecond = DEFAULT_VIDEO_BITS_PER_SECOND,
  includeMic = false,
  sourceContext = "offscreen",
  onStopCallback,
}) {
  if (sessions.has(tabId) || startingTabs.has(tabId)) {
    return { ok: false, error: "Recording is already active for this tab." };
  }

  startingTabs.add(tabId);

  const bitrate = normalizeBitrate(videoBitsPerSecond);
  const resolvedTitle = title && title.trim() ? title.trim() : `Tab ${tabId}`;
  const preflight = await checkStorageHeadroom(bitrate, 0, 0);

  if (preflight.low) {
    const freeMb = Math.floor(preflight.freeBytes / (1024 * 1024));
    const reqMb = Math.ceil(preflight.requiredBytes / (1024 * 1024));
    const reason = `Insufficient free disk space (${freeMb} MB available; requires at least ${reqMb} MB for 150 MB floor + 30s bitrate headroom).`;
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
  let tabStream = null;
  /** @type {MediaStream | null} */
  let micStream = null;
  /** @type {MediaStream | null} */
  let recordingStream = null;
  /** @type {AudioContext | null} */
  let audioContext = null;
  /** @type {MediaStreamAudioSourceNode | null} */
  let tabSource = null;
  /** @type {MediaStreamAudioSourceNode | null} */
  let micSource = null;
  /** @type {MediaStreamAudioDestinationNode | null} */
  let destNode = null;
  /** @type {string} */
  let opfsName = "";
  /** @type {FileSystemWritableFileStream | null} */
  let writable = null;

  try {
    tabStream = await acquireMediaStream({ streamId });

    if (includeMic) {
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
      } catch {
        // Gracefully fall back to tab-only audio if microphone permission is denied or unavailable.
        micStream = null;
      }
    }

    const shouldRestoreLocalPlayback = typeof streamId === "string" && streamId.length > 0;
    const hasTabAudio = tabStream.getAudioTracks().length > 0;
    const hasMicAudio = Boolean(micStream && micStream.getAudioTracks().length > 0);

    if (hasTabAudio || hasMicAudio) {
      audioContext = new AudioContext();
      if (audioContext.state === "suspended") {
        await audioContext.resume();
      }
      destNode = audioContext.createMediaStreamDestination();

      if (hasTabAudio) {
        tabSource = audioContext.createMediaStreamSource(tabStream);
        tabSource.connect(destNode);
        if (shouldRestoreLocalPlayback) {
          tabSource.connect(audioContext.destination);
        }
      }

      if (hasMicAudio && micStream) {
        micSource = audioContext.createMediaStreamSource(micStream);
        // Connect micSource ONLY to destNode so microphone audio is recorded without speaker feedback.
        micSource.connect(destNode);
      }

      recordingStream = new MediaStream([
        ...tabStream.getVideoTracks(),
        ...destNode.stream.getAudioTracks(),
      ]);
    } else {
      recordingStream = tabStream;
    }

    const recorder = createResilientRecorder(recordingStream, bitrate);
    const mimeType = recorder.mimeType || "video/webm";
    const extension = mimeType.toLowerCase().includes("mp4") ? "mp4" : "webm";

    const startedAt = Date.now();
    opfsName = `rec-${tabId}-${startedAt}.${extension}`;
    activeOpfsNames.add(opfsName);

    const opfsRoot = await navigator.storage.getDirectory();
    const fileHandle = await opfsRoot.getFileHandle(opfsName, { create: true });
    writable = await fileHandle.createWritable();

    const capturedWritable = writable;
    const capturedOpfsName = opfsName;

    /** @type {SessionContext} */
    const sessionContext = {
      tabId,
      title: resolvedTitle,
      opfsName: capturedOpfsName,
      startedAt,
      pausedAt: null,
      totalPausedMs: 0,
      videoBitsPerSecond: bitrate,
      includeMic: hasMicAudio,
      stream: tabStream,
      recordingStream,
      micStream,
      audioContext,
      tabSource,
      micSource,
      destNode,
      recorder,
    };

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
      const reason = `Recording stopped automatically because free disk space dropped to ${freeMb} MB (below 150 MB + 30s bitrate headroom).`;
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
          triggerLowStorageHalt(
            0,
            MIN_FREE_DISK_BYTES + Math.ceil((bitrate / 8) * HEADROOM_SECONDS)
          );
          return;
        }

        if (chunkIndex % STORAGE_CHECK_CHUNK_INTERVAL === 0 && !haltedForLowStorage) {
          const now = Date.now();
          const pausedSoFar =
            sessionContext.totalPausedMs +
            (sessionContext.pausedAt !== null
              ? Math.max(0, now - sessionContext.pausedAt)
              : 0);
          const activeElapsedMs = Math.max(1000, now - startedAt - pausedSoFar);
          const check = await checkStorageHeadroom(bitrate, bytesWritten, activeElapsedMs);
          if (check.low) {
            triggerLowStorageHalt(check.freeBytes, check.requiredBytes);
          }
        }
      });
    };

    recorder.onstop = () => {
      const stopTimestamp = Date.now();
      const totalPausedDuration =
        sessionContext.totalPausedMs +
        (sessionContext.pausedAt !== null
          ? Math.max(0, stopTimestamp - sessionContext.pausedAt)
          : 0);
      const activeDurationMs = Math.max(1, stopTimestamp - startedAt - totalPausedDuration);

      if (sessions.has(tabId)) {
        cleanupSession(tabId);
      } else {
        releaseAudioAndStreamResources(sessionContext);
      }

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

          const finalBlob =
            extension === "webm"
              ? await patchWebmDuration(recordedFile, activeDurationMs)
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
            durationMs: activeDurationMs,
            sourceContext,
          });
        } catch {
          await removeOpfsArtifact(null, capturedOpfsName);
        }
      })();
    };

    for (const track of tabStream.getTracks()) {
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
    sessions.set(tabId, sessionContext);

    return {
      ok: true,
      startedAt,
      mimeType,
      extension,
      opfsName: capturedOpfsName,
      videoBitsPerSecond: bitrate,
      micActive: hasMicAudio,
    };
  } catch (err) {
    releaseAudioAndStreamResources({
      stream: tabStream,
      recordingStream,
      micStream,
      audioContext,
      tabSource,
      micSource,
      destNode,
    });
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

export const initRecorder = startRecordingSession;

/**
 * Toggle pause/resume state for an active `MediaRecorder` session.
 *
 * @param {number} tabId
 * @returns {{
 *   ok: boolean,
 *   isPaused?: boolean,
 *   pausedAt?: number | null,
 *   totalPausedMs?: number,
 *   error?: string
 * }}
 */
export function togglePauseSession(tabId) {
  const session = sessions.get(tabId);
  if (!session) {
    return { ok: false, error: "No active recording session found for this tab." };
  }

  if (session.recorder.state === "recording") {
    const now = Date.now();
    session.recorder.pause();
    session.pausedAt = now;
    return {
      ok: true,
      isPaused: true,
      pausedAt: session.pausedAt,
      totalPausedMs: session.totalPausedMs,
    };
  }

  if (session.recorder.state === "paused") {
    const now = Date.now();
    if (session.pausedAt !== null) {
      session.totalPausedMs += Math.max(0, now - session.pausedAt);
    }
    session.pausedAt = null;
    session.recorder.resume();
    return {
      ok: true,
      isPaused: false,
      pausedAt: null,
      totalPausedMs: session.totalPausedMs,
    };
  }

  return { ok: false, error: "Recorder is already inactive." };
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
