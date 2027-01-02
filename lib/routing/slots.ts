/**
 * The harness's own model runs under a preset (docs/routing.md "Slots"): a companion, a research round, an orchestrator
 * wake-up, a scout's question, the knowledge judge, the release notes. Each asks here which model it runs on, and its
 * budget is held before it starts and settled with what it used. Without a preset every function here answers undefined
 * (or runs the command as it is) and the slot keeps its own setting. A refused run does not start and says why: no slot
 * falls back to its old setting, which would spend outside the budget in silence.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { deviceKey } from "../calibrate.ts";
import { sdkVersion } from "../conditions.ts";
import { HARNESS_ROOT, type LoomConfig } from "../config.ts";
import { priceTable } from "../cost.ts";
import type { Runner } from "../exec.ts";
import { workspaceTag } from "../lockroot.ts";
import { type SessionRoots, sessionTurns } from "../session-usage.ts";
import { readState } from "../state.ts";
import { policyState } from "./adaptive.ts";
import type { Decision, Request } from "./decide.ts";
import type { Cost, Tokens } from "./economics.ts";
import { type Probe, type Route, RouteError, inState, resolveRoute, routingContext, runtimeFromEnv } from "./resolve.ts";
import { type RunDeps, type Used, cancel, finish, laneState, route } from "./run.ts";
import type { Backend, Registry } from "./schema.ts";
import { readDecisionRows } from "./store.ts";

/** What a slot's command needs of its route. */
export interface SlotModel {
  backend: Backend;
  /** As its CLI takes it (pi: provider/id). */
  model: string;
  /** "" when the model's name carries it. */
  effort: string;
  /** The effort whatever way it is passed: it decides how long a run may take. */
  level: string;
  bin: string;
  args: string[];
}

/** A decided run: kept with a background job's request, so that whoever ends it can settle it. */
export interface SlotRun extends SlotModel {
  decision: Decision;
}

export class SlotRefused extends Error {
  readonly decision: Decision;
  constructor(d: Decision) {
    super(`not started (routing, ${d.preset}${d.state ? `, ${d.state}` : ""}): ${d.reasons.join("; ")}. Decision ${d.id}: loom-pi routing show ${d.id}`);
    this.decision = d;
  }
}

/** Injected in tests. */
export interface SlotIo {
  env?: NodeJS.ProcessEnv;
  home?: string;
  probe?: Probe;
  budgetDir?: string;
  piPrices?: RunDeps["piPrices"];
  trace?: RunDeps["trace"];
  now?: () => Date;
  newId?: () => string;
  roots?: SessionRoots;
  world?: string;
}

export interface SlotRouting {
  d: RunDeps;
  lane: string;
  project: string;
  /** The lane session's own decision: what its companions' runs belong to. */
  parent?: string;
}

/** What a lane's conclusions were reached with; another SDK or machine opens them again. */
export const worldOf = (cfg: Pick<LoomConfig, "venv">): string => deviceKey(sdkVersion(cfg.venv));

/** $LOOM_ROUTING_RUN: the decision a lane session runs under (scripts/launch.mjs). */
export const RUN_ENV = "LOOM_ROUTING_RUN";

/** A workspace's routing for the runs of its slots, or undefined when no preset is selected. */
export function slotRouting(cfg: LoomConfig, io: SlotIo = {}): SlotRouting | undefined {
  const env = io.env ?? process.env;
  // The lane's own role, state and task are not its slots'.
  const { role: _r, state: _s, coverage: _c, ...runtime } = runtimeFromEnv(env);
  const ctx = routingContext({ root: HARNESS_ROOT, project: cfg.routing, runtime, env, home: io.home, probe: io.probe });
  if (!ctx) return undefined;
  return {
    d: { ctx, stateDir: cfg.stateDir, budgetDir: io.budgetDir, piPrices: io.piPrices ?? priceTable(), trace: io.trace, now: io.now, newId: io.newId, world: io.world ?? worldOf(cfg) },
    lane: workspaceTag(cfg.workspace),
    project: path.basename(path.dirname(path.resolve(cfg.workspace))),
    ...(env[RUN_ENV] ? { parent: env[RUN_ENV] } : {}),
  };
}

const modelOf = (r: Route): SlotModel => ({ backend: r.backend, model: r.cliModel, effort: r.effortPassed ? r.effort : "", level: r.effort, bin: r.bin, args: r.args });

/** The registry's name of a model that a setting names by its id ("gw/gpt-x", "claude-x[1m]"). */
function aliasOf(reg: Registry, id: string | undefined): string | undefined {
  const plain = (x: string) => x.toLowerCase().replace(/\[[^\]]*\]$/, "").split("/").at(-1);
  return id ? Object.entries(reg.models).find(([k, m]) => k === id || Object.values(m.backends ?? {}).some((b) => b?.model && plain(b.model) === plain(id)))?.[0] : undefined;
}

