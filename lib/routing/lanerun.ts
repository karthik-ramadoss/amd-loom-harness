/**
 * A lane session's own run (docs/routing.md "Lanes"): decided when the launcher starts it, charged while it goes on, and
 * held when its budget is spent. A session lasts for hours, so its use is settled again and again from what its CLI
 * recorded; the last settle, at its end, is the run's outcome. Nothing here stops a model in the middle of a turn: a
 * spent budget is the harness's own pause (lib/pause.ts), which lets the agent checkpoint and keeps everything.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "../config.ts";
import { Ledger } from "../ledger.ts";
import { readGpuUse } from "../rdna/gpu-use.ts";
import { type SessionCli, type SessionFilter, type SessionRoots, defaultSessionRoots, sessionTurns } from "../session-usage.ts";
import { type Transition, resting, scopeKey } from "./adaptive.ts";
import { type Amounts, type Reached, entries, reached, readRows, routingDir, settle } from "./budget.ts";
import { openOpportunities, readCampaign } from "./campaign.ts";
import { type Decision, budgetPolicy } from "./decide.ts";
import { type Tokens, costOf } from "./economics.ts";
import { nextSteps } from "./report.ts";
import type { BudgetKey, Coverage } from "./schema.ts";
import { type SlotIo, type SlotRouting, SlotRefused, slotRouting } from "./slots.ts";
import { cancel, finish, laneState, pastDeadline, preview, prices, route, startsOf } from "./run.ts";
import { type StoreRow, appendRow, overrideFor, readDecisionRows, storeDir } from "./store.ts";

/** What a lane session is: its CLI and that CLI's ids for it (a cleared or resumed session gets another). */
export interface LaneSession {
  cli: SessionCli;
  ids: string[];
  /** The process that charges it: gone, and so is the session. */
  pid?: number;
}

/** `override`: the operator lets this session, and what it starts, go past the budgets. */
export interface LaneStart {
  role: string;
  coverage?: Coverage;
  override?: { reason?: string };
}

const laneAsk = (s: SlotRouting, o: LaneStart) => ({ lane: s.lane, project: s.project, slot: "lane", role: o.role, ...(o.coverage ? { coverage: o.coverage } : {}), task: `lane session: ${o.role}`, fixed: true });

/** Bring a lane's state up to date before its route is resolved from it. */
export function syncLane(cfg: LoomConfig, io: SlotIo = {}): void {
  const s = slotRouting(cfg, io);
  if (s) laneState(s.d, s.lane);
}

/** Why a lane may not start now, or undefined: asked before a pane is opened for it. Nothing is held. */
export function laneRefusal(cfg: LoomConfig, o: LaneStart, io: SlotIo = {}): string | undefined {
  const s = slotRouting(cfg, io);
  const d = s && preview(s.d, { ...laneAsk(s, o), ...(o.override ? { override: { run: "preview", ...o.override } } : {}) });
  return d && d.action !== "run" ? d.reasons.join("; ") : undefined;
}

/** Decide a lane's start and hold its budget. Throws SlotRefused; undefined when the workspace is not routed. */
export function startLane(cfg: LoomConfig, o: LaneStart & { model: string }, io: SlotIo = {}): Decision | undefined {
  const s = slotRouting(cfg, io);
  if (!s) return undefined;
  const id = o.override ? giveOverride(cfg, { reason: o.override.reason }, io) : undefined;
  const d = route(s.d, { ...laneAsk(s, o), ...(id ? { id, override: { run: id, ...o.override } } : {}) });
  if (d.action !== "run") throw new SlotRefused(d);
  if (d.model !== o.model) {
    cancel(s.d, d, `the launcher had chosen ${o.model}`);
    throw new Error(`the lane's routing changed while it was starting (${o.model}, now ${d.model}): start it again`);
  }
  return d;
}

/**
 * The operator's override: given to a run that is going on (`id`), or to one about to start, whose id it returns. It
 * lasts as long as that run.
 */
