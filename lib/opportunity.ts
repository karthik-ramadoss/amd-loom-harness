/**
 * The opportunity map: where the big levers are, before any idea exists. For each class of lever, an upper bound on
 * the end-to-end gain from the champion's own measurements, so research aims at the largest and the ranking can
 * tell a 1% kernel tweak from a 50% algorithmic change (the Inkling run buried a +15-25% drafting lead because the
 * ranking only saw kernel time).
 *
 *   kernel family   share of GPU time x gap to its bandwidth roofline (where known; else half the share). A lane that
 *                   measures by itself gives both with loom_note (lib/parts.ts); where it also says how much of a part is on
 *                   the critical path, only that counts: what runs hidden behind something else has nothing to give
 *   acceptance      tokens per verify step with half of what acceptance still lacks to 1, or at its target if that is
 *                   further (geometric acceptance model)
 *   host overhead   the share of wall time the GPU is idle in a decode step (launches, host work)
 *   prefill         its profiled families together; without a prefill profile, not known
 * Each is a bound on one metric, not a forecast: what a perfect change in that class could give. A target is a
 * checkpoint: it is named, but neither bounds a lever nor takes one off the map when it is reached.
 */

import type { LoomConfig } from "./config.ts";
import type { Ledger, LedgerEntry } from "./ledger.ts";
import { progressMetrics, readState } from "./state.ts";
import { ceilingBeaten, measuredCeilings, withCeilings } from "./ceilings.ts";
import { sdkVersion } from "./conditions.ts";
import { kernelStem } from "./levernotes.ts";
import { partsOnRecord } from "./parts.ts";
import { isProven, toMs } from "./routing/bounds.ts";
import { boundsOf, readCampaign } from "./routing/campaign.ts";

export type LeverClass = "kernel" | "acceptance" | "overhead" | "prefill" | "other";

export interface Opportunity {
  lever: LeverClass;
  /** The family or metric it concerns. */
  target: string;
  metric: string;
  /** Upper bound on the end-to-end gain on `metric`, percent. */
  boundPct: number;
  why: string;
  /** The bound is not known: boundPct is only what ranks it until something is measured. */
  unknown?: true;
  /** A named sub-lever of another entry (its target): e.g. block verification under dec_acc. */
  parent?: string;
  /** kernel: whether the bound counts only what is on the critical path. */
  exposure?: "measured" | "unknown";
  /** kernel: its ceiling was measured (else half of its time counts). */
  ceiling?: true;
  /** kernel: percent of its ceiling, where that is more than there can be: the ceiling is wrong, and counts as not measured. */
  beaten?: number;
  /** kernel: what it would give if the part took no time at all. A change of the part cannot give more, whatever its kind. */
  allPct?: number;
  /** What it was measured on or with has changed since. */
  stale?: string;
  /** The record behind it: a note, a trial. */
  from?: string;
}

/**
 * The ways to raise draft acceptance, named so each is worked and closed on its own (the Inkling run's coupled
 * proposals waited 8.7 h behind kernel tuning while "acceptance" was one undifferentiated line). Each is bounded by
 * the acceptance bound; block verification also by what it was measured to give.
 */
export const ACCEPTANCE_SUBLEVERS: Array<{ name: string; capPct?: number; why: string }> = [
  { name: "block verification", capPct: 8, why: "verify the draft block jointly instead of token by token: lossless at T>0, 5-8% over token-wise verification (Sun et al., ICLR 2025)" },
  { name: "coupled/Gumbel multi-draft", why: "draw the drafts with the sampler's own randomness (coupled or Gumbel-max proposals), so more of them survive at T>0" },
  { name: "dynamic depth/tree", why: "choose the draft depth or tree per step from the prefix's predicted survival, instead of a fixed depth" },
  { name: "drafter temperature", why: "sample the drafter at a temperature matched to the target's, which changes acceptance at T>0 (verification keeps the output exact)" },
];

/** Expected tokens per verify step with draft depth d and per-token acceptance a (geometric: 1 + a + ... + a^d). */
export const tokensPerStep = (a: number, d: number) => (a >= 1 ? d + 1 : (1 - a ** (d + 1)) / (1 - a));

/** A profile measured the prefill benchmark when its trial's focus was prefill; every other profile is decode's. */
export const profileFocus = (r: LedgerEntry): "decode" | "prefill" => (r.focus === "prefill" ? "prefill" : "decode");

export function latestProfiled(ledger: Ledger, champion?: string, focus: "decode" | "prefill" = "decode"): LedgerEntry | undefined {
  const rows = ledger.query({ kind: "variant" }).filter((r) => profileFocus(r) === focus);
  return rows.filter((r) => r.label === champion && r.profileFamilies?.length).at(-1) ?? rows.filter((r) => r.profileFamilies?.length).at(-1);
}

