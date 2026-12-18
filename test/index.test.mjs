import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  appendResolutionInfoToApp13Segment,
  buildMinimalSrgbExifApp1Segment,
  buildPhotoshopResolutionInfo8BimBlock,
  buildStandalonePhotoshopApp13Segment,
  CRC32_INITIAL_STATE,
  calculatePrintMetrics,
  crc32,
  crc32Finalize,
  crc32Update,
  DpiHeaderError,
  ensurePngSrgbChunk,
  inspectImageDpi,
  inspectJpegHeader,
  isJpeg,
  isPng,
  isWebp,
  parseExifDpiFromApp1,
  parseExifOrientationFromApp1,
  parsePhotoshopDpiFromApp13,
  parseWebpDimensions,
  patchExifDpiInApp1,
  patchPhotoshopDpiInApp13,
  stripExifDpiFromApp1,
  stripPhotoshopDpiFromApp13,
  stripPngDpi,
  writeImageDpi,
  writeJpegDpi,
  writePngDpi,
} from "../dist/index.js";
import {
  assertExifSubIfdSrgbOracle,
  build8BimBlock,
  buildApp0JfifSegment,
  buildApp2IccSegment,
  buildApp14AdobeSegment,
  buildComSegment,
  buildExifApp1Segment,
  buildMinimalJpeg,
  buildMinimalPng,
  buildPhotoshopApp13Segment,
  buildWebpVp8,
  buildWebpVp8l,
  buildWebpVp8x,
  concatBytes,
  makePhysChunk,
  makePngChunk,
  parse8BimBlocksOracle,
  parseJpegSegmentsOracle,
  parsePngChunksOracle,
  u32be,
} from "./_fixtures.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../bin/lossless-dpi.mjs");
const INVALID_DPI_VALUES = [
  0,
  -300,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
];

// ---------------------------------------------------------------------------
// 1. CRC-32 & PNG lossless pHYs / sRGB / strip / fail-closed tests
// ---------------------------------------------------------------------------

