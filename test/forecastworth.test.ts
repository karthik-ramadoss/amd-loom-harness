// What a forecast and a ceiling are worth (lib/forecastworth.ts, and what reads it): forecasts are corrected by what such
// forecasts came to and stay on record as written; a claim is no more than its part can give; a ceiling that was beaten is
// a question, never an end.
//
//   node --test test/forecastworth.test.ts

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { recordNote } from "../lib/compaction.ts";
import { resolveConfig } from "../lib/config.ts";
import { gainPct, rankCandidates } from "../lib/creativity.ts";
import { LEAST_PAIRS, type Pair, correct, pairsOf } from "../lib/forecastworth.ts";
import { Ledger } from "../lib/ledger.ts";
import { isWhole, mostOf, opportunityMap } from "../lib/opportunity.ts";
import { calibration, expectedPct, forecastScore, latestForecasts, storeForecasts } from "../lib/ranker.ts";
import { appendCampaign, campaignEvidence } from "../lib/routing/campaign.ts";
import { ledgerEvidence } from "../lib/routing/signals.ts";
import { updateState } from "../lib/state.ts";
import { workList } from "../lib/work.ts";
import { tmp } from "./helpers.ts";

const T0 = Date.UTC(2027, 0, 1);
function lane(root = tmp("worth-"), name = "a", config: Record<string, unknown> = {}) {
  const ws = path.join(root, name);
  let min = 0;
  const at = () => new Date(T0 + 60_000 * min++);
  const cfg = resolveConfig({ workspace: ".", leads: { ownIdeasFirst: 0 }, ...config }, { cwd: ws });
  const ledger = new Ledger(cfg.ledgerPath, at);
  /** An idea with a forecast, then the lever that settled it. */
  const settled = (said: number, measured: number, n: number, basis = "roofline") => {
    const threadId = `t-${name}-${n}-${said}`;
    ledger.append({ kind: "note", noteKind: "idea", text: `idea ${n}`, threadId, forecast: { metric: "dec_tps", value: said, unit: "%", basis } } as any);
    ledger.append({ kind: "lever", lever: `lever ${n}`, outcome: measured > 0 ? "kept" : "rejected", reason: "measured", threadId, gainPct: measured } as any);
  };
  return { cfg, ledger, settled, top: () => rankCandidates(cfg.stateDir, ledger, cfg, "t1")[0], work: () => workList(cfg, ledger, { now: at(), dir: tmp("claims-") }) };
}
const p = (said: number, measured: number, basis: Pair["basis"] = "roofline"): Pair => ({ basis, metric: "dec_tps", said, measured });
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.005, `${a} is not ${b}`);

test("the correction starts at none, moves with what was measured, and only down", () => {
  assert.deepEqual(correct(10, [[], [], [p(10, 5), p(10, 5)]]), { raw: 10, pct: 10, factor: 1, n: 2 }, `fewer than ${LEAST_PAIRS}: as it was said`);
  near(correct(10, [[], [], Array(8).fill(p(10, 5))]).factor, 0.75);
  near(correct(10, [[], [], Array(72).fill(p(10, 5))]).factor, 0.55);
  // What this lane measured on this kind of forecast weighs more than what others did, as it grows.
  near(correct(10, [Array(8).fill(p(10, 2, "guess")), [], Array(24).fill(p(10, 9))]).factor, (24 * 0.9 + 8 * 0.6) / 32);
  assert.equal(correct(10, [[], [], Array(50).fill(p(5, 9))]).factor, 1, "forecasts that were too low raise nothing");
  // A change that gave nothing is the chance's business; one wild reading does not move the median.
  near(correct(10, [[], [], [...Array(8).fill(p(10, 5)), p(10, 0), p(10, -3)]]).factor, 0.75);
  near(correct(10, [[], [], [...Array(7).fill(p(10, 5)), p(1, 80)]]).factor, 0.75);
});

