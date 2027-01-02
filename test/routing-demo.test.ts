// The offline campaigns of `loom-pi routing demo` (lib/routing/demo.ts) come to what docs/routing.md says, a replay of
// one gives the same decisions, and the operator's commands read and write what the controller does.
//
//   node --test test/routing-demo.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { COMMANDS, type CommandIo, routingCommand, statsCommand } from "../lib/routing/commands.ts";
import { DEMOS, playDemos } from "../lib/routing/demo.ts";
import { simulate } from "../lib/routing/report.ts";
import { type Probe, routingContext } from "../lib/routing/resolve.ts";
import { finish, prices, route } from "../lib/routing/run.ts";
import { readDecisionRows, readEvidence } from "../lib/routing/store.ts";
import { tmp } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const PROBE: Probe = { which: (b) => `/usr/bin/${b}`, piModels: () => [], exists: () => true, codexHome: "/h/.codex" };
const bind = (id: string, tier: string, usd: number) => ({ name: id, provider: "example", tier, prefer: ["agy"], backends: { agy: { model: id, efforts: ["xhigh"], effortFlag: false } }, pricing: { input: 1, output: 5, unit: "USD per 1M tokens", source: "test", date: "2027-01-01" }, observed: { assignments: 9, usdPerAssignment: usd, source: "test", date: "2027-01-01" } });

const play = (name: string) => {
  const lines: string[] = [];
  const r = playDemos([name], (s) => lines.push(s))[name] as any;
  return { r, text: lines.join("\n") };
};

test("the campaign: each step by the model it needs, a checkpoint passed on the way, and still open at the end", () => {
  const { r, text } = play("campaign");
  assert.deepEqual(r.models, ["strategist", "astra", "opus", "worker", "astra", "opus", "worker"]);
  assert.equal(r.admission, "tool");
  assert.equal(r.state, "exploit", "+11.8% with a +5% checkpoint: the work goes on");
  assert.match(r.review, /checkpoints passed: \+5% decode_tps, with t1/);
  assert.match(r.review, /at most 160.0 by the proven bound weights-once: up to \+43.1%/);
  assert.match(text, /exploit -> investigate: predicted 4, measured -3, 14.0 sigma apart/);
  assert.match(text, /investigate -> discover: an important assumption must be revised/);
});

test("the other campaigns: tools and the worker, the strong model first, no model at all, parts, a budget, two lanes", () => {
  assert.deepEqual(play("cheap").r, { by: [["(tool)", 2], ["worker", 2]], state: "exploit" });
  assert.deepEqual(play("frontier-first").r, { first: "astra", next: "worker", state: "exploit", economy: "strategist" });
  assert.deepEqual(play("rejected").r, { action: "tool", model: undefined, again: "refuse", cost: 0 });
  assert.deepEqual(play("partial").r, { action: "run", failed: 0, state: "exploit" });
  const b = play("budget");
  assert.deepEqual(b.r, { out: ["run", "run", "refuse", "refuse", "refuse", "refuse"], after: "run", state: "exploit" });
  assert.match(b.text, /exploit -> paused: budget: campaign usd/);
  assert.match(b.text, /paused -> exploit/);
  assert.deepEqual(play("lanes").r, { a: ["discover", "premium", "astra"], b: ["exploit", "lite", "worker"] });
  assert.throws(() => playDemos(["nope"], () => {}), new RegExp(`no demo nope \\(${Object.keys(DEMOS).join(", ")}\\)`));
});

/** A lane with a fixed clock, and the commands on it. */
function lane(preference?: string) {
  const x = tmp("rt-xdg-");
  fs.mkdirSync(path.join(x, "loom-harness"), { recursive: true });
  fs.writeFileSync(path.join(x, "loom-harness", "models.json"), JSON.stringify({ models: { worker: bind("w", "economy", 1), strategist: bind("s", "standard", 3) } }));
  const at = (runtime: object = {}) => routingContext({ root: ROOT, project: { subject: { name: "m", workload: "chat", hardware: "gpu", semantics: "exact" } }, runtime: { preset: "adaptive", ...(preference ? { preference } : {}), ...runtime } as any, env: { XDG_CONFIG_HOME: x }, home: "/h", probe: PROBE })!;
  const out: string[] = [];
  let clock = Date.parse("2027-01-01T10:00:00.000Z");
  const io: CommandIo = { ctx: at(), stateDir: tmp("rt-state-"), lane: "lane", budgetDir: tmp("rt-budget-"), piPrices: {}, now: () => new Date((clock += 1000)), out: (s) => out.push(s), other: (o) => at(Object.fromEntries(Object.entries(o).filter(([, v]) => v))) };
  const run = (sub: string, o: Record<string, any> = {}, role?: string) => {
    out.length = 0;
    const code = routingCommand(sub, { _: [], ...o }, role ? { ...io, ctx: { ...io.ctx, runtime: { ...io.ctx.runtime, role } } } : io);
    return { code, text: out.join("\n") };
  };
  return { io, run, out };
}

