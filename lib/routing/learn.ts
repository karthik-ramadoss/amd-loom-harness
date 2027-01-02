/**
 * What the lane's own records say about which model to use (docs/routing.md "Learning"). In shadow mode this is only
 * written beside the decision. Runs are compared within a stratum (role, coverage, state), because a stronger model is
 * given harder work and a raw success rate would count that against it; what a run that did not happen would have
 * given stays unknown. Empirical mode follows the recommendation within every other rule, and never for a review.
 */

import type { Coverage } from "./schema.ts";
import type { PastRun } from "./economics.ts";

export interface Observation extends PastRun {
  coverage: Coverage;
  state?: string;
  useful?: boolean;
}

export interface Arm {
  model: string;
  n: number;
  useful: number;
  /** 90% Wilson interval of the share of useful runs. */
  low: number;
  high: number;
  /** Mean cost of a run, when every run's cost is known. */
  usd?: number;
}

export interface Recommendation {
  model?: string;
  basis: string;
  arms: Arm[];
}

export function wilson(k: number, n: number, z = 1.645): { low: number; high: number } {
  if (!n) return { low: 0, high: 1 };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { low: Math.max(0, mid - half), high: Math.min(1, mid + half) };
}

/** The models of a stratum with what is known of each. Runs whose usefulness is unknown are left out, not failures. */
export function arms(obs: Observation[], s: { role: string; coverage: Coverage; state?: string }, models: string[]): Arm[] {
  return models.map((model) => {
    const mine = obs.filter((o) => o.model === model && o.role === s.role && o.coverage === s.coverage && o.state === s.state && o.useful !== undefined && !o.session);
    const useful = mine.filter((o) => o.useful).length;
    const costs = mine.map((o) => o.usd).filter((x): x is number => typeof x === "number");
    return { model, n: mine.length, useful, ...wilson(useful, mine.length), ...(costs.length === mine.length && costs.length ? { usd: costs.reduce((a, b) => a + b, 0) / costs.length } : {}) };
  });
}

/**
 * The model with the lowest cost per useful run among those with enough comparable runs, if it is better than the
 * chosen one even when its success is taken at the low end of its interval and the chosen one's at the high end.
 */
export function recommend(obs: Observation[], s: { role: string; coverage: Coverage; state?: string }, chosen: string, models: string[], min: number): Recommendation {
  const all = arms(obs, s, [...new Set([chosen, ...models])]);
  const own = all[0];
  const short = all.filter((a) => a.n < min);
  const where = `${s.role}, coverage ${s.coverage}${s.state ? `, ${s.state}` : ""}`;
  if (own.n < min || short.length === all.length - 1) return { basis: `too few comparable runs (${where}): ${all.map((a) => `${a.model} ${a.n}`).join(", ")} of ${min}`, arms: all };
  const per = (a: Arm, p: number) => (a.usd === undefined || p <= 0 ? undefined : a.usd / p);
  const ownBest = per(own, own.high);
  const better = all.slice(1).filter((a) => a.n >= min).map((a) => ({ a, cost: per(a, a.low) })).filter((x) => x.cost !== undefined && ownBest !== undefined && x.cost < ownBest).sort((x, y) => x.cost! - y.cost!)[0];
  if (!better) return { model: chosen, basis: `no model is clearly cheaper per useful run (${where})`, arms: all };
  return { model: better.a.model, basis: `$${better.cost!.toFixed(2)} per useful run at worst, against $${ownBest!.toFixed(2)} at best for ${chosen} (${where}, ${better.a.n} and ${own.n} runs)`, arms: all };
}

/** Expected cost to completion: a run's cost over its chance of being useful. Undefined without enough runs. */
export function completionCost(obs: Observation[], s: { role: string; coverage: Coverage }, model: string, min: number): number | undefined {
  const mine = obs.filter((o) => o.model === model && o.role === s.role && o.coverage === s.coverage && o.useful !== undefined && typeof o.usd === "number" && !o.session);
  if (mine.length < min) return undefined;
  const k = mine.filter((o) => o.useful).length;
  return mine.reduce((a, o) => a + o.usd!, 0) / mine.length / ((k + 1) / (mine.length + 2));
}