/** Taking a fraction x of the step's time away speeds the metric up by 1 / (1 - x) - 1, here in percent. */
const gainOf = (x: number) => (1 / (1 - Math.min(x, 0.95)) - 1) * 100;

const checkpoint = (target: number | undefined, now: number) => (target === undefined ? "" : now >= target ? `; past the checkpoint ${target}` : `; checkpoint ${target}`);

export function opportunityMap(cfg: LoomConfig, ledger: Ledger): Opportunity[] {
  const st = readState(cfg.stateDir);
  const m = progressMetrics(st);
  const t = st.targets ?? {};
  const out: Opportunity[] = [];
  const row = latestProfiled(ledger, st.champion?.label);
  // A kernel family's bound is in the metric of the benchmark its profile ran: a prefill profile's share is of prefill
  // time (the Inkling run's "prefill GEMM ... up to +10% dec_tps" came from a prefill profile read as decode). Measured
  // ceilings are decode bandwidth measurements, so they apply to decode profiles only.
  const sdk = sdkVersion(cfg.venv);
  const pfRow = latestProfiled(ledger, st.champion?.label, "prefill");
  const pfMetric = ["pf8k_tps", "pf2k_tps"].find((k) => m[k] !== undefined) ?? Object.keys(m).find((k) => /^pf\d+k_tps$/.test(k)) ?? "pf8k_tps";
  const families = [
    ...withCeilings(row?.profileFamilies ?? [], ledger, sdk).map((f) => ({ f, metric: "dec_tps", target: f.name })),
    ...(pfRow?.profileFamilies ?? []).map((f) => ({ f: f as typeof f & { ceilingMeasured?: boolean }, metric: pfMetric, target: `${f.name} (prefill)` })),
  ];
  for (const { f, metric, target } of families) {
    const beaten = ceilingBeaten(f.bwPct);
    const gap = f.bwPct !== undefined && !beaten ? Math.max(0, 1 - f.bwPct / 100) : 0.5;
    const x = (f.sharePct / 100) * gap;
    out.push({ lever: "kernel", target, metric, boundPct: gainOf(x), allPct: gainOf(f.sharePct / 100), ...(beaten ? { beaten: f.bwPct } : {}), why: `${f.sharePct.toFixed(0)}% of ${metric === "dec_tps" ? "decode" : "prefill"} GPU time${beaten ? ` at ${f.bwPct!.toFixed(0)}% of ${f.ceilingMeasured ? "its measured ceiling" : "bandwidth"}, more than there can be (half counted)` : f.bwPct !== undefined ? ` at ${f.bwPct.toFixed(0)}% of ${f.ceilingMeasured ? "its measured ceiling" : "bandwidth"}` : ", bandwidth use unknown (half counted)"}` });
  }
  addNoted(out, families, ledger, sdk);
  const d = cfg.opportunity.draftDepth;
  for (const [acc, tps] of [["dec_acc", "dec_tps"], ["code_acc", "code_tps"]] as const) {
    const a = m[acc];
    if (a === undefined || !d) continue;
    if (a >= 1) continue;
    // How far acceptance can rise is not known: half of what is missing counts, as for a family whose bandwidth use is not.
    const goal = Math.max(a + (1 - a) / 2, t[acc] ?? cfg.opportunity.acceptanceGoal);
    const gain = (tokensPerStep(goal, d) / tokensPerStep(a, d) - 1) * 100;
    out.push({ lever: "acceptance", target: acc, metric: tps, boundPct: gain, why: `draft acceptance ${a.toFixed(2)} -> ${goal.toFixed(2)} at depth ${d}: ${tokensPerStep(a, d).toFixed(2)} -> ${tokensPerStep(goal, d).toFixed(2)} tokens per verify step (at the same step time)${checkpoint(t[acc], a)}` });
    if (acc === "dec_acc") for (const sl of ACCEPTANCE_SUBLEVERS) out.push({ lever: "acceptance", target: `${acc}: ${sl.name}`, metric: tps, boundPct: Math.min(gain, sl.capPct ?? gain), why: sl.why, parent: acc });
  }
  const ov = row?.profileOverheadPct;
  if (ov !== undefined && ov > 0) out.push({ lever: "overhead", target: "host and launch", metric: "dec_tps", boundPct: gainOf(ov / 100), why: `the GPU idles ${ov.toFixed(0)}% of a decode request's wall time` });
  for (const k of Object.keys(t).filter((k) => /^pf\d+k_tps$/.test(k))) {
    if (m[k] === undefined) continue;
    const pf = out.filter((o) => o.lever === "kernel" && o.metric === k);
    // The families' gaps add up in time: each bound b is a share b / (1 + b) of the prefill time.
    const x = pf.reduce((a, o) => a + o.boundPct / (100 + o.boundPct), 0);
    const gap = (t[k] / m[k] - 1) * 100;
    if (pf.length) out.push({ lever: "prefill", target: k, metric: k, boundPct: gainOf(x), why: `all of the profiled prefill families together, from ${m[k].toFixed(0)} tok/s${checkpoint(t[k], m[k])}` });
    else out.push({ lever: "prefill", target: k, metric: k, boundPct: Math.max(gap, cfg.opportunity.goalPct), unknown: true, why: `${m[k].toFixed(0)} tok/s; how far it can go is not known until prefill is profiled (loom_profile, focus prefill)${checkpoint(t[k], m[k])}` });
  }
  // A checked proof of what one group of parts can give at most bounds it, whatever its time suggests.
  for (const b of boundsOf(readCampaign(cfg.stateDir))) {
    if (b.subject.region !== "region" || !isProven(b) || b.assumptions.some((a) => !a.holds) || !(m[b.subject.metric] > 0)) continue;
    const group = b.subject.name.slice(b.subject.name.indexOf(":") + 1);
    const most = Math.max(0, (toMs(b.subject.metric, m[b.subject.metric]) / b.ms - 1) * 100);
    for (const o of out) if (o.lever === "kernel" && o.target === group && o.metric === b.subject.metric && o.boundPct > most) Object.assign(o, { boundPct: most, allPct: most, why: `${o.why}; at most +${most.toFixed(1)}% by the proof ${b.id}` });
  }
  return out.sort((a, b) => b.boundPct - a.boundPct);
}

