/**
 * How far an implementation may still be from the best there can be (docs/routing.md "Bounds"). For one workload on
 * one machine under one numerical contract: T_lower <= T_optimal <= T_best. T_best is the best verified measurement;
 * T_lower the strongest lower bound that applies. Only bounds whose proof was checked (lib/routing/proof.ts) give a gap; a
 * bound that only says it is proven, a hardware specification, a measured
 * ceiling, an extrapolation, a forecast and a rule of thumb are shown by their name and prove nothing. Bounds of
 * regions are never added up: regions overlap.
 *
 * Percentages here are probes: what would have to change to get that far, never when to stop.
 */

import type { Proof } from "./proof.ts";

/** Ceilings from the most specific to the most general. Nearing one is a reason to look at the next. */
export const CEILINGS = ["implementation", "kernel-family", "dataflow", "architecture", "algorithm", "fundamental"] as const;
export type Ceiling = (typeof CEILINGS)[number];

export const BASES = ["proven", "hardware-spec", "empirical", "extrapolation", "forecast", "heuristic"] as const;
export type Basis = (typeof BASES)[number];

export const REGIONS = ["kernel", "operator", "region", "device", "program"] as const;
export type Region = (typeof REGIONS)[number];

/** What a time is a time of. Two times compare only when all of it is the same. */
export interface Subject {
  /** decode_tps, ttft_ms, or a kernel's own time. */
  metric: string;
  workload: string;
  hardware: string;
  region: Region;
  /** The kernel, operator, region or device; for a program, the package family. */
  name: string;
  /** The numerical contract: exact tokens, a tolerance, a quantization. */
  semantics: string;
}

export interface Assumption {
  text: string;
  /** Broken or in doubt: the bound no longer applies. */
  holds: boolean;
  ref?: string;
}

export interface Bound {
  id: string;
  ts: string;
  subject: Subject;
  ceiling: Ceiling;
  basis: Basis;
  /** The least time, in ms per unit of the metric. */
  ms: number;
  assumptions: Assumption[];
  refs: string[];
  /** basis "proven": what was checked. Without it the bound is a claim. */
  proof?: Proof;
  /** Why its proof no longer stands for it. */
  unproven?: string;
}

/** Whether a bound may say what is impossible. */
export const isProven = (b: Bound): boolean => b.basis === "proven" && !!b.proof && !b.unproven;
/** Its basis in words; a claim of a proof is called that. */
export const basisText = (b: Bound): string => (b.basis !== "proven" || isProven(b) ? b.basis : `claimed proven, ${b.unproven ?? "no proof was checked"}`);

export interface Measured {
  subject: Subject;
  ms: number;
  /** One standard uncertainty, ms. */
  sigma?: number;
  ref: string;
}

const perSecond = (metric: string) => /(_tps|_per_s|_rps|throughput)$/.test(metric);

/** A metric's value as time: a rate becomes ms per unit, a time stays. */
export const toMs = (metric: string, value: number): number => (perSecond(metric) ? 1000 / value : value);
export const fromMs = (metric: string, ms: number): number => (perSecond(metric) ? 1000 / ms : ms);

const SAME: Array<keyof Subject> = ["metric", "workload", "hardware", "region", "name", "semantics"];

/** Why a bound says nothing about a measurement, or undefined when it applies. */
export function mismatch(b: Bound, s: Subject): string | undefined {
  const d = SAME.find((k) => b.subject[k] !== s[k]);
  if (d) return `${d}: the bound is for ${b.subject[d]}, this is ${s[d]}`;
  const broken = b.assumptions.find((a) => !a.holds);
  return broken ? `its assumption no longer holds: ${broken.text}` : undefined;
}

export function boundErrors(b: Partial<Bound>): string[] {
  const out: string[] = [];
  for (const k of SAME) if (!b.subject?.[k]) out.push(`${k}: missing (a bound says what it is a bound of)`);
  if (!(CEILINGS as readonly string[]).includes(b.ceiling ?? "")) out.push(`ceiling: one of ${CEILINGS.join(", ")}`);
  if (!(BASES as readonly string[]).includes(b.basis ?? "")) out.push(`basis: one of ${BASES.join(", ")}`);
  if (!(b.ms! > 0)) out.push("its time must be above zero");
  if (!b.assumptions?.length) out.push("assumptions: missing (every ceiling rests on some: name what is taken as fixed)");
  if (b.basis === "proven" && !b.proof) out.push("basis proven: needs a proof the checker accepted (--graph, --recording, --part, --target); what is derived by hand or by a model is an extrapolation");
  return out;
}

/** One standard uncertainty of a measurement whose spread nobody wrote down, as a fraction of it. Used to doubt a bound, never to close one. */
export const SPREAD_UNKNOWN = 0.01;

