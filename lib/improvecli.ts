/** loom-pi improve (docs/improve.md): the list, a candidate in a worktree of its own, its evaluation, and a person's ruling. */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Amount, type Area, type Candidate, type Entry, type Example, type ImproveKind, type NewEntry, type Policy, allows, append, brief, classOf, compareCases, entries, evaluatorError, formatEntry, formatStatus, missing, parseCases, readRows, shaOf, submit } from "./improve.ts";

export const USAGE = `usage: loom-pi improve [status] | opportunities [ID] [--all] [--json] | history [ID]
  add KIND TITLE --text TEXT [--area A] [--cause C] [--proposal P] [--validate V] [--benefit low|medium|high] [--effort low|medium|high] [--project P] [--session S] [--ref R] | add --file FILE
  develop ID [--base REF] [--by MODEL] | evaluate ID [--evaluator FILE] | compare BASE_DIR CANDIDATE_DIR [--evaluator FILE]
  review ID admit|object --by MODEL --ref FILE | accept ID WHY | reject ID WHY | reopen ID WHY`;

export interface Io {
  root: string;
  dir: string;
  policy: Policy;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  /** A person at a terminal, and no agent's shell. */
  person: boolean;
  print: (s: string) => void;
}

type Opts = Record<string, string[] | true | undefined> & { _: string[] };
const one = (o: Opts, k: string): string | undefined => (Array.isArray(o[k]) ? (o[k] as string[]).at(-1) : undefined);

