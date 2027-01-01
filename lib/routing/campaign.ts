/**
 * What a lane knows about how fast its program can get (docs/routing.md "The campaign"), in STATE/routing/campaign.jsonl:
 * bounds, references, opportunities by level, and closed regions with their evidence. The best verified numbers are
 * the champion's (STATE/state.json). A checkpoint reached is evidence that moves nothing; a measurement faster than a
 * bound allows is a discrepancy; a gap closed by a proven bound is optimality for the bound's own scope and no more.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Ledger, type LedgerEntry } from "../ledger.ts";
import { type HarnessState, progressMetrics, readState } from "../state.ts";
import { type Evidence, LEVELS, type Level } from "./adaptive.ts";
import { type Bound, type Gap, type Measured, type Subject, fromMs, gap, mismatch, toMs } from "./bounds.ts";
import type { RoutingContext } from "./resolve.ts";

export interface Opportunity {
  id: string;
  ts: string;
  level: Level;
  text: string;
  /** Why it is not being worked on now: what it waits for, or what it would cost. */
  why?: string;
  refs?: string[];
}

export type CampaignRow =
  | ({ type: "bound" } & Bound)
  /** A bound whose assumption failed or that was replaced; it stays in the file. */
  | { type: "bound-revised"; id: string; ts: string; why: string; assumption?: string; refs: string[] }
  | { type: "reference"; name: string; ts: string; metrics: Record<string, number>; ref: string }
  | ({ type: "measured"; ts: string } & Measured)
  | ({ type: "opportunity" } & Opportunity)
  | { type: "opportunity-closed"; id: string; ts: string; why: string; refs: string[] }
  /** A search region with the evidence that closed it and the assumptions it holds under. */
  | { type: "region-closed"; id: string; ts: string; level: Level; region: string; why: string; assumptions: string[]; refs: string[] };

const file = (stateDir: string) => path.join(stateDir, "routing", "campaign.jsonl");

export function readCampaign(stateDir: string): CampaignRow[] {
  let text = "";
  try {
    text = fs.readFileSync(file(stateDir), "utf-8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((l) => {
    try {
      return l.trim() ? [JSON.parse(l) as CampaignRow] : [];
    } catch {
      return [];
    }
  });
}

export function appendCampaign(stateDir: string, row: CampaignRow): void {
  fs.mkdirSync(path.dirname(file(stateDir)), { recursive: true });
  fs.appendFileSync(file(stateDir), `${JSON.stringify(row)}\n`);
}

/** The bounds as they stand: a revised one names the assumption that failed, and then applies to nothing. */
export function boundsOf(rows: CampaignRow[]): Bound[] {
  const by = new Map<string, Bound>();
  for (const r of rows) {
    if (r.type === "bound") by.set(r.id, r);
    const old = r.type === "bound-revised" ? by.get(r.id) : undefined;
    if (r.type === "bound-revised" && old) by.set(r.id, { ...old, assumptions: [...old.assumptions.filter((a) => a.text !== r.assumption), { text: r.assumption ?? r.why, holds: false, ref: r.refs[0] }] });
  }
  return [...by.values()];
}

export function openOpportunities(rows: CampaignRow[]): Opportunity[] {
  const shut = new Set(rows.flatMap((r) => (r.type === "opportunity-closed" ? [r.id] : [])));
  return rows.flatMap((r) => (r.type === "opportunity" && !shut.has(r.id) ? [r] : []));
}

/** The best verified whole-program numbers as times. The uncertainty is its trial's spread, when that was recorded. */
export function bestMeasured(st: HarnessState, ledger: LedgerEntry[], s: RoutingContext["project"]["subject"]): Measured[] {
  if (!st.champion || !s) return [];
  const row = ledger.findLast((r) => r.kind === "variant" && r.label === st.champion!.label);
  return Object.entries(st.champion.metrics)
    .filter(([k, v]) => v > 0 && /(_tps|_ms)$/.test(k))
    .map(([metric, v]) => {
      const ms = toMs(metric, v);
      const mad = row?.spread?.[metric];
      const subject: Subject = { metric, workload: s.workload, hardware: s.hardware, region: "program", name: s.name, semantics: s.semantics };
      return { subject, ms, ...(mad ? { sigma: (1.4826 * mad * ms) / 100 } : {}), ref: `trial:${st.champion!.label}` };
    });
}

export interface Checkpoint {
  text: string;
  reached: (o: { best: Record<string, number>; base?: Record<string, number>; references: Record<string, Record<string, number>> }) => boolean;
}

const better = (metric: string, a: number, b: number) => (/_(ms|s|gb|bytes)$/.test(metric) && !/_per_s$/.test(metric) ? a <= b : a >= b);

