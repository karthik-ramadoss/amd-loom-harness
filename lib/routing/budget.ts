/**
 * Budgets by level with reservations (docs/routing.md "Budgets"). Every level that sets a limit applies, and an unset
 * one grants nothing. A run reserves its estimate before it starts, so that workers starting together cannot spend the
 * same remainder; when it ends, what it used replaces the reservation. A reservation whose run never reported stays
 * counted after it lapses: unknown spend is not free.
 *
 * One file for the machine (~/.cache/loom-harness/routing/budget.jsonl, $LOOM_ROUTING_DIR), because a campaign spans
 * lanes. It only counts and refuses: GPU locks, approvals and job limits stay where they are and apply as well.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withLock } from "../state.ts";
import { BUDGET_KEYS, BUDGET_LEVELS, type BudgetKey, type BudgetLevel, type Budgets, type Limits } from "./schema.ts";

export const routingDir = (env: NodeJS.ProcessEnv = process.env, home = os.homedir()) => env.LOOM_ROUTING_DIR || path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "loom-harness", "routing");
const budgetFile = (dir: string) => path.join(dir, "budget.jsonl");

export type Amounts = Partial<Record<Exclude<BudgetKey, "concurrent">, number>>;

/** What a run belongs to, by level. Absent: that level's limits do not concern it. */
export interface Owner {
  assignment: string;
  hypothesis?: string;
  lane: string;
  campaign?: string;
  project?: string;
}

export type BudgetRow =
  | { type: "reserve"; id: string; ts: string; owner: Owner; model?: string; frontier?: boolean; discovery?: boolean; exploration?: boolean; amounts: Amounts; expiresAt: string }
  | { type: "settle"; id: string; ts: string; amounts: Amounts; unknown?: BudgetKey[]; running?: boolean }
  | { type: "release"; id: string; ts: string; why: string };

/** The state of one reservation after its later rows. */
export interface Entry {
  id: string;
  ts: string;
  owner: Owner;
  model?: string;
  frontier: boolean;
  discovery: boolean;
  exploration: boolean;
  reserved: Amounts;
  /** What counts: the actual use once settled (the reservation where a part stayed unknown), else the reservation. */
  counts: Amounts;
  /** The same by the UTC day it was charged on: a lane that runs for days counts on each. */
  days: Record<string, Amounts>;
  state: "running" | "settled" | "lapsed";
  unknown: BudgetKey[];
  /** Some use was settled, at the end or while it runs. */
  charged?: boolean;
}

export function readRows(dir: string): BudgetRow[] {
  let text = "";
  try {
    text = fs.readFileSync(budgetFile(dir), "utf-8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((l) => {
    try {
      return l.trim() ? [JSON.parse(l) as BudgetRow] : [];
    } catch {
      return []; // a torn last line from a killed writer
    }
  });
}

/** A run charged while it goes on counts as running this long after its last charge (a session that died stops counting). */
const RUNNING_MS = 2 * 3_600_000;

const dayOf = (ts: string) => ts.slice(0, 10);

/** What a charge adds to its day: what it says so far, less what was charged before. */
function charged(e: Entry, counts: Amounts, ts: string): Record<string, Amounts> {
  const days = e.charged ? { ...e.days } : {};
  const day: Amounts = { ...(days[dayOf(ts)] ?? {}) };
  for (const k of new Set([...Object.keys(counts), ...(e.charged ? Object.keys(e.counts) : [])]) as Set<keyof Amounts>) day[k] = (day[k] ?? 0) + (counts[k] ?? 0) - (e.charged ? (e.counts[k] ?? 0) : 0);
  return { ...days, [dayOf(ts)]: day };
}

export function entries(rows: BudgetRow[], now: Date): Entry[] {
  const by = new Map<string, Entry>();
  for (const r of rows) {
    if (r.type === "reserve") by.set(r.id, { id: r.id, ts: r.ts, owner: r.owner, model: r.model, frontier: !!r.frontier, discovery: !!r.discovery, exploration: !!r.exploration, reserved: r.amounts, counts: r.amounts, days: { [dayOf(r.ts)]: r.amounts }, state: Date.parse(r.expiresAt) <= now.getTime() ? "lapsed" : "running", unknown: [] });
    else if (r.type === "release") by.delete(r.id);
    else {
      const e = by.get(r.id);
      if (!e) continue;
      const counts: Amounts = { ...r.amounts };
      for (const k of r.unknown ?? []) if (k !== "concurrent" && e.reserved[k] !== undefined) counts[k] = e.reserved[k];
      by.set(r.id, { ...e, counts, days: charged(e, counts, r.ts), state: r.running && now.getTime() - Date.parse(r.ts) < RUNNING_MS ? "running" : "settled", unknown: r.unknown ?? [], charged: true });
    }
  }
  return [...by.values()];
}