export function giveOverride(cfg: Pick<LoomConfig, "stateDir">, o: { id?: string; reason?: string; off?: boolean }, io: SlotIo = {}): string {
  const now = io.now?.() ?? new Date();
  const id = o.id ?? io.newId?.() ?? `r${now.getTime().toString(36)}-${process.pid.toString(36)}`;
  appendRow(cfg.stateDir, { type: "override", id, ts: now.toISOString(), by: "user", ...(o.reason ? { reason: o.reason } : {}), ...(o.off ? { off: true } : {}) });
  return id;
}

/** A lane's session: its last start. */
export const lastLaneRun = (rows: StoreRow[]): Decision | undefined => rows.findLast((r) => r.type === "decision" && r.slot === "lane" && r.action === "run") as Decision | undefined;

/** Where the lane's CLI keeps its sessions. A headless task's are beside its state, one per restart: all are the run's. */
function rootsOf(cfg: LoomConfig, io: SlotIo): SessionRoots {
  const env = io.env ?? process.env;
  const pi = env.LOOM_DISTRO_HEADLESS ? path.join(cfg.stateDir, "sessions") : env.PI_CODING_AGENT_DIR ? path.join(env.PI_CODING_AGENT_DIR, "sessions") : undefined;
  return io.roots ?? { ...defaultSessionRoots(io.home, env), ...(pi ? { piSessionsDir: pi } : {}) };
}

/**
 * All sessions a lane's run has had: a new, resumed or cleared one gets another id, and whoever charges next knows only
 * its own. Kept on disk, so that the run's use stays the sum of them.
 */
function allSessions(stateDir: string, id: string, now: LaneSession | undefined): LaneSession | undefined {
  const file = path.join(storeDir(stateDir), "lanes", `${id}.json`);
  let was: LaneSession | undefined;
  try {
    was = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    // its first session
  }
  if (!now) return was;
  const all = { cli: now.cli, ids: [...new Set([...(was?.ids ?? []), ...now.ids])], pid: process.pid };
  if (all.ids.length !== was?.ids.length || all.pid !== was?.pid) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(all));
  }
  return all;
}

/** What the session used since its decision: a resumed session's earlier requests belong to an earlier one. */
async function laneUse(cfg: LoomConfig, d: Decision, ses: LaneSession | undefined, now: Date, io: SlotIo): Promise<{ requests?: Tokens[]; wallMinutes: number; experiments: number; gpuMinutes: number }> {
  const since = Date.parse(d.ts);
  const headless = !!(io.env ?? process.env).LOOM_DISTRO_HEADLESS;
  const roots = rootsOf(cfg, io);
  // A session that never said its id: all this folder had since then.
  const filters: SessionFilter[] = headless ? [{ cli: "pi", sinceMs: since }] : ses && !ses.ids.length ? [{ cli: ses.cli, sinceMs: since }] : (ses?.ids ?? []).map((session) => ({ cli: ses!.cli, session }));
  const turns = (await Promise.all(filters.map((f) => sessionTurns(cfg.workspace, f, roots).catch(() => [])))).flat().filter((t) => t.tsMs >= since);
  const gpu = readGpuUse({ locks: [cfg.stateDir], since: d.ts }).total;
  return {
    ...(turns.length ? { requests: turns.map((t) => ({ input: t.input, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, output: t.output })) } : {}),
    wallMinutes: Math.max(0, now.getTime() - since) / 60_000,
    experiments: new Ledger(cfg.ledgerPath).query({ kind: "variant" }).filter((r) => Date.parse(r.ts) >= since).length,
    gpuMinutes: (gpu.exactHeldS + gpu.boundedHeldS) / 60,
  };
}

const decisionOf = (cfg: LoomConfig, id: string): Decision | undefined => readDecisionRows(cfg.stateDir).flatMap((r) => (r.type === "decision" ? [r as Decision] : [])).findLast((x) => x.id === id);

