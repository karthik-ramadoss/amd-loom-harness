// Deterministic tests for the execution model format, checker, and per-step replay (lib/discover/).
// Uses invented graphs and temporary files only; no GPU, no network, no external traces.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import {
  MODEL_FORMAT_VERSION,
  type ExecutionModel,
  type Quantity,
  checkModel,
  loadModel,
  loadTable,
  parseTable,
} from "../lib/discover/model.ts";
import { replay } from "../lib/discover/replay.ts";
import { tmp } from "./helpers.ts";

const q = (value: number | null, unit: string, level: Quantity["level"] = "measured", source = "synthetic-trace", extra: Partial<Quantity> = {}): Quantity => ({
  value, unit, level, source, ...extra,
});

function baseModel(): ExecutionModel {
  return {
    format: MODEL_FORMAT_VERSION,
    project: "demo-dual",
    package: { name: "pkg-demo", hash: "abc1234" },
    workload: { name: "decode-1chat", chats: 1, promptLengths: [1024], draftDepth: 2, sampling: "greedy" },
    anchor: {
      stepTime: { ...q(110, "us", "measured", "unprofiled-bench"), spread: 2, runs: 5 },
      tokensPerStep: { ...q(2.0, "tok/step", "measured", "unprofiled-bench"), spread: 0.1, runs: 5 },
    },
    attribution: {
      profiledStepTime: q(110, "us", "measured", "profile-run"),
      overhead: {
        explained: q(0, "us", "measured", "profile-run"),
        unexplained: q(0, "us", "measured", "profile-run"),
      },
    },
    devices: [
      {
        id: "dev0", kind: "gpu", exclusive: true,
        capacities: {
          memory: { total: q(32, "GiB", "measured", "spec"), used: q(16, "GiB", "measured", "plan"), reserve: q(2, "GiB", "assumed", "policy") },
          bandwidth: { theoretical: q(640, "GB/s", "proved", "spec"), bestMeasured: q(520, "GB/s", "measured", "bench") },
          power: q(300, "W", "measured", "spec"),
        },
      },
      {
        id: "dev1", kind: "gpu", exclusive: true,
        capacities: {
          memory: { total: q(32, "GiB", "measured", "spec"), used: q(16, "GiB", "measured", "plan"), reserve: q(2, "GiB", "assumed", "policy") },
          bandwidth: { theoretical: q(640, "GB/s", "proved", "spec"), bestMeasured: q(520, "GB/s", "measured", "bench") },
        },
      },
    ],
    nodes: [
      {
        id: "arm_a", device: "dev0", group: "branch", layer: 0,
        time: { column: "arm_a", unit: "us", level: "measured", source: "trace" },
        floor: { ...q(20, "us", "proved", "roofline"), reason: "weight bytes / measured bw" },
        bytes: q(10, "MiB", "proved", "ir"), ops: q(1, "GFLOP", "proved", "ir"), hidden: false, launches: ["L0"],
      },
      {
        id: "arm_b", device: "dev1", group: "branch", layer: 0,
        time: { column: "arm_b", unit: "us", level: "measured", source: "trace" },
        floor: { ...q(20, "us", "proved", "roofline"), reason: "weight bytes / measured bw" },
        bytes: q(10, "MiB", "proved", "ir"), ops: q(1, "GFLOP", "proved", "ir"), hidden: false, launches: ["L1"],
      },
    ],
    edges: [],
    residents: [
      { id: "weights_a", device: "dev0", bytes: q(16, "GiB", "proved", "plan"), lifetime: "static", protected: false },
      { id: "kv_cache", device: "dev1", bytes: q(8, "GiB", "measured", "plan"), lifetime: "session", protected: true },
    ],
    assumptions: [
      { id: "A1", text: "Fixed device clocks", level: "assumed", source: "bench-note", reopen: "Measure under sustained load" },
    ],
  };
}

