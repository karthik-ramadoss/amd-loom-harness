/**
 * What a forecast is worth here (docs/supervision.md "Choosing the work"): gains that were said before a change, against
 * what was measured after it. The forecast itself stays as it was written; a ranking reads both.
 *
 * Only measured numbers count (a gain that was recorded or a trial's rounds, never one read out of a sentence), only
 * forecasts that are older than their result, and only changes that gave something: whether a change works at all is its
 * chance, which is kept apart. The correction is the median of measured over forecast. It starts at none and moves with what
 * is on record, from the least like it to the most: other kinds of forecast in the project, this kind in the lanes beside
 * this one, this kind here. Few observations move it a little, and it never raises a forecast.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import type { ForecastBasis } from "./forecast.ts";
import { collectThreadForecasts, readThreadsWithMeta } from "./thread-view.ts";
import { lanesBeside } from "./workstate.ts";

export interface Pair {
  basis: ForecastBasis;
  metric: string;
  /** What was said, percent: the lower end of a range, as the rankings read it. */
  said: number;
  measured: number;
}

const seen = new Map<string, { key: string; pairs: Pair[] }>();

/** The forecasts of one lane that were measured. Read again only when its records change. */
export function pairsOf(stateDir: string): Pair[] {
  let key: string;
  try {
    const s = fs.statSync(path.join(stateDir, "experiments.jsonl"));
    key = `${s.mtimeMs}:${s.size}`;
  } catch {
    return [];
  }
  const hit = seen.get(stateDir);
  if (hit?.key === key) return hit.pairs;
  const pairs = collectThreadForecasts(readThreadsWithMeta([stateDir]).threads).flatMap((r): Pair[] => {
    const said = r.spec.range?.[0] ?? r.spec.value;
    if (!r.result || r.result.actualFrom === "text" || r.linkCertainty === "low" || r.spec.unit !== "%" || !(said > 0) || !(r.concludedAt! > r.ts)) return [];
    return [{ basis: r.spec.basis, metric: r.spec.metric, said, measured: r.result.actual }];
  });
  seen.set(stateDir, { key, pairs });
  return pairs;
}

/** Observations that weigh as much as everything less like the forecast does. */
const PRIOR_N = 8;
/** With fewer in all, a forecast stays as it is. */
export const LEAST_PAIRS = 3;

export interface Calibrated {
  raw: number;
  pct: number;
  factor: number;
  /** Measured forecasts behind the factor. */
  n: number;
}

const medianRatio = (ps: Pair[]) => ps.map((p) => p.measured / p.said).sort((a, b) => a - b)[(ps.length - 1) >> 1];

/** A forecast of one basis, corrected by groups of measured ones, the least like it first. */
export function correct(raw: number, groups: Pair[][]): Calibrated {
  const worked = groups.map((g) => g.filter((p) => p.measured > 0));
  const n = worked.reduce((a, g) => a + g.length, 0);
  if (n < LEAST_PAIRS) return { raw, pct: raw, factor: 1, n };
  const factor = Math.min(1, worked.reduce((f, g) => (g.length ? (g.length * medianRatio(g) + PRIOR_N * f) / (g.length + PRIOR_N) : f), 1));
  return { raw, pct: raw * factor, factor, n };
}

/** The correction for this lane, by what a forecast rests on. */
export function calibrator(cfg: Pick<LoomConfig, "workspace" | "stateDir">): (basis: ForecastBasis, raw: number) => Calibrated {
  let own: Pair[] | undefined;
  let beside: Pair[] = [];
  return (basis, raw) => {
    if (!own) [own, beside] = [pairsOf(cfg.stateDir), lanesBeside(cfg.workspace, cfg.stateDir).flatMap(pairsOf)];
    const like = (p: Pair) => p.basis === basis;
    return correct(raw, [[...own, ...beside].filter((p) => !like(p)), beside.filter(like), own.filter(like)]);
  };
}

export const calibratedText = (c: Calibrated): string => (c.factor < 0.995 ? `${c.pct.toFixed(1)}% (said: ${c.raw}%, counted at x${c.factor.toFixed(2)} after ${c.n} measured forecasts)` : `${c.raw}%`);