/** "+5% decode_tps", "decode_tps>=120", "ttft_ms<=300", "beat NAME [METRIC]". Anything else is recorded by hand. */
export function parseCheckpoint(text: string): Checkpoint | undefined {
  const t = text.trim();
  let m = /^\+?(\d+(?:\.\d+)?)%(?:\s+([a-z][\w.]*))?$/.exec(t);
  if (m) {
    const [f, k] = [1 + Number(m[1]) / 100, m[2]];
    return { text, reached: ({ best, base }) => Object.keys(base ?? {}).filter((x) => (k ? x === k : /_tps$/.test(x))).some((x) => best[x] !== undefined && (/_ms$/.test(x) ? best[x] <= (base![x] / f) * (1 + 1e-9) : best[x] >= base![x] * f * (1 - 1e-9))) };
  }
  m = /^([a-z][\w.]*)\s*(>=|<=)\s*(\d+(?:\.\d+)?)$/.exec(t);
  if (m) {
    const [k, op, v] = [m[1], m[2], Number(m[3])];
    return { text, reached: ({ best }) => best[k] !== undefined && (op === ">=" ? best[k] >= v : best[k] <= v) };
  }
  m = /^beat\s+(\S+)(?:\s+([a-z][\w.]*))?$/.exec(t);
  if (m) {
    const [name, k] = [m[1], m[2]];
    return { text, reached: ({ best, references }) => Object.entries(references[name] ?? {}).filter(([x]) => (!k || x === k) && best[x] !== undefined).every(([x, v], _, all) => all.length > 0 && best[x] !== v && better(x, best[x], v)) && Object.keys(references[name] ?? {}).some((x) => (!k || x === k) && best[x] !== undefined) };
  }
  return undefined;
}

/** The checkpoints in force: the workspace's and the command line's, and `loom-pi targets`, which are checkpoints too. */
export function checkpointTexts(ctx: RoutingContext, st: HarnessState): string[] {
  const targets = Object.entries(st.targets ?? {}).map(([k, v]) => `${k}${/_ms$/.test(k) ? "<=" : ">="}${v}`);
  return [...new Set([...(ctx.project.checkpoints ?? []), ...(ctx.runtime.checkpoints ?? []), ...targets])];
}

export const referencesOf = (rows: CampaignRow[]): Record<string, Record<string, number>> => Object.fromEntries(rows.flatMap((r) => (r.type === "reference" ? [[r.name, r.metrics]] : [])));

/** What the champion and the bounds say by themselves: checkpoints reached, bounds contradicted, a gap closed. */
export function campaignEvidence(stateDir: string, ctx: RoutingContext, now: string, ledgerFile?: string): Evidence[] {
  const st = readState(stateDir);
  if (!st.champion) return [];
  const rows = readCampaign(stateDir);
  const ts = st.champion.ts && st.champion.ts > "2000" ? st.champion.ts : now;
  const label = st.champion.label;
  const out: Evidence[] = [];
  const o = { best: progressMetrics(st), base: st.baseline?.metrics, references: referencesOf(rows) };
  for (const text of checkpointTexts(ctx, st)) {
    if (parseCheckpoint(text)?.reached(o)) out.push({ id: `checkpoint:${text}`, ts, kind: "checkpoint", by: "harness", refs: [`trial:${label}`], text: `${text}, with ${label}` });
  }
  const bounds = boundsOf(rows);
  if (!bounds.length) return out;
  const ledger = new Ledger(ledgerFile ?? path.join(stateDir, "experiments.jsonl")).read();
  const best = bestMeasured(st, ledger, ctx.project.subject);
  const gaps = best.map((b) => ({ b, g: gap(b, bounds) })).filter((x): x is { b: Measured; g: Gap } => !!x.g);
  for (const { b, g } of gaps) {
    if (g.state !== "contradicted" || !b.sigma) continue;
    out.push({ id: `bound:${g.bound.id}:${label}`, ts: now, kind: "discrepancy", by: "harness", refs: [b.ref, `bound:${g.bound.id}`], predicted: g.tLower, measured: g.tBest, sigma: b.sigma, approach: `bound:${g.bound.id}`, text: `${b.subject.metric} is faster than the proven bound ${g.bound.id} allows: an assumption is wrong (${g.bound.assumptions.map((a) => a.text).join("; ")})` });
  }
  // Optimal only when every measured metric of the program is as close to a proven bound as it can be measured.
  if (best.length && gaps.length === best.length && gaps.every((x) => x.g.state === "closed")) out.push({ id: `optimal:${label}:${gaps.map((x) => x.g.bound.id).join("+")}`, ts: now, kind: "optimal", by: "harness", refs: [`trial:${label}`, ...gaps.map((x) => `bound:${x.g.bound.id}`)], text: `${ctx.project.subject!.name} on ${ctx.project.subject!.hardware}, ${ctx.project.subject!.workload}, ${ctx.project.subject!.semantics}: within measurement uncertainty of the proven bound` });
  return out;
}

/** A deadline as a time: an ISO time, or a duration from the start of the scope. */
export function deadlineAt(text: string | undefined, start: string): string | undefined {
  if (!text) return undefined;
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|h|d)$/.exec(text.trim());
  if (m) return new Date(Date.parse(start) + Number(m[1]) * { m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m"]).toISOString();
  const t = Date.parse(text);
  if (Number.isNaN(t)) throw new Error(`deadline ${text}: an ISO time, or a duration such as 90m, 8h or 2d`);
  return new Date(t).toISOString();
}

export const levelName = (l: Level) => `L${l} ${LEVELS[l]}`;
export const metricText = (metric: string, ms: number) => `${fromMs(metric, ms).toPrecision(4)} ${metric}`;
export { mismatch };
