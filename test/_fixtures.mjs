import assert from "node:assert/strict";

// ---------------------------------------------------------------------------
// Independent binary oracles & synthetic fixture builders (never trust self)
// ---------------------------------------------------------------------------

export function independentCrc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function u16be(v) {
  return [(v >>> 8) & 0xff, v & 0xff];
}

export function u32be(v) {
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

export function u16le(v) {
  return [v & 0xff, (v >>> 8) & 0xff];
}

export function u32le(v) {
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

export function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

export function makePngChunk(type, data) {
  const payload = data instanceof Uint8Array ? data : new Uint8Array(data);
  const chunk = new Uint8Array(12 + payload.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, payload.length, false);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(payload, 8);
  view.setUint32(8 + payload.length, independentCrc32(chunk.subarray(4, 8 + payload.length)), false);
  return chunk;
}

export function buildMinimalPng({
  width = 3600,
  height = 4500,
  bitDepth = 8,
  colorType = 6,
  extraPreIdatChunks = [],
  idatPayload = new Uint8Array([0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01]),
} = {}) {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width, false);
  dv.setUint32(4, height, false);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  return concatBytes([
    sig,
    makePngChunk("IHDR", ihdr),
    ...extraPreIdatChunks,
    makePngChunk("IDAT", idatPayload),
    makePngChunk("IEND", new Uint8Array(0)),
  ]);
}

export function makePhysChunk(ppuX, ppuY = ppuX, unit = 1) {
  return makePngChunk("pHYs", new Uint8Array([...u32be(ppuX), ...u32be(ppuY), unit]));
}

export function parsePngChunksOracle(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = dv.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const storedCrc = dv.getUint32(offset + 8 + length, false);
    const expectedCrc = independentCrc32(bytes.subarray(offset + 4, offset + 8 + length));
    chunks.push({ type, length, data, storedCrc, expectedCrc, offset });
    offset += 12 + length;
    if (type === "IEND") break;
  }
  return chunks;
}

export function buildApp0JfifSegment({ units = 1, xDensity = 72, yDensity = 72 } = {}) {
  return new Uint8Array([
    0xff, 0xe0, ...u16be(16),
    0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, units,
    ...u16be(xDensity), ...u16be(yDensity), 0, 0,
  ]);
}

export function buildComSegment(text = "artprep-test") {
  const body = new TextEncoder().encode(text);
  return concatBytes([new Uint8Array([0xff, 0xfe, ...u16be(body.length + 2)]), body]);
}

export function buildExifApp1Segment({
  littleEndian = true,
  xNum = 72,
  xDen = 1,
  yNum = 72,
  yDen = 1,
  unit = 2,
  orientation = null,
} = {}) {
  const enc16 = littleEndian ? u16le : u16be;
  const enc32 = littleEndian ? u32le : u32be;
  const entries = [];
  if (orientation !== null) {
    entries.push({ tag: 0x0112, type: 3, count: 1, inlineShort: orientation });
  }
  entries.push({ tag: 0x011a, type: 5, count: 1, rational: [xNum, xDen] });
  entries.push({ tag: 0x011b, type: 5, count: 1, rational: [yNum, yDen] });
  entries.push({ tag: 0x0128, type: 3, count: 1, inlineShort: unit });

  const ifd0Offset = 8;
  const ifdBytes = 2 + entries.length * 12 + 4;
  let valueCursor = ifd0Offset + ifdBytes;
  const rawEntries = [];
  const valueBlocks = [];

  for (const e of entries) {
    if (e.rational) {
      rawEntries.push(...enc16(e.tag), ...enc16(e.type), ...enc32(e.count), ...enc32(valueCursor));
      valueBlocks.push(...enc32(e.rational[0]), ...enc32(e.rational[1]));
      valueCursor += 8;
    } else {
      const valField = littleEndian
        ? [...u16le(e.inlineShort), 0, 0]
        : [...u16be(e.inlineShort), 0, 0];
      rawEntries.push(...enc16(e.tag), ...enc16(e.type), ...enc32(e.count), ...valField);
    }
  }

  const tiff = new Uint8Array([
    littleEndian ? 0x49 : 0x4d,
    littleEndian ? 0x49 : 0x4d,
    ...enc16(0x002a),
    ...enc32(ifd0Offset),
    ...enc16(entries.length),
    ...rawEntries,
    ...enc32(0),
    ...valueBlocks,
  ]);
  const payload = concatBytes([new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]), tiff]);
  return concatBytes([new Uint8Array([0xff, 0xe1, ...u16be(payload.length + 2)]), payload]);
}

