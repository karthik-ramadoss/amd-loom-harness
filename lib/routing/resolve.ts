/**
 * Routes (docs/routing.md): which model, on which CLI, at which effort, does a role's work. A route is resolved from
 * four layers, each winning over the next per field: the command line (runtime), the workspace (loom-distro.json
 * `routing.roles`), the preset, and the registry's defaults. With no preset selected nothing is routed and every slot
 * keeps its own setting, as before.
 *
 * Nothing is substituted in silence. A model that cannot run, an effort its CLI does not take, a CLI a slot cannot use:
 * each is an error that says so, unless the preset allows a fallback (`fallback.backend`, `fallback.model`: "declared"),
 * and then the route carries the fallback and its reason. A fallback never goes above the preset's maxTier.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkPreset, effortRank, loadPolicies, loadPreset, loadRegistry, loadRoles, schemaErrors } from "./load.ts";
import { BACKENDS, type Backend, type Budgets, COVERAGE, type Coverage, type Effort, type EffortSpec, type ModelEntry, POLICY_STATES, type PolicyState, type Preference, PREFERENCES, type Preset, type ProjectRouting, ProjectRoutingSchema, type Registry, type RoleOverride, type RolesCatalog, TIERS } from "./schema.ts";

/** What the command line says (`--preset`, `--role`, `--coverage`, `--role-model`), also carried to child processes in $LOOM_ROUTING. */
export interface RuntimeRouting {
  preset?: string;
  role?: string;
  coverage?: Coverage;
  roles?: Record<string, RoleOverride>;
  /** An adaptive preset's preference (--preference). */
  preference?: Preference;
  /** The adaptive state a child runs in (set by the controller, lib/routing/adaptive.ts). */
  state?: PolicyState;
  /** Budgets from the command line (--api-budget-usd, --gpu-budget-minutes, ...): a campaign's, narrowing the rest. */
  budgets?: Budgets;
  /** Targets on the way (--checkpoint, --target-improvement): recorded when reached, never an end. */
  checkpoints?: string[];
  deadline?: string;
  campaign?: string;
  /** The workspace whose role, coverage and state these are: what a lane starts in another folder has its own. */
  dir?: string;
}

/** What is on this machine: the CLIs, pi's models, files (a Codex profile). Injected in tests. */
export interface Probe {
  which(bin: string): string | undefined;
  piModels(): Array<{ provider: string; id: string }>;
  exists(file: string): boolean;
  codexHome: string;
}

