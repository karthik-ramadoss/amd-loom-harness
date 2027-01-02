// The campaign file (docs/profiles.md "The campaign file"): what the user wants of a project now, who may change it, and
// that it outlives time, restarts and changed profiles. Temp folders and a fixed clock; nothing runs.
//
//   node --test test/campaignfile.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { type CampaignIo, campaignCmd, campaignFile, intentBrief, intentConstraint, intentLines, intentOf, lanesOf, mayLose, until } from "../lib/campaignfile.ts";
import { recordAgent } from "../lib/agents.ts";
import { resolveConfig } from "../lib/config.ts";
import { pending } from "../lib/inbox.ts";
import { tmp } from "./helpers.ts";

const ROOT = path.join(import.meta.dirname, "..");
const at = (h: number, m = 0) => new Date(Date.UTC(2027, 0, 2, h, m));

function project(raw: Record<string, unknown> = {}) {
  const profiles = tmp("profiles-");
  const load = { root: ROOT, env: { LOOM_PROFILES_DIR: profiles }, home: "/h" };
  const cfg = resolveConfig({ workspace: ".", ...raw }, { cwd: tmp("lane-") });
  const out: string[] = [];
  const io = (now: Date, o: Partial<CampaignIo> = {}): CampaignIo => ({ cfg, load, env: {}, now: () => now, person: true, sender: "user", out: (s) => out.push(s), ...o });
  const run = (now: Date, args: string[], opts: Record<string, string> = {}, o: Partial<CampaignIo> = {}) => ((out.length = 0), campaignCmd({ _: args, ...Object.fromEntries(Object.entries(opts).map(([k, v]) => [k, [v]])) }, io(now, o)), out.join("\n"));
  return { cfg, load, profiles, run, now: (d: Date) => intentOf(cfg, d, load) };
}

test("without a profile nothing is said; the project's own default counts until somebody chooses", () => {
  const p = project();
  assert.equal(p.now(at(1)), undefined);
  assert.equal(intentBrief(p.cfg, at(1), p.load), undefined);
  const d = project({ intent: { profile: "coding" } });
  assert.deepEqual([d.now(at(1))!.profile.name, d.now(at(1))!.set.by], ["coding", "loom-distro.json"]);
  d.run(at(2), ["set", "prefill"]);
  assert.deepEqual([d.now(at(3))!.profile.name, d.now(at(3))!.set], ["prefill", { ts: at(2).toISOString(), by: "user" }]);
});

test("a focus comes first until it expires, with no process to end it; resume-profile ends it sooner", () => {
  const p = project();
  p.run(at(1), ["set", "prefill"]);
  const plain = p.now(at(1))!.order;
  assert.deepEqual(plain.slice(0, 2), ["read_short", "read_long"]);
  p.run(at(2), ["steer"], { "--focus": "four_chats,write_long", "--for": "3h" });
  assert.deepEqual(p.now(at(4, 59))!.order.slice(0, 3), ["four_chats", "write_long", "read_short"]);
  assert.match(intentLines(p.now(at(4))!)[1], /^First until 01-02 05:00 UTC: four_chats, write_long\./);
  assert.deepEqual(p.now(at(5))!.order, plain, "the same file, read after its end");
  assert.equal(p.now(at(5))!.focus, undefined);
  p.run(at(6), ["steer"], { "--focus": "four_chats", "--for": "1d" });
  p.run(at(7), ["resume-profile"]);
  assert.deepEqual(p.now(at(8))!.order, plain);
});

