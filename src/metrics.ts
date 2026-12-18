/**
 * Pure prepress print-dimension & effective-PPI platen fit auditor.
 * Computes physical inches/centimeters, contain-fit margins, cover-crop deltas,
 * and print readiness verdicts with zero DOM dependencies.
 */

export type PlatenLimitingAxis = "width" | "height" | "exact";
export type PlatenMarginAxis = "none" | "horizontal" | "vertical";
export type PlatenCoverCropAxis = "none" | "horizontal" | "vertical";
export type PrintResolutionVerdict = "print_ready" | "borderline" | "low_res";

export interface PrintDimensionAudit {
  readonly widthInches: number;
  readonly heightInches: number;
  readonly widthCm: number;
  readonly heightCm: number;
  readonly targetPlatenWidthInches: number;
  readonly targetPlatenHeightInches: number | null;
  readonly limitingAxis: PlatenLimitingAxis;
  readonly fittedWidthInches: number;
  readonly fittedHeightInches: number;
  readonly fittedWidthCm: number;
  readonly fittedHeightCm: number;
  readonly requiredFittedWidthPx: number;
  readonly requiredFittedHeightPx: number;
  readonly effectiveDpiOnPlaten: number;
  readonly meetsFullTargetDpi: boolean;
  readonly marginAxis: PlatenMarginAxis;
  readonly marginInches: number;
  readonly marginCm: number;
  readonly marginRatio: number;
  readonly coverCropAxis: PlatenCoverCropAxis;
  readonly coverCropInches: number;
  readonly coverCropCm: number;
  readonly sharpLimitRatio: number;
  readonly verdict: PrintResolutionVerdict;
  readonly verdictSummary: string;
}

interface ContainFitResult {
  readonly limitingAxis: PlatenLimitingAxis;
  readonly marginAxis: PlatenMarginAxis;
  readonly marginInches: number;
  readonly marginCm: number;
  readonly marginRatio: number;
  readonly coverCropAxis: PlatenCoverCropAxis;
  readonly coverCropInches: number;
  readonly coverCropCm: number;
  readonly containScale: number;
  readonly rawFittedW: number;
  readonly rawFittedH: number;
}

function roundFinite(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(decimals));
}

function computeContainFit(
  safeWidthPx: number,
  safeHeightPx: number,
  safeTargetW: number,
  safeTargetH: number | undefined,
): ContainFitResult {
  const zeroMargins = {
    marginAxis: "none" as const,
    marginInches: 0,
    marginCm: 0,
    marginRatio: 0,
    coverCropAxis: "none" as const,
    coverCropInches: 0,
    coverCropCm: 0,
  };
  if (safeTargetH === undefined) {
    // Why: 4-arg callers omit target height and expect backward-compatible width-only containment.
    return {
      ...zeroMargins,
      limitingAxis: "width",
      containScale: safeTargetW / safeWidthPx,
      rawFittedW: safeTargetW,
      rawFittedH: safeTargetW * (safeHeightPx / safeWidthPx),
    };
  }

  const scaleW = safeTargetW / safeWidthPx;
  const scaleH = safeTargetH / safeHeightPx;
  const containScale = Math.min(scaleW, scaleH);
  const rawFittedW = safeWidthPx * containScale;
  const rawFittedH = safeHeightPx * containScale;

  const imgAspect = safeWidthPx / safeHeightPx;
  const platenAspect = safeTargetW / safeTargetH;
  const maxAspect = Math.max(imgAspect, platenAspect);
  const aspectRelDiff =
    Number.isFinite(imgAspect) && Number.isFinite(platenAspect) && maxAspect > 0
      ? Math.abs(imgAspect - platenAspect) / maxAspect
      : 1;

  // Why: scale-independent <=0.5% aspect tolerance avoids noisy margin notes on near-exact aspect fits.
  if (aspectRelDiff <= 0.005) {
    return { ...zeroMargins, limitingAxis: "exact", containScale, rawFittedW, rawFittedH };
  }
  if (scaleH < scaleW) {
    const rawMarginIn = Math.max(0, safeTargetW - rawFittedW);
    const rawCropIn = Math.max(0, safeTargetW * (safeHeightPx / safeWidthPx) - safeTargetH);
    return {
      limitingAxis: "height",
      marginAxis: "horizontal",
      marginInches: roundFinite(rawMarginIn, 2),
      marginCm: roundFinite(rawMarginIn * 2.54, 2),
      marginRatio: Number.isFinite(rawMarginIn / safeTargetW) ? rawMarginIn / safeTargetW : 0,
      coverCropAxis: "vertical",
      coverCropInches: roundFinite(rawCropIn, 2),
      coverCropCm: roundFinite(rawCropIn * 2.54, 2),
      containScale,
      rawFittedW,
      rawFittedH,
    };
  }
  const rawMarginIn = Math.max(0, safeTargetH - rawFittedH);
  const rawCropIn = Math.max(0, safeTargetH * (safeWidthPx / safeHeightPx) - safeTargetW);
  return {
    limitingAxis: "width",
    marginAxis: "vertical",
    marginInches: roundFinite(rawMarginIn, 2),
    marginCm: roundFinite(rawMarginIn * 2.54, 2),
    marginRatio: Number.isFinite(rawMarginIn / safeTargetH) ? rawMarginIn / safeTargetH : 0,
    coverCropAxis: "horizontal",
    coverCropInches: roundFinite(rawCropIn, 2),
    coverCropCm: roundFinite(rawCropIn * 2.54, 2),
    containScale,
    rawFittedW,
    rawFittedH,
  };
}

