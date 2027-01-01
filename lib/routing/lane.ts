/**
 * A routed lane or pane (docs/routing.md): the route of its role decides its CLI, model and effort. Used by the launcher
 * (`loom-pi DIR --preset P --role R`) and by `loom-pi pane new`. Without a preset, or without a role for a lane, nothing
 * here applies and the workspace's own settings (piModel, agents) start it as before.
 */

import * as path from "node:path";
import type { AgentsCfg } from "../host/agentscfg.ts";
import { type Probe, type Route, type RoutingContext, type RuntimeRouting, resolveRoute, routingContext, runtimeFromEnv } from "./resolve.ts";
import type { Backend, Coverage } from "./schema.ts";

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
export function laneRouting(o: { root: string; rawCfg: any; flags?: RuntimeRouting; cli?: Backend; pane?: boolean; env: NodeJS.ProcessEnv; home: string; exists: (f: string) => boolean; read: (f: string) => string; list?: (d: string) => string[] }): LaneRouting | undefined {
  const runtime = runtimeRouting(o.flags, o.env);
  const project = o.rawCfg?.routing ?? {};
  const role = runtime.role ?? project.role;
  const ctx = routingContext({ root: o.root, project, runtime, env: o.env, home: o.home, read: o.read, exists: o.exists, list: o.list, probe: probeFrom(o) });
  if (!ctx || !role) return undefined;
  if (o.pane && ctx.roles.roles[role]?.kind !== "pane") throw new Error(`--role ${role} is not a pane's role: a plain pane plays ${Object.entries(ctx.roles.roles).filter(([, r]) => r.kind === "pane").map(([k]) => k).join(", ")}; start a lane for ${role}`);
  if (o.cli) runtime.roles = { ...runtime.roles, [role]: { ...(runtime.roles?.[role] ?? {}), backend: o.cli } };
  const c2 = o.cli ? { ...ctx, runtime } : ctx;
  const route = resolveRoute(c2, { role, slot: o.pane ? "pane:overseer" : "lane" });
  return { ctx: c2, route, runtime: { ...runtime, role }, env: { LOOM_ROUTING: JSON.stringify({ ...runtime, role }) } };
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

/** The launcher's routing flags for a child lane (`pane new` passes them on, relaunch keeps them). */
export function routingFlags(f: RuntimeRouting | undefined): string[] {
  if (!f) return [];
  return [...(f.preset ? ["--preset", f.preset] : []), ...(f.role ? ["--role", f.role] : []), ...(f.coverage ? ["--coverage", f.coverage] : []), ...Object.entries(f.roles ?? {}).flatMap(([role, r]) => (r.model ? ["--role-model", `${role}=${r.model}${r.effort ? `:${r.effort}` : ""}${r.backend ? `@${r.backend}` : ""}`] : []))];
}

export const isCoverageArg = (v: string): v is Coverage => v === "A" || v === "B" || v === "C";