/**
 * Who wrote what a review would read: every model the lane and its implementer ran on since the champion was kept, and
 * those whose model is set by hand, when the registry knows it.
 */
export function authors(cfg: LoomConfig, s: SlotRouting): string[] {
  const rows = readDecisionRows(cfg.stateDir);
  const state = readState(cfg.stateDir);
  const never = new Set(rows.flatMap((r) => (r.type === "outcome" && r.text?.startsWith("did not start") ? [r.id] : [])));
  const ran = (slot: string) => rows.flatMap((r) => (r.type === "decision" && r.action === "run" && r.slot === slot && !never.has(r.id) ? [r as Decision] : []));
  // The run that was going on when the champion was kept went on after it.
  const since = (ds: Decision[]) => ds.slice(Math.max(0, ds.findLastIndex((d) => d.ts < (state.champion?.ts ?? "")))).map((d) => d.model);
  const lane = ran("lane");
  const hand: Array<string | undefined> = [];
  if (s.parent ? !lane.some((d) => d.id === s.parent) : !lane.length) {
    const args = state.launch?.launcherArgs ?? [];
    const cli = (args.includes("--cli") ? args[args.indexOf("--cli") + 1] : cfg.agents.cli) as "pi" | "claude" | "agy" | "codex";
    hand.push(state.launch?.model ?? (cli === "pi" ? cfg.piModel : cfg.agents[cli]?.model));
  }
  try {
    // Set with /companion, it keeps its model under a preset (extensions/companion.ts).
    hand.push(JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "companions.json"), "utf-8")).implementer?.model);
  } catch {
    // none is
  }
  return [...new Set([...since(lane), ...since(ran("companion:implementer")), ...hand.map((id) => aliasOf(s.d.ctx.registry, id))].filter((m): m is string => !!m))];
}

const asked = (cfg: LoomConfig, s: SlotRouting, q: SlotAsk): Omit<Request, "id" | "ts"> => {
  const role = q.role ?? s.d.ctx.roles.slots[q.slot];
  return { ...q, lane: s.lane, project: s.project, ...(s.parent ? { parent: s.parent } : {}), ...(s.d.ctx.roles.roles[role]?.review ? { author: authors(cfg, s) } : {}) };
};

/** `role`: another than the slot's own (loom_handoff). */
export type SlotAsk = { slot: string } & Pick<Request, "task" | "role" | "approach" | "changed" | "leverage" | "escalate" | "coverage" | "needs" | "family" | "seat" | "kind" | "review">;

/** The model a slot would run on now, without deciding anything: for a cached answer's identity and for lists. */
export function slotModel(cfg: LoomConfig, slot: string, io: SlotIo = {}, as?: string): SlotModel | undefined {
  const s = slotRouting(cfg, io);
  const role = s?.d.ctx.roles.slots[slot] && (as ?? s.d.ctx.roles.slots[slot]);
  if (!s || !role) return undefined;
  const scope = laneState(s.d, s.lane)?.scope;
  const review = s.d.ctx.roles.roles[role].review;
  const state = review && scope?.state !== "discover" ? "validate" : scope && policyState(scope);
  try {
    return modelOf(resolveRoute(state ? inState(s.d.ctx, state) : s.d.ctx, { role, slot, exclude: review ? [...authors(cfg, s), ...(scope?.state === "validate" && scope.author ? [scope.author] : [])] : [] }));
  } catch (e) {
    if (e instanceof RouteError) return undefined; // the decision itself says it, when the slot runs
    throw e;
  }
}

/** Decide a slot's run and hold its budget; undefined when it is not routed. Throws SlotRefused. */
export function openSlot(cfg: LoomConfig, q: SlotAsk, io: SlotIo = {}): SlotRun | undefined {
  const s = slotRouting(cfg, io);
  // A companion of the workspace's own has no slot in the catalog.
  if (!s || !s.d.ctx.roles.slots[q.slot]) return undefined;
  const decision = route(s.d, asked(cfg, s, q));
  if (decision.action !== "run" || !decision.route) throw new SlotRefused(decision);
  return { ...modelOf(decision.route), decision };
}

/** A decided run that was not needed (a cached answer) or never started. */
export function dropSlot(cfg: LoomConfig, r: SlotRun, why: string, io: SlotIo = {}): void {
  const s = slotRouting(cfg, io);
  if (s) cancel(s.d, r.decision, why);
}

/** The requests in a run's own pi session folder. */
export function piRequests(dir: string): Tokens[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }
  return files.flatMap((f) =>
    fs.readFileSync(path.join(dir, f), "utf-8").split("\n").flatMap((l) => {
      if (!l.includes('"usage"')) return [];
      try {
        const m = JSON.parse(l).message;
        const u = m?.role === "assistant" ? m.usage : undefined;
        return u ? [{ input: u.input ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0, output: u.output ?? 0 }] : [];
      } catch {
        return [];
      }
    }),
  );
}

