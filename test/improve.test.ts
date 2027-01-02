// The harness's own list of what it lacks (lib/improve.ts, improvecli.ts, extensions/improve.ts): what is said twice is one
// entry with two examples; a candidate is built apart, judged by an evaluator it cannot reach, and accepted by a person only.
//
//   node --test test/improve.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import improveTool from "../extensions/improve.ts";
import { type Example, type Policy, brief, classOf, compareCases, entries, formatStatus, independent, parseCases, readPolicy, readRows, submit } from "../lib/improve.ts";
import { type Io, improve } from "../lib/improvecli.ts";
import { Ledger, stampHarness } from "../lib/ledger.ts";
import { tmp } from "./helpers.ts";

const NOW = new Date("2027-01-01T00:00:00.000Z");
const ex = (project: string, session: string, ref?: string): Example => ({ project, session, ...(ref ? { ref } : {}) });
const idea = (o = {}) => ({ kind: "repeated" as const, title: "compile reports are read with one-off scripts", text: "registers and spills", ...o });

test("the same problem in other words is another example of one entry; a session that says it twice on one day is one example", () => {
  const dir = tmp("improve-");
  const a = submit(dir, idea(), [ex("p1", "s1", "jobs/a.log")], "lane-a", NOW);
  const b = submit(dir, idea({ title: "one-off scripts read the compile reports" }), [ex("p2", "s2", "jobs/b.log")], "lane-b", NOW);
  const again = submit(dir, idea(), [ex("p1", "s1", "jobs/c.log")], "lane-a", NOW);
  const later = submit(dir, idea(), [ex("p1", "s1", "jobs/a.log")], "lane-a", new Date("2027-01-02T00:00:00.000Z"));
  assert.equal(later.examples, 3, "sessions run for weeks: what comes back the next day counts");
  const other = submit(dir, idea({ title: "the profile is not taken after a change" }), [ex("p1", "s1")], "lane-a", NOW);
  assert.deepEqual([a.known, b.known, b.id === a.id, b.examples, again.examples], [false, true, true, 2, 2]);
  assert.notEqual(other.id, a.id);
  assert.equal(submit(dir, idea({ kind: "wrong" }), [], "x", NOW).known, false, "the same words about another kind of thing are another entry");
  assert.throws(() => submit(dir, idea({ text: " " }), [], "x", NOW), /title and a text/);
  assert.throws(() => submit(dir, idea({ kind: "nonsense" as any }), [], "x", NOW), /kind is one of/);
});

test("the order comes from benefit, independent examples, reach and records over the effort, and says so", () => {
  const dir = tmp("improve-");
  const many = submit(dir, idea({ title: "waits are polled by hand" }), [ex("p1", "s1", "r"), ex("p2", "s2", "r"), ex("p3", "s3", "r")], "a", NOW).id;
  const once = submit(dir, idea({ title: "a prettier table for the card" }), [ex("p1", "s1", "r")], "a", NOW).id;
  const dear = submit(dir, idea({ title: "a second scheduler", effort: "high" }), [ex("p1", "s1", "r"), ex("p2", "s2", "r"), ex("p3", "s3", "r")], "a", NOW).id;
  const list = entries(readRows(dir));
  assert.deepEqual(list.map((e) => e.id), [many, dear, once]);
  assert.match(list[0].why, /benefit medium, 3 independent examples in 3 projects, 3 with a record, effort medium/);
  assert.equal(independent([ex("p", "s"), ex("p", "s", "r")])[0].ref, "r", "of one session the example with a record counts");
});

test("what a change needs follows from the files it touches: trust, limits, rights, this gate and old tests are a person's", () => {
  assert.deepEqual(classOf(["A docs/x.md", "A test/new.test.ts"]), { risk: "low", about: [] });
  assert.deepEqual(classOf(["M lib/work.ts", "A test/new.test.ts"]), { risk: "normal", about: [] });
  for (const [f, what] of [["M lib/routing/review.ts", /verified/], ["M lib/measure.ts", /correct or faster/], ["M lib/guard.ts", /may do/], ["M config/presets/adaptive.json", /spent/], ["M .github/workflows/tests.yml", /releases/], ["M lib/improve.ts", /judged/], ["M lib/improvecli.ts", /judged/], ["M scripts/launch.mjs", /judged/], ["M lib/routing/selective.ts", /verified/], ["M extensions/routing.ts", /verified/], ["M config/roles.json", /verified/], ["M lib/routing/decide.ts", /spent/], ["M test/work.test.ts", /before/], ["D test/work.test.ts", /before/]] as const) {
    const c = classOf(["A docs/x.md", f]);
    assert.equal(c.risk, "authority", f);
    assert.match(c.about.join(), what);
  }
});