const baseCsv = [
  "rows,accepted,text,arm_a,arm_b",
  '1,2,"prompt, one",100,40',
  "1,2,prompt_two,40,100",
  "1,2,prompt_three,120,60",
  "1,2,prompt_four,60,120",
].join("\n") + "\n";

function writeModelAndTable(model: unknown, csv = baseCsv) {
  const dir = tmp("disc-");
  const mf = path.join(dir, "model.json");
  const tf = path.join(dir, "steps.csv");
  fs.writeFileSync(mf, JSON.stringify(model, null, 2));
  fs.writeFileSync(tf, csv);
  return { mf, tf };
}

test("1. two parallel arms with changing winners: mean of maxima beats max of means", () => {
  const { mf, tf } = writeModelAndTable(baseModel());
  const model = loadModel(mf);
  const table = loadTable(tf);
  const chk = checkModel(model, table);
  assert.equal(chk.ok, true, `unexpected checker errors: ${JSON.stringify(chk.errors)}`);
  assert.equal(table.text[0], "prompt, one");

  const res = replay(model, table);
  // Per-step maxima: max(100,40)=100, max(40,100)=100, max(120,60)=120, max(60,120)=120 -> mean = 110 us.
  // Naive averages: mean(arm_a)=80, mean(arm_b)=80 -> max(80, 80) = 80 us (wrong by 30 us).
  const naiveMeanA = (100 + 40 + 120 + 60) / 4;
  const naiveMeanB = (40 + 100 + 60 + 120) / 4;
  const maxOfMeans = Math.max(naiveMeanA, naiveMeanB);
  assert.equal(maxOfMeans, 80);
  assert.equal(res.stepUs.mean, 110);
  assert.notEqual(res.stepUs.mean, maxOfMeans);
  assert.equal(res.stepUs.min, 100);
  assert.equal(res.stepUs.p50, 110);
  assert.equal(res.stepUs.max, 120);

  // Each arm wins 2/4 steps (220/440 us = 0.5 share) and has slack [0,60,0,60] -> min 0, mean 30.
  assert.equal(res.nodes.arm_a.criticalShare, 0.5);
  assert.equal(res.nodes.arm_b.criticalShare, 0.5);
  assert.equal(res.nodes.arm_a.criticalSteps, 2);
  assert.equal(res.nodes.arm_b.criticalSteps, 2);
  assert.equal(res.nodes.arm_a.slackUs.min, 0);
  assert.equal(res.nodes.arm_a.slackUs.mean, 30);
  assert.equal(res.nodes.arm_b.slackUs.mean, 30);
});