test("pairs are forecasts older than their measured result; the lanes beside this one count, and the note keeps what it said", () => {
  const root = tmp("worth-");
  const [a, b] = [lane(root, "a"), lane(root, "b")];
  for (let i = 0; i < 8; i++) b.settled(10, 5, i);
  b.ledger.append({ kind: "lever", lever: "said after", outcome: "kept", reason: "r", threadId: "after", gainPct: 3, forecast: { metric: "dec_tps", value: 3, unit: "%", basis: "roofline" } } as any);
  b.ledger.append({ kind: "note", noteKind: "idea", text: "x", threadId: "words", forecast: { metric: "dec_tps", value: 4, unit: "%", basis: "roofline" } } as any);
  b.ledger.append({ kind: "lever", lever: "in words", outcome: "kept", reason: "the kernel is -40% faster", threadId: "words" } as any);
  assert.deepEqual(pairsOf(b.cfg.stateDir), Array(8).fill(p(10, 5)));
  recordNote(a.ledger, { kind: "idea", text: "stream the table", expectedGainPct: 20, basis: "roofline" });
  const c = a.top();
  near(c.forecast!.factor, 0.75);
  assert.deepEqual([c.forecast!.raw, c.forecast!.n], [20, 8]);
  near(c.score, 0.15 * 0.4);
  assert.match(c.why, /^expected 15\.0% \(said: 20%, counted at x0\.75 after 8 measured forecasts\) on dec_tps end to end/);
  assert.equal(a.ledger.notes(["idea"])[0].expectedGain!.pct, 20);
  assert.equal(a.work().find((w) => w.kind === "idea")!.forecast!.raw, 20, "and the list for programs has both");
});

