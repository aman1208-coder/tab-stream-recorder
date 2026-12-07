const EBML_ID = 0x1a45dfa3;
const SEGMENT_ID = 0x18538067;
const INFO_ID = 0x1549a966;
const CLUSTER_ID = 0x1f43b675;
const TIMECODE_SCALE_ID = 0x2ad7b1;
const DURATION_ID = 0x4489;

const HEADER_INSPECT_BYTES = 65536;
const DEFAULT_TIMECODE_SCALE_NS = 1_000_000;

/**
 * Read an EBML Element ID (1 to 4 bytes, preserving the leading VINT marker bit).
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {{ id: number, length: number } | null}
 */
function readElementId(buf, offset) {
  if (offset >= buf.length) {
    return null;
  }
  const first = buf[offset];
  let length = 0;
  if ((first & 0x80) !== 0) {
    length = 1;
  } else if ((first & 0x40) !== 0) {
    length = 2;
  } else if ((first & 0x20) !== 0) {
    length = 3;
  } else if ((first & 0x10) !== 0) {
    length = 4;
  } else {
    return null;
  }

  if (offset + length > buf.length) {
    return null;
  }

  let id = 0;
  for (let i = 0; i < length; i += 1) {
    id = id * 256 + buf[offset + i];
  }
  return { id, length };
}

/**
 * Read an EBML Data Size VINT (1 to 8 bytes, stripping the leading VINT marker bit).
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {{ value: number, length: number, unknown: boolean } | null}
 */
function readVintSize(buf, offset) {
  if (offset >= buf.length) {
    return null;
  }
  const first = buf[offset];
  if (first === 0) {
    return null;
  }

  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length += 1;
    mask >>= 1;
  }

  if (length > 8 || offset + length > buf.length) {
    return null;
  }

  let raw = BigInt(first & (mask - 1));
  let maxVal = BigInt(mask - 1);
  for (let i = 1; i < length; i += 1) {
    raw = (raw << 8n) | BigInt(buf[offset + i]);
    maxVal = (maxVal << 8n) | 0xffn;
  }

  const unknown = raw === maxVal;
  return {
    value: unknown ? -1 : Number(raw),
    length,
    unknown,
  };
}

/**
 * Encode a finite EBML Data Size integer into a VINT of at least `minWidth` bytes.
 * @param {number} size
 * @param {number} [minWidth]
 * @returns {Uint8Array}
 */
function encodeVintSize(size, minWidth = 1) {
  const bigSize = BigInt(size);
  let width = Math.max(1, minWidth);
  while (width < 8) {
    const maxFinite = (1n << BigInt(7 * width)) - 2n;
    if (bigSize <= maxFinite) {
      break;
    }
    width += 1;
  }

  const encoded = bigSize | (1n << BigInt(7 * width));
  const out = new Uint8Array(width);
  for (let i = width - 1; i >= 0; i -= 1) {
    out[width - 1 - i] = Number((encoded >> BigInt(8 * i)) & 0xffn);
  }
  return out;
}

/**
 * Read a big-endian unsigned integer of `byteLength` bytes.
 * @param {Uint8Array} buf
 * @param {number} offset
 * @param {number} byteLength
 * @returns {number}
 */
function readUnsignedInt(buf, offset, byteLength) {
  let value = 0;
  for (let i = 0; i < byteLength; i += 1) {
    value = value * 256 + buf[offset + i];
  }
  return value;
}

/**
 * Concatenate multiple `Uint8Array` chunks into a single `Uint8Array`.
 * @param {Uint8Array[]} arrays
 * @returns {Uint8Array}
 */
function concatBytes(arrays) {
  let total = 0;
  for (const arr of arrays) {
    total += arr.length;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    merged.set(arr, offset);
    offset += arr.length;
  }
  return merged;
}

/**
 * Patch or inject the 11-byte EBML `Duration` (`0x4489` + `0x88` + Float64) element
 * inside the WebM `Info` (`0x1549A966`) section scaled by `TimecodeScale` (`0x2AD7B1`),
 * operating only on the leading header slice so disk-backed OPFS `Blob`s are not loaded into RAM.
 *
 * @param {Blob} blob
 * @param {number} durationMs
 * @returns {Promise<Blob>}
 */