export function build8BimBlock(resourceId, dataBytes) {
  const pad = dataBytes.length % 2 === 1 ? [0] : [];
  return new Uint8Array([
    0x38, 0x42, 0x49, 0x4d, ...u16be(resourceId), 0, 0,
    ...u32be(dataBytes.length), ...dataBytes, ...pad,
  ]);
}

export function buildPhotoshopApp13Segment({
  dpi = 240,
  resUnit = 1,
  widthUnit = 2,
  heightUnit = 3,
  includeResolution = true,
  extraBlocks = [],
} = {}) {
  const header = new Uint8Array([
    0x50, 0x68, 0x6f, 0x74, 0x6f, 0x73, 0x68, 0x6f, 0x70, 0x20, 0x33, 0x2e, 0x30, 0x00,
  ]);
  const blocks = [...extraBlocks];
  if (includeResolution) {
    const fixed = Math.round(dpi * 65536);
    const resData = new Uint8Array([
      ...u32be(fixed), ...u16be(resUnit), ...u16be(widthUnit),
      ...u32be(fixed), ...u16be(resUnit), ...u16be(heightUnit),
    ]);
    blocks.push(build8BimBlock(0x03ed, resData));
  }
  const payload = concatBytes([header, ...blocks]);
  return concatBytes([new Uint8Array([0xff, 0xed, ...u16be(payload.length + 2)]), payload]);
}

export function parse8BimBlocksOracle(app13Raw) {
  const header = "Photoshop 3.0\0";
  for (let i = 0; i < header.length; i++) {
    assert.equal(app13Raw[4 + i], header.charCodeAt(i));
  }
  const dv = new DataView(app13Raw.buffer, app13Raw.byteOffset, app13Raw.byteLength);
  const blocks = [];
  let pos = 4 + header.length;
  while (pos + 12 <= app13Raw.length) {
    const sig = String.fromCharCode(app13Raw[pos], app13Raw[pos + 1], app13Raw[pos + 2], app13Raw[pos + 3]);
    assert.equal(sig, "8BIM");
    const resourceId = dv.getUint16(pos + 4, false);
    const nameLen = app13Raw[pos + 6];
    const paddedNameLen = (nameLen + 2) & ~1;
    const sizePos = pos + 6 + paddedNameLen;
    const dataSize = dv.getUint32(sizePos, false);
    const dataStart = sizePos + 4;
    blocks.push({ resourceId, data: app13Raw.subarray(dataStart, dataStart + dataSize) });
    pos = dataStart + dataSize + (dataSize % 2);
  }
  assert.equal(pos, app13Raw.length);
  return blocks;
}

export function assertExifSubIfdSrgbOracle(app1Raw) {
  const dv = new DataView(app1Raw.buffer, app1Raw.byteOffset, app1Raw.byteLength);
  const tiff = 10;
  assert.equal(app1Raw[tiff], 0x4d);
  assert.equal(app1Raw[tiff + 1], 0x4d);
  const ifd0Pos = tiff + dv.getUint32(tiff + 4, false);
  const ifd0Count = dv.getUint16(ifd0Pos, false);
  let subIfdOffset = -1;
  for (let i = 0; i < ifd0Count; i++) {
    const e = ifd0Pos + 2 + i * 12;
    if (dv.getUint16(e, false) === 0x8769) {
      subIfdOffset = dv.getUint32(e + 8, false);
    }
  }
  assert.ok(subIfdOffset > 0, "Expected IFD0 ExifIFDPointer (0x8769)");
  const subIfdPos = tiff + subIfdOffset;
  assert.equal(dv.getUint16(subIfdPos, false), 1);
  assert.equal(dv.getUint16(subIfdPos + 2, false), 0xa001);
  assert.equal(dv.getUint16(subIfdPos + 10, false), 1); // sRGB
}

