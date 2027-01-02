/**
 * Experiment forecasts (T2): expected value/range, unit, and basis written before a run,
 * matched to the actual measured result at conclusion (or on read for older records), and
 * summarized per basis: range hit rate, median error, and overestimate/underestimate bias.
 */

import type { LedgerEntry } from "./ledger.ts";
import { higherIsBetter } from "./stats.ts";

export const FORECAST_BASES = ["kernel_test", "model", "roofline", "reference", "guess"] as const;
export type ForecastBasis = (typeof FORECAST_BASES)[number];

export interface ForecastSpec {
  metric: string;
  value: number;
  /** Optional [low, high] interval in `unit`. */
  range?: [number, number];
  unit: string;
  basis: ForecastBasis;
  basisInferred?: boolean;
}

export interface ForecastOutcome {
  actual: number;
  unit: string;
  /** True when `actual` falls inside `[lo, hi]` (for point forecasts, `lo = hi = value`). */
  insideRange: boolean;
  hasRange: boolean;
  /** `actual - mid` (negative = overestimated, positive = underestimated). */
  signedErr: number;
  absErr: number;
  direction: "over" | "under" | "exact";
  conclusionId?: string;
  outcome?: string;
  actualFrom: "gainPct" | "metrics" | "text";
}

export interface ForecastRecord {
  threadId: string;
  noteId: string;
  ts: string;
  lever?: string;
  target?: string;
  spec: ForecastSpec;
  result?: ForecastOutcome;
  /** When the conclusion behind `result` was written. */
  concludedAt?: string;
  linkCertainty?: "exact" | "high" | "medium" | "low";
  workspace?: string;
}

export interface ForecastBucket {
  key: string;
  total: number;
  pending: number;
  ranged: number;
  insideRange: number;
  insideRangePct: number | null;
  rangedInside: number;
  rangedInsidePct: number | null;
  medianSignedErr: number | null;
  medianAbsErr: number | null;
  overestimated: number;
  underestimated: number;
  exact: number;
  direction: "overestimates" | "underestimates" | "balanced" | "none";
}

export interface ForecastReport {
  by: "basis" | "metric";
  totalForecasts: number;
  withResult: number;
  pending: number;
  buckets: ForecastBucket[];
  records: ForecastRecord[];
}

export interface ForecastInput {
  expectedGainPct?: number;
  expectedGainRange?: [number, number];
  expectedGain?: { metric: string; pct: number | [number, number] };
  metric?: string;
  unit?: string;
  basis?: ForecastBasis;
  sourceClass?: string;
  roofPct?: number;
  lead?: string;
  text?: string;
  evidence?: string;
}

const normBasis = (b: unknown): ForecastBasis | undefined => {
  if (typeof b !== "string") return undefined;
  const n = b.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return (FORECAST_BASES as readonly string[]).includes(n) ? (n as ForecastBasis) : undefined;
};

export function inferBasis(input: Pick<ForecastInput, "basis" | "sourceClass" | "roofPct" | "lead" | "text" | "evidence">): { basis: ForecastBasis; inferred: boolean } {
  const explicit = normBasis(input.basis);
  if (explicit) return { basis: explicit, inferred: false };
  const hay = `${input.text ?? ""} ${input.evidence ?? ""}`.toLowerCase();
  if (/\bmicrobench|kernel[- ]?test|measured\s+kernel|standalone\s+bench|rung\s*\(?d\)?/.test(hay)) return { basis: "kernel_test", inferred: true };
  if (input.roofPct !== undefined || /\broofline|bw\s*bound|bandwidth\s*bound|ceiling|hardware\s+floor|bytes\/s|gb\/s|tb\/s/.test(hay)) return { basis: "roofline", inferred: true };
  if (/\bmodel|replay|profile|trace|amdahl|critical\s+path|discover|time\s+share|gap\s+to\s+floor/.test(hay)) return { basis: "model", inferred: true };
  if (input.sourceClass === "reference" || input.lead || /\bpaper|reference|upstream|lead\b/.test(hay)) return { basis: "reference", inferred: true };
  return { basis: "guess", inferred: true };
}

