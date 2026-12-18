/**
 * Zero-DOM binary JPEG APP13 Photoshop (`Photoshop 3.0\0` / `8BIM` Image Resource Block `0x03ED`)
 * ResolutionInfo reader, in-place patcher, stripper, appender, and standalone segment builder.
 * Adheres strictly to the Adobe Photoshop File Formats Specification.
 */

import { assertValidDpi } from "./errors.js";

const PHOTOSHOP_3_HEADER = [
  0x50, 0x68, 0x6f, 0x74, 0x6f, 0x73, 0x68, 0x6f, 0x70, 0x20, 0x33, 0x2e, 0x30, 0x00,
] as const; // "Photoshop 3.0\0" (14 bytes)

const RESOURCE_ID_RESOLUTION_INFO = 0x03ed;
const RESOLUTION_INFO_MIN_BYTES = 16;

/** Exact byte length of a compliant `8BIM 0x03ED` (`ResolutionInfo`) resource block with empty Pascal name. */
export const PHOTOSHOP_RESOLUTION_INFO_8BIM_BYTES = 28;

export type StripPhotoshopDpiResult =
  | { readonly kind: "unchanged" }
  | { readonly kind: "drop_segment" }
  | { readonly kind: "patched"; readonly segment: Uint8Array };

function readUint16BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset] << 8) | buf[offset + 1]) & 0xffff;
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0
  );
}

function writeUint16BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 8) & 0xff;
  buf[offset + 1] = value & 0xff;
}

function writeFixed16_16BE(buf: Uint8Array, offset: number, value: number): void {
  // Why: split into unsigned hi/lo uint16 BE words instead of `value << 16`, which overflows signed int32 at >= 32768.
  const clamped = Math.max(0, Math.min(65535.99998474121, value));
  let hi = Math.floor(clamped);
  let lo = Math.round((clamped - hi) * 65536);
  if (lo >= 65536) {
    hi = Math.min(65535, hi + 1);
    lo = 0;
  }
  writeUint16BE(buf, offset, hi);
  writeUint16BE(buf, offset + 2, lo);
}

function hasPhotoshop3Header(bytes: Uint8Array, payloadStart: number, segEnd: number): boolean {
  if (payloadStart + PHOTOSHOP_3_HEADER.length > segEnd) {
    return false;
  }
  for (let i = 0; i < PHOTOSHOP_3_HEADER.length; i++) {
    if (bytes[payloadStart + i] !== PHOTOSHOP_3_HEADER[i]) {
      return false;
    }
  }
  return true;
}

function is8BimSignature(bytes: Uint8Array, offset: number): boolean {
  return (
    bytes[offset] === 0x38 && // '8'
    bytes[offset + 1] === 0x42 && // 'B'
    bytes[offset + 2] === 0x49 && // 'I'
    bytes[offset + 3] === 0x4d // 'M'
  );
}

function findResolutionInfoBlocks(bytes: Uint8Array, segStart: number, segEnd: number): number[] {
  const payloadStart = segStart + 4;
  if (segStart < 0 || segEnd > bytes.length || !hasPhotoshop3Header(bytes, payloadStart, segEnd)) {
    return [];
  }

  const offsets: number[] = [];
  let pos = payloadStart + PHOTOSHOP_3_HEADER.length;

  while (pos + 12 <= segEnd) {
    if (!is8BimSignature(bytes, pos)) {
      break;
    }
    const resourceId = readUint16BE(bytes, pos + 4);
    const nameLen = bytes[pos + 6];
    // Why: Adobe IRB Pascal names (1-byte length + chars) are always padded to an even byte boundary; empty name = 2 bytes.
    const paddedNameLen = (nameLen + 2) & ~1;
    const sizePos = pos + 6 + paddedNameLen;
    if (sizePos + 4 > segEnd) {
      break;
    }

    const dataSize = readUint32BE(bytes, sizePos);
    const dataStart = sizePos + 4;
    if (dataStart + dataSize > segEnd) {
      break;
    }

    if (resourceId === RESOURCE_ID_RESOLUTION_INFO && dataSize >= RESOLUTION_INFO_MIN_BYTES) {
      offsets.push(dataStart);
    }

    // Why: use modulo rather than `(dataSize + 1) & ~1` so huge malformed uint32 lengths never wrap negative in JS bitwise ops.
    const paddedDataSize = dataSize + (dataSize % 2);
    pos = dataStart + paddedDataSize;
  }

  return offsets;
}

/**
 * Reads Photoshop `APP13` `8BIM 0x03ED` (`ResolutionInfo`) DPI from a JPEG segment.
 */
