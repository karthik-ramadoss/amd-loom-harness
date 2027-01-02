// A routed assignment from request to settled outcome (lib/routing/decide.ts, run.ts, store.ts, signals.ts, learn.ts,
// handoff.ts), with a fake machine, a fixed clock and temp folders: tools first, lane-local policy, escalation and its
// limits, repeats and circles, reviews by another model, budgets that end a campaign, restarts, shadow learning.
//
//   node --test test/routing-decide.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import type { Evidence, EvidenceKind } from "../lib/routing/adaptive.ts";
import { entries, readRows } from "../lib/routing/budget.ts";
import { type Decision, taskKey } from "../lib/routing/decide.ts";
import { formatHandoff, handoffErrors } from "../lib/routing/handoff.ts";
import { type Observation, recommend, wilson } from "../lib/routing/learn.ts";
import { type Probe, routingContext } from "../lib/routing/resolve.ts";
import { formatEconomics, simulate } from "../lib/routing/report.ts";
import { type RunDeps, cancel, finish, laneState, route } from "../lib/routing/run.ts";
import { approachOf, harnessEvidence } from "../lib/routing/signals.ts";
import { appendRow, readDecisionRows, readEvidence, readScopes } from "../lib/routing/store.ts";
import type { Budgets, Preference } from "../lib/routing/schema.ts";
import { Ledger } from "../lib/ledger.ts";
import { tmp } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const PROBE: Probe = { which: (b) => `/usr/bin/${b}`, piModels: () => [], exists: () => true, codexHome: "/h/.codex" };
const price = (input: number, output: number) => ({ input, output, cacheRead: input / 10, unit: "USD per 1M tokens", source: "test", date: "2027-01-01" });
const bind = (id: string, tier: string, p: unknown) => ({ name: id, provider: "example", tier, prefer: ["agy"], backends: { agy: { model: id, efforts: ["xhigh"], effortFlag: false } }, pricing: p });
const OVERLAY = { models: { worker: { ...bind("example-worker", "economy", price(1, 5)), observed: { assignments: 20, usdPerAssignment: 1, source: "test", date: "2027-01-01" } }, strategist: { ...bind("example-strategist", "standard", price(3, 15)), observed: { assignments: 20, usdPerAssignment: 3, source: "test", date: "2027-01-01" } }, astra: { pricing: price(8, 40), observed: { assignments: 5, usdPerAssignment: 8, source: "test", date: "2027-01-01" } }, opus: { observed: { assignments: 5, usdPerAssignment: 6, source: "test", date: "2027-01-01" } } } };

/** A lane with its own state folder; lanes given the same `budgetDir` share their budgets. */
function lane(o: { preset?: string; preference?: Preference; budgets?: Budgets; budgetDir?: string; stateDir?: string; overlay?: unknown; start?: string } = {}) {
  const x = tmp("rt-xdg-");
  fs.mkdirSync(path.join(x, "loom-harness"), { recursive: true });
  fs.writeFileSync(path.join(x, "loom-harness", "models.json"), JSON.stringify(o.overlay ?? OVERLAY));
  const ctx = routingContext({ root: ROOT, runtime: { preset: o.preset ?? "adaptive", ...(o.preference ? { preference: o.preference } : {}), ...(o.budgets ? { budgets: o.budgets } : {}) }, env: { XDG_CONFIG_HOME: x }, home: "/h", probe: PROBE })!;
  let clock = Date.parse(o.start ?? "2027-01-01T10:00:00.000Z");
  let id = 0;
  const d: RunDeps = { ctx, stateDir: o.stateDir ?? tmp("rt-state-"), budgetDir: o.budgetDir ?? tmp("rt-budget-"), now: () => new Date((clock += 1000)), newId: () => `a${++id}` };
  const ev = (kind: EvidenceKind, e: Partial<Evidence> = {}) => laneState(d, "lane", undefined, [{ id: `x${++id}`, ts: new Date((clock += 1000)).toISOString(), kind, by: "harness", refs: [`rec:${id}`], ...e }])!;
  const exploit = () => ev("scoped", { established: true, criteria: true, bounded: true });
  const ask = (o: Partial<Parameters<typeof route>[1]> = {}): Decision => route(d, { lane: "lane", role: "kernel-implementation", task: `task ${++id}`, ...o });
  return { d, ev, exploit, ask, tick: (ms: number) => void (clock += ms) };
}

