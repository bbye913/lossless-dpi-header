/**
 * Zero-DOM format-dispatching raster header inspector (`PNG`, `JPEG`, `WebP`)
 * and automatic lossless DPI header rewriter (`PNG`, `JPEG`).
 */

import { assertValidDpi, DpiHeaderError } from "./errors.js";
import { inspectJpegHeader, isJpeg, type WriteJpegDpiOptions, writeJpegDpi } from "./jpeg.js";
import {
  hasPngSignature,
  isPng,
  readUint32BE,
  type WritePngDpiOptions,
  writePngDpi,
} from "./png.js";
import { isWebp, parseWebpDimensions } from "./webp.js";

export type DpiImageFormat = "png" | "jpeg" | "webp" | "unknown";

export interface DpiInspectionResult {
  readonly format: DpiImageFormat;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly detectedDpiX: number;
  readonly detectedDpiY: number;
  readonly hasExplicitDpi: boolean;
  /** True when container metadata marks an animated stream (APNG `acTL` or WebP `VP8X ANIM`). */
  readonly isAnimated: boolean;
  /** PNG `IHDR` bit depth (`1 | 2 | 4 | 8 | 16`); `16` denotes 16-bit/channel input. */
  readonly bitDepth?: number;
  /** PNG `iCCP` embedded ICC profile name (e.g. `"Display P3"`, `"Adobe RGB"`), if present. */
  readonly iccProfileName?: string;
  /** True when PNG carries a PNG 3rd-Ed `cICP` color-space chunk. */
  readonly hasCicp?: boolean;
  /** JPEG `SOF` channel count `Nf` (`1`=Gray, `3`=RGB/YCbCr, `4`=CMYK/YCCK). */
  readonly jpegChannels?: number;
  /** True when JPEG carries an `APP14 Adobe` marker segment. */
  readonly hasAdobeApp14?: boolean;
  /** True when JPEG is a 4-channel CMYK/YCCK frame (`SOF Nf === 4`). */
  readonly isCmyk?: boolean;
  /** Optional JPEG EXIF IFD0 Orientation (`1..8`); values `5..8` swap visual width & height. */
  readonly exifOrientation?: number;
  /** True when input slice ended before reaching PNG `IDAT`/`IEND` or JPEG `SOS`/`EOI`. */
  readonly headerTruncated?: boolean;
}

export interface WriteImageDpiOptions extends WritePngDpiOptions, WriteJpegDpiOptions {}