/**
 * The limits in force. The project's replace a preset's defaults, key by key; the command line can only narrow them: a
 * number above an existing limit, or null, leaves that limit in place.
 */
export function limitsInForce(preset: Budgets | undefined, project: Budgets | undefined, runtime: Budgets | undefined): { limits: Budgets; notes: string[] } {
  const limits: Budgets = {};
  const notes: string[] = [];
  for (const level of BUDGET_LEVELS) {
    const out: Limits = {};
    for (const k of BUDGET_KEYS) {
      const base = project?.[level]?.[k] ?? preset?.[level]?.[k] ?? undefined;
      const r = runtime?.[level]?.[k] ?? undefined;
      const v = base === undefined || base === null ? r : r === undefined || r === null ? base : Math.min(base, r);
      if (v !== undefined && v !== null) out[k] = v;
      if (r !== undefined && r !== null && base !== undefined && base !== null && r > base) notes.push(`${level} ${k}: ${r} asked for, the limit stays ${base}`);
    }
    if (Object.keys(out).length) limits[level] = out;
  }
  return { limits, notes };
}

export interface Ask {
  id: string;
  ts: string;
  owner: Owner;
  amounts: Amounts;
  model?: string;
  /** A frontier run may use the reserve; any other leaves it alone. */
  frontier?: boolean;
  /** Independent discovery or bound research: it may use the share kept for that. */
  discovery?: boolean;
  exploration?: boolean;
  /** Minutes until an unreported reservation lapses. */
  ttlMin?: number;
  /** Keys whose cost is not known: a limit on one refuses the run, since it could not be held. */
  unknown?: BudgetKey[];
}

export interface Policy {
  reserveFraction?: number;
  discoveryFraction?: number;
  explorationFraction?: number;
  /** preset concurrency.perModel and .workers. */
  perModel?: Record<string, number>;
  workers?: number;
}

export interface Refusal {
  level: BudgetLevel | "model" | "workers" | "frontier-reserve" | "discovery-reserve" | "exploration";
  key: BudgetKey;
  limit: number;
  used: number;
  asked: number;
  why: string;
}

/** Budget keys that runs use up; the others limit what may start. */
export const CONSUMED = new Set<BudgetKey>(["usd", "inputTokens", "outputTokens", "gpuMinutes", "experiments", "wallMinutes", "quota"]);

/** The entries a level's limits concern. A lane in no named campaign is a campaign of its own. */
function within(all: Entry[], o: Owner, level: BudgetLevel, day: string): Entry[] {
  if (level === "day") return all.filter((e) => (e.days[day] || e.state === "running") && (o.project ? e.owner.project === o.project : e.owner.lane === o.lane)).map((e) => ({ ...e, counts: e.days[day] ?? {} }));
  const of = (x: Owner) => (level === "campaign" ? (x.campaign ?? `lane ${x.lane}`) : x[level]);
  return of(o) === undefined ? [] : all.filter((e) => of(e.owner) === of(o));
}

const sum = (es: Entry[], k: BudgetKey): number => (k === "concurrent" ? es.filter((e) => e.state === "running").length : es.reduce((a, e) => a + (e.counts[k] ?? 0), 0));

