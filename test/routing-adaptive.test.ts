// The adaptive controller (lib/routing/adaptive.ts) and the verification classes: every transition of the state
// machine, what holds a move back, loops, restarts and lanes apart. Pure: evidence in, states out.
//
//   node --test test/routing-adaptive.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { type ControllerCfg, type Evidence, type EvidenceKind, LEVELS, type Level, type Scope, direction, distinctFailures, evidenceError, handback, handbackEvidence, newScope, nextLevel, policyState, step, unsearched } from "../lib/routing/adaptive.ts";
import { RESULT_CLASSES, coverageOf, fromTargetStatus, fromTrialVerdict, fromVerifyStatus, isFailure, keepForCombination, mayEliminate } from "../lib/routing/verification.ts";

const CFG: ControllerCfg = { distinctFailureThreshold: 3, minAssignmentsBeforeReturn: 2, maxTransitionsPerDay: 8, maxSpecialistAssignments: 2, maxDiscoverRounds: 3, maxSameTrigger: 2, saturationAttempts: 6, discrepancySigmas: 3, blockedRecheckMinutes: 60, frontier: ["astra", "opus"] };

let n = 0;
/** Evidence a minute after the last, by the harness unless it says otherwise. */
const ev = (kind: EvidenceKind, o: Partial<Evidence> = {}): Evidence => ({ id: `e${++n}`, ts: new Date(Date.UTC(2027, 0, 1) + n * 1000).toISOString(), kind, by: "harness", refs: [`rec${n}`], ...o });
const fail = (approach: string, cause = "rejected: gate") => ev("failure", { approach, cause });
const ran = (model = "worker") => ev("assignment-ended", { model });
const known = () => ev("scoped", { established: true, criteria: true, bounded: true });
const fixed = () => ev("understood", { bounded: true, criteria: true });
const start = (...es: Evidence[]) => step(newScope("lane-a", "2027-01-01T00:00:00.000Z"), es, CFG);
const states = (r: { transitions: Array<{ from: string; to: string }> }) => r.transitions.map((t) => `${t.from}>${t.to}`);

test("triage: bounded known work is exploited, open or unreachable work is discovered, anything less stays", () => {
  assert.equal(start(known()).scope.state, "exploit");
  assert.equal(start(ev("scoped", { established: true, bounded: true })).scope.state, "triage", "no acceptance criteria");
  assert.equal(start(ev("scoped", { established: true }), ev("scoped", { criteria: true }), ev("scoped", { bounded: true })).scope.state, "exploit", "facts add up");
  assert.equal(start(ev("scoped", { established: true, criteria: true, bounded: true, beyondKnown: true })).scope.state, "discover");
  assert.equal(start(ev("scoped", { openEnded: true })).scope.state, "discover");
});

test("exploit to investigate: three distinct approaches failing alike, not three tries of one", () => {
  const same = start(known(), fail("@attn"), fail("@attn"), fail("@attn"), fail("@attn"));
  assert.equal(same.scope.state, "exploit");
  assert.equal(same.scope.failed.length, 1, "one approach, recorded once");
  assert.equal(start(known(), fail("@a", "x"), fail("@b", "y"), fail("@c", "z")).scope.state, "exploit", "three causes");
  assert.equal(start(known(), fail("@a"), fail("@b"), ev("kept", { approach: "@d" }), fail("@c")).scope.state, "exploit", "a keep in between");
  const r = start(known(), fail("@a"), fail("@b"), fail("@c"));
  assert.equal(r.scope.state, "investigate");
  assert.match(r.transitions.at(-1)!.reason, /3 distinct approaches failed alike \(rejected: gate\): @a, @b, @c/);
  assert.equal(r.transitions.at(-1)!.evidence.length, 3);
  assert.deepEqual(distinctFailures([fail("@a"), fail("@b")]).approaches, ["@a", "@b"]);
});

