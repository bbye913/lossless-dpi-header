/**
 * Zero-DOM PNG binary `pHYs` DPI header rewriter, stripper, and `sRGB` chunk injector.
 * Adheres strictly to ISO/IEC 15948 chunk ordering, CRC-32 signing, and fail-closed validation.
 */

import { crc32 } from "./crc32.js";
import { assertValidDpi, DpiHeaderError } from "./errors.js";

export { assertValidDpi };

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Why: ISO/IEC 15948 §11.3.3.5 defines a 13-byte `sRGB` chunk (length=1, rendering intent 0 = Perceptual + CRC32).
// Precomputing once eliminates per-write allocations.
const PNG_SRGB_PERCEPTUAL_CHUNK: Uint8Array = (() => {
  const chunk = new Uint8Array(13);
  chunk[3] = 1; // data length = 1
  chunk[4] = 0x73; // 's'
  chunk[5] = 0x52; // 'R'
  chunk[6] = 0x47; // 'G'
  chunk[7] = 0x42; // 'B'
  chunk[8] = 0; // rendering intent = 0 (Perceptual)
  const c = crc32(chunk.subarray(4, 9));
  chunk[9] = (c >>> 24) & 0xff;
  chunk[10] = (c >>> 16) & 0xff;
  chunk[11] = (c >>> 8) & 0xff;
  chunk[12] = c & 0xff;
  return chunk;
})();

export interface WritePngDpiOptions {
  /**
   * When `true`, embeds a single 13-byte perceptual `sRGB` chunk strictly before the first
   * `PLTE` or `IDAT` chunk ONLY IF no pre-`IDAT` color-space chunk
   * (`iCCP`/`cICP`/`sRGB`/`gAMA`/`cHRM`) is already present.
   */
  readonly ensureSrgbChunk?: boolean;
}

export function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0
  );
}

function writeUint32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function readChunkType(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset + 4],
    bytes[offset + 5],
    bytes[offset + 6],
    bytes[offset + 7],
  );
}

function isPngColorSpaceChunk(type: string): boolean {
  // Why: ISO/IEC 15948 §11.3.3.5 & PNG 3rd-Ed forbid coexisting sRGB with iCCP/cICP/gAMA/cHRM.
  return (
    type === "iCCP" || type === "cICP" || type === "sRGB" || type === "gAMA" || type === "cHRM"
  );
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let totalLength = 0;
  for (const part of chunks) {
    totalLength += part.length;
  }
  const result = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of chunks) {
    result.set(part, cursor);
    cursor += part.length;
  }
  return result;
}

export function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

/**
 * Returns `true` when `bytes` begins with the 8-byte PNG signature and a valid 13-byte `IHDR`
 * chunk declaring strictly positive width and height.
 */
export function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < 33 || !hasPngSignature(bytes)) return false;
  // Why: ISO/IEC 15948 mandates a 13-byte IHDR as the first PNG chunk at offset 8 with strictly positive width & height;
  // validating widthPx > 0 && heightPx > 0 rejects corrupt 0x0 PNG streams before pHYs injection or inspection.
  return (
    readUint32BE(bytes, 8) === 13 &&
    bytes[12] === 0x49 && // I
    bytes[13] === 0x48 && // H
    bytes[14] === 0x44 && // D
    bytes[15] === 0x52 && // R
    readUint32BE(bytes, 16) > 0 &&
    readUint32BE(bytes, 20) > 0
  );
}

/**
 * Losslessly writes or replaces the PNG `pHYs` chunk immediately after `IHDR` with valid CRC-32.
 * Preserves all compressed `IDAT` image data byte-for-byte.
 * Optionally embeds a single mutually-exclusive `sRGB` chunk before `PLTE`/`IDAT` in the same pass.
 */