export function buildForecastSpec(input: ForecastInput): ForecastSpec | undefined {
  let lo: number | undefined;
  let hi: number | undefined;
  let value: number | undefined;
  let metric = input.metric ?? input.expectedGain?.metric ?? "dec_tps";
  const unit = input.unit?.trim() || "%";

  if (Array.isArray(input.expectedGainRange) && input.expectedGainRange.length === 2 && input.expectedGainRange.every((n) => typeof n === "number" && Number.isFinite(n))) {
    lo = Math.min(input.expectedGainRange[0], input.expectedGainRange[1]);
    hi = Math.max(input.expectedGainRange[0], input.expectedGainRange[1]);
    value = typeof input.expectedGainPct === "number" && Number.isFinite(input.expectedGainPct) ? input.expectedGainPct : (lo + hi) / 2;
  } else if (input.expectedGain) {
    metric = input.expectedGain.metric || metric;
    const p = input.expectedGain.pct;
    if (Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === "number" && Number.isFinite(n))) {
      lo = Math.min(p[0], p[1]);
      hi = Math.max(p[0], p[1]);
      value = (lo + hi) / 2;
    } else if (typeof p === "number" && Number.isFinite(p)) {
      value = p;
    }
  } else if (typeof input.expectedGainPct === "number" && Number.isFinite(input.expectedGainPct)) {
    value = input.expectedGainPct;
  }

  if (value === undefined) return undefined;
  const { basis, inferred } = inferBasis(input);
  return {
    metric,
    value,
    ...(lo !== undefined && hi !== undefined ? { range: [lo, hi] as [number, number] } : {}),
    unit,
    basis,
    ...(inferred ? { basisInferred: true } : {}),
  };
}

/** Extract a usable forecast from an existing ledger entry (ignores legacy 0% defaults on non-idea notes). */
export function forecastFromEntry(e: LedgerEntry): ForecastSpec | undefined {
  if (e.forecast) return e.forecast;
  if (!e.expectedGain) return undefined;
  const p = e.expectedGain.pct;
  const val = Array.isArray(p) ? Math.max(...p.map(Math.abs)) : Math.abs(p);
  const isIdeaOrLever = (e.kind === "note" && e.noteKind === "idea") || e.kind === "lever";
  if (!isIdeaOrLever && val === 0) return undefined;
  if (isIdeaOrLever && !Array.isArray(p) && p === 0 && e.noteKind === "idea") return undefined;
  return buildForecastSpec({
    expectedGain: e.expectedGain,
    sourceClass: e.sourceClass,
    roofPct: e.roofPct,
    lead: e.lead,
    text: e.text ?? e.reason,
    evidence: e.evidence,
  });
}