/** Claude Code's answer and use from `--output-format json`; undefined when the output is not that. */
export function claudeResult(stdout: string): { text: string; cost?: Cost; tokens?: Tokens } | undefined {
  let j: any;
  try {
    j = JSON.parse(stdout.trim());
  } catch {
    return undefined;
  }
  const r = Array.isArray(j) ? j.findLast((x) => x?.type === "result") : j;
  if (r?.type !== "result") return undefined;
  const u = r.usage;
  return {
    text: typeof r.result === "string" ? r.result : "",
    ...(typeof r.total_cost_usd === "number" ? { cost: { usd: r.total_cost_usd, kind: "estimated" as const, source: "Claude Code's own figure" } } : {}),
    ...(u ? { tokens: { input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 } } : {}),
  };
}

export interface Spec {
  cmd: string;
  args: string[];
  env?: Record<string, string>;
}

/** Where a routed pi run keeps its session, for its use. */
export const slotSessionDir = (cfg: LoomConfig, r: SlotRun) => path.join(cfg.stateDir, "routing", "sessions", r.decision.id);

/** A slot's command on its route: the route's binary and arguments, and its use on record. */
export function metered(spec: Spec, r: SlotModel, sessionDir: string): Spec {
  const args = spec.args.flatMap((a) => (r.backend === "pi" && a === "--no-session" ? ["--session-dir", sessionDir] : [a]));
  const at = args.indexOf("--output-format");
  if (r.backend === "claude" && at >= 0) args[at + 1] = "json";
  return { ...spec, cmd: r.bin, args: r.backend === "claude" ? [...args, ...r.args] : args };
}

/**
 * What a run used. pi: its session folder. Claude Code: its JSON answer. agy and Codex keep a session of their own: the
 * one of this folder that began after the run did; when several did, whose is whose is not known, and the use stays
 * unknown (the budget keeps what was set aside).
 */
export async function usedBy(cfg: LoomConfig, r: SlotRun, o: { startedMs: number; sessionDir?: string; claude?: ReturnType<typeof claudeResult> }, io: SlotIo = {}): Promise<Pick<Used, "requests" | "cost">> {
  if (r.backend === "claude") return { ...(o.claude?.tokens ? { requests: [o.claude.tokens] } : {}), ...(o.claude?.cost ? { cost: o.claude.cost } : {}) };
  if (r.backend === "pi") {
    const requests = o.sessionDir ? piRequests(o.sessionDir) : [];
    return requests.length ? { requests } : {};
  }
  const turns = await sessionTurns(cfg.workspace, { cli: r.backend, sinceMs: o.startedMs }, io.roots).catch(() => []);
  if (new Set(turns.filter((t) => !t.subagent).map((t) => t.session)).size !== 1) return {};
  return { requests: turns.map((t) => ({ input: t.input, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, output: t.output })) };
}

/** The end of a slot's run. Whether it was useful is for the records to say, never for the run. */
export function closeSlot(cfg: LoomConfig, r: SlotRun, u: Used, io: SlotIo = {}): void {
  const s = slotRouting(cfg, io);
  if (s) finish(s.d, r.decision, { experiments: 0, gpuMinutes: 0, ...u });
}

/** One text-in, text-out command of a slot: `build` makes it from the route, or from the slot's own setting without one. */
export async function runSlot(cfg: LoomConfig, run: Runner, q: SlotAsk, build: (m: SlotModel | undefined) => Spec, opts: { input: string; timeoutMs: number; cwd?: string }, io: SlotIo = {}): Promise<Awaited<ReturnType<Runner>>> {
  const r = openSlot(cfg, q, io);
  if (!r) {
    const spec = build(undefined);
    return run(spec.cmd, spec.args, { ...opts, env: spec.env });
  }
  const startedMs = (io.now?.() ?? new Date()).getTime();
  const sessionDir = slotSessionDir(cfg, r);
  let out: Awaited<ReturnType<Runner>>;
  try {
    const spec = metered(build(r), r, sessionDir);
    out = await run(spec.cmd, spec.args, { ...opts, env: spec.env });
  } catch (e) {
    dropSlot(cfg, r, (e as Error).message, io);
    throw e;
  }
  const claude = r.backend === "claude" ? claudeResult(out.stdout) : undefined;
  const ok = out.code === 0 && !out.timedOut;
  closeSlot(cfg, r, { ...(await usedBy(cfg, r, { startedMs, sessionDir, claude }, io)), wallMinutes: ((io.now?.() ?? new Date()).getTime() - startedMs) / 60_000, result: ok ? "unknown" : "failed", ...(ok ? {} : { text: out.timedOut ? "timed out" : `exit ${out.code}` }) }, io);
  return claude ? { ...out, stdout: claude.text } : out;
}