export function writePngDpi(
  pngBytes: Uint8Array,
  dpi: number,
  options?: WritePngDpiOptions,
): Uint8Array {
  assertValidDpi(dpi);
  if (!isPng(pngBytes)) {
    throw new DpiHeaderError("INVALID_PNG", "Invalid PNG byte stream");
  }

  const ensureSrgb = options?.ensureSrgbChunk === true;
  const pixelsPerMeter = Math.max(1, Math.min(0xffffffff, Math.round(dpi / 0.0254))); // 300 DPI => 11811 PPM
  const physChunk = new Uint8Array(21);
  writeUint32BE(physChunk, 0, 9); // Data length = 9 bytes
  physChunk[4] = 0x70; // 'p'
  physChunk[5] = 0x48; // 'H'
  physChunk[6] = 0x59; // 'Y'
  physChunk[7] = 0x73; // 's'
  writeUint32BE(physChunk, 8, pixelsPerMeter);
  writeUint32BE(physChunk, 12, pixelsPerMeter);
  physChunk[16] = 1; // Unit specifier: 1 = meter
  writeUint32BE(physChunk, 17, crc32(physChunk.subarray(4, 17)));

  const chunks: Uint8Array[] = [pngBytes.subarray(0, 8)];
  let offset = 8;
  let insertedPhys = false;
  let sawIdat = false;
  let sawIend = false;
  let hasColorSpaceChunk = false;
  let srgbInsertIndex = -1;

  // Why: lossless pHYs rewriting requires a complete IHDR..IDAT..IEND stream so truncated uploads fail closed instead of emitting corrupt 300 DPI files.
  while (offset < pngBytes.length) {
    if (offset + 12 > pngBytes.length) {
      throw new DpiHeaderError("CORRUPT_IMAGE", "PNG stream contains truncated chunk header");
    }
    const length = readUint32BE(pngBytes, offset);
    const totalChunkBytes = 12 + length;
    if (offset + totalChunkBytes > pngBytes.length) {
      throw new DpiHeaderError("CORRUPT_IMAGE", "PNG stream contains truncated chunk data");
    }

    const type = readChunkType(pngBytes, offset);

    if (!sawIdat && isPngColorSpaceChunk(type)) {
      hasColorSpaceChunk = true;
    }
    if ((type === "PLTE" || type === "IDAT") && srgbInsertIndex === -1) {
      srgbInsertIndex = chunks.length;
    }
    if (type === "IDAT") {
      sawIdat = true;
    }

    if (type === "IEND") {
      // Why: ISO/IEC 15948 §11.2.5 mandates an empty IEND chunk (length === 0); reject non-zero payloads fail-closed.
      if (length !== 0) {
        throw new DpiHeaderError("CORRUPT_IMAGE", "PNG IEND chunk must have zero length");
      }
      chunks.push(pngBytes.subarray(offset, offset + totalChunkBytes));
      offset += totalChunkBytes;
      sawIend = true;
      break;
    }

    if (type !== "pHYs") {
      chunks.push(pngBytes.subarray(offset, offset + totalChunkBytes));
    }
    if (type === "IHDR" && !insertedPhys) {
      chunks.push(physChunk);
      insertedPhys = true;
    }

    offset += totalChunkBytes;
  }

  if (!insertedPhys || !sawIdat || !sawIend) {
    throw new DpiHeaderError("CORRUPT_IMAGE", "PNG stream missing required IHDR/IDAT/IEND chunks");
  }

  if (ensureSrgb && !hasColorSpaceChunk && srgbInsertIndex !== -1) {
    chunks.splice(srgbInsertIndex, 0, PNG_SRGB_PERCEPTUAL_CHUNK);
  }

  return concatChunks(chunks);
}

/**
 * Inserts a 13-byte perceptual `sRGB` chunk strictly before the first `PLTE` or `IDAT` chunk
 * ONLY IF no pre-`IDAT` color-space chunk (`iCCP`/`cICP`/`sRGB`/`gAMA`/`cHRM`) is present.
 * Returns the original `Uint8Array` zero-copy when a color-space chunk already exists.
 */