const git = (dir: string, ...a: string[]): string => {
  const r = spawnSync("git", ["-C", dir, ...a], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${a[0]}: ${(r.stderr || r.stdout || String(r.error)).trim().slice(0, 300)}`);
  return r.stdout.trim();
};

/** What the candidate changes against where it started: `A file`, `M file`, `D file`; a renamed file counts as both. */
const changed = (io: Io, c: Candidate, commit: string): string[] => git(io.root, "diff", "--name-status", "--no-renames", `${c.base}..${commit}`).split("\n").filter(Boolean).map((l) => `${l[0]} ${l.split("\t")[1]}`);

function runEvaluator(evaluator: string, tree: string): ReturnType<typeof parseCases> {
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", evaluator, tree, "--json"], { encoding: "utf-8", cwd: path.dirname(evaluator), maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`the evaluator failed on ${tree}: ${(r.stderr || String(r.error)).trim().slice(-300)}`);
  return parseCases(r.stdout);
}

/** A tree of its own at a commit, for as long as it is needed: what somebody left in a working folder is not in it. */
function atCommit<T>(io: Io, commit: string, fn: (tree: string) => T): T {
  const tree = path.join(io.dir, "eval", commit.slice(0, 12));
  if (fs.existsSync(tree)) git(io.root, "worktree", "remove", "--force", tree);
  git(io.root, "worktree", "add", "--detach", tree, commit);
  try {
    copyModules(io.root, tree);
    return fn(tree);
  } finally {
    git(io.root, "worktree", "remove", "--force", tree);
  }
}

/** A worktree has no packages. It gets its own copy: what runs there does not write into those of the running harness. */
function copyModules(root: string, tree: string): void {
  const from = path.join(root, "node_modules"), to = path.join(tree, "node_modules");
  if (fs.existsSync(from) && !fs.existsSync(to)) fs.cpSync(fs.realpathSync(from), to, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
}

/** The commit a candidate's branch is at: what a merge would take in, whatever its folder shows. */
const headOf = (io: Io, c: Candidate): string | undefined => {
  const r = spawnSync("git", ["-C", io.root, "rev-parse", "--verify", "-q", `refs/heads/${c.branch}^{commit}`], { encoding: "utf-8" });
  return r.status === 0 ? r.stdout.trim() : undefined;
};

export function improve(o: Opts, io: Io): void {
  const [sub = "status", id, ...rest] = o._;
  const all = () => entries(readRows(io.dir));
  const find = (): Entry => {
    const e = all().find((x) => x.id === id);
    if (!e) throw new Error(`no such entry: ${id ?? ""} (loom-pi improve opportunities lists them)`);
    return e;
  };
  const by = one(o, "--by") ?? (io.person ? "user" : "agent");
  const ts = io.now().toISOString();
  const needs = (mode: "propose" | "develop", what: string) => {
    if (!allows(io.policy, mode)) throw new Error(`${what} needs mode ${mode}; it is ${io.policy.mode} (~/.config/loom-harness/improve.json, a person's to change)`);
  };
  const fileOf = (f: string) => path.resolve(f.replace(/^~(?=\/)/, io.env.HOME ?? "~"));
  /** What keeps a candidate from being accepted: the branch as it is now, by the evaluator a person configured. */
  const open = (e: Entry): string[] => {
    const own = io.policy.evaluator && fileOf(io.policy.evaluator), ev = e.evaluation;
    const judged = !ev || (own && ev.evaluator === own && fs.existsSync(own) && ev.evaluatorSha === shaOf(own));
    return [...missing(e, e.candidate && headOf(io, e.candidate)), ...(judged ? [] : [`it was judged by ${ev!.evaluator}, not by the evaluator in improve.json as it is now`])];
  };
  const evaluatorOf = (trees: string[]): string => {
    const f = one(o, "--evaluator") ?? io.policy.evaluator;
    if (!f) throw new Error("no evaluator: give --evaluator FILE, or `evaluator` in improve.json");
    const full = fileOf(f), bad = evaluatorError(full, trees);
    if (bad) throw new Error(bad);
    return full;
  };

  if (sub === "status") return io.print(formatStatus(all(), io.policy));
  if (sub === "opportunities") {
    if (o["--json"]) return io.print(JSON.stringify(id ? find() : all(), null, 2));
    if (id) return io.print(formatEntry(find()));
    const list = all().filter((e) => o["--all"] || !["accepted", "rejected", "superseded"].includes(e.status));
    return io.print(list.length ? list.map((e) => `${e.score.toFixed(2).padStart(6)}  ${e.id}  ${e.title.slice(0, 100)}\n        ${e.status}; ${e.why}`).join("\n") : "nothing on the list");
  }
  if (sub === "history") return io.print(readRows(io.dir).filter((r) => r.type !== "example" && (!id || r.id === id)).map((r) => `${r.ts.slice(0, 16)}  ${r.type.padEnd(11)}  ${r.id}  ${r.type === "opportunity" ? r.title : r.type === "candidate" ? `${r.branch} from ${r.base.slice(0, 9)}` : r.type === "evaluation" ? `${r.commit.slice(0, 9)}: gains ${r.gained.length}, loses ${r.lost.length}, tests ${r.testsOk === undefined ? "not run" : r.testsOk ? "pass" : "fail"}` : r.type === "review" ? `${r.verdict} by ${r.by}` : r.type === "ruling" ? `${r.ruling} by ${r.by}: ${r.why}` : ""}`).join("\n") || "nothing yet");
  if (sub === "add") {
    if (io.policy.mode === "off") throw new Error("improvements are switched off (improve.json)");
    const f = one(o, "--file");
    const list: Array<NewEntry & { examples?: Example[] }> = f ? [JSON.parse(fs.readFileSync(f, "utf-8"))].flat() : [{ kind: id as ImproveKind, title: rest.join(" "), text: one(o, "--text") ?? "", area: one(o, "--area") as Area | undefined, cause: one(o, "--cause"), proposal: one(o, "--proposal"), validate: one(o, "--validate"), benefit: one(o, "--benefit") as Amount | undefined, effort: one(o, "--effort") as Amount | undefined, ...(one(o, "--project") ? { examples: [{ project: one(o, "--project")!, session: one(o, "--session") ?? ts, ...(one(o, "--ref") ? { ref: one(o, "--ref") } : {}) }] } : {}) }];
    for (const { examples = [], ...e } of list) {
      const r = submit(io.dir, Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as unknown as NewEntry, examples, by, io.now());
      io.print(`${r.id}: ${r.known ? "was on the list" : "new"}, ${r.examples} independent example${r.examples === 1 ? "" : "s"}`);
    }
    return;
  }
  if (sub === "develop") {
    needs("develop", "building a candidate");
    const e = find();
    // A lane that improves the harness gets this in its environment: it builds what it was given and opens nothing else.
    if (io.env.LOOM_IMPROVE) throw new Error(`this session already works on ${io.env.LOOM_IMPROVE}: an improvement starts no other one`);
    const busy = all().find((x) => ["building", "evaluated", "reviewed"].includes(x.status));
    if (busy) throw new Error(`${busy.id} is in work (${busy.status}): one at a time; rule on it or reject it first`);
    if (["accepted", "superseded", "rejected"].includes(e.status)) throw new Error(`${e.id} is ${e.status}: reopen it first`);
    const base = git(io.root, "rev-parse", "--verify", `${one(o, "--base") ?? "HEAD"}^{commit}`);
    if (spawnSync("git", ["-C", io.root, "merge-base", "--is-ancestor", base, "HEAD"]).status !== 0) throw new Error(`${base.slice(0, 9)} is not in the trusted branch: what it changed would come in with the candidate, and nobody would have looked at it`);
    const dir = path.join(io.dir, "candidates", e.id);
    let branch = `improve/${e.id}`;
    for (let n = 2; spawnSync("git", ["-C", io.root, "rev-parse", "--verify", "-q", `refs/heads/${branch}`]).status === 0; n++) branch = `improve/${e.id}-${n}`;
    if (fs.existsSync(dir)) throw new Error(`${dir} is there from before: look at it, then git worktree remove it`);
    git(io.root, "worktree", "add", "-b", branch, dir, base);
    copyModules(io.root, dir);
    const c: Candidate = { type: "candidate", id: e.id, ts, by, branch, dir, base };
    append(io.dir, c);
    const note = path.join(io.dir, "briefs", `${e.id}.md`);
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, brief(e, c));
    return io.print(`${dir} (${branch}, from ${base.slice(0, 9)})\nbrief: ${note}\nAn agent that builds it starts there with LOOM_IMPROVE=${e.id} in its environment.`);
  }
  if (sub === "compare") {
    const [a, b] = [id, rest[0]].map((p) => path.resolve(p ?? ""));
    if (!id || !rest[0]) throw new Error(USAGE);
    const f = evaluatorOf([a, b]), r = compareCases(runEvaluator(f, a), runEvaluator(f, b));
    return io.print(`gains: ${r.gained.join(", ") || "nothing"}\nloses: ${r.lost.join(", ") || "nothing"}\nthe same: ${r.same}`);
  }
  if (sub === "evaluate") {
    const e = find(), c = e.candidate;
    if (!c) throw new Error(`${e.id}: nothing was built (loom-pi improve develop ${e.id})`);
    if (fs.existsSync(c.dir) && git(c.dir, "status", "--porcelain", "--untracked-files=normal").split("\n").some((l) => l && !/node_modules\/?$/.test(l))) throw new Error(`${c.dir} has changes that are not committed: what is evaluated is a commit`);
    const commit = headOf(io, c);
    if (!commit) throw new Error(`the branch ${c.branch} is gone`);
    if (commit === c.base) throw new Error(`${c.branch} holds no commit yet`);
    const f = evaluatorOf([...(fs.existsSync(c.dir) ? [c.dir] : []), io.root]), sha = shaOf(f);
    const was = atCommit(io, c.base, (tree) => runEvaluator(f, tree));
    const [is, t] = atCommit(io, commit, (tree) => [runEvaluator(f, tree), io.policy.tests ? spawnSync("bash", ["-c", io.policy.tests], { cwd: tree, encoding: "utf-8", maxBuffer: 256 << 20 }) : undefined] as const);
    append(io.dir, { type: "evaluation", id: e.id, ts, by, commit, base: c.base, evaluator: f, evaluatorSha: sha, ...compareCases(was, is), ...(t ? { testsOk: t.status === 0 } : {}), files: changed(io, c, commit) });
    if (t && t.status !== 0) io.print(`${t.stdout}${t.stderr}`.trimEnd().split("\n").slice(-15).join("\n"));
    const after = find(), left = open(after);
    return io.print(`${formatEntry(after)}\n${left.length ? `before it can be accepted: ${left.join("; ")}` : "a person may accept it"}\nThis says that the behaviour changed, not that any program gets faster.`);
  }
  if (sub === "review") {
    const e = find(), verdict = rest[0], ref = one(o, "--ref");
    if (!e.evaluation) throw new Error(`${e.id} was not evaluated: there is nothing to review yet`);
    if (verdict !== "admit" && verdict !== "object") throw new Error("a review admits or objects");
    if (!one(o, "--by") || !ref || !fs.existsSync(ref)) throw new Error("say who reviewed it (--by) and where the review is (--ref FILE)");
    if (io.env.LOOM_IMPROVE) throw new Error(`this session builds ${io.env.LOOM_IMPROVE}: it reviews nothing`);
    if (by === e.candidate!.by) throw new Error(`${by} built it: somebody else reviews it`);
    append(io.dir, { type: "review", id: e.id, ts, by, commit: e.evaluation.commit, verdict, ref: path.resolve(ref) });
    return io.print(`${e.id}: ${by} ${verdict === "admit" ? "admits" : "objects to"} ${e.evaluation.commit.slice(0, 9)}`);
  }
  if (sub === "accept" || sub === "reject" || sub === "reopen") {
    const e = find(), why = rest.join(" ").trim();
    if (!why) throw new Error("say why");
    if (sub === "accept") {
      if (!io.person) throw new Error("a person accepts a change of the harness, at a terminal of their own: no agent does, whatever it was told");
      const left = open(e);
      if (left.length) throw new Error(`${e.id} cannot be accepted: ${left.join("; ")}`);
    }
    append(io.dir, { type: "ruling", id: e.id, ts, by: io.person ? "user" : "agent", ruling: sub === "accept" ? "accepted" : sub === "reject" ? "rejected" : "reopened", why, ...(e.evaluation ? { commit: e.evaluation.commit } : {}) });
    const cls = e.evaluation && classOf(e.evaluation.files);
    return io.print(sub === "accept" ? `${e.id} accepted (${cls!.risk}${cls!.about.length ? `: ${cls!.about.join("; ")}` : ""}). Nothing was merged. To take it in: git merge ${e.evaluation!.commit.slice(0, 12)} (${e.candidate!.branch}); running lanes change over with loom-pi reload, and back by reverting that merge.` : `${e.id} ${sub === "reject" ? "rejected; it stays on record with its evidence" : "is open again"}`);
  }
  throw new Error(USAGE);
}