test("exploit to investigate: a discrepancy beyond its uncertainty, a doubtful spec, a composition that regresses, other code", () => {
  const d = (o: Partial<Evidence>) => start(known(), ev("discrepancy", { predicted: 5, measured: 1, ...o })).scope.state;
  assert.equal(d({ sigma: 1 }), "investigate");
  assert.equal(d({ sigma: 2 }), "exploit", "2 sigma");
  assert.equal(d({}), "exploit", "no uncertainty known: no discrepancy claimed");
  for (const k of ["spec-suspect", "composition-regression", "mechanism-mismatch"] as const) assert.equal(start(known(), ev(k)).scope.state, "investigate", k);
});

test("investigate: back to exploit once understood, at once; to discover only when the region or an assumption gives out", () => {
  const inv = [known(), ev("spec-suspect")];
  const back = start(...inv, fixed());
  assert.deepEqual([back.scope.state, back.held], ["exploit", []], "going down is never held");
  assert.equal(start(...inv, ev("understood", { bounded: true })).scope.state, "investigate", "no acceptance criteria yet");
  for (const k of ["region-exhausted", "assumption-revision", "new-mechanism-needed", "unexplained-bottleneck"] as const) assert.equal(start(...inv, ev(k)).scope.state, "discover", k);
});

test("discover, validate and back: a finding is reviewed by another model, then the work goes down", () => {
  const found = [ev("scoped", { openEnded: true }), ev("finding", { model: "astra" })];
  assert.deepEqual(states(start(...found)), ["triage>discover", "discover>validate"]);
  assert.equal(start(...found, ev("admitted", { model: "opus", plan: true })).scope.state, "exploit");
  assert.equal(start(...found, ev("admitted", { model: "opus" })).scope.state, "validate", "no plan");
  const own = start(...found, ev("admitted", { model: "astra", plan: true }));
  assert.equal(own.scope.state, "validate");
  assert.match(own.refused[0].why, /astra wrote the finding/);
  assert.equal(start(...found, ev("objection", { model: "opus" })).scope.state, "investigate");
  assert.equal(start(...found, ev("objection", { model: "opus", to: "discover" })).scope.state, "discover", "an objection does not wait");
});

test("hysteresis: straight back up is held until two runs have finished, then happens by itself", () => {
  const r = start(known(), ev("spec-suspect"), fixed(), ev("mechanism-mismatch"));
  assert.equal(r.scope.state, "exploit");
  assert.match(r.held[0].why, /back to investigate only after 2 runs in exploit \(0 so far\)/);
  const later = step(r.scope, [ran(), ran()], CFG);
  assert.equal(later.scope.state, "investigate", "the evidence was kept and is judged again");
});

test("limits: moves up per day, one cause again and again, and discovery rounds", () => {
  const up = [ran(), ran(), ev("spec-suspect"), fixed()];
  const again = [ran(), ran(), ev("spec-suspect"), fixed()];
  const circle = start(known(), ...up, ...again, ran(), ran(), ev("spec-suspect"));
  assert.deepEqual([circle.scope.state, circle.scope.rest?.reason], ["paused", "no-justified-action"]);
  assert.match(circle.scope.rest!.condition, /spec-suspect came up again after 2 escalations for it without an accepted improvement/);
  assert.equal(start(known(), ...up, ...again, ev("kept", { approach: "@z" }), ran(), ran(), ev("spec-suspect")).scope.state, "investigate", "an accepted improvement starts the count again");
  const capped = step(newScope("l", "2027-01-01T00:00:00.000Z"), [known(), ev("spec-suspect"), fixed(), ran(), ran(), ev("mechanism-mismatch")], { ...CFG, maxTransitionsPerDay: 1 });
  assert.equal(capped.scope.state, "exploit");
  assert.match(capped.held[0].why, /1 escalations today/);

  // A second discovery round needs a record; without an accepted improvement there are three.
  const round = () => [ev("finding", { model: "astra" }), ev("objection", { model: "opus", to: "discover", cause: `c${++n}` })];
  const hard = start(ev("scoped", { openEnded: true }), ev("finding", { model: "astra" }), ev("objection", { to: "discover", refs: undefined, text: "the target is hard" }));
  assert.equal(hard.scope.state, "validate");
  assert.match(hard.held[0].why, /round 2 needs evidence with a record behind it/);
  const spent = start(ev("scoped", { openEnded: true }), ...round(), ...round(), ...round());
  assert.deepEqual([spent.scope.state, spent.scope.rest?.reason], ["paused", "no-justified-action"]);
  const kept = [ev("finding", { model: "astra" }), ev("admitted", { model: "opus", plan: true }), ev("kept", { approach: "@new", level: 2 })];
  assert.equal(start(ev("scoped", { openEnded: true }), ...round(), ...round(), ...kept).scope.discoverRounds, 0, "a campaign has no number of rounds after which it is over");
});

