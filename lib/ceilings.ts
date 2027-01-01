/**
 * Measured ceilings (loom_note kind ceiling): how close a kernel or family is to its hardware ceiling, from a
 * microbenchmark or roofline the agent ran. They replace the profile's estimate (or the flat "gap 50%" where the
 * profile has none) in the ranking and the opportunity map: the Inkling ranker kept scoring g_ink_moe_dn as half-empty
 * after it was measured at 99.6% of its DRAM ceiling.
 */

import type { Ledger, LedgerEntry } from "./ledger.ts";

type Family = NonNullable<LedgerEntry["profileFamilies"]>[number] & { ceilingMeasured?: boolean };

/**
 * The latest measured ceiling per target, while it is of the code that runs: a change kept since to that kernel (or to
 * one of the family, when the note names a family) made another kernel of it, whose ceiling nobody has measured.
 */
export function measuredCeilings(ledger: Ledger): Map<string, { pct: number; id: string }> {
  const out = new Map<string, { pct: number; id: string }>();
  // notes() is newest first: the first one per target wins.
  const kept = ledger.query({ kind: "variant" }).filter((r) => /^better/.test(r.verdict ?? "") && r.kernels?.length);
  const seen = new Set<string>();
  for (const n of ledger.notes(["ceiling"])) {
    if (!n.target || n.ceilingPct === undefined || seen.has(n.target)) continue;
    seen.add(n.target);
    const t = n.target;
    if (!kept.some((r) => r.ts > n.ts && r.kernels!.some((k) => k === t || k.startsWith(t) || t.startsWith(k)))) out.set(t, { pct: n.ceilingPct, id: n.id });
  }
  return out;
}

/**
 * Families with measured ceilings applied: the family's own, else its largest kernel's (a smaller kernel's ceiling
 * does not speak for the family).
 */
export function withCeilings(families: Family[], ledger: Ledger): Family[] {
  const m = measuredCeilings(ledger);
  if (!m.size) return families;
  return families.map((f) => {
    const c = m.get(f.name) ?? (f.kernels[0] ? m.get(f.kernels[0]) : undefined);
    return c ? { ...f, bwPct: c.pct, ceilingMeasured: true } : f;
  });
}