function resolvePrintVerdict(
  effectiveDpiOnPlaten: number,
  safeDpi: number,
  fittedWidthInches: number,
  fittedHeightInches: number,
  requiredFittedWidthPx: number,
  requiredFittedHeightPx: number,
  meetsFullTargetDpi: boolean,
): { verdict: PrintResolutionVerdict; verdictSummary: string } {
  if (effectiveDpiOnPlaten < safeDpi * 0.6) {
    return {
      verdict: "low_res",
      verdictSummary: `Low clarity: ${effectiveDpiOnPlaten} PPI at ${fittedWidthInches}"×${fittedHeightInches}" (needs ${requiredFittedWidthPx}×${requiredFittedHeightPx}px for ${safeDpi} DPI).`,
    };
  }
  if (effectiveDpiOnPlaten < safeDpi * 0.9) {
    return {
      verdict: "borderline",
      verdictSummary: `Borderline clarity: ${effectiveDpiOnPlaten} PPI at ${fittedWidthInches}"×${fittedHeightInches}" (needs ${requiredFittedWidthPx}×${requiredFittedHeightPx}px for ${safeDpi} DPI).`,
    };
  }
  if (!meetsFullTargetDpi) {
    return {
      verdict: "print_ready",
      verdictSummary: `Print-ready: ${effectiveDpiOnPlaten} PPI at ${fittedWidthInches}"×${fittedHeightInches}" (≥90% of ${safeDpi} DPI target; sharp for print).`,
    };
  }
  return {
    verdict: "print_ready",
    verdictSummary: `Print-ready: ${effectiveDpiOnPlaten} PPI at ${fittedWidthInches}"×${fittedHeightInches}" (meets ${safeDpi} DPI spec).`,
  };
}

/**
 * Calculates physical print dimensions at `targetDpi`, contain-fit platen sizing,
 * effective PPI on the target platen, and a prepress clarity verdict (`print_ready` | `borderline` | `low_res`).
 */
