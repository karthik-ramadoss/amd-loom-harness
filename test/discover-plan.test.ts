// Deterministic unit & CLI tests for Step 7 (`loom-pi discover plan` & `draft-lesson --plan`).
// Uses synthetic invented experiments only.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { LESSONS_FORMAT_VERSION, type LessonsStore, checkLessons } from "../lib/discover/lessons.ts";
import {
  DEFAULT_EXPLORE_SHARE,
  DEFAULT_LOSS_RATE,
  EXPERIMENTS_FORMAT_VERSION,
  PLAN_FORMAT_VERSION,
  type ExperimentInput,
  type ExperimentsFile,
  calibrationFromLessons,
  draftLessonFromPlan,
  formatPlanReport,
  loadExperiments,
  loadPlan,
  planExperiments,
} from "../lib/discover/plan.ts";
import { tmp } from "./helpers.ts";

const CLI = path.resolve(import.meta.dirname, "..", "scripts", "launch.mjs");

function mkExp(id: string, over: Partial<ExperimentInput> = {}): ExperimentInput {
  return {
    id, seconds: 60, includesLoss: true, decision: `evaluate ${id}`,
    forecast: { lo: 0.2, mid: 0.6, hi: 1.0 }, limits: { drop: 0.15, go: 0.5 },
    sets: ["set-a"], class: "predicted", mechanism: "known", ...over,
  };
}
const mkFile = (experiments: ExperimentInput[], over: Partial<ExperimentsFile> = {}): ExperimentsFile =>
  ({ format: EXPERIMENTS_FORMAT_VERSION, workload: "syn-w1", experiments, ...over });

test("gated mid/s ranking, loss inflation, tie-breaks, worthMs override, and small positive values", () => {
  const file = mkFile([
    mkExp("raw-unadjusted", { seconds: 50, includesLoss: false, forecast: { lo: 0.2, mid: 0.5, hi: 0.8 } }), // eff = 100s at 0.5 loss -> 0.005 ms/s
    mkExp("high-rate", { seconds: 80, includesLoss: true, forecast: { lo: 0.4, mid: 0.8, hi: 1.2 } }),      // eff = 80s -> 0.010 ms/s
    mkExp("tie-slow", { seconds: 100, includesLoss: true, forecast: { lo: 0.2, mid: 0.5, hi: 0.9 } }),      // eff = 100s -> 0.005 ms/s
    mkExp("tie-fast", { seconds: 50, includesLoss: true, forecast: { lo: 0.1, mid: 0.25, hi: 0.4 } }),      // eff = 50s -> 0.005 ms/s (wins tie)
    mkExp("custom-loss", { seconds: 30, includesLoss: false, lossRate: 0.25, forecast: { lo: 0.2, mid: 0.6, hi: 1.0 } }), // eff = 40s -> 0.015 ms/s
    mkExp("worth-override", { seconds: 100, includesLoss: true, forecast: { lo: 0.05, mid: 0.1, hi: 0.3 }, worthMs: 2.0 }), // 0.020 ms/s
    mkExp("tiny-pos", { seconds: 500, includesLoss: true, forecast: { lo: 0.01, mid: 0.015, hi: 0.2 } }),   // 3e-5 ms/s (> 0, not rounded to 0)
  ]);
  const rep = planExperiments(file, { budget: 1200, explore: 0, lossRate: 0.5, seed: 3 });
  assert.equal(rep.format, PLAN_FORMAT_VERSION);
  assert.equal(rep.workload, "syn-w1");
  assert.deepEqual(rep.run.map((x) => x.id), [
    "worth-override", "custom-loss", "high-rate", "tie-fast", "raw-unadjusted", "tie-slow", "tiny-pos",
  ]);
  const rawItem = rep.run.find((x) => x.id === "raw-unadjusted")!;
  assert.equal(rawItem.effectiveSeconds, 100);
  assert.equal(rawItem.value, 0.005);
  assert.equal(rep.run.find((x) => x.id === "custom-loss")!.effectiveSeconds, 40);
  assert.ok(rep.run.find((x) => x.id === "tiny-pos")!.value > 0);
  assert.equal(rep.run.find((x) => x.id === "tiny-pos")!.value, 0.00003);
});