describe("CRC-32 & PNG binary DPI header operations", () => {
  it("computes standard IEEE 802.3 CRC-32 single-shot and streaming", () => {
    const vector = new TextEncoder().encode("123456789");
    assert.equal(crc32(vector), 0xcbf43926);
    const s1 = crc32Update(CRC32_INITIAL_STATE, vector.subarray(0, 4));
    const s2 = crc32Update(s1, vector.subarray(4));
    assert.equal(crc32Finalize(s2), 0xcbf43926);
  });

  it("writes 300 DPI pHYs (11811x11811, unit=1, valid CRC32) without touching IDAT bytes", () => {
    const idatPayload = new Uint8Array([0x78, 0x9c, 0x62, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01]);
    const barePng = buildMinimalPng({ width: 3600, height: 4500, idatPayload });
    assert.equal(isPng(barePng), true);
    assert.equal(inspectImageDpi(barePng).hasExplicitDpi, false);

    const out = writePngDpi(barePng, 300);
    const chunks = parsePngChunksOracle(out);
    assert.deepEqual(
      chunks.map((c) => c.type),
      ["IHDR", "pHYs", "IDAT", "IEND"],
    );

    const phys = chunks[1];
    assert.equal(phys.length, 9);
    const dv = new DataView(phys.data.buffer, phys.data.byteOffset, phys.data.byteLength);
    assert.equal(dv.getUint32(0, false), 11811);
    assert.equal(dv.getUint32(4, false), 11811);
    assert.equal(phys.data[8], 1);
    assert.equal(phys.storedCrc, phys.expectedCrc);

    // IDAT bytes are strictly preserved bit-for-bit.
    assert.deepEqual(chunks[2].data, idatPayload);

    const inspected = inspectImageDpi(out);
    assert.equal(inspected.format, "png");
    assert.equal(inspected.widthPx, 3600);
    assert.equal(inspected.heightPx, 4500);
    assert.equal(inspected.detectedDpiX, 300);
    assert.equal(inspected.detectedDpiY, 300);
    assert.equal(inspected.hasExplicitDpi, true);
  });

  it("replaces an existing 72 DPI pHYs chunk without duplicating chunks or touching IDAT", () => {
    const idatPayload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const png72 = buildMinimalPng({
      extraPreIdatChunks: [makePhysChunk(2835)], // 72 DPI
      idatPayload,
    });
    assert.equal(inspectImageDpi(png72).detectedDpiX, 72);
    assert.equal(inspectImageDpi(png72).hasExplicitDpi, true);

    const out = writePngDpi(png72, 300);
    const chunks = parsePngChunksOracle(out);
    assert.equal(chunks.filter((c) => c.type === "pHYs").length, 1);
    assert.equal(inspectImageDpi(out).detectedDpiX, 300);
    assert.deepEqual(chunks.find((c) => c.type === "IDAT")?.data, idatPayload);
  });

  it("strips pHYs losslessly and returns the original reference zero-copy when absent", () => {
    const barePng = buildMinimalPng();
    assert.strictEqual(stripPngDpi(barePng), barePng);

    const png300 = writePngDpi(barePng, 300);
    const stripped = stripPngDpi(png300);
    assert.notStrictEqual(stripped, png300);
    assert.deepEqual(stripped, barePng);
    assert.equal(inspectImageDpi(stripped).hasExplicitDpi, false);
  });

  it("embeds sRGB before PLTE/IDAT via ensurePngSrgbChunk and writePngDpi, skipping sRGB/iCCP/cICP/gAMA/cHRM zero-copy", () => {
    const plteChunk = makePngChunk("PLTE", new Uint8Array([255, 0, 0, 0, 255, 0]));
    const indexedPng = buildMinimalPng({ colorType: 3, extraPreIdatChunks: [plteChunk] });
    const withSrgb = ensurePngSrgbChunk(indexedPng);
    const chunks = parsePngChunksOracle(withSrgb);
    assert.deepEqual(
      chunks.map((c) => c.type),
      ["IHDR", "sRGB", "PLTE", "IDAT", "IEND"],
    );
    assert.deepEqual(chunks[1].data, new Uint8Array([0]));
    assert.equal(chunks[1].storedCrc, chunks[1].expectedCrc);

    // Existing sRGB, iCCP, cICP, gAMA, and cHRM must return original reference zero-copy.
    assert.strictEqual(ensurePngSrgbChunk(withSrgb), withSrgb);

    const iccpData = concatBytes([
      new TextEncoder().encode("Display P3\0"),
      new Uint8Array([0, 0x78, 0x9c]),
    ]);
    const colorSpaceFixtures = [
      { type: "iCCP", chunk: makePngChunk("iCCP", iccpData) },
      { type: "cICP", chunk: makePngChunk("cICP", new Uint8Array([12, 13, 0, 1])) },
      { type: "gAMA", chunk: makePngChunk("gAMA", new Uint8Array(u32be(45455))) },
      { type: "cHRM", chunk: makePngChunk("cHRM", new Uint8Array(32)) },
    ];
    for (const { type, chunk } of colorSpaceFixtures) {
      const pngWithColor = buildMinimalPng({ extraPreIdatChunks: [chunk] });
      assert.strictEqual(
        ensurePngSrgbChunk(pngWithColor),
        pngWithColor,
        `ensurePngSrgbChunk must zero-copy skip when ${type} exists`,
      );
      const stamped = writePngDpi(pngWithColor, 300, { ensureSrgbChunk: true });
      assert.deepEqual(
        parsePngChunksOracle(stamped).map((c) => c.type),
        ["IHDR", "pHYs", type, "IDAT", "IEND"],
        `writePngDpi must not insert sRGB when ${type} exists`,
      );
    }

    // Single-pass writePngDpi(..., { ensureSrgbChunk: true }) on bare PNG embeds both.
    const barePng = buildMinimalPng();
    const stampedBoth = writePngDpi(barePng, 300, { ensureSrgbChunk: true });
    assert.deepEqual(
      parsePngChunksOracle(stampedBoth).map((c) => c.type),
      ["IHDR", "pHYs", "sRGB", "IDAT", "IEND"],
    );
  });

  it("rejects invalid DPI values with RangeError and corrupt/truncated/non-zero IEND PNGs with DpiHeaderError", () => {
    const validPng = buildMinimalPng();
    for (const badDpi of INVALID_DPI_VALUES) {
      assert.throws(() => writePngDpi(validPng, badDpi), RangeError);
    }

    assert.throws(
      () => writePngDpi(new Uint8Array([1, 2, 3, 4]), 300),
      (err) => err instanceof DpiHeaderError && err.code === "INVALID_PNG",
    );

    const truncated = validPng.subarray(0, validPng.length - 6);
    assert.throws(
      () => writePngDpi(truncated, 300),
      (err) => err instanceof DpiHeaderError && err.code === "CORRUPT_IMAGE",
    );

    // Non-zero IEND payload must fail closed.
    const badIend = concatBytes([
      validPng.subarray(0, validPng.length - 12),
      makePngChunk("IEND", new Uint8Array([0x01])),
    ]);
    assert.throws(
      () => writePngDpi(badIend, 300),
      (err) => err instanceof DpiHeaderError && err.code === "CORRUPT_IMAGE",
    );
    assert.throws(
      () => stripPngDpi(badIend),
      (err) => err instanceof DpiHeaderError && err.code === "CORRUPT_IMAGE",
    );
  });
});

// ---------------------------------------------------------------------------
// 2. JPEG JFIF / Exif (II & MM) / Photoshop 8BIM / CMYK / Motion Photo / sRGB
// ---------------------------------------------------------------------------