test("2. checker refuses each broken rule on its own small file, and emits warnings", () => {
  const checkBroken = (mutate: (m: any) => void, csv = baseCsv) => {
    const m: any = structuredClone(baseModel());
    mutate(m);
    const { mf, tf } = writeModelAndTable(m, csv);
    return checkModel(loadModel(mf), loadTable(tf));
  };

  // (a) Cycle
  const rCycle = checkBroken((m) => {
    m.edges = [
      { from: "arm_a", to: "arm_b", kind: "data", source: "ir" },
      { from: "arm_b", to: "arm_a", kind: "data", source: "ir" },
    ];
  });
  assert.equal(rCycle.ok, false);
  assert.ok(rCycle.errors.some((e) => /cycle/i.test(e.rule + " " + e.message)));

  // (b) Unknown name (edge endpoint, CSV column, resident device, assumption ref)
  const rUnknownEdge = checkBroken((m) => {
    m.edges = [{ from: "arm_a", to: "ghost", kind: "data", source: "ir" }];
  });
  assert.equal(rUnknownEdge.ok, false);
  assert.ok(rUnknownEdge.errors.some((e) => /unknown/i.test(e.rule + " " + e.message) && /ghost/.test(e.message)));

  const rUnknownCol = checkBroken((m) => {
    m.nodes[0].time.column = "no_such_col";
  });
  assert.equal(rUnknownCol.ok, false);
  assert.ok(rUnknownCol.errors.some((e) => /no_such_col/.test(e.message)));

  // (c) Node without device
  const rNoDev = checkBroken((m) => {
    m.nodes[0].device = "";
  });
  assert.equal(rNoDev.ok, false);
  assert.ok(rNoDev.errors.some((e) => /device/i.test(e.rule + " " + e.message)));

  // (d) Missing source, invalid level, null value without reason
  const rNoSource = checkBroken((m) => {
    m.nodes[0].bytes.source = "";
  });
  assert.equal(rNoSource.ok, false);
  assert.ok(rNoSource.errors.some((e) => /source/i.test(e.rule + " " + e.message)));

  const rBadLevel = checkBroken((m) => {
    m.nodes[0].ops.level = "guessed";
  });
  assert.equal(rBadLevel.ok, false);
  assert.ok(rBadLevel.errors.some((e) => /level/i.test(e.rule + " " + e.message)));

  const rNullNoReason = checkBroken((m) => {
    m.nodes[0].ops.value = null;
    delete m.nodes[0].ops.reason;
  });
  assert.equal(rNullNoReason.ok, false);
  assert.ok(rNullNoReason.errors.some((e) => /reason/i.test(e.rule + " " + e.message)));

  // (e) Two nodes on an exclusive device without an order (direct & transitive allowed; non-exclusive allowed)
  const rUnordered = checkBroken((m) => {
    m.nodes[1].device = "dev0";
  });
  assert.equal(rUnordered.ok, false);
  assert.ok(rUnordered.errors.some((e) => /exclusive|order/i.test(e.rule + " " + e.message)));
  const rNonExclOk = checkBroken((m) => {
    m.devices[0].exclusive = false;
    m.nodes[1].device = "dev0";
  });
  assert.equal(rNonExclOk.ok, true);
  const rTransitiveOk = checkBroken((m) => {
    m.nodes.push({
      id: "arm_c", device: "dev0", group: "branch", layer: 0,
      time: q(10, "us", "measured", "trace"), floor: { ...q(5, "us", "proved", "roofline"), reason: "bw" },
      bytes: q(1, "MiB", "proved", "ir"), ops: q(1, "GFLOP", "proved", "ir"), hidden: false, launches: ["L2"],
    });
    m.edges = [
      { from: "arm_a", to: "arm_b", kind: "data", source: "ir" },
      { from: "arm_b", to: "arm_c", kind: "data", source: "ir" },
    ];
    m.anchor.stepTime = { ...q(170, "us", "measured", "bench"), spread: 1, runs: 3 };
    m.attribution.profiledStepTime = q(170, "us", "measured", "profile");
  });
  assert.equal(rTransitiveOk.ok, true, `transitive exclusive order should pass: ${JSON.stringify(rTransitiveOk.errors)}`);

  // (f) Same trace launch counted twice (via launches[] and via duplicate column)
  const rDupLaunch = checkBroken((m) => {
    m.nodes[1].launches = ["L0"];
  });
  assert.equal(rDupLaunch.ok, false);
  assert.ok(rDupLaunch.errors.some((e) => /launch|twice|duplicate/i.test(e.rule + " " + e.message) && /L0/.test(e.message)));

  const rDupCol = checkBroken((m) => {
    m.nodes[1].time.column = "arm_a";
  });
  assert.equal(rDupCol.ok, false);
  assert.ok(rDupCol.errors.some((e) => /column|twice|duplicate/i.test(e.rule + " " + e.message)));

  // (g) Sum differs from attributed step by > 1% (replay vs profiledStepTime, and unprofiled + overhead vs profiledStepTime)
  const rSumGap = checkBroken((m) => {
    m.attribution.profiledStepTime = q(130, "us", "measured", "profile-run");
    m.attribution.overhead.explained = q(20, "us", "measured", "profile-run");
  });
  assert.equal(rSumGap.ok, false);
  assert.ok(rSumGap.errors.some((e) => /1%|attributed|unexplained|sum/i.test(e.rule + " " + e.message)));

  const rAttrGap = checkBroken((m) => {
    m.attribution.overhead.explained = q(20, "us", "measured", "profile-run");
  });
  assert.equal(rAttrGap.ok, false);
  assert.ok(rAttrGap.errors.some((e) => /attribution-sum/i.test(e.rule)));

  // CSV empty numeric cell and reserve > total refused
  assert.throws(() => parseTable("rows,accepted,text,arm_a\n1,1,s0,\n"), /invalid number/i);
  const rResOver = checkBroken((m) => { m.devices[0].capacities.memory.reserve = q(40, "GiB", "assumed", "bad"); });
  assert.equal(rResOver.ok, false);
  assert.ok(rResOver.errors.some((e) => /reserve/i.test(e.message)));

  // (h) Floor above measured time (scalar floor and per-step column floor + resolutionUs)
  const rFloor = checkBroken((m) => {
    m.nodes[0].floor = { ...q(50, "us", "proved", "roofline"), reason: "exceeds min step 40 us" };
  });
  assert.equal(rFloor.ok, false);
  assert.ok(rFloor.errors.some((e) => /floor/i.test(e.rule + " " + e.message)));

  const csvFloor = [
    "rows,accepted,text,arm_a,arm_b,floor_a",
    "1,2,s0,100,40,95",
    "1,2,s1,40,100,42", // exceeds step 1 measured 40 us by 2 us
    "1,2,s2,120,60,80",
    "1,2,s3,60,120,50",
  ].join("\n") + "\n";
  const rColFloor = checkBroken((m) => {
    m.nodes[0].floor = { column: "floor_a", unit: "us", level: "proved", source: "roofline", reason: "per-step bw" };
  }, csvFloor);
  assert.equal(rColFloor.ok, false);
  assert.ok(rColFloor.errors.some((e) => /floor/i.test(e.rule + " " + e.message)));
  const rColFloorTol = checkBroken((m) => {
    m.attribution.resolutionUs = 2;
    m.nodes[0].floor = { column: "floor_a", unit: "us", level: "proved", source: "roofline", reason: "per-step bw" };
  }, csvFloor);
  assert.equal(rColFloorTol.ok, true, `resolutionUs=2 should tolerate 2 us: ${JSON.stringify(rColFloorTol.errors)}`);

  // (i) Units that don't fit & profilerOnly on non-order edge
  const rBadUnit = checkBroken((m) => {
    m.nodes[0].bytes = q(10, "ms", "proved", "ir");
  });
  assert.equal(rBadUnit.ok, false);
  assert.ok(rBadUnit.errors.some((e) => /unit/i.test(e.rule + " " + e.message)));

  const rProfData = checkBroken((m) => {
    m.edges = [{ from: "arm_a", to: "arm_b", kind: "data", source: "ir", profilerOnly: true }];
  });
  assert.equal(rProfData.ok, false);
  assert.ok(rProfData.errors.some((e) => /profilerOnly/i.test(e.rule + " " + e.message)));

  // (j) Warnings: assumed number on critical path + unexplained share always reported + profilerOnly edges
  const mWarn = baseModel();
  mWarn.nodes[0].time.level = "assumed";
  mWarn.attribution.unprofiledStepTime = q(110, "us", "measured", "same-prompts");
  mWarn.attribution.profiledStepTime = q(130, "us", "measured", "profile-run");
  mWarn.attribution.overhead.unexplained = q(20, "us", "measured", "profile-run");
  mWarn.nodes.push({
    id: "unexplained", device: "dev0", group: "unexplained", layer: null,
    time: q(20, "us", "estimated", "residual"),
    floor: { ...q(0, "us", "assumed", "none"), reason: "unexplained residual" },
    bytes: q(null, "B", "assumed", "none", { reason: "unknown" }),
    ops: q(null, "ops", "assumed", "none", { reason: "unknown" }),
    hidden: false,
  });
  mWarn.edges.push(
    { from: "arm_a", to: "unexplained", kind: "order", source: "trace" },
    { from: "arm_b", to: "unexplained", kind: "sync", source: "trace" },
  );
  const { mf, tf } = writeModelAndTable(mWarn);
  const rw = checkModel(loadModel(mf), loadTable(tf));
  assert.equal(rw.ok, true, `expected valid model with unexplained node, got: ${JSON.stringify(rw.errors)}`);
  assert.ok(rw.warnings.some((w) => /assumed/i.test(w.rule + " " + w.message) && /arm_a/.test(w.message)));
  assert.ok(rw.warnings.some((w) => /unexplained/i.test(w.rule + " " + w.message)));

  // Clean model with 0% unexplained still reports unexplained share
  const mClean = baseModel();
  const rc = checkModel(mClean, parseTable(baseCsv));
  assert.equal(rc.ok, true);
  assert.ok(rc.warnings.some((w) => /unexplained/i.test(w.rule + " " + w.message)));

  // profilerOnly order edge: sum check replays WITH it (160 us), normal replay leaves it out (110 us)
  const mProf = baseModel();
  mProf.attribution.unprofiledStepTime = q(110, "us", "measured", "same-prompts");
  mProf.attribution.profiledStepTime = q(160, "us", "measured", "profile-run");
  mProf.attribution.overhead.explained = q(50, "us", "measured", "profiler-sync");
  mProf.edges = [{ id: "p_ord", from: "arm_a", to: "arm_b", kind: "order", source: "profiler", profilerOnly: true }];
  const rp = checkModel(mProf, parseTable(baseCsv));
  assert.equal(rp.ok, true, `profilerOnly sum check should pass: ${JSON.stringify(rp.errors)}`);
  const rProfReplay = replay(mProf, parseTable(baseCsv));
  assert.equal(rProfReplay.stepUs.mean, 110);
  assert.equal(rProfReplay.profiledStepUs.mean, 160);
  assert.equal(rProfReplay.stepRangeUs.gapUs, 50);

  // Hidden overlap on one exclusive device (ANSWER_1A_2.md):
  // 1) Allowed if at least one is hidden:true and ordered by profilerOnly edge(s); warning reports overlap us & %; replay reports range & gapNodes
  const mHid = baseModel();
  mHid.anchor.stepTime = { ...q(100, "us", "measured", "bench"), spread: 1, runs: 3 };
  mHid.attribution.unprofiledStepTime = q(100, "us", "measured", "same-prompts");
  mHid.attribution.profiledStepTime = q(120, "us", "measured", "profile-run");
  mHid.attribution.overhead.explained = q(20, "us", "measured", "profiler-serial");
  mHid.nodes = [
    { id: "main0", device: "dev0", group: "main", layer: 0, time: { column: "arm_a", unit: "us", level: "measured", source: "trace" }, floor: { ...q(50, "us", "proved", "roof"), reason: "bw" }, bytes: q(10, "MiB", "proved", "ir"), ops: q(1, "GFLOP", "proved", "ir"), hidden: false, launches: ["L0"] },
    { id: "side0", device: "dev0", group: "side", layer: 0, time: q(20, "us", "measured", "trace"), floor: { ...q(10, "us", "proved", "roof"), reason: "bw" }, bytes: q(2, "MiB", "proved", "ir"), ops: q(1, "GFLOP", "proved", "ir"), hidden: true, launches: ["L1"] },
    { id: "main1", device: "dev1", group: "main", layer: 0, time: { column: "arm_b", unit: "us", level: "measured", source: "trace" }, floor: { ...q(30, "us", "proved", "roof"), reason: "bw" }, bytes: q(10, "MiB", "proved", "ir"), ops: q(1, "GFLOP", "proved", "ir"), hidden: false, launches: ["L2"] },
    { id: "side1", device: "dev1", group: "side", layer: 0, time: q(10, "us", "measured", "trace"), floor: { ...q(5, "us", "proved", "roof"), reason: "bw" }, bytes: q(1, "MiB", "proved", "ir"), ops: q(1, "GFLOP", "proved", "ir"), hidden: true, launches: ["L3"] },
  ];
  mHid.edges = [
    { from: "main0", to: "side0", kind: "order", source: "profiler", profilerOnly: true },
    { from: "main1", to: "side1", kind: "order", source: "profiler", profilerOnly: true },
  ];
  const tHid = parseTable("rows,accepted,text,arm_a,arm_b\n1,2,s0,100,60\n1,2,s1,100,60\n");
  const rHidChk = checkModel(mHid, tHid);
  assert.equal(rHidChk.ok, true, `hidden+profilerOnly overlap should pass: ${JSON.stringify(rHidChk.errors)}`);
  assert.ok(rHidChk.warnings.some((w) => w.rule === "exclusive-overlap" && /20\.00 us/.test(w.message)));
  assert.equal(rHidChk.overlapGap?.us, 20);
  const rHidRep = replay(mHid, tHid);
  assert.equal(rHidRep.stepRangeUs.lo, 100);
  assert.equal(rHidRep.stepRangeUs.hi, 120);
  assert.equal(rHidRep.stepRangeUs.gapUs, 20);
  assert.deepEqual(rHidRep.gapNodes.map((g) => [g.id, g.meanDeltaUs]), [["side0", 20]]);

  // 2) Hidden node WITHOUT profilerOnly edge -> still refused
  const mHidNoEdge = structuredClone(mHid);
  mHidNoEdge.edges = [{ from: "main1", to: "side1", kind: "order", source: "profiler", profilerOnly: true }];
  assert.equal(checkModel(mHidNoEdge, tHid).ok, false);

  // 3) Two hidden:false nodes ordered only by profilerOnly -> still refused
  const mNonHidProf = structuredClone(mHid);
  mNonHidProf.nodes[1].hidden = false;
  assert.equal(checkModel(mNonHidProf, tHid).ok, false);

  // 4) Non-consecutive hidden:false nodes (A -> H -> B via profilerOnly, no real A -> B) -> still refused!
  const mBridge = structuredClone(mHid);
  mBridge.nodes.push({ id: "main0_b", device: "dev0", group: "main", layer: 0, time: q(10, "us", "measured", "trace"), floor: { ...q(5, "us", "proved", "roof"), reason: "bw" }, bytes: q(1, "MiB", "proved", "ir"), ops: q(1, "GFLOP", "proved", "ir"), hidden: false, launches: ["L4"] });
  mBridge.edges.push({ from: "side0", to: "main0_b", kind: "order", source: "profiler", profilerOnly: true });
  mBridge.attribution.profiledStepTime = q(130, "us", "measured", "profile-run");
  mBridge.attribution.overhead.explained = q(30, "us", "measured", "profiler-serial");
  assert.equal(checkModel(mBridge, tHid).ok, false);
  // Adding the real edge main0 -> main0_b makes it valid
  mBridge.edges.push({ from: "main0", to: "main0_b", kind: "order", source: "stream" });
  assert.equal(checkModel(mBridge, tHid).ok, true);

  // 5) Dropping a cross-device order edge on a model with hidden overlap works without allowOverlap
  mBridge.edges.push({ id: "xdev", from: "main0_b", to: "main1", kind: "order", source: "launch" });
  assert.equal(replay(mBridge, tHid, { dropEdges: ["xdev"] }).optimistic, false);
});