export function ensurePngSrgbChunk(pngBytes: Uint8Array): Uint8Array {
  if (!isPng(pngBytes)) {
    throw new DpiHeaderError("INVALID_PNG", "Invalid PNG byte stream");
  }

  const chunks: Uint8Array[] = [pngBytes.subarray(0, 8)];
  let offset = 8;
  let sawIdat = false;
  let sawIend = false;
  let hasColorSpaceChunk = false;
  let srgbInsertIndex = -1;

  while (offset < pngBytes.length) {
    if (offset + 12 > pngBytes.length) {
      throw new DpiHeaderError("CORRUPT_IMAGE", "PNG stream contains truncated chunk header");
    }
    const length = readUint32BE(pngBytes, offset);
    const totalChunkBytes = 12 + length;
    if (offset + totalChunkBytes > pngBytes.length) {
      throw new DpiHeaderError("CORRUPT_IMAGE", "PNG stream contains truncated chunk data");
    }

    const type = readChunkType(pngBytes, offset);

    if (!sawIdat && isPngColorSpaceChunk(type)) {
      hasColorSpaceChunk = true;
    }
    if ((type === "PLTE" || type === "IDAT") && srgbInsertIndex === -1) {
      srgbInsertIndex = chunks.length;
    }
    if (type === "IDAT") {
      sawIdat = true;
    }

    if (type === "IEND") {
      if (length !== 0) {
        throw new DpiHeaderError("CORRUPT_IMAGE", "PNG IEND chunk must have zero length");
      }
      chunks.push(pngBytes.subarray(offset, offset + totalChunkBytes));
      offset += totalChunkBytes;
      sawIend = true;
      break;
    }

    chunks.push(pngBytes.subarray(offset, offset + totalChunkBytes));
    offset += totalChunkBytes;
  }

  if (!sawIdat || !sawIend) {
    throw new DpiHeaderError("CORRUPT_IMAGE", "PNG stream missing required IDAT/IEND chunks");
  }

  if (hasColorSpaceChunk || srgbInsertIndex === -1) {
    return pngBytes;
  }

  chunks.splice(srgbInsertIndex, 0, PNG_SRGB_PERCEPTUAL_CHUNK);
  return concatChunks(chunks);
}

/**
 * Losslessly removes any PNG `pHYs` chunk while preserving all other chunks byte-for-byte.
 * Returns the original `Uint8Array` zero-copy when no `pHYs` chunk is present.
 */
export function stripPngDpi(pngBytes: Uint8Array): Uint8Array {
  if (!isPng(pngBytes)) {
    throw new DpiHeaderError("INVALID_PNG", "Invalid PNG byte stream");
  }

  const chunks: Uint8Array[] = [pngBytes.subarray(0, 8)];
  let offset = 8;
  let removedPhys = false;
  let sawIdat = false;
  let sawIend = false;

  while (offset < pngBytes.length) {
    if (offset + 12 > pngBytes.length) {
      throw new DpiHeaderError("CORRUPT_IMAGE", "PNG stream contains truncated chunk header");
    }
    const length = readUint32BE(pngBytes, offset);
    const totalChunkBytes = 12 + length;
    if (offset + totalChunkBytes > pngBytes.length) {
      throw new DpiHeaderError("CORRUPT_IMAGE", "PNG stream contains truncated chunk data");
    }

    const type = readChunkType(pngBytes, offset);

    if (type === "IDAT") {
      sawIdat = true;
    }

    if (type === "IEND") {
      // Why: ISO/IEC 15948 §11.2.5 mandates an empty IEND chunk (length === 0); reject non-zero payloads fail-closed.
      if (length !== 0) {
        throw new DpiHeaderError("CORRUPT_IMAGE", "PNG IEND chunk must have zero length");
      }
      chunks.push(pngBytes.subarray(offset, offset + totalChunkBytes));
      offset += totalChunkBytes;
      sawIend = true;
      break;
    }

    if (type === "pHYs") {
      removedPhys = true;
    } else {
      chunks.push(pngBytes.subarray(offset, offset + totalChunkBytes));
    }

    offset += totalChunkBytes;
  }

  if (!sawIdat || !sawIend) {
    throw new DpiHeaderError("CORRUPT_IMAGE", "PNG stream missing required IDAT/IEND chunks");
  }

  if (!removedPhys) {
    return pngBytes;
  }

  return concatChunks(chunks);
}
