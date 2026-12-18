/**
 * Zero-DOM binary WebP RIFF signature detector & canvas dimension parser (`VP8X`, `VP8 `, `VP8L`).
 * Safely returns `{ widthPx: 0, heightPx: 0, isAnimated: false }` on truncated or malformed buffers.
 */

export interface WebpDimensions {
  readonly widthPx: number;
  readonly heightPx: number;
  readonly isAnimated: boolean;
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16) | (buf[offset + 3] << 24)) >>> 0
  );
}

/**
 * Returns `true` when `bytes` begins with the 12-byte `RIFF....WEBP` container signature.
 */
export function isWebp(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  );
}

/**
 * Parses canvas pixel dimensions and animation flag from a WebP byte stream (`VP8X`, `VP8 `, `VP8L`).
 */
export function parseWebpDimensions(bytes: Uint8Array): WebpDimensions {
  if (!isWebp(bytes) || bytes.length < 16) {
    return { widthPx: 0, heightPx: 0, isAnimated: false };
  }

  // Why: WebP encodes canvas dimensions in three distinct chunk layouts (VP8X 24-bit LE minus-1 + ANIM flag 0x02,
  // VP8 14-bit LE after the 0x9D 0x01 0x2A keyframe sync code, VP8L packed 14-bit LE minus-1 after 0x2F).
  const chunkType = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);

  if (chunkType === "VP8X") {
    if (bytes.length < 30 || readUint32LE(bytes, 16) < 10) {
      return { widthPx: 0, heightPx: 0, isAnimated: false };
    }
    // Why: RFC 9649 §2.7 VP8X flags byte[20] bit 1 (0x02) marks animated WebP containers.
    const isAnimated = (bytes[20] & 0x02) !== 0;
    const widthPx = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const heightPx = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return { widthPx, heightPx, isAnimated };
  }

  if (chunkType === "VP8 ") {
    if (bytes.length < 30 || readUint32LE(bytes, 16) < 10) {
      return { widthPx: 0, heightPx: 0, isAnimated: false };
    }
    // Why: RFC 6386 §9.1 — bit 0 of frame_tag must be 0 (keyframe); interframes omit start code & dimensions.
    if ((bytes[20] & 0x01) !== 0) {
      return { widthPx: 0, heightPx: 0, isAnimated: false };
    }
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return { widthPx: 0, heightPx: 0, isAnimated: false };
    }
    const widthPx = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
    const heightPx = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
    if (widthPx === 0 || heightPx === 0) {
      return { widthPx: 0, heightPx: 0, isAnimated: false };
    }
    return { widthPx, heightPx, isAnimated: false };
  }

  if (chunkType === "VP8L") {
    if (bytes.length < 25 || readUint32LE(bytes, 16) < 5 || bytes[20] !== 0x2f) {
      return { widthPx: 0, heightPx: 0, isAnimated: false };
    }
    const bits = readUint32LE(bytes, 21);
    // Why: RFC 9649 §3 — top 3 bits encode version_number, which must be 0 for valid lossless WebP.
    if (bits >>> 29 !== 0) {
      return { widthPx: 0, heightPx: 0, isAnimated: false };
    }
    const widthPx = (bits & 0x3fff) + 1;
    const heightPx = ((bits >>> 14) & 0x3fff) + 1;
    return { widthPx, heightPx, isAnimated: false };
  }

  return { widthPx: 0, heightPx: 0, isAnimated: false };
}
