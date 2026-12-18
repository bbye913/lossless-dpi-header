#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DpiHeaderError, inspectImageDpi, writeImageDpi } from "../dist/index.js";

const PACKAGE_VERSION = (() => {
  const pkgPath = new URL("../package.json", import.meta.url);
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  return typeof pkg.version === "string" ? pkg.version : "0.0.0";
})();

const USAGE = `lossless-dpi-header v${PACKAGE_VERSION} — Lossless PNG & JPEG DPI binary header inspector and rewriter

Usage (zero-install via npx):
  npx lossless-dpi-header inspect <file> [--json]
  npx lossless-dpi-header set <file> --dpi <number> [--out <path> | --in-place] [--srgb] [--json]
  npx lossless-dpi-header --help | -h
  npx lossless-dpi-header --version | -v

Installed CLI alias (after global or local install):
  lossless-dpi inspect <file> [--json]
  lossless-dpi set <file> --dpi <number> [--out <path> | --in-place] [--srgb] [--json]

Options (set):
  --dpi <number>   Target positive DPI value (e.g. 300)
  --out <path>     Write output file to a specific path (use --out=-name for leading "-")
  --in-place       Overwrite the input file in place (cannot be combined with --out)
  --srgb           Embed sRGB color-space tag when safe (PNG sRGB / JPEG Exif SubIFD)
  --json           Emit machine-readable JSON to stdout`;

function round2(value) {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : 0;
}

function computePhysicalAtDpi(widthPx, heightPx, dpi) {
  const widthInches = round2(widthPx / dpi);
  const heightInches = round2(heightPx / dpi);
  return {
    widthInches,
    heightInches,
    widthCm: round2(widthInches * 2.54),
    heightCm: round2(heightInches * 2.54),
  };
}

function parseStrictPositiveNumber(raw, flagName) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`Missing numeric value for ${flagName}`);
  }
  const trimmed = raw.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid numeric value for ${flagName}: "${raw}"`);
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flagName} must be a finite positive number (received "${raw}")`);
  }
  return parsed;
}

function deriveDefaultOutputPath(inputPath, dpi, format) {
  const parsed = path.parse(inputPath);
  const dpiLabel = Number.isInteger(dpi)
    ? String(dpi)
    : String(dpi).replace(/\.(\d+)/, "_$1");
  const fallbackExt = format === "jpeg" ? ".jpg" : ".png";
  const ext = parsed.ext || fallbackExt;
  return path.join(parsed.dir, `${parsed.name}-${dpiLabel}dpi${ext}`);
}

function parseInspectArgs(args) {
  let filePath = null;
  let json = false;
  let acceptFlags = true;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (acceptFlags && arg === "--") {
      acceptFlags = false;
      continue;
    }
    if (acceptFlags && (arg === "--help" || arg === "-h")) {
      return { help: true };
    }
    if (acceptFlags && arg === "--json") {
      json = true;
      continue;
    }
    if (acceptFlags && arg.startsWith("-")) {
      throw new Error(`Unknown option for inspect: ${arg}`);
    }
    if (filePath !== null) {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
    filePath = arg;
  }

  if (!filePath) {
    throw new Error("Missing required <file> argument for inspect");
  }
  return { help: false, filePath, json };
}

function parseSetArgs(args) {
  let filePath = null;
  let dpiRaw = null;
  let outPath = null;
  let inPlace = false;
  let srgb = false;
  let json = false;
  let acceptFlags = true;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (acceptFlags && arg === "--") {
      acceptFlags = false;
      continue;
    }
    if (acceptFlags && (arg === "--help" || arg === "-h")) {
      return { help: true };
    }
    if (acceptFlags && arg === "--dpi") {
      const next = args[i + 1];
      if (next === undefined || next.trim() === "" || next.startsWith("-")) {
        throw new Error(
          next === undefined || next.trim() === ""
            ? "Missing numeric value after --dpi"
            : `Expected a positive number after --dpi, got "${next}"`,
        );
      }
      dpiRaw = args[++i];
      continue;
    }
    if (acceptFlags && arg.startsWith("--dpi=")) {
      dpiRaw = arg.slice("--dpi=".length);
      continue;
    }
    if (acceptFlags && arg === "--out") {
      const next = args[i + 1];
      if (next === undefined || next.trim() === "" || next.startsWith("-")) {
        throw new Error(
          next === undefined || next.trim() === ""
            ? "Missing file path after --out"
            : `Invalid --out path "${next}" (starts with "-"; use --out=${next} if intentional)`,
        );
      }
      outPath = args[++i];
      continue;
    }
    if (acceptFlags && arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (value.trim() === "") {
        throw new Error("--out path cannot be empty");
      }
      outPath = value;
      continue;
    }
    if (acceptFlags && arg === "--in-place") {
      inPlace = true;
      continue;
    }
    if (acceptFlags && arg === "--srgb") {
      srgb = true;
      continue;
    }
    if (acceptFlags && arg === "--json") {
      json = true;
      continue;
    }
    if (acceptFlags && arg.startsWith("-")) {
      throw new Error(`Unknown option for set: ${arg}`);
    }
    if (filePath !== null) {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
    filePath = arg;
  }

  if (!filePath) {
    throw new Error("Missing required <file> argument for set");
  }
  if (dpiRaw === null) {
    throw new Error("Missing required --dpi <number> option for set");
  }
  if (outPath !== null && inPlace) {
    throw new Error("Cannot combine --out with --in-place");
  }
  if (outPath !== null && outPath.trim() === "") {
    throw new Error("--out path cannot be empty");
  }
  const dpi = parseStrictPositiveNumber(dpiRaw, "--dpi");
  return { help: false, filePath, dpi, outPath, inPlace, srgb, json };
}

