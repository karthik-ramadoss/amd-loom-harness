/**
 * The harness's own list of what it lacks, and the way from there to a tested change (docs/improve.md). Agents and people
 * write down what was missing, repeated, wrong or learned; the same thing said again is another example of it, not another
 * entry. An entry is built in a worktree of its own and compared with the trusted tree by an evaluator neither of them
 * contains. What a change may need depends on the files it touches, never on what its author says it is.
 *
 * Nothing here calls a model, starts an agent or changes the harness that runs. One append-only file for the machine
 * ($LOOM_IMPROVE_DIR, ~/.cache/loom-harness/improve), because what one project lacks the next one lacks too.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { globToRegExp } from "./protect.ts";
import { withLock } from "./state.ts";

export const KINDS = { missing: "a capability nobody has", repeated: "the same work done by hand again and again", wrong: "a rule, tool or default that misleads", learned: "knowledge or a procedure that others can use" } as const;
export type ImproveKind = keyof typeof KINDS;
export const AREAS = ["knowledge", "strategy", "behaviour", "economy", "tools"] as const;
export type Area = (typeof AREAS)[number];
/** What may be built; each includes the ones before it. Releasing is a person's, in every mode. */
export const MODES = ["off", "observe", "propose", "develop"] as const;
export type Mode = (typeof MODES)[number];
const LEVEL = { low: 1, medium: 3, high: 8 } as const;
export type Amount = keyof typeof LEVEL;

export interface Example {
  project: string;
  /** What makes it another one, with the day: two reports of one session on one day are one example. */
  session: string;
  /** 2027-01-31. Sessions run for weeks here, and what comes back every day is more than one example. */
  day?: string;
  /** The record that shows it. */
  ref?: string;
  text?: string;
  /** Kept from whoever builds it, and used when it is evaluated. */
  heldOut?: boolean;
}

interface Base {
  id: string;
  ts: string;
  by: string;
}
export interface Opportunity extends Base {
  type: "opportunity";
  kind: ImproveKind;
  area?: Area;
  title: string;
  text: string;
  /** A guess at why it happens. */
  cause?: string;
  proposal?: string;
  benefit: Amount;
  effort: Amount;
  /** How one would see that it worked. */
  validate?: string;
  related?: string[];
}
export interface ExampleRow extends Base, Example {
  type: "example";
}
export interface Candidate extends Base {
  type: "candidate";
  branch: string;
  dir: string;
  /** The commit it starts from and is compared with. */
  base: string;
}
export interface Evaluation extends Base {
  type: "evaluation";
  commit: string;
  base: string;
  evaluator: string;
  evaluatorSha: string;
  gained: string[];
  lost: string[];
  /** Cases neither or both trees pass. */
  same: number;
  /** undefined: no test command was given. */
  testsOk?: boolean;
  files: string[];
}
export interface Review extends Base {
  type: "review";
  commit: string;
  verdict: "admit" | "object";
  ref: string;
}
export interface Ruling extends Base {
  type: "ruling";
  ruling: "accepted" | "rejected" | "superseded" | "reopened";
  why: string;
  commit?: string;
}
export type ImproveRow = Opportunity | ExampleRow | Candidate | Evaluation | Review | Ruling;

export interface Entry extends Opportunity {
  examples: Example[];
  candidate?: Candidate;
  /** Of the candidate as it was last evaluated. */
  evaluation?: Evaluation;
  /** Of this candidate, in order; each says which commit. */
  reviews: Review[];
  ruling?: Ruling;
  status: "open" | "building" | "evaluated" | "reviewed" | "accepted" | "rejected" | "superseded";
  score: number;
  why: string;
}

export const improveDir = (env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string => env.LOOM_IMPROVE_DIR || (env.LOOM_DISTRO_TEST ? path.join(os.tmpdir(), `loom-improve-${process.pid}`) : path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "loom-harness", "improve"));

export interface Policy {
  mode: Mode;
  /** A script outside both trees: `node EVALUATOR CHECKOUT --json` prints [{id, pass}]. */
  evaluator?: string;
  /** Run in the candidate; its exit code is the verdict of its tests. */
  tests?: string;
}

