/**
 * lossless-dpi-header
 *
 * Zero-dependency, zero-DOM lossless PNG (`pHYs`) and JPEG (`APP0 JFIF` / `APP1 Exif` /
 * `APP13 Photoshop 8BIM 0x03ED`) binary DPI header inspector and rewriter for Browser,
 * Node.js, Deno, Bun, and Cloudflare Workers.
 */

export { CRC32_INITIAL_STATE, crc32, crc32Finalize, crc32Update } from "./crc32.js";
export { assertValidDpi, DpiHeaderError, type DpiHeaderErrorCode } from "./errors.js";
export {
  type DpiImageFormat,
  type DpiInspectionResult,
  inspectImageDpi,
  type WriteImageDpiOptions,
  writeImageDpi,
} from "./inspect.js";
export {
  inspectJpegHeader,
  isJpeg,
  type JpegHeaderInspection,
  type WriteJpegDpiOptions,
  writeJpegDpi,
} from "./jpeg.js";
export {
  buildMinimalSrgbExifApp1Segment,
  hasApp1ExifSignature,
  hasApp2IccProfileSignature,
  parseExifDpiFromApp1,
  parseExifOrientationFromApp1,
  patchExifDpiInApp1,
  type StripExifDpiResult,
  stripExifDpiFromApp1,
} from "./jpegExif.js";
export {
  appendResolutionInfoToApp13Segment,
  buildPhotoshopResolutionInfo8BimBlock,
  buildStandalonePhotoshopApp13Segment,
  canAppendResolutionInfoToApp13,
  PHOTOSHOP_RESOLUTION_INFO_8BIM_BYTES,
  parsePhotoshopDpiFromApp13,
  patchPhotoshopDpiInApp13,
  type StripPhotoshopDpiResult,
  stripPhotoshopDpiFromApp13,
} from "./jpegPhotoshop.js";
export {
  calculatePrintMetrics,
  type PlatenCoverCropAxis,
  type PlatenLimitingAxis,
  type PlatenMarginAxis,
  type PrintDimensionAudit,
  type PrintResolutionVerdict,
} from "./metrics.js";
export {
  ensurePngSrgbChunk,
  isPng,
  stripPngDpi,
  type WritePngDpiOptions,
  writePngDpi,
} from "./png.js";
export { isWebp, parseWebpDimensions, type WebpDimensions } from "./webp.js";