test("tier 0: what a tool answers runs no model and costs no dollars, but its GPU time counts", () => {
  const l = lane({ budgets: { campaign: { usd: 1, gpuMinutes: 10 } } });
  const d = l.ask({ kind: "admission", role: "correctness-investigation", campaign: "c", needs: { gpuMinutes: 6 } });
  assert.deepEqual([d.action, d.tier, d.tool, d.model], ["tool", 0, "admission", undefined]);
  finish(l.d, d, { gpuMinutes: 6, result: "useful", kind: "eliminated-region" });
  const again = l.ask({ kind: "benchmark-run", campaign: "c", needs: { gpuMinutes: 6 } });
  assert.equal(again.action, "refuse");
  assert.match(again.reasons[0], /campaign gpuMinutes: 6 used or reserved of 10, 6 asked for/);
  const free = lane();
  const isa = free.ask({ kind: "isa-inspection" });
  assert.equal(isa.action, "tool");
  assert.match(isa.reasons[0], /^isa-inspection is answered without a model: loom-pi kernel FILE/, "the command is named");
  const none = free.ask({ kind: "mechanical-transform" });
  assert.equal(none.action, "run", "no command does it, so a model does");
  assert.match(none.reasons.join(), /no command is registered for mechanical-transform/);
});

test("the lane's state picks the policy, and high-leverage work goes up by itself without moving the lane", () => {
  const l = lane();
  l.exploit();
  const work = l.ask({ approach: "@attn" });
  assert.deepEqual([work.action, work.state, work.policy, work.model], ["run", "exploit", "lite", "worker"]);
  const bound = l.ask({ role: "mechanism-discovery", leverage: "performance-bound" });
  assert.deepEqual([bound.model, bound.policy, bound.state], ["astra", "premium", "exploit"]);
  assert.match(bound.reasons.join(), /the lane stays in exploit/);
  assert.match(l.ask({ leverage: "because" }).reasons[0], /leverage because: not one of campaign-definition/);
  const eco = lane({ preference: "economy" });
  eco.exploit();
  assert.equal(eco.ask({ role: "mechanism-discovery", leverage: "performance-bound" }).model, "strategist", "economy does not");
});

test("one lane in discovery does not move another", () => {
  const budgetDir = tmp("rt-budget-");
  const a = lane({ budgetDir });
  const b = lane({ budgetDir });
  a.ev("scoped", { openEnded: true });
  b.exploit();
  assert.deepEqual([a.ask({ role: "mechanism-discovery" }).policy, b.ask().policy], ["premium", "lite"]);
});

test("escalation: a reason with records, one level at a time, within the limits of the task", () => {
  const l = lane();
  l.exploit();
  assert.match(l.ask({ task: "t", escalate: { reason: "stuck", refs: [] } }).reasons[0], /needs a reason and the records/);
  const e = l.ask({ task: "t", escalate: { reason: "same unexplained stall", refs: ["ledger:e1"] } });
  assert.deepEqual([e.action, e.model, e.level, e.escalation?.reason], ["run", "strategist", 1, "same unexplained stall"]);
  assert.equal(entries(readRows(l.d.budgetDir!), new Date("2027-01-01T11:00:00Z"))[0].counts.escalations, 1);
  const second = l.ask({ task: "t", escalate: { reason: "still", refs: ["ledger:e2"] } });
  assert.equal(second.action, "refuse");
  assert.match(second.reasons.join(), /level 2 is beyond them/, "lite has one stronger model for this role");
});