describe("JPEG binary DPI header inspection & lossless rewriting", () => {
  it("inserts APP0 JFIF on a bare JPEG and preserves SOS..EOI entropy bytes verbatim", () => {
    const entropy = new Uint8Array([0xaa, 0xbb, 0xff, 0x00, 0xcc, 0xdd, 0xee]);
    const bare = buildMinimalJpeg({ width: 1800, height: 2400, entropy });
    assert.equal(isJpeg(bare), true);
    assert.equal(inspectJpegHeader(bare).hasExplicitDpi, false);

    const out = writeJpegDpi(bare, 300);
    const { segments, sosOffset } = parseJpegSegmentsOracle(out);
    assert.equal(segments[0].marker, 0xe0);
    const app0 = segments[0].raw;
    const dv = new DataView(app0.buffer, app0.byteOffset, app0.byteLength);
    assert.equal(app0[11], 1); // units = inches
    assert.equal(dv.getUint16(12, false), 300);
    assert.equal(dv.getUint16(14, false), 300);

    // Entropy data + EOI preserved bit-for-bit.
    const origSosOffset = parseJpegSegmentsOracle(bare).sosOffset;
    assert.deepEqual(out.subarray(sosOffset), bare.subarray(origSosOffset));
  });

  it("updates existing APP0 JFIF in-place (converting units=2 cm to units=1 inches)", () => {
    const jpegCm = buildMinimalJpeg({
      segments: [buildApp0JfifSegment({ units: 2, xDensity: 28, yDensity: 28 })],
    });
    assert.equal(inspectJpegHeader(jpegCm).detectedDpiX, 71);

    const out = writeJpegDpi(jpegCm, 300);
    const { segments } = parseJpegSegmentsOracle(out);
    assert.equal(segments.filter((s) => s.marker === 0xe0).length, 1);
    assert.equal(out[segments[0].offset + 11], 1);
    assert.equal(inspectJpegHeader(out).detectedDpiX, 300);
  });

  it("parses & patches APP1 Exif in both Intel (II) and Motorola (MM) endianness, normalizing unit=3 cm to unit=2 inches", () => {
    for (const littleEndian of [true, false]) {
      const app1 = buildExifApp1Segment({
        littleEndian,
        xNum: 28,
        xDen: 1,
        yNum: 28,
        yDen: 1,
        unit: 3,
        orientation: 6,
      });
      const jpeg = buildMinimalJpeg({ segments: [app1] });
      const before = inspectJpegHeader(jpeg);
      assert.equal(before.detectedDpiX, 71);
      assert.equal(before.exifOrientation, 6);

      const out = writeJpegDpi(jpeg, 300);
      const { segments } = parseJpegSegmentsOracle(out);
      const outApp1 = segments.find((s) => s.marker === 0xe1);
      assert.ok(outApp1);
      const expectedMarker = littleEndian ? 0x49 : 0x4d;
      assert.equal(outApp1.raw[10], expectedMarker);
      assert.equal(outApp1.raw[11], expectedMarker);

      const parsed = parseExifDpiFromApp1(out, outApp1.offset, outApp1.segEnd);
      assert.deepEqual(parsed, { dpiX: 300, dpiY: 300 });
      assert.equal(parseExifOrientationFromApp1(out, outApp1.offset, outApp1.segEnd), 6);

      // Verify ResolutionUnit tag value directly in raw bytes.
      const dv = new DataView(outApp1.raw.buffer, outApp1.raw.byteOffset, outApp1.raw.byteLength);
      const entryCount = dv.getUint16(18, littleEndian);
      let foundUnit = -1;
      for (let i = 0; i < entryCount; i++) {
        const entryPos = 20 + i * 12;
        if (dv.getUint16(entryPos, littleEndian) === 0x0128) {
          foundUnit = dv.getUint16(entryPos + 8, littleEndian);
        }
      }
      assert.equal(foundUnit, 2);
    }
  });

  it("enforces APP13 > APP1 > APP0 read precedence and patches all three headers while preserving widthUnit/heightUnit and 0x0404 IPTC bytes", () => {
    const iptcPayload = new Uint8Array([0x1c, 0x02, 0x00, 0x00, 0x41, 0x50]);
    const app0 = buildApp0JfifSegment({ units: 1, xDensity: 72, yDensity: 72 });
    const app1 = buildExifApp1Segment({ littleEndian: true, xNum: 150, yNum: 150, unit: 2 });
    const app13 = buildPhotoshopApp13Segment({
      dpi: 240,
      resUnit: 2, // cm display unit — Photoshop still stores 16.16 ppi!
      widthUnit: 2,
      heightUnit: 3,
      extraBlocks: [build8BimBlock(0x0404, iptcPayload)],
    });

    const app0And1 = buildMinimalJpeg({ segments: [app0, app1] });
    assert.equal(inspectJpegHeader(app0And1).detectedDpiX, 150);

    const allThree = buildMinimalJpeg({ segments: [app0, app1, app13] });
    assert.equal(inspectJpegHeader(allThree).detectedDpiX, 240);

    const out = writeJpegDpi(allThree, 300);
    const { segments } = parseJpegSegmentsOracle(out);
    const outApp0 = segments.find((s) => s.marker === 0xe0);
    const outApp1 = segments.find((s) => s.marker === 0xe1);
    const outApp13 = segments.find((s) => s.marker === 0xed);
    assert.ok(outApp0 && outApp1 && outApp13);

    const dv0 = new DataView(outApp0.raw.buffer, outApp0.raw.byteOffset, outApp0.raw.byteLength);
    assert.equal(dv0.getUint16(12, false), 300);
    assert.deepEqual(parseExifDpiFromApp1(out, outApp1.offset, outApp1.segEnd), {
      dpiX: 300,
      dpiY: 300,
    });
    assert.deepEqual(parsePhotoshopDpiFromApp13(out, outApp13.offset, outApp13.segEnd), {
      dpiX: 300,
      dpiY: 300,
    });

    // Independently inspect raw 8BIM blocks in patched APP13 segment.
    const bimBlocks = parse8BimBlocksOracle(outApp13.raw);
    const iptcBlock = bimBlocks.find((b) => b.resourceId === 0x0404);
    const resBlock = bimBlocks.find((b) => b.resourceId === 0x03ed);
    assert.ok(iptcBlock && resBlock);
    assert.deepEqual(iptcBlock.data, iptcPayload);

    const resDv = new DataView(resBlock.data.buffer, resBlock.data.byteOffset, resBlock.data.byteLength);
    assert.equal(resDv.getUint32(0, false), 300 * 65536); // hRes 16.16 ppi
    assert.equal(resDv.getUint16(4, false), 1); // hResUnit normalized to 1 (ppi)
    assert.equal(resDv.getUint16(6, false), 2); // widthUnit preserved verbatim
    assert.equal(resDv.getUint32(8, false), 300 * 65536); // vRes 16.16 ppi
    assert.equal(resDv.getUint16(12, false), 1); // vResUnit normalized to 1 (ppi)
    assert.equal(resDv.getUint16(14, false), 3); // heightUnit preserved verbatim
  });

  it("handles 4-channel CMYK JPEGs: strips illegal APP0, appends to existing APP13, and falls back to standalone APP13 when near 64 KiB limit", () => {
    // Variant A: CMYK with illegal APP0 JFIF and no APP1/APP13.
    const cmykWithIllegalApp0 = buildMinimalJpeg({
      channels: 4,
      segments: [
        buildApp0JfifSegment({ units: 1, xDensity: 72, yDensity: 72 }),
        buildApp14AdobeSegment(2),
      ],
    });
    const outA = writeJpegDpi(cmykWithIllegalApp0, 300);
    const segsA = parseJpegSegmentsOracle(outA).segments;
    assert.equal(segsA.filter((s) => s.marker === 0xe0).length, 0);
    const app13A = segsA.find((s) => s.marker === 0xed);
    assert.ok(app13A);
    assert.equal(app13A.raw.length, 46);
    const infoA = inspectJpegHeader(outA);
    assert.equal(infoA.isCmyk, true);
    assert.equal(infoA.hasAdobeApp14, true);
    assert.equal(infoA.detectedDpiX, 300);

    // Variant B: CMYK with existing Photoshop APP13 without 0x03ED -> appends 28B block.
    const existingApp13 = buildPhotoshopApp13Segment({
      includeResolution: false,
      extraBlocks: [build8BimBlock(0x0404, new Uint8Array([1, 2, 3, 4]))],
    });
    const cmykWithApp13 = buildMinimalJpeg({ channels: 4, segments: [existingApp13] });
    const outB = writeJpegDpi(cmykWithApp13, 300);
    const segsB = parseJpegSegmentsOracle(outB).segments;
    const app13ListB = segsB.filter((s) => s.marker === 0xed);
    assert.equal(app13ListB.length, 1);
    assert.equal(app13ListB[0].raw.length, existingApp13.length + 28);
    assert.equal(inspectJpegHeader(outB).detectedDpiX, 300);

    // Variant C: CMYK with near-64KiB Photoshop APP13 (segLength + 28 > 65535) -> standalone APP13 fallback.
    const hugeApp13 = buildPhotoshopApp13Segment({
      includeResolution: false,
      extraBlocks: [build8BimBlock(0x0404, new Uint8Array(65480))],
    });
    assert.ok(hugeApp13.length - 2 + 28 > 65535);
    const cmykNearMax = buildMinimalJpeg({ channels: 4, segments: [hugeApp13] });
    const outC = writeJpegDpi(cmykNearMax, 300);
    const segsC = parseJpegSegmentsOracle(outC).segments;
    const app13ListC = segsC.filter((s) => s.marker === 0xed);
    assert.equal(app13ListC.length, 2);
    assert.equal(app13ListC[0].raw.length, 46);
    assert.equal(app13ListC[1].raw.length, hugeApp13.length);
    assert.equal(inspectJpegHeader(outC).detectedDpiX, 300);
  });

  it("preserves Motion Photo / Ultra HDR trailing bytes after FF D9 verbatim", () => {
    const trailer = new TextEncoder().encode("\x00\x00\x00\x18ftypmp42MOTION_PHOTO_PAYLOAD_BYTES");
    const motionJpeg = buildMinimalJpeg({ trailingAfterEoi: trailer });
    const out = writeJpegDpi(motionJpeg, 300);
    assert.deepEqual(out.subarray(out.length - trailer.length), trailer);
    assert.equal(out[out.length - trailer.length - 2], 0xff);
    assert.equal(out[out.length - trailer.length - 1], 0xd9);
  });

  it("handles ensureSrgbExif across bare JPEG, existing APP0 JFIF (ordering), existing APP1 Exif (no duplicate), and APP2 ICC_PROFILE (skip)", () => {
    // 1. Bare JPEG -> APP0 JFIF first, APP1 Exif SubIFD ColorSpace=1 right after.
    const bare = buildMinimalJpeg();
    const outBare = writeJpegDpi(bare, 300, { ensureSrgbExif: true });
    const segsBare = parseJpegSegmentsOracle(outBare).segments;
    assert.equal(segsBare[0].marker, 0xe0);
    assert.equal(segsBare[1].marker, 0xe1);
    assertExifSubIfdSrgbOracle(segsBare[1].raw);

    // 2. Existing APP0 JFIF + trailing COM -> new APP1 Exif inserted strictly after first APP0 JFIF (before COM).
    const jfifWithCom = buildMinimalJpeg({
      segments: [
        buildApp0JfifSegment({ units: 1, xDensity: 72, yDensity: 72 }),
        buildComSegment("keep-order"),
      ],
    });
    const outJfif = writeJpegDpi(jfifWithCom, 300, { ensureSrgbExif: true });
    const segsJfif = parseJpegSegmentsOracle(outJfif).segments;
    assert.equal(segsJfif[0].marker, 0xe0);
    assert.equal(segsJfif[1].marker, 0xe1);
    assert.equal(segsJfif[2].marker, 0xfe);
    assertExifSubIfdSrgbOracle(segsJfif[1].raw);
    assert.equal(inspectJpegHeader(outJfif).detectedDpiX, 300);

    // 3. Existing APP1 Exif -> patches in-place without inserting a second APP1 segment.
    const existingExif = buildMinimalJpeg({
      segments: [buildExifApp1Segment({ littleEndian: true, xNum: 96, yNum: 96, unit: 2 })],
    });
    const outExistingExif = writeJpegDpi(existingExif, 300, { ensureSrgbExif: true });
    const segsExif = parseJpegSegmentsOracle(outExistingExif).segments;
    assert.equal(segsExif.filter((s) => s.marker === 0xe1).length, 1);
    assert.equal(inspectJpegHeader(outExistingExif).detectedDpiX, 300);

    // 4. Existing APP2 ICC_PROFILE -> skips injecting APP1 Exif.
    const iccJpeg = buildMinimalJpeg({ segments: [buildApp2IccSegment()] });
    const outIcc = writeJpegDpi(iccJpeg, 300, { ensureSrgbExif: true });
    assert.equal(
      parseJpegSegmentsOracle(outIcc).segments.filter((s) => s.marker === 0xe1).length,
      0,
    );
  });

  it("validates DPI upfront across all 6 low-level JPEG Exif/Photoshop writers without mutating buffers", () => {
    const exifOrig = buildExifApp1Segment({ littleEndian: true, xNum: 72, yNum: 72, unit: 2 });
    const psOrig = buildPhotoshopApp13Segment({ dpi: 150 });
    const psAppendOrig = buildPhotoshopApp13Segment({
      includeResolution: false,
      extraBlocks: [build8BimBlock(0x0404, new Uint8Array([1, 2, 3, 4]))],
    });

    for (const badDpi of INVALID_DPI_VALUES) {
      const exifCopy = new Uint8Array(exifOrig);
      assert.throws(() => patchExifDpiInApp1(exifCopy, 0, exifCopy.length, badDpi), RangeError);
      assert.deepEqual(exifCopy, exifOrig, "patchExifDpiInApp1 must not mutate buffer on invalid DPI");

      assert.throws(() => buildMinimalSrgbExifApp1Segment(badDpi), RangeError);

      const psCopy = new Uint8Array(psOrig);
      assert.throws(() => patchPhotoshopDpiInApp13(psCopy, 0, psCopy.length, badDpi), RangeError);
      assert.deepEqual(psCopy, psOrig, "patchPhotoshopDpiInApp13 must not mutate buffer on invalid DPI");

      assert.throws(() => buildPhotoshopResolutionInfo8BimBlock(badDpi), RangeError);
      assert.throws(() => buildStandalonePhotoshopApp13Segment(badDpi), RangeError);
      assert.throws(
        () =>
          appendResolutionInfoToApp13Segment(
            psAppendOrig,
            0,
            psAppendOrig.length - 2,
            psAppendOrig.length,
            badDpi,
          ),
        RangeError,
      );
    }
  });

  it("strips Exif and Photoshop DPI segments cleanly while preserving non-DPI metadata", () => {
    const exifWithOrient = buildExifApp1Segment({ orientation: 8 });
    const strippedExif = stripExifDpiFromApp1(exifWithOrient, 0, exifWithOrient.length);
    assert.equal(strippedExif.kind, "patched");
    assert.equal(parseExifDpiFromApp1(strippedExif.segment, 0, strippedExif.segment.length), null);
    assert.equal(
      parseExifOrientationFromApp1(strippedExif.segment, 0, strippedExif.segment.length),
      8,
    );

    const exifOnlyDpi = buildExifApp1Segment({ orientation: null });
    assert.equal(stripExifDpiFromApp1(exifOnlyDpi, 0, exifOnlyDpi.length).kind, "drop_segment");

    const psWithIptc = buildPhotoshopApp13Segment({
      dpi: 300,
      extraBlocks: [build8BimBlock(0x0404, new Uint8Array([1, 2, 3, 4]))],
    });
    const strippedPs = stripPhotoshopDpiFromApp13(psWithIptc, 0, psWithIptc.length);
    assert.equal(strippedPs.kind, "patched");
    assert.equal(parsePhotoshopDpiFromApp13(strippedPs.segment, 0, strippedPs.segment.length), null);

    const psOnlyDpi = buildPhotoshopApp13Segment({ dpi: 300 });
    assert.equal(stripPhotoshopDpiFromApp13(psOnlyDpi, 0, psOnlyDpi.length).kind, "drop_segment");
  });

  it("fails closed with DpiHeaderError on non-JPEG or truncated JPEG missing EOI", () => {
    assert.throws(
      () => writeJpegDpi(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), 300),
      (err) => err instanceof DpiHeaderError && err.code === "INVALID_JPEG",
    );

    const truncatedNoEoi = buildMinimalJpeg({ omitEoi: true });
    assert.throws(
      () => writeJpegDpi(truncatedNoEoi, 300),
      (err) => err instanceof DpiHeaderError && err.code === "CORRUPT_IMAGE",
    );
  });
});