test("a restart, and a profile file that was changed or removed meanwhile, lose nothing of what was chosen", () => {
  const p = project();
  fs.writeFileSync(path.join(p.profiles, "mine.json"), JSON.stringify({ name: "mine", version: 1, extends: "prefill", description: "mine", protect: { maxLossPct: 1 }, mayRegress: ["first_word"] }));
  p.run(at(1), ["set", "mine"], { "--say": "reading first, nothing else may lose more than 1%" }, { person: false, sender: "proj-overseer" });
  p.run(at(2), ["phase", "long"]);
  const before = intentBrief(p.cfg, at(3), p.load)!;
  fs.rmSync(path.join(p.profiles, "mine.json"));
  assert.equal(intentBrief(resolveConfig({ workspace: p.cfg.workspace }, { cwd: "/" }), at(3), p.load), before);
  assert.match(before, /^What this project is to be made fast for: mine v1, .* Set by proj-overseer 01-02 01:00 UTC, in the user's words: "reading first, nothing else/);
  assert.match(before, /\nNow: long \(read_long\)\. Later: rest/);
  assert.match(before, /no more than read_short 1%, .*May get slower: first_word\./);
  fs.writeFileSync(path.join(p.profiles, "long-text.json"), JSON.stringify({ name: "long-text", version: 1, extends: "prefill", description: "a\n\nb\n".repeat(20), constraints: Array(20).fill("x\ny ".repeat(50)), research: { lossy: "never" } }));
  const q = project();
  fs.copyFileSync(path.join(p.profiles, "long-text.json"), path.join(q.profiles, "long-text.json"));
  q.run(at(1), ["set", "long-text"], { "--say": "a\nb ".repeat(200) });
  q.run(at(1), ["steer"], { "--focus": "read_long", "--for": "3h", "--say": "x\ny" });
  assert.ok(intentBrief(q.cfg, at(2), q.load)!.split("\n").length <= 12, "at most twelve lines, whatever is in them");
  // Another profile starts at its own first phase.
  p.run(at(4), ["set", "long-context"]);
  assert.equal(p.now(at(5))!.phase.name, "long");
  p.run(at(4), ["set", "prefill"]);
  assert.equal(p.now(at(5))!.phase.name, "short");
});

test("work that is handed over gets what comes first and what is protected, in one line", () => {
  const p = project();
  assert.equal(intentConstraint(p.cfg, at(1), p.load), undefined);
  p.run(at(1), ["set", "prefill"]);
  p.run(at(2), ["steer"], { "--focus": "four_chats", "--for": "1h" });
  assert.match(intentConstraint(p.cfg, at(2), p.load)!, /^First until 01-02 03:00 UTC: four_chats\. .*Now: short \(read_short\)\. Later: [^\n]* Every workload is protected: [^\n]*$/);
  assert.doesNotMatch(intentConstraint(p.cfg, at(4), p.load)!, /First until/);
});

test("a focus can protect what the profile lets go, and never lets go what it protects", () => {
  const p = project();
  fs.writeFileSync(path.join(p.profiles, "mine.json"), JSON.stringify({ name: "mine", version: 1, extends: "prefill", description: "mine", protect: { per: { write_short: 1 } }, mayRegress: ["first_word"] }));
  p.run(at(1), ["set", "mine"]);
  p.run(at(2), ["steer"], { "--focus": "read_long", "--for": "2h", "--protect": "first_word,write_short" });
  const [now, later] = [p.now(at(3))!, p.now(at(5))!];
  assert.deepEqual([mayLose(now, "first_word"), mayLose(now, "write_short")], [{ free: false, guard: true }, { free: false, guard: true, maxPct: 1 }], "the tighter of the two counts");
  assert.deepEqual([mayLose(later, "first_word"), mayLose(later, "write_short")], [{ free: true, guard: false }, { free: false, guard: false, maxPct: 1 }]);
});

test("who may change it: the user; who passes it on gives their words; a lane never", () => {
  const p = project();
  assert.throws(() => p.run(at(1), ["set", "prefill"], {}, { person: false, sender: "proj-overseer" }), /needs their words: --say/);
  assert.throws(() => p.run(at(1), ["set", "prefill"], { "--say": "x" }, { person: false, sender: "x", env: { LOOM_DISTRO_ROOT: "/x" } }), /a lane does not change what the user wants/);
  assert.equal(fs.existsSync(campaignFile(p.cfg)), false);
  assert.match(p.run(at(1), ["status"], {}, { person: false, env: { LOOM_DISTRO_ROOT: "/x" } }), /has no profile/, "a lane may read it");
});

test("what is refused: unknown names, no end, and nothing that could raise a limit", () => {
  const p = project();
  assert.throws(() => p.run(at(1), ["steer"], { "--focus": "read_long", "--for": "3h" }), /has no profile yet/);
  p.run(at(1), ["set", "prefill"]);
  assert.throws(() => p.run(at(1), ["set", "nope"]), /no profile nope/);
  assert.throws(() => p.run(at(1), ["phase", "nope"]), /prefill has no phase nope \(short, long, rest\)/);
  assert.throws(() => p.run(at(1), ["steer"], { "--focus": "nope", "--for": "3h" }), /has no workload nope/);
  for (const span of ["", "3", "0h", "-1h", "31d", "3h; rm"]) assert.throws(() => p.run(at(1), ["steer"], { "--focus": "read_long", "--for": span }), /--for takes a time/, span);
  assert.equal(until("90m", at(1)), at(2, 30).toISOString());
  const lines = fs.readFileSync(campaignFile(p.cfg), "utf-8").trim().split("\n");
  assert.equal(lines.length, 1, "what was refused left no line");
  assert.deepEqual(Object.keys(JSON.parse(lines[0])).sort(), ["by", "profile", "ts", "type"]);
});

test("a change is told to the lanes that share the file; what was so at an earlier time can still be said", () => {
  const shared = path.join(tmp("project-"), "campaign.jsonl");
  const [a, b, c] = [project({ intent: { file: shared } }), project({ intent: { file: shared } }), project()];
  const told: string[] = [];
  a.run(at(1), ["set", "prefill"], {}, { tell: (t) => told.push(t) });
  a.run(at(2), ["steer"], { "--focus": "four_chats", "--for": "1h" }, { tell: (t) => told.push(t) });
  a.run(at(2), ["status"], {}, { tell: (t) => told.push(t) });
  assert.equal(told.length, 2, "looking changes nothing");
  assert.match(told[1], /^What matters has changed\. What this project is to be made fast for: prefill[\s\S]*\nFirst until 01-02 03:00 UTC: four_chats/);
  const cfgs = Object.fromEntries([a, b, c].map((p) => [p.cfg.workspace, p.cfg]));
  const load = (d: string) => cfgs[d] ?? assert.fail("gone");
  assert.deepEqual(lanesOf(a.cfg, [...Object.keys(cfgs), "/gone"], load), [a.cfg.stateDir, b.cfg.stateDir]);
  assert.doesNotMatch(intentBrief(a.cfg, at(1, 30), a.load)!, /First until/);
  assert.match(intentBrief(a.cfg, at(2, 30).toISOString(), a.load)!, /First until/);
});

test("loom-pi campaign: every registered lane that names the same file gets the change in its inbox, no other", () => {
  const dir = tmp("project-");
  const registry = path.join(dir, "agents.json");
  for (const [name, raw] of Object.entries({ a: { intent: { file: "../campaign.jsonl" } }, b: { intent: { file: "../campaign.jsonl" } }, other: {} })) {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, "loom-distro.json"), JSON.stringify({ workspace: ".", ...raw }));
    recordAgent(registry, { name, kind: "loom-pi", project: "p", dir: path.join(dir, name) } as any);
  }
  const run = (...a: string[]) => spawnSync(process.execPath, [path.join(ROOT, "scripts", "launch.mjs"), "campaign", ...a], { cwd: path.join(dir, "a"), encoding: "utf-8", env: { ...process.env, LOOM_AGENTS_FILE: registry, LOOM_MAIL_ROLE: "proj-overseer", LOOM_DISTRO_ROOT: "" } });
  const r = run("set", "prefill", "--say", "prefill first");
  assert.equal(r.status, 0, r.stderr);
  const got = Object.fromEntries(["a", "b", "other"].map((n) => [n, pending(path.join(dir, n, ".loom-distro"))]));
  assert.deepEqual([got.a.length, got.b.length, got.other.length], [1, 1, 0]);
  assert.deepEqual([got.b[0].from, got.b[0].when], ["proj-overseer", "wake"]);
  assert.match(got.b[0].text, /^What matters has changed\. [\s\S]*in the user's words: "prefill first"/);
  assert.match(run("set", "coding").stderr, /needs their words/);
});