test("what failed is not tried again as it was, and a question does not go round in a circle", () => {
  const l = lane();
  l.exploit();
  l.ev("failure", { approach: "@attn", cause: "rejected: gate" });
  assert.match(l.ask({ approach: "@attn" }).reasons[0], /@attn already failed \(rejected: gate, x\d+\): say what is materially different/);
  const again = l.ask({ approach: "@attn", changed: "the layout keeps 32-byte alignment now" });
  assert.equal(again.action, "run");
  const first = l.ask({ role: "profiling", task: "why does decode stall?" });
  const mid = l.ask({ role: "isa-inspection", task: "read the decode ISA", parent: first.id });
  const back = l.ask({ role: "profiling", task: "Why does decode stall?", parent: mid.id });
  assert.match(back.reasons[0], /circular delegation/);
  assert.equal(taskKey("Why does decode stall?"), taskKey("why  does decode stall"));
});

test("a review is never the author's, and runs under the validate policy from a cheap lane", () => {
  const l = lane();
  l.exploit();
  const required = { review: { required: true } };
  const r = l.ask({ role: "assumption-review", author: "worker", ...required });
  assert.deepEqual([r.model, r.policy, r.state], ["opus", "balanced", "exploit"]);
  assert.equal(l.ask({ role: "assumption-review", author: "opus", ...required }).reasons.length > 0, true);
  const other = l.ask({ role: "scientific-review", author: "opus", ...required });
  assert.equal(other.model, "astra");
});

const WHY = { why: "closing", checks: ["t12"] };

test("a routine candidate is not reviewed: nothing requires it, and no model is asked without a reason and the checks before it", () => {
  const l = lane();
  l.exploit();
  const routine = l.ask({ role: "scientific-review", author: "worker" });
  assert.deepEqual([routine.action, routine.model], ["refuse", undefined]);
  assert.match(routine.reasons[0], /^R0: nothing requires this review, and checks without a model decide/);
  assert.match(l.ask({ role: "scientific-review", review: { why: "closing" } }).reasons[0], /^R0: run what can be checked without a model first/);
});

test("what is easy to check goes to a cheap model, what is not to a strong one, and the answer to an objection to a third", () => {
  const l = lane();
  l.exploit();
  const first = l.ask({ role: "scientific-review", author: "worker", review: { why: "contradiction", checks: ["t12"], artifact: "a" } });
  assert.deepEqual([first.model, first.policy, first.review?.tier], ["strategist", "lite", "R1"]);
  const second = l.ask({ role: "scientific-review", author: "strategist", review: { why: "contradiction", checks: ["t12"], artifact: "b" } });
  assert.deepEqual([second.action, second.model], ["run", "opus"], "the cheap one wrote it: a stronger one looks");
  finish(l.d, second, { result: "not-useful" });
  const strong = l.ask({ role: "scientific-review", author: "worker", review: { ...WHY, artifact: "c" } });
  assert.deepEqual([strong.action, strong.model, strong.policy, strong.review?.tier], ["run", "opus", "balanced", "R2"]);
  const critic = l.ask({ role: "scientific-review", author: "worker", review: { ...WHY, artifact: "c", answers: strong.id } });
  assert.deepEqual([critic.model, critic.review?.tier], ["astra", "R3"], "neither the author nor the first reviewer");
});

test("optional reviews use up their share of the budget, and a required one still runs", () => {
  const l = lane({ budgets: { campaign: { usd: 160 } } });
  l.exploit();
  const review = (o: object) => l.ask({ role: "scientific-review", author: "worker", campaign: "c", review: o });
  const one = review({ ...WHY, artifact: "a" });
  assert.equal(one.action, "run");
  finish(l.d, one, { cost: { usd: 6, kind: "billed" }, result: "useful", kind: "flaw" });
  const two = review({ ...WHY, artifact: "b" });
  assert.equal(two.action, "refuse");
  assert.match(two.reasons[0], /campaign usd: reviews that nothing requires may use 8, 6 is used/);
  const must = review({ required: true, artifact: "b" });
  assert.deepEqual([must.action, must.model, must.review?.required], ["run", "opus", true]);
  l.ev("scoped", { openEnded: true });
  l.ev("finding", { model: "worker", text: "a 9% mechanism" });
  finish(l.d, must, { cost: { usd: 6, kind: "billed" }, result: "useful", kind: "flaw" });
  assert.equal(l.ask({ role: "scientific-review", campaign: "c" }).action, "run", "a finding that waits is reviewed, too");
  const report = formatEconomics(l.d.ctx, l.d.stateDir, readDecisionRows(l.d.stateDir), entries(readRows(l.d.budgetDir!), new Date("2027-01-02")), []);
  assert.match(report, /reviews that were required: 1, \$6\.00, 50\.0% of the spend, useful 1 \(\$6\.00 each\)\n +reviews that nothing required: 1, \$6\.00, 50\.0% of the spend, useful 1 \(\$6\.00 each\); refused 1/);
});

