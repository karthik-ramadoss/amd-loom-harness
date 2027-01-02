/**
 * Loading the routing configuration (docs/routing.md): the registry (config/models.json, then the user's overlay
 * ~/.config/loom-harness/models.json or $LOOM_MODELS_FILE, then a workspace's routing.models), the role catalog
 * (config/roles.json, a workspace's routing.slots over its slots), and presets by name (config/presets/, then the user's
 * ~/.config/loom-harness/presets/ or $LOOM_PRESETS_DIR, where a preset of the same name takes the place of the shipped
 * one). Every file is checked against lib/routing/schema.ts, and a preset as a whole against the registry and catalog.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Value } from "typebox/value";
import { BACKENDS, EFFORTS, type Preset, PresetSchema, type Registry, RegistrySchema, type RolesCatalog, RolesSchema } from "./schema.ts";

export interface LoadOpts {
  /** The harness's root (config/ is here). */
  root: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  read?: (file: string) => string;
  exists?: (file: string) => boolean;
  list?: (dir: string) => string[];
}

const fsRead = (f: string) => fs.readFileSync(f, "utf-8");
const fsList = (d: string) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};

/** What is wrong with `value` by `schema`, at most `max` lines: "where: what". */
export function schemaErrors(schema: any, value: unknown, where: string, max = 8): string[] {
  if (Value.Check(schema, value)) return [];
  // The first error of each place only: a failed union reports every branch.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of Value.Errors(schema, value) as Iterable<any>) {
    const at = e.instancePath ?? e.path ?? "";
    if (seen.has(at)) continue;
    seen.add(at);
    out.push(`${[where, at.slice(1).replace(/\//g, ".")].filter(Boolean).join(" ")}: ${e.message}`);
    if (out.length >= max) break;
  }
  return out.length ? out : [`${where || "the file"}: does not match its schema`];
}

