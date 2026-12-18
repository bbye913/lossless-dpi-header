/**
 * Zero-DOM binary JPEG APP1 Exif (TIFF IFD0) DPI reader, in-place patcher, stripper,
 * orientation parser, and minimal Exif 2.32 `ColorSpace=1 (sRGB)` segment builder.
 * Handles both Intel little-endian (`II`) and Motorola big-endian (`MM`) TIFF headers
 * with strict bounds checking.
 */

import { assertValidDpi } from "./errors.js";

const TIFF_MAGIC = 0x002a;
const TAG_ORIENTATION = 0x0112;
const TAG_X_RESOLUTION = 0x011a;
const TAG_Y_RESOLUTION = 0x011b;
const TAG_RESOLUTION_UNIT = 0x0128;
const TAG_EXIF_IFD_POINTER = 0x8769;
const TAG_COLOR_SPACE = 0xa001;
const TIFF_TYPE_SHORT = 3;
const TIFF_TYPE_LONG = 4;
const TIFF_TYPE_RATIONAL = 5;

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00] as const; // "Exif\0\0"
const ICC_PROFILE_SIG = [
  0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00,
] as const; // "ICC_PROFILE\0"

interface ExifIfd0Header {
  readonly tiffStart: number;
  readonly ifdStart: number;
  readonly ifdEnd: number;
  readonly entryCount: number;
  readonly littleEndian: boolean;
}

export type StripExifDpiResult =
  | { readonly kind: "unchanged" }
  | { readonly kind: "drop_segment" }
  | { readonly kind: "patched"; readonly segment: Uint8Array };

// Why: reject RATIONAL offsets overlapping the IFD0 table [ifdStart, ifdEnd) so malformed Exif
// cannot misread directory headers as DPI or corrupt IFD0 entries in-place.
function isSafeRationalPos(
  valPos: number,
  tiffStart: number,
  ifdStart: number,
  ifdEnd: number,
  segEnd: number,
): boolean {
  return (
    valPos >= tiffStart + 8 && valPos + 8 <= segEnd && (valPos + 8 <= ifdStart || valPos >= ifdEnd)
  );
}

function readUint16(buf: Uint8Array, offset: number, littleEndian: boolean): number {
  return littleEndian ? buf[offset] | (buf[offset + 1] << 8) : (buf[offset] << 8) | buf[offset + 1];
}

function readUint32(buf: Uint8Array, offset: number, littleEndian: boolean): number {
  return littleEndian
    ? (buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16) | (buf[offset + 3] << 24)) >>>
        0
    : ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>>
        0;
}

function writeUint16(buf: Uint8Array, offset: number, value: number, littleEndian: boolean): void {
  if (littleEndian) {
    buf[offset] = value & 0xff;
    buf[offset + 1] = (value >>> 8) & 0xff;
  } else {
    buf[offset] = (value >>> 8) & 0xff;
    buf[offset + 1] = value & 0xff;
  }
}

function writeUint32(buf: Uint8Array, offset: number, value: number, littleEndian: boolean): void {
  if (littleEndian) {
    buf[offset] = value & 0xff;
    buf[offset + 1] = (value >>> 8) & 0xff;
    buf[offset + 2] = (value >>> 16) & 0xff;
    buf[offset + 3] = (value >>> 24) & 0xff;
  } else {
    buf[offset] = (value >>> 24) & 0xff;
    buf[offset + 1] = (value >>> 16) & 0xff;
    buf[offset + 2] = (value >>> 8) & 0xff;
    buf[offset + 3] = value & 0xff;
  }
}