test("3. dropping an order edge shortens the step; dropping a data or sync edge is refused", () => {
  const m = baseModel();
  m.anchor.stepTime = { ...q(180, "us", "measured", "bench"), spread: 1, runs: 3 };
  m.attribution.profiledStepTime = q(180, "us", "measured", "profile");
  m.nodes.push({
    id: "tail", device: "dev1", group: "tail", layer: 0,
    time: q(20, "us", "measured", "trace"),
    floor: { ...q(10, "us", "proved", "roofline"), reason: "bw" },
    bytes: q(1, "MiB", "proved", "ir"), ops: q(1, "GFLOP", "proved", "ir"), hidden: false, launches: ["L2"],
  });
  m.edges = [
    { id: "e_ord", from: "arm_a", to: "arm_b", kind: "order", source: "launch-seq" },
    { id: "e_data", from: "arm_b", to: "tail", kind: "data", source: "ir" },
  ];
  const csv = "rows,accepted,text,arm_a,arm_b\n1,1,s0,100,60\n1,1,s1,100,60\n";
  const table = parseTable(csv);
  assert.equal(checkModel(m, table).ok, true);

  const base = replay(m, table);
  assert.equal(base.stepUs.mean, 180); // 100 -> 60 -> 20

  // Drop the order edge: arm_a (100) runs beside arm_b (60) -> tail (20) = max(100, 80) = 100 us!
  const dropped = replay(m, table, { dropEdges: ["e_ord"] });
  assert.equal(dropped.stepUs.mean, 100);
  assert.equal(dropped.nodes.arm_a.slackUs.min, 0);
  assert.equal(dropped.nodes.arm_b.slackUs.min, 20);
  assert.equal(dropped.nodes.tail.slackUs.min, 20);

  // Also test dropping by { from, to }
  assert.equal(replay(m, table, { dropEdges: [{ from: "arm_a", to: "arm_b" }] }).stepUs.mean, 100);

  // Dropping a data edge must be refused
  assert.throws(() => replay(m, table, { dropEdges: ["e_data"] }), /data.*edge|only order/i);
  assert.throws(() => replay(m, table, { dropEdges: [{ from: "arm_b", to: "tail" }] }), /data.*edge|only order/i);

  // Dropping a sync edge must also be refused
  m.edges[1].kind = "sync";
  assert.throws(() => replay(m, table, { dropEdges: ["e_data"] }), /sync.*edge|only order/i);

  // Exclusive device: two independent 10 us nodes on dev0 give 20 us with and without order edge
  const mExcl = baseModel();
  mExcl.anchor.stepTime = { ...q(20, "us", "measured", "bench"), spread: 0, runs: 2 };
  mExcl.attribution.profiledStepTime = q(20, "us", "measured", "profile");
  mExcl.nodes[1].device = "dev0";
  mExcl.nodes[0].floor = { ...q(5, "us", "proved", "roofline"), reason: "bw" };
  mExcl.nodes[1].floor = { ...q(5, "us", "proved", "roofline"), reason: "bw" };
  mExcl.edges = [{ id: "e_same", from: "arm_a", to: "arm_b", kind: "order", source: "stream" }];
  const tExcl = parseTable("rows,accepted,text,arm_a,arm_b\n1,1,s0,10,10\n1,1,s1,10,10\n");
  assert.equal(checkModel(mExcl, tExcl).ok, true);
  const rWith = replay(mExcl, tExcl);
  assert.equal(rWith.stepUs.mean, 20);
  assert.equal(rWith.optimistic, false);
  // Refused without allowOverlap: true
  assert.throws(() => replay(mExcl, tExcl, { dropEdges: ["e_same"] }), /exclusive|allowOverlap/i);
  // With allowOverlap: true -> still >= 20 us (sum of exclusive device work) and marked optimistic: true
  const rDrop = replay(mExcl, tExcl, { dropEdges: ["e_same"], allowOverlap: true });
  assert.equal(rDrop.stepUs.mean, 20);
  assert.equal(rDrop.optimistic, true);
  assert.equal(rDrop.nodes.arm_a.criticalShare, 0.5);
  assert.equal(rDrop.nodes.arm_b.criticalShare, 0.5);

  // nodeTimes overrides: scalar, array, { scale, addUs }, and rejection of unknown/negative
  assert.equal(replay(mExcl, tExcl, { nodeTimes: { arm_a: 25 } }).stepUs.mean, 35);
  assert.equal(replay(mExcl, tExcl, { nodeTimes: { arm_a: [20, 40] } }).stepUs.mean, 40);
  assert.equal(replay(mExcl, tExcl, { nodeTimes: { arm_a: { scale: 0.5, addUs: 3 } } }).stepUs.mean, 18);
  assert.throws(() => replay(mExcl, tExcl, { nodeTimes: { ghost: 5 } }), /unknown node/i);
  assert.throws(() => replay(mExcl, tExcl, { nodeTimes: { arm_a: -1 } }), /invalid node time/i);
});