test("nothing the asker adds moves a required review: no other model, no command in its place", () => {
  const l = lane();
  l.exploit();
  const first = l.ask({ role: "scientific-review", author: "worker", review: { ...WHY, artifact: "a" } });
  finish(l.d, first, { cost: { usd: 6, kind: "billed" }, result: "useful" });
  const must = l.ask({ role: "scientific-review", author: "worker", kind: "proof-check", review: { required: true, why: "contradiction", artifact: "a", answers: first.id } });
  assert.deepEqual([must.action, must.model, must.policy, must.review?.tier], ["run", "opus", "balanced", undefined]);
});

test("the share also holds for what a run's use is only known of afterwards", () => {
  const l = lane({ budgets: { campaign: { outputTokens: 1000 } } });
  l.exploit();
  const review = (o: object) => l.ask({ role: "scientific-review", author: "worker", campaign: "c", review: o });
  const one = review({ ...WHY, artifact: "a" });
  finish(l.d, one, { cost: { usd: 1, kind: "billed" }, requests: [{ input: 10, output: 90 }], result: "useful" });
  assert.match(review({ ...WHY, artifact: "b" }).reasons[0], /campaign outputTokens: reviews that nothing requires may use 50, 90 is used/);
  assert.equal(review({ required: true }).action, "run");
  const none = lane({ budgets: { campaign: { gpuMinutes: 0, experiments: 0 } } });
  none.exploit();
  assert.equal(none.ask({ role: "scientific-review", author: "worker", campaign: "c", review: { ...WHY, artifact: "a" } }).action, "run", "a limit of something it does not use");
});

test("a review that ended without an answer is no answer: the same bytes may be asked about again", () => {
  const l = lane();
  l.exploit();
  const review = () => l.ask({ role: "scientific-review", author: "worker", review: { ...WHY, artifact: "a" } });
  finish(l.d, review(), { result: "failed", text: "exit 1" });
  const second = review();
  assert.equal(second.action, "run");
  finish(l.d, second, { result: "unknown" });
  finish(l.d, second, { result: "failed", text: "what somebody says of it later" });
  assert.equal(review().action, "refuse", "it did answer");
  const was = readDecisionRows(l.d.stateDir).flatMap((r) => (r.type === "decision" ? [r.action] : []));
  assert.deepEqual(simulate({ ctx: l.d.ctx, prices: () => undefined, rows: readDecisionRows(l.d.stateDir), evidence: readEvidence(l.d.stateDir) }).map((r) => r.now.action), was);
});

test("a failure is known from when it happened, and a review refused before it was classed is not required in a replay", () => {
  const l = lane();
  l.exploit();
  const review = () => l.ask({ role: "scientific-review", author: "worker", review: { ...WHY, artifact: "a" } });
  const first = review();
  assert.equal(review().action, "refuse");
  finish(l.d, first, { result: "failed", text: "exit 1" });
  l.ev("paused", { by: "user" });
  const resting = l.ask({ role: "scientific-review", author: "worker" });
  assert.deepEqual([resting.action, resting.review?.required], ["refuse", false]);
  assert.deepEqual(simulate({ ctx: l.d.ctx, prices: () => undefined, rows: readDecisionRows(l.d.stateDir), evidence: [] }).map((r) => r.now.action), ["run", "refuse", "refuse"]);
});

