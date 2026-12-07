/**
 * Check whether Chromium's MV3 `tabCapture.getMediaStreamId` + `offscreen` flow is available.
 * @returns {boolean}
 */
export function isChromiumTabCaptureSupported() {
  return Boolean(
    typeof chrome !== "undefined" &&
      chrome.tabCapture &&
      typeof chrome.tabCapture.getMediaStreamId === "function" &&
      chrome.offscreen &&
      typeof chrome.offscreen.createDocument === "function"
  );
}

/**
 * Acquire a tab or display `MediaStream` across Chromium, Firefox, and Safari.
 * Uses `chromeMediaSource: 'tab'` when a `streamId` is supplied, and falls back
 * to `navigator.mediaDevices.getDisplayMedia` otherwise.
 *
 * @param {{ streamId?: string }} [options]
 * @returns {Promise<MediaStream>}
 */
export async function acquireMediaStream({ streamId } = {}) {
  if (typeof streamId === "string" && streamId.length > 0) {
    const tabConstraints = /** @type {MediaStreamConstraints} */ (
      /** @type {unknown} */ ({
        audio: {
          mandatory: {
            chromeMediaSource: "tab",
            chromeMediaSourceId: streamId,
          },
        },
        video: {
          mandatory: {
            chromeMediaSource: "tab",
            chromeMediaSourceId: streamId,
          },
        },
      })
    );
    return navigator.mediaDevices.getUserMedia(tabConstraints);
  }

  return navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 30, max: 60 } },
    audio: true,
  });
}