/** Why a run does not fit, or [] when it does. */
export function check(all: Entry[], ask: Ask, limits: Budgets, policy: Policy = {}): Refusal[] {
  const out: Refusal[] = [];
  const day = ask.ts.slice(0, 10);
  const n = (x: number) => Number(x.toFixed(3)).toString();
  for (const level of BUDGET_LEVELS) {
    const mine = within(all, ask.owner, level, day);
    for (const [key, limit] of Object.entries(limits[level] ?? {}) as Array<[BudgetKey, number | null]>) {
      if (limit === null || limit === undefined) continue;
      if (ask.unknown?.includes(key)) {
        out.push({ level, key, limit, used: sum(mine, key), asked: 0, why: `${level} ${key} limit ${n(limit)}: the cost of this run is not known, so the limit could not be held` });
        continue;
      }
      const asked = key === "concurrent" ? 1 : (ask.amounts[key] ?? 0);
      const used = sum(mine, key);
      if (!asked) {
        // Nobody can say how many tokens or minutes a model's run will use: it may start while there is some left.
        if (ask.model && CONSUMED.has(key) && used > 0 && used >= limit) out.push({ level, key, limit, used, asked, why: `${level} ${key}: ${n(used)} used of ${n(limit)}, nothing is left` });
        continue;
      }
      if (used + asked > limit + 1e-9) {
        out.push({ level, key, limit, used, asked, why: `${level} ${key}: ${n(used)} used or reserved of ${n(limit)}, ${n(asked)} asked for` });
        continue;
      }
      if (key === "concurrent" || key === "specialists" || key === "escalations") continue;
      // Shares kept back: each only from the work it is not for. Work that is neither leaves both alone.
      const fr = ask.frontier ? 0 : (policy.reserveFraction ?? 0);
      const di = ask.discovery ? 0 : (policy.discoveryFraction ?? 0);
      const kept = limit * (fr + di);
      const other = sum(mine.filter((e) => (!fr || !e.frontier) && (!di || !e.discovery)), key);
      if (kept > 0 && other + asked > limit - kept + 1e-9) out.push({ level: fr ? "frontier-reserve" : "discovery-reserve", key, limit: limit - kept, used: other, asked, why: `${level} ${key}: ${n(kept)} of ${n(limit)} is kept for ${[fr ? "frontier work" : "", di ? "discovery and bound research" : ""].filter(Boolean).join(" and ")}, and the rest has ${n(Math.max(0, limit - kept - other))} left` });
      const ex = policy.explorationFraction;
      if (ask.exploration && ex !== undefined) {
        const explored = sum(mine.filter((e) => e.exploration), key);
        if (explored + asked > limit * ex + 1e-9) out.push({ level: "exploration", key, limit: limit * ex, used: explored, asked, why: `${level} ${key}: exploration may use ${n(limit * ex)}, ${n(explored)} is used` });
      }
    }
  }
  const running = all.filter((e) => e.state === "running" && (ask.owner.campaign ? e.owner.campaign === ask.owner.campaign : e.owner.lane === ask.owner.lane));
  const cap = ask.model !== undefined ? policy.perModel?.[ask.model] : undefined;
  if (cap !== undefined && running.filter((e) => e.model === ask.model).length + 1 > cap) out.push({ level: "model", key: "concurrent", limit: cap, used: cap, asked: 1, why: `${cap} runs of ${ask.model} at a time, the most allowed` });
  if (policy.workers !== undefined && running.length + 1 > policy.workers) out.push({ level: "workers", key: "concurrent", limit: policy.workers, used: running.length, asked: 1, why: `${policy.workers} workers at a time, the most allowed` });
  return out;
}

const append = (dir: string, row: BudgetRow) => fs.appendFileSync(budgetFile(dir), `${JSON.stringify(row)}\n`);

/** Check and reserve in one step under the lock, so two runs starting together cannot both take the last of it. */
export function reserve(dir: string, ask: Ask, limits: Budgets, policy: Policy = {}): Refusal[] {
  return withLock(dir, () => {
    const no = check(entries(readRows(dir), new Date(ask.ts)), ask, limits, policy);
    if (!no.length) append(dir, { type: "reserve", id: ask.id, ts: ask.ts, owner: ask.owner, model: ask.model, ...(ask.frontier ? { frontier: true } : {}), ...(ask.discovery ? { discovery: true } : {}), ...(ask.exploration ? { exploration: true } : {}), amounts: ask.amounts, expiresAt: new Date(Date.parse(ask.ts) + (ask.ttlMin ?? 24 * 60) * 60_000).toISOString() });
    return no;
  });
}

/**
 * What the run used, in place of its reservation or of an earlier settle. `unknown`: parts that could not be read keep
 * their reserved amount. `running`: so far, of a run that goes on (a lane session).
 */
export function settle(dir: string, id: string, ts: string, amounts: Amounts, o: { unknown?: BudgetKey[]; running?: boolean } = {}): void {
  withLock(dir, () => append(dir, { type: "settle", id, ts, amounts, ...(o.unknown?.length ? { unknown: o.unknown } : {}), ...(o.running ? { running: true } : {}) }));
}

/** The run never started. */
export function release(dir: string, id: string, ts: string, why: string): void {
  withLock(dir, () => append(dir, { type: "release", id, ts, why }));
}

export interface Remaining {
  level: BudgetLevel;
  key: BudgetKey;
  limit: number;
  used: number;
  reserved: number;
  left: number;
}

/** What is left at every level with a limit, for an owner now. */
export function remaining(all: Entry[], owner: Owner, limits: Budgets, now: Date): Remaining[] {
  const day = now.toISOString().slice(0, 10);
  return BUDGET_LEVELS.flatMap((level) => {
    const mine = within(all, owner, level, day);
    return (Object.entries(limits[level] ?? {}) as Array<[BudgetKey, number | null]>).flatMap(([key, limit]) => {
      if (limit === null || limit === undefined) return [];
      const used = key === "concurrent" ? 0 : sum(mine.filter((e) => e.state === "settled"), key);
      const reserved = sum(mine.filter((e) => e.state !== "settled"), key);
      return [{ level, key, limit, used, reserved, left: Math.max(0, limit - used - reserved) }];
    });
  });
}
