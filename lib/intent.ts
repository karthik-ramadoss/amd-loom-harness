/**
 * What the user wants to go fast (docs/profiles.md): a profile names workloads, the order they matter in and what may
 * not be lost for them. It says nothing about models (the execution preset, lib/routing/) or money (budgets), and works
 * with any of them. Profiles are files found as presets are: config/profiles/, then the user's
 * ~/.config/loom-harness/profiles/ or $LOOM_PROFILES_DIR.
 *
 * In the code it is the intent: "profile" is a kernel profile here (lib/profile.ts).
 */

import * as path from "node:path";
import { type Static, Type } from "typebox";
import type { LoomConfig } from "./config.ts";
import { type LoadOpts, type NamedFile, listNamed, loadNamed, overlay, schemaErrors, userConfigDir } from "./routing/load.ts";
import { higherIsBetter } from "./stats.ts";

const lit = <T extends string>(xs: readonly T[]) => Type.Union(xs.map((x) => Type.Literal(x)));
const Name = Type.String({ pattern: "^[a-z][a-z0-9_-]{0,47}$" });
const Tokens = (description: string) => Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, uniqueItems: true, description }));
const Percent = Type.Number({ exclusiveMinimum: 0, maximum: 100 });

export const WorkloadSchema = Type.Object(
  {
    what: Type.String({ minLength: 1, description: "In plain words: what a person does and waits for." }),
    metric: Type.String({ minLength: 1, description: "What is measured, e.g. prefill_tps. The project says which of its own numbers that is (intent.measure)." }),
    better: Type.Optional(lit(["higher", "lower"] as const)),
    prompt: Tokens("Lengths of the text that is read, in tokens; each is measured."),
    context: Tokens("Tokens already in the context when it starts to write; each is measured."),
    generate: Type.Optional(Type.Integer({ minimum: 1 })),
    streams: Type.Optional(Type.Integer({ minimum: 1, description: "Requests at the same time; default 1." })),
    cache: Type.Optional(lit(["cold", "warm"] as const)),
    sampling: Type.Optional(lit(["greedy", "sampled"] as const)),
    drafted: Type.Optional(Type.Boolean({ description: "With speculative decoding, or without; both are two workloads." })),
  },
  { additionalProperties: false },
);

export const PhaseSchema = Type.Object(
  {
    name: Name,
    workloads: Type.Array(Name, { minItems: 1, uniqueItems: true }),
    by: Type.Optional(lit(["order", "weights", "limit"] as const)),
    weights: Type.Optional(Type.Record(Type.String(), Type.Number({ minimum: 0 }))),
    next: Type.Optional(Type.Object({ ofLimitPct: Percent }, { additionalProperties: false, description: "Move on when each of its workloads reached this share of its sourced hardware limit. Without it: when no open work for them is worth it." })),
  },
  { additionalProperties: false },
);

export const ProfileSchema = Type.Object(
  {
    name: Name,
    version: Type.Integer({ minimum: 1 }),
    extends: Type.Optional(Name),
    description: Type.String({ minLength: 1 }),
    workloads: Type.Record(Type.String(), WorkloadSchema),
    phases: Type.Array(PhaseSchema, { minItems: 1, description: "Groups in the order they matter. An earlier one comes back when a workload of it falls behind." }),
    protect: Type.Optional(Type.Object({ maxLossPct: Type.Optional(Percent), per: Type.Optional(Type.Record(Type.String(), Percent)) }, { additionalProperties: false, description: "How much a workload may lose for another's gain. Without a number: the project's own guard margin." })),
    mayRegress: Type.Optional(Type.Array(Name, { uniqueItems: true, description: "Workloads that may get slower. Every other one is protected, also one in no phase." })),
    references: Type.Optional(Type.Array(Type.Object({ workload: Type.String(), value: Type.Number(), source: Type.String({ minLength: 1 }) }, { additionalProperties: false }), { description: "What another implementation reached: a checkpoint, not the goal." })),
    constraints: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "What has to hold besides the numbers, in words for the agents. Checks are the project's." })),
    research: Type.Optional(Type.Object({ lossy: Type.Optional(lit(["never", "propose"] as const)), otherEngines: Type.Optional(Type.Boolean()), sisterProjects: Type.Optional(Type.Boolean()) }, { additionalProperties: false })),
  },
  { additionalProperties: false },
);