function writeBeIfdEntry(
  buf: Uint8Array,
  offset: number,
  tag: number,
  type: number,
  count: number,
  valueOrOffset: number,
): void {
  writeUint16(buf, offset, tag, false);
  writeUint16(buf, offset + 2, type, false);
  writeUint32(buf, offset + 4, count, false);
  if (type === TIFF_TYPE_SHORT && count === 1) {
    // Why: big-endian TIFF stores a single inline SHORT left-aligned in bytes 8..9 of the 12-byte entry.
    writeUint16(buf, offset + 8, valueOrOffset, false);
  } else {
    writeUint32(buf, offset + 8, valueOrOffset, false);
  }
}

function matchesPayloadSignature(
  bytes: Uint8Array,
  segStart: number,
  segEnd: number,
  signature: readonly number[],
): boolean {
  const payloadStart = segStart + 4;
  if (segStart < 0 || segEnd > bytes.length || payloadStart + signature.length > segEnd) {
    return false;
  }
  for (let i = 0; i < signature.length; i++) {
    if (bytes[payloadStart + i] !== signature[i]) return false;
  }
  return true;
}

/**
 * Returns `true` when a JPEG APP1 segment carries the `"Exif\0\0"` identifier.
 */
export function hasApp1ExifSignature(bytes: Uint8Array, segStart: number, segEnd: number): boolean {
  return matchesPayloadSignature(bytes, segStart, segEnd, EXIF_HEADER);
}

/**
 * Returns `true` when a JPEG APP2 segment carries the `"ICC_PROFILE\0"` identifier.
 */
export function hasApp2IccProfileSignature(
  bytes: Uint8Array,
  segStart: number,
  segEnd: number,
): boolean {
  return matchesPayloadSignature(bytes, segStart, segEnd, ICC_PROFILE_SIG);
}

function readExifIfd0Header(
  bytes: Uint8Array,
  segStart: number,
  segEnd: number,
): ExifIfd0Header | null {
  const tiffStart = segStart + 10;
  if (!hasApp1ExifSignature(bytes, segStart, segEnd) || tiffStart + 8 > segEnd) {
    return null;
  }

  const b0 = bytes[tiffStart];
  const b1 = bytes[tiffStart + 1];
  const isIntel = b0 === 0x49 && b1 === 0x49;
  const isMotorola = b0 === 0x4d && b1 === 0x4d;
  if (!isIntel && !isMotorola) return null;
  const littleEndian = isIntel;

  if (readUint16(bytes, tiffStart + 2, littleEndian) !== TIFF_MAGIC) {
    return null;
  }

  const ifd0Offset = readUint32(bytes, tiffStart + 4, littleEndian);
  if (ifd0Offset < 8) return null;

  const ifdStart = tiffStart + ifd0Offset;
  if (ifdStart + 2 > segEnd) return null;

  const entryCount = readUint16(bytes, ifdStart, littleEndian);
  const ifdEnd = ifdStart + 2 + entryCount * 12;
  if (entryCount === 0 || ifdEnd > segEnd) return null;

  return { tiffStart, ifdStart, ifdEnd, entryCount, littleEndian };
}

function isResolutionTag(tag: number, type: number, count: number): boolean {
  return (
    (tag === TAG_X_RESOLUTION || tag === TAG_Y_RESOLUTION) &&
    type === TIFF_TYPE_RATIONAL &&
    count >= 1
  );
}

function isResolutionUnitTag(tag: number, type: number, count: number): boolean {
  return tag === TAG_RESOLUTION_UNIT && type === TIFF_TYPE_SHORT && count >= 1 && count <= 2;
}

function readSafePositiveRational(
  bytes: Uint8Array,
  entryStart: number,
  header: ExifIfd0Header,
  segEnd: number,
): number | null {
  const { tiffStart, ifdStart, ifdEnd, littleEndian } = header;
  const valOffset = readUint32(bytes, entryStart + 8, littleEndian);
  const valPos = tiffStart + valOffset;
  if (!isSafeRationalPos(valPos, tiffStart, ifdStart, ifdEnd, segEnd)) {
    return null;
  }
  const num = readUint32(bytes, valPos, littleEndian);
  const den = readUint32(bytes, valPos + 4, littleEndian);
  return num > 0 && den > 0 ? num / den : null;
}

