// How far there is still to go (lib/routing/bounds.ts, campaign.ts): scoped bounds by their basis, the gap with its
// uncertainty, probes that are never goals, checkpoints that end nothing, optimality only from a proof in its scope.
//
//   node --test test/routing-campaign.test.ts

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { type Bound, type Measured, type Subject, basisText, boundErrors, gap, mismatch, near, probe, strongest, toMs } from "../lib/routing/bounds.ts";
import { appendCampaign, bestMeasured, boundsOf, campaignEvidence, changedGround, deadlineAt, openOpportunities, parseCheckpoint, readCampaign } from "../lib/routing/campaign.ts";
import { type Proof, prove } from "../lib/routing/proof.ts";
import type { RoutingContext } from "../lib/routing/resolve.ts";
import { MODEL_FORMAT_VERSION } from "../lib/discover/model.ts";
import { Ledger } from "../lib/ledger.ts";
import { writeState } from "../lib/state.ts";
import { controllerCfg, newScope, step, type Evidence } from "../lib/routing/adaptive.ts";
import { makeFakeChecker, tmp } from "./helpers.ts";

const S: Subject = { metric: "decode_tps", workload: "chat, 2k context", hardware: "gpu-a", region: "program", name: "model-x", semantics: "exact tokens" };
const fileOf = (text: string) => {
  const f = path.join(tmp("rt-proof-"), "table.csv");
  fs.writeFileSync(f, text);
  return { path: f, sha256: createHash("sha256").update(text).digest("hex") };
};
const PROOF: Proof = { ts: "2027-01-01T00:00:00.000Z", files: [fileOf("recorded")], device: "gpu0", group: "all", targetPct: 20, todayNs: 10_000_000, leastNs: 8_000_000, checker: fileOf("checker") };
const bound = (id: string, tps: number, o: Partial<Bound> = {}): Bound => ({ id, ts: "2027-01-01T00:00:00.000Z", subject: S, ceiling: "fundamental", basis: "proven", ms: toMs("decode_tps", tps), assumptions: [{ text: "every weight is read once per token", holds: true }], refs: ["proofs/x"], proof: PROOF, ...o });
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
  assert.match(boundErrors(bound("b", 125, { proof: undefined, refs: ["proofs/no-such-file.lean"] }))[0], /needs a proof the checker accepted/);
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
  const said = lane(124);
  appendCampaign(said, { type: "bound", ...bound("said", 125, { proof: undefined, refs: ["proofs/no-such-file.lean"] }) });
  assert.deepEqual(kinds(said), ["checkpoint"], "a file name is no proof");
  const old = { ...PROOF, files: [fileOf("recorded")] };
  const redone = lane(124);
  appendCampaign(redone, { type: "bound", ...bound("law", 125, { proof: old }) });
  assert.deepEqual(kinds(redone), ["checkpoint", "optimal"]);
  fs.writeFileSync(old.files[0].path, "recorded again");
  assert.deepEqual([kinds(redone), basisText(boundsOf(readCampaign(redone))[0])], [["checkpoint"], "claimed proven, table.csv changed since the proof"]);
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

/** A made-up recording: two parts one after the other on one device, and the limits of each. */
function recorded(groups: [string, string]) {
  const dir = tmp("rt-graph-");
  const q = (value: number | null, unit: string) => ({ value, unit, level: "measured", source: "s" });
  const node = (id: string, group: string) => ({ id, device: "gpu0", group, layer: 0, time: { column: id, unit: "us", level: "measured", source: "t" }, floor: { ...q(null, "us"), reason: "none" }, bytes: q(null, "B"), ops: q(null, "ops"), hidden: false });
  const model = { format: MODEL_FORMAT_VERSION, project: "p", package: { name: "pkg", hash: "0000" }, workload: { name: "w", chats: 1, promptLengths: [64], draftDepth: 1, sampling: "greedy" }, anchor: { stepTime: { ...q(100, "us"), runs: 1 }, tokensPerStep: { ...q(1, "tok/step"), runs: 1 } }, attribution: { profiledStepTime: q(100, "us"), overhead: { explained: q(0, "us"), unexplained: q(0, "us") } }, devices: [{ id: "gpu0", kind: "gpu", exclusive: true, capacities: {} }], nodes: [node("a", groups[0]), node("b", groups[1])], edges: [{ from: "a", to: "b", kind: "data", source: "s" }], residents: [], assumptions: [] };
  const write = (n: string, t: string) => (fs.writeFileSync(path.join(dir, n), t), path.join(dir, n));
  return { dir, model: write("model.json", JSON.stringify(model)), recording: write("steps.csv", "rows,accepted,text,a,b\n1,1,t0,80,20\n1,1,t1,80,20\n"), limits: write("limits.json", JSON.stringify([{ device: "gpu0", group: groups[1], bytes: 90_000_000, rateBytesPerSec: 1e12, rateClass: "proven", source: "spec" }])) };
}