test("a checkpoint is recorded and ends nothing, in any state", () => {
  for (const pre of [[], [known()], [known(), ev("spec-suspect")], [ev("scoped", { openEnded: true })], [ev("scoped", { openEnded: true }), ev("finding")]]) {
    const before = start(...pre).scope;
    const r = step(before, [ev("checkpoint", { text: "+5% decode_tps" }), ev("checkpoint", { text: "beat the reference" })], CFG);
    assert.deepEqual([r.scope.state, r.transitions.length, r.scope.checkpoints.length, r.scope.open.length], [before.state, 0, 2, before.open.length]);
  }
});

test("nothing an agent can say ends a lane: no ideas, a used-up sweep and failures only move the search", () => {
  for (const kind of ["satisfied", "concluded", "complete"]) assert.match(evidenceError({ ...ev("kept"), kind: kind as any })!, /no evidence kind/);
  assert.match(evidenceError(ev("optimal", { by: "agent" }))!, /computed from proven bounds/);
  assert.match(evidenceError(ev("paused", { by: "agent", cause: "no more ideas" }))!, /the search goes to another/);
  const many = start(known(), ...Array.from({ length: 6 }, (_, i) => fail(`@k${i}`, `cause ${i}`)));
  assert.deepEqual([many.scope.state, many.transitions.at(-1)!.rule], ["investigate", "diminishing-returns"]);
});

test("levels: one used up opens the next, the last ones the bounds and assumptions; a higher change reopens the lower", () => {
  const sat = (level: Level) => ev("saturated", { level });
  assert.equal(start(known(), sat(0)).scope.state, "investigate", "parameters, then the kernel");
  const to = start(known(), sat(2));
  assert.equal(to.scope.state, "discover");
  assert.match(to.transitions.at(-1)!.reason, /dataflow is used up; next architecture/);
  assert.equal(nextLevel({ 2: "x", 3: "y", 4: "z" }, 2), 0, "what was skipped comes back");
  assert.equal(nextLevel({ 0: "a", 1: "b", 2: "c", 3: "d", 4: "e" }), undefined);
  const s = start(known(), sat(0), sat(1), sat(2)).scope;
  assert.deepEqual(Object.keys(step(s, [ev("kept", { level: 2 })], CFG).scope.saturated), ["2"]);
  assert.match(evidenceError(ev("saturated"))!, /needs its level, 0 to 4/);
});

