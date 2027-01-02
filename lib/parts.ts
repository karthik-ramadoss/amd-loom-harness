/**
 * Where the time goes, from what the lanes write down (loom_note kind profile, or kind ceiling with its times). Lanes
 * that measure with their own profilers and jobs never start a trial, so there is no profiled trial row to read it from.
 *
 * Two times are kept apart: how long a part runs (`timeMs`), and how much of the step would go if it took no time
 * (`exposedMs`): a part that runs beside a longer one has nothing to give, however long it takes. What a note does not say
 * stays unknown; nothing here is estimated from text.
 */

import { kernelMentions, kernelStem } from "./levernotes.ts";
import type { Ledger, LedgerEntry } from "./ledger.ts";

export interface PartTime {
  name: string;
  timeMs: number;
  exposedMs?: number;
  /** Measured percent of its bandwidth or compute ceiling. */
  ceilingPct?: number;
}

export interface PartsNote {
  /** What the whole is the time of: dec_tps, pf8k_tps, ttft_ms. */
  metric: string;
  /** The step's or request's time the parts are parts of. */
  wallMs: number;
  workload?: string;
  /** Spread of the times, percent. */
  spreadPct?: number;
  parts: PartTime[];
}

/** Why a note of times cannot be used, or undefined. */
export function partsError(p: Partial<PartsNote>): string | undefined {
  if (!(p.wallMs! > 0)) return "`wallMs`: the time of the step or request the parts are parts of";
  if (!p.parts?.length) return "`parts`: each with its name and timeMs, and exposedMs when it is known";
  let exposed = 0;
  for (const x of p.parts) {
    if (!x.name?.trim() || !(x.timeMs > 0)) return "`parts`: each needs a name and a timeMs above zero";
    if (x.exposedMs === undefined) continue;
    if (x.exposedMs < 0 || x.exposedMs > x.timeMs * 1.001) return `${x.name}: exposedMs is what the step would lose if the part took no time: between 0 and its timeMs`;
    exposed += x.exposedMs;
  }
  return exposed > p.wallMs! * 1.02 ? `the exposed times add up to ${exposed.toFixed(2)} ms of ${p.wallMs} ms: parts that overlap cannot all be exposed` : undefined;
}

export const partsText = (p: PartsNote): string => `${p.metric}${p.workload ? ` (${p.workload})` : ""}, ${p.wallMs} ms: ${p.parts.map((x) => `${x.name} ${x.timeMs} ms${x.exposedMs !== undefined ? `, ${x.exposedMs} exposed` : ""}${x.ceilingPct !== undefined ? `, at ${x.ceilingPct}% of its ceiling` : ""}`).join("; ")}`;

/** Changes kept since a time, by the kernels they changed: trials the harness kept, and levers the lane concluded. */
export function keptKernels(ledger: Ledger): Array<{ ts: string; what: string; touches: (target: string) => boolean }> {
  return ledger.read().flatMap((r) => {
    if (r.kind === "variant" && /^better/.test(r.verdict ?? "") && r.kernels?.length) return [{ ts: r.ts, what: r.label ?? r.id, touches: (t: string) => r.kernels!.some((k) => k === t || k.startsWith(t) || t.startsWith(k)) }];
    if (r.kind !== "lever" || r.source === "harness" || r.outcome !== "kept") return [];
    // The kernels its name says it changed; those its text cites only when the name has none.
    const named = kernelMentions(r.lever ?? "");
    const stems = new Set((named.length ? named : kernelMentions(r.reason ?? "")).map(kernelStem));
    return stems.size ? [{ ts: r.ts, what: r.lever!, touches: (t: string) => stems.has(kernelStem(t)) }] : [];
  });
}

export interface Part extends PartTime {
  /** The note it comes from. */
  id: string;
  ts: string;
  metric: string;
  wallMs: number;
  workload?: string;
  spreadPct?: number;
  /** The champion it was measured on. */
  on?: string;
  /** Why it may no longer be so. */
  stale?: string;
}

/** The newest time of each part, by metric and workload. `sdk`: the one in use, to tell what was measured with another. */
export function partsOnRecord(ledger: Ledger, now: { sdk?: string } = {}): Part[] {
  const kept = keptKernels(ledger);
  const out = new Map<string, Part>();
  // notes() is newest first: the first one per part wins.
  for (const n of ledger.notes(["profile", "ceiling"])) {
    const p = n.profile;
    if (!p) continue;
    for (const x of p.parts) {
      const key = `${p.metric}|${p.workload ?? ""}|${x.name}`;
      if (out.has(key)) continue;
      const later = kept.find((k) => k.ts > n.ts && k.touches(x.name));
      const was = n.conditions?.sdk;
      const stale = later ? `${later.what} changed it since` : was && now.sdk && was !== now.sdk ? `measured with SDK ${was}` : undefined;
      out.set(key, { ...x, id: n.id, ts: n.ts, metric: p.metric, wallMs: p.wallMs, ...(p.workload ? { workload: p.workload } : {}), ...(p.spreadPct !== undefined ? { spreadPct: p.spreadPct } : {}), ...(n.vs ? { on: n.vs } : {}), ...(stale ? { stale } : {}) });
    }
  }
  return [...out.values()];
}

/** The parts as a profile's kernel families are, for what ranks by share of time. */
export function partFamilies(parts: Part[], metric?: string): NonNullable<LedgerEntry["profileFamilies"]> {
  const seen = new Set<string>();
  return parts
    .filter((p) => !metric || p.metric === metric)
    .map((p) => ({ name: p.name, sharePct: (Math.min(p.exposedMs ?? p.timeMs, p.wallMs) / p.wallMs) * 100, ...(p.ceilingPct !== undefined ? { bwPct: p.ceilingPct } : {}), kernels: [p.name] }))
    .sort((a, b) => b.sharePct - a.sharePct)
    .filter((f) => !seen.has(f.name) && seen.add(f.name));
}