export type Workload = Static<typeof WorkloadSchema>;
export type Phase = Static<typeof PhaseSchema>;
export type Profile = Static<typeof ProfileSchema>;

/** loom-distro.json `intent.measure`: which of the project's own numbers a workload's point is. */
export interface Measure {
  /** "perf", "focus:NAME" (commands.perfFocus) or "guard:NAME" (measure.guards). */
  by: string;
  metric: string;
  /** How that number is taken, where the workload asks for it: what differs is another workload. */
  streams?: number;
  cache?: "cold" | "warm";
  sampling?: "greedy" | "sampled";
  drafted?: boolean;
}

export const profileDirs = (o: Pick<LoadOpts, "root" | "env" | "home">) => [path.join(o.root, "config", "profiles"), (o.env ?? process.env).LOOM_PROFILES_DIR || path.join(userConfigDir(o.env, o.home), "profiles")];

export const listProfiles = (o: LoadOpts): NamedFile[] => listNamed(profileDirs(o), o);

/** What is wrong with a profile that its schema cannot say. */
export function profileErrors(p: Profile): string[] {
  const out: string[] = [];
  const known = (id: string, where: string) => p.workloads[id] || out.push(`${where}: no workload ${id}`);
  for (const [id, w] of Object.entries(p.workloads)) {
    if (!/^[a-z][a-z0-9_-]{0,47}$/.test(id)) out.push(`workloads.${id}: a name is lowercase letters, digits, _ and -`);
    if (w.prompt && w.context) out.push(`workloads.${id}: prompt or context, not both: one workload varies one length`);
  }
  const seen = new Set<string>();
  for (const f of p.phases) {
    for (const id of f.workloads) {
      known(id, `phase ${f.name}`);
      if (seen.has(id)) out.push(`phase ${f.name}: ${id} is in an earlier phase already`);
      seen.add(id);
    }
    if (!!f.weights !== (f.by === "weights")) out.push(`phase ${f.name}: weights go with by: "weights", and only with it`);
    for (const id of Object.keys(f.weights ?? {})) if (!f.workloads.includes(id)) out.push(`phase ${f.name}: a weight for ${id}, which is not in it`);
  }
  for (const id of Object.keys(p.protect?.per ?? {})) known(id, "protect.per");
  for (const id of p.mayRegress ?? []) {
    known(id, "mayRegress");
    if (p.protect?.per?.[id] !== undefined) out.push(`${id} is in protect.per and in mayRegress`);
  }
  const ids = new Set(Object.keys(p.workloads).flatMap((id) => points(p, id).map((x) => x.id)));
  for (const r of p.references ?? []) if (!ids.has(r.workload)) out.push(`references: no workload ${r.workload} (with a length, e.g. ${[...ids][0]})`);
  return out;
}

/** A profile by name with what it extends (objects merge, lists replace, null removes), checked. */
export function loadProfile(name: string, o: LoadOpts): Profile {
  const p = loadNamed("profile", name, listProfiles(o), overlay, o);
  const errors = schemaErrors(ProfileSchema, p, `profile ${name}`);
  if (!errors.length) errors.push(...profileErrors(p).map((e) => `profile ${name} ${e}`));
  if (errors.length) throw new Error(errors.join("\n"));
  return p;
}

/** What is measured one by one: each length of a workload, or the workload when it has none. */
export function points(p: Profile, id: string): Array<{ id: string; workload: string; tokens?: number }> {
  const w = p.workloads[id];
  const lengths = w.prompt ?? w.context;
  return lengths ? lengths.map((tokens) => ({ id: `${id}@${tokens}`, workload: id, tokens })) : [{ id, workload: id }];
}