test("exhausted: a family on its evidence, a lane only with every level searched; either is open again on new evidence", () => {
  const early = start(known(), ev("saturated", { level: 0 }), ev("exhausted"));
  assert.notEqual(early.scope.state, "exhausted");
  assert.match(early.held[0].why, /not searched yet: kernel, dataflow, architecture, algorithm/);
  const all = start(...LEVELS.map((_, l) => ev("saturated", { level: l as Level })), ev("exhausted"));
  assert.equal(all.scope.state, "exhausted");
  assert.deepEqual(unsearched(all.scope), []);
  assert.equal(step(all.scope, [ev("resumed")], CFG).scope.state, "exhausted");
  assert.equal(step(all.scope, [ev("assumption-revision")], CFG).scope.state, "investigate");
  const fam = step(newScope("lane-a", "2027-01-01T00:00:00.000Z", "@attn"), [known(), ev("exhausted")], CFG).scope;
  assert.equal(fam.state, "exhausted");
  const opt = start(known(), ev("optimal"));
  assert.equal(opt.scope.state, "optimal");
  assert.equal(step(opt.scope, [ev("discrepancy", { predicted: 1, measured: 0.5, sigma: 0.1 })], CFG).scope.state, "investigate", "a proof rests on its assumptions");
});

test("blocked and paused keep what was gathered; the operator's stop yields to nobody else", () => {
  const r = start(known(), fail("@a"), fail("@b"), ran(), ev("blocked", { cause: "astra has no quota left" }));
  assert.deepEqual([r.scope.state, policyState(r.scope)], ["blocked", undefined]);
  assert.equal(Date.parse(r.scope.rest!.recheckAt!) - Date.parse(r.scope.rest!.since), 3_600_000);
  const back = step(r.scope, [ev("unblocked")], CFG);
  assert.deepEqual([back.scope.state, back.scope.open.length, back.scope.assignments], ["exploit", 2, 1]);
  assert.equal(back.transitions[0].up, false, "going on is not an escalation");
  assert.equal(step(back.scope, [fail("@c")], CFG).scope.state, "investigate", "the third failure still counts as the third");

  const money = start(known(), fail("@a"), ev("paused", { cause: "budget: campaign usd" }));
  assert.deepEqual([money.scope.state, money.scope.rest?.reason], ["paused", "budget"]);
  assert.equal(step(money.scope, [ev("resumed")], CFG).scope.open.length, 1);
  const stop = step(money.scope, [ev("paused", { by: "user", cause: "the machine is needed" })], CFG).scope;
  assert.equal(stop.rest?.reason, "operator");
  assert.equal(step(stop, [ev("resumed"), ev("unblocked"), ev("discrepancy", { predicted: 1, measured: 9, sigma: 1 })], CFG).scope.state, "paused");
  const on = step(stop, [ev("resumed", { by: "user" })], CFG).scope;
  assert.deepEqual([on.state, on.open.length], ["exploit", 1]);
});

test("discovery that finds nothing asks another question, then pauses with what it has until something is new", () => {
  const first = start(ev("scoped", { openEnded: true }));
  assert.equal(direction(first.scope), "mechanism");
  const second = step(first.scope, [ran("astra"), ran("astra"), ev("round-empty")], CFG);
  assert.deepEqual([second.scope.state, direction(second.scope), second.scope.specialists], ["discover", "bound", 0]);
  const third = step(second.scope, [ev("round-empty")], CFG);
  assert.equal(direction(third.scope), "assumptions");
  const rest = step(third.scope, [ev("round-empty")], CFG);
  assert.deepEqual([rest.scope.state, rest.scope.rest?.reason], ["paused", "no-justified-action"]);
  assert.equal(step(rest.scope, [ev("resumed")], CFG).scope.state, "paused", "time alone changes nothing");
  assert.equal(step(rest.scope, [ev("discrepancy", { predicted: 1, measured: 2, sigma: 0.1 })], CFG).scope.state, "investigate");
  assert.equal(step(rest.scope, [ev("resumed", { by: "user" })], CFG).scope.state, "discover", "the operator may say so");
});