test("zero-value rules keep experiments in waiting with reason text citing limits", () => {
  const file = mkFile([
    mkExp("below-drop", { forecast: { lo: 0.01, mid: 0.05, hi: 0.12 }, limits: { drop: 0.15, go: 0.5 } }),
    mkExp("already-proven", { class: "proven", forecast: { lo: 0.5, mid: 0.9, hi: 1.2 } }),
    mkExp("no-sets", { sets: [], forecast: { lo: 0.5, mid: 0.9, hi: 1.2 } }),
    mkExp("zero-worth", { worthMs: 0, forecast: { lo: 0.5, mid: 0.9, hi: 1.2 } }),
    mkExp("neg-mid", { forecast: { lo: -0.2, mid: -0.05, hi: 0.3 } }),
    mkExp("viable", { seconds: 60, forecast: { lo: 0.6, mid: 0.8, hi: 1.1 }, limits: { drop: 0.15, go: 0.5 } }),
  ]);
  const rep = planExperiments(file, { budget: 600, explore: 0 });
  assert.deepEqual(rep.run.map((x) => x.id), ["viable"]);
  assert.equal(rep.waiting.length, 5);
  for (const w of rep.waiting) assert.equal(w.value, 0);
  assert.match(rep.waiting.find((x) => x.id === "below-drop")!.reason, /below drop limit 0\.150/);
  assert.match(rep.waiting.find((x) => x.id === "already-proven")!.reason, /already proven/);
  assert.match(rep.waiting.find((x) => x.id === "no-sets")!.reason, /no dependent search sets/);
  assert.match(rep.waiting.find((x) => x.id === "zero-worth")!.reason, /non-positive worth/);
  assert.match(rep.run[0].reason, /above go 0\.500/);
});

test("ring-fenced exploration share keeps unused seconds reserved and lets leftover new compete in main", () => {
  // Default share = 600/3600 = 1/6; budget 3600 => explore 600s, main 3000s
  const noNew = mkFile([
    mkExp("known-a", { seconds: 1600, forecast: { lo: 0.5, mid: 1.0, hi: 1.5 }, mechanism: "known" }),
    mkExp("known-b", { seconds: 1600, forecast: { lo: 0.4, mid: 0.8, hi: 1.2 }, mechanism: "known" }),
  ]);
  const rNoNew = planExperiments(noNew, { budget: 3600 });
  assert.equal(rNoNew.exploreShare, Math.round(DEFAULT_EXPLORE_SHARE * 1e4) / 1e4);
  assert.equal(rNoNew.lossRate, Math.round(DEFAULT_LOSS_RATE * 1e4) / 1e4);
  assert.equal(rNoNew.exploreBudgetSeconds, 600);
  assert.equal(rNoNew.usedExploreSeconds, 0);
  assert.equal(rNoNew.unusedExploreSeconds, 600);
  // known-b (1600s) cannot borrow unused 600s explore budget (1600 + 1600 = 3200 > 3000 mainBudget)
  assert.deepEqual(rNoNew.run.map((x) => x.id), ["known-a"]);
  assert.deepEqual(rNoNew.waiting.map((x) => x.id), ["known-b"]);
  const txt = formatPlanReport(rNoNew);
  assert.match(txt, /unused 600\.0s kept reserved for new mechanisms; not moved to known/);

  // Multiple new mechanisms: first fills explore, second high-value new competes in main
  const manyNew = mkFile([
    mkExp("new-1", { seconds: 500, forecast: { lo: 1.0, mid: 2.0, hi: 3.0 }, mechanism: "new" }),
    mkExp("new-2", { seconds: 500, forecast: { lo: 0.8, mid: 1.5, hi: 2.0 }, mechanism: "new" }),
    mkExp("known-1", { seconds: 2800, forecast: { lo: 0.3, mid: 0.6, hi: 0.9 }, mechanism: "known" }),
  ]);
  const rMany = planExperiments(manyNew, { budget: 3600, explore: 600 / 3600 });
  assert.deepEqual(rMany.run.map((x) => [x.id, x.bucket]), [["new-1", "explore"], ["new-2", "main"]]);
  assert.equal(rMany.unusedExploreSeconds, 100);
  assert.deepEqual(rMany.waiting.map((x) => x.id), ["known-1"]);
});