export const betterIs = (w: Workload): "higher" | "lower" => w.better ?? (higherIsBetter(w.metric) ? "higher" : "lower");

/** The most a workload may lose for another's gain, percent: null, it may; undefined, the project's guard margin. */
export const maxLossPct = (p: Profile, id: string): number | null | undefined => (p.mayRegress?.includes(id) ? null : (p.protect?.per?.[id] ?? p.protect?.maxLossPct));

export interface Point {
  id: string;
  workload: string;
  tokens?: number;
  /** How this project measures it. */
  measure?: Measure;
  /** What the workload asks for and the project does not say of its number. */
  unsaid?: string[];
  /** Why it cannot be measured here. */
  missing?: string;
}

/**
 * Every point of a profile with the project's number for it. One without a mapping, whose command is not there, or whose
 * number is taken another way, is said to be not measurable: a similar number never stands in for it.
 */
export function measurable(p: Profile, cfg: Pick<LoomConfig, "intent" | "commands" | "measure">): Point[] {
  const map = cfg.intent.measure ?? {};
  return Object.entries(p.workloads).flatMap(([id, w]) =>
    points(p, id).map((x): Point => {
      const m = map[x.id];
      if (!m) return { ...x, missing: map[id] ? `intent.measure.${id} does not say for which length: name it ${x.id}` : `no intent.measure.${x.id}` };
      if (typeof m.by !== "string" || typeof m.metric !== "string") return { ...x, missing: `intent.measure.${x.id} needs by and metric` };
      const [kind, name] = m.by.split(":");
      const g = cfg.measure.guards.find((y) => y.name === name);
      const there = kind === "perf" ? !!cfg.commands.perf : kind === "focus" ? !!cfg.commands.perfFocus?.[name] : kind === "guard" && !!g;
      if (!there) return { ...x, missing: `intent.measure.${x.id} says ${m.by}, which this project does not have` };
      if (g?.metrics?.length && !g.metrics.includes(m.metric)) return { ...x, missing: `guard ${name} does not report ${m.metric} (${g.metrics.join(", ")})` };
      const want = { ...w, streams: w.streams ?? 1 };
      const has = { ...m, streams: m.streams ?? (want.streams === 1 ? 1 : undefined) };
      const asked = (["streams", "cache", "sampling", "drafted"] as const).filter((k) => want[k] !== undefined);
      const other = asked.find((k) => has[k] !== undefined && has[k] !== want[k]);
      if (other) return { ...x, missing: `intent.measure.${x.id} is taken with ${other} ${has[other]}, the workload asks for ${want[other]}` };
      const unsaid = asked.filter((k) => has[k] === undefined).map((k) => `${k} ${want[k]}`);
      return { ...x, measure: m, ...(unsaid.length ? { unsaid } : {}) };
    }),
  );
}

const k = (n: number) => (n >= 1048576 && n % 1048576 === 0 ? `${n / 1048576}M` : n >= 1024 && n % 1024 === 0 ? `${n / 1024}K` : String(n));

/** One workload's shape in a few words. */
export function shape(w: Workload): string {
  const at = w.prompt ? `reads ${w.prompt.map(k).join(", ")}` : w.context ? `with ${w.context.map(k).join(", ")} in context` : "";
  return [at, w.generate ? `writes ${w.generate}` : "", (w.streams ?? 1) > 1 ? `${w.streams} at once` : "", w.cache ? `${w.cache} cache` : "", w.sampling ?? "", w.drafted === undefined ? "" : w.drafted ? "drafted" : "not drafted"].filter(Boolean).join("; ");
}

const BY = { order: "in this order", limit: "the one farthest from its hardware limit first", weights: "by weight" } as const;