export function realProbe(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Probe {
  let pi: Array<{ provider: string; id: string }> | undefined;
  return {
    which: (bin) => {
      if (bin.includes("/")) return fs.existsSync(bin) ? bin : undefined;
      return (env.PATH ?? "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, bin)).find((p) => fs.existsSync(p));
    },
    piModels: () => {
      if (pi) return pi;
      try {
        const d = JSON.parse(fs.readFileSync(path.join(env.PI_CODING_AGENT_DIR ?? path.join(home, ".pi", "agent"), "models.json"), "utf-8"));
        pi = Object.entries<any>(d.providers ?? {}).flatMap(([provider, p]) => (p.models ?? []).map((m: any) => ({ provider, id: String(m.id) })));
      } catch {
        pi = [];
      }
      return pi;
    },
    exists: (f) => fs.existsSync(f),
    codexHome: env.CODEX_HOME || path.join(home, ".codex"),
  };
}

/** A selected adaptive preset: its preference, the state asked about, and the static presets its states run under. */
export interface AdaptiveContext {
  preset: Preset;
  preference: Preference;
  preferenceFrom: Source;
  state: PolicyState;
  policies: Record<string, Preset>;
}

export interface RoutingContext {
  registry: Registry;
  roles: RolesCatalog;
  /** The static preset routes come from: the selected one, or, under an adaptive preset, its state's. */
  preset: Preset;
  adaptive?: AdaptiveContext;
  project: ProjectRouting;
  runtime: RuntimeRouting;
  probe: Probe;
  /** A short hash of everything above but the probe: the configuration's version in telemetry. */
  hash: string;
  /** The registry's files, for explain. */
  files: string[];
}

/** Which preset is selected, and by whom: the command line (or $LOOM_ROUTING), then the workspace. "none" turns it off. */
export function selectedPreset(project: ProjectRouting | undefined, runtime: RuntimeRouting): { name: string; by: "runtime" | "project" } | undefined {
  const name = runtime.preset ?? project?.preset;
  if (!name || name === "none") return undefined;
  return { name, by: runtime.preset ? "runtime" : "project" };
}

/** The routing of a workspace, or undefined when no preset is selected (nothing is routed then). */
export function routingContext(o: { root: string; project?: unknown; runtime?: RuntimeRouting; env?: NodeJS.ProcessEnv; home?: string; probe?: Probe; read?: (f: string) => string; exists?: (f: string) => boolean; list?: (d: string) => string[] }): RoutingContext | undefined {
  const project = (o.project ?? {}) as ProjectRouting;
  const errors = schemaErrors(ProjectRoutingSchema, project, "loom-distro.json routing");
  if (errors.length) throw new Error(errors.join("\n"));
  const runtime = o.runtime ?? runtimeFromEnv(o.env ?? process.env);
  const sel = selectedPreset(project, runtime);
  if (!sel) return undefined;
  const load = { root: o.root, env: o.env, home: o.home, read: o.read, exists: o.exists, list: o.list };
  const { registry, files } = loadRegistry({ ...load, project: project.models });
  const roles = loadRoles({ ...load, slots: project.slots });
  const selected = loadPreset(sel.name, load);
  const check = checkPreset(selected, registry, roles);
  let adaptive: AdaptiveContext | undefined;
  if (selected.adaptive) {
    const { policies, errors } = loadPolicies(selected, load, registry, roles);
    check.errors.push(...errors);
    const pref = runtime.preference ?? project.preference;
    if (pref && !(PREFERENCES as readonly string[]).includes(pref)) throw new Error(`--preference ${pref}: one of ${PREFERENCES.join(", ")}`);
    if (runtime.state && !(POLICY_STATES as readonly string[]).includes(runtime.state)) throw new Error(`adaptive state ${runtime.state}: one of ${POLICY_STATES.join(", ")}`);
    const preference = pref ?? selected.adaptive.preference;
    adaptive = { preset: selected, preference, preferenceFrom: runtime.preference ? "runtime" : project.preference ? "project" : "preset", state: runtime.state ?? "triage", policies };
  } else if (runtime.preference || project.preference) throw new Error(`--preference is for an adaptive preset; ${selected.name} is static`);
  if (check.errors.length) throw new Error(`preset ${selected.name} does not fit the registry and roles:\n  ${check.errors.join("\n  ")}`);
  const preset = adaptive ? adaptive.policies[selected.adaptive!.preferences[adaptive.preference].policies[adaptive.state]] : selected;
  for (const [role, r] of Object.entries(runtime.roles ?? {})) {
    if (!roles.roles[role]) throw new Error(`--role-model ${role}: no such role (loom-pi routing roles lists them)`);
    if (r.model && !registry.models[r.model]) throw new Error(`--role-model ${role}=${r.model}: no model ${r.model} in the registry (${Object.keys(registry.models).join(", ")})`);
  }
  for (const [role, r] of Object.entries(project.roles ?? {})) {
    if (!roles.roles[role]) throw new Error(`loom-distro.json routing.roles.${role}: no such role`);
    if (r.model && !registry.models[r.model]) throw new Error(`loom-distro.json routing.roles.${role}.model: no model ${r.model} in the registry`);
  }
  if (project.role && !roles.roles[project.role]) throw new Error(`loom-distro.json routing.role: no role ${project.role}`);
  if (runtime.role && !roles.roles[runtime.role]) throw new Error(`--role ${runtime.role}: no such role`);
  // The configuration, not the question: a lane's role and coverage are not part of it, its overrides are.
  // An adaptive preset's version covers every policy it can run under, not only the current state's.
  const { role: _r, coverage: _c, ...projectCfg } = { ...project, preset: sel.name };
  const presets = adaptive ? [selected, ...Object.keys(adaptive.policies).sort().map((n) => adaptive!.policies[n])] : [selected];
  const hash = createHash("sha256").update(JSON.stringify([registry, roles, presets, projectCfg, runtime.roles ?? {}, adaptive?.preference ?? null])).digest("hex").slice(0, 12);
  return { registry, roles, preset, adaptive, project, runtime, probe: o.probe ?? realProbe(o.env, o.home), hash, files };
}

/** The same routing in another adaptive state: its preset is that state's policy. A static context is returned as is. */
export function inState(ctx: RoutingContext, state: PolicyState): RoutingContext {
  if (!ctx.adaptive) return ctx;
  const name = ctx.adaptive.preset.adaptive!.preferences[ctx.adaptive.preference].policies[state];
  return { ...ctx, preset: ctx.adaptive.policies[name], adaptive: { ...ctx.adaptive, state } };
}

/** $LOOM_ROUTING: the runtime routing a parent process passed on. */
export function runtimeFromEnv(env: NodeJS.ProcessEnv): RuntimeRouting {
  if (!env.LOOM_ROUTING) return {};
  try {
    return JSON.parse(env.LOOM_ROUTING);
  } catch {
    throw new Error(`$LOOM_ROUTING is not JSON: ${env.LOOM_ROUTING.slice(0, 80)}`);
  }
}

/** `--role-model ROLE=MODEL[:EFFORT][@CLI]` into the runtime overrides. */
export function parseRoleModel(text: string): Record<string, RoleOverride> {
  const m = /^([a-z][a-z0-9-]*)=([a-z][a-z0-9-]*)(?::([a-z]+))?(?:@([a-z]+))?$/.exec(text.trim());
  if (!m) throw new Error(`--role-model is ROLE=MODEL[:EFFORT][@CLI], e.g. overseer=astra or implementation=strategist:xhigh@agy, not ${JSON.stringify(text)}`);
  const [, role, model, effort, backend] = m;
  if (backend && !(BACKENDS as readonly string[]).includes(backend)) throw new Error(`--role-model ${text}: ${backend} is not a CLI (${BACKENDS.join(", ")})`);
  return { [role]: { model, ...(effort ? { effort: effort as EffortSpec } : {}), ...(backend ? { backend: backend as Backend } : {}) } };
}

/** The CLIs each slot can run a model on (the ones whose code runs them). A lane runs on all. */
export const SLOT_BACKENDS: Record<string, readonly Backend[]> = {
  lane: BACKENDS,
  "pane:overseer": ["claude", "agy", "codex"],
  "companion:overseer": BACKENDS,
  "companion:planner": BACKENDS,
  "companion:designer": BACKENDS,
  "companion:implementer": BACKENDS,
  "companion:reviewer": BACKENDS,
  "companion:ranker": BACKENDS,
  orchestrator: ["pi", "claude"],
  "research-rounds": ["pi", "claude"],
  scout: ["pi"],
  "knowledge-judge": ["pi"],
  "release-notes": ["pi", "claude"],
};

export type Source = "runtime" | "project" | "preset" | "registry";

export interface Route {
  role: string;
  title: string;
  slot: string;
  coverage: Coverage;
  /** Where the coverage came from: the task itself, the workspace's routing.coverage, or the role's usual one. */
  coverageFrom: "task" | "workspace" | "role";
  preset: string;
  presetVersion: number;
  configHash: string;
  model: string;
  modelName: string;
  tier: string;
  backend: Backend;
  /** The identifier the CLI is given (pi: provider/id). */
  cliModel: string;
  bin: string;
  args: string[];
  effort: Effort;
  /** false: the effort is in the identifier (agy through a wrapper) and not passed on its own. */
  effortPassed: boolean;
  /** The role's models in order: the one it starts on, then its escalations. */
  chain: string[];
  /** Where this route is on the chain: 0 the role's own, 1 its first escalation. */
  level: number;
  sources: { model: Source; effort: Source; backend: Source };
  fallback?: { kind: "backend" | "model"; from: string; to: string; reason: string };
  /** Decisions made on the way, all of them visible: a coverage shift, a slot's constraint, a tier above the preset's. */
  notes: string[];
  /** Independent review: the models the author used, which this route must not be. */
  excluded?: string[];
  /** Under an adaptive preset: its name, preference and the state whose policy (`preset`) this route came from. */
  adaptive?: { preset: string; version: number; preference: Preference; state: PolicyState };
}

export class RouteError extends Error {
  readonly role: string;
  readonly reasons: string[];
  constructor(role: string, reasons: string[]) {
    super(`no permitted route for ${role}:\n  ${reasons.join("\n  ")}`);
    this.role = role;
    this.reasons = reasons;
  }
}

const tierRank = (t: string) => (TIERS as readonly string[]).indexOf(t);

/** A model the shipped registry names by its part only (worker, strategist) until a machine binds it. */
export const unbound = (alias: string) => `${alias} is not bound to a model on this machine: give it prefer and backends in ~/.config/loom-harness/models.json (docs/routing.md "Binding a model")`;

/** Why a model cannot run on a CLI here, or undefined when it can. */
export function unavailable(ctx: Pick<RoutingContext, "probe">, alias: string, m: ModelEntry, backend: Backend): string | undefined {
  if (m.available === false) return `${alias} is switched off in the registry${m.reason ? `: ${m.reason}` : ""}`;
  const b = m.backends[backend];
  if (!b) return `${alias} has no ${backend} entry in the registry`;
  if (b.available === false) return `${alias} on ${backend} is switched off in the registry${b.reason ? `: ${b.reason}` : ""}`;
  if (backend === "pi") {
    if (!ctx.probe.which("pi")) return "pi is not on PATH";
    const hits = ctx.probe.piModels().filter((x) => x.id === b.model && (!b.provider || x.provider === b.provider));
    if (!hits.length) return `pi's models.json has no model ${b.model}${b.provider ? ` of provider ${b.provider}` : ""}`;
    if (hits.length > 1) return `pi's models.json has ${b.model} from ${hits.map((h) => h.provider).join(" and ")}: name one as provider in the overlay`;
    return undefined;
  }
  const bin = b.bin ?? backend;
  if (!ctx.probe.which(bin)) return `${bin} (${backend}) is not on PATH`;
  const args = b.args ?? [];
  const profile = args.indexOf("--profile");
  if (backend === "codex" && profile >= 0) {
    const f = path.join(ctx.probe.codexHome, `${args[profile + 1]}.config.toml`);
    if (!ctx.probe.exists(f)) return `Codex profile ${args[profile + 1]} is not there (${f})`;
  }
  return undefined;
}

function cliModelOf(ctx: RoutingContext, m: ModelEntry, backend: Backend): string {
  const b = m.backends[backend]!;
  if (backend !== "pi") return b.model;
  const hit = ctx.probe.piModels().find((x) => x.id === b.model && (!b.provider || x.provider === b.provider));
  return `${b.provider ?? hit?.provider ?? "?"}/${b.model}`;
}

/** An effort (or highest/lowest) against the efforts a CLI takes for a model. */
export function pickEffort(spec: EffortSpec, takes: readonly string[]): Effort | undefined {
  const sorted = [...takes].sort((a, b) => effortRank(a) - effortRank(b)) as Effort[];
  if (spec === "highest") return sorted.at(-1);
  if (spec === "lowest") return sorted[0];
  return takes.includes(spec) ? spec : undefined;
}

export interface RouteQuery {
  /** The role; or the slot, whose role the catalog names. */
  role?: string;
  slot?: string;
  /** The task's coverage when known (docs/routing.md "Coverage"). */
  coverage?: Coverage;
  /** 0: the role's own model; 1: its first escalation; ... */
  level?: number;
  /** Models this run must not use: those of an earlier level (no escalation loops), or the author's for a review. */
  exclude?: string[];
}

/** The route of a role or slot. Throws RouteError when no route is permitted. */
export function resolveRoute(ctx: RoutingContext, q: RouteQuery): Route {
  const slot = q.slot ?? "lane";
  const baseRole = q.role ?? ctx.roles.slots[slot];
  if (!baseRole) throw new RouteError(slot, [`the slot ${slot} has no role (config/roles.json slots, or routing.slots)`]);
  const cat = ctx.roles.roles[baseRole];
  if (!cat) throw new RouteError(baseRole, [`no role ${baseRole} in the catalog`]);
  const notes: string[] = [];
  // A lane's own coverage (--coverage, routing.coverage) applies to its own role only.
  const laneCoverage = (ctx.runtime.role ?? ctx.project.role) === baseRole ? (ctx.runtime.coverage ?? ctx.project.coverage) : undefined;
  const coverage: Coverage = q.coverage ?? laneCoverage ?? cat.coverage;
  const coverageFrom: Route["coverageFrom"] = q.coverage ? "task" : laneCoverage ? "workspace" : "role";
  // Open-ended work (C) on a role whose work is usually constrained goes to its open-ended counterpart, else (the
  // preset's coverage.C "escalation") to its first escalation. A role that is open-ended anyway keeps its own model.
  const shifted = coverage === "C" && cat.coverage !== "C";
  const role = shifted && cat.open ? cat.open : baseRole;
  if (role !== baseRole) notes.push(`coverage C: ${baseRole} goes to ${role}`);
  const presetR = ctx.preset.roles[role];
  const projR = ctx.project.roles?.[role] ?? {};
  const runR = ctx.runtime.roles?.[role] ?? {};
  const pick = <K extends keyof RoleOverride>(k: K): { v: RoleOverride[K]; from: Source } | undefined => (runR[k] !== undefined ? { v: runR[k], from: "runtime" } : projR[k] !== undefined ? { v: projR[k], from: "project" } : presetR?.[k] !== undefined ? { v: presetR[k], from: "preset" } : undefined);
  const modelPick = pick("model");
  if (!modelPick) throw new RouteError(role, [`preset ${ctx.preset.name} does not route ${role}`]);
  const escalate = (pick("escalate")?.v as string[] | undefined) ?? [];
  const chain = [...new Set([modelPick.v as string, ...escalate])];
  let level = q.level ?? 0;
  // Coverage C on a role without a counterpart starts on its first escalation, if the preset says so.
  const policy = ctx.preset.coverage?.[coverage] ?? "primary";
  if (policy === "escalation" && shifted && role === baseRole && chain.length > 1 && level === 0) {
    level = 1;
    notes.push(`coverage C: starts on ${chain[1]}, the first escalation of ${role}`);
  }
  const exclude = new Set(q.exclude ?? []);
  const reasons: string[] = [];
  const pool = chain.slice(level).filter((m) => {
    if (exclude.has(m)) reasons.push(`${m}: excluded for this run (already used at an earlier level, or the author's model)`);
    return !exclude.has(m);
  });
  if (level >= chain.length) reasons.push(`${role} has ${chain.length - 1} escalation level(s) in ${ctx.preset.name}; level ${level} is beyond them`);
  const allowed = SLOT_BACKENDS[slot] ?? BACKENDS;
  const fb = ctx.preset.fallback ?? {};
  const maxTier = fb.maxTier ?? "premium";
  // The first model on the pool that can run: its preferred CLI, else (fallback.backend "declared") another it declares.
  for (const alias of pool.slice(0, 1)) {
    const m = ctx.registry.models[alias];
    if (!m) {
      reasons.push(`no model ${alias} in the registry`);
      continue;
    }
    const backendPick = alias === modelPick.v ? pick("backend") : undefined;
    const wanted = (backendPick?.v as Backend | undefined) ?? m.prefer[0];
    const bSource: Source = backendPick ? backendPick.from : "registry";
    if (!wanted) reasons.push(unbound(alias));
    const tries: Backend[] = !wanted ? [] : [wanted, ...(fb.backend === "declared" && !backendPick ? ([...m.prefer, ...Object.keys(m.backends)] as Backend[]).filter((b, i, a) => b !== wanted && a.indexOf(b) === i) : [])];
    // A slot that cannot use the wanted CLI takes another the model declares: not a fallback, a property of the slot.
    if (wanted && !allowed.includes(wanted)) {
      const alt = ([...m.prefer, ...Object.keys(m.backends)] as Backend[]).find((b) => allowed.includes(b));
      if (!alt || backendPick) {
        reasons.push(`${alias}: the ${slot} slot runs only on ${allowed.join(", ")}, and ${alias}${backendPick ? ` is routed to ${wanted}` : ` declares none of them`}`);
        break;
      }
      notes.push(`${slot} runs on ${allowed.join(" or ")}: ${alias} through ${alt}, not ${wanted}`);
      tries.splice(0, tries.length, alt);
    }
    for (const b of tries) {
      if (!m.backends[b]) {
        reasons.push(`${alias} does not run on ${b} (its registry entry declares ${Object.keys(m.backends).join(", ")})`);
        continue;
      }
      const why = unavailable(ctx, alias, m, b);
      if (why) {
        reasons.push(why);
        continue;
      }
      const route = finish(ctx, { role, baseRole, slot, coverage, coverageFrom, chain, level, alias, m, backend: b, bSource, modelFrom: modelPick.from, notes, pick });
      if (b !== tries[0]) route.fallback = { kind: "backend", from: `${alias}@${tries[0]}`, to: `${alias}@${b}`, reason: reasons.at(-1) ?? "" };
      if (route.fallback) route.notes.push(`fallback: ${route.fallback.from} -> ${route.fallback.to} (${route.fallback.reason}), allowed by the preset's fallback.backend "declared"`);
      if (tierRank(m.tier) > tierRank(maxTier)) route.notes.push(`${alias} is ${m.tier}, above ${ctx.preset.name}'s ${maxTier} tier: chosen explicitly (${modelPick.from})`);
      if (exclude.size) route.excluded = [...exclude];
      return route;
    }
    // The model cannot run: a declared stand-in only if the preset allows it, never above its tier.
    if (fb.model === "declared") {
      for (const sub of m.fallback ?? []) {
        const s = ctx.registry.models[sub];
        if (!s || exclude.has(sub)) continue;
        if (tierRank(s.tier) > tierRank(maxTier)) {
          reasons.push(`${sub} may stand in for ${alias}, but it is ${s.tier}, above ${ctx.preset.name}'s ${maxTier} tier`);
          continue;
        }
        const b = s.prefer.find((x) => allowed.includes(x) && !unavailable(ctx, sub, s, x));
        if (!b) {
          reasons.push(`${sub} may stand in for ${alias}, but cannot run here either`);
          continue;
        }
        const route = finish(ctx, { role, baseRole, slot, coverage, coverageFrom, chain, level, alias: sub, m: s, backend: b, bSource: "registry", modelFrom: "registry", notes, pick });
        route.fallback = { kind: "model", from: alias, to: sub, reason: reasons.at(-1) ?? "" };
        route.notes.push(`fallback: ${alias} -> ${sub} (${route.fallback.reason}), declared in the registry and allowed by the preset's fallback.model "declared"`);
        return route;
      }
    }
  }
  if (!pool.length && !reasons.length) reasons.push(`${role}: every model of its chain (${chain.join(", ")}) is excluded`);
  throw new RouteError(role, reasons);
}

function finish(
  ctx: RoutingContext,
  o: { role: string; baseRole: string; slot: string; coverage: Coverage; coverageFrom: Route["coverageFrom"]; chain: string[]; level: number; alias: string; m: ModelEntry; backend: Backend; bSource: Source; modelFrom: Source; notes: string[]; pick: (k: "effort") => { v: any; from: Source } | undefined },
): Route {
  const b = o.m.backends[o.backend]!;
  // The role's effort is for its own model; an escalation or stand-in takes the preset's default on its own CLI.
  const own = o.alias === o.chain[0] && o.level === 0 ? o.pick("effort") : undefined;
  const spec: EffortSpec = own?.v ?? ctx.preset.defaults?.effort ?? o.m.defaultEffort ?? "highest";
  const effortFrom: Source = own ? own.from : ctx.preset.defaults?.effort ? "preset" : "registry";
  const effort = pickEffort(spec, b.efforts);
  if (!effort) throw new RouteError(o.role, [`${o.alias} on ${o.backend} takes the efforts ${b.efforts.join(", ")}, not ${spec} (${effortFrom})`]);
  return {
    role: o.role,
    title: ctx.roles.roles[o.role].title,
    slot: o.slot,
    coverage: o.coverage,
    coverageFrom: o.coverageFrom,
    preset: ctx.preset.name,
    presetVersion: ctx.preset.version,
    ...(ctx.adaptive ? { adaptive: { preset: ctx.adaptive.preset.name, version: ctx.adaptive.preset.version, preference: ctx.adaptive.preference, state: ctx.adaptive.state } } : {}),
    configHash: ctx.hash,
    model: o.alias,
    modelName: o.m.name,
    tier: o.m.tier,
    backend: o.backend,
    cliModel: cliModelOf(ctx, o.m, o.backend),
    bin: b.bin ?? o.backend,
    args: b.args ?? [],
    effort,
    effortPassed: b.effortFlag !== false,
    chain: o.chain,
    level: o.level,
    sources: { model: o.alias === o.chain[0] ? o.modelFrom : "preset", effort: effortFrom, backend: o.bSource },
    notes: [...o.notes],
  };
}

/** Every role of the catalog, resolved as a lane (or its pane), without throwing: a route or the reasons there is none. */
export function resolveAll(ctx: RoutingContext, coverage?: Coverage): Array<{ role: string; route?: Route; error?: string[] }> {
  return Object.entries(ctx.roles.roles).map(([role, r]) => {
    try {
      return { role, route: resolveRoute(ctx, { role, slot: r.kind === "pane" ? "pane:overseer" : "lane", coverage }) };
    } catch (e) {
      return { role, error: e instanceof RouteError ? e.reasons : [(e as Error).message] };
    }
  });
}

export const isCoverage = (v: unknown): v is Coverage => (COVERAGE as readonly unknown[]).includes(v);