test("a damaged line is said, and a project's lanes can share one file", () => {
  const shared = path.join(tmp("project-"), "campaign.jsonl");
  const [a, b] = [project({ intent: { file: shared } }), project({ intent: { file: shared } })];
  a.run(at(1), ["set", "prefill"]);
  assert.equal(b.now(at(2))!.profile.name, "prefill");
  fs.appendFileSync(shared, '{"type":"focus","workl\n');
  assert.equal(b.now(at(2))!.unreadable, 1);
  // What is added after a line that was cut off stands by itself.
  fs.appendFileSync(shared, '{"type":"foc');
  a.run(at(3), ["phase", "long"]);
  assert.deepEqual([b.now(at(4))!.phase.name, b.now(at(4))!.unreadable], ["long", 2]);
  // Valid JSON that is no line of this file: counted, never half used.
  const line = (x: object) => fs.appendFileSync(shared, `${JSON.stringify({ ts: at(5).toISOString(), by: "user", ...x })}\n`);
  line({ type: "focus", until: at(9).toISOString() });
  line({ type: "focus", workloads: ["four_chats"], until: "done" });
  line({ type: "profile" });
  line({ type: "profile", profile: { ...b.now(at(4))!.profile, phases: [{ name: "x", workloads: ["nope"] }] } });
  const after = b.now(at(6))!;
  assert.deepEqual([after.profile.name, after.phase.name, after.focus, after.unreadable], ["prefill", "long", undefined, 6]);
  assert.match(intentBrief(b.cfg, at(2), b.load)!, /6 line\(s\) of the campaign file cannot be read: tell the user/);
  // Nothing but lines that cannot be read is not the same as no wish.
  const lost = project();
  fs.mkdirSync(path.dirname(campaignFile(lost.cfg)), { recursive: true });
  fs.writeFileSync(campaignFile(lost.cfg), `${JSON.stringify({ ts: at(1).toISOString(), by: "user", type: "profile", profile: { ...b.now(at(4))!.profile, newField: 1 } })}\n`);
  assert.match(intentBrief(lost.cfg, at(2), lost.load)!, /cannot be read: 1 line\(s\) of .*no other one chooses a profile\. Tell the user\.$/);
  assert.throws(() => lost.run(at(2), ["status"]), /1 line\(s\)/);
  const gone = project({ intent: { profile: "nope" } });
  assert.match(intentBrief(gone.cfg, at(1), gone.load)!, /cannot be read: no profile nope.*Tell the user\.$/);
});