test("stratified 1-in-10 random checks are deterministic, exact per block of 10, unbiased on remainder, and include value=0", () => {
  const exps: ExperimentInput[] = [];
  for (let i = 0; i < 20; i++) {
    exps.push(mkExp(`wait-${String(i).padStart(2, "0")}`, {
      seconds: 100,
      forecast: i < 10 ? { lo: 0.2, mid: 0.5, hi: 0.8 } : { lo: 0.01, mid: 0.03, hi: 0.05 }, // second block is value=0
    }));
  }
  const r1 = planExperiments(mkFile(exps), { budget: 50, explore: 0, seed: 7 });
  const r2 = planExperiments(mkFile(exps), { budget: 50, explore: 0, seed: 7 });
  const r3 = planExperiments(mkFile(exps), { budget: 50, explore: 0, seed: 99 });
  assert.equal(r1.waiting.length, 20);
  assert.equal(r1.waiting.filter((x) => x.randomCheck).length, 2);
  assert.equal(r1.waiting.slice(0, 10).filter((x) => x.randomCheck).length, 1);
  assert.equal(r1.waiting.slice(10, 20).filter((x) => x.randomCheck).length, 1); // includes value=0 block
  assert.deepEqual(r1.waiting.map((x) => x.randomCheck), r2.waiting.map((x) => x.randomCheck));
  assert.notDeepEqual(r1.waiting.map((x) => x.randomCheck), r3.waiting.map((x) => x.randomCheck));
  assert.match(formatPlanReport(r1), /\[run anyway\]/);

  // Trailing remainder r=3 across 200 seeds: marginal rate should be ~30% (10% per item)
  const small = mkFile([mkExp("a", { seconds: 100 }), mkExp("b", { seconds: 100 }), mkExp("c", { seconds: 100 })]);
  let picked = 0;
  for (let s = 1; s <= 200; s++) picked += planExperiments(small, { budget: 50, explore: 0, seed: s }).waiting.filter((x) => x.randomCheck).length;
  assert.ok(picked >= 35 && picked <= 85, `expected ~60 picks out of 200 seeds for r=3, got ${picked}`);
});

test("calibration line reads ranged lessons (ignoring point forecasts), falls back to file, and never widens ranges", () => {
  const store: LessonsStore = {
    format: LESSONS_FORMAT_VERSION,
    lessons: [
      { id: "l1", source: "s1", class: "conditional", measured_on: "dev0", was: { kind: "complete", text: "f1" }, now: "n1", holds_if: ["h1"], concerns: ["plan"], comparison: { changeId: "c1", forecast: { lo: 0.2, mid: 0.4, hi: 0.6, unit: "ms" }, measured: { value: 0.5, unit: "ms" }, share: 1.25, inRange: true, verdict: "inside range" } },
      { id: "l2", source: "s2", class: "conditional", measured_on: "dev0", was: { kind: "complete", text: "f2" }, now: "n2", holds_if: ["h2"], concerns: ["plan"], comparison: { changeId: "c2", forecast: { lo: 0.2, mid: 0.4, hi: 0.6, unit: "ms" }, measured: { value: 0.05, unit: "ms" }, share: 0.125, inRange: false, verdict: "below forecast range" } },
      { id: "l3-point", source: "s3", class: "conditional", measured_on: "dev0", was: { kind: "complete", text: "f3" }, now: "n3", holds_if: ["h3"], concerns: ["plan"], comparison: { changeId: "c3", forecast: { lo: 0.5, mid: 0.5, hi: 0.5, unit: "ms" }, measured: { value: 0.5, unit: "ms" }, share: 1, inRange: true, verdict: "inside range" } },
    ],
    closed: [],
  };
  assert.deepEqual(calibrationFromLessons(store), { inside: 1, total: 2, source: "lessons" });

  // Item with hi < drop stays value 0 even when calibration is low (ranges are NOT widened)
  const f = mkFile([mkExp("narrow-below", { forecast: { lo: 0.05, mid: 0.09, hi: 0.14 }, limits: { drop: 0.15, go: 0.5 } })], { calibration: { inside: 3, total: 10, source: "archive" } });
  const rLessons = planExperiments(f, { budget: 300, explore: 0, lessons: store });
  assert.equal(rLessons.waiting[0].value, 0);
  assert.match(formatPlanReport(rLessons), /forecast calibration: 1 of 2 past ranged forecasts landed inside \[lo, hi\] \(50%\) \[lessons\]/);

  const rFile = planExperiments(f, { budget: 300, explore: 0 });
  assert.match(formatPlanReport(rFile), /forecast calibration: 3 of 10 past ranged forecasts landed inside \[lo, hi\] \(30%\) \[archive\]/);

  const rUnknown = planExperiments(mkFile([mkExp("x")]), { budget: 300, explore: 0 });
  assert.match(formatPlanReport(rUnknown), /forecast calibration: unknown/);
});

