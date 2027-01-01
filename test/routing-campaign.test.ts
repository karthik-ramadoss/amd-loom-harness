// How far there is still to go (lib/routing/bounds.ts, campaign.ts): scoped bounds by their basis, the gap with its
// uncertainty, probes that are never goals, checkpoints that end nothing, optimality only from a proof in its scope.
//
//   node --test test/routing-campaign.test.ts

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { type Bound, type Measured, type Subject, boundErrors, gap, mismatch, near, probe, strongest, toMs } from "../lib/routing/bounds.ts";
import { appendCampaign, bestMeasured, boundsOf, campaignEvidence, deadlineAt, openOpportunities, parseCheckpoint, readCampaign } from "../lib/routing/campaign.ts";
import type { RoutingContext } from "../lib/routing/resolve.ts";
import { Ledger } from "../lib/ledger.ts";
import { writeState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

const S: Subject = { metric: "decode_tps", workload: "chat, 2k context", hardware: "gpu-a", region: "program", name: "model-x", semantics: "exact tokens" };
const bound = (id: string, tps: number, o: Partial<Bound> = {}): Bound => ({ id, ts: "2027-01-01T00:00:00.000Z", subject: S, ceiling: "fundamental", basis: "proven", ms: toMs("decode_tps", tps), assumptions: [{ text: "every weight is read once per token", holds: true }], refs: ["proofs/x"], ...o });
const best = (tps: number, sigma?: number): Measured => ({ subject: S, ms: toMs("decode_tps", tps), ...(sigma ? { sigma } : {}), ref: "trial:t9" });

test("the gap is to the strongest proven bound that applies; a weaker basis never makes one", () => {
  const g = gap(best(100, 0.05), [bound("weak", 400), bound("strong", 125), bound("spec", 110, { basis: "hardware-spec" }), bound("seen", 105, { basis: "empirical" })])!;
  assert.deepEqual([g.bound.id, g.tBest, g.tLower, g.absolute, g.state], ["strong", 10, 8, 2, "open"]);
  assert.equal(g.maxGain, 0.25);
  assert.ok(g.range![0] < 0.25 && g.range![1] > 0.25);
  assert.equal(gap(best(100), [bound("spec", 110, { basis: "hardware-spec" }), bound("guess", 101, { basis: "heuristic" })]), undefined, "no proven bound: nothing is said of optimality");
});

test("bounds of another workload, machine, contract or region do not apply, nor one whose assumption failed", () => {
  for (const [k, v] of Object.entries({ workload: "long context", hardware: "gpu-b", semantics: "1e-3", region: "kernel", name: "model-y" })) assert.match(mismatch(bound("b", 125, { subject: { ...S, [k]: v } as Subject }), S)!, new RegExp(`^${k}: `));
  const broken = bound("b", 125, { assumptions: [{ text: "placement is fixed", holds: false }] });
  assert.match(mismatch(broken, S)!, /no longer holds: placement is fixed/);
  assert.equal(strongest([broken, bound("c", 200)], S)?.id, "c");
});

test("close to a bound means within what can be measured; faster than it means an assumption is wrong", () => {
  const b = [bound("b", 125)];
  assert.equal(gap(best(124, 0.1), b)!.state, "closed");
  assert.equal(gap(best(124), b)!.state, "open", "without an uncertainty a gap is never closed");
  assert.equal(gap(best(160, 0.1), b)!.state, "contradicted");
  assert.equal(gap(best(126, 0.1), b)!.state, "closed", "within the noise");
});

test("probes: what each size of step would take, by the ceilings in its way; none of them is a verdict on a change", () => {
  const bs = [bound("impl", 104, { ceiling: "implementation", basis: "empirical", assumptions: [{ text: "two passes over the KV cache", holds: true }] }), bound("flow", 118, { ceiling: "dataflow", basis: "hardware-spec" }), bound("law", 130)];
  const p = probe(best(100), bs);
  const by = Object.fromEntries(p.map((x) => [x.label, x]));
  assert.deepEqual(["+1%", "+5%", "+10%", "+20%", "+40%", "the proven bound"].map((k) => by[k].verdict), ["allowed", "revise", "revise", "revise", "excluded", "revise"]);
  assert.deepEqual(by["+5%"].blockers.map((x) => x.id), ["impl"]);
  assert.deepEqual(by["+5%"].blockers[0].assumptions, ["two passes over the KV cache"]);
  assert.deepEqual(by["+20%"].blockers.map((x) => x.id), ["impl", "flow"]);
  assert.deepEqual(near(best(100), bs).map((x) => [x.bound.id, x.next]), [["impl", "kernel-family"]], "near one ceiling: look at the next");
});

test("a bound says what it is of, rests on named assumptions, and a proven one names its proof", () => {
  assert.deepEqual(boundErrors(bound("b", 125)), []);
  assert.match(boundErrors(bound("b", 125, { assumptions: [] }))[0], /every ceiling rests on some/);
  assert.match(boundErrors(bound("b", 125, { refs: [] }))[0], /names its proof/);
  assert.match(boundErrors({ ...bound("b", 125), subject: { ...S, semantics: "" } })[0], /^semantics: missing/);
});

test("checkpoints: gains over the baseline, absolute values, a reference on all it has or on one metric", () => {
  const o = { best: { decode_tps: 110, ttft_ms: 180 }, base: { decode_tps: 100, ttft_ms: 200 }, references: { ref: { decode_tps: 105, ttft_ms: 150 } } };
  const r = (t: string) => parseCheckpoint(t)?.reached(o);
  assert.deepEqual(["+5%", "+10% decode_tps", "+12% decode_tps", "+10% ttft_ms", "decode_tps>=111", "ttft_ms<=180", "beat ref", "beat ref decode_tps", "beat nobody"].map(r), [true, true, false, true, false, true, false, true, false]);
  assert.equal(parseCheckpoint("show a new mechanism"), undefined, "recorded by hand");
});

const ctx = (o: object = {}) => ({ project: { subject: { name: "model-x", workload: S.workload, hardware: "gpu-a", semantics: "exact tokens" }, checkpoints: ["+5%"], ...o }, runtime: {} }) as unknown as RoutingContext;

function lane(tps: number, madPct = 0.5) {
  const dir = tmp("rt-camp-");
  new Ledger(path.join(dir, "experiments.jsonl")).append({ kind: "variant", label: "t9", verdict: "better: +x", spread: { decode_tps: madPct } });
  writeState(dir, { champion: { label: "t9", hash: "h", metrics: { decode_tps: tps }, ts: "2027-01-02T00:00:00.000Z" }, baseline: { label: "t1", metrics: { decode_tps: 100 } }, claimed: { decode_tps: tps / 100 }, targets: { decode_tps: 150 } });
  return dir;
}
const kinds = (dir: string, c = ctx()) => campaignEvidence(dir, c, "2027-01-03T00:00:00.000Z").map((e) => e.kind);

test("the champion: a target reached is a checkpoint and nothing else; `loom-pi targets` are checkpoints too", () => {
  assert.deepEqual(kinds(lane(103)), []);
  assert.deepEqual(kinds(lane(120)), ["checkpoint"]);
  assert.deepEqual(campaignEvidence(lane(151), ctx(), "2027-01-03T00:00:00.000Z").map((e) => e.text), ["+5%, with t9", "decode_tps>=150, with t9"]);
});

test("optimal: only from a proven bound on the same subject, every metric, within the uncertainty", () => {
  const dir = lane(124);
  appendCampaign(dir, { type: "bound", ...bound("law", 125) });
  assert.deepEqual(kinds(dir), ["checkpoint", "optimal"]);
  assert.match(campaignEvidence(dir, ctx(), "2027-01-03T00:00:00.000Z").at(-1)!.text!, /model-x on gpu-a, chat, 2k context, exact tokens/, "its scope is said");
  assert.deepEqual(kinds(dir, ctx({ subject: undefined })), ["checkpoint"], "numbers of nothing in particular compare with no bound");
  const spec = lane(124);
  appendCampaign(spec, { type: "bound", ...bound("sheet", 125, { basis: "hardware-spec" }) });
  assert.deepEqual(kinds(spec), ["checkpoint"]);
  const fast = lane(140);
  appendCampaign(fast, { type: "bound", ...bound("law", 125) });
  const d = campaignEvidence(fast, ctx(), "2027-01-03T00:00:00.000Z").at(-1)!;
  assert.deepEqual([d.kind, d.predicted], ["discrepancy", 8]);
  appendCampaign(fast, { type: "bound-revised", id: "law", ts: "2027-01-03T00:00:00.000Z", why: "the cache keeps them", assumption: "every weight is read once per token", refs: ["t9"] });
  assert.deepEqual(kinds(fast), ["checkpoint"], "a revised bound constrains nothing");
  assert.equal(boundsOf(readCampaign(fast)).length, 1, "and stays on the record");
});

test("the uncertainty of a champion is its trial's spread; opportunities stay until closed with a reason", () => {
  const dir = lane(125, 1);
  const m = bestMeasured({ champion: { label: "t9", hash: "h", metrics: { decode_tps: 125 }, ts: "" } }, new Ledger(path.join(dir, "experiments.jsonl")).read(), ctx().project.subject)[0];
  assert.ok(Math.abs(m.sigma! - 0.118608) < 1e-6);
  const op = (id: string) => ({ type: "opportunity" as const, id, ts: "2027-01-01T00:00:00.000Z", level: 3 as const, text: id });
  appendCampaign(dir, op("o1"));
  appendCampaign(dir, op("o2"));
  appendCampaign(dir, { type: "opportunity-closed", id: "o1", ts: "2027-01-01T00:00:00.000Z", why: "measured", refs: ["t3"] });
  assert.deepEqual(openOpportunities(readCampaign(dir)).map((x) => x.id), ["o2"]);
});

test("a deadline is a time or a duration from the start", () => {
  assert.equal(deadlineAt("8h", "2027-01-01T00:00:00.000Z"), "2027-01-01T08:00:00.000Z");
  assert.equal(deadlineAt("2027-01-02T00:00:00Z", "x"), "2027-01-02T00:00:00.000Z");
  assert.equal(deadlineAt(undefined, "x"), undefined);
  assert.throws(() => deadlineAt("soon", "2027-01-01T00:00:00.000Z"), /an ISO time, or a duration/);
});