function runInspect(args) {
  const opts = parseInspectArgs(args);
  if (opts.help) {
    console.log(USAGE);
    return;
  }

  const raw = readFileSync(opts.filePath);
  const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  const info = inspectImageDpi(bytes);
  const physicalAt300Dpi = computePhysicalAtDpi(info.widthPx, info.heightPx, 300);
  const payload = {
    file: opts.filePath,
    ...info,
    physicalAt300Dpi,
  };

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const dpiLabel =
    info.detectedDpiX === info.detectedDpiY
      ? `${info.detectedDpiX} DPI`
      : `${info.detectedDpiX}×${info.detectedDpiY} DPI`;
  const lines = [
    `File:         ${opts.filePath}`,
    `Format:       ${info.format.toUpperCase()}`,
    `Dimensions:   ${info.widthPx} × ${info.heightPx} px`,
    `DPI Header:   ${dpiLabel} (${info.hasExplicitDpi ? "explicit" : "implicit default"})`,
    `At 300 DPI:   ${physicalAt300Dpi.widthInches}" × ${physicalAt300Dpi.heightInches}" (${physicalAt300Dpi.widthCm} × ${physicalAt300Dpi.heightCm} cm)`,
    `Animated:     ${info.isAnimated ? "yes" : "no"}`,
  ];
  if (info.bitDepth !== undefined) lines.push(`Bit Depth:    ${info.bitDepth}-bit`);
  if (info.iccProfileName !== undefined) lines.push(`ICC Profile:  ${info.iccProfileName}`);
  if (info.hasCicp) lines.push("Color Space:  cICP present");
  if (info.jpegChannels !== undefined) {
    const colorMode = info.isCmyk
      ? "CMYK/YCCK (4 channels)"
      : `${info.jpegChannels} channel(s)`;
    lines.push(`JPEG Color:   ${colorMode}${info.hasAdobeApp14 ? " [APP14 Adobe]" : ""}`);
  }
  if (info.exifOrientation !== undefined) {
    lines.push(`Orientation:  Exif ${info.exifOrientation}`);
  }
  if (info.headerTruncated) {
    lines.push("Warning:      Header truncated before image data/EOI");
  }
  console.log(lines.join("\n"));
}

function runSet(args) {
  const opts = parseSetArgs(args);
  if (opts.help) {
    console.log(USAGE);
    return;
  }

  const raw = readFileSync(opts.filePath);
  const inputBytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  const before = inspectImageDpi(inputBytes);
  const outputBytes = writeImageDpi(inputBytes, opts.dpi, {
    ensureSrgbChunk: opts.srgb,
    ensureSrgbExif: opts.srgb,
  });
  const after = inspectImageDpi(outputBytes);

  const outputPath = opts.inPlace
    ? opts.filePath
    : (opts.outPath ?? deriveDefaultOutputPath(opts.filePath, opts.dpi, before.format));

  writeFileSync(outputPath, outputBytes);

  const summary = {
    input: opts.filePath,
    output: outputPath,
    inPlace: opts.inPlace,
    format: after.format,
    previousDpiX: before.detectedDpiX,
    previousDpiY: before.detectedDpiY,
    hadExplicitDpi: before.hasExplicitDpi,
    targetDpi: opts.dpi,
    writtenDpiX: after.detectedDpiX,
    writtenDpiY: after.detectedDpiY,
    srgbRequested: opts.srgb,
    inputByteLength: inputBytes.byteLength,
    outputByteLength: outputBytes.byteLength,
    lossless: true,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(
    `Wrote ${after.format.toUpperCase()} ${after.detectedDpiX} DPI losslessly: ${opts.filePath} -> ${outputPath} (${inputBytes.byteLength} -> ${outputBytes.byteLength} bytes)`,
  );
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    console.error("Error: Missing command.\n");
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const command = argv[0];
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(USAGE);
    return;
  }
  if (command === "--version" || command === "-v") {
    console.log(PACKAGE_VERSION);
    return;
  }

  if (command === "inspect") {
    runInspect(argv.slice(1));
    return;
  }
  if (command === "set") {
    runSet(argv.slice(1));
    return;
  }

  console.error(`Error: Unknown command "${command}".\n`);
  console.error(USAGE);
  process.exitCode = 1;
}

try {
  main();
} catch (error) {
  if (error instanceof DpiHeaderError) {
    console.error(`Error [${error.code}]: ${error.message}`);
  } else if (error instanceof Error) {
    console.error(`Error: ${error.message}`);
  } else {
    console.error(`Error: ${String(error)}`);
  }
  process.exitCode = 1;
}