/** A budget of which this much is used is worth a word, while the session can still act on it. */
const NEARLY = 0.8;

const reachedText = (r: Reached) => `${r.level} ${r.key}: ${Number(r.used.toFixed(2))} of ${Number(r.limit.toFixed(2))} used${r.kept ? `; ${Number(r.kept.toFixed(2))} more is kept for frontier work and discovery` : ""}`;

/**
 * Lane runs whose session died without saying so (killed, a crash, a reboot) are ended with what their CLI recorded, so
 * that they hold no budget. Asked when the lane starts again. Returns their ids.
 */
export async function endDead(cfg: LoomConfig, io: SlotIo = {}, alive: (pid: number) => boolean = pidAlive): Promise<string[]> {
  const s = slotRouting(cfg, io);
  if (!s) return [];
  const now = io.now?.() ?? new Date();
  const open = new Map(entries(readRows(io.budgetDir ?? routingDir(io.env, io.home)), now).filter((e) => e.state !== "settled").map((e) => [e.id, e]));
  const out: string[] = [];
  for (const d of readDecisionRows(cfg.stateDir).flatMap((r) => (r.type === "decision" && r.slot === "lane" && r.action === "run" && open.has(r.id) ? [r as Decision] : []))) {
    const e = open.get(d.id)!;
    const ses = allSessions(cfg.stateDir, d.id, undefined);
    // Without a session on record it may only be starting.
    if (ses?.pid !== undefined ? alive(ses.pid) && e.state === "running" : e.state === "running" && now.getTime() - Date.parse(e.at) < STARTING_MS) continue;
    const use = await laneUse(cfg, d, ses ?? { cli: d.backend as SessionCli, ids: [] }, new Date(e.at), io);
    if (!use.requests && !e.charged) cancel(s.d, d, "its session ended before its first request");
    else finish(s.d, d, { ...use, ...(use.requests || e.spent.usd === undefined ? {} : { cost: { usd: e.spent.usd, kind: "estimated" } }), result: "unknown", text: "its session ended without saying so" });
    out.push(d.id);
  }
  return out;
}

const STARTING_MS = 10 * 60_000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface Charge {
  /** The budget that is spent, in words; the caller pauses the lane. */
  spent?: string;
  /** The one that is nearly spent. */
  nearly?: string;
  /** What the lane's state did since the last look, whoever's record moved it. */
  transitions: Transition[];
  /** Where the next look goes on (`seen`). */
  seen: number;
  /** What to do next in the state it is in, for the message that goes with a transition. */
  next: string[];
}

/**
 * Charge a lane session with what it used so far; `final`: the session ends. Without a decision of its own (a lane started
 * without a role) only its state is brought up to date. `seen`: what the last look returned, so that a move somebody
 * else's run caused is told as well.
 */