test("4. tokens per second uses sum(accepted) / sum(time), not mean of per-step rates", () => {
  const m = baseModel();
  m.anchor.stepTime = { ...q(2000, "us", "measured", "bench"), spread: 10, runs: 2 };
  m.attribution.profiledStepTime = q(2000, "us", "measured", "profile");
  const csv = [
    "rows,accepted,text,arm_a,arm_b",
    "1,1,short,1000,500", // 1 tok in 1000 us = 1000 tok/s
    "1,9,long,3000,500",  // 9 tok in 3000 us = 3000 tok/s
  ].join("\n") + "\n";
  const table = parseTable(csv);
  assert.equal(checkModel(m, table).ok, true);

  const res = replay(m, table);
  // Sum over sum: (1 + 9) / ((1000 + 3000) / 1e6) = 10 / 0.004 = 2500 tok/s.
  // Mean of rates would be (1000 + 3000) / 2 = 2000 tok/s.
  assert.equal(res.tokensPerSec, 2500);
  assert.notEqual(res.tokensPerSec, 2000);
  assert.equal(res.meanAccepted, 5);
});

test("5. memory over total minus reserve returns 'not possible' with exact missing bytes", () => {
  const m = baseModel();
  // dev0: total 32 GiB, reserve 2 GiB => available 30 GiB.
  const GiB = 1024 ** 3;
  m.residents = [
    { id: "w_main", device: "dev0", bytes: q(27.5, "GiB", "proved", "plan"), lifetime: "static", protected: false },
    { id: "w_prot", device: "dev0", bytes: q(4, "GiB", "measured", "plan"), lifetime: "session", protected: true },
    { id: "w_d1", device: "dev1", bytes: q(10, "GiB", "proved", "plan"), lifetime: "static", protected: false },
  ];
  const res = replay(m, parseTable(baseCsv));
  assert.equal(res.memory.feasible, false);
  assert.equal(res.memory.status, "not possible");
  assert.equal(res.memory.byDevice.dev0.feasible, false);
  assert.equal(res.memory.byDevice.dev0.missingBytes, 1.5 * GiB);
  assert.equal(res.memory.byDevice.dev0.protectedBytes, 4 * GiB);
  assert.equal(res.memory.byDevice.dev1.feasible, true);
  assert.equal(res.memory.byDevice.dev1.missingBytes, 0);
  assert.equal(res.memory.byDevice.dev1.freeBytes, 20 * GiB);

  // Under limit -> ok, 0 missing bytes
  m.residents[0].bytes = q(24, "GiB", "proved", "plan");
  const ok = replay(m, parseTable(baseCsv));
  assert.equal(ok.memory.feasible, true);
  assert.equal(ok.memory.status, "ok");
  assert.equal(ok.memory.byDevice.dev0.missingBytes, 0);
  assert.equal(ok.memory.byDevice.dev0.freeBytes, 2 * GiB);
});