test("a claim is no more than all of its part can give, and a part's own number is not the program's", () => {
  const l = lane();
  recordNote(l.ledger, { kind: "profile", metric: "dec_tps", wallMs: 100, parts: [{ name: "g_head", timeMs: 20, exposedMs: 10 }, { name: "g_moe", timeMs: 60, exposedMs: 60 }], evidence: "p" } as any);
  const map = opportunityMap(l.cfg, l.ledger);
  near(mostOf(map, "dec_tps", "g_head")!, (1 / 0.9 - 1) * 100);
  assert.equal(mostOf(map, "pf8k_tps", "g_head"), undefined, "its time in another workload is not known");
  recordNote(l.ledger, { kind: "idea", text: "fold the head away", target: "g_head", expectedGainPct: 45 });
  recordNote(l.ledger, { kind: "idea", text: "a faster kernel", target: "g_moe", expectedGainPct: 45, metric: "op_p50_us" } as any);
  recordNote(l.ledger, { kind: "idea", text: "drop a pass", target: "g_moe", expectedGainPct: 30 });
  const by = Object.fromEntries(rankCandidates(l.cfg.stateDir, l.ledger, l.cfg, "t1").map((c) => [c.title, c]));
  near(by["fold the head away"].forecast!.pct, 11.11);
  assert.match(by["fold the head away"].why, /no more than 11\.1%: all of g_head/);
  near(by["a faster kernel"].forecast!.pct, 27);
  assert.match(by["a faster kernel"].why, /on op_p50_us, a part's own number: times its 60% of the step/);
  assert.equal(by["drop a pass"].forecast!.pct, 30);
  for (const m of ["ttft_ms", "dec_step_ms", "pf4k_ms", "pf_ms4k", "prefill_ms_4k", "step_ms_4c", "dec_tps_sampled", "c4_steady_tok_s"]) assert.ok(isWhole(m, []), m);
  for (const m of ["op_p50_us", "pf_r9_attn_ms", "pf_gu_iq2xxs_ms_per_4k", "pf_hot_us_per_te"]) assert.ok(!isWhole(m, []), m);
  assert.ok(isWhole("op_p50_us", ["op_p50_us"]), "a lane that is measured by it says so");
});

test("less of a time is a gain, in a claim and in what a trial measured", () => {
  assert.deepEqual([gainPct({ metric: "ttft_ms", pct: -20 }), gainPct({ metric: "ttft_ms", pct: [-30, -10] }), gainPct({ metric: "ttft_ms", pct: 20 }), gainPct({ metric: "dec_tps", pct: -5 })], [20, 10, 20, -5]);
  const l = lane();
  for (let i = 0; i < 8; i++) {
    storeForecasts(l.cfg.stateDir, JSON.stringify({ forecasts: [{ id: `i${i}`, lever: "kernel", metric: "ttft_ms", bins: [0, 0, 0, 1, 0, 0], p: 0.5, trials: 1 }] }), new Set([`i${i}`]), new Date(T0 - 1000));
    l.ledger.append({ kind: "variant", label: `t${i}`, ideas: [`i${i}`], verdict: "better", rounds: [{ c: { ttft_ms: 105 }, t: { ttft_ms: 100 } }] } as any);
  }
  const c = calibration(l.ledger, l.cfg.stateDir);
  near(c.meanAbsErr!, 5);
  near(c.scale!, 0.75);
  const f = latestForecasts(l.cfg.stateDir).get("i0")!;
  near(forecastScore(f, [], new Map(), c.scale)!.score, 0.075 * 0.5);
  assert.equal(expectedPct(f), 10, "the forecast on record stays");
});

test("a part at more than its ceiling is a question and keeps its room; within noise it is at its end", () => {
  const l = lane();
  recordNote(l.ledger, { kind: "profile", metric: "dec_tps", wallMs: 100, parts: [{ name: "g_moe", timeMs: 40, exposedMs: 40, ceilingPct: 118 }, { name: "g_head", timeMs: 20, exposedMs: 20, ceilingPct: 101 }], evidence: "p" } as any);
  const map = opportunityMap(l.cfg, l.ledger);
  assert.deepEqual(map.map((o) => [o.target, Math.round(o.boundPct), o.beaten]), [["g_moe", 25, 118], ["g_head", 0, undefined]]);
  const w = l.work();
  const q = w.find((x) => x.id === "discrepancy:ceiling-of-g_moe")!;
  assert.match(q.how, /118% of its ceiling.*Find out which is wrong: the measurement .*its workload .*what the ceiling counts .*or the ceiling itself/);
  assert.ok(w.some((x) => x.id === "hotspot:g_moe") && !w.some((x) => x.id === "measure:ceiling:g_moe"));
});

test("a champion faster than an estimated ceiling sends the lane to find out why, once, and is never called optimal", () => {
  const l = lane(undefined, "a", { routing: { subject: { name: "pkg", hardware: "gpu", workload: "w", semantics: "exact" } } });
  const champion = (tps: number, label: string) => updateState(l.cfg.stateDir, (s) => void (s.champion = { label, hash: label, metrics: { dec_tps: tps }, ts: "2027-01-01T00:00:00.000Z" }));
  const ceiling = (id: string, ms: number) => appendCampaign(l.cfg.stateDir, { type: "bound", id, ts: "2027-01-01T00:00:00.000Z", subject: { metric: "dec_tps", workload: "w", hardware: "gpu", region: "program", name: "pkg", semantics: "exact" }, ceiling: "implementation", basis: "empirical", ms, assumptions: [{ text: "every weight is read once", holds: true }], refs: ["log"] });
  ceiling("roof", 10);
  const ctx = { project: l.cfg.routing, runtime: {} } as any;
  const evidence = () => campaignEvidence(l.cfg.stateDir, ctx, "2027-01-01T01:00:00.000Z", l.cfg.ledgerPath);
  champion(101, "t1");
  assert.deepEqual(evidence(), [], "1% with no spread on record is noise");
  champion(110, "t2");
  const [e, ...more] = evidence();
  assert.deepEqual([more.length, e.id, e.kind], [0, "ceiling:roof", "discrepancy"]);
  assert.match(e.text!, /faster than the ceiling roof \(empirical\) allows: find out what is wrong.*every weight is read once/);
  champion(112, "t3");
  assert.equal(evidence()[0].id, "ceiling:roof", "the same question, not another one with every champion");
  assert.ok(l.work().some((w) => w.id === "discrepancy:bound-roof"));
  l.ledger.append({ kind: "variant", label: "t3", verdict: "better", spread: { dec_tps: 5 } } as any);
  assert.deepEqual(evidence(), [], "a measurement that spreads by 5% contradicts nothing by 12%");
});

test("a model's forecast is held against the result of its own thread; a basis nobody named, or a result in words, is not", () => {
  const said = (threadId: string, x: object = {}) => ({ id: `n-${threadId}`, ts: "2027-01-01T00:00:00.000Z", kind: "note", noteKind: "idea", threadId, forecast: { metric: "dec_tps", value: 10, range: [8, 12], unit: "%", basis: "model", ...x } });
  const got = (threadId: string, x: object = {}) => ({ id: `l-${threadId}`, ts: "2027-01-01T01:00:00.000Z", kind: "lever", lever: threadId, outcome: "rejected", threadId, forecastOutcome: { actual: 1, unit: "%", insideRange: false, hasRange: true, signedErr: -9, absErr: 9, direction: "over", actualFrom: "gainPct", ...x } });
  const rows = [said("a"), got("a"), said("b", { basisInferred: true }), got("b"), said("c"), got("c", { actualFrom: "text" })] as any[];
  const d = ledgerEvidence(rows).filter((e) => e.kind === "discrepancy");
  assert.deepEqual(d.map((e) => [e.id, e.predicted, e.measured, e.sigma]), [["forecast:l-a", 10, 1, 1]]);
});