export async function chargeLane(cfg: LoomConfig, o: { id?: string; session?: LaneSession; final?: boolean; seen?: number }, io: SlotIo = {}): Promise<Charge | undefined> {
  const s = slotRouting(cfg, io);
  if (!s) return undefined;
  const now = io.now?.() ?? new Date();
  const ts = now.toISOString();
  const dir = io.budgetDir ?? routingDir(io.env, io.home);
  const d = o.id ? decisionOf(cfg, o.id) : undefined;
  const rows = readDecisionRows(cfg.stateDir);
  const held = d?.action === "run" && !overrideFor(rows, d.id);
  let spent: string | undefined;
  let nearly: string | undefined;
  let shareOnly = false;
  if (d?.action === "run") {
    const use = await laneUse(cfg, d, allSessions(cfg.stateDir, d.id, o.session), now, io);
    if (o.final) finish(s.d, d, { ...use, result: "unknown" });
    else {
      const cost = use.requests ? costOf(prices(s.d)(d.model!), use.requests) : undefined;
      const sum = (k: keyof Tokens) => use.requests!.reduce((a, t) => a + (t[k] ?? 0), 0);
      const usd = cost?.usd ?? undefined;
      const amounts: Amounts = { ...(usd !== undefined ? { usd } : {}), ...(use.requests ? { inputTokens: sum("input") + sum("cacheRead") + sum("cacheWrite"), outputTokens: sum("output") } : {}), wallMinutes: use.wallMinutes, experiments: use.experiments, gpuMinutes: use.gpuMinutes, ...startsOf(s.d.ctx, d) };
      // What was charged stays charged: a session file that is gone gives nothing back.
      const before = entries(readRows(dir), now).find((e) => e.id === d.id);
      for (const [k, v] of Object.entries(before?.spent ?? {}) as Array<[keyof Amounts, number]>) if (v > (amounts[k] ?? 0)) amounts[k] = v;
      settle(dir, d.id, ts, amounts, { ...(amounts.usd === undefined ? { unknown: ["usd"] as BudgetKey[] } : {}), running: true });
    }
    const bp = budgetPolicy(s.d.ctx);
    const at = (part?: number) => (held ? reached(entries(readRows(dir), now), d.id, bp.limits, bp.policy, now, part) : undefined);
    const r = at();
    // Its own share is used up, and the budget is not: the session pauses, and the lane's search may go on in discovery.
    shareOnly = !!r?.kept;
    if (r) spent = reachedText(r);
    else if (!o.final) nearly = ((x) => x && reachedText(x))(at(NEARLY));
  }
  let step = laneState(s.d, s.lane);
  if (held) spent ??= pastDeadline(s.d.ctx, { scope: step?.scope, past: rows.flatMap((r) => (r.type === "decision" ? [r as Decision] : [])), lane: s.lane, ts });
  if (spent && !shareOnly && step && !resting(step.scope.state)) step = laneState(s.d, s.lane, undefined, [{ id: `paused:${d!.id}:${ts}`, ts, kind: "paused", by: "harness", cause: `budget: ${spent}`, text: `budget: ${spent}` }]);
  const after = readDecisionRows(cfg.stateDir);
  const moved = after.slice(o.seen ?? rows.length).flatMap((r) => (r.type === "transition" && r.scope === scopeKey(s.lane) ? [r as Transition] : []));
  return { ...(spent ? { spent } : {}), ...(nearly ? { nearly } : {}), transitions: moved, seen: after.length, next: step ? nextSteps(step.scope, false, openOpportunities(readCampaign(cfg.stateDir)).length) : [] };
}

/** Where a session starts to look for moves of its lane's state. */
export const seenNow = (stateDir: string): number => readDecisionRows(stateDir).length;

/** A lane whose CLI ended without one request on record never ran: what was held for it is given back. */
export async function abandonLane(cfg: LoomConfig, id: string | undefined, cli: SessionCli, io: SlotIo = {}): Promise<boolean> {
  const s = slotRouting(cfg, io);
  const d = id ? decisionOf(cfg, id) : undefined;
  const now = io.now?.() ?? new Date();
  const e = d && entries(readRows(io.budgetDir ?? routingDir(io.env, io.home)), now).find((x) => x.id === d.id);
  if (!s || !d || !e || e.charged) return false;
  const turns = await sessionTurns(cfg.workspace, { cli, sinceMs: Date.parse(d.ts) }, rootsOf(cfg, io)).catch(() => undefined);
  if (!turns || turns.length) return false;
  cancel(s.d, d, `${cli} ended before its first request`);
  return true;
}

/** The message a lane gets when its state moved. Nothing for a rest: the pause or the operator says that. */
export function transitionText(c: Charge): string | undefined {
  const t = c.transitions.at(-1);
  if (!t || resting(t.to)) return undefined;
  return [`Routing: ${t.from} -> ${t.to}: ${t.reason}.`, ...c.next.map((n) => `- ${n}`), "Hand one bounded question to the model this state calls for with loom_handoff; record what it established with loom-pi routing evidence or handback."].join("\n");
}