test("reviews recorded before they had reasons replay as they were decided", () => {
  const l = lane();
  l.exploit();
  for (let i = 0; i < 5; i++) finish(l.d, l.ask({ role: "scientific-review", author: "worker", review: { required: true } }), { cost: { usd: 1, kind: "billed" }, result: "useful" });
  const old = readDecisionRows(l.d.stateDir).map((r) => (r.type === "decision" ? { ...r, review: undefined, request: { ...r.request, review: undefined } } : r));
  const replayed = simulate({ ctx: l.d.ctx, prices: () => undefined, rows: old, evidence: readEvidence(l.d.stateDir) });
  assert.deepEqual(replayed.map((r) => [r.was.model, r.now.action, r.same]), Array(5).fill(["opus", "run", true]));
});

test("without a budget the number a day is the limit, and the same bytes are looked at once", () => {
  const l = lane();
  l.exploit();
  const review = (artifact: string) => {
    const d = l.ask({ role: "scientific-review", author: "worker", review: { ...WHY, artifact } });
    if (d.action === "run") finish(l.d, d, { cost: { usd: 1, kind: "billed" }, result: "not-useful" });
    return d;
  };
  const first = review("a");
  assert.match(review("a").reasons[0], new RegExp(`^the same bytes were reviewed already: use the answer of ${first.id} `));
  for (const x of ["b", "c", "d"]) assert.equal(review(x).action, "run");
  assert.match(review("e").reasons[0], /^4 reviews that nothing required today, the most allowed: the work goes on without it/);
  l.tick(24 * 3_600_000);
  assert.equal(review("e").action, "run");
});

test("the model whose finding waits does not review it; when nobody else can, the lane goes on and the finding stays unadmitted", () => {
  const l = lane();
  l.ev("scoped", { openEnded: true });
  l.ev("finding", { model: "opus", text: "a 9% mechanism" });
  const r = l.ask({ role: "scientific-review" });
  assert.deepEqual([r.state, r.model], ["validate", "astra"]);

  const only = (o: Parameters<typeof lane>[0]) => {
    const x = lane(o);
    x.ev("scoped", { openEnded: true });
    x.ev("finding", { model: "opus", text: "a 9% mechanism" });
    return [x, x.ask({ role: "scientific-review" })] as const;
  };
  const noModel = { models: { ...OVERLAY.models, astra: { ...OVERLAY.models.astra, available: false, reason: "no quota" } } };
  const [x, no] = only({ overlay: noModel });
  assert.deepEqual([no.action, no.unreviewed], ["refuse", "no model that did not write it can run"]);
  assert.match(no.reasons.join("; "), /nothing is admitted.*the operator can review it/);
  const s = readScopes(x.d.stateDir)[0];
  assert.deepEqual([s.state, s.history.at(-1)!.rule], ["exploit", "review-unavailable"]);
  assert.equal(readEvidence(x.d.stateDir).some((e) => e.kind === "admitted"), false);
  assert.equal(x.ask().action, "run", "and there is work it can do");

  const [y, poor] = only({ budgets: { campaign: { usd: 7 } } });
  assert.equal(poor.unreviewed, "the budget holds no review");
  assert.equal(readScopes(y.d.stateDir)[0].state, "exploit");
  // A reviewer that is only busy is waited for.
  const [z, first] = only({});
  assert.equal(first.action, "run");
  const busy = z.ask({ role: "scientific-review" });
  assert.deepEqual([busy.action, busy.unreviewed, readScopes(z.d.stateDir)[0].state], ["refuse", undefined, "validate"]);
});

test("a frontier model gets two runs in a state, then hands back", () => {
  const l = lane();
  l.ev("scoped", { openEnded: true });
  for (let i = 0; i < 2; i++) finish(l.d, l.ask({ role: "mechanism-discovery" }), { cost: { usd: 5, kind: "estimated" } });
  const third = l.ask({ role: "mechanism-discovery" });
  assert.equal(third.action, "refuse");
  assert.match(third.reasons[0], /2 frontier runs in discover .* hand back/);
  assert.equal(l.ask({ role: "literature-research" }).action, "run", "cheaper work goes on");
});