function readJson(file: string, read: (f: string) => string): any {
  let text: string;
  try {
    text = read(file);
  } catch (e) {
    throw new Error(`${file}: cannot be read (${(e as Error).message})`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${file}: not JSON (${(e as Error).message})`);
  }
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

/** `over` laid on `base`: objects merge, anything else (arrays too) replaces, null removes the key. */
export function overlay<T>(base: T, over: unknown): T {
  if (!isObj(base) || !isObj(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v === null) delete out[k];
    else out[k] = isObj(out[k]) && isObj(v) ? overlay(out[k], v) : v;
  }
  return out as T;
}

export const userConfigDir = (env: NodeJS.ProcessEnv = process.env, home = os.homedir()) => path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "loom-harness");

/** The user's registry overlay: $LOOM_MODELS_FILE, else ~/.config/loom-harness/models.json. */
export const overlayFile = (env: NodeJS.ProcessEnv = process.env, home = os.homedir()) => env.LOOM_MODELS_FILE || path.join(userConfigDir(env, home), "models.json");

/** The registry with its overlays, checked. `project`: a workspace's routing.models. Returns the files it read. */
export function loadRegistry(o: LoadOpts & { project?: Record<string, unknown> }): { registry: Registry; files: string[] } {
  const read = o.read ?? fsRead;
  const exists = o.exists ?? fs.existsSync;
  const base = path.join(o.root, "config", "models.json");
  let reg = readJson(base, read);
  const files = [base];
  const user = overlayFile(o.env, o.home);
  if (exists(user)) {
    const u = readJson(user, read);
    if (!isObj(u) || (u.models !== undefined && !isObj(u.models))) throw new Error(`${user}: an overlay is {"models": {ALIAS: {...}}}`);
    reg = overlay(reg, { models: u.models ?? {} });
    files.push(user);
  }
  if (o.project && Object.keys(o.project).length) {
    reg = overlay(reg, { models: o.project });
    files.push("loom-distro.json routing.models");
  }
  const errors = schemaErrors(RegistrySchema, reg, "");
  for (const [alias, m] of Object.entries<any>(isObj(reg.models) ? reg.models : {})) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(alias)) errors.push(`models.${alias}: an alias is lowercase letters, digits and dashes`);
    for (const b of Object.keys(m?.backends ?? {})) if (!(BACKENDS as readonly string[]).includes(b)) errors.push(`models.${alias}.backends.${b}: not a CLI the harness runs (${BACKENDS.join(", ")})`);
    for (const b of m?.prefer ?? []) if (!m?.backends?.[b]) errors.push(`models.${alias}.prefer: ${b} has no entry in backends`);
    for (const f of m?.fallback ?? []) if (!reg.models[f]) errors.push(`models.${alias}.fallback: no model ${f}`);
  }
  if (errors.length) throw new Error(`the model registry (${files.join(" + ")}) is not valid:\n  ${errors.join("\n  ")}`);
  return { registry: reg, files };
}

/** The role catalog, with a workspace's routing.slots over its slots, checked. */
export function loadRoles(o: LoadOpts & { slots?: Record<string, string> }): RolesCatalog {
  const file = path.join(o.root, "config", "roles.json");
  const cat = readJson(file, o.read ?? fsRead);
  if (o.slots) cat.slots = { ...cat.slots, ...o.slots };
  const errors = schemaErrors(RolesSchema, cat, "");
  for (const [slug, r] of Object.entries<any>(isObj(cat.roles) ? cat.roles : {})) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(slug)) errors.push(`roles.${slug}: a role is lowercase letters, digits and dashes`);
    if (r?.open && !cat.roles[r.open]) errors.push(`roles.${slug}.open: no role ${r.open}`);
  }
  for (const [slot, role] of Object.entries<any>(isObj(cat.slots) ? cat.slots : {})) if (!cat.roles?.[role]) errors.push(`slots.${slot}: no role ${role}`);
  if (errors.length) throw new Error(`the role catalog (${file}) is not valid:\n  ${errors.join("\n  ")}`);
  return cat;
}

/** Where presets are: the shipped ones, then the user's (which win by name). */
export const presetDirs = (o: Pick<LoadOpts, "root" | "env" | "home">) => [path.join(o.root, "config", "presets"), (o.env ?? process.env).LOOM_PRESETS_DIR || path.join(userConfigDir(o.env, o.home), "presets")];

export interface NamedFile {
  name: string;
  file: string;
  source: "shipped" | "user";
  /** A shipped one of the same name that this user file takes the place of. */
  shadows?: string;
}
export type PresetFile = NamedFile;

/** NAME.json in the shipped folder and the user's, which wins by name (presets here, profiles in lib/intent.ts). */
export function listNamed(dirs: string[], o: LoadOpts): NamedFile[] {
  const list = o.list ?? fsList;
  const byName = new Map<string, NamedFile>();
  dirs.forEach((dir, i) => {
    for (const f of list(dir).filter((x) => x.endsWith(".json")).sort()) {
      const name = f.slice(0, -".json".length);
      const prev = byName.get(name);
      byName.set(name, { name, file: path.join(dir, f), source: i === 0 ? "shipped" : "user", ...(prev ? { shadows: prev.file } : {}) });
    }
  });
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const listPresets = (o: LoadOpts): PresetFile[] => listNamed(presetDirs(o), o);

/** One of `all` by name, as its file has it, with what it extends under it (`join`). `kind`: preset, profile. */
export function loadNamed(kind: string, name: string, all: NamedFile[], join: (parent: any, own: any) => any, o: LoadOpts): any {
  const read = o.read ?? fsRead;
  const chain: string[] = [];
  const raw = (n: string): any => {
    if (chain.includes(n)) throw new Error(`${kind} ${name}: extends goes round in a circle (${[...chain, n].join(" -> ")})`);
    chain.push(n);
    const f = all.find((p) => p.name === n);
    if (!f) throw new Error(`no ${kind} ${n}${chain.length > 1 ? ` (extended by ${chain.at(-2)})` : ""}: loom-pi ${kind}s list shows them (${all.map((p) => p.name).join(", ") || "none"})`);
    const p = readJson(f.file, read);
    if (p?.name !== n) throw new Error(`${f.file}: its name is ${JSON.stringify(p?.name)}, not ${n} as the file says`);
    if (!p.extends) return p;
    const parent = raw(p.extends);
    const { extends: _, ...own } = p;
    return { ...join(parent, own), name: own.name, version: own.version };
  };
  return raw(name);
}

/** A preset by name with what it extends merged in (roles per role), checked by its schema. */
export function loadPreset(name: string, o: LoadOpts): Preset {
  const join = (parent: any, own: any) => ({ ...overlay(parent, { ...own, roles: undefined }), ...(parent.roles || own.roles ? { roles: { ...parent.roles, ...own.roles } } : {}) });
  const p = loadNamed("preset", name, listPresets(o), join, o);
  const errors = schemaErrors(PresetSchema, p, `preset ${name}`);
  if (errors.length) throw new Error(errors.join("\n"));
  return p;
}

/** A preset against the registry and the catalog: every role covered, every model there, every effort one it takes. */
export function checkPreset(p: Preset, reg: Registry, cat: RolesCatalog): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const model = (m: string, where: string) => {
    if (!reg.models[m]) errors.push(`${where}: no model ${m} in the registry`);
    return reg.models[m];
  };
  if (p.adaptive && p.roles) errors.push("roles: an adaptive preset has none of its own; its states run under the static presets of adaptive.preferences");
  if (!p.adaptive && !p.roles) errors.push("roles: missing (a static preset routes every role)");
  if (!p.adaptive) for (const role of Object.keys(cat.roles)) if (!p.roles?.[role]) errors.push(`roles.${role}: not routed (every role of config/roles.json needs a model)`);
  for (const m of p.adaptive?.frontier.models ?? []) model(m, "adaptive.frontier.models");
  for (const [role, r] of Object.entries(p.roles ?? {})) {
    if (!cat.roles[role]) errors.push(`roles.${role}: no such role in the catalog`);
    const m = model(r.model, `roles.${role}.model`);
    for (const e of r.escalate ?? []) model(e, `roles.${role}.escalate`);
    if (r.escalate?.includes(r.model)) errors.push(`roles.${role}.escalate: escalates to its own model ${r.model}`);
    if (m && r.backend && !m.backends[r.backend]) errors.push(`roles.${role}.backend: ${r.model} does not run on ${r.backend}`);
    const be = m && m.backends[r.backend ?? m.prefer[0]];
    const effort = r.effort ?? p.defaults?.effort;
    if (be && effort && effort !== "highest" && effort !== "lowest" && !be.efforts.includes(effort)) errors.push(`roles.${role}.effort: ${r.model} on ${r.backend ?? m.prefer[0]} takes ${be.efforts.join(", ")}, not ${effort}`);
  }
  const mixSum = Object.values(p.mix ?? {}).reduce((a, b) => a + b, 0);
  for (const m of Object.keys(p.mix ?? {})) model(m, "mix");
  if (p.mix && Math.abs(mixSum - 1) > 0.01) warnings.push(`mix adds up to ${mixSum.toFixed(2)}, not 1`);
  for (const m of Object.keys(p.concurrency?.perModel ?? {})) model(m, "concurrency.perModel");
  for (const x of p.discovery?.panel ?? []) model(x.model, "discovery.panel");
  if (p.review?.by && !cat.roles[p.review.by]) errors.push(`review.by: no role ${p.review.by}`);
  const ids = (p.escalation?.triggers ?? []).map((t) => t.id);
  if (new Set(ids).size !== ids.length) errors.push("escalation.triggers: an id is used twice");
  return { errors, warnings };
}

/**
 * An adaptive preset's policies, loaded and checked: each a static preset that fits the registry and catalog. Returns
 * them by name, with the errors of any that does not.
 */
export function loadPolicies(p: Preset, o: LoadOpts, reg: Registry, cat: RolesCatalog): { policies: Record<string, Preset>; errors: string[] } {
  const policies: Record<string, Preset> = {};
  const errors: string[] = [];
  const names = [...new Set(Object.values(p.adaptive?.preferences ?? {}).flatMap((x) => Object.values(x.policies) as string[]))];
  for (const n of names) {
    try {
      const q = loadPreset(n, o);
      if (q.adaptive) {
        errors.push(`adaptive.preferences: ${n} is adaptive itself; a state runs under a static preset`);
        continue;
      }
      const c = checkPreset(q, reg, cat);
      errors.push(...c.errors.map((e) => `policy ${n}: ${e}`));
      policies[n] = q;
    } catch (e) {
      errors.push(`adaptive.preferences: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  return { policies, errors };
}

/** The rank of an effort (EFFORTS' order). */
export const effortRank = (e: string) => (EFFORTS as readonly string[]).indexOf(e);