test("replay: the same configuration gives the same decisions, another says what would differ and not what it would find", () => {
  const l = lane();
  const d = { ctx: l.io.ctx, stateDir: l.io.stateDir, budgetDir: l.io.budgetDir, piPrices: {}, now: l.io.now };
  l.run("evidence", { "--kind": ["scoped"], "--established": true, "--has-criteria": true, "--is-bounded": true, "--ref": ["n"] });
  const ids: string[] = [];
  for (const [role, more] of [["kernel-implementation", { approach: "@a" }], ["research-direction", { leverage: "performance-bound" }], ["records", {}], ["profiling", { escalate: { reason: "unexplained", refs: ["t1"] } }]] as const) {
    const x = route(d, { lane: "lane", role, task: `${role} work`, ...more });
    ids.push(x.id);
    finish(d, x, { cost: { usd: 1, kind: "estimated" }, wallMinutes: 1 });
  }
  l.run("evidence", { "--kind": ["spec-suspect"], "--ref": ["t2"], _: ["the", "spec"] });
  route(d, { lane: "lane", role: "experiment-analysis", task: "why" });
  const again = (ctx = l.io.ctx) => simulate({ ctx, prices: prices({ ...d, ctx }), rows: readDecisionRows(l.io.stateDir), evidence: readEvidence(l.io.stateDir) });
  assert.deepEqual(again().map((r) => r.same), [true, true, true, true, true]);
  const s = l.run("simulate", { "--sim-preference": ["economy"] });
  assert.match(s.text, /replayed 5 decisions under adaptive, preference economy: 3 the same, 2 different/);
  assert.match(s.text, new RegExp(`${ids[1]}  research-direction: astra \\(premium\\) -> strategist \\(lite\\)`));
  assert.match(s.text, /what the different choices would have found is not known/);
  assert.equal(readDecisionRows(l.io.stateDir).filter((r) => r.type === "decision").length, 5, "nothing was added");
});

test("commands: decide, show, outcome with a record, history, statistics", () => {
  const l = lane();
  const r = l.run("decide", { "--task": ["what limits it?"] }, "bottleneck-decomposition");
  assert.equal(r.code, 0);
  const id = /\s(r\S+)\s/.exec(r.text)![1];
  assert.match(l.run("show", { _: [id] }).text, /because     triage runs under balanced: bottleneck-decomposition is strategist's/);
  assert.throws(() => l.run("outcome", { _: [id], "--result": ["useful"] }), /the record that confirms it/);
  l.run("outcome", { _: [id, "the", "KV", "walk"], "--result": ["useful"], "--ref": ["profile:1"] });
  assert.match(l.run("history").text, /useful  cost unknown/);
  l.out.length = 0;
  statsCommand({ by: "role", economics: true }, l.io);
  assert.match(l.out[0], /bottleneck-decomposition\s+1\s+100%\s+1/);
  assert.match(l.out[1], /not known for 1 of 1 runs/);
  assert.throws(() => statsCommand({ by: "mood" }, l.io), /--group-by is model, role/);
});

test("commands: bounds, references and opportunities need what they rest on; the review asks what is in the way", () => {
  const l = lane();
  const b = { _: ["law"], "--metric": ["decode_tps"], "--at": ["160"], "--basis": ["extrapolation"], "--ceiling": ["fundamental"] };
  assert.throws(() => l.run("bound", b), /assumptions: missing/);
  assert.throws(() => l.run("bound", { ...b, "--basis": ["proven"], "--assume": ["weights are read once"], "--ref": ["proof.lean"] }), /a proven bound is checked here: .*missing: --graph, --recording, --part, --target.*Without a proof: --basis extrapolation/);
  assert.match(l.run("bound", { ...b, "--assume": ["weights are read once"], "--ref": ["proof"] }).text, /law: fundamental \(extrapolation\), decode_tps at most 160/);
  assert.match(l.run("revise", { _: ["law", "they", "stay", "cached"], "--ref": ["t3"] }).text, /no longer holds/);
  assert.throws(() => l.run("reference", { _: ["other", "decode_tps=90"] }), /where the numbers were measured/);
  assert.match(l.run("opportunity", { _: ["overlap", "them"], "--level": ["3"] }).text, /o1: architecture: overlap them/);
  assert.throws(() => l.run("close", { _: ["o1", "no", "ideas"] }), /running out of ideas is not one/);
  assert.match(l.run("close", { _: ["tile", "sizes:", "all", "measured"], "--level": ["0"], "--assume": ["this layout"], "--ref": ["sweep:1"] }).text, /parameters: tile sizes closed while this layout/);
  const r = l.run("review").text;
  assert.match(r, /^What prevents this implementation from being faster, and what evidence establishes whether that limitation is unavoidable\?/);
  assert.match(r, /L3 architecture: overlap them/);
  assert.match(r, /proven, each for its own scope: nothing\n {2}used up by trials, not proven: no level; 1 closed regions, below\n {2}not known: parameters, kernel/);
  assert.match(r, /tile sizes: all measured, under this layout \[sweep:1\]/);
});

test("commands: the operator pauses and resumes; an agent does neither, and its evidence needs a record", () => {
  const l = lane();
  const agent = { ...l.io, by: "agent" as const };
  for (const c of ["pause", "resume"]) assert.throws(() => routingCommand(c, { _: ["no more ideas"] }, agent), /is the operator's; an agent records what it found/);
  assert.throws(() => routingCommand("evidence", { _: ["solved"], "--kind": ["understood"] }, agent), /give refs/);
  assert.match(l.run("pause", { _: ["the", "machine", "is", "needed"] }).text, /triage -> paused: the machine is needed/);
  assert.equal(l.run("decide", { "--task": ["go on"] }, "records").code, 3);
  assert.match(l.run("status").text, /lane: paused since/);
  assert.match(l.run("resume").text, /paused -> triage/);
  const hb = l.run("handback", { "--artifact": ["n.md"], "--resolved": ["x"] });
  assert.match(hb.text, /the same model goes on: not ready to hand back: no bounded, no criteria/);
  for (const c of ["status", "review", "next", "history"] as const) assert.ok(COMMANDS.includes(c) && l.run(c).code === 0);
});
