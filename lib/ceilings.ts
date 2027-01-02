/**
 * Measured ceilings (loom_note kind ceiling): how close a kernel or family is to its hardware ceiling, from a
 * microbenchmark or roofline the agent ran. They replace the profile's estimate (or the flat "gap 50%" where the
 * profile has none) in the ranking and the opportunity map: the Inkling ranker kept scoring g_ink_moe_dn as half-empty
 * after it was measured at 99.6% of its DRAM ceiling.
 */

import type { Ledger, LedgerEntry } from "./ledger.ts";
import { keptKernels } from "./parts.ts";

/** What a measurement may come to above its ceiling by its own spread, percent. */
const CEILING_NOISE = 2;

/** More than the ceiling allows, and by more than noise: the ceiling or the measurement is wrong, and the part is not at its end. */
export const ceilingBeaten = (pct: number | undefined, spreadPct = 0): boolean => pct !== undefined && pct > 100 + Math.max(CEILING_NOISE, 2 * spreadPct);

type Family = NonNullable<LedgerEntry["profileFamilies"]>[number] & { ceilingMeasured?: boolean };

/**
 * The latest measured ceiling per target, while it is of the code that runs: a change kept since to that kernel (or to
 * one of the family, when the note names a family) made another kernel of it, whose ceiling nobody has measured. Nor does a
 * ceiling measured with another SDK say anything of this one (`sdk`: the one in use).
 */
export function measuredCeilings(ledger: Ledger, sdk?: string): Map<string, { pct: number; id: string }> {
  const out = new Map<string, { pct: number; id: string }>();
  // notes() is newest first: the first one per target wins.
  const kept = keptKernels(ledger);
  const seen = new Set<string>();
  for (const n of ledger.notes(["ceiling"])) {
    if (!n.target || n.ceilingPct === undefined || seen.has(n.target)) continue;
    seen.add(n.target);
    const t = n.target;
    const other = !!sdk && !!n.conditions?.sdk && n.conditions.sdk !== sdk;
    if (!other && !kept.some((k) => k.ts > n.ts && k.touches(t))) out.set(t, { pct: n.ceilingPct, id: n.id });
  }
  return out;
}

/**
 * Families with measured ceilings applied: the family's own, else its largest kernel's (a smaller kernel's ceiling
 * does not speak for the family).
 */
export function withCeilings(families: Family[], ledger: Ledger, sdk?: string): Family[] {
  const m = measuredCeilings(ledger, sdk);
  if (!m.size) return families;
  return families.map((f) => {
    const c = m.get(f.name) ?? (f.kernels[0] ? m.get(f.kernels[0]) : undefined);
    return c ? { ...f, bwPct: c.pct, ceilingMeasured: true } : f;
  });
}
