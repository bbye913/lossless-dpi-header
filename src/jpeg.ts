/**
 * Zero-DOM JPEG DPI header inspector & lossless binary rewriter.
 * Supports `APP0 JFIF`, `APP1 Exif` (`II`/`MM`), `APP13 Photoshop 8BIM 0x03ED`,
 * 4-channel CMYK/YCCK compliance, Exif SubIFD sRGB tagging, and Motion Photo passthrough.
 */

import { assertValidDpi, DpiHeaderError } from "./errors.js";
import {
  buildMinimalSrgbExifApp1Segment,
  hasApp1ExifSignature,
  hasApp2IccProfileSignature,
  parseExifDpiFromApp1,
  parseExifOrientationFromApp1,
  patchExifDpiInApp1,
} from "./jpegExif.js";
import {
  appendResolutionInfoToApp13Segment,
  buildStandalonePhotoshopApp13Segment,
  canAppendResolutionInfoToApp13,
  parsePhotoshopDpiFromApp13,
  patchPhotoshopDpiInApp13,
} from "./jpegPhotoshop.js";
import {
  applySegmentByteEdits,
  isJfifSignature,
  isJpeg,
  isJpegSofMarker,
  iterateJpegSegments,
  type JpegSegment,
  readUint16BE,
  type SegmentByteEdit,
  writeUint16BE,
} from "./jpegScanner.js";

export { isJpeg };

export interface JpegHeaderInspection {
  readonly widthPx: number;
  readonly heightPx: number;
  readonly detectedDpiX: number;
  readonly detectedDpiY: number;
  readonly hasExplicitDpi: boolean;
  readonly exifOrientation?: number;
  readonly jpegChannels?: number;
  readonly hasAdobeApp14?: boolean;
  readonly isCmyk?: boolean;
  /** True when the input slice ended before reaching JPEG `SOS` or `EOI`. */
  readonly headerTruncated?: boolean;
}

export interface WriteJpegDpiOptions {
  /**
   * When `true`, writes `Exif ColorSpace = 1 (sRGB)` inside Exif SubIFD
   * (`IFD0 0x8769 -> 0xA001`) unless `APP2 ICC_PROFILE` or an existing `APP1 Exif` is present.
   */
  readonly ensureSrgbExif?: boolean;
}

interface JpegInspectionState {
  widthPx: number;
  heightPx: number;
  sofChannels: number | null;
  hasAdobeApp14: boolean;
  jfifDpi: { dpiX: number; dpiY: number } | null;
  exifDpi: { dpiX: number; dpiY: number } | null;
  photoshopDpi: { dpiX: number; dpiY: number } | null;
  exifOrientation: number | null;
}

function isAdobeApp14Signature(bytes: Uint8Array, offset: number, segEnd: number): boolean {
  return (
    offset + 9 <= segEnd &&
    bytes[offset + 4] === 0x41 && // A
    bytes[offset + 5] === 0x64 && // d
    bytes[offset + 6] === 0x6f && // o
    bytes[offset + 7] === 0x62 && // b
    bytes[offset + 8] === 0x65 // e
  );
}

function parseJfifDpi(bytes: Uint8Array, offset: number): { dpiX: number; dpiY: number } | null {
  const units = bytes[offset + 11];
  const xDensity = readUint16BE(bytes, offset + 12);
  const yDensity = readUint16BE(bytes, offset + 14);
  if (xDensity <= 0) return null;
  const effectiveY = yDensity > 0 ? yDensity : xDensity;
  if (units === 1) {
    return { dpiX: xDensity, dpiY: effectiveY };
  }
  if (units === 2) {
    return { dpiX: Math.round(xDensity * 2.54), dpiY: Math.round(effectiveY * 2.54) };
  }
  return null;
}

function inspectJpegSegment(
  bytes: Uint8Array,
  segment: JpegSegment,
  state: JpegInspectionState,
): void {
  const { marker, offset, segLength, segEnd } = segment;
  if (marker === 0xe0 && segLength >= 16 && isJfifSignature(bytes, offset)) {
    const parsed = parseJfifDpi(bytes, offset);
    if (parsed) state.jfifDpi = parsed;
    return;
  }
  if (marker === 0xe1) {
    if (state.exifDpi === null) state.exifDpi = parseExifDpiFromApp1(bytes, offset, segEnd);
    if (state.exifOrientation === null) {
      state.exifOrientation = parseExifOrientationFromApp1(bytes, offset, segEnd);
    }
    return;
  }
  if (marker === 0xed) {
    if (state.photoshopDpi === null) {
      state.photoshopDpi = parsePhotoshopDpiFromApp13(bytes, offset, segEnd);
    }
    return;
  }
  if (marker === 0xee && isAdobeApp14Signature(bytes, offset, segEnd)) {
    state.hasAdobeApp14 = true;
    return;
  }
  if (
    isJpegSofMarker(marker) &&
    offset + 9 <= segEnd &&
    state.widthPx === 0 &&
    state.heightPx === 0
  ) {
    const h = readUint16BE(bytes, offset + 5);
    const w = readUint16BE(bytes, offset + 7);
    if (w > 0 && h > 0) {
      state.heightPx = h;
      state.widthPx = w;
      if (offset + 10 <= segEnd) {
        state.sofChannels = bytes[offset + 9];
      }
    }
  }
}