test("a campaign that uses up its budget pauses: refused, resumable, and on again where it was with a larger one", () => {
  const budgetDir = tmp("rt-budget-");
  const stateDir = tmp("rt-state-");
  const l = lane({ budgetDir, stateDir, budgets: { campaign: { usd: 4 } } });
  l.exploit();
  finish(l.d, l.ask({ campaign: "c" }), { requests: [{ input: 500_000, cacheRead: 1_000_000, output: 80_000 }] });
  const next = l.ask({ campaign: "c" });
  assert.equal(entries(readRows(budgetDir), new Date("2027-01-01T11:00:00Z"))[0].counts.usd, 1, "cached input at its own price");
  finish(l.d, next, { requests: [{ input: 1_000_000, output: 20_000 }] });
  const ordinary = l.ask({ campaign: "c" });
  assert.match(ordinary.reasons[0], /campaign usd: 1.4 of 4 is kept for frontier work and discovery and bound research, and the rest has 0.5 left/);
  assert.equal(readScopes(stateDir)[0].state, "exploit", "what is kept for discovery is still there, so the lane goes on");
  const search = l.ask({ role: "independent-research", campaign: "c" });
  assert.deepEqual([search.action, search.model], ["run", "worker"]);
  finish(l.d, search, { requests: [{ input: 1_400_000, output: 0 }] });
  const out = l.ask({ campaign: "c" });
  assert.equal(out.action, "refuse");
  assert.match(out.reasons[0], /campaign usd: 3.5 used or reserved of 4, 1 asked for/);
  assert.match(l.ask({ campaign: "c" }).reasons[0], /^paused \(budget\) since .*budget: campaign usd/);
  assert.equal(readScopes(stateDir)[0].state, "paused");
  const more = lane({ budgetDir, stateDir, budgets: { campaign: { usd: 20 } }, start: "2027-01-01T12:00:00.000Z" });
  const d = route(more.d, { id: "later", lane: "lane", role: "kernel-implementation", task: "go on", campaign: "c" });
  assert.deepEqual([d.action, d.state], ["run", "exploit"]);
});

test("the last of a budget goes to one of two lanes, and a run that never started gives it back", () => {
  const budgetDir = tmp("rt-budget-");
  const [a, b] = ["a", "b"].map(() => lane({ budgetDir, budgets: { campaign: { usd: 1.6 } } }));
  a.exploit();
  b.exploit();
  const first = route(a.d, { id: "one", lane: "a", role: "kernel-implementation", task: "x", campaign: "c" });
  const second = route(b.d, { id: "two", lane: "b", role: "kernel-implementation", task: "y", campaign: "c" });
  assert.deepEqual([first.action, second.action], ["run", "refuse"]);
  cancel(a.d, first, "the CLI did not start");
  assert.equal(route(a.d, { id: "three", lane: "a", role: "kernel-implementation", task: "z", campaign: "c" }).action, "run");
});

test("a missing model is a refusal that names it, and a cheaper one is not put in its place", () => {
  const overlay = structuredClone(OVERLAY) as any;
  overlay.models.astra = { ...overlay.models.astra, available: false, reason: "quota spent" };
  const l = lane({ overlay });
  l.ev("scoped", { openEnded: true });
  const d = l.ask({ role: "mechanism-discovery" });
  assert.equal(d.action, "refuse");
  assert.match(d.reasons.join(), /astra is switched off in the registry: quota spent/);
});

test("a restart goes on where it was, from the files and from the evidence alone", () => {
  const l = lane();
  l.exploit();
  for (const a of ["@a", "@b"]) l.ev("failure", { approach: a, cause: "x" });
  const before = readScopes(l.d.stateDir)[0];
  const again = lane({ stateDir: l.d.stateDir, start: "2027-01-01T12:00:00.000Z" });
  assert.deepEqual(laneState(again.d, "lane")!.scope, before);
  fs.rmSync(path.join(l.d.stateDir, "routing", "scopes"), { recursive: true });
  assert.deepEqual(laneState(again.d, "lane")!.scope, before, "rebuilt from evidence.jsonl");
  assert.equal(readEvidence(l.d.stateDir).length, 3);
});

