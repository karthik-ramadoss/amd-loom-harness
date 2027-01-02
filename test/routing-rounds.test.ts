// Independent discovery rounds (lib/routing/rounds.ts): different models asked separately, answers sealed until the last
// is in, proposals compared and deduplicated, what is new recorded as an opportunity and never as a finding. Fake CLIs.
//
//   node --test test/routing-rounds.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import type { Runner } from "../lib/exec.ts";
import { entries, readRows } from "../lib/routing/budget.ts";
import { openOpportunities, readCampaign } from "../lib/routing/campaign.ts";
import { type Proposal, type RoundBrief, briefErrors, compareProposals, formatRound, openRound, parseProposals, readRounds, runRound } from "../lib/routing/rounds.ts";
import { laneState } from "../lib/routing/run.ts";
import { type SlotIo, slotRouting } from "../lib/routing/slots.ts";
import { writeTechniques } from "../lib/techniques.ts";
import { workspaceMemoryDir } from "../lib/workspacemem.ts";
import { tmp } from "./helpers.ts";

const price = { input: 1, output: 5, cacheRead: 0.1, unit: "USD per 1M tokens", source: "test", date: "2027-01-01" };
const observed = (usd: number) => ({ assignments: 20, usdPerAssignment: usd, source: "test", date: "2027-01-01" });
// Every seat on Claude Code, whose answer comes back on stdout.
const model = (id: string, tier: string, usd: number) => ({ name: id, provider: "example", tier, prefer: ["claude"], backends: { claude: { model: id, efforts: ["high", "xhigh", "max"] } }, pricing: price, observed: observed(usd) });
const OVERLAY = { models: { worker: model("m-worker", "economy", 1), strategist: model("m-strategist", "standard", 2), astra: model("m-astra", "premium", 4), opus: model("m-opus", "premium", 4) } };

function world(routing: Record<string, unknown>) {
  const base = tmp("rt-round-");
  const ws = path.join(base, "demo", "lane-a");
  const xdg = path.join(base, "xdg");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(xdg, "loom-harness"), { recursive: true });
  fs.writeFileSync(path.join(xdg, "loom-harness", "models.json"), JSON.stringify(OVERLAY));
  fs.writeFileSync(path.join(ws, "KNOWLEDGE.md"), "the lane's favourite is tiling");
  const cfg = resolveConfig({ workspace: ws, piModel: "gw/old", routing }, { cwd: ws });
  let clock = Date.parse("2027-01-01T10:00:00.000Z");
  let id = 0;
  const io: SlotIo = { env: { XDG_CONFIG_HOME: xdg }, home: base, probe: { which: (b) => `/bin/${b}`, piModels: () => [], exists: () => true, codexHome: base }, budgetDir: path.join(base, "budget"), piPrices: {}, now: () => new Date((clock += 1000)), newId: () => `s${++id}` };
  return { cfg, io, spent: () => entries(readRows(io.budgetDir!), io.now!()) };
}

const BRIEF: RoundBrief = { objective: "a faster decode step", question: "what keeps @moe_router from being faster?", facts: [{ text: "it reads 1.2 GB per step", ref: "prof/step.json" }], measurements: ["41.2 ± 0.3 ms per step"] };
const proposal = (title: string, level: number, about: string, mechanism: string) => `<proposal title="${title}" level="${level}" about="${about}">\nmechanism: ${mechanism}\ngain: 6% decode at most\nassumes: the router picks are stable\ntest: count repeated picks in a trace\n</proposal>`;
const ANSWERS: Record<string, string> = {
  "m-astra": `${proposal("Cache the router's picks between drafts", 2, "@moe_router", "drafted tokens reuse the expert picks of the accepted prefix, so the router matvec runs once per step")}\nIt is unclear how stable they are.`,
  "m-strategist": [proposal("Reuse expert picks of the accepted prefix", 2, "@moe_router", "the router matvec runs once per step because drafted tokens reuse the picks"), proposal("Issue the experts from both queues", 3, "queue", "the compute queue is idle during the copy, so a second queue overlaps them")].join("\n"),
  "m-worker": proposal("Pack router weights to q6", 1, "@moe_router", "the weights shrink by a quarter, so the matvec reads less"),
};
const say = (text: string) => ({ code: 0, stdout: JSON.stringify({ type: "result", result: text, total_cost_usd: 0.5, usage: { input_tokens: 1, output_tokens: 1 } }), stderr: "", timedOut: false });
const modelOf = (args: string[]) => args[args.indexOf("--model") + 1];