export function parsePhotoshopDpiFromApp13(
  bytes: Uint8Array,
  segStart: number,
  segEnd: number,
): { dpiX: number; dpiY: number } | null {
  const blocks = findResolutionInfoBlocks(bytes, segStart, segEnd);
  for (const dataStart of blocks) {
    const hResRaw = readUint32BE(bytes, dataStart);
    const hResUnit = readUint16BE(bytes, dataStart + 4);
    const vResRaw = readUint32BE(bytes, dataStart + 8);
    const vResUnit = readUint16BE(bytes, dataStart + 12);

    if ((hResUnit !== 1 && hResUnit !== 2) || (vResUnit !== 1 && vResUnit !== 2)) {
      continue;
    }

    // Why: per Adobe Photoshop spec, 0x03ED hRes/vRes are ALWAYS stored as 16.16 fixed-point pixels/inch
    // even when hResUnit/vResUnit is 2 (display as pixels/cm) — never multiply by 2.54.
    const rawX = hResRaw / 65536;
    const rawY = vResRaw / 65536;
    const dpiX = Math.round(rawX);
    const dpiY = Math.round(rawY > 0 ? rawY : rawX);
    if (dpiX > 0 && dpiY > 0) {
      return { dpiX, dpiY };
    }
  }
  return null;
}

/**
 * Patches Photoshop `APP13` `8BIM 0x03ED` (`ResolutionInfo`) in-place, normalizing `hResUnit` and
 * `vResUnit` to `1` (pixels/inch) while preserving `widthUnit`, `heightUnit`, and all other `8BIM` blocks.
 */
export function patchPhotoshopDpiInApp13(
  bytes: Uint8Array,
  segStart: number,
  segEnd: number,
  dpi: number,
): boolean {
  assertValidDpi(dpi);
  const blocks = findResolutionInfoBlocks(bytes, segStart, segEnd);
  if (blocks.length === 0) {
    return false;
  }

  const clampedDpi = Math.max(1, Math.min(65535, Math.round(dpi)));
  for (const dataStart of blocks) {
    writeFixed16_16BE(bytes, dataStart, clampedDpi);
    writeUint16BE(bytes, dataStart + 4, 1); // hResUnit = 1 (pixels per inch)
    // Preserve widthUnit at dataStart + 6..7 untouched
    writeFixed16_16BE(bytes, dataStart + 8, clampedDpi);
    writeUint16BE(bytes, dataStart + 12, 1); // vResUnit = 1 (pixels per inch)
    // Preserve heightUnit at dataStart + 14..15 untouched
  }

  return true;
}

/**
 * Losslessly removes Photoshop `APP13` `8BIM 0x03ED` (`ResolutionInfo`) blocks while keeping all
 * other `8BIM` resource blocks (clipping paths, IPTC, ICC) untouched.
 * Returns `{ kind: "drop_segment" }` when `0x03ED` was the sole block in the APP13 segment.
 */
export function stripPhotoshopDpiFromApp13(
  bytes: Uint8Array,
  segStart: number,
  segEnd: number,
): StripPhotoshopDpiResult {
  const payloadStart = segStart + 4;
  if (segStart < 0 || segEnd > bytes.length || !hasPhotoshop3Header(bytes, payloadStart, segEnd)) {
    return { kind: "unchanged" };
  }

  const keptBlocks: Uint8Array[] = [];
  let removedAny = false;
  let pos = payloadStart + PHOTOSHOP_3_HEADER.length;

  while (pos + 12 <= segEnd) {
    if (!is8BimSignature(bytes, pos)) {
      break;
    }
    const resourceId = readUint16BE(bytes, pos + 4);
    const nameLen = bytes[pos + 6];
    const paddedNameLen = (nameLen + 2) & ~1;
    const sizePos = pos + 6 + paddedNameLen;
    if (sizePos + 4 > segEnd) {
      break;
    }
    const dataSize = readUint32BE(bytes, sizePos);
    const dataStart = sizePos + 4;
    if (dataStart + dataSize > segEnd) {
      break;
    }
    const paddedDataSize = dataSize + (dataSize % 2);
    const blockEnd = Math.min(segEnd, dataStart + paddedDataSize);

    if (resourceId === RESOURCE_ID_RESOLUTION_INFO) {
      removedAny = true;
    } else {
      keptBlocks.push(bytes.subarray(pos, blockEnd));
    }
    pos = blockEnd;
  }

  if (!removedAny) {
    return { kind: "unchanged" };
  }

  const trailing = pos < segEnd ? bytes.subarray(pos, segEnd) : new Uint8Array(0);
  if (keptBlocks.length === 0 && trailing.length === 0) {
    return { kind: "drop_segment" };
  }

  let keptBytesLen = 0;
  for (const block of keptBlocks) keptBytesLen += block.length;
  const segLen = 2 + PHOTOSHOP_3_HEADER.length + keptBytesLen + trailing.length;
  const segment = new Uint8Array(2 + segLen);
  segment[0] = 0xff;
  segment[1] = 0xed;
  writeUint16BE(segment, 2, segLen);
  segment.set(PHOTOSHOP_3_HEADER, 4);
  let cursor = 4 + PHOTOSHOP_3_HEADER.length;
  for (const block of keptBlocks) {
    segment.set(block, cursor);
    cursor += block.length;
  }
  if (trailing.length > 0) {
    segment.set(trailing, cursor);
  }
  return { kind: "patched", segment };
}