function computeResolvedExifDpi(
  rawX: number | null,
  rawY: number | null,
  unit: number,
): { dpiX: number; dpiY: number } | null {
  if (unit !== 2 && unit !== 3) return null;

  const resolvedRawX = rawX ?? rawY;
  const resolvedRawY = rawY ?? rawX;
  if (resolvedRawX === null || resolvedRawY === null) return null;

  const unitScale = unit === 3 ? 2.54 : 1;
  const dpiX = Math.round(resolvedRawX * unitScale);
  const dpiY = Math.round(resolvedRawY * unitScale);
  if (dpiX <= 0 || dpiY <= 0) return null;

  return { dpiX, dpiY };
}

/**
 * Parses `XResolution`, `YResolution`, and `ResolutionUnit` from a JPEG `APP1 Exif` segment.
 * Converts pixels/cm (`unit === 3`) to pixels/inch automatically.
 */
export function parseExifDpiFromApp1(
  bytes: Uint8Array,
  segStart: number,
  segEnd: number,
): { dpiX: number; dpiY: number } | null {
  const header = readExifIfd0Header(bytes, segStart, segEnd);
  if (!header) return null;

  const { ifdStart, entryCount, littleEndian } = header;
  let rawX: number | null = null;
  let rawY: number | null = null;
  // TIFF/Exif default ResolutionUnit when omitted is 2 (inches).
  let unit = 2;

  for (let i = 0; i < entryCount; i++) {
    const entryStart = ifdStart + 2 + i * 12;
    const tag = readUint16(bytes, entryStart, littleEndian);
    const type = readUint16(bytes, entryStart + 2, littleEndian);
    const count = readUint32(bytes, entryStart + 4, littleEndian);

    if (isResolutionTag(tag, type, count)) {
      const value = readSafePositiveRational(bytes, entryStart, header, segEnd);
      if (value !== null) {
        if (tag === TAG_X_RESOLUTION) rawX = value;
        else rawY = value;
      }
    } else if (isResolutionUnitTag(tag, type, count)) {
      unit = readUint16(bytes, entryStart + 8, littleEndian);
    }
  }

  return computeResolvedExifDpi(rawX, rawY, unit);
}

/**
 * Reads EXIF IFD0 Orientation (`0x0112`, SHORT count=1, range `1..8`) from a JPEG APP1 segment.
 * Orientations `5..8` indicate 90°/270° rotated frames where visual width and height are swapped.
 */