function readPngIccpProfileName(
  bytes: Uint8Array,
  dataStart: number,
  dataLength: number,
): string | null {
  if (dataLength < 2) return null;
  // Why: ISO/IEC 15948 §11.3.3.3 caps iCCP Latin-1 profile names at 1..79 bytes followed by a 0x00 terminator.
  const scanLimit = Math.min(dataStart + dataLength, dataStart + 80);
  let nullPos = -1;
  for (let i = dataStart; i < scanLimit; i++) {
    if (bytes[i] === 0) {
      nullPos = i;
      break;
    }
  }
  if (nullPos <= dataStart) return null;
  let name = "";
  for (let i = dataStart; i < nullPos; i++) {
    name += String.fromCharCode(bytes[i]);
  }
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function inspectPngDpi(bytes: Uint8Array): DpiInspectionResult {
  const widthPx = readUint32BE(bytes, 16);
  const heightPx = readUint32BE(bytes, 20);
  const bitDepth = bytes[24];
  let detectedDpiX = 72;
  let detectedDpiY = 72;
  let hasExplicitDpi = false;
  let isAnimated = false;
  let hasCicp = false;
  let iccProfileName: string | null = null;
  let offset = 8;
  let reachedImageDataOrEnd = false;

  // Why: scan ALL pre-IDAT chunks without early-returning on `pHYs` so trailing `iCCP` wide-gamut
  // profiles, PNG 3rd-Ed `cICP`, and APNG `acTL` animation headers are never missed.
  while (offset + 8 <= bytes.length) {
    const length = readUint32BE(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    if (type === "IDAT" || type === "IEND") {
      // Why: check IDAT/IEND before `nextOffset > bytes.length` so ordinary PNGs whose first IDAT
      // chunk exceeds a 64 KiB header slice are never flagged as `headerTruncated`.
      reachedImageDataOrEnd = true;
      break;
    }
    const nextOffset = offset + 12 + length;
    if (nextOffset > bytes.length || nextOffset <= offset) break;
    const dataStart = offset + 8;

    if (type === "pHYs" && length === 9 && !hasExplicitDpi) {
      const ppuX = readUint32BE(bytes, dataStart);
      const ppuY = readUint32BE(bytes, dataStart + 4);
      const unit = bytes[dataStart + 8];
      if (unit === 1 && ppuX > 0) {
        const effectivePpuY = ppuY > 0 ? ppuY : ppuX;
        detectedDpiX = Math.round(ppuX * 0.0254);
        detectedDpiY = Math.round(effectivePpuY * 0.0254);
        hasExplicitDpi = true;
      }
    } else if (type === "iCCP" && iccProfileName === null) {
      iccProfileName = readPngIccpProfileName(bytes, dataStart, length);
    } else if (type === "cICP" && length === 4) {
      hasCicp = true;
    } else if (type === "acTL" && length === 8 && readUint32BE(bytes, dataStart) >= 1) {
      isAnimated = true;
    }

    offset = nextOffset;
  }

  return {
    format: "png",
    widthPx,
    heightPx,
    detectedDpiX,
    detectedDpiY,
    hasExplicitDpi,
    isAnimated,
    bitDepth,
    ...(iccProfileName !== null ? { iccProfileName } : {}),
    ...(hasCicp ? { hasCicp: true } : {}),
    ...(!reachedImageDataOrEnd ? { headerTruncated: true } : {}),
  };
}

/**
 * Inspects container format, pixel dimensions, embedded DPI metadata, color-space/CMYK hints,
 * and animation markers from raw PNG, JPEG, or WebP bytes without decoding pixels.
 */
export function inspectImageDpi(bytes: Uint8Array): DpiInspectionResult {
  if (isPng(bytes)) {
    return inspectPngDpi(bytes);
  }
  if (isJpeg(bytes)) {
    return {
      format: "jpeg",
      ...inspectJpegHeader(bytes),
      isAnimated: false,
    };
  }
  if (isWebp(bytes)) {
    const { widthPx, heightPx, isAnimated } = parseWebpDimensions(bytes);
    return {
      format: "webp",
      widthPx,
      heightPx,
      detectedDpiX: 72,
      detectedDpiY: 72,
      hasExplicitDpi: false,
      isAnimated,
    };
  }
  return {
    format: "unknown",
    widthPx: 0,
    heightPx: 0,
    detectedDpiX: 72,
    detectedDpiY: 72,
    hasExplicitDpi: false,
    isAnimated: false,
  };
}

/**
 * Auto-detects container magic bytes and losslessly rewrites DPI headers for PNG (`pHYs`)
 * or JPEG (`APP0 JFIF` / `APP1 Exif` / `APP13 8BIM 0x03ED`).
 * Throws `DpiHeaderError("UNSUPPORTED_FORMAT", ...)` for WebP or unrecognized streams.
 */
export function writeImageDpi(
  bytes: Uint8Array,
  dpi: number,
  options?: WriteImageDpiOptions,
): Uint8Array {
  assertValidDpi(dpi);
  if (hasPngSignature(bytes)) {
    return writePngDpi(bytes, dpi, options);
  }
  if (isJpeg(bytes)) {
    return writeJpegDpi(bytes, dpi, options);
  }
  const detected: DpiImageFormat = isWebp(bytes) ? "webp" : "unknown";
  throw new DpiHeaderError(
    "UNSUPPORTED_FORMAT",
    `Lossless DPI header rewriting supports PNG and JPEG only (received ${detected})`,
  );
}