/** Read an actual measured number for `spec` from a conclusion (and optional variant row). */
export function extractActualForForecast(
  spec: ForecastSpec,
  concl: LedgerEntry,
  variant?: LedgerEntry,
): { actual: number; from: "gainPct" | "metrics" | "text" } | undefined {
  if (spec.unit === "%" && typeof concl.gainPct === "number" && Number.isFinite(concl.gainPct)) {
    return { actual: concl.gainPct, from: "gainPct" };
  }
  if (variant?.rounds?.length && spec.unit === "%") {
    const k = spec.metric;
    const cs = variant.rounds.map((r) => r.c?.[k]).filter((v): v is number => typeof v === "number" && v > 0);
    const ts = variant.rounds.map((r) => r.t?.[k]).filter((v): v is number => typeof v === "number" && v > 0);
    if (cs.length && ts.length && cs.length === ts.length) {
      const cMean = cs.reduce((a, b) => a + b, 0) / cs.length;
      const tMean = ts.reduce((a, b) => a + b, 0) / ts.length;
      const sign = higherIsBetter(k) ? 1 : -1;
      if (cMean > 0) return { actual: Number((sign * ((tMean - cMean) / cMean) * 100).toFixed(3)), from: "metrics" };
    }
  }
  const text = `${concl.reason ?? ""} ${concl.evidence ?? ""}`;
  if (spec.unit === "%") {
    const m = text.match(/(?:^|[\s(,;:])([+-]\d+(?:\.\d+)?)\s*%/);
    if (m) return { actual: Number(m[1]), from: "text" };
  } else {
    const esc = spec.unit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = text.match(new RegExp(`(?:^|[\\s(,;:])([+-]?\\d+(?:\\.\\d+)?)\\s*${esc}\\b`, "i"));
    if (m) return { actual: Number(m[1]), from: "text" };
  }
  return undefined;
}

export function evaluateForecast(
  spec: ForecastSpec,
  actual: number,
  meta: { conclusionId?: string; outcome?: string; actualFrom?: "gainPct" | "metrics" | "text" } = {},
): ForecastOutcome {
  const hasRange = Array.isArray(spec.range) && spec.range.length === 2;
  const lo = hasRange ? Math.min(spec.range![0], spec.range![1]) : spec.value;
  const hi = hasRange ? Math.max(spec.range![0], spec.range![1]) : spec.value;
  const mid = hasRange ? (lo + hi) / 2 : spec.value;
  const signedErr = Number((actual - mid).toFixed(4));
  const absErr = Number(Math.abs(signedErr).toFixed(4));
  const insideRange = actual >= lo - 1e-9 && actual <= hi + 1e-9;
  const direction: ForecastOutcome["direction"] = Math.abs(signedErr) <= 1e-9 ? "exact" : signedErr < 0 ? "over" : "under";
  return {
    actual,
    unit: spec.unit,
    insideRange,
    hasRange,
    signedErr,
    absErr,
    direction,
    ...(meta.conclusionId ? { conclusionId: meta.conclusionId } : {}),
    ...(meta.outcome ? { outcome: meta.outcome } : {}),
    actualFrom: meta.actualFrom ?? "gainPct",
  };
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = xs.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return Number((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2).toFixed(3));
};

export function summarizeForecasts(records: ForecastRecord[], by: "basis" | "metric" = "basis"): ForecastReport {
  const groups = new Map<string, ForecastRecord[]>();
  for (const r of records) {
    const k = by === "basis" ? r.spec.basis : r.spec.metric;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(r);
  }
  const buckets: ForecastBucket[] = [];
  for (const [key, list] of groups) {
    const done = list.filter((r) => r.result !== undefined);
    const pending = list.length - done.length;
    const ranged = done.filter((r) => r.result!.hasRange);
    const insideRange = done.filter((r) => r.result!.insideRange).length;
    const rangedInside = ranged.filter((r) => r.result!.insideRange).length;
    const signed = done.map((r) => r.result!.signedErr);
    const abs = done.map((r) => r.result!.absErr);
    const overestimated = done.filter((r) => r.result!.direction === "over").length;
    const underestimated = done.filter((r) => r.result!.direction === "under").length;
    const exact = done.filter((r) => r.result!.direction === "exact").length;
    const medSigned = median(signed);
    const direction: ForecastBucket["direction"] = !done.length
      ? "none"
      : medSigned !== null && medSigned < -1e-9
        ? "overestimates"
        : medSigned !== null && medSigned > 1e-9
          ? "underestimates"
          : overestimated > underestimated
            ? "overestimates"
            : underestimated > overestimated
              ? "underestimates"
              : "balanced";
    buckets.push({
      key,
      total: done.length,
      pending,
      ranged: ranged.length,
      insideRange,
      insideRangePct: done.length ? Number(((insideRange / done.length) * 100).toFixed(1)) : null,
      rangedInside,
      rangedInsidePct: ranged.length ? Number(((rangedInside / ranged.length) * 100).toFixed(1)) : null,
      medianSignedErr: medSigned,
      medianAbsErr: median(abs),
      overestimated,
      underestimated,
      exact,
      direction,
    });
  }
  buckets.sort((a, b) => b.total - a.total || b.pending - a.pending || a.key.localeCompare(b.key));
  const withResult = records.filter((r) => r.result !== undefined).length;
  return { by, totalForecasts: records.length, withResult, pending: records.length - withResult, buckets, records };
}

export function formatForecastReport(rep: ForecastReport): string {
  const lines = [`forecasts: ${rep.totalForecasts} total (${rep.withResult} with result, ${rep.pending} pending); grouped by ${rep.by}`];
  if (!rep.buckets.length) return lines.join("\n");
  lines.push(`${rep.by.padEnd(14)} ${"n".padStart(4)} ${"pend".padStart(5)} | ${"in-range".padEnd(19)} | ${"med-err".padStart(9)} | ${"med-|err|".padStart(9)} | bias (over/under/eq)`);
  for (const b of rep.buckets) {
    const inStr = b.ranged > 0
      ? `${b.rangedInside}/${b.ranged} (${b.rangedInsidePct}%) ranged`
      : b.total > 0
        ? `${b.insideRange}/${b.total} (${b.insideRangePct}%) pt`
        : "-";
    const ms = b.medianSignedErr === null ? "-" : `${b.medianSignedErr >= 0 ? "+" : ""}${b.medianSignedErr.toFixed(2)}`;
    const ma = b.medianAbsErr === null ? "-" : b.medianAbsErr.toFixed(2);
    lines.push(`${b.key.padEnd(14)} ${String(b.total).padStart(4)} ${String(b.pending).padStart(5)} | ${inStr.padEnd(19)} | ${ms.padStart(9)} | ${ma.padStart(9)} | ${b.direction} (${b.overestimated}/${b.underestimated}/${b.exact})`);
  }
  return lines.join("\n");
}