test("evidence from the ledger: trials by approach and cause, no failure from what was not measured", () => {
  const dir = tmp("rt-state-");
  const led = new Ledger(path.join(dir, "experiments.jsonl"));
  const at = (i: number) => new Date(Date.UTC(2027, 0, 1, 10, i)).toISOString();
  const trial = (i: number, lever: string, verdict: string, o: object = {}) => {
    const v = led.append({ kind: "variant", label: `t${i}`, verdict, ts: at(i), ...o } as any);
    led.append({ kind: "lever", source: "harness", lever, outcome: "rejected", evidence: `t${i} ${v.id}`, ts: at(i) } as any);
  };
  trial(1, "fuse @decode_attn", "rejected: gate: golden differs at token 12");
  trial(2, "fuse @decode_attn wider", "rejected: gate: golden differs at token 99");
  trial(3, "pack @moe_router", "could not measure: host busy");
  trial(4, "pack @moe_router", "stack: parked");
  trial(5, "pack @moe_router", "rejected: gate: golden differs at token 3", { probe: "did not engage: moe_router_v2 never dispatched" });
  led.append({ kind: "lever", lever: "tile @kv", outcome: "rejected", reason: "slower", ts: at(6), forecast: { metric: "decode_tps", value: 6, range: [4, 8], unit: "%", basis: "model" }, forecastOutcome: { actual: -2, unit: "%" } } as any);
  fs.writeFileSync(path.join(dir, "stack.jsonl"), [{ op: "done", ids: ["s1", "s2"], trial: "t7", kept: false, ts: at(7) }, { op: "done", ids: ["s3", "s4"], trial: "t8", kept: false, ts: at(8) }, { op: "void", trial: "t8", ts: at(9) }].map((r) => JSON.stringify(r)).join("\n"));
  const ev = harnessEvidence(dir, led.read(), at(0));
  const fails = ev.filter((e) => e.kind === "failure");
  assert.deepEqual(fails.map((e) => e.refs!.length), [1, 1, 1, 1]);
  assert.equal(fails[0].approach, fails[1].approach, "another parameter of one idea is one approach");
  assert.equal(fails[0].cause, fails[2].cause, "numbers do not tell causes apart");
  assert.notEqual(fails[0].approach, fails[2].approach);
  const disc = ev.find((e) => e.kind === "discrepancy")!;
  assert.deepEqual([disc.predicted, disc.measured, disc.sigma], [6, -2, 1]);
  assert.deepEqual(ev.filter((e) => e.kind === "composition-regression").map((e) => e.cause), ["s1+s2"], "a voided stack says nothing");
  assert.equal(ev.filter((e) => e.kind === "mechanism-mismatch").length, 1);
  assert.notEqual(approachOf({ lever: "fuse @decode_attn", principle: "Fusion" }), approachOf({ lever: "fuse @decode_attn", principle: "Packing" }), "another idea on the same kernel is another approach");
  assert.equal(harnessEvidence(dir, led.read(), at(0), "@moe_router").filter((e) => e.kind === "failure").length, 1);
});

test("shadow learning is written down and changes nothing; empirical follows it, never for a review", () => {
  const obs = (model: string, n: number, useful: number, usd: number): Observation[] => Array.from({ length: n }, (_, i) => ({ model, role: "profiling", coverage: "B", state: "exploit", usd, useful: i < useful }));
  const s = { role: "profiling", coverage: "B" as const, state: "exploit" };
  assert.match(recommend(obs("worker", 12, 1, 1), s, "worker", ["strategist"], 30).basis, /too few comparable runs .*worker 12, strategist 0 of 30/);
  const both = [...obs("worker", 40, 2, 1), ...obs("strategist", 40, 36, 3)];
  assert.equal(recommend(both, s, "worker", ["strategist"], 30).model, "strategist");
  assert.equal(recommend([...obs("worker", 40, 20, 1), ...obs("strategist", 40, 36, 3)], s, "worker", ["strategist"], 30).model, "worker");
  assert.equal(recommend(both, { ...s, coverage: "C" }, "worker", ["strategist"], 30).model, undefined, "harder work is not compared with easier");
  const w = wilson(0, 0);
  assert.deepEqual([w.low, w.high], [0, 1]);

  const l = lane();
  l.exploit();
  both.forEach((o, i) => {
    appendRow(l.d.stateDir, { type: "decision", id: `p${i}`, ts: "2027-01-01T09:00:00.000Z", lane: "lane", scope: "lane", action: "run", reasons: [], role: o.role, task: "", taskKey: `k${i}`, model: o.model, coverage: o.coverage, state: o.state, alternatives: [], remaining: [], config: "x", request: { id: `p${i}`, ts: "2027-01-01T09:00:00.000Z", lane: "lane", task: "" } });
    appendRow(l.d.stateDir, { type: "outcome", id: `p${i}`, ts: "2027-01-01T09:00:00.000Z", result: o.useful ? "useful" : "not-useful", usd: o.usd });
  });
  const d = l.ask({ role: "profiling" });
  assert.deepEqual([d.model, d.shadow?.model], ["worker", "strategist"]);
  l.d.ctx.adaptive!.preset.adaptive!.learning.mode = "empirical";
  assert.equal(l.ask({ role: "profiling" }).model, "strategist");
  assert.equal(l.ask({ role: "scientific-review" }).shadow, undefined);
});