export function buildApp2IccSegment() {
  const sig = new TextEncoder().encode("ICC_PROFILE\0");
  const payload = concatBytes([sig, new Uint8Array([1, 1, 0xde, 0xad, 0xbe, 0xef])]);
  return concatBytes([new Uint8Array([0xff, 0xe2, ...u16be(payload.length + 2)]), payload]);
}

export function buildApp14AdobeSegment(transform = 2) {
  const payload = new Uint8Array([0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, transform]);
  return concatBytes([new Uint8Array([0xff, 0xee, ...u16be(payload.length + 2)]), payload]);
}

export function buildMinimalJpeg({
  width = 2400,
  height = 3000,
  channels = 3,
  segments = [],
  entropy = new Uint8Array([0x12, 0x34, 0xff, 0x00, 0x56, 0x78]),
  trailingAfterEoi = new Uint8Array(0),
  omitEoi = false,
} = {}) {
  const soi = new Uint8Array([0xff, 0xd8]);
  const sofComponents = [];
  for (let c = 1; c <= channels; c++) sofComponents.push(c, 0x11, 0);
  const sof0 = new Uint8Array([
    0xff, 0xc0, ...u16be(8 + channels * 3), 8,
    ...u16be(height), ...u16be(width), channels, ...sofComponents,
  ]);
  const sosComponents = [];
  for (let c = 1; c <= channels; c++) sosComponents.push(c, 0x00);
  const sos = new Uint8Array([
    0xff, 0xda, ...u16be(6 + channels * 2), channels, ...sosComponents, 0, 63, 0,
  ]);
  const eoi = omitEoi ? new Uint8Array(0) : new Uint8Array([0xff, 0xd9]);
  return concatBytes([soi, ...segments, sof0, sos, entropy, eoi, trailingAfterEoi]);
}

export function parseJpegSegmentsOracle(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const segments = [];
  let pos = 2;
  let sosOffset = -1;
  while (pos + 1 < bytes.length) {
    assert.equal(bytes[pos], 0xff, `Expected 0xFF marker at offset ${pos}`);
    while (pos + 1 < bytes.length && bytes[pos + 1] === 0xff) pos++;
    const marker = bytes[pos + 1];
    if (marker === 0xd9) break;
    const length = dv.getUint16(pos + 2, false);
    const segEnd = pos + 2 + length;
    segments.push({ marker, offset: pos, length, segEnd, raw: bytes.subarray(pos, segEnd) });
    if (marker === 0xda) {
      sosOffset = pos;
      break;
    }
    pos = segEnd;
  }
  return { segments, sosOffset };
}

export function buildWebpVp8x(width, height, animated = false) {
  const wM1 = width - 1;
  const hM1 = height - 1;
  return new Uint8Array([
    0x52, 0x49, 0x46, 0x46, ...u32le(22), 0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x58, ...u32le(10),
    animated ? 0x02 : 0x00, 0, 0, 0,
    wM1 & 0xff, (wM1 >>> 8) & 0xff, (wM1 >>> 16) & 0xff,
    hM1 & 0xff, (hM1 >>> 8) & 0xff, (hM1 >>> 16) & 0xff,
  ]);
}

export function buildWebpVp8(width, height, isKeyframe = true) {
  return new Uint8Array([
    0x52, 0x49, 0x46, 0x46, ...u32le(22), 0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x20, ...u32le(10),
    isKeyframe ? 0x00 : 0x01, 0x00, 0x00,
    0x9d, 0x01, 0x2a,
    ...u16le(width & 0x3fff),
    ...u16le(height & 0x3fff),
  ]);
}

export function buildWebpVp8l(width, height) {
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  return new Uint8Array([
    0x52, 0x49, 0x46, 0x46, ...u32le(17), 0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x4c, ...u32le(5),
    0x2f,
    ...u32le(packed),
  ]);
}
