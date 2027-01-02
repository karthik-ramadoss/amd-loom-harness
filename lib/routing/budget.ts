/**
 * Budgets by level with reservations (docs/routing.md "Budgets"). Every level that sets a limit applies, and an unset
 * one grants nothing. A run reserves its estimate before it starts, so that workers starting together cannot spend the
 * same remainder; while it runs, what it has not used of its reservation stays set aside, and when it ends, what it used
 * replaces it. A run that stopped reporting keeps its reservation: unknown spend is not free.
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
  | { type: "reserve"; id: string; ts: string; owner: Owner; model?: string; frontier?: boolean; discovery?: boolean; exploration?: boolean; optional?: boolean; amounts: Amounts; expiresAt: string }
  | { type: "settle"; id: string; ts: string; amounts: Amounts; unknown?: BudgetKey[]; running?: boolean }
  | { type: "release"; id: string; ts: string; why: string };

/** The state of one reservation after its later rows. */
export interface Entry {
  id: string;
  ts: string;
  /** When it was last heard of. */
  at: string;
  owner: Owner;
  model?: string;
  frontier: boolean;
  discovery: boolean;
  exploration: boolean;
  /** A review nobody requires. */
  optional?: boolean;
  reserved: Amounts;
  /** Charged so far; at the end also the reservation of a part that stayed unknown. */
  spent: Amounts;
  /** Still set aside for it: what it has not used of its reservation, until it ends. */
  held: Amounts;
  /** What counts against a limit: spent and held. */
  counts: Amounts;
  /** What was charged, by the UTC day it was charged on: a lane that runs for days counts on each. */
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

/** A run charged while it goes on counts as running this long after its last charge (a session that died no longer runs). */
const RUNNING_MS = 2 * 3_600_000;

const dayOf = (ts: string) => ts.slice(0, 10);

const keysOf = (...xs: Amounts[]) => [...new Set(xs.flatMap((x) => Object.keys(x)))] as Array<keyof Amounts>;
const plus = (a: Amounts, b: Amounts, sign = 1): Amounts => Object.fromEntries(keysOf(a, b).map((k) => [k, (a[k] ?? 0) + sign * (b[k] ?? 0)]));
/** What is left of `a` after `b`, never below nothing. */
const rest = (a: Amounts, b: Amounts): Amounts => Object.fromEntries(keysOf(a).flatMap((k) => (a[k]! > (b[k] ?? 0) ? [[k, a[k]! - (b[k] ?? 0)]] : [])));

export function entries(rows: BudgetRow[], now: Date): Entry[] {
  const by = new Map<string, Entry>();
  for (const r of rows) {
    if (r.type === "reserve") by.set(r.id, { id: r.id, ts: r.ts, owner: r.owner, model: r.model, frontier: !!r.frontier, discovery: !!r.discovery, exploration: !!r.exploration, ...(r.optional ? { optional: true } : {}), at: r.ts, reserved: r.amounts, spent: {}, held: r.amounts, counts: r.amounts, days: {}, state: Date.parse(r.expiresAt) <= now.getTime() ? "lapsed" : "running", unknown: [] });
    else if (r.type === "release") by.delete(r.id);
    else {
      const e = by.get(r.id);
      if (!e) continue;
      const spent: Amounts = { ...r.amounts };
      // Not known: while it runs its reservation is still held, at its end that is what it counts for; never less than before.
      for (const k of r.unknown ?? []) if (k !== "concurrent" && (e.spent[k] ?? e.reserved[k]) !== undefined) spent[k] = Math.max(e.spent[k] ?? 0, r.running ? 0 : (e.reserved[k] ?? 0));
      const held = r.running ? rest(e.reserved, spent) : {};
      // A charge says what was used so far: its day gets what is new.
      const day = plus(e.days[dayOf(r.ts)] ?? {}, plus(spent, e.spent, -1));
      by.set(r.id, { ...e, at: r.ts, spent, held, counts: plus(spent, held), days: { ...e.days, [dayOf(r.ts)]: day }, state: !r.running ? "settled" : now.getTime() - Date.parse(r.ts) < RUNNING_MS ? "running" : "lapsed", unknown: r.unknown ?? [], charged: true });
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
  /** A review nobody requires (lib/routing/selective.ts): a share of each limit is the most such reviews may use. */
  optional?: boolean;
  /** Minutes until an unreported reservation lapses. */
  ttlMin?: number;
  /** Keys whose cost is not known: a limit on one refuses the run, since it could not be held. */
  unknown?: BudgetKey[];
  /** The lane session that starts it: what is set aside for that session is for what it starts, too. */
  parent?: string;
}

export interface Policy {
  reserveFraction?: number;
  discoveryFraction?: number;
  explorationFraction?: number;
  optionalFraction?: number;
  /** preset concurrency.perModel and .workers. */
  perModel?: Record<string, number>;
  workers?: number;
}

export interface Refusal {
  level: BudgetLevel | "model" | "workers" | "frontier-reserve" | "discovery-reserve" | "exploration" | "optional-review";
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
  if (level === "day") {
    return all.filter((e) => o.project ? e.owner.project === o.project : e.owner.lane === o.lane).flatMap((e) => {
      // What is set aside is for the day the run is in; what it was charged stays on the day it was.
      const held = e.state === "running" || dayOf(e.at) === day ? e.held : {};
      return e.days[day] || e.state === "running" || held === e.held ? [{ ...e, spent: e.days[day] ?? {}, held, counts: plus(e.days[day] ?? {}, held) }] : [];
    });
  }
  const of = (x: Owner) => (level === "campaign" ? (x.campaign ?? `lane ${x.lane}`) : x[level]);
  return of(o) === undefined ? [] : all.filter((e) => of(e.owner) === of(o));
}

const sum = (es: Entry[], k: BudgetKey): number => (k === "concurrent" ? es.filter((e) => e.state === "running").length : es.reduce((a, e) => a + (e.counts[k] ?? 0), 0));

/** The shares of a limit kept from this run, and what the work outside them used or holds already. */
function shares(mine: Entry[], of: { frontier?: boolean; discovery?: boolean }, key: BudgetKey, limit: number, policy: Policy): { fr: number; di: number; kept: number; other: number } {
  const fr = of.frontier ? 0 : (policy.reserveFraction ?? 0);
  const di = of.discovery ? 0 : (policy.discoveryFraction ?? 0);
  return { fr, di, kept: limit * (fr + di), other: sum(mine.filter((e) => (!fr || !e.frontier) && (!di || !e.discovery)), key) };
}

/** The entries an ask is held against: what its own lane session still holds is not in its way. */
const against = (all: Entry[], ask: Ask, level: BudgetLevel): Entry[] => within(all, ask.owner, level, ask.ts.slice(0, 10)).map((e) => (e.id === ask.parent ? { ...e, held: {}, counts: e.spent } : e));

/**
 * What a lane session sets aside. Nobody knows what it will use, and it pauses by itself where its budget ends (see
 * `reached`), so it asks for its estimate but never for more than its own limits leave. Of a limit it shares it gets the
 * rest when that is less, but only while no other run holds a part of it: lanes that start together each need room for
 * all they are expected to use. Below `least` it is not worth starting, and the full estimate is refused.
 */
export function laneHold(all: Entry[], ask: Ask, limits: Budgets, policy: Policy, least: number): number {
  const full = ask.amounts.usd ?? 0;
  let usd = full;
  for (const level of BUDGET_LEVELS) {
    const limit = limits[level]?.usd;
    if (limit === null || limit === undefined) continue;
    const mine = against(all, ask, level);
    const { kept, other } = shares(mine, ask, "usd", limit, policy);
    const left = Math.min(limit - sum(mine, "usd"), limit - kept - (kept ? other : 0));
    const own = level === "assignment" || level === "hypothesis" || level === "lane";
    if (own || !mine.some((e) => e.state === "running" && (e.held.usd ?? 0) > 0)) usd = Math.min(usd, left);
  }
  return usd < Math.min(least, full) ? full : usd;
}

/** Why a run does not fit, or [] when it does. */
export function check(all: Entry[], ask: Ask, limits: Budgets, policy: Policy = {}): Refusal[] {
  const out: Refusal[] = [];
  const n = (x: number) => Number(x.toFixed(3)).toString();
  for (const level of BUDGET_LEVELS) {
    const mine = against(all, ask, level);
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
        else if (ask.optional && policy.optionalFraction !== undefined && CONSUMED.has(key)) {
          const share = limit * policy.optionalFraction, by = sum(mine.filter((e) => e.optional), key);
          if (by >= share && (by > 0 || !policy.optionalFraction)) out.push({ level: "optional-review", key, limit: share, used: by, asked, why: `${level} ${key}: reviews that nothing requires may use ${n(share)}, ${n(by)} is used` });
        }
        continue;
      }
      if (used + asked > limit + 1e-9) {
        out.push({ level, key, limit, used, asked, why: `${level} ${key}: ${n(used)} used or reserved of ${n(limit)}, ${n(asked)} asked for` });
        continue;
      }
      if (key === "concurrent" || key === "specialists" || key === "escalations") continue;
      // Shares kept back: each only from the work it is not for. Work that is neither leaves both alone.
      const { fr, di, kept, other } = shares(mine, ask, key, limit, policy);
      if (kept > 0 && other + asked > limit - kept + 1e-9) out.push({ level: fr ? "frontier-reserve" : "discovery-reserve", key, limit: limit - kept, used: other, asked, why: `${level} ${key}: ${n(kept)} of ${n(limit)} is kept for ${[fr ? "frontier work" : "", di ? "discovery and bound research" : ""].filter(Boolean).join(" and ")}, and the rest has ${n(Math.max(0, limit - kept - other))} left` });
      const most = (what: "exploration" | "optional-review", share: number | undefined, of: (e: Entry) => boolean | undefined, says: string) => {
        if (share === undefined) return;
        const used = sum(mine.filter(of), key);
        if (used + asked > limit * share + 1e-9) out.push({ level: what, key, limit: limit * share, used, asked, why: `${level} ${key}: ${says} may use ${n(limit * share)}, ${n(used)} is used` });
      };
      if (ask.exploration) most("exploration", policy.explorationFraction, (e) => e.exploration, "exploration");
      if (ask.optional) most("optional-review", policy.optionalFraction, (e) => e.optional, "reviews that nothing requires");
    }
  }
  const running = all.filter((e) => e.state === "running" && (ask.owner.campaign ? e.owner.campaign === ask.owner.campaign : e.owner.lane === ask.owner.lane));
  const cap = ask.model !== undefined ? policy.perModel?.[ask.model] : undefined;
  if (cap !== undefined && running.filter((e) => e.model === ask.model).length + 1 > cap) out.push({ level: "model", key: "concurrent", limit: cap, used: cap, asked: 1, why: `${cap} runs of ${ask.model} at a time, the most allowed` });
  if (policy.workers !== undefined && running.length + 1 > policy.workers) out.push({ level: "workers", key: "concurrent", limit: policy.workers, used: running.length, asked: 1, why: `${policy.workers} workers at a time, the most allowed` });
  return out;
}

/** What holding a run's budget writes down. */
export const reservation = (ask: Ask): BudgetRow => ({ type: "reserve", id: ask.id, ts: ask.ts, owner: ask.owner, model: ask.model, ...(ask.frontier ? { frontier: true } : {}), ...(ask.discovery ? { discovery: true } : {}), ...(ask.exploration ? { exploration: true } : {}), ...(ask.optional ? { optional: true } : {}), amounts: ask.amounts, expiresAt: new Date(Date.parse(ask.ts) + (ask.ttlMin ?? 24 * 60) * 60_000).toISOString() });

const append = (dir: string, row: BudgetRow) => fs.appendFileSync(budgetFile(dir), `${JSON.stringify(row)}\n`);

/** Check and reserve in one step under the lock, so two runs starting together cannot both take the last of it. */
export function reserve(dir: string, ask: Ask, limits: Budgets, policy: Policy = {}): Refusal[] {
  return withLock(dir, () => {
    const no = check(entries(readRows(dir), new Date(ask.ts)), ask, limits, policy);
    if (!no.length) append(dir, reservation(ask));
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

export interface Reached {
  level: BudgetLevel;
  key: BudgetKey;
  /** What it may use with the others: the limit, less the shares kept from it. */
  limit: number;
  used: number;
  /** Only its own share is used up: this much is kept for frontier work and discovery. */
  kept?: number;
}

/**
 * The limit a running lane session has come to, if any: what it used, with what the others used or hold. What is still
 * set aside for itself is not use. `part`: of the limit, for a word of warning before the end.
 */
export function reached(all: Entry[], id: string, limits: Budgets, policy: Policy, now: Date, part = 1): Reached | undefined {
  const me = all.find((e) => e.id === id);
  if (!me) return undefined;
  for (const level of BUDGET_LEVELS) {
    const mine = within(all, me.owner, level, now.toISOString().slice(0, 10)).map((e) => (e.id === id ? { ...e, held: {}, counts: e.spent } : e));
    for (const [key, limit] of Object.entries(limits[level] ?? {}) as Array<[BudgetKey, number | null]>) {
      if (limit === null || limit === undefined || !CONSUMED.has(key)) continue;
      const used = sum(mine, key);
      if (used >= limit * part - 1e-9) return { level, key, limit, used };
      const { kept, other } = shares(mine, me, key, limit, policy);
      if (kept > 0 && other >= (limit - kept) * part - 1e-9) return { level, key, limit: limit - kept, used: other, kept };
    }
  }
  return undefined;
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
      const reserved = key === "concurrent" ? sum(mine, key) : mine.reduce((a, e) => a + (e.held[key] ?? 0), 0);
      const used = key === "concurrent" ? 0 : sum(mine, key) - reserved;
      return [{ level, key, limit, used, reserved, left: Math.max(0, limit - used - reserved) }];
    });
  });
}
