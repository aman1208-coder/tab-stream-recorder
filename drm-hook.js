/**
 * MAIN-world `document_start` EME hook to detect DRM playback immediately,
 * including media elements encapsulated inside `mode: 'closed'` Shadow DOM roots.
 */
(() => {
  /**
   * @typedef {Window & typeof globalThis & {
   *   __tsrDrmDetected?: boolean,
   *   __tsrDrmHookInstalled?: boolean
   * }} TsrHookWindow
   */
  const win = /** @type {TsrHookWindow} */ (window);

  if (win.__tsrDrmHookInstalled) {
    return;
  }
  win.__tsrDrmHookInstalled = true;

  if (
    typeof HTMLMediaElement === "undefined" ||
    typeof HTMLMediaElement.prototype.setMediaKeys !== "function"
  ) {
    return;
  }

  const originalSetMediaKeys = HTMLMediaElement.prototype.setMediaKeys;

  /**
   * @this {HTMLMediaElement}
   * @param {MediaKeys | null} mediaKeys
   * @returns {Promise<void>}
   */
  HTMLMediaElement.prototype.setMediaKeys = function patchedSetMediaKeys(mediaKeys) {
    if (mediaKeys !== null && mediaKeys !== undefined) {
      win.__tsrDrmDetected = true;
      try {
        document.documentElement?.setAttribute("data-tsr-drm", "true");
      } catch {
        // Ignore if documentElement is not yet attached at early document_start.
      }
      try {
        window.dispatchEvent(new CustomEvent("__TSR_DRM_ACTIVE__"));
      } catch {
        // Ignore dispatch errors in restricted sandboxes.
      }
    }
    return Reflect.apply(originalSetMediaKeys, this, [mediaKeys]);
  };
})();