/**
 * Builds a compliant 28-byte Photoshop `8BIM 0x03ED` (`ResolutionInfo`) Image Resource Block
 * storing unsigned 16.16 fixed-point pixels/inch with `hResUnit = vResUnit = 1` (ppi) and
 * `widthUnit = heightUnit = 1` (inches).
 */
export function buildPhotoshopResolutionInfo8BimBlock(dpi: number): Uint8Array {
  assertValidDpi(dpi);
  const clampedDpi = Math.max(1, Math.min(65535, Math.round(dpi)));
  const block = new Uint8Array(PHOTOSHOP_RESOLUTION_INFO_8BIM_BYTES);
  block[0] = 0x38; // '8'
  block[1] = 0x42; // 'B'
  block[2] = 0x49; // 'I'
  block[3] = 0x4d; // 'M'
  writeUint16BE(block, 4, RESOURCE_ID_RESOLUTION_INFO);
  block[6] = 0; // empty Pascal name
  block[7] = 0; // even-byte pad
  // Data size = 16 bytes (0x00000010)
  block[8] = 0;
  block[9] = 0;
  block[10] = 0;
  block[11] = RESOLUTION_INFO_MIN_BYTES;
  // ResolutionInfo payload (16 bytes)
  writeFixed16_16BE(block, 12, clampedDpi); // hRes (16.16 ppi)
  writeUint16BE(block, 16, 1); // hResUnit = 1 (pixels/inch)
  writeUint16BE(block, 18, 1); // widthUnit = 1 (inches)
  writeFixed16_16BE(block, 20, clampedDpi); // vRes (16.16 ppi)
  writeUint16BE(block, 24, 1); // vResUnit = 1 (pixels/inch)
  writeUint16BE(block, 26, 1); // heightUnit = 1 (inches)
  return block;
}

/**
 * Builds a compliant standalone 46-byte JPEG `APP13` segment carrying `"Photoshop 3.0\0"`
 * and a single 28-byte `8BIM 0x03ED` (`ResolutionInfo`) block.
 */
export function buildStandalonePhotoshopApp13Segment(dpi: number): Uint8Array {
  assertValidDpi(dpi);
  const block = buildPhotoshopResolutionInfo8BimBlock(dpi);
  const segLen = 2 + PHOTOSHOP_3_HEADER.length + block.length; // 44 = 0x002C
  const seg = new Uint8Array(2 + segLen);
  seg[0] = 0xff;
  seg[1] = 0xed;
  writeUint16BE(seg, 2, segLen);
  seg.set(PHOTOSHOP_3_HEADER, 4);
  seg.set(block, 4 + PHOTOSHOP_3_HEADER.length);
  return seg;
}

/**
 * Checks whether an existing `APP13` segment can safely append a 28-byte `8BIM 0x03ED` block:
 * - Must begin with `"Photoshop 3.0\0"` (never corrupt non-Photoshop APP13 segments),
 * - `segLength + 28 <= 65535` (never overflow the 16-bit big-endian JPEG segment length),
 * - Existing `8BIM` blocks must terminate cleanly at `segEnd`.
 */
export function canAppendResolutionInfoToApp13(
  bytes: Uint8Array,
  segStart: number,
  segLength: number,
  segEnd: number,
): boolean {
  const payloadStart = segStart + 4;
  if (
    segStart < 0 ||
    segEnd > bytes.length ||
    segLength + PHOTOSHOP_RESOLUTION_INFO_8BIM_BYTES > 65535 ||
    !hasPhotoshop3Header(bytes, payloadStart, segEnd)
  ) {
    return false;
  }

  let pos = payloadStart + PHOTOSHOP_3_HEADER.length;
  while (pos < segEnd) {
    if (pos + 12 > segEnd || !is8BimSignature(bytes, pos)) {
      return false;
    }
    const nameLen = bytes[pos + 6];
    const paddedNameLen = (nameLen + 2) & ~1;
    const sizePos = pos + 6 + paddedNameLen;
    if (sizePos + 4 > segEnd) {
      return false;
    }
    const dataSize = readUint32BE(bytes, sizePos);
    const dataStart = sizePos + 4;
    if (dataStart + dataSize > segEnd) {
      return false;
    }
    pos = dataStart + dataSize + (dataSize % 2);
  }

  return pos === segEnd;
}

/**
 * Returns a new `APP13` segment with the 28-byte `8BIM 0x03ED` block appended and its
 * big-endian 16-bit segment length updated to `segLength + 28`.
 */
export function appendResolutionInfoToApp13Segment(
  bytes: Uint8Array,
  segStart: number,
  segLength: number,
  segEnd: number,
  dpi: number,
): Uint8Array {
  assertValidDpi(dpi);
  const block = buildPhotoshopResolutionInfo8BimBlock(dpi);
  const origLen = segEnd - segStart;
  const out = new Uint8Array(origLen + block.length);
  out.set(bytes.subarray(segStart, segEnd), 0);
  writeUint16BE(out, 2, segLength + block.length);
  out.set(block, origLen);
  return out;
}