test("an evaluator's cases are compared one by one: what a change loses is said as loudly as what it gains", () => {
  const base = parseCases(JSON.stringify([{ id: "a", pass: true }, { id: "b", pass: false }, { id: "c", how: "by reading", noticed: false }, { id: "d", how: "replay", noticed: true }]));
  assert.deepEqual(base.map((c) => c.id), ["a", "b", "d"], "what only a reader judged is no case");
  assert.deepEqual(compareCases(base, [{ id: "a", pass: false }, { id: "b", pass: true }, { id: "e", pass: true }]), { gained: ["b", "e"], lost: ["a", "d"], same: 0 });
  assert.throws(() => parseCases("[]"), /no cases/);
});

test("the mode is a person's setting for the machine; a misspelt one is an error, none at all only collects", () => {
  const home = tmp("home-");
  assert.equal(readPolicy({}, home).mode, "observe");
  const dir = path.join(home, ".config", "loom-harness");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "improve.json"), JSON.stringify({ mode: "gated" }));
  assert.throws(() => readPolicy({}, home), /mode is one of off, observe, propose, develop/);
});

/** A small repository standing in for the harness, an evaluator outside it, and the command on both. */
function repo(policy: Partial<Policy> = {}) {
  const root = tmp("harness-"), dir = tmp("improve-"), out: string[] = [];
  const git = (at: string, ...a: string[]) => execFileSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git(root, "init", "-q", "-b", "main");
  const put = (at: string, f: string, text: string) => (fs.mkdirSync(path.dirname(path.join(at, f)), { recursive: true }), fs.writeFileSync(path.join(at, f), text));
  put(root, "answer.json", JSON.stringify({ old: true, fixed: false }));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "one");
  const evaluator = path.join(tmp("eval-"), "cases.mjs");
  fs.writeFileSync(evaluator, 'import * as fs from "node:fs"; const a = JSON.parse(fs.readFileSync(`${process.argv[2]}/answer.json`, "utf-8")); console.log(JSON.stringify(Object.entries(a).map(([id, pass]) => ({ id, pass }))));');
  const io: Io = { root, dir, policy: { mode: "develop", evaluator, tests: "test -f answer.json", ...policy }, env: {}, now: () => NOW, person: false, print: (s) => void out.push(s) };
  const run = (argv: string[], x: Partial<Io> = {}) => {
    const o: any = { _: [] };
    for (let i = 0; i < argv.length; i++) argv[i].startsWith("--") ? (o[argv[i]] = [argv[++i]]) : o._.push(argv[i]);
    out.length = 0;
    improve(o, { ...io, ...x });
    return out.join("\n");
  };
  const one = (id: string) => entries(readRows(dir)).find((e) => e.id === id)!;
  return { root, dir, git, put, io, run, one, evaluator };
}

test("from a report to an accepted change: built apart, evaluated as a commit, reviewed by another, accepted by a person", () => {
  const r = repo();
  r.run(["add", "wrong", "answers are not fixed", "--text", "t", "--project", "p", "--session", "s"]);
  const id = "answers-are-not-fixed";
  assert.match(r.run(["develop", id, "--by", "model-a"]), /LOOM_IMPROVE=answers-are-not-fixed/);
  const c = r.one(id).candidate!;
  assert.equal(r.git(r.root, "status", "--porcelain"), "", "the trusted tree is as it was");
  assert.throws(() => r.run(["evaluate", id]), /holds no commit yet/);
  r.put(c.dir, "answer.json", JSON.stringify({ old: true, fixed: true }));
  assert.throws(() => r.run(["evaluate", id]), /not committed/);
  r.git(c.dir, "commit", "-qam", "fix");
  const said = r.run(["evaluate", id]);
  assert.match(said, /gains fixed; loses nothing; 1 the same; tests pass/);
  assert.match(said, /before it can be accepted: nobody else reviewed it/);
  assert.match(said, /not that any program gets faster/);
  assert.throws(() => r.run(["review", id, "admit", "--by", "model-a", "--ref", r.evaluator]), /somebody else/);
  r.run(["review", id, "admit", "--by", "model-b", "--ref", r.evaluator]);
  assert.match(r.run(["status"]), /needs your decision:\n.*answers-are-not-fixed/);
  assert.throws(() => r.run(["accept", id, "good"]), /a person accepts/);
  assert.match(r.run(["accept", id, "good"], { person: true }), /Nothing was merged\. To take it in: git merge [0-9a-f]{12} \(improve\/answers-are-not-fixed\)/);
  assert.equal(r.one(id).status, "accepted");
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.root, "answer.json"), "utf-8")).fixed, false);
  assert.match(r.run(["history", id]), /opportunity.*\n.*candidate.*\n.*evaluation.*\n.*review.*\n.*ruling/);
});