export async function patchWebmDuration(blob, durationMs) {
  if (
    !(blob instanceof Blob) ||
    blob.size < 32 ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  ) {
    return blob;
  }

  const inspectSize = Math.min(blob.size, HEADER_INSPECT_BYTES);
  const bytes = new Uint8Array(await blob.slice(0, inspectSize).arrayBuffer());

  const firstElement = readElementId(bytes, 0);
  if (!firstElement || firstElement.id !== EBML_ID) {
    return blob;
  }
  const ebmlSize = readVintSize(bytes, firstElement.length);
  if (!ebmlSize || ebmlSize.unknown) {
    return blob;
  }

  let cursor = firstElement.length + ebmlSize.length + ebmlSize.value;

  let segmentStart = -1;
  let segmentIdLength = 0;
  /** @type {{ value: number, length: number, unknown: boolean } | null} */
  let segmentSize = null;
  let segmentDataStart = -1;

  while (cursor < bytes.length) {
    const elId = readElementId(bytes, cursor);
    if (!elId) {
      return blob;
    }
    const elSize = readVintSize(bytes, cursor + elId.length);
    if (!elSize) {
      return blob;
    }
    const dataStart = cursor + elId.length + elSize.length;
    if (elId.id === SEGMENT_ID) {
      segmentStart = cursor;
      segmentIdLength = elId.length;
      segmentSize = elSize;
      segmentDataStart = dataStart;
      break;
    }
    if (elSize.unknown) {
      return blob;
    }
    cursor = dataStart + elSize.value;
  }

  if (segmentStart === -1 || !segmentSize || segmentDataStart === -1) {
    return blob;
  }

  const segmentScanLimit = segmentSize.unknown
    ? bytes.length
    : Math.min(bytes.length, segmentDataStart + segmentSize.value);

  let infoStart = -1;
  let infoSizeWidth = 0;
  let infoDataStart = -1;
  let infoEnd = -1;

  cursor = segmentDataStart;
  while (cursor < segmentScanLimit) {
    const childId = readElementId(bytes, cursor);
    if (!childId) {
      break;
    }
    const childSize = readVintSize(bytes, cursor + childId.length);
    if (!childSize) {
      break;
    }
    const childDataStart = cursor + childId.length + childSize.length;

    if (childId.id === INFO_ID) {
      if (childSize.unknown || childDataStart + childSize.value > bytes.length) {
        return blob;
      }
      infoStart = cursor;
      infoSizeWidth = childSize.length;
      infoDataStart = childDataStart;
      infoEnd = childDataStart + childSize.value;
      break;
    }

    if (childId.id === CLUSTER_ID || childSize.unknown) {
      break;
    }

    cursor = childDataStart + childSize.value;
  }

  if (infoStart === -1 || infoDataStart === -1 || infoEnd === -1) {
    return blob;
  }

  let timecodeScale = DEFAULT_TIMECODE_SCALE_NS;
  let durationStart = -1;
  let durationEnd = -1;

  cursor = infoDataStart;
  while (cursor < infoEnd) {
    const propId = readElementId(bytes, cursor);
    if (!propId) {
      return blob;
    }
    const propSize = readVintSize(bytes, cursor + propId.length);
    if (!propSize || propSize.unknown) {
      return blob;
    }
    const propDataStart = cursor + propId.length + propSize.length;
    const propEnd = propDataStart + propSize.value;
    if (propEnd > infoEnd) {
      return blob;
    }

    if (propId.id === TIMECODE_SCALE_ID && propSize.value >= 1 && propSize.value <= 8) {
      const parsedScale = readUnsignedInt(bytes, propDataStart, propSize.value);
      if (parsedScale > 0) {
        timecodeScale = parsedScale;
      }
    } else if (propId.id === DURATION_ID) {
      durationStart = cursor;
      durationEnd = propEnd;
    }

    cursor = propEnd;
  }

  const scaledDuration = (durationMs * 1_000_000) / timecodeScale;
  const durationElement = new Uint8Array(11);
  durationElement[0] = 0x44;
  durationElement[1] = 0x89;
  durationElement[2] = 0x88;
  new DataView(durationElement.buffer).setFloat64(3, scaledDuration, false);

  const newInfoPayload =
    durationStart !== -1 && durationEnd !== -1
      ? concatBytes([
          bytes.subarray(infoDataStart, durationStart),
          durationElement,
          bytes.subarray(durationEnd, infoEnd),
        ])
      : concatBytes([bytes.subarray(infoDataStart, infoEnd), durationElement]);

  const newInfoSizeBytes = encodeVintSize(newInfoPayload.length, infoSizeWidth);
  const infoIdBytes = bytes.subarray(infoStart, infoStart + 4);
  const newInfoElement = concatBytes([infoIdBytes, newInfoSizeBytes, newInfoPayload]);

  const sizeDelta = newInfoElement.length - (infoEnd - infoStart);

  /** @type {Uint8Array} */
  let beforeInfo;
  if (!segmentSize.unknown && sizeDelta !== 0) {
    const updatedSegmentSize = encodeVintSize(
      segmentSize.value + sizeDelta,
      segmentSize.length
    );
    beforeInfo = concatBytes([
      bytes.subarray(0, segmentStart + segmentIdLength),
      updatedSegmentSize,
      bytes.subarray(segmentDataStart, infoStart),
    ]);
  } else {
    beforeInfo = bytes.subarray(0, infoStart);
  }

  return new Blob(
    [
      /** @type {BlobPart} */ (/** @type {unknown} */ (beforeInfo)),
      /** @type {BlobPart} */ (/** @type {unknown} */ (newInfoElement)),
      blob.slice(infoEnd),
    ],
    { type: blob.type || "video/webm" }
  );
}