/** The person's own file, beside the other settings of the machine: a lane's configuration cannot raise the mode. */
export function readPolicy(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Policy {
  const file = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "loom-harness", "improve.json");
  let raw: Partial<Policy> = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (e: any) {
    if (e.code !== "ENOENT") throw new Error(`${file}: ${e.message}`);
  }
  if (raw.mode !== undefined && !MODES.includes(raw.mode)) throw new Error(`${file}: mode is one of ${MODES.join(", ")}, not ${JSON.stringify(raw.mode)}`);
  return { ...raw, mode: raw.mode ?? "observe" };
}

export const allows = (p: Policy, mode: Mode): boolean => MODES.indexOf(p.mode) >= MODES.indexOf(mode);

const file = (dir: string) => path.join(dir, "backlog.jsonl");

export function readRows(dir: string): ImproveRow[] {
  let text = "";
  try {
    text = fs.readFileSync(file(dir), "utf-8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((l) => {
    try {
      return l.trim() ? [JSON.parse(l) as ImproveRow] : [];
    } catch {
      return [];
    }
  });
}

export const append = (dir: string, row: ImproveRow): void => {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(file(dir), `${JSON.stringify(row)}\n`);
};

/** The examples that stand for themselves: one of each session and day, with a record before one without. */
export function independent(examples: Example[]): Example[] {
  const by = new Map<string, Example>();
  for (const e of [...examples].sort((a, b) => Number(!!b.ref) - Number(!!a.ref))) {
    const key = [e.project, e.session, e.day ?? ""].join("\0");
    if (!by.has(key)) by.set(key, e);
  }
  return [...by.values()];
}

/** Benefit, how often, how widely and how sure, over the effort. What could go wrong is no term: it decides who has to agree. */
function rank(o: Opportunity, examples: Example[]): { score: number; why: string } {
  const own = independent(examples), n = own.length, projects = new Set(own.map((e) => e.project)).size;
  const often = Math.log2(1 + n), widely = projects >= 3 ? 2 : projects === 2 ? 1.5 : 1, sure = n ? 0.5 + (0.5 * own.filter((e) => e.ref).length) / n : 0.25;
  return { score: (LEVEL[o.benefit] * often * widely * sure) / LEVEL[o.effort], why: `benefit ${o.benefit}, ${n} independent example${n === 1 ? "" : "s"} in ${projects} project${projects === 1 ? "" : "s"}, ${own.filter((e) => e.ref).length} with a record, effort ${o.effort}` };
}

/** Every entry as its rows leave it, the open ones first, best first. */
export function entries(rows: ImproveRow[]): Entry[] {
  const by = new Map<string, Entry>();
  for (const r of rows) {
    if (r.type === "opportunity") {
      const before = by.get(r.id);
      by.set(r.id, { ...(before ?? { examples: [], reviews: [], status: "open" as const }), ...r, score: 0, why: "" });
      continue;
    }
    const e = by.get(r.id);
    if (!e) continue;
    if (r.type === "example") {
      const { type: _t, id: _i, ts: _s, by: _b, ...x } = r;
      e.examples.push(x);
    } else if (r.type === "candidate") Object.assign(e, { candidate: r, evaluation: undefined, reviews: [], ruling: undefined, status: "building" });
    else if (r.type === "evaluation") Object.assign(e, { evaluation: r, status: e.reviews.some((x) => x.commit === r.commit) ? "reviewed" : "evaluated" });
    else if (r.type === "review") Object.assign(e, { reviews: [...e.reviews, r], ...(e.evaluation?.commit === r.commit ? { status: "reviewed" } : {}) });
    else if (r.ruling === "reopened") Object.assign(e, { ruling: undefined, candidate: undefined, evaluation: undefined, reviews: [], status: "open" });
    else Object.assign(e, { ruling: r, status: r.ruling });
  }
  const closed = (e: Entry) => Number(["accepted", "rejected", "superseded"].includes(e.status));
  return [...by.values()].map((e) => ({ ...e, ...rank(e, e.examples) })).sort((a, b) => closed(a) - closed(b) || b.score - a.score || a.id.localeCompare(b.id));
}