test("a round: each model separately and sealed, then compared; what is new is an opportunity, what is on record is said", async (t) => {
  const w = world({ preset: "balanced" });
  // The notes its models keep about this folder are the lane's own view too.
  const was = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(w.io.home!, "claude");
  t.after(() => void (was === undefined ? delete process.env.CLAUDE_CONFIG_DIR : (process.env.CLAUDE_CONFIG_DIR = was)));
  const notes = workspaceMemoryDir(w.cfg.workspace);
  fs.mkdirSync(notes, { recursive: true });
  fs.writeFileSync(path.join(notes, "MEMORY.md"), "- the lane's favourite is tiling");
  writeTechniques(w.cfg.stateDir, [{ id: "T1", kind: "mechanism", title: "Pack router weights to q6", mechanism: "the weights shrink by a quarter, so the matvec reads less", source: "s", applies: "a", bound: "b", test: "t", rung: 1, status: "closed", trials: ["t3"], added: "", updated: "" }]);
  const { round, runs } = openRound(w.cfg, BRIEF, {}, w.io);
  assert.deepEqual(round.seats.map((s) => [s.model, s.asks, s.out]), [["astra", "derive", undefined], ["strategist", "hardware", undefined], ["worker", "prior-work", undefined]]);
  assert.ok(w.spent().every((e) => e.state === "running" && e.discovery), "each held, from the discovery share");

  // Nobody's answer is anywhere a model of this workspace looks, until the last one is in.
  const briefs: string[] = [];
  let arrived = 0;
  const onDisk = () => fs.readdirSync(w.cfg.stateDir, { recursive: true }).map(String).filter((f) => fs.statSync(path.join(w.cfg.stateDir, f)).isFile()).some((f) => fs.readFileSync(path.join(w.cfg.stateDir, f), "utf-8").includes("<proposal"));
  const run: Runner = async (_cmd, args, opts) => {
    briefs.push(opts!.input!);
    assert.equal(opts!.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
    await new Promise((r) => setImmediate(r));
    assert.equal(onDisk(), false, "an answer is readable before the round is over");
    assert.equal(readRounds(w.cfg.stateDir)[0].ideas, undefined);
    arrived++;
    return say(ANSWERS[modelOf(args)]);
  };
  const done = await runRound(w.cfg, run, round, runs, w.io);
  assert.equal(arrived, 3);
  for (const b of briefs) {
    assert.match(b, /what keeps @moe_router from being faster\?[\s\S]*it reads 1\.2 GB per step \[prof\/step\.json\]/);
    assert.doesNotMatch(b, /favourite|astra|strategist|T1|Champion/i, "no other seat, no lane state, no record");
  }
  assert.equal(new Set(briefs).size, 3, "each from another angle");

  assert.deepEqual(done.ideas!.map((i) => [i.level, i.by]), [[2, [1, 2]], [3, [2]], [1, [3]]], "two models reached the first alone");
  assert.equal(done.ideas![2].known, "T1 Pack router weights to q6 (closed)");
  assert.deepEqual(openOpportunities(readCampaign(w.cfg.stateDir)).map((o) => o.text), ["Cache the router's picks between drafts", "Issue the experts from both queues"]);
  assert.ok(done.seats.every((s) => s.sha256 && s.sealedAt! <= done.openedAt!));
  assert.ok(w.spent().every((e) => e.state === "settled" && e.counts.usd === 0.5));
  assert.equal(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("loom-round-") && fs.existsSync(path.join(os.tmpdir(), f, "1"))).length, 0, "the sealed folder is gone");

  const text = formatRound(done, w.cfg.stateDir);
  assert.match(text, /3 distinct ideas, 1 reached by several on their own/);
  assert.match(text, /- o1 \[L2 dataflow\] Cache the router's picks between drafts \(astra and strategist; gain 6% decode at most\)/);
  assert.match(text, /on record: T1 .*\n/);
  assert.match(text, /agreement is not proof/);

  // The same proposals again are on record now.
  const again = openRound(w.cfg, { ...BRIEF, question: "and now?" }, {}, w.io);
  const second = await runRound(w.cfg, async (_c, args) => say(ANSWERS[modelOf(args)]), again.round, again.runs, w.io);
  assert.deepEqual(second.opportunities, []);
});

test("a seat that fails or may not run is left out and said; with fewer than two there is no round and nothing is held", async () => {
  const w = world({ preset: "balanced", budgets: { lane: { usd: 4.5 } } });
  const { round, runs } = openRound(w.cfg, BRIEF, {}, w.io);
  assert.deepEqual(round.seats.map((s) => !!s.out), [true, false, false], "what does not fit is the most expensive seat, not the other two");
  assert.match(formatRound(round, w.cfg.stateDir), /seat 1, astra \(derive\): not asked: .*usd/);
  const done = await runRound(w.cfg, async (_c, args) => (modelOf(args) === "m-worker" ? { code: 1, stdout: "", stderr: "overloaded", timedOut: false } : say(ANSWERS["m-strategist"])), round, runs, w.io);
  assert.match(done.seats[2].error!, /overloaded/);
  assert.equal(done.ideas!.length, 2);

  const poor = world({ preset: "balanced", budgets: { lane: { usd: 1.5 } } });
  assert.throws(() => openRound(poor.cfg, BRIEF, {}, poor.io), /no round: 1 of 3 models may run now/);
  assert.deepEqual(poor.spent(), []);
  const eco = world({ preset: "adaptive", preference: "economy" });
  assert.throws(() => openRound(eco.cfg, BRIEF, {}, eco.io), /economy asks one model at a time: use loom_handoff/);
});

test("under adaptive the round asks what the lane's state asks for, and one that proposes nothing counts as empty", async () => {
  const w = world({ preset: "adaptive" });
  const s = slotRouting(w.cfg, w.io)!;
  laneState(s.d, s.lane, undefined, [{ id: "open", ts: w.io.now!().toISOString(), kind: "scoped", by: "user", openEnded: true }]);
  const { round, runs } = openRound(w.cfg, BRIEF, {}, w.io);
  assert.deepEqual([round.direction, round.seats.map((x) => x.model)], ["mechanism", ["astra", "opus"]], "premium's panel, the discover state's policy, as far as the preference goes");
  await runRound(w.cfg, async () => say("I could not find anything."), round, runs, w.io);
  const scope = laneState(s.d, s.lane)!.scope;
  assert.deepEqual([scope.state, scope.discoverRounds], ["discover", 2]);
  const next = openRound(w.cfg, { ...BRIEF, question: "what else?" }, {}, w.io);
  assert.equal(next.round.direction, "bound", "another question, not the same one");
});

test("the brief: facts with their records, and nothing the lane believes", () => {
  assert.deepEqual(briefErrors(BRIEF), []);
  const told = briefErrors({ ...BRIEF, hypothesis: "tiling helps", attempts: [{ what: "tiling", outcome: "worse" }] });
  assert.deepEqual(told.map((e) => e.split(":")[0]), ["hypothesis", "attempts"]);
  assert.match(briefErrors({ ...BRIEF, facts: [{ text: "it is slow", ref: "" }] })[0], /no record behind it/);
});

test("proposals: parsed by their fields, at most three; one idea in other words is one, another idea on the same kernel is not", () => {
  const ps = parseProposals(1, [1, 2, 3, 4].map((n) => proposal(`p${n}`, n, "@k", `m${n}`)).join("\n"));
  assert.deepEqual(ps.map((p) => [p.title, p.level, p.mechanism, p.gain, p.test]), [1, 2, 3].map((n) => [`p${n}`, n, `m${n}`, "6% decode at most", "count repeated picks in a trace"]));
  assert.deepEqual(parseProposals(1, '<proposal title="no mechanism" level="1" about="x">\ngain: 3%\n</proposal>'), []);
  const p = (seat: number, title: string, mechanism: string, level = 1): Proposal => ({ seat, title, level: level as 1, about: "@decode_attn", mechanism, gain: "", assumes: "", test: "" });
  const ideas = compareProposals([p(1, "Tile the kv read", "tiles keep the kv cache lines resident"), p(2, "Tiled kv reads", "kv cache lines stay resident when tiles are small"), p(3, "Skip masked heads", "heads with zero weight are never dispatched")]);
  assert.deepEqual(ideas.map((i) => i.by), [[1, 2], [3]]);
});