/**
 * The bounds that a measurement is faster than by more than its noise, whatever they rest on. That ends nothing: the
 * measurement, its workload, what the bound counts or the bound itself is wrong, and which one has to be found out.
 */
export const beaten = (best: Measured, bounds: Bound[], sigmas = 2): Bound[] => bounds.filter((b) => !mismatch(b, best.subject) && best.ms < b.ms - sigmas * (best.sigma ?? SPREAD_UNKNOWN * best.ms));

/** The bound that leaves the least room, of those that apply. */
export const strongest = (bounds: Bound[], s: Subject, which: (b: Bound) => boolean = () => true): Bound | undefined => bounds.filter((b) => which(b) && !mismatch(b, s)).sort((a, b) => b.ms - a.ms)[0];

export interface Gap {
  bound: Bound;
  tBest: number;
  tLower: number;
  /** ms; negative: measured faster than the bound allows, so the bound or its assumptions are wrong. */
  absolute: number;
  /** T_best / T_lower - 1: the most the throughput can still rise, as a fraction. */
  maxGain: number;
  /** The same over one standard uncertainty either way, when it is known. */
  range?: [number, number];
  state: "open" | "closed" | "contradicted" | "unresolved";
}

/** The gap to the strongest proven bound. Undefined: no proven bound applies, and nothing can be said of optimality. */
export function gap(best: Measured, bounds: Bound[], sigmas = 2): Gap | undefined {
  const b = strongest(bounds, best.subject, isProven);
  if (!b) return undefined;
  const absolute = best.ms - b.ms;
  const u = best.sigma;
  const state = u === undefined ? (absolute < 0 ? "contradicted" : "unresolved") : absolute < -sigmas * u ? "contradicted" : absolute <= sigmas * u ? "closed" : "open";
  return { bound: b, tBest: best.ms, tLower: b.ms, absolute, maxGain: best.ms / b.ms - 1, ...(u !== undefined ? { range: [(best.ms - u) / b.ms - 1, (best.ms + u) / b.ms - 1] as [number, number] } : {}), state: state === "unresolved" && absolute > 0 ? "open" : state };
}

/** Improvements to think through, in percent of throughput. Probes of what would have to change, never goals. */
export const PROBES = [1, 2, 5, 10, 20, 40] as const;

export interface ProbeResult {
  label: string;
  ms: number;
  /** allowed: no bound is in the way. revise: only ceilings with these assumptions are. excluded: a proven bound is, under its assumptions. */
  verdict: "allowed" | "revise" | "excluded";
  /** The most specific ceilings in the way, and what each takes as fixed. */
  blockers: Array<{ id: string; ceiling: Ceiling; basis: Basis; assumptions: string[] }>;
}

/** For each improvement, the ceilings that would have to be lifted for it, so that each size of step shows its own kind of change. */
export function probe(best: Measured, bounds: Bound[], pcts: readonly number[] = PROBES): ProbeResult[] {
  const mine = bounds.filter((b) => !mismatch(b, best.subject));
  const at = (label: string, ms: number): ProbeResult => {
    const over = mine.filter((b) => b.ms > ms + 1e-12).sort((a, b) => CEILINGS.indexOf(a.ceiling) - CEILINGS.indexOf(b.ceiling));
    return { label, ms, verdict: over.some(isProven) ? "excluded" : over.length ? "revise" : "allowed", blockers: over.map((b) => ({ id: b.id, ceiling: b.ceiling, basis: b.basis, assumptions: b.assumptions.map((a) => a.text) })) };
  };
  const proven = strongest(bounds, best.subject, isProven);
  return [...pcts.map((p) => at(`+${p}%`, best.ms / (1 + p / 100))), ...(proven && proven.ms < best.ms ? [at("the proven bound", proven.ms)] : [])];
}

/** The questions to ask of a ceiling that is near: whether what it takes as fixed has to be. */
export const CEILING_QUESTIONS = [
  "Is the work it counts necessary, or can some of it be left out?",
  "Can the memory traffic it counts be avoided, or an intermediate result never be written?",
  "Can a dependency be relaxed without changing the result?",
  "Can the work move to another device, or overlap with other work?",
  "Does another algorithm or execution order have another bound?",
  "Is the ceiling itself right: its rates, its counts, its measurement?",
] as const;

/** Ceilings within a fraction of the best time: what to question next, the next more general level with them. */
export function near(best: Measured, bounds: Bound[], within = 0.1): Array<{ bound: Bound; room: number; next?: Ceiling }> {
  return bounds
    .filter((b) => !mismatch(b, best.subject) && best.ms / b.ms - 1 <= within)
    .map((b) => ({ bound: b, room: best.ms / b.ms - 1, next: CEILINGS[CEILINGS.indexOf(b.ceiling) + 1] }))
    .sort((a, b) => CEILINGS.indexOf(a.bound.ceiling) - CEILINGS.indexOf(b.bound.ceiling));
}