test("exploration: only with a dollar budget, a fixed share by assignment id, and not on trusted work", () => {
  let refused = 0;
  const count = (budgets: Budgets | undefined, role: string) => {
    const l = lane({ budgets });
    l.exploit();
    let n = 0;
    for (let i = 0; i < 120; i++) {
      const d = route(l.d, { id: `x-${i}`, lane: "lane", role, task: `t${i}`, campaign: "c" });
      if (d.exploration) n++;
      if (d.action === "run") cancel(l.d, d, "test");
      else refused++;
    }
    return n;
  };
  const n = count({ campaign: { usd: 1000 } }, "profiling");
  assert.ok(n > 0 && n < 20, `${n} of 120`);
  assert.equal(count({ campaign: { usd: 1000 } }, "profiling"), n, "the same ones again");
  assert.deepEqual([count(undefined, "profiling"), count({ campaign: { usd: 1000 } }, "benchmark-construction")], [0, 0]);
  // A share that holds no run: the work goes to the model it would have had, not away.
  assert.deepEqual([count({ campaign: { usd: 20 } }, "profiling"), refused], [0, 0]);
});

test("a static preset is decided, budgeted and recorded too, without states or tools first", () => {
  const l = lane({ preset: "balanced", budgets: { campaign: { usd: 10 } } });
  const d = l.ask({ kind: "admission", role: "mechanism-discovery", campaign: "c" });
  assert.deepEqual([d.action, d.model, d.state, d.preset], ["run", "astra", undefined, "balanced"]);
  const o = finish(l.d, d, { requests: [{ input: 1e6, output: 1e5 }] });
  assert.deepEqual([o.usd, o.costKind], [12, "estimated"]);
  assert.deepEqual(readDecisionRows(l.d.stateDir).map((r) => r.type), ["decision", "outcome"]);
  assert.equal(fs.existsSync(path.join(l.d.stateDir, "routing", "scopes")), false);
});

test("handoffs: bounded, with a record behind each fact and a stop condition, never a transcript", () => {
  const h = { objective: "+5% decode", question: "Why does the packed layout stall?", deliverable: "the mechanism and one cheap test", stop: ["after one GPU hour"], facts: [{ text: "golden gate passes", ref: "ledger:e1" }], hypothesis: "bank conflicts", attempts: [{ what: "pad 32", outcome: "no change", ref: "t12" }] };
  assert.deepEqual(handoffErrors(h), []);
  const text = formatHandoff(h);
  assert.match(text, /golden gate passes \[ledger:e1\]/);
  assert.match(text, /Current hypothesis \(not verified\)/);
  assert.match(handoffErrors({ ...h, stop: [] })[0], /stop: missing/);
  assert.match(handoffErrors({ ...h, facts: [{ text: "it is the cache", ref: "" }] })[0], /no record behind it; it is a hypothesis/);
  assert.match(handoffErrors({ ...h, measurements: ["x".repeat(5000)] })[0], /give a path or record id instead/);
  assert.match(handoffErrors({ ...h, attempts: Array(40).fill(h.attempts[0]) })[0], /40 entries, at most 12/);
});