export function calculatePrintMetrics(
  widthPx: number,
  heightPx: number,
  targetDpi: number,
  desiredWidthInches: number,
  desiredHeightInches?: number,
): PrintDimensionAudit {
  // Why: guard every numeric input against 0/NaN/Infinity so malformed telemetry never propagates NaN or falsely reports print_ready.
  const safeWidthPx = Number.isFinite(widthPx) ? Math.max(0, widthPx) : 0;
  const safeHeightPx = Number.isFinite(heightPx) ? Math.max(0, heightPx) : 0;
  const safeDpi = Number.isFinite(targetDpi) && targetDpi > 0 ? Math.max(1, targetDpi) : 300;
  const safeTargetW = Number.isFinite(desiredWidthInches) ? Math.max(0.5, desiredWidthInches) : 12;
  const safeTargetH =
    desiredHeightInches !== undefined
      ? Number.isFinite(desiredHeightInches)
        ? Math.max(0.5, desiredHeightInches)
        : 16
      : undefined;

  const widthInches = roundFinite(safeWidthPx / safeDpi, 2);
  const heightInches = roundFinite(safeHeightPx / safeDpi, 2);
  const widthCm = roundFinite(widthInches * 2.54, 2);
  const heightCm = roundFinite(heightInches * 2.54, 2);
  const targetPlatenWidthInches = roundFinite(safeTargetW, 2);
  const targetPlatenHeightInches = safeTargetH !== undefined ? roundFinite(safeTargetH, 2) : null;

  if (safeWidthPx === 0 || safeHeightPx === 0) {
    return {
      widthInches,
      heightInches,
      widthCm,
      heightCm,
      targetPlatenWidthInches,
      targetPlatenHeightInches,
      limitingAxis: "exact",
      fittedWidthInches: 0,
      fittedHeightInches: 0,
      fittedWidthCm: 0,
      fittedHeightCm: 0,
      requiredFittedWidthPx: 0,
      requiredFittedHeightPx: 0,
      effectiveDpiOnPlaten: 0,
      meetsFullTargetDpi: false,
      marginAxis: "none",
      marginInches: 0,
      marginCm: 0,
      marginRatio: 0,
      coverCropAxis: "none",
      coverCropInches: 0,
      coverCropCm: 0,
      sharpLimitRatio: 0,
      verdict: "low_res",
      verdictSummary: `Low clarity: 0 PPI at 0"×0" (needs 0×0px for ${safeDpi} DPI).`,
    };
  }

  const fit = computeContainFit(safeWidthPx, safeHeightPx, safeTargetW, safeTargetH);
  const fittedWidthInches = roundFinite(fit.rawFittedW, 2);
  const fittedHeightInches = roundFinite(fit.rawFittedH, 2);
  const fittedWidthCm = roundFinite(fit.rawFittedW * 2.54, 2);
  const fittedHeightCm = roundFinite(fit.rawFittedH * 2.54, 2);
  const rawEffectivePpi =
    safeTargetH === undefined
      ? safeWidthPx / safeTargetW
      : fit.containScale > 0
        ? 1 / fit.containScale
        : 0;
  const effectiveDpiOnPlaten = Number.isFinite(rawEffectivePpi) ? Math.round(rawEffectivePpi) : 0;
  const requiredFittedWidthPx = Number.isFinite(fit.rawFittedW * safeDpi)
    ? Math.round(fit.rawFittedW * safeDpi)
    : 0;
  const requiredFittedHeightPx = Number.isFinite(fit.rawFittedH * safeDpi)
    ? Math.round(fit.rawFittedH * safeDpi)
    : 0;
  // Why: derive sharpLimitRatio directly from unrounded containScale so extreme aspects like 2×5000 never divide by 0.
  const sharpLimitRatio =
    safeDpi > 0 && Number.isFinite(fit.containScale) && fit.containScale > 0
      ? Math.min(1, 1 / (safeDpi * fit.containScale))
      : 0;
  const meetsFullTargetDpi = effectiveDpiOnPlaten >= safeDpi;
  const { verdict, verdictSummary } = resolvePrintVerdict(
    effectiveDpiOnPlaten,
    safeDpi,
    fittedWidthInches,
    fittedHeightInches,
    requiredFittedWidthPx,
    requiredFittedHeightPx,
    meetsFullTargetDpi,
  );

  return {
    widthInches,
    heightInches,
    widthCm,
    heightCm,
    targetPlatenWidthInches,
    targetPlatenHeightInches,
    limitingAxis: fit.limitingAxis,
    fittedWidthInches,
    fittedHeightInches,
    fittedWidthCm,
    fittedHeightCm,
    requiredFittedWidthPx,
    requiredFittedHeightPx,
    effectiveDpiOnPlaten,
    meetsFullTargetDpi,
    marginAxis: fit.marginAxis,
    marginInches: fit.marginInches,
    marginCm: fit.marginCm,
    marginRatio: fit.marginRatio,
    coverCropAxis: fit.coverCropAxis,
    coverCropInches: fit.coverCropInches,
    coverCropCm: fit.coverCropCm,
    sharpLimitRatio,
    verdict,
    verdictSummary,
  };
}