test("a proof is a certificate the checker accepts now: its value, scope and assumptions are the certificate's", () => {
  const r = recorded(["attention", "sampler"]);
  const ts = "2027-01-01T00:00:00.000Z";
  const ask = { model: r.model, recording: r.recording, part: "gpu0:sampler", targetPct: 30, checker: makeFakeChecker(r.dir, "accept"), ts };
  const p = prove(ask);
  assert.deepEqual([p.wholeProgram, p.proof.todayNs, p.proof.leastNs, p.proof.files.map((f) => path.basename(f.path))], [false, 100_000, 80_000, ["model.json", "steps.csv"]]);
  assert.ok(p.assumptions.some((a) => /every part but gpu0:sampler takes its recorded time/.test(a.text)) && p.assumptions.every((a) => a.holds));
  assert.throws(() => prove({ ...ask, checker: makeFakeChecker(r.dir, "refuse") }), /not proved: refused/);
  assert.throws(() => prove({ ...ask, checker: path.join(r.dir, "none") }), /not proved: not checked/);
  assert.throws(() => prove({ ...ask, targetPct: 20 }), /not proved: gpu0:sampler alone is open/);
  assert.throws(() => prove({ ...ask, part: "gpu0:moe" }), /no group gpu0:moe .*gpu0:attention, gpu0:sampler/);
  // One group that is the whole program, down to what its hardware proves it needs: the only way to a program's bound.
  const all = recorded(["all", "all"]);
  const w = prove({ ...ask, model: all.model, recording: all.recording, limits: all.limits, part: "gpu0:all", targetPct: 20 });
  assert.deepEqual([w.wholeProgram, w.proof.leastNs, w.proof.files.length], [true, 90_000, 3]);
  assert.ok(w.assumptions.some((a) => /no more than its proven rate/.test(a.text)));
});

test("a lane that rests is open again when its ground changes, each change once", () => {
  const cfg = controllerCfg(JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "..", "config", "presets", "adaptive.json"), "utf-8")).adaptive, "balanced");
  const at = (h: number) => new Date(Date.parse("2027-01-03T00:00:00.000Z") + h * 3_600_000).toISOString();
  const ev = (kind: Evidence["kind"], o: Partial<Evidence> = {}): Evidence => ({ id: `${kind}:${JSON.stringify(o)}`, ts: at(0), kind, by: "harness", ...o });
  const dir = lane(124);
  appendCampaign(dir, { type: "bound", ...bound("law", 125) });
  const look = (s: ReturnType<typeof newScope>, h: number) => {
    const own = campaignEvidence(dir, ctx(), at(h));
    return step(s, [...own, ...changedGround(dir, s, own, at(h))], cfg);
  };
  const first = look(newScope("lane", at(0)), 1).scope;
  assert.equal(first.state, "optimal");
  assert.deepEqual(look(first, 2).transitions, [], "nothing changed");
  // Its proof goes: no record says so, and the lane does not rest on it any longer.
  const gone = lane(124);
  appendCampaign(gone, { type: "bound", ...bound("law", 125, { proof: { ...PROOF, files: [{ path: "/no/such/table.csv", sha256: "x" }] } }) });
  assert.deepEqual(changedGround(gone, first, campaignEvidence(gone, ctx(), at(2)), at(2)).map((e) => e.text), ["no checked proof closes the gap any more"]);
  appendCampaign(dir, { type: "bound-revised", id: "law", ts: at(3), why: "the cache keeps them", refs: ["t9"] });
  const open = look(first, 4);
  assert.deepEqual([open.scope.state, open.transitions[0].reason], ["investigate", "the bound law no longer holds: the cache keeps them"]);

  const used = step(newScope("lane", at(0)), [0, 1, 2, 3, 4].map((l) => ev("saturated", { level: l as 0 })).concat(ev("exhausted", { ts: at(5) })), cfg).scope;
  assert.equal(used.state, "exhausted");
  assert.deepEqual(look(used, 6).transitions, [], "the champion and the revision are older than the rest");
  writeState(dir, { champion: { label: "t50", hash: "h2", metrics: { decode_tps: 140 }, ts: at(7) } });
  const again = look(used, 8).scope;
  assert.deepEqual([again.state, Object.keys(again.saturated)], ["investigate", ["2", "3", "4"]]);
  const env = (text: string, h: number) => ({ id: `environment:${h}`, ts: at(h), kind: "environment" as const, by: "harness" as const, text });
  const known = step(used, [env("sdk=1", 6)], cfg);
  assert.deepEqual([known.transitions, known.scope.world], [[], "sdk=1"], "the first look at it is no change");
  const sdk = step(known.scope, [env("sdk=2", 7)], cfg).scope;
  assert.deepEqual([sdk.state, Object.keys(sdk.saturated), sdk.world], ["investigate", [], "sdk=2"]);

  const stuck = step(newScope("lane", at(0)), [ev("blocked", { by: "agent", refs: ["r"], cause: "no quota", until: "Monday" })], cfg).scope;
  assert.deepEqual(changedGround(dir, stuck, [], at(0.5)), [], "not yet");
  assert.equal(look(stuck, 2).scope.state, "triage", "it looks again by itself");
});

test("a deadline is a time or a duration from the start", () => {
  assert.equal(deadlineAt("8h", "2027-01-01T00:00:00.000Z"), "2027-01-01T08:00:00.000Z");
  assert.equal(deadlineAt("2027-01-02T00:00:00Z", "x"), "2027-01-02T00:00:00.000Z");
  assert.equal(deadlineAt(undefined, "x"), undefined);
  assert.throws(() => deadlineAt("soon", "2027-01-01T00:00:00.000Z"), /an ISO time, or a duration/);
});