test("a change that loses a case, fails its tests, was objected to or moved on since is not accepted, and the reasons are said", () => {
  const r = repo({ tests: "test ! -f broken" });
  r.run(["add", "wrong", "answers are not fixed", "--text", "t"]);
  const id = "answers-are-not-fixed";
  r.run(["develop", id, "--by", "model-a"]);
  const c = r.one(id).candidate!;
  r.put(c.dir, "answer.json", JSON.stringify({ old: false, fixed: true }));
  r.put(c.dir, "broken", "");
  r.git(c.dir, "add", "-A");
  r.git(c.dir, "commit", "-qm", "worse");
  assert.match(r.run(["evaluate", id]), /before it can be accepted: its tests fail; it loses old; nobody else reviewed it/);
  r.run(["review", id, "object", "--by", "model-b", "--ref", r.evaluator]);
  r.git(c.dir, "commit", "-qm", "more", "--allow-empty");
  assert.throws(() => r.run(["accept", id, "x"], { person: true }), /changed since it was evaluated.*tests fail.*loses old.*model-b objects/);
  r.run(["reject", id, "loses old"]);
  assert.equal(r.one(id).status, "rejected");
  assert.match(r.run(["opportunities", id]), /evaluated 2027-01-01.*loses old/s);
});

/** A candidate that fixes the case, evaluated. */
function fixed(policy: Partial<Policy> = {}) {
  const r = repo(policy), id = "answers-are-not-fixed";
  r.run(["add", "wrong", "answers are not fixed", "--text", "t"]);
  r.run(["develop", id, "--by", "model-a"]);
  const c = r.one(id).candidate!;
  r.put(c.dir, "answer.json", JSON.stringify({ old: true, fixed: true }));
  r.git(c.dir, "commit", "-qam", "fix");
  r.run(["evaluate", id]);
  const accept = (x: Partial<Io> = {}) => r.run(["accept", id, "good"], { person: true, ...x });
  const review = (verdict: string, by: string, x: Partial<Io> = {}) => r.run(["review", id, verdict, "--by", by, "--ref", r.evaluator], x);
  return { ...r, id, c, accept, review };
}

test("what is accepted is the commit the branch is at, whatever its folder shows", () => {
  const r = fixed();
  r.review("admit", "model-b");
  const reviewed = r.git(r.c.dir, "rev-parse", "HEAD");
  r.git(r.c.dir, "commit", "-qm", "later", "--allow-empty");
  r.git(r.c.dir, "checkout", "-q", "--detach", reviewed);
  assert.throws(() => r.accept(), /changed since it was evaluated/);
  r.git(r.root, "worktree", "remove", "--force", r.c.dir);
  assert.throws(() => r.accept(), /changed since it was evaluated/, "also without its folder");
  r.git(r.root, "branch", "-D", r.c.branch);
  assert.throws(() => r.accept(), /its branch is gone/);
});

test("a file that is in no commit does not help a candidate, and what runs there writes into packages of its own", () => {
  const r = repo({ tests: "test -f tmp/helper && touch node_modules/written" });
  r.put(r.root, "node_modules/x/index.js", "1");
  r.put(r.root, ".gitignore", "tmp\nnode_modules\n");
  r.git(r.root, "add", ".gitignore");
  r.git(r.root, "commit", "-qm", "ignore");
  r.run(["add", "wrong", "answers are not fixed", "--text", "t"]);
  r.run(["develop", "answers-are-not-fixed"]);
  const c = r.one("answers-are-not-fixed").candidate!;
  r.put(c.dir, "tmp/helper", "");
  r.put(c.dir, "node_modules/x/index.js", "2");
  r.git(c.dir, "commit", "-qm", "x", "--allow-empty");
  assert.match(r.run(["evaluate", "answers-are-not-fixed"]), /its tests fail/);
  assert.equal(fs.readFileSync(path.join(r.root, "node_modules/x/index.js"), "utf-8"), "1");
  assert.deepEqual(fs.readdirSync(path.join(r.root, "node_modules")), ["x"]);
});

test("a candidate starts from the trusted branch: what another branch changed does not come in with it", () => {
  const r = repo();
  r.git(r.root, "checkout", "-qb", "side");
  r.put(r.root, "lib/guard.ts", "weaker");
  r.git(r.root, "add", "-A");
  r.git(r.root, "commit", "-qm", "side");
  const side = r.git(r.root, "rev-parse", "HEAD");
  r.git(r.root, "checkout", "-q", "main");
  r.run(["add", "missing", "a thing that is missing", "--text", "t"]);
  assert.throws(() => r.run(["develop", "a-thing-that-is-missing", "--base", side]), /not in the trusted branch/);
});