// ---------------------------------------------------------------------------
// 3. WebP dimensions, extended PNG inspection & writeImageDpi auto-dispatch
// ---------------------------------------------------------------------------

describe("WebP parsing, extended inspection & writeImageDpi auto-dispatch", () => {
  it("parses VP8X (static & animated), VP8 keyframe, and VP8L dimensions", () => {
    const vp8xAnim = buildWebpVp8x(1920, 1080, true);
    assert.equal(isWebp(vp8xAnim), true);
    assert.deepEqual(parseWebpDimensions(vp8xAnim), {
      widthPx: 1920,
      heightPx: 1080,
      isAnimated: true,
    });
    assert.equal(inspectImageDpi(vp8xAnim).format, "webp");
    assert.equal(inspectImageDpi(vp8xAnim).isAnimated, true);

    const vp8 = buildWebpVp8(1200, 900, true);
    assert.deepEqual(parseWebpDimensions(vp8), { widthPx: 1200, heightPx: 900, isAnimated: false });
    assert.deepEqual(parseWebpDimensions(buildWebpVp8(1200, 900, false)), {
      widthPx: 0,
      heightPx: 0,
      isAnimated: false,
    });

    const vp8l = buildWebpVp8l(800, 600);
    assert.deepEqual(parseWebpDimensions(vp8l), { widthPx: 800, heightPx: 600, isAnimated: false });
  });

  it("inspects APNG, 16-bit depth, iCCP profile name, and cICP flags on PNG", () => {
    const iccp = makePngChunk(
      "iCCP",
      concatBytes([new TextEncoder().encode("Display P3\0"), new Uint8Array([0, 0x78, 0x9c])]),
    );
    const cicp = makePngChunk("cICP", new Uint8Array([12, 13, 0, 1]));
    const actl = makePngChunk("acTL", new Uint8Array([...u32be(4), ...u32be(0)]));
    const png = buildMinimalPng({ bitDepth: 16, extraPreIdatChunks: [iccp, cicp, actl] });
    const info = inspectImageDpi(png);
    assert.equal(info.bitDepth, 16);
    assert.equal(info.iccProfileName, "Display P3");
    assert.equal(info.hasCicp, true);
    assert.equal(info.isAnimated, true);
  });

  it("dispatches PNG and JPEG via writeImageDpi and throws UNSUPPORTED_FORMAT for WebP/unknown", () => {
    const pngOut = writeImageDpi(buildMinimalPng(), 300);
    assert.equal(inspectImageDpi(pngOut).detectedDpiX, 300);

    const jpegOut = writeImageDpi(buildMinimalJpeg(), 300);
    assert.equal(inspectImageDpi(jpegOut).detectedDpiX, 300);

    assert.throws(
      () => writeImageDpi(buildWebpVp8l(64, 64), 300),
      (err) => err instanceof DpiHeaderError && err.code === "UNSUPPORTED_FORMAT",
    );
    assert.throws(
      () => writeImageDpi(new TextEncoder().encode("GIF89a..."), 300),
      (err) => err instanceof DpiHeaderError && err.code === "UNSUPPORTED_FORMAT",
    );
  });
});