test("validation rejects mixed workloads, duplicate ids, bad ranges/limits, and invalid options", () => {
  assert.throws(() => planExperiments(mkFile([mkExp("a", { workload: "w1" }), mkExp("b", { workload: "w2" })], { workload: undefined }), { budget: 100 }), /share one workload/);
  assert.throws(() => planExperiments(mkFile([mkExp("dup"), mkExp("dup")]), { budget: 100 }), /duplicate/);
  assert.throws(() => planExperiments(mkFile([mkExp("bad-fc", { forecast: { lo: 0.7, mid: 0.5, hi: 0.9 } })]), { budget: 100 }), /lo <= mid <= hi/);
  assert.throws(() => planExperiments(mkFile([mkExp("bad-lim", { limits: { drop: 0.6, go: 0.4 } })]), { budget: 100 }), /drop <= go/);
  assert.throws(() => planExperiments(mkFile([mkExp("bad-cls", { class: "bogus" as any })]), { budget: 100 }), /invalid class/);
  assert.throws(() => planExperiments(mkFile([mkExp("bad-mech", { mechanism: "other" as any })]), { budget: 100 }), /invalid class/);
  assert.throws(() => planExperiments(mkFile([mkExp("bad-act", { defaultAction: "skip" as any })]), { budget: 100 }), /invalid class/);
  assert.throws(() => planExperiments(mkFile([mkExp("bad-w", { worthMs: Number.NaN })]), { budget: 100 }), /worthMs/);
  assert.throws(() => planExperiments(mkFile([mkExp("a")], { calibration: { inside: 5, total: 3 } }), { budget: 100 }), /calibration/);
  assert.throws(() => planExperiments(mkFile([mkExp("a")]), { budget: 0 }), /budget/);
  assert.throws(() => planExperiments(mkFile([mkExp("a")]), { budget: 100, seed: 1.5 }), /seed/);
  assert.throws(() => planExperiments(mkFile([mkExp("a")]), { budget: 100, explore: 1.2 }), /explore/);
  assert.throws(() => planExperiments(mkFile([mkExp("a")]), { budget: 100, lossRate: 1 }), /lossRate/);
});

test("draftLessonFromPlan checks verdicts, decision flips, missed waiting wins, and passes checkLessons", () => {
  const file = mkFile([
    mkExp("run-1", { seconds: 60, forecast: { lo: 0.3, mid: 0.6, hi: 0.9 }, limits: { drop: 0.15, go: 0.5 }, class: "predicted", mechanism: "new" }),
    mkExp("wait-win", { seconds: 200, forecast: { lo: 0.2, mid: 0.4, hi: 0.6 }, limits: { drop: 0.15, go: 0.5 }, class: "conditional", mechanism: "known" }),
  ]);
  const plan = planExperiments(file, { budget: 100, explore: 1, seed: 1 });
  assert.equal(plan.run[0].id, "run-1");
  assert.equal(plan.waiting[0].id, "wait-win");

  const dIn = draftLessonFromPlan(plan, "run-1", 0.6, { actualSeconds: 50, source: "run-rec-1", measuredOn: "dev0" });
  assert.equal(dIn.comparison.verdict, "inside range");
  assert.equal(dIn.planCheck.defaultBand, "drop"); // predicted defaults to drop
  assert.equal(dIn.planCheck.measuredBand, "go");
  assert.equal(dIn.planCheck.decisionChanged, true);
  assert.equal(dIn.planCheck.wasWaiting, false);
  assert.equal(dIn.planCheck.actualValue, 0.012);
  assert.equal(checkLessons({ format: LESSONS_FORMAT_VERSION, lessons: [dIn], closed: [] }).ok, true);

  const dWait = draftLessonFromPlan(plan, "wait-win", 0.8);
  assert.equal(dWait.comparison.verdict, "above forecast range");
  assert.equal(dWait.planCheck.wasWaiting, true);
  assert.equal(dWait.planCheck.orderMissedWin, true);
  assert.match(dWait.now, /waiting win missed by order/);

  const dFlip = draftLessonFromPlan(plan, "run-1", -0.2);
  assert.equal(dFlip.comparison.verdict, "sign flipped");
  assert.equal(dFlip.planCheck.measuredBand, "drop");

  const dLow = draftLessonFromPlan(plan, "run-1", 0.1);
  assert.equal(dLow.comparison.verdict, "below forecast range");

  assert.throws(() => draftLessonFromPlan(plan, "missing-id", 0.5), /unknown experiment id/);
  assert.throws(() => draftLessonFromPlan(plan, "run-1", 0.5, { actualSeconds: 0 }), /actualSeconds/);
});

