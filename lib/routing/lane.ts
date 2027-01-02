/**
 * A routed lane or pane (docs/routing.md): the route of its role decides its CLI, model and effort. Used by the launcher
 * (`loom-pi DIR --preset P --role R`) and by `loom-pi pane new`. Without a preset, or without a role for a lane, nothing
 * here applies and the workspace's own settings (piModel, agents) start it as before.
 */

import * as path from "node:path";
import type { AgentsCfg } from "../host/agentscfg.ts";
import { scopeKey } from "./adaptive.ts";
import { deadlineAt } from "./campaign.ts";
import { type Probe, type Route, type RoutingContext, type RuntimeRouting, inState, parseRoleModel, resolveRoute, routingContext, runtimeFromEnv } from "./resolve.ts";
import { type Backend, type BudgetKey, type Coverage, POLICY_STATES, PREFERENCES, type PolicyState, type Preference } from "./schema.ts";

/** A probe from injected file access, for the launcher's pure plan (scripts/launch.mjs plan). */
export function probeFrom(o: { env: NodeJS.ProcessEnv; home: string; exists: (f: string) => boolean; read: (f: string) => string }): Probe {
  return {
    which: (bin) => (bin.includes("/") ? (o.exists(bin) ? bin : undefined) : (o.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, bin)).find((p) => o.exists(p))),
    piModels: () => {
      try {
        const d = JSON.parse(o.read(path.join(o.env.PI_CODING_AGENT_DIR ?? path.join(o.home, ".pi", "agent"), "models.json")));
        return Object.entries<any>(d.providers ?? {}).flatMap(([provider, p]) => (p.models ?? []).map((m: any) => ({ provider, id: String(m.id) })));
      } catch {
        return [];
      }
    },
    exists: o.exists,
    codexHome: o.env.CODEX_HOME || path.join(o.home, ".codex"),
  };
}

/** The command line's routing over what a parent passed in $LOOM_ROUTING. */
export function runtimeRouting(flags: RuntimeRouting | undefined, env: NodeJS.ProcessEnv): RuntimeRouting {
  const inherited = runtimeFromEnv(env);
  const f = flags ?? {};
  return {
    ...inherited,
    ...(f.preset ? { preset: f.preset } : {}),
    ...(f.role ? { role: f.role } : {}),
    ...(f.coverage ? { coverage: f.coverage } : {}),
    ...(f.preference ? { preference: f.preference } : {}),
    ...(f.campaign ? { campaign: f.campaign } : {}),
    ...(f.deadline ? { deadline: f.deadline } : {}),
    ...(f.checkpoints ? { checkpoints: f.checkpoints } : {}),
    // A child's own budget narrows what it inherits key by key; it never replaces it with a larger one.
    ...(f.budgets || inherited.budgets ? { budgets: narrower(inherited.budgets, f.budgets) } : {}),
    roles: { ...(inherited.roles ?? {}), ...(f.roles ?? {}) },
  };
}

export interface LaneRouting {
  ctx: RoutingContext;
  route: Route;
  runtime: RuntimeRouting;
  /** What the lane's own processes inherit: $LOOM_ROUTING. */
  env: Record<string, string>;
}

/**
 * The route of a lane (its role: --role, else routing.role) or of a plain pane (role overseer). `cli`: an explicit
 * --cli, taken as the role's CLI. Undefined when no preset is selected, or a lane has no role.
 */
export function laneRouting(o: { root: string; rawCfg: any; flags?: RuntimeRouting; cli?: Backend; pane?: boolean; stateDir?: string; lane?: string; env: NodeJS.ProcessEnv; home: string; exists: (f: string) => boolean; read: (f: string) => string; list?: (d: string) => string[] }): LaneRouting | undefined {
  const runtime = runtimeRouting(o.flags, o.env);
  const project = o.rawCfg?.routing ?? {};
  const role = runtime.role ?? project.role;
  const ctx = routingContext({ root: o.root, project, runtime, env: o.env, home: o.home, read: o.read, exists: o.exists, list: o.list, probe: probeFrom(o) });
  if (!ctx || !role) return undefined;
  if (o.pane && ctx.roles.roles[role]?.kind !== "pane") throw new Error(`--role ${role} is not a pane's role: a plain pane plays ${Object.entries(ctx.roles.roles).filter(([, r]) => r.kind === "pane").map(([k]) => k).join(", ")}; start a lane for ${role}`);
  // Under an adaptive preset a lane starts in the state it is in (triage when it has none).
  if (ctx.adaptive && !o.pane && o.stateDir) runtime.state = laneStateOf(o, o.lane ?? path.basename(path.dirname(o.stateDir)));
  if (o.cli) runtime.roles = { ...runtime.roles, [role]: { ...(runtime.roles?.[role] ?? {}), backend: o.cli } };
  const c2 = { ...(runtime.state ? inState(ctx, runtime.state) : ctx), runtime };
  const route = resolveRoute(c2, { role, slot: o.pane ? "pane:overseer" : "lane" });
  return { ctx: c2, route, runtime: { ...runtime, role }, env: { LOOM_ROUTING: JSON.stringify({ ...runtime, role }) } };
}

/**
 * A new agent in herdr (`loom-pi pane new`): what its environment carries, and its route when it has a role. The role of
 * who starts it is not its own. A pane's role (overseer) is a plain CLI; any other is a lane, which resolves its route
 * again each time it starts.
 */