/**
 * What the lane's own notes say of its kernels: a bound for each part with a time, and a line without one for a measured
 * ceiling whose kernel's time nobody wrote down. A part the champion's profile already has is only replaced when the note
 * knows its exposure.
 */
function addNoted(out: Opportunity[], families: Array<{ f: { name: string; kernels: string[] }; metric: string; target: string }>, ledger: Ledger, sdk: string | undefined): void {
  const parts = partsOnRecord(ledger, { sdk });
  const ceilings = measuredCeilings(ledger, sdk);
  const several = new Set(parts.filter((p) => parts.some((q) => q !== p && q.name === p.name && q.metric === p.metric)).map((p) => p.name));
  for (const p of parts) {
    const known = families.find((x) => x.metric === p.metric && (x.f.name === p.name || (x.f.kernels.length === 1 && x.f.kernels[0] === p.name)));
    if (known && p.exposedMs === undefined) continue;
    if (known) out.splice(out.findIndex((o) => o.lever === "kernel" && o.target === known.target), 1);
    const said = (p.stale ? undefined : p.ceilingPct) ?? ceilings.get(p.name)?.pct;
    const beaten = ceilingBeaten(said, p.spreadPct);
    const ceiling = beaten ? undefined : said;
    const gap = ceiling !== undefined ? Math.max(0, 1 - ceiling / 100) : 0.5;
    const time = Math.min(p.exposedMs ?? p.timeMs, p.wallMs);
    const exposed = p.exposedMs === undefined ? ", how much of it is on the critical path not known" : p.exposedMs < p.timeMs * 0.999 ? `, ${p.exposedMs} ms of it on the critical path` : ", all on the critical path";
    out.push({
      lever: "kernel",
      target: several.has(p.name) && p.workload ? `${p.name} (${p.workload})` : p.name,
      metric: p.metric,
      boundPct: gainOf((time / p.wallMs) * gap),
      allPct: gainOf(time / p.wallMs),
      exposure: p.exposedMs === undefined ? "unknown" : "measured",
      ...(ceiling !== undefined ? { ceiling: true } : {}),
      ...(beaten ? { beaten: said } : {}),
      ...(p.stale ? { stale: p.stale } : {}),
      from: p.id,
      why: `${p.timeMs} of ${p.wallMs} ms${p.workload ? ` on ${p.workload}` : ""}${p.spreadPct !== undefined ? ` (+-${p.spreadPct}%)` : ""}${exposed}${ceiling !== undefined ? `, at ${ceiling.toFixed(0)}% of its measured ceiling` : beaten ? `, at ${said!.toFixed(0)}% of its measured ceiling, more than there can be (half counted)` : ", its ceiling not measured (half counted)"}${p.on ? `, measured on ${p.on}` : ""}${p.stale ? `; ${p.stale}: measure it again` : ""}`,
    });
  }
  const has = (t: string) => parts.some((p) => p.name === t) || families.some((x) => x.f.name === t || x.f.kernels.includes(t));
  for (const [target, c] of ceilings) {
    const beaten = ceilingBeaten(c.pct);
    if (has(target) || (c.pct >= 95 && !beaten)) continue;
    out.push({ lever: "kernel", target, metric: "dec_tps", boundPct: 0, unknown: true, ...(beaten ? { beaten: c.pct } : { ceiling: true }), from: c.id, why: `at ${c.pct.toFixed(0)}% of its measured ceiling${beaten ? ", more than there can be" : ""}; how much of the step it takes is not on record` });
  }
}

