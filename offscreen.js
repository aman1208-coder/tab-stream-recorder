import {
  DEFAULT_VIDEO_BITS_PER_SECOND,
  haltAllRecorders,
  haltRecorder,
  removeOpfsArtifact,
  startRecordingSession,
  sweepOrphanedOpfsFiles,
} from "./recorder-engine.js";

void sweepOrphanedOpfsFiles();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") {
    return false;
  }

  if (message.target && message.target !== "offscreen") {
    return false;
  }

  if (message.type === "INIT_RECORDER") {
    if (typeof message.tabId !== "number" || typeof message.streamId !== "string") {
      sendResponse({ ok: false, error: "Invalid tabId or streamId for INIT_RECORDER." });
      return false;
    }
    const bitrate =
      typeof message.videoBitsPerSecond === "number"
        ? message.videoBitsPerSecond
        : DEFAULT_VIDEO_BITS_PER_SECOND;

    void startRecordingSession({
      tabId: message.tabId,
      streamId: message.streamId,
      title: message.title,
      videoBitsPerSecond: bitrate,
      sourceContext: "offscreen",
    }).then(sendResponse);
    return true;
  }

  if (message.type === "HALT_RECORDER") {
    if (typeof message.tabId !== "number") {
      sendResponse({ ok: false, error: "Invalid tabId for HALT_RECORDER." });
      return false;
    }
    sendResponse(haltRecorder(message.tabId));
    return false;
  }

  if (message.type === "HALT_ALL_RECORDERS") {
    sendResponse(haltAllRecorders());
    return false;
  }

  if (message.type === "CLEANUP_OPFS") {
    void removeOpfsArtifact(message.url, message.opfsName)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        const error = err instanceof Error ? err.message : String(err);
        sendResponse({ ok: false, error });
      });
    return true;
  }

  return false;
});