// ---------------------------------------------------------------------------
// 4. calculatePrintMetrics pure math & boundary guards
// ---------------------------------------------------------------------------

describe("calculatePrintMetrics prepress audit math", () => {
  it("handles 4-arg width-only fit and 5-arg contain fit (width, height, exact)", () => {
    const wOnly = calculatePrintMetrics(3600, 4800, 300, 12);
    assert.equal(wOnly.limitingAxis, "width");
    assert.equal(wOnly.targetPlatenHeightInches, null);
    assert.equal(wOnly.effectiveDpiOnPlaten, 300);
    assert.equal(wOnly.verdict, "print_ready");
    assert.equal(wOnly.meetsFullTargetDpi, true);

    const exact = calculatePrintMetrics(3600, 4800, 300, 12, 16);
    assert.equal(exact.limitingAxis, "exact");
    assert.equal(exact.marginAxis, "none");
    assert.equal(exact.verdict, "print_ready");

    const tallOnSquare = calculatePrintMetrics(2000, 4000, 300, 12, 12);
    assert.equal(tallOnSquare.limitingAxis, "height");
    assert.equal(tallOnSquare.marginAxis, "horizontal");
    assert.equal(tallOnSquare.coverCropAxis, "vertical");
    assert.equal(tallOnSquare.fittedWidthInches, 6);
    assert.equal(tallOnSquare.fittedHeightInches, 12);

    const wideOnPortrait = calculatePrintMetrics(4000, 2000, 300, 12, 16);
    assert.equal(wideOnPortrait.limitingAxis, "width");
    assert.equal(wideOnPortrait.marginAxis, "vertical");
    assert.equal(wideOnPortrait.coverCropAxis, "horizontal");
  });

  it("classifies print_ready, borderline, low_res and guards 0/NaN/Infinity inputs", () => {
    assert.equal(calculatePrintMetrics(3300, 4400, 300, 12, 16).verdict, "print_ready");
    assert.equal(calculatePrintMetrics(2400, 3200, 300, 12, 16).verdict, "borderline");
    assert.equal(calculatePrintMetrics(1200, 1600, 300, 12, 16).verdict, "low_res");

    for (const bad of [
      calculatePrintMetrics(0, 1000, 300, 12, 16),
      calculatePrintMetrics(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN, -5, Number.NaN),
    ]) {
      assert.equal(bad.verdict, "low_res");
      assert.equal(bad.effectiveDpiOnPlaten, 0);
      assert.equal(Number.isNaN(bad.widthInches), false);
      assert.equal(Number.isNaN(bad.sharpLimitRatio), false);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. CLI smoke & flag-swallowing regression tests (isolated temp dir)
// ---------------------------------------------------------------------------

describe("lossless-dpi CLI smoke tests", () => {
  it("runs inspect, set --out, default safe output, --in-place, --version, --help, and rejects flag-swallowing / invalid args", () => {
    const workDir = mkdtempSync(path.join(tmpdir(), "lossless-dpi-cli-"));
    try {
      const idatPayload = new Uint8Array([
        0x78, 0x9c, 0x63, 0x60, 0x00, 0x02, 0x00, 0x00, 0x05, 0x00, 0x01,
      ]);
      const inputPng = buildMinimalPng({ width: 3600, height: 4800, idatPayload });
      const inputPath = path.join(workDir, "poster.png");
      const outPath = path.join(workDir, "poster-out.png");
      writeFileSync(inputPath, inputPng);

      // --version & --help (includes npx lossless-dpi-header & installed lossless-dpi alias)
      const ver = execFileSync(process.execPath, [CLI_PATH, "--version"], {
        encoding: "utf8",
      }).trim();
      assert.equal(ver, "0.1.0");
      const help = execFileSync(process.execPath, [CLI_PATH, "--help"], { encoding: "utf8" });
      assert.match(help, /npx lossless-dpi-header inspect/);
      assert.match(help, /npx lossless-dpi-header set/);
      assert.match(help, /lossless-dpi inspect/);

      // inspect --json & human-readable output
      const inspected = JSON.parse(
        execFileSync(process.execPath, [CLI_PATH, "inspect", inputPath, "--json"], {
          encoding: "utf8",
        }),
      );
      assert.equal(inspected.format, "png");
      assert.equal(inspected.widthPx, 3600);
      assert.equal(inspected.heightPx, 4800);
      assert.equal(inspected.hasExplicitDpi, false);
      assert.deepEqual(inspected.physicalAt300Dpi, {
        widthInches: 12,
        heightInches: 16,
        widthCm: 30.48,
        heightCm: 40.64,
      });

      const humanInspect = execFileSync(process.execPath, [CLI_PATH, "inspect", inputPath], {
        encoding: "utf8",
      });
      assert.match(humanInspect, /Format:\s+PNG/);
      assert.match(humanInspect, /At 300 DPI:\s+12" × 16"/);

      // set --dpi 300 --out <path> --srgb --json
      const setResult = JSON.parse(
        execFileSync(
          process.execPath,
          [CLI_PATH, "set", inputPath, "--dpi", "300", "--out", outPath, "--srgb", "--json"],
          { encoding: "utf8" },
        ),
      );
      assert.equal(setResult.writtenDpiX, 300);
      assert.equal(setResult.lossless, true);
      const writtenChunks = parsePngChunksOracle(new Uint8Array(readFileSync(outPath)));
      assert.deepEqual(
        writtenChunks.map((c) => c.type),
        ["IHDR", "pHYs", "sRGB", "IDAT", "IEND"],
      );
      assert.deepEqual(writtenChunks[3].data, idatPayload);
      assert.deepEqual(new Uint8Array(readFileSync(inputPath)), inputPng);

      // Default output path without --out writes <stem>-300dpi.png safely without overwriting original.
      execFileSync(process.execPath, [CLI_PATH, "set", inputPath, "--dpi=300"], {
        encoding: "utf8",
      });
      const defaultOutPath = path.join(workDir, "poster-300dpi.png");
      assert.equal(inspectImageDpi(new Uint8Array(readFileSync(defaultOutPath))).detectedDpiX, 300);
      assert.deepEqual(new Uint8Array(readFileSync(inputPath)), inputPng);

      // Explicit --out=-weird.png allows leading-dash filename intentionally.
      execFileSync(process.execPath, [CLI_PATH, "set", inputPath, "--dpi", "300", "--out=-weird.png"], {
        cwd: workDir,
        encoding: "utf8",
      });
      const dashOutPath = path.join(workDir, "-weird.png");
      assert.equal(existsSync(dashOutPath), true);
      assert.equal(inspectImageDpi(new Uint8Array(readFileSync(dashOutPath))).detectedDpiX, 300);

      // Corrupt file & flag-swallowing invocations must exit non-zero and write zero stray flag files.
      const corruptPath = path.join(workDir, "corrupt.png");
      writeFileSync(corruptPath, inputPng.subarray(0, inputPng.length - 8));

      const invalidInvocations = [
        ["set", inputPath, "--dpi", "0"],
        ["set", inputPath, "--dpi", "--json"],
        ["set", inputPath, "--dpi", "300", "--out", "--in-place"],
        ["set", inputPath, "--dpi", "300", "--out", "--json"],
        ["set", inputPath, "--dpi", "300", "--out", "--srgb"],
        ["set", inputPath, "--dpi", "300", "--out", "-h"],
        ["set", inputPath, "--dpi", "300", "--out="],
        ["set", inputPath, "--dpi", "300", "--out", outPath, "--in-place"],
        ["set", corruptPath, "--dpi", "300"],
        ["inspect", path.join(workDir, "missing.png")],
        ["unknown-cmd"],
      ];
      for (const args of invalidInvocations) {
        assert.throws(
          () => execFileSync(process.execPath, [CLI_PATH, ...args], { cwd: workDir, stdio: "pipe" }),
          (err) =>
            err &&
            typeof err === "object" &&
            "status" in err &&
            err.status !== 0 &&
            String(err.stderr).trim().length > 0,
        );
      }
      for (const forbiddenFlagFile of ["--in-place", "--json", "--srgb", "-h"]) {
        assert.equal(
          existsSync(path.join(workDir, forbiddenFlagFile)),
          false,
          `CLI must never create stray file ${forbiddenFlagFile}`,
        );
      }

      // Explicit --in-place updates original file.
      execFileSync(process.execPath, [CLI_PATH, "set", inputPath, "--dpi", "600", "--in-place"], {
        encoding: "utf8",
      });
      assert.equal(inspectImageDpi(new Uint8Array(readFileSync(inputPath))).detectedDpiX, 600);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