/** `loom-pi profiles show`: what matters in which order, what is protected, and what this project can measure of it. */
export function formatProfile(p: Profile, here?: Point[]): string {
  const out = [`${p.name} v${p.version}: ${p.description}`, "", "Phases:"];
  p.phases.forEach((f, i) => {
    const by = f.by ?? "order";
    const ws = f.workloads.map((w) => (by === "weights" ? `${w} ${f.weights?.[w] ?? 0}` : w)).join(", ");
    out.push(`  ${i + 1}. ${f.name}: ${ws}${f.workloads.length > 1 ? ` (${BY[by]})` : ""}${i < p.phases.length - 1 ? `; on to ${p.phases[i + 1].name} ${f.next ? `at ${f.next.ofLimitPct}% of the limit` : "when no open work for it is worth it"}` : ""}`);
  });
  out.push("", "Workloads:");
  for (const [id, w] of Object.entries(p.workloads)) {
    const loss = maxLossPct(p, id);
    out.push(`  ${id}: ${w.what}`, `    ${w.metric}, ${betterIs(w)} is better; ${shape(w)}; ${loss === null ? "may get slower" : loss === undefined ? "protected by the project's guard margin" : `may lose at most ${loss}%`}`);
    for (const x of here?.filter((y) => y.workload === id) ?? []) out.push(`    ${x.measure ? `${x.id}: ${x.measure.by} ${x.measure.metric}${x.unsaid ? ` (the project does not say that it is: ${x.unsaid.join(", ")})` : ""}` : `${x.id}: not measurable here (${x.missing})`}`);
  }
  for (const r of p.references ?? []) out.push(`reference ${r.workload}: ${r.value} (${r.source})`);
  if (p.constraints?.length) out.push("", "Has to hold:", ...p.constraints.map((c) => `  - ${c}`));
  const s = p.research;
  if (s) out.push("", `Research: ${[s.lossy ? `lossy changes: ${s.lossy}` : "", s.otherEngines === undefined ? "" : `other engines: ${s.otherEngines ? "yes" : "no"}`, s.sisterProjects === undefined ? "" : `sister projects: ${s.sisterProjects ? "yes" : "no"}`].filter(Boolean).join("; ")}`);
  return out.join("\n");
}

/** `loom-pi profiles [list | show [NAME] [--json] | validate [NAME...]]`. Reads only. Returns the exit code. */
export function profilesCmd(args: string[], io: LoadOpts & { cfg?: LoomConfig; active?: string; json?: boolean; out: (s: string) => void }): number {
  const [sub = "list", ...rest] = args;
  const all = listProfiles(io);
  const active = io.active ?? io.cfg?.intent.profile;
  if (sub === "list" || sub === "validate") {
    let bad = 0;
    for (const f of all.filter((x) => sub === "list" || !rest.length || rest.includes(x.name))) {
      try {
        const p = loadProfile(f.name, io);
        io.out(`${sub === "validate" ? "ok    " : ""}${f.name}${f.name === active ? " (this project's)" : ""}${f.source === "user" ? ` [${f.shadows ? "yours, in place of the shipped one" : "yours"}]` : ""}: ${p.description}`);
      } catch (e) {
        bad++;
        io.out(`FAIL  ${(e as Error).message}`);
      }
    }
    const none = sub === "validate" ? rest.filter((n) => !all.some((f) => f.name === n)) : [];
    for (const n of none) io.out(`FAIL  no profile ${n}`);
    if (sub === "list") io.out(`Your own: NAME.json in ${profileDirs(io)[1]}, with "extends" for what it starts from.`);
    return bad + none.length ? 1 : 0;
  }
  if (sub !== "show") throw new Error("usage: loom-pi profiles [list | show [NAME] [--json] | validate [NAME...]]");
  const name = rest[0] ?? active;
  if (!name) throw new Error("usage: loom-pi profiles show NAME (this project names none: intent.profile)");
  const p = loadProfile(name, io);
  const here = io.cfg?.intent.measure || name === active ? measurable(p, io.cfg!) : undefined;
  io.out(io.json ? JSON.stringify({ ...p, ...(here ? { here } : {}) }, null, 2) : formatProfile(p, here));
  return 0;
}