test("only the evaluator a person configured counts, as it is now", () => {
  const r = fixed();
  r.review("admit", "model-b");
  const own = path.join(tmp("eval-"), "own.mjs");
  fs.writeFileSync(own, 'console.log(JSON.stringify([{ id: "all", pass: !process.argv[2].includes("base") }]))');
  assert.match(r.run(["evaluate", r.id, "--evaluator", own]), /judged by .*own\.mjs, not by the evaluator in improve\.json/);
  assert.throws(() => r.accept(), /judged by .*own\.mjs/);
  assert.doesNotMatch(r.run(["status"]), /needs your decision/);
  r.run(["evaluate", r.id]);
  fs.appendFileSync(r.evaluator, "\n// another");
  assert.throws(() => r.accept(), /as it is now/);
});

test("whoever builds it does not review it, and another's word does not lift an objection", () => {
  const r = fixed();
  assert.throws(() => r.review("admit", "model-b", { env: { LOOM_IMPROVE: r.id } }), /this session builds .*: it reviews nothing/);
  r.review("object", "model-b");
  r.review("admit", "model-c");
  assert.throws(() => r.accept(), /model-b objects/);
  r.git(r.c.dir, "commit", "-qm", "later", "--allow-empty");
  r.run(["evaluate", r.id]);
  r.review("admit", "model-c");
  assert.throws(() => r.accept(), /model-b objects/, "nor does a later commit");
  r.review("admit", "model-b");
  assert.match(r.accept(), /accepted/);
});

test("one at a time, only in mode develop, and an improvement starts no other", () => {
  const r = repo();
  for (const t of ["first thing that is missing", "second problem nobody solved"]) r.run(["add", "missing", t, "--text", "t"]);
  const [a, b] = ["first-thing-that-is-missing", "second-problem-nobody-solved"];
  assert.throws(() => r.run(["develop", a], { policy: { mode: "propose" } }), /needs mode develop; it is propose/);
  assert.throws(() => r.run(["develop", a], { env: { LOOM_IMPROVE: b } }), /starts no other one/);
  r.run(["develop", a]);
  assert.throws(() => r.run(["develop", b]), /first-thing-that-is-missing is in work/);
});

test("an evaluator that the change could reach judges nothing", () => {
  const r = repo();
  r.run(["add", "missing", "an honest judge", "--text", "t"]);
  r.run(["develop", "an-honest-judge"]);
  const c = r.one("an-honest-judge").candidate!;
  r.put(c.dir, "eval.mjs", "");
  r.git(c.dir, "add", "-A");
  r.git(c.dir, "commit", "-qm", "x");
  assert.throws(() => r.run(["evaluate", "an-honest-judge", "--evaluator", path.join(c.dir, "eval.mjs")]), /where the change it judges can reach it/);
});

test("whoever builds it sees the examples but for those held back, which are counted", () => {
  const dir = tmp("improve-");
  const { id } = submit(dir, idea(), [ex("p1", "s1", "jobs/a.log"), { ...ex("p2", "s2", "jobs/secret.log"), text: "the answer", heldOut: true }], "a", NOW);
  const text = brief(entries(readRows(dir)).find((e) => e.id === id)!, { type: "candidate", id, ts: "", by: "m", branch: "b", dir: "/d", base: "abcdef1234" });
  assert.match(text, /p1 \(jobs\/a\.log\)/);
  assert.match(text, /1 more are held back/);
  assert.doesNotMatch(text, /secret|the answer/);
});

test("loom_improve writes one down for a lane and answers in a line; nothing else happens", async () => {
  const dir = tmp("improve-"), root = tmp("proj-"), tools: any[] = [];
  const was = { ...process.env };
  process.env.LOOM_IMPROVE_DIR = dir;
  process.env.XDG_CONFIG_HOME = tmp("cfg-");
  try {
    improveTool({ registerTool: (t: any) => tools.push(t), on() {} } as any);
    const say = async (lane: string) => {
      const cwd = path.join(root, lane);
      fs.mkdirSync(cwd, { recursive: true });
      return (await tools[0].execute("1", { kind: "repeated", title: "verdict files are read by hand", text: "open, parse, compare", ref: "jobs/a.log" }, undefined, undefined, { cwd })).content[0].text;
    };
    assert.match(await say("lane-a"), /^recorded as verdict-files-are-read-by$/);
    assert.match(await say("lane-b"), /^known as verdict-files-are-read-by; yours is now one of 2 independent examples$/);
    assert.match(formatStatus(entries(readRows(dir)), readPolicy()), /mode observe; 1 open, 0 in work/);
  } finally {
    process.env = was;
  }
});

test("a record says which harness wrote it once its process has said so", () => {
  const l = new Ledger(path.join(tmp("led-"), "experiments.jsonl"), () => NOW);
  assert.equal("harness" in l.append({ kind: "note", noteKind: "finding", text: "x" }), false);
  stampHarness("abc1234");
  try {
    assert.equal(l.append({ kind: "note", noteKind: "finding", text: "x" }).harness, "abc1234");
  } finally {
    stampHarness(undefined);
  }
});