test("CLI discover plan saves plan JSON, honors zero flags, and feeds discover draft-lesson --plan", () => {
  const dir = tmp("plan-cli-");
  const expPath = path.join(dir, "cand.json");
  const lessonsPath = path.join(dir, "lessons.json");
  fs.writeFileSync(expPath, JSON.stringify(mkFile([
    mkExp("exp-new", { seconds: 40, includesLoss: false, forecast: { lo: 0.4, mid: 0.8, hi: 1.2 }, mechanism: "new" }),
    mkExp("exp-known", { seconds: 60, includesLoss: true, forecast: { lo: 0.2, mid: 0.4, hi: 0.6 }, mechanism: "known" }),
  ])));
  fs.writeFileSync(lessonsPath, JSON.stringify({
    format: LESSONS_FORMAT_VERSION,
    lessons: [{ id: "past-1", source: "s", class: "conditional", measured_on: "dev0", was: { kind: "complete", text: "t" }, now: "n", holds_if: ["h"], concerns: ["plan"], comparison: { changeId: "p", forecast: { lo: 0.1, mid: 0.2, hi: 0.3, unit: "ms" }, measured: { value: 0.25, unit: "ms" }, share: 1.25, inRange: true, verdict: "inside range" } }],
    closed: [],
  }));

  // Text mode with default output path <dir>/cand.plan.json and explicit zero flags
  const txt = execFileSync(process.execPath, [CLI, "discover", "plan", expPath, "--budget", "200", "--explore", "0", "--seed", "0", "--loss-rate", "0", "--lessons", lessonsPath], { encoding: "utf-8" });
  const defaultOut = path.join(dir, "cand.plan.json");
  assert.ok(fs.existsSync(defaultOut));
  assert.match(txt, /discover plan \(shadow only, workload=syn-w1\)/);
  assert.match(txt, /forecast calibration: 1 of 1 past ranged forecasts landed inside \[lo, hi\] \(100%\) \[lessons\]/);
  assert.match(txt, /saved:/);
  const loaded = loadPlan(defaultOut);
  assert.equal(loaded.exploreShare, 0);
  assert.equal(loaded.lossRate, 0);
  assert.equal(loaded.seed, 0);
  assert.equal(loadExperiments(expPath).experiments.length, 2);

  // JSON mode with explicit --out
  const customOut = path.join(dir, "sub", "out.plan.json");
  const jsonOut = execFileSync(process.execPath, [CLI, "discover", "plan", expPath, "--budget", "200", "--out", customOut, "--json"], { encoding: "utf-8" });
  assert.equal(JSON.parse(jsonOut).format, PLAN_FORMAT_VERSION);
  assert.ok(fs.existsSync(customOut));

  // draft-lesson --plan CLI including negative measured value (sign flip) and --actual-seconds
  const draftOut = execFileSync(process.execPath, [CLI, "discover", "draft-lesson", "--plan", customOut, "exp-new", "-0.15", "--actual-seconds", "55", "--source", "rec-9", "--measured-on", "dev0"], { encoding: "utf-8" });
  const draft = JSON.parse(draftOut);
  assert.equal(draft.comparison.verdict, "sign flipped");
  assert.equal(draft.planCheck.actualSeconds, 55);
  assert.equal(draft.source, "rec-9");
  assert.equal(checkLessons({ format: LESSONS_FORMAT_VERSION, lessons: [draft], closed: [] }).ok, true);
});