const PLAIN = new Set(["the", "and", "for", "with", "from", "into", "not", "that", "this", "its", "are", "has", "when", "what"]);
const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !PLAIN.has(w)));
/** The same problem in other words: most of the shorter title's words are in the other, three at least unless it has fewer. */
function same(a: string, b: string): boolean {
  const [x, y] = [words(a), words(b)].sort((p, q) => p.size - q.size);
  const both = [...x].filter((w) => y.has(w)).length;
  return x.size > 0 && both >= Math.min(3, x.size) && both >= 0.7 * x.size;
}

const slug = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).slice(0, 5).join("-");

export type NewEntry = Omit<Opportunity, "type" | "id" | "ts" | "by" | "benefit" | "effort"> & { id?: string; benefit?: Amount; effort?: Amount };

/**
 * Write one down, or add an example to the one that says the same. A lane that says it twice adds nothing. A rejected
 * entry takes the example too: whoever decided sees that it came back.
 */
export function submit(dir: string, o: NewEntry, examples: Example[], by: string, now = new Date()): { id: string; known: boolean; examples: number } {
  if (!o.title?.trim() || !o.text?.trim()) throw new Error("say what it is: a title and a text");
  if (!(o.kind in KINDS)) throw new Error(`kind is one of ${Object.keys(KINDS).join(", ")}`);
  for (const [k, v] of Object.entries({ benefit: o.benefit, effort: o.effort })) if (v !== undefined && !(v in LEVEL)) throw new Error(`${k} is one of ${Object.keys(LEVEL).join(", ")}`);
  if (o.area && !AREAS.includes(o.area)) throw new Error(`area is one of ${AREAS.join(", ")}`);
  fs.mkdirSync(dir, { recursive: true });
  return withLock(dir, () => {
    const all = entries(readRows(dir)), ts = now.toISOString();
    const hit = (o.id ? all.find((e) => e.id === o.id) : undefined) ?? all.find((e) => e.kind === o.kind && same(e.title, o.title));
    let id = hit?.id ?? o.id ?? slug(o.title);
    if (!hit) {
      for (let n = 2; !o.id && all.some((e) => e.id === id); n++) id = `${slug(o.title)}-${n}`;
      append(dir, { benefit: "medium", effort: "medium", ...o, type: "opportunity", id, ts, by });
    }
    const had = hit?.examples ?? [], added: Example[] = [];
    for (const e of examples) {
      const x = { ...e, day: e.day ?? ts.slice(0, 10) };
      if ([...had, ...added].some((h) => h.project === x.project && h.session === x.session && h.day === x.day && h.ref === x.ref)) continue;
      added.push(x);
      append(dir, { type: "example", id, ts, by, ...x });
    }
    return { id, known: !!hit, examples: independent([...had, ...added]).length };
  });
}

/* ------------------------------------------------------------------------------------------ */
/* what a change touches                                                                        */

/** What a person has to agree to, whatever the rest of a change is: files that hold trust, limits, rights or this gate. */
const AUTHORITY: Record<string, string[]> = {
  "what counts as verified": ["lib/routing/{review,selective,slots,resolve,verification,proof,bounds}.ts", "extensions/routing.ts", "config/roles.json", "lib/discover/verify.ts", "proofs/**"],
  "what counts as correct or faster": ["lib/{measure,stats,guards,gate,numericgate,determinism,trial,submitverdict,mainpromote,approval,championcheck,calibrate}.ts"],
  "what an agent may do": ["lib/{guard,protect,orchguard,laneisolation,toolfilter}.ts", "extensions/{loom-guard,tool-filter}.ts", "lib/host/**"],
  "what may be spent": ["lib/routing/{budget,economics,decide,run}.ts", "config/presets/**", "config/models.json", "config/claude-prices.json"],
  "releases": ["lib/release*.ts", "lib/devrelease.ts", "lib/autorelease.ts", ".github/**"],
  "how improvements are judged": ["lib/{improve,improvecli}.ts", "extensions/improve.ts", "scripts/launch.mjs"],
};
const LOW = ["docs/**", "*.md", "skills/**", "templates/**"];
const expand = (g: string): string[] => {
  const m = /^(.*)\{([^}]*)\}(.*)$/.exec(g);
  return m ? m[2].split(",").map((x) => m[1] + x + m[3]) : [g];
};
const matches = (globs: string[], f: string) => globs.flatMap(expand).some((g) => globToRegExp(g).test(f));