export function parseExifOrientationFromApp1(
  bytes: Uint8Array,
  segStart: number,
  segEnd: number,
): number | null {
  const header = readExifIfd0Header(bytes, segStart, segEnd);
  if (!header) return null;

  const { ifdStart, entryCount, littleEndian } = header;
  for (let i = 0; i < entryCount; i++) {
    const entryStart = ifdStart + 2 + i * 12;
    const tag = readUint16(bytes, entryStart, littleEndian);
    const type = readUint16(bytes, entryStart + 2, littleEndian);
    const count = readUint32(bytes, entryStart + 4, littleEndian);
    if (tag === TAG_ORIENTATION && type === TIFF_TYPE_SHORT && count === 1) {
      const value = readUint16(bytes, entryStart + 8, littleEndian);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

/**
 * Patches `XResolution`, `YResolution`, and `ResolutionUnit` (forced to `2` = inches) in-place
 * inside a JPEG `APP1 Exif` segment while preserving original byte order (`II` or `MM`).
 */
export function patchExifDpiInApp1(
  bytes: Uint8Array,
  segStart: number,
  segEnd: number,
  dpi: number,
): boolean {
  assertValidDpi(dpi);
  const header = readExifIfd0Header(bytes, segStart, segEnd);
  if (!header) return false;

  const clampedDpi = Math.max(1, Math.min(65535, Math.round(dpi)));
  const { tiffStart, ifdStart, ifdEnd, entryCount, littleEndian } = header;
  let patchedResolution = false;
  let resolutionUnitPos: number | null = null;

  for (let i = 0; i < entryCount; i++) {
    const entryStart = ifdStart + 2 + i * 12;
    const tag = readUint16(bytes, entryStart, littleEndian);
    const type = readUint16(bytes, entryStart + 2, littleEndian);
    const count = readUint32(bytes, entryStart + 4, littleEndian);

    if (isResolutionTag(tag, type, count)) {
      const valOffset = readUint32(bytes, entryStart + 8, littleEndian);
      const valPos = tiffStart + valOffset;
      if (isSafeRationalPos(valPos, tiffStart, ifdStart, ifdEnd, segEnd)) {
        writeUint32(bytes, valPos, clampedDpi, littleEndian);
        writeUint32(bytes, valPos + 4, 1, littleEndian);
        patchedResolution = true;
      }
    } else if (isResolutionUnitTag(tag, type, count)) {
      resolutionUnitPos = entryStart + 8;
    }
  }

  if (patchedResolution && resolutionUnitPos !== null) {
    // Why: force Exif ResolutionUnit to 2 (inches) so original 3 (cm) or 1 (none) cannot miscalculate physical print dimensions.
    writeUint16(bytes, resolutionUnitPos, 2, littleEndian);
  }

  return patchedResolution;
}

/**
 * Losslessly removes EXIF IFD0 DPI tags (`XResolution`, `YResolution`, `ResolutionUnit`) from a
 * JPEG APP1 segment while preserving Orientation (`0x0112`), SubIFDs, and every TIFF offset intact.
 * Returns `{ kind: "drop_segment" }` when IFD0 contained ONLY resolution tags and has no IFD1 chain.
 */
export function stripExifDpiFromApp1(
  bytes: Uint8Array,
  segStart: number,
  segEnd: number,
): StripExifDpiResult {
  const header = readExifIfd0Header(bytes, segStart, segEnd);
  if (!header) return { kind: "unchanged" };

  const { ifdStart, ifdEnd, entryCount, littleEndian } = header;
  const keptEntryOffsets: number[] = [];

  for (let i = 0; i < entryCount; i++) {
    const entryStart = ifdStart + 2 + i * 12;
    const tag = readUint16(bytes, entryStart, littleEndian);
    if (tag === TAG_X_RESOLUTION || tag === TAG_Y_RESOLUTION || tag === TAG_RESOLUTION_UNIT) {
      continue;
    }
    keptEntryOffsets.push(entryStart);
  }

  if (keptEntryOffsets.length === entryCount) {
    return { kind: "unchanged" };
  }

  const hasNextIfdOffset = ifdEnd + 4 <= segEnd;
  const nextIfdOffset = hasNextIfdOffset ? readUint32(bytes, ifdEnd, littleEndian) : 0;

  if (keptEntryOffsets.length === 0 && nextIfdOffset === 0) {
    return { kind: "drop_segment" };
  }

  // Why: all TIFF IFD/SubIFD/RATIONAL value offsets are relative to `tiffStart`, so compacting
  // IFD0 entries in-place without shifting `tiffStart` keeps Orientation & SubIFDs 100% valid.
  const segment = bytes.slice(segStart, segEnd);
  const relIfdStart = ifdStart - segStart;
  const relIfdEnd = ifdEnd - segStart;

  writeUint16(segment, relIfdStart, keptEntryOffsets.length, littleEndian);
  for (let k = 0; k < keptEntryOffsets.length; k++) {
    const srcStart = keptEntryOffsets[k];
    segment.set(bytes.subarray(srcStart, srcStart + 12), relIfdStart + 2 + k * 12);
  }

  const newRelIfdEnd = relIfdStart + 2 + keptEntryOffsets.length * 12;
  if (newRelIfdEnd + 4 <= segment.length) {
    writeUint32(segment, newRelIfdEnd, nextIfdOffset, littleEndian);
  }

  const clearEnd = Math.min(segment.length, relIfdEnd + (hasNextIfdOffset ? 4 : 0));
  for (let pos = newRelIfdEnd + 4; pos < clearEnd; pos++) {
    segment[pos] = 0;
  }

  return { kind: "patched", segment };
}

/**
 * Builds a minimal spec-compliant Motorola big-endian (`MM`) JPEG `APP1 Exif` segment
 * containing IFD0 (`XResolution`, `YResolution`, `ResolutionUnit=2`, `ExifIFDPointer=0x8769`)
 * and an Exif SubIFD containing `ColorSpace (0xA001) = 1 (sRGB)`.
 *
 * Why: Exif 2.32 requires `ColorSpace (0xA001)` strictly inside the Exif SubIFD referenced by
 * IFD0 tag `0x8769`, never directly inside IFD0.
 */
export function buildMinimalSrgbExifApp1Segment(dpi: number): Uint8Array {
  assertValidDpi(dpi);
  const clampedDpi = Math.max(1, Math.min(65535, Math.round(dpi)));
  // Layout (relative to tiffStart = 10):
  //   0..7   : TIFF header ("MM", 0x002A, IFD0 offset = 8)
  //   8..61  : IFD0 (2B count=4 + 4*12B entries + 4B next=0)
  //   62..69 : XResolution RATIONAL (clampedDpi / 1)
  //   70..77 : YResolution RATIONAL (clampedDpi / 1)
  //   78..95 : Exif SubIFD (2B count=1 + 12B ColorSpace=1 + 4B next=0)
  const seg = new Uint8Array(106);
  seg[0] = 0xff;
  seg[1] = 0xe1;
  writeUint16(seg, 2, 104, false); // segLength = 2 + 6 ("Exif\0\0") + 96 (TIFF)
  seg.set(EXIF_HEADER, 4);

  const tiff = 10;
  seg[tiff] = 0x4d; // 'M'
  seg[tiff + 1] = 0x4d; // 'M'
  writeUint16(seg, tiff + 2, TIFF_MAGIC, false);
  writeUint32(seg, tiff + 4, 8, false); // IFD0 offset

  // IFD0: 4 entries strictly sorted by ascending tag ID.
  const ifd0 = tiff + 8;
  writeUint16(seg, ifd0, 4, false);
  writeBeIfdEntry(seg, ifd0 + 2, TAG_X_RESOLUTION, TIFF_TYPE_RATIONAL, 1, 62);
  writeBeIfdEntry(seg, ifd0 + 14, TAG_Y_RESOLUTION, TIFF_TYPE_RATIONAL, 1, 70);
  writeBeIfdEntry(seg, ifd0 + 26, TAG_RESOLUTION_UNIT, TIFF_TYPE_SHORT, 1, 2);
  writeBeIfdEntry(seg, ifd0 + 38, TAG_EXIF_IFD_POINTER, TIFF_TYPE_LONG, 1, 78);
  writeUint32(seg, ifd0 + 50, 0, false); // Next IFD0 offset = 0

  // XResolution & YResolution RATIONAL values.
  writeUint32(seg, tiff + 62, clampedDpi, false);
  writeUint32(seg, tiff + 66, 1, false);
  writeUint32(seg, tiff + 70, clampedDpi, false);
  writeUint32(seg, tiff + 74, 1, false);

  // Exif SubIFD at TIFF offset 78: 1 entry (ColorSpace 0xA001 = 1 sRGB).
  const subIfd = tiff + 78;
  writeUint16(seg, subIfd, 1, false);
  writeBeIfdEntry(seg, subIfd + 2, TAG_COLOR_SPACE, TIFF_TYPE_SHORT, 1, 1);
  writeUint32(seg, subIfd + 14, 0, false); // next SubIFD = 0

  return seg;
}