/** What the map lacks to rank by, as the note that would fill it. Empty when nothing is missing. */
export function mapGaps(map: Opportunity[]): string[] {
  const k = map.filter((o) => o.lever === "kernel");
  const names = (os: Opportunity[]) => os.slice(0, 4).map((o) => o.target).join(", ") + (os.length > 4 ? `, ${os.length - 4} more` : "");
  const timed = k.filter((o) => !o.unknown);
  if (!timed.length) return [`no profile on record, so nothing ranks the kernels: write down where the time of a step goes, from your last recording (loom_note kind profile: wallMs, parts with timeMs and exposedMs)${k.length ? `. Ceilings are known for ${names(k)}` : ""}`];
  const top = timed.slice(0, 6);
  const [hidden, roofless, old] = [top.filter((o) => o.exposure === "unknown"), top.filter((o) => o.from && !o.ceiling), top.filter((o) => o.stale)];
  return [
    ...(hidden.length ? [`how much is on the critical path is not known for ${names(hidden)} (loom_note kind profile, exposedMs)`] : []),
    ...(roofless.length ? [`no measured ceiling for ${names(roofless)} (loom_note kind ceiling)`] : []),
    ...(old.length ? [`to be measured again: ${old.slice(0, 4).map((o) => `${o.target} (${o.stale})`).join(", ")}`] : []),
  ];
}

/** "up to +8% dec_tps", or that nobody knows yet. */
export const boundText = (o: Pick<Opportunity, "boundPct" | "metric" | "unknown">) => (o.unknown ? `${o.metric}, bound not known yet` : `up to +${o.boundPct.toFixed(0)}% ${o.metric}`);

/** The bound for a candidate's lever class and target, if the map has one (an expected gain above it is capped). */
export function boundFor(map: Opportunity[], lever: LeverClass | undefined, target?: string): number | undefined {
  if (!lever) return undefined;
  const hits = map.filter((o) => !o.unknown && o.lever === lever && (!target || o.target === target || new RegExp(target).test(o.target)));
  return hits.length ? Math.max(...hits.map((o) => o.boundPct)) : undefined;
}

/** The most any change of a part can give on a metric, if its whole time went: undefined where that time is not on record. */
export function mostOf(map: Opportunity[], metric: string, part: string | undefined): number | undefined {
  if (!part) return undefined;
  const stem = kernelStem(part);
  const hits = map.filter((o) => o.lever === "kernel" && o.metric === metric && o.allPct !== undefined && !o.stale && (o.target === part || o.target.startsWith(`${part} (`) || (!!stem && kernelStem(o.target) === stem)));
  return hits.length ? gainOf(hits.reduce((a, o) => a + o.allPct! / (100 + o.allPct!), 0)) : undefined;
}

/** Times that are a step's or a request's by their name; op_p50_us or pf_attn_ms is the time of a part. */
const WHOLE_TIME = /^(ttft|tpot|itl|e2e|wall|step|(dec|decode|prefill|pf|pp)(_?\d+k?)?(_step)?)_?(ms|s)(_?\d+[kc]?)?$/;

/** Whether a metric is one of the whole program: one it is measured by here, a rate, or a step's or request's time. */
export const isWhole = (metric: string, known: Iterable<string>): boolean => [...known].includes(metric) || /(_tps|_per_s|tok[_/]s)(_|\b)/.test(metric) || WHOLE_TIME.test(metric);

export function formatOpportunities(map: Opportunity[], max = 8): string {
  if (!map.length) return "No opportunity map yet: it needs a profile, from a trial or from the lane's own recording (loom_note kind profile).";
  // Sub-levers are listed under their parent, not in the top-N.
  const line = (o: Opportunity) => `- ${o.lever} ${o.target}: ${boundText(o)} (${o.why})`;
  const subs = (o: Opportunity) => map.filter((x) => x.parent === o.target).map((x) => `  ${line(x)}`);
  return ["Opportunity map (upper bounds on end-to-end gain, largest first):", ...map.filter((o) => !o.parent).slice(0, max).flatMap((o) => [line(o), ...subs(o)])].join("\n");
}
