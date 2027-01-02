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
  assert.equal(rProfReplay.stepRangeUs.gapUs, 0);
  assert.equal(rProfReplay.crossDeviceProfilerUs, 50);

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
  // A sync edge goes only by a reference that says it is one (a change declaring that it removes the synchronization).
  assert.throws(() => replay(m, table, { dropEdges: [{ from: "arm_b", to: "tail" }], allowOverlap: true }), /sync.*edge|only order/i);
  assert.equal(replay(m, table, { dropEdges: [{ from: "arm_b", to: "tail", kind: "sync" }], allowOverlap: true }).stepUs.mean, 160);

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

test("6. allowOverlap bounds only unordered exclusive device(s) and excludes hidden work", () => {
  // Dual-GPU: dev0 has hidden overlap [100, 120]; dev1 has real order x(5)->y(5).
  const mDual = baseModel();
  mDual.anchor.stepTime = { ...q(100, "us", "measured", "bench"), runs: 2 };
  mDual.attribution.profiledStepTime = q(120, "us", "measured", "prof");
  mDual.attribution.overhead.explained = q(20, "us", "measured", "prof");
  mDual.nodes = [
    { id: "m0", device: "dev0", group: "g", layer: 0, time: q(100, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: false },
    { id: "h0", device: "dev0", group: "g", layer: 0, time: q(20, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: true },
    { id: "x", device: "dev1", group: "g", layer: 0, time: q(5, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: false },
    { id: "y", device: "dev1", group: "g", layer: 0, time: q(5, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: false },
  ];
  mDual.edges = [
    { from: "m0", to: "h0", kind: "order", source: "prof", profilerOnly: true },
    { id: "exy", from: "x", to: "y", kind: "order", source: "sched" },
  ];
  const tbl = parseTable("rows,accepted,text\n1,1,s0\n");
  assert.equal(checkModel(mDual, tbl).ok, true);
  const bDual = replay(mDual, tbl);
  const dDual = replay(mDual, tbl, { dropEdges: ["exy"], allowOverlap: true });
  assert.equal(dDual.optimistic, true);
  assert.ok(dDual.stepUs.mean <= bDual.stepUs.mean, `dropped edge slowed step: ${dDual.stepUs.mean} > ${bDual.stepUs.mean}`);
  assert.equal(dDual.stepUs.mean, 100);
  assert.equal(dDual.stepRangeUs.lo, 100);
  assert.equal(dDual.stepRangeUs.hi, 120);
  assert.equal(dDual.stepRangeUs.gapUs, 20);
  assert.equal(dDual.gapNodes.length, 1);

  // Single-GPU: dev0 has main(100), side(20, hidden) via profilerOnly, real main->t1(5)->t2(5).
  const mOne = baseModel();
  mOne.devices = [mOne.devices[0]]; mOne.residents = [];
  mOne.anchor.stepTime = { ...q(110, "us", "measured", "bench"), runs: 2 };
  mOne.attribution.profiledStepTime = q(130, "us", "measured", "prof");
  mOne.attribution.overhead.explained = q(20, "us", "measured", "prof");
  mOne.nodes = [
    { id: "main", device: "dev0", group: "g", layer: 0, time: q(100, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: false },
    { id: "side", device: "dev0", group: "g", layer: 0, time: q(20, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: true },
    { id: "t1", device: "dev0", group: "g", layer: 0, time: q(5, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: false },
    { id: "t2", device: "dev0", group: "g", layer: 0, time: q(5, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: false },
  ];
  mOne.edges = [
    { from: "main", to: "side", kind: "order", source: "prof", profilerOnly: true },
    { from: "side", to: "t1", kind: "order", source: "prof", profilerOnly: true },
    { from: "main", to: "t1", kind: "order", source: "sched" },
    { id: "et12", from: "t1", to: "t2", kind: "order", source: "sched" },
  ];
  assert.equal(checkModel(mOne, tbl).ok, true);
  const bOne = replay(mOne, tbl);
  const dOne = replay(mOne, tbl, { dropEdges: ["et12"], allowOverlap: true });
  assert.equal(dOne.optimistic, true);
  assert.equal(bOne.stepUs.mean, 110);
  assert.equal(dOne.stepUs.mean, 110);
  assert.equal(dOne.stepRangeUs.lo, 110);
  assert.equal(dOne.stepRangeUs.hi, 125);
});

test("7. cross-device profilerOnly edges stay out of overlapGap/stepRangeUs and report separately", () => {
  const tbl = parseTable("rows,accepted,text\n1,1,s0\n");
  // Pure cross-device profilerOnly edge a(dev0) -> b(dev1)
  const mPure = baseModel();
  mPure.anchor.stepTime = { ...q(100, "us", "measured", "bench"), runs: 2 };
  mPure.attribution.profiledStepTime = q(200, "us", "measured", "prof");
  mPure.attribution.overhead.explained = q(100, "us", "measured", "prof");
  mPure.nodes = [
    { id: "a", device: "dev0", group: "g", layer: 0, time: q(100, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: false },
    { id: "b", device: "dev1", group: "g", layer: 0, time: q(100, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: false },
  ];
  mPure.edges = [{ from: "a", to: "b", kind: "order", source: "prof", profilerOnly: true }];
  const chkPure = checkModel(mPure, tbl);
  assert.equal(chkPure.ok, true);
  assert.equal(chkPure.overlapGap, undefined);
  assert.equal(chkPure.crossDeviceProfiler?.us, 100);
  assert.ok(chkPure.warnings.some((w) => w.rule === "cross-device-profiler"));
  const rPure = replay(mPure, tbl);
  assert.equal(rPure.stepRangeUs.lo, 100);
  assert.equal(rPure.stepRangeUs.hi, 100);
  assert.equal(rPure.stepRangeUs.gapUs, 0);
  assert.deepEqual(rPure.gapNodes, []);
  assert.equal(rPure.profiledStepUs.mean, 200);
  assert.equal(rPure.crossDeviceProfilerUs, 100);

  // Mixed: same-device hidden overlap (10 us) + cross-device profilerOnly (100 us)
  const mMix = structuredClone(mPure);
  mMix.attribution.profiledStepTime = q(210, "us", "measured", "prof");
  mMix.attribution.overhead.explained = q(110, "us", "measured", "prof");
  mMix.nodes.push({ id: "h", device: "dev0", group: "g", layer: 0, time: q(10, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: true });
  mMix.edges = [
    { from: "a", to: "h", kind: "order", source: "prof", profilerOnly: true },
    { from: "h", to: "b", kind: "order", source: "prof", profilerOnly: true },
  ];
  const chkMix = checkModel(mMix, tbl);
  assert.equal(chkMix.ok, true);
  assert.equal(chkMix.overlapGap?.us, 10);
  assert.equal(chkMix.crossDeviceProfiler?.us, 100);
  const rMix = replay(mMix, tbl);
  assert.equal(rMix.stepRangeUs.lo, 100);
  assert.equal(rMix.stepRangeUs.hi, 110);
  assert.equal(rMix.stepRangeUs.gapUs, 10);
  assert.equal(rMix.gapNodes.length, 1);
  assert.equal(rMix.gapNodes[0].id, "h");
  assert.equal(rMix.crossDeviceProfilerUs, 100);
  assert.equal(rMix.profiledStepUs.mean, 210);
});

test("8. dropping a real order edge to a hidden node requires allowOverlap and marks optimistic", () => {
  const m = baseModel();
  m.devices = [m.devices[0]]; m.residents = [];
  m.anchor.stepTime = { ...q(140, "us", "measured", "bench"), runs: 2 };
  m.attribution.profiledStepTime = q(140, "us", "measured", "prof");
  m.nodes = [
    { id: "m0", device: "dev0", group: "g", layer: 0, time: q(100, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: false },
    { id: "h0", device: "dev0", group: "g", layer: 0, time: q(40, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: true },
  ];
  m.edges = [
    { id: "real_mh", from: "m0", to: "h0", kind: "order", source: "sched" },
    { id: "prof_mh", from: "m0", to: "h0", kind: "order", source: "prof", profilerOnly: true },
  ];
  const tbl = parseTable("rows,accepted,text\n1,1,s0\n");
  assert.equal(checkModel(m, tbl).ok, true);
  assert.throws(() => replay(m, tbl, { dropEdges: ["real_mh"] }), /allowOverlap/i);
  const opt = replay(m, tbl, { dropEdges: ["real_mh"], allowOverlap: true });
  assert.equal(opt.optimistic, true);
  assert.equal(opt.stepUs.mean, 100);
});

test("9. prototype-safe table.columns rejects 'toString' and allows 'constructor'", () => {
  const tbl = parseTable("rows,accepted,text,constructor,arm_b\n1,1,ok,100,40\n");
  assert.equal(Object.hasOwn(tbl.columns, "constructor"), true);
  assert.equal(tbl.columns.constructor[0], 100);

  const mFloor = baseModel();
  mFloor.nodes[0].time = q(100, "us");
  mFloor.nodes[0].floor = { column: "toString", unit: "us", level: "proved", source: "f", reason: "lb" };
  const cFloor = checkModel(mFloor, tbl);
  assert.equal(cFloor.ok, false);
  assert.ok(cFloor.errors.some((e) => e.rule === "unknown-name"));

  const mTime = baseModel();
  mTime.nodes[0].time = { column: "toString", unit: "us", level: "measured", source: "t" };
  const cTime = checkModel(mTime, tbl);
  assert.equal(cTime.ok, false);
  assert.ok(cTime.errors.some((e) => e.rule === "unknown-name"));
});

test("10. checkModel returns ok: false instead of throwing on missing nodes, bytes, or anchor", () => {
  const tbl = parseTable(baseCsv);
  const mNoNodes = baseModel();
  delete (mNoNodes as any).nodes;
  assert.equal(checkModel(mNoNodes, tbl).ok, false);

  const mNoBytes = baseModel();
  delete (mNoBytes.nodes[0] as any).bytes;
  assert.equal(checkModel(mNoBytes, tbl).ok, false);

  const mNoAnchor = baseModel();
  delete (mNoAnchor as any).anchor;
  assert.equal(checkModel(mNoAnchor, tbl).ok, false);
});

test("11. checkModel refuses non-boolean flags and runs attribution-sum when profiledStepTime is 0", () => {
  const tbl = parseTable("rows,accepted,text\n1,1,s0\n");
  const mFlags = baseModel();
  mFlags.nodes = [
    { id: "a", device: "dev0", group: "g", layer: 0, time: q(100, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: false },
    { id: "b", device: "dev0", group: "g", layer: 0, time: q(100, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: "false" as any },
  ];
  mFlags.edges = [{ from: "a", to: "b", kind: "order", source: "s", profilerOnly: "false" as any }];
  mFlags.residents[0].protected = "false" as any;
  const cFlags = checkModel(mFlags, tbl);
  assert.equal(cFlags.ok, false);
  assert.ok(cFlags.errors.some((e) => /hidden/i.test(e.message)));
  assert.ok(cFlags.errors.some((e) => /profilerOnly/i.test(e.message)));
  assert.ok(cFlags.errors.some((e) => /protected/i.test(e.message)));

  const mZero = baseModel();
  mZero.anchor.stepTime = { ...q(100, "us", "measured", "bench"), runs: 2 };
  mZero.attribution.profiledStepTime = q(0, "us", "measured", "prof");
  mZero.nodes = [{ id: "a", device: "dev0", group: "g", layer: 0, time: q(0, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: false }];
  mZero.edges = [];
  const cZero = checkModel(mZero, tbl);
  assert.equal(cZero.ok, false);
  assert.ok(cZero.errors.some((e) => e.rule === "attribution-sum"));
});

test("12. parseTable rejects duplicate required or data CSV headers", () => {
  assert.throws(() => parseTable("rows,accepted,text,rows,c1\n1,1,ok,99,100\n"), /duplicate/i);
  assert.throws(() => parseTable("rows,accepted,text,text,c1\n1,1,ok,dup,100\n"), /duplicate/i);
});

test("13. replay rejects unknown override keys, wrong types, and invalid time.unit", () => {
  const m = baseModel(), tbl = parseTable(baseCsv);
  assert.throws(() => replay(m, tbl, { nodeTimes: { arm_a: { set_us: 10 } as any } }), /override/i);
  assert.throws(() => replay(m, tbl, { nodeTimes: { arm_a: "10" as any } }), /override/i);
  assert.throws(() => replay(m, tbl, { nodeTimes: { arm_a: { setUs: "10" } as any } }), /override/i);
  assert.throws(() => replay(m, tbl, { badKey: true } as any), /override/i);

  const mBadUnit = baseModel();
  mBadUnit.nodes[0].time = q(10, "bogus");
  assert.throws(() => replay(mBadUnit, tbl), /unit/i);
});

test("14. table.leftOut warns up to 10% and errors strictly over 10%", () => {
  const m = baseModel();
  m.anchor.stepTime = { ...q(100, "us", "measured", "bench"), runs: 2 };
  m.attribution.profiledStepTime = q(100, "us", "measured", "prof");
  m.nodes = [{ id: "a", device: "dev0", group: "g", layer: 0, time: q(100, "us"), floor: q(0, "us", "proved", "f", { reason: "r" }), bytes: q(0, "B"), ops: q(0, "ops"), hidden: false }];
  m.edges = [];
  const makeCsv = (n: number) => ["rows,accepted,text", ...Array.from({ length: n }, (_, i) => `1,1,s${i}`)].join("\n") + "\n";

  // 449 of 453 left out (> 10%) -> error
  const cBig = checkModel(m, parseTable(makeCsv(4), { leftOut: 449 }));
  assert.equal(cBig.ok, false);
  assert.ok(cBig.errors.some((e) => e.rule === "left-out" && /449/.test(e.message)));

  // 2 of 10 left out (20% > 10%) -> error
  const c20 = checkModel(m, parseTable(makeCsv(8), { leftOut: 2 }));
  assert.equal(c20.ok, false);
  assert.ok(c20.errors.some((e) => e.rule === "left-out"));

  // 1 of 10 left out (exactly 10%) -> warning with count, ok: true
  const dir = tmp("disc-leftout-"), tf = path.join(dir, "steps.csv");
  fs.writeFileSync(tf, makeCsv(9));
  const c10 = checkModel(m, loadTable(tf, { leftOut: 1 }));
  assert.equal(c10.ok, true);
  assert.ok(c10.warnings.some((w) => w.rule === "left-out" && /\b1\b/.test(w.message)));
});