export interface ChangeClass {
  risk: "low" | "normal" | "authority";
  /** What of it a person decides, and the files it is about. */
  about: string[];
}

/** `M` and `D` before a name: changed and removed; tests that are only added are no risk. */
export function classOf(files: string[]): ChangeClass {
  const about = Object.entries(AUTHORITY).flatMap(([what, globs]) => {
    const hit = files.map((f) => f.slice(2)).filter((f) => matches(globs, f));
    return hit.length ? [`${what}: ${hit.join(", ")}`] : [];
  });
  const weaker = files.filter((f) => /^[MD] test\//.test(f)).map((f) => f.slice(2));
  if (weaker.length) about.push(`tests that were there before: ${weaker.join(", ")}`);
  if (about.length) return { risk: "authority", about };
  return { risk: files.every((f) => matches(LOW, f.slice(2)) || /^A test\//.test(f)) ? "low" : "normal", about: [] };
}

/* ------------------------------------------------------------------------------------------ */
/* evaluation                                                                                   */

export interface Case {
  id: string;
  pass: boolean;
}

/** An evaluator's answer: `pass`, or `noticed` as autonomy replays say it. Cases only a person judged are left out. */
export function parseCases(out: string): Case[] {
  const raw = JSON.parse(out) as Array<Record<string, unknown>>;
  if (!Array.isArray(raw) || !raw.length) throw new Error("the evaluator printed no cases");
  return raw.flatMap((r) => (r.how !== undefined && r.how !== "replay" ? [] : [{ id: String(r.id), pass: (r.pass ?? r.noticed) === true }]));
}

/** A case only one tree answered counts as not passed in the other. */
export function compareCases(base: Case[], candidate: Case[]): { gained: string[]; lost: string[]; same: number } {
  const was = new Map(base.map((c) => [c.id, c.pass])), is = new Map(candidate.map((c) => [c.id, c.pass]));
  const ids = [...new Set([...was.keys(), ...is.keys()])];
  return { gained: ids.filter((i) => is.get(i) && !was.get(i)), lost: ids.filter((i) => was.get(i) && !is.get(i)), same: ids.filter((i) => !!is.get(i) === !!was.get(i)).length };
}

export const shaOf = (f: string): string => createHash("sha256").update(fs.readFileSync(f)).digest("hex").slice(0, 16);

/** Why an evaluator cannot judge a candidate: one that the candidate can change proves nothing. */
export function evaluatorError(evaluator: string, trees: string[]): string | undefined {
  const real = (p: string) => fs.realpathSync(p);
  if (!fs.existsSync(evaluator)) return `no evaluator ${evaluator}`;
  const inside = trees.find((t) => !path.relative(real(t), real(evaluator)).startsWith(".."));
  return inside && `the evaluator lies in ${inside}, where the change it judges can reach it`;
}

/** What still keeps a candidate from being accepted; [] when a person may. */
export function missing(e: Entry, head: string | undefined): string[] {
  const ev = e.evaluation;
  if (!e.candidate) return ["nothing was built"];
  if (!ev) return ["it was not evaluated"];
  const out: string[] = [];
  if (!head) out.push("its branch is gone");
  else if (head !== ev.commit) out.push(`it changed since it was evaluated (${ev.commit.slice(0, 9)}, now ${head.slice(0, 9)})`);
  if (ev.testsOk !== true) out.push(ev.testsOk === false ? "its tests fail" : "its tests were not run");
  if (ev.lost.length) out.push(`it loses ${ev.lost.join(", ")}`);
  if (!e.reviews.some((r) => r.commit === ev.commit)) out.push("nobody else reviewed it");
  // An objection stands until the one who made it admits; neither another's word nor a later commit lifts it.
  const last = new Map(e.reviews.map((r) => [r.by, r]));
  for (const r of last.values()) if (r.verdict === "object") out.push(`${r.by} objects (${r.ref})`);
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* text                                                                                         */

/** What whoever builds it is told. Held-out examples are counted and not shown. */
export function brief(e: Entry, c: Candidate): string {
  const own = independent(e.examples), shown = own.filter((x) => !x.heldOut), list = (xs: string[]) => xs.map((x) => `- ${x}`).join("\n");
  return `# ${e.title}

Entry ${e.id} of the harness's own list (loom-pi improve). Work only in ${c.dir}, branch ${c.branch}, which starts from ${c.base.slice(0, 9)}. No running lane uses it.

## What is wrong
${e.text}
${e.cause ? `\nPossible cause, a guess: ${e.cause}\n` : ""}${e.proposal ? `\nProposed: ${e.proposal}\n` : ""}
## Examples
${shown.length ? list(shown.map((x) => [`${x.project}${x.ref ? ` (${x.ref})` : ""}`, x.text].filter(Boolean).join(": "))) : "none that may be shown"}
${own.length > shown.length ? `${own.length - shown.length} more are held back for the evaluation: do not look for them.\n` : ""}
## Before you write code
Write down what you expect to change, how one would see it${e.validate ? ` (${e.validate})` : ""}, and what could get worse. Take the least that solves it: a record, a setting or a procedure before code, an existing tool before a new one.

## Rules
- Add a test that fails without the change. Do not weaken, skip or remove one.
- A change to trust, correctness, tolerances, rights, budgets, releases or this gate needs a person, and so does one that touches tests that were there before.
- You do not evaluate, review or release it. When it is committed: loom-pi improve evaluate ${e.id}
`;
}

const day = (ts: string) => ts.slice(0, 10);
export function formatEntry(e: Entry): string {
  const ev = e.evaluation, cls = ev && classOf(ev.files);
  return [
    `${e.id}  ${e.title}`,
    `  ${e.kind}${e.area ? `, ${e.area}` : ""}; ${e.status}; score ${e.score.toFixed(2)}: ${e.why}`,
    `  ${e.text.replace(/\s+/g, " ")}`,
    ...(e.cause ? [`  possible cause: ${e.cause}`] : []),
    ...(e.proposal ? [`  proposed: ${e.proposal}`] : []),
    ...(e.validate ? [`  to validate: ${e.validate}`] : []),
    ...(e.related?.length ? [`  related: ${e.related.join(", ")}`] : []),
    ...(e.candidate ? [`  built in ${e.candidate.dir} (${e.candidate.branch}, from ${e.candidate.base.slice(0, 9)})`] : []),
    ...(ev ? [`  evaluated ${day(ev.ts)} at ${ev.commit.slice(0, 9)}: gains ${ev.gained.join(", ") || "nothing"}; loses ${ev.lost.join(", ") || "nothing"}; ${ev.same} the same; tests ${ev.testsOk === undefined ? "not run" : ev.testsOk ? "pass" : "fail"}; by ${ev.evaluator}`, `  touches ${ev.files.length} files, ${cls!.risk}${cls!.about.length ? ` (${cls!.about.join("; ")})` : ""}`] : []),
    ...e.reviews.map((r) => `  reviewed at ${r.commit.slice(0, 9)} by ${r.by}: ${r.verdict} (${r.ref})`),
    ...(e.ruling ? [`  ${e.ruling.ruling} ${day(e.ruling.ts)} by ${e.ruling.by}: ${e.ruling.why}`] : []),
  ].join("\n");
}

export function formatStatus(all: Entry[], p: Policy, open = (e: Entry) => missing(e, e.evaluation?.commit)): string {
  const n = (...s: Entry["status"][]) => all.filter((e) => s.includes(e.status));
  const waiting = n("evaluated", "reviewed").filter((e) => e.status === "reviewed" && !open(e).length);
  const line = (e: Entry) => `  ${e.score.toFixed(2).padStart(6)}  ${e.id}  ${e.title.slice(0, 90)}`;
  return [
    `improve: mode ${p.mode}; ${n("open").length} open, ${n("building", "evaluated", "reviewed").length} in work, ${n("accepted").length} accepted, ${n("rejected").length} rejected`,
    ...(waiting.length ? ["needs your decision:", ...waiting.map(line)] : []),
    ...(n("building", "evaluated", "reviewed").length ? ["in work:", ...n("building", "evaluated", "reviewed").map((e) => `${line(e)} (${e.status})`)] : []),
    ...(n("open").length ? ["open, best first:", ...n("open").slice(0, 5).map(line)] : []),
  ].join("\n");
}