test("evidence: an agent's word needs a record, each record counts once, and the fold is the same in any chunks", () => {
  assert.match(evidenceError(ev("finding", { by: "agent", refs: [] }))!, /give refs/);
  assert.match(evidenceError(ev("failure", {}))!, /approach and cause/);
  assert.match(evidenceError({ ...ev("kept"), kind: "vibes" as any })!, /no evidence kind/);
  const r = start(ev("scoped", { by: "agent", refs: undefined, established: true, criteria: true, bounded: true }));
  assert.deepEqual([r.scope.state, r.refused.length], ["triage", 1]);

  const all = [known(), fail("@a"), fail("@b"), ran(), fail("@c"), fixed(), ran("astra"), ran(), ev("discrepancy", { predicted: 9, measured: 1, sigma: 1 })];
  const once = start(...all).scope;
  // A restart between any two records, with everything read again each time, as the harness does.
  let s: Scope = newScope("lane-a", "2027-01-01T00:00:00.000Z");
  for (let i = 1; i <= all.length; i++) s = step(JSON.parse(JSON.stringify(s)), all.slice(0, i), CFG).scope;
  assert.deepEqual(s, JSON.parse(JSON.stringify(once)));
});

test("lanes and families keep their own state", () => {
  const a = step(newScope("attention", "2027-01-01T00:00:00.000Z"), [ev("scoped", { openEnded: true })], CFG).scope;
  const b = step(newScope("moe", "2027-01-01T00:00:00.000Z"), [known()], CFG).scope;
  const c = newScope("attention", "2027-01-01T00:00:00.000Z", "@kv_cache");
  assert.deepEqual([a.state, b.state, c.state], ["discover", "exploit", "triage"]);
  assert.deepEqual([a.key, c.key], ["attention", "attention/@kv_cache"]);
});

test("handing back: a tool if one can, the cheaper model if what remains is bounded, else what is missing", () => {
  const h = { resolved: "the stall is a bank conflict", artifact: "notes/plan.md", bounded: "pad three buffers", criteria: "golden gate and +2% decode" };
  assert.equal(handback({ ...h, tool: "parameter-enumeration" }).next, "tool");
  assert.equal(handback(h).next, "cheaper");
  const m = handback({ artifact: "notes/plan.md" });
  assert.deepEqual([m.next, m.missing], ["same", ["resolved", "bounded", "criteria"]]);
  const o = { id: "h1", ts: "2027-01-01T00:00:00.000Z", model: "astra" };
  assert.equal(handbackEvidence("discover", h, o)?.kind, "finding");
  assert.equal(handbackEvidence("investigate", h, o)?.kind, "understood");
  assert.equal(handbackEvidence("investigate", { artifact: "x" }, o), undefined);
});

test("verification classes: a failed proof is not impossibility, an invalid measurement is not a failure, a part is kept", () => {
  assert.deepEqual(RESULT_CLASSES.filter(mayEliminate), ["proven-infeasible"]);
  assert.deepEqual(RESULT_CLASSES.filter(isFailure), ["proof-failure", "empirical-failure"]);
  assert.deepEqual(RESULT_CLASSES.filter(keepForCombination), ["below-target-alone", "combinable"]);
  assert.deepEqual(["proved", "refused", "outside Lean", "not checked"].map(fromVerifyStatus), ["proven-infeasible", "proof-failure", "spec-insufficient", "unknown"]);
  assert.equal(fromTargetStatus("excluded", "predicted"), "insufficient-evidence", "excluded by a prediction is not proven");
  assert.equal(fromTargetStatus("excluded", "proven"), "proven-infeasible");
  assert.equal(fromTargetStatus("unknown", "proven"), "unknown");
  assert.deepEqual(["better: +3%", "worse: -2%", "could not measure: host busy", "stack: parked", "inconclusive", "failed: build: x", "baseline", undefined].map(fromTrialVerdict), ["improved", "empirical-failure", "measurement-invalid", "combinable", "insufficient-evidence", "empirical-failure", undefined, undefined]);
  assert.deepEqual([coverageOf({ specification: true, machineChecks: true, acceptance: true, knownFamily: true }), coverageOf({ acceptance: true }), coverageOf({}), coverageOf({ specification: true, machineChecks: true, acceptance: true, knownFamily: true, openQuestion: true })], ["A", "B", "C", "C"]);
});