/**
 * Inspects JPEG pixel dimensions, DPI density (precedence: `APP13 8BIM 0x03ED > APP1 Exif > APP0 JFIF`),
 * Exif Orientation, channel count / CMYK flag, and `APP14 Adobe` marker without decoding pixels.
 */
export function inspectJpegHeader(bytes: Uint8Array): JpegHeaderInspection {
  const state: JpegInspectionState = {
    widthPx: 0,
    heightPx: 0,
    sofChannels: null,
    hasAdobeApp14: false,
    jfifDpi: null,
    exifDpi: null,
    photoshopDpi: null,
    exifOrientation: null,
  };

  const summary = iterateJpegSegments(
    bytes,
    (segment) => inspectJpegSegment(bytes, segment, state),
    true,
  );

  // Why: Adobe Photoshop prioritizes APP13 8BIM 0x03ED over APP1 Exif and APP0 JFIF when multiple DPI headers exist.
  const resolvedDpi = state.photoshopDpi ?? state.exifDpi ?? state.jfifDpi;
  const headerTruncated = summary.truncated || (!summary.sawSos && !summary.sawEoi);
  return {
    widthPx: state.widthPx,
    heightPx: state.heightPx,
    detectedDpiX: resolvedDpi ? resolvedDpi.dpiX : 72,
    detectedDpiY: resolvedDpi ? resolvedDpi.dpiY : 72,
    hasExplicitDpi: resolvedDpi !== null,
    ...(state.exifOrientation !== null ? { exifOrientation: state.exifOrientation } : {}),
    ...(state.sofChannels !== null ? { jpegChannels: state.sofChannels } : {}),
    ...(state.hasAdobeApp14 ? { hasAdobeApp14: true } : {}),
    ...(state.sofChannels === 4 ? { isCmyk: true } : {}),
    ...(headerTruncated ? { headerTruncated: true } : {}),
  };
}

function buildApp0JfifSegment(dpi: number): Uint8Array {
  const seg = new Uint8Array(18);
  seg[0] = 0xff;
  seg[1] = 0xe0;
  writeUint16BE(seg, 2, 16);
  seg[4] = 0x4a; // J
  seg[5] = 0x46; // F
  seg[6] = 0x49; // I
  seg[7] = 0x46; // F
  seg[8] = 0x00;
  seg[9] = 0x01; // Major v1
  seg[10] = 0x01; // Minor v1
  seg[11] = 1; // Units: DPI
  writeUint16BE(seg, 12, dpi);
  writeUint16BE(seg, 14, dpi);
  seg[16] = 0; // Xthumbnail
  seg[17] = 0; // Ythumbnail
  return seg;
}

/**
 * Losslessly updates JPEG DPI headers (`APP0 JFIF`, `APP1 Exif`, `APP13 8BIM 0x03ED`):
 * - 4-channel CMYK/YCCK JPEGs strip any illegal `APP0 JFIF` and NEVER insert `APP0` or duplicate
 *   `APP1 Exif`, appending 28B `8BIM 0x03ED` to a valid Photoshop `APP13` when `segLength + 28 <= 65535`
 *   or inserting a compliant standalone short `APP13 0x03ED` segment.
 * - Non-CMYK JPEGs patch or insert `APP0 JFIF`, optionally writing `Exif ColorSpace = 1 (sRGB)` inside
 *   Exif SubIFD (`0x8769 -> 0xA001`) when `APP2 ICC_PROFILE` and existing `APP1 Exif` are absent.
 * - Fails closed on corrupt/truncated streams and preserves trailing bytes after `FF D9` verbatim.
 */
