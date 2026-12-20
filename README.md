# lossless-dpi-header

[![Live Browser Demo](https://img.shields.io/badge/Live%20Browser%20Demo-Free%2C%20Local%2C%20No%20Upload-0f766e?style=for-the-badge)](https://artpreplab.com/tools/dpi-converter)
[![npm version](https://img.shields.io/npm/v/lossless-dpi-header?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/lossless-dpi-header)
[![License: MIT](https://img.shields.io/badge/License-MIT-334155?style=for-the-badge)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-0f766e?style=for-the-badge)](./package.json)

> **Live Browser Demo (Free, Local, No Upload):** Inspect and rewrite PNG and JPEG DPI headers directly in your browser at **[artpreplab.com/tools/dpi-converter](https://artpreplab.com/tools/dpi-converter)**.
> **Technical Deep Dive:** [Rewriting PNG and JPEG DPI Headers in Pure JavaScript Without Decoding a Single Pixel](https://dev.to/bbye913/rewriting-png-and-jpeg-dpi-headers-in-pure-javascript-without-decoding-a-single-pixel-3o3k) (DEV Community).

![Canvas re-encoding vs lossless-dpi-header binary patching](./assets/lossless-vs-canvas.svg)

HTML5 `<canvas>` and general image transcoders decode and re-compress pixels, silently strip CMYK/ICC/EXIF/Motion Photo payloads, and omit PNG `pHYs` or Photoshop `8BIM 0x03ED` resolution blocks—whereas **`lossless-dpi-header`** inspects and rewrites binary PNG and JPEG density headers directly in `Uint8Array` buffers with zero pixel decoding and zero runtime dependencies across browsers, Node.js, Deno, Bun, and Cloudflare Workers.

---

## Install & 10-Line Quickstart

```bash
npm install lossless-dpi-header
```

```ts
import { readFileSync, writeFileSync } from "node:fs";
import { inspectImageDpi, writeImageDpi, calculatePrintMetrics } from "lossless-dpi-header";

const input = new Uint8Array(readFileSync("poster-4500x5400.png"));
const before = inspectImageDpi(input);
const output = writeImageDpi(input, 300); // Zero pixel decode; keeps IDAT / ICC / CMYK / EXIF intact
const audit = calculatePrintMetrics(before.widthPx, before.heightPx, 300, 15, 18);

writeFileSync("poster-300dpi.png", output);
console.log(`${before.detectedDpiX} -> 300 DPI | ${audit.verdictSummary}`);
```

Works identically in browser `File.arrayBuffer()` / `Uint8Array` pipelines without DOM, Canvas, or Node built-ins.

---

## CLI & AI Agent Skill

### Zero-Dependency CLI (`lossless-dpi-header` / `lossless-dpi`)

```bash
# Zero-install via npx: inspect format, pixel size, DPI, ICC/CMYK/EXIF hints, and 300 DPI print size
npx lossless-dpi-header inspect artwork.jpg
npx lossless-dpi-header inspect artwork.jpg --json

# Losslessly rewrite DPI to a safe sibling file (artwork-300dpi.jpg by default)
npx lossless-dpi-header set artwork.jpg --dpi 300

# Write to an explicit path, or overwrite in place, optionally tagging sRGB when safe
npx lossless-dpi-header set artwork.png --dpi 300 --out print-ready.png --srgb
npx lossless-dpi-header set artwork.jpg --dpi 300 --in-place --json
```

After installing the package locally or globally (`npm install lossless-dpi-header`), you can also invoke the short alias `lossless-dpi` directly (for example, `lossless-dpi inspect artwork.jpg`).

**CLI Safety & Flags**

| Command / Flag | Behavior |
| :--- | :--- |
| `inspect <file> [--json]` | Reads binary headers without decoding pixels and reports `physicalAt300Dpi`. |
| `set <file> --dpi <number>` | Rewrites DPI headers losslessly. Defaults to `<name>-<dpi>dpi<ext>` (never overwrites input unless `--in-place` is passed). Missing or flag-like values after `--dpi` are rejected immediately. |
| `--out <path>` | Writes output to an explicit path. Rejects missing paths or misplaced flags starting with `-` (such as `--out --in-place`); pass `--out=<path>` (e.g. `--out=-name.png`) when a filename intentionally starts with `-`. Cannot be combined with `--in-place`. |
| `--in-place` | Overwrites `<file>` in place. Cannot be combined with `--out`. |
| `--srgb` | Sets both `ensureSrgbChunk: true` (PNG) and `ensureSrgbExif: true` (JPEG) when safe. |
| `--json` | Emits machine-readable JSON to `stdout`. |
| `--help` / `-h`, `--version` / `-v` | Prints CLI usage or package version. |

### Agent Skill (`./SKILL.md`)

This package ships with a standalone [`./SKILL.md`](./SKILL.md) included in the published npm tarball (`files` field) so AI coding agents can directly load exact API signatures, CLI options, and binary format pitfalls (CMYK `APP0` prohibition, Photoshop `8BIM 0x03ED` fixed-point units, PNG `sRGB` mutual exclusion, and post-`EOI` passthrough).

---

## Protocol Coverage Matrix

| Container / Header | Inspect | Rewrite / Patch | Strip / Tag | Spec & Compliance Notes |
| :--- | :---: | :---: | :---: | :--- |
| **PNG `pHYs`** | Yes | Yes | `stripPngDpi` | 21-byte chunk (`pixels/meter`, unit `1`, IEEE 802.3 CRC-32) placed right after `IHDR`; validates full `IHDR..IDAT..IEND` (`IEND` length `0`). |
| **PNG `sRGB` / `iCCP` / `cICP`** | `iccProfileName`, `hasCicp`, `bitDepth` | Preserved verbatim | `ensurePngSrgbChunk` / `ensureSrgbChunk` | Inserts 13-byte perceptual `sRGB` before `PLTE`/`IDAT` only if no pre-`IDAT` `iCCP`/`cICP`/`sRGB`/`gAMA`/`cHRM` exists (ISO/IEC 15948 §11.3.3.5). |
| **APNG `acTL`** | `isAnimated` | Preserved verbatim | — | Pre-`IDAT` full scan detects `acTL` without stopping early at `pHYs`. |
| **JPEG `APP13` (`8BIM 0x03ED`)** | Priority #1 | In-place patch / append / standalone | `stripPhotoshopDpiFromApp13` | Reads unsigned 16.16 fixed-point `hRes`/`vRes` as pixels/inch per Adobe spec (even when `hResUnit = 2`); preserves `widthUnit`/`heightUnit` and non-`0x03ED` blocks. |
| **JPEG `APP1 Exif` (TIFF `II`/`MM`)** | Priority #2 + `exifOrientation` | In-place patch / minimal sRGB SubIFD | `stripExifDpiFromApp1` / `ensureSrgbExif` | Handles both little-endian (`II`) and big-endian (`MM`); forces `ResolutionUnit = 2` (inches); places `ColorSpace = 1` strictly in Exif SubIFD (`0x8769 -> 0xA001`). |
| **JPEG `APP0 JFIF`** | Priority #3 | In-place patch / insert (non-CMYK) | Stripped on CMYK | Supports `units = 1` (DPI) and `units = 2` (dpcm) on read; writes 18-byte JFIF v1.01 (`units = 1`). |
| **4-Channel CMYK / YCCK JPEG** | `isCmyk`, `jpegChannels`, `hasAdobeApp14` | Compliant (`APP1` / `APP13`) | Strips illegal `APP0` | Never inserts `APP0 JFIF` or duplicate `APP1 Exif`; appends 28-byte `8BIM 0x03ED` to existing Photoshop `APP13` (`segLength + 28 <= 65535`) or inserts a standalone 46-byte `APP13`. |
| **Post-`EOI` Trailers** | Stops at `SOS` | Preserved verbatim | — | Full SIMD `0xFF` entropy validation verifies `SOF`/`SOS`/`EOI` while copying Android Motion Photo, Ultra HDR Gain Map, and MPF bytes after `FF D9` untouched. |
| **WebP (`VP8X` / `VP8 ` / `VP8L`)** | Dimensions + `isAnimated` | Throws `UNSUPPORTED_FORMAT` | — | Read-only header inspection (RFC 9649 / RFC 6386). |

JPEG inspection precedence follows Adobe Photoshop behavior: **`APP13 Photoshop 8BIM 0x03ED` > `APP1 Exif` > `APP0 JFIF`**. When no explicit density header exists, `hasExplicitDpi` is `false` and `detectedDpiX`/`detectedDpiY` default to `72`.

---

## API Reference

All exports are pure ESM functions and types from `"lossless-dpi-header"`.

### High-Level Format Dispatch

- **`inspectImageDpi(bytes: Uint8Array): DpiInspectionResult`**
  Inspects PNG, JPEG, or WebP headers without decoding pixels. Returns `format: DpiImageFormat` (`"png" | "jpeg" | "webp" | "unknown"`), `widthPx`, `heightPx`, `detectedDpiX`, `detectedDpiY`, `hasExplicitDpi`, `isAnimated`, plus optional `bitDepth`, `iccProfileName`, `hasCicp`, `jpegChannels`, `hasAdobeApp14`, `isCmyk`, `exifOrientation`, and `headerTruncated`.
- **`writeImageDpi(bytes: Uint8Array, dpi: number, options?: WriteImageDpiOptions): Uint8Array`**
  Auto-detects PNG or JPEG magic bytes and rewrites DPI headers losslessly. Throws `RangeError` for non-finite or `<= 0` DPI, and `DpiHeaderError("UNSUPPORTED_FORMAT", ...)` for WebP or unknown streams.
  - `WriteImageDpiOptions`: `{ ensureSrgbChunk?: boolean; ensureSrgbExif?: boolean }`

### PNG Functions

- **`isPng(bytes: Uint8Array): boolean`** — Verifies 8-byte PNG signature and 13-byte `IHDR` with strictly positive width and height.
- **`writePngDpi(pngBytes: Uint8Array, dpi: number, options?: WritePngDpiOptions): Uint8Array`** — Replaces or inserts `pHYs` after `IHDR` with valid CRC-32; optionally injects perceptual `sRGB` (`ensureSrgbChunk: true`) when no pre-`IDAT` color-space chunk exists. Fails closed on truncated streams or non-empty `IEND`.
- **`stripPngDpi(pngBytes: Uint8Array): Uint8Array`** — Removes `pHYs` chunks losslessly; returns `pngBytes` zero-copy if none exist.
- **`ensurePngSrgbChunk(pngBytes: Uint8Array): Uint8Array`** — Inserts a 13-byte perceptual `sRGB` chunk before `PLTE`/`IDAT` only when `iCCP`/`cICP`/`sRGB`/`gAMA`/`cHRM` are absent; returns `pngBytes` zero-copy otherwise.
- **`assertValidDpi(dpi: number): void`** — Throws `RangeError` if `dpi` is not a finite positive number.

### JPEG Functions

- **`isJpeg(bytes: Uint8Array): boolean`** — Checks `0xFF 0xD8` SOI signature (`bytes.length >= 4`).
- **`inspectJpegHeader(bytes: Uint8Array): JpegHeaderInspection`** — Reads dimensions, DPI (`APP13 > APP1 > APP0`), `exifOrientation`, `jpegChannels`, `hasAdobeApp14`, `isCmyk`, and `headerTruncated`.
- **`writeJpegDpi(jpegBytes: Uint8Array, dpi: number, options?: WriteJpegDpiOptions): Uint8Array`** — Rewrites `APP0`/`APP1`/`APP13` headers with full CMYK compliance, optional Exif SubIFD sRGB tagging (`ensureSrgbExif: true`), fail-closed `SOF`/`SOS`/`EOI` validation, and verbatim post-`EOI` passthrough.

### Low-Level JPEG Exif (`APP1`) & Photoshop (`APP13`) Primitives

- **Exif (`APP1` / `APP2`)**:
  - `hasApp1ExifSignature(bytes, segStart, segEnd): boolean`
  - `hasApp2IccProfileSignature(bytes, segStart, segEnd): boolean`
  - `parseExifDpiFromApp1(bytes, segStart, segEnd): { dpiX: number; dpiY: number } | null`
  - `parseExifOrientationFromApp1(bytes, segStart, segEnd): number | null`
  - `patchExifDpiInApp1(bytes, segStart, segEnd, dpi): boolean`
  - `stripExifDpiFromApp1(bytes, segStart, segEnd): StripExifDpiResult` (`{ kind: "unchanged" | "drop_segment" } | { kind: "patched"; segment: Uint8Array }`)
  - `buildMinimalSrgbExifApp1Segment(dpi): Uint8Array`
- **Photoshop (`APP13` / `8BIM 0x03ED`)**:
  - `PHOTOSHOP_RESOLUTION_INFO_8BIM_BYTES` (`28`)
  - `parsePhotoshopDpiFromApp13(bytes, segStart, segEnd): { dpiX: number; dpiY: number } | null`
  - `patchPhotoshopDpiInApp13(bytes, segStart, segEnd, dpi): boolean`
  - `stripPhotoshopDpiFromApp13(bytes, segStart, segEnd): StripPhotoshopDpiResult` (`{ kind: "unchanged" | "drop_segment" } | { kind: "patched"; segment: Uint8Array }`)
  - `buildPhotoshopResolutionInfo8BimBlock(dpi): Uint8Array`
  - `buildStandalonePhotoshopApp13Segment(dpi): Uint8Array`
  - `canAppendResolutionInfoToApp13(bytes, segStart, segLength, segEnd): boolean`
  - `appendResolutionInfoToApp13Segment(bytes, segStart, segLength, segEnd, dpi): Uint8Array`

### Prepress Print Metrics, WebP, CRC-32 & Errors

- **`calculatePrintMetrics(widthPx, heightPx, targetDpi, desiredWidthInches, desiredHeightInches?): PrintDimensionAudit`**
  Computes physical print inches/cm, contain-fit platen sizing (`limitingAxis`, `fittedWidthInches`, `fittedHeightInches`), margins (`marginAxis`, `marginInches`, `marginRatio`), cover-crop deltas (`coverCropAxis`, `coverCropInches`), `effectiveDpiOnPlaten`, `sharpLimitRatio`, `verdict` (`"print_ready" | "borderline" | "low_res"`), and `verdictSummary`.
  - Types: `PrintDimensionAudit`, `PlatenLimitingAxis`, `PlatenMarginAxis`, `PlatenCoverCropAxis`, `PrintResolutionVerdict`
- **WebP**: `isWebp(bytes): boolean`, `parseWebpDimensions(bytes): WebpDimensions` (`{ widthPx, heightPx, isAnimated }`)
- **CRC-32 (IEEE 802.3)**: `CRC32_INITIAL_STATE`, `crc32(bytes)`, `crc32Update(state, bytes)`, `crc32Finalize(state)`
- **Errors**: `DpiHeaderError` with machine-readable `code: DpiHeaderErrorCode` (`"INVALID_PNG" | "INVALID_JPEG" | "UNSUPPORTED_FORMAT" | "CORRUPT_IMAGE"`).

---

## Benchmarks

Measured on **Node v22.13.0** against **5 MB (`4500×5400` px)** prepress inputs (15"×18" at 300 DPI):

| Operation | Input (5 MB, 4500×5400 px) | Mean Latency | Pixel Decoding |
| :--- | :--- | :---: | :---: |
| `inspectImageDpi` | PNG | `~0.001 ms` | None (pre-`IDAT` chunks only) |
| `writePngDpi(..., 300)` | PNG → 300 DPI | `~0.21 ms` | None (21 B `pHYs` + CRC-32 splice) |
| `inspectImageDpi` | JPEG | `~0.002 ms` | None (stops at `SOS`) |
| `writeJpegDpi(..., 300)` | JPEG → 300 DPI | `~2.03 ms` | None (includes SIMD `0xFF` entropy `EOI` check + trailing passthrough) |

- **Compiled `dist/` footprint:** `22` files totaling `92.1 KiB` (`94,330` bytes: `73.3 KiB` `.js` + `18.8 KiB` `.d.ts`)
- **Runtime dependencies:** `0`

---

## License

[MIT](./LICENSE)
