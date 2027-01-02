/**
 * What a check or an experiment established, as routing reads it (docs/routing.md "Verification"). The classes keep
 * apart what must never be confused: a proof attempt that failed is not a proof of impossibility, a measurement that
 * was invalid says nothing, and a change too small for the target on its own may still be part of a combination. The
 * mappings below are conservative: what a source does not say outright is unknown.
 */

import type { EvidenceClass } from "../discover/evidence.ts";
import type { Coverage } from "./schema.ts";

export const RESULT_CLASSES = [
  "proven-feasible",
  "proven-infeasible",
  "unknown",
  "proof-failure",
  "spec-insufficient",
  "empirical-failure",
  "measurement-invalid",
  "below-target-alone",
  "combinable",
  "insufficient-evidence",
  "not-worth-budget",
] as const;
export type ResultClass = (typeof RESULT_CLASSES)[number];

/** The only class that may close a region for good, and then only under the assumptions it names. */
export const mayEliminate = (c: ResultClass): boolean => c === "proven-infeasible";

/** Classes that count as a failed approach. The rest say nothing against it, or speak for keeping it. */
export const isFailure = (c: ResultClass): boolean => c === "empirical-failure" || c === "proof-failure";

/** Classes whose change is kept for a later combination instead of being dropped. */
export const keepForCombination = (c: ResultClass): boolean => c === "below-target-alone" || c === "combinable";

/** `loom-pi discover verify` (lib/discover/verify.ts): it checks exclusions, so "proved" proves infeasibility. */
export function fromVerifyStatus(status: string): ResultClass {
  if (status === "proved") return "proven-infeasible";
  if (status === "refused") return "proof-failure";
  if (status === "outside Lean") return "spec-insufficient";
  return "unknown";
}

/** A discover target (lib/discover/limits.ts): excluded only counts as proven when its own evidence class says so. */
export function fromTargetStatus(status: "excluded" | "open" | "unknown", cls: EvidenceClass): ResultClass {
  if (status === "excluded") return cls === "proven" ? "proven-infeasible" : "insufficient-evidence";
  return "unknown";
}

/** A trial's verdict text (lib/ledger.ts), or undefined when it concludes nothing (a baseline, one awaiting approval). */
export function fromTrialVerdict(verdict: string | undefined): ResultClass | "improved" | undefined {
  const v = verdict?.trim() ?? "";
  if (/^better/.test(v)) return "improved";
  if (/^could not measure/.test(v)) return "measurement-invalid";
  if (/^stack:/.test(v)) return "combinable";
  if (/^inconclusive/.test(v)) return "insufficient-evidence";
  if (/^(worse|noise|rejected|failed)/.test(v)) return "empirical-failure";
  return undefined;
}

/** How much of a task is mechanically constrained, from what is there to constrain it. */
export function coverageOf(o: { specification?: boolean; machineChecks?: boolean; acceptance?: boolean; knownFamily?: boolean; openQuestion?: boolean }): Coverage {
  if (o.openQuestion || (!o.specification && !o.acceptance)) return "C";
  return o.specification && o.machineChecks && o.acceptance && o.knownFamily ? "A" : "B";
}