export function writeJpegDpi(
  jpegBytes: Uint8Array,
  dpi: number,
  options?: WriteJpegDpiOptions,
): Uint8Array {
  assertValidDpi(dpi);
  if (!isJpeg(jpegBytes)) {
    throw new DpiHeaderError("INVALID_JPEG", "Invalid JPEG byte stream");
  }

  const clampedDpi = Math.max(1, Math.min(65535, Math.round(dpi)));
  const clone = new Uint8Array(jpegBytes);
  const jfifSegments: Array<{ offset: number; segEnd: number }> = [];
  const app13Segments: Array<{ offset: number; segLength: number; segEnd: number }> = [];
  let hasValidSofDimensions = false;
  let sofChannels: number | null = null;
  let hasApp1Exif = false;
  let hasApp2Icc = false;
  let patchedExif = false;
  let patchedPhotoshop = false;

  const scan = iterateJpegSegments(clone, ({ marker, offset, segLength, segEnd }) => {
    if (
      marker === 0xe0 &&
      segLength >= 16 &&
      offset + 16 <= segEnd &&
      isJfifSignature(clone, offset)
    ) {
      jfifSegments.push({ offset, segEnd });
    } else if (marker === 0xe1) {
      if (hasApp1ExifSignature(clone, offset, segEnd)) hasApp1Exif = true;
      if (patchExifDpiInApp1(clone, offset, segEnd, clampedDpi)) patchedExif = true;
    } else if (marker === 0xe2) {
      if (hasApp2IccProfileSignature(clone, offset, segEnd)) hasApp2Icc = true;
    } else if (marker === 0xed) {
      app13Segments.push({ offset, segLength, segEnd });
      if (patchPhotoshopDpiInApp13(clone, offset, segEnd, clampedDpi)) patchedPhotoshop = true;
    } else if (isJpegSofMarker(marker) && offset + 9 <= segEnd) {
      const h = readUint16BE(clone, offset + 5);
      const w = readUint16BE(clone, offset + 7);
      if (w > 0 && h > 0) {
        hasValidSofDimensions = true;
        if (sofChannels === null && offset + 10 <= segEnd) {
          sofChannels = clone[offset + 9];
        }
      }
    }
  });

  if (scan.truncated || !hasValidSofDimensions || !scan.sawSos || !scan.sawEoi) {
    throw new DpiHeaderError(
      "CORRUPT_IMAGE",
      "JPEG stream is truncated or missing required SOF/SOS/EOI markers",
    );
  }

  const edits: SegmentByteEdit[] = [];
  let wroteDpiHeader = patchedExif || patchedPhotoshop;

  if (sofChannels === 4) {
    // Why: JFIF strictly defines 1-channel Grayscale and 3-channel YCbCr; 4-channel CMYK/YCCK JPEGs
    // must strip illegal APP0 JFIF segments and write DPI via APP1 Exif or APP13 8BIM 0x03ED instead.
    for (const seg of jfifSegments) {
      edits.push({ start: seg.offset, end: seg.segEnd, replacement: null });
    }
    if (!patchedExif && !patchedPhotoshop) {
      const appendable = app13Segments.find((seg) =>
        canAppendResolutionInfoToApp13(clone, seg.offset, seg.segLength, seg.segEnd),
      );
      if (appendable) {
        edits.push({
          start: appendable.offset,
          end: appendable.segEnd,
          replacement: appendResolutionInfoToApp13Segment(
            clone,
            appendable.offset,
            appendable.segLength,
            appendable.segEnd,
            clampedDpi,
          ),
        });
      } else {
        edits.push({
          start: 2,
          end: 2,
          replacement: buildStandalonePhotoshopApp13Segment(clampedDpi),
        });
      }
      wroteDpiHeader = true;
    }
  } else {
    const needsSrgbExif = options?.ensureSrgbExif === true && !hasApp2Icc && !hasApp1Exif;
    if (jfifSegments.length > 0) {
      for (const seg of jfifSegments) {
        clone[seg.offset + 11] = 1; // 1 = dots per inch
        writeUint16BE(clone, seg.offset + 12, clampedDpi);
        writeUint16BE(clone, seg.offset + 14, clampedDpi);
      }
      if (needsSrgbExif) {
        // Why: keep APP0 JFIF immediately after SOI per JFIF v1.02 and place APP1 Exif right after it.
        const afterFirstJfif = jfifSegments[0].segEnd;
        edits.push({
          start: afterFirstJfif,
          end: afterFirstJfif,
          replacement: buildMinimalSrgbExifApp1Segment(clampedDpi),
        });
      }
      wroteDpiHeader = true;
    } else {
      edits.push({ start: 2, end: 2, replacement: buildApp0JfifSegment(clampedDpi) });
      if (needsSrgbExif) {
        edits.push({ start: 2, end: 2, replacement: buildMinimalSrgbExifApp1Segment(clampedDpi) });
      }
      wroteDpiHeader = true;
    }
  }

  if (!wroteDpiHeader) {
    throw new DpiHeaderError("CORRUPT_IMAGE", "Failed to write valid JPEG DPI metadata header");
  }

  return applySegmentByteEdits(clone, edits);
}