export function newAgentRouting(o: Omit<Parameters<typeof laneRouting>[0], "pane">): { env: Record<string, string>; route?: Route; plain: boolean } | undefined {
  const { role: _r, state: _s, coverage: _c, ...inherited } = runtimeFromEnv(o.env);
  const env = { ...o.env, LOOM_ROUTING: JSON.stringify(inherited) };
  const runtime = runtimeRouting(o.flags, env);
  const role = runtime.role ?? o.rawCfg?.routing?.role;
  const ctx = routingContext({ root: o.root, project: o.rawCfg?.routing ?? {}, runtime, env, home: o.home, read: o.read, exists: o.exists, list: o.list, probe: probeFrom(o) });
  if (!ctx) {
    if (o.flags?.role) throw new Error(`--role ${o.flags.role} needs a preset: pass --preset NAME or set routing.preset in loom-distro.json`);
    return undefined;
  }
  const carry = (r: RuntimeRouting) => ({ LOOM_ROUTING: JSON.stringify({ ...r, state: undefined }) });
  if (!role) return { env: runtime.preset ? carry(runtime) : {}, plain: false };
  const plain = ctx.roles.roles[role]?.kind === "pane";
  const r = laneRouting({ ...o, env, pane: plain })!;
  return { env: carry(r.runtime), route: r.route, plain };
}

/** The state of a lane from its file; of one that rests, the state it rested from (whether it may start is decided elsewhere). */
export function laneStateOf(o: { stateDir?: string; read: (f: string) => string }, lane: string): PolicyState | undefined {
  try {
    const s = JSON.parse(o.read(path.join(o.stateDir!, "routing", "scopes", `${encodeURIComponent(scopeKey(lane))}.json`)));
    return [s.state, s.rest?.from].find((x) => (POLICY_STATES as readonly string[]).includes(x));
  } catch {
    return undefined;
  }
}

/** A hosted lane's CLI settings from its route; the workspace's own arguments for that CLI (permissions) are kept. */
export function routedAgents(agents: AgentsCfg, r: Route): AgentsCfg {
  if (r.backend === "pi") return agents;
  const own = agents[r.backend];
  return { ...agents, cli: r.backend, [r.backend]: { model: r.cliModel, effort: r.effortPassed ? r.effort : "", args: [...r.args, ...own.args], bin: r.bin } };
}

/** pi's arguments for a routed lane: its model and thinking, unless the command line gives its own after --. */
export function routedPiArgs(r: Route, given: string[]): string[] {
  const has = (f: string) => given.some((a) => a === f || a.startsWith(`${f}=`));
  return [...(has("--model") ? [] : ["--model", r.cliModel]), ...(has("--thinking") ? [] : ["--thinking", r.effort])];
}

/** A plain pane's arguments for its CLI from the route (its folder's trust is added by agentArgs). */
export function paneArgs(r: Route): string[] {
  if (r.backend === "claude") return ["--model", r.cliModel, "--effort", r.effort, ...r.args];
  if (r.backend === "codex") return [...r.args, "--model", r.cliModel, "-c", `model_reasoning_effort="${r.effort}"`];
  if (r.backend === "agy") return [...r.args, "--model", r.cliModel, ...(r.effortPassed ? ["--effort", r.effort] : [])];
  throw new Error(`a plain pane runs on claude, agy or codex, not ${r.backend}`);
}

const BUDGET_FLAGS: Record<string, BudgetKey> = { "--api-budget-usd": "usd", "--gpu-budget-minutes": "gpuMinutes", "--wall-budget-minutes": "wallMinutes", "--max-experiments": "experiments" };

/** One routing flag of the launcher into `r`; false when it is not one. */
export function routingFlag(a: string, val: () => string, r: RuntimeRouting): boolean {
  if (a === "--preset") r.preset = val();
  else if (a === "--role") r.role = val();
  else if (a === "--preference") {
    r.preference = val() as Preference;
    if (!(PREFERENCES as readonly string[]).includes(r.preference)) throw new Error(`--preference is ${PREFERENCES.join(", ")}`);
  } else if (a === "--coverage") {
    r.coverage = val() as Coverage;
    if (!["A", "B", "C"].includes(r.coverage)) throw new Error("--coverage is A, B or C");
  } else if (a === "--role-model") r.roles = { ...(r.roles ?? {}), ...parseRoleModel(val()) };
  else if (a === "--campaign") r.campaign = val();
  // A duration counts from this command: a relaunch does not start it again.
  else if (a === "--deadline") r.deadline = deadlineAt(val(), new Date().toISOString());
  else if (a === "--checkpoint") r.checkpoints = [...(r.checkpoints ?? []), val()];
  else if (a === "--target-improvement") {
    // A point on the way like any other: the work goes on past it.
    const v = val();
    if (!/^\+?\d+(\.\d+)?%$/.test(v)) throw new Error(`--target-improvement is a percentage such as 5%, not ${v}`);
    r.checkpoints = [...(r.checkpoints ?? []), `+${v.replace(/^\+/, "")}`];
  } else if (a in BUDGET_FLAGS) {
    const v = Number(val());
    if (!(v >= 0)) throw new Error(`${a} needs a number`);
    r.budgets = { ...(r.budgets ?? {}), campaign: { ...(r.budgets?.campaign ?? {}), [BUDGET_FLAGS[a]]: v } };
  } else return false;
  return true;
}

/** The narrower of two budgets at every level and key. */
export function narrower(a: RuntimeRouting["budgets"], b: RuntimeRouting["budgets"]): NonNullable<RuntimeRouting["budgets"]> {
  const out: Record<string, Record<string, number>> = {};
  for (const x of [a ?? {}, b ?? {}]) for (const [level, l] of Object.entries(x)) for (const [k, v] of Object.entries(l ?? {})) if (typeof v === "number") (out[level] ??= {})[k] = Math.min(out[level]?.[k] ?? Infinity, v);
  return out;
}
