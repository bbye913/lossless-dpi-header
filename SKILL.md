---
name: lossless-dpi-header
description: >-
  Zero-dependency binary PNG (pHYs, sRGB) and JPEG (APP0 JFIF, APP1 Exif,
  APP13 Photoshop 8BIM 0x03ED) DPI header inspector and lossless rewriter for
  Browser, Node.js, and CLI. Use when inspecting or updating print DPI headers
  without decoding or re-encoding pixels.
---

# `lossless-dpi-header` Agent Skill

Use `lossless-dpi-header` whenever a task needs to inspect or rewrite print resolution (DPI/PPI) metadata on PNG or JPEG byte streams without Canvas re-encoding, native C++ binaries, or pixel loss.

- **Interactive Browser Verifier (Free, Local, No Upload):** [https://artpreplab.com/tools/dpi-converter](https://artpreplab.com/tools/dpi-converter)
- **Repository:** [https://github.com/bbye913/lossless-dpi-header](https://github.com/bbye913/lossless-dpi-header)

## When to Use

- Fixing 72/96 DPI Canvas or web exports so print RIPs, Photoshop, Illustrator, and POD uploaders read `300 DPI` (or any target positive DPI).
- Auditing image dimensions, embedded DPI, ICC profile names (`iCCP`), PNG `cICP` / 16-bit depth, APNG/WebP animation flags, JPEG EXIF orientation, or 4-channel CMYK/YCCK status from raw bytes.
- Preserving compressed `IDAT` pixels, CMYK channels, ICC color profiles, EXIF camera metadata, clipping paths, and post-`EOI` trailers (Android Motion Photo, Ultra HDR Gain Map, MPF).
- Auditing whether a raster image meets effective PPI requirements on a physical print platen (`calculatePrintMetrics`).

## JavaScript / TypeScript API

Install as an ESM package (`"type": "module"`, Node >= 18 or any browser / edge runtime):

```bash
npm install lossless-dpi-header
```

### Standard Inspect, Rewrite, and Print-Audit Pattern

```ts
import {
  DpiHeaderError,
  calculatePrintMetrics,
  inspectImageDpi,
  writeImageDpi,
} from "lossless-dpi-header";

const info = inspectImageDpi(bytes);
// info.format: "png" | "jpeg" | "webp" | "unknown"
// info.widthPx, info.heightPx, info.detectedDpiX, info.detectedDpiY, info.hasExplicitDpi
// Optional: info.bitDepth, info.iccProfileName, info.hasCicp, info.jpegChannels,
//           info.hasAdobeApp14, info.isCmyk, info.exifOrientation, info.headerTruncated

const patched = writeImageDpi(bytes, 300, {
  ensureSrgbChunk: false, // PNG: set true only if you want 13B perceptual sRGB when untagged
  ensureSrgbExif: false,  // JPEG: set true only if you want Exif SubIFD ColorSpace=1 when untagged
});

const audit = calculatePrintMetrics(info.widthPx, info.heightPx, 300, 12, 16);
// audit.verdict: "print_ready" | "borderline" | "low_res"
// audit.effectiveDpiOnPlaten, audit.fittedWidthInches, audit.fittedHeightInches, audit.verdictSummary
```

### Format-Specific & Low-Level Exports

- **PNG**: `isPng`, `writePngDpi`, `stripPngDpi`, `ensurePngSrgbChunk`, `assertValidDpi`
- **JPEG**: `isJpeg`, `inspectJpegHeader`, `writeJpegDpi`
- **JPEG APP1 Exif**: `hasApp1ExifSignature`, `hasApp2IccProfileSignature`, `parseExifDpiFromApp1`, `parseExifOrientationFromApp1`, `patchExifDpiInApp1`, `stripExifDpiFromApp1`, `buildMinimalSrgbExifApp1Segment`
- **JPEG APP13 Photoshop (`8BIM 0x03ED`)**: `PHOTOSHOP_RESOLUTION_INFO_8BIM_BYTES` (`28`), `parsePhotoshopDpiFromApp13`, `patchPhotoshopDpiInApp13`, `stripPhotoshopDpiFromApp13`, `buildPhotoshopResolutionInfo8BimBlock`, `buildStandalonePhotoshopApp13Segment`, `canAppendResolutionInfoToApp13`, `appendResolutionInfoToApp13Segment`
- **WebP (read-only)**: `isWebp`, `parseWebpDimensions`
- **CRC-32**: `CRC32_INITIAL_STATE`, `crc32`, `crc32Update`, `crc32Finalize`

### Error Handling

- Non-finite or `<= 0` DPI throws standard `RangeError`.
- Invalid signatures, unsupported containers (including WebP on write), or truncated/malformed chunks/segments throw `DpiHeaderError` with `error.code` in `"INVALID_PNG" | "INVALID_JPEG" | "UNSUPPORTED_FORMAT" | "CORRUPT_IMAGE"`.

## CLI Usage

```bash
# Zero-install via npx: inspect header metadata and 300 DPI physical dimensions
npx lossless-dpi-header inspect <file> [--json]

# Rewrite DPI losslessly (writes <name>-<dpi>dpi<ext> by default; never overwrites input)
npx lossless-dpi-header set <file> --dpi 300

# Explicit output path or in-place overwrite (mutually exclusive)
npx lossless-dpi-header set <file> --dpi 300 --out <path> [--srgb] [--json]
npx lossless-dpi-header set <file> --dpi 300 --in-place [--srgb] [--json]

# Help & version
npx lossless-dpi-header --help
npx lossless-dpi-header --version
```

- Always use `npx lossless-dpi-header ...` in uninstalled environments; after installing via `npm install lossless-dpi-header` (local or global), the short alias `lossless-dpi` is also available (e.g. `lossless-dpi inspect <file>`).
- `--srgb` enables both `ensureSrgbChunk` (PNG) and `ensureSrgbExif` (JPEG).
- `--out` and `--in-place` cannot be combined; passing both exits non-zero.
- Missing option values or misplaced flags starting with `-` (such as `--out --in-place` or `--dpi --json`) are rejected with a non-zero exit; pass `--out=<path>` (e.g. `--out=-name.png`) if an output filename intentionally starts with `-`.

## Binary Format Pitfalls & Guardrails

1. **PNG `pHYs` Units & CRC-32**: PNG stores density in **pixels per meter** (`Math.round(dpi / 0.0254)`, so `300 DPI = 11811 PPM`) with unit specifier `1`, signed with IEEE 802.3 CRC-32 over chunk type + data. Rewriting requires a complete `IHDR..IDAT..IEND` stream (`IEND` length must be `0`).
2. **PNG `sRGB` Mutual Exclusion (ISO/IEC 15948 §11.3.3.5)**: Never emit `sRGB` alongside `iCCP`, `cICP`, `gAMA`, or `cHRM`. `ensurePngSrgbChunk` / `ensureSrgbChunk: true` automatically skips injection if any pre-`IDAT` color-space chunk exists.
3. **JPEG Triple-Header Precedence**: Adobe tools resolve JPEG DPI in strict order: **`APP13 Photoshop 8BIM 0x03ED` > `APP1 Exif` > `APP0 JFIF`**. Patching only `APP0` fails silently whenever `APP1` or `APP13` already carries a different DPI.
4. **Photoshop `8BIM 0x03ED` Fixed-Point Trap**: Per the Adobe Photoshop specification, `hRes` and `vRes` inside `ResolutionInfo` are **always stored as unsigned 16.16 fixed-point pixels/inch**, even when `hResUnit` or `vResUnit` is `2` (display as pixels/cm). Never multiply by `2.54`.
5. **4-Channel CMYK/YCCK JPEGs (`SOF Nf === 4`)**: JFIF only allows 1-channel Grayscale and 3-channel YCbCr. `writeJpegDpi` strips any illegal `APP0 JFIF` on CMYK inputs and writes DPI via `APP1 Exif` or `APP13 8BIM 0x03ED` (appending 28 bytes to a valid Photoshop `APP13` only if `segLength + 28 <= 65535`, otherwise inserting a compliant 46-byte standalone `APP13`).
6. **JPEG Exif `ColorSpace = 1 (sRGB)` Placement**: Exif 2.32 mandates `ColorSpace (0xA001)` inside the Exif SubIFD referenced by `IFD0 0x8769`, never directly in `IFD0`. `ensureSrgbExif: true` skips injection whenever `APP2 ICC_PROFILE` or an existing `APP1 Exif` is present.
7. **Post-`EOI` Trailing Payloads**: Never slice JPEGs at `FF D9`. Android Motion Photo MP4s, Ultra HDR Gain Maps, and MPF thumbnails live after `EOI`; `writeJpegDpi` validates `SOF`/`SOS`/`EOI` and copies all trailing bytes verbatim.
8. **WebP Limitation**: `inspectImageDpi` inspects WebP dimensions and `VP8X` animation flags, but `writeImageDpi` intentionally fails closed with `DpiHeaderError("UNSUPPORTED_FORMAT")`.
