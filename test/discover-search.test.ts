// Deterministic tests for Step 2b: shared resources, changes, sound branch-and-bound search,
// minimal sets, sensitivity, Rule 6 enablers, result vs worth, --without, fixed-text steps,
// and replay-based "what is still missing" (prose + missing.v1 JSON). Invented models only.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import {
  CHANGES_FORMAT_VERSION,
  type Change,
  type ChangesFile,
  checkChanges,
  evalSet,
  fastPerStepUs,
  modelWorkload,
  prepModel,
} from "../lib/discover/changes.ts";
import { replay } from "../lib/discover/replay.ts";
import {
  MODEL_FORMAT_VERSION,
  type ExecutionModel,
  type ModelEdge,
  type ModelNode,
  type Quantity,
  parseTable,
} from "../lib/discover/model.ts";
import {
  MISSING_FORMAT_VERSION,
  formatSearchReport,
  searchChanges,
} from "../lib/discover/search.ts";
import { type SharedResource, boundShared, evalShared } from "../lib/discover/share.ts";
import { tmp } from "./helpers.ts";

const q = (value: number | null, unit: string, level: Quantity["level"] = "measured", source = "syn"): Quantity => ({
  value, unit, level, source,
});

function mkNode(id: string, device: string, group: string, floorUs: number | null = null, floorLvl: Quantity["level"] = "proved"): ModelNode {
  return {
    id, device, group, layer: 0,
    time: { column: id, unit: "us", level: "measured", source: "trace" },
    floor: { ...q(floorUs, "us", floorLvl, "spec"), reason: floorUs !== null ? "hw floor" : "none" },
    bytes: q(null, "B", "estimated", "none"), ops: q(null, "ops", "estimated", "none"), hidden: false,
  };
}

function mkModel(
  nodes: ModelNode[],
  edges: ModelEdge[],
  opts?: { dev0MemMiB?: number; dev0ResMiB?: number; stepUs?: number; dev1?: boolean },
): ExecutionModel {
  const stepUs = opts?.stepUs ?? 1000;
  const devs: ExecutionModel["devices"] = [{
    id: "dev0", kind: "gpu", exclusive: true,
    capacities: {
      ...(opts?.dev0MemMiB != null ? {
        memory: { total: q(opts.dev0MemMiB, "MiB", "proved", "spec"), used: q(opts.dev0ResMiB ?? 0, "MiB", "measured", "trace"), reserve: q(0, "MiB", "proved", "spec") },
      } : {}),
      bandwidth: { theoretical: q(500, "GB/s", "proved", "spec"), bestMeasured: q(450, "GB/s", "measured", "mb") },
    },
  }];
  if (opts?.dev1) devs.push({ id: "dev1", kind: "gpu", exclusive: true, capacities: {} });
  return {
    format: MODEL_FORMAT_VERSION,
    project: "demo-2b",
    package: { name: "pkg-b", hash: "cafe01" },
    workload: { name: "decode-1", chats: 1, promptLengths: [1024], draftDepth: 2, sampling: "greedy" },
    anchor: { stepTime: { ...q(stepUs, "us", "measured", "bench"), runs: 3 }, tokensPerStep: { ...q(2, "tok/step", "measured", "bench"), runs: 3 } },
    attribution: { profiledStepTime: q(stepUs, "us", "measured", "trace"), overhead: { explained: q(0, "us", "measured", "trace"), unexplained: q(0, "us", "measured", "trace") } },
    devices: devs, nodes, edges,
    residents: opts?.dev0ResMiB ? [{ id: "w0", device: "dev0", bytes: q(opts.dev0ResMiB, "MiB", "measured", "trace"), lifetime: "step", protected: true }] : [],
    assumptions: [],
  };
}

const mkCsv = (cols: string[], rows: Array<Array<string | number>>) =>
  parseTable([["rows", "accepted", "text", ...cols].join(","), ...rows.map((r) => r.join(","))].join("\n"));

function mkFile(model: ExecutionModel, table: ReturnType<typeof parseTable>, changes: Change[], extra?: Partial<ChangesFile>): ChangesFile {
  return { format: CHANGES_FORMAT_VERSION, workload: modelWorkload(model, table), changes, ...extra };
}

function mkPrng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(1664525, s) + 1013904223) >>> 0; return s / 0x100000000; };
}

function bruteMinimalSets(model: ExecutionModel, table: ReturnType<typeof parseTable>, file: ChangesFile, targetPct: number): string[][] {
  const ctx = prepModel(model, table), n = file.changes.length, hits: string[][] = [];
  for (let mask = 0; mask < (1 << n); mask++) {
    const sel = new Set<string>();
    for (let i = 0; i < n; i++) if (mask & (1 << i)) sel.add(file.changes[i].id);
    const ev = evalSet(ctx, file, sel, "mid");
    if (ev.feasible && ev.gainPct >= targetPct - 1e-9) hits.push([...sel].sort());
  }
  return hits.filter((s) => !hits.some((t) => t.length < s.length && t.every((x) => s.includes(x))))
    .sort((a, b) => a.length - b.length || a.join(",").localeCompare(b.join(",")));
}

test("1. shared resources: T = max(A,B) + k*min(A,B), k=0 sound bound (even >=2 active), k>0 never prunes, capacity/displace", () => {
  const m = mkModel(
    [mkNode("q", "dev0", "attn"), mkNode("o", "dev0", "attn")],
    [{ from: "q", to: "o", kind: "data", source: "ir" }],
    { stepUs: 100 },
  );
  const t = mkCsv(["q", "o"], [[3, 2, "t1", 40, 60], [3, 2, "t1", 40, 60]]);
  // Bus at 500 GB/s: 25 MiB = 52.4288 us. Cached A(q)=40, A(o)=30, baseUse(o)=30 MiB (62.9 us).
  const bus: SharedResource = {
    id: "bus0", kind: "bus", device: "dev0", rate: 500e9, rateClass: "proven",
    cachedUs: { q: 40, o: 30 }, cachedUsClass: "proven", baseUse: { q: 0, o: 30 * 1048576 }, baseUseClass: "proven",
    k: { lo: 0.25, mid: 0.25, hi: 0.25, source: "mb", condition: "0.25 MiB in flight" }, source: "mb",
  };
  // Two loaders on q sharing bus0, each offloading 12 MiB from o:
  // Alone c1: B(q)=25.17us, T(q)=max(40,25.17)+0.25*25.17=46.29; o has 18MiB -> B(o)=37.75, T(o)=37.75+0.25*30=45.25 -> 91.54 (+9.2%).
  // Both c1+c2: B(q)=50.33us, T(q)=50.33+0.25*40=60.33 (contention!), o has 6MiB -> B(o)=12.58, T(o)=30+0.25*12.58=33.15 -> 93.48 (worse than c1 alone! Non-additive!).
  const c1: Change = {
    id: "l1", text: "load 12 MiB beside q", optional: true, needs: [], excludes: [], touches: ["q", "o"],
    effects: [], uses: [{ resource: "bus0", node: "q", amount: 12, unit: "MiB" }, { resource: "bus0", node: "o", amount: -12, unit: "MiB" }], source: "syn",
  };
  const c2: Change = {
    id: "l2", text: "second 12 MiB beside q", optional: true, needs: [], excludes: [], touches: ["q", "o"],
    effects: [], uses: [{ resource: "bus0", node: "q", amount: 12, unit: "MiB" }, { resource: "bus0", node: "o", amount: -12, unit: "MiB" }], source: "syn",
  };
  const file = mkFile(m, t, [c1, c2], { resources: [bus] });
  const ctx = prepModel(m, t);
  const e1 = evalSet(ctx, file, new Set(["l1"]), "mid");
  const e12 = evalSet(ctx, file, new Set(["l1", "l2"]), "mid");
  assert.ok(e1.feasible && e12.feasible && e1.usesPredictedK);
  assert.ok(e12.stepMs > e1.stepMs, "two loaders sharing bus contend; non-additive");

  // k > 0 MUST NOT prune: at k=0, c1 gives q=40, o=37.75 -> 77.75 us (+28.6%), at k=0.25 -> 91.54 (+9.2%).
  // Target +20%: k=0 bound is +28.6% (>=20%), forecast is +9.2% (<20%) -> verdict MUST be "unlikely", NOT "excluded"!
  // Target +45%: even at k=0 with both active (|active(q)|=2, |active(o)|=2!), max(A,B) gives q>=40, o>=30 -> 70 us (+42.9% < +45%) -> MUST be "excluded" (does NOT collapse to 0)!
  const rep = searchChanges(m, t, file, { targets: [20, 45] });
  assert.equal(rep.targets[20].verdict, "unlikely", "k > 0 is predicted and must never prune");
  assert.equal(rep.targets[45].verdict, "excluded", "k = 0 max(A,B) bounds soundly even with >=2 changes on one node");
  assert.ok(rep.targets[45].nodesPruned > 0);

  // Capacity: infeasible mode vs displace mode
  const cacheInfeas: SharedResource = {
    id: "c0", kind: "cache", capacity: 16, capacityUnit: "MiB", capacityClass: "proven",
    overCapacity: { mode: "infeasible" }, source: "spec",
  };
  const holdA: Change = {
    id: "h1", text: "hold 10 MiB", optional: true, needs: [], excludes: [], touches: ["q"],
    effects: [{ kind: "time", target: "o", forecast: { lo: 5, mid: 5, hi: 5, unit: "us", source: "s" } }],
    uses: [{ resource: "c0", node: "q", fromNode: "q", toNode: "o", amount: 10, unit: "MiB" }], source: "s",
  };
  const holdB: Change = { ...holdA, id: "h2", text: "hold 10 MiB B", addsTo: ["h1"] };
  const fInfeas = mkFile(m, t, [holdA, holdB], { resources: [cacheInfeas] });
  assert.equal(evalSet(ctx, fInfeas, new Set(["h1", "h2"]), "mid").feasible, false);
  const bInfeas = boundShared([cacheInfeas], [...holdA.uses!, ...holdB.uses!], [], ["q", "o"], new Set(), new Set());
  assert.equal(bInfeas.infeasible, true);

  const cacheDisp: SharedResource = {
    ...cacheInfeas, overCapacity: { mode: "displace", usPerUnit: 2 / 1048576, targetNode: "o", class: "proven", source: "s" },
  };
  const fDisp = mkFile(m, t, [holdA, holdB], { resources: [cacheDisp] });
  const evDisp = evalSet(ctx, fDisp, new Set(["h1", "h2"]), "mid");
  assert.equal(evDisp.feasible, true);
  // Saved 10 us, overflow = 4 MiB * 2 us/MiB = +8 us penalty -> net 98 us (2 us saved)
  assert.ok(Math.abs(evDisp.stepMs * 1000 - 98) < 1e-6);
  const sh = evalShared([cacheDisp], [...holdA.uses!, ...holdB.uses!], ["q", "o"], "mid");
  assert.ok(Math.abs((sh.dispAddUs.o ?? 0) - 8) < 1e-6);
});

test("2. per-format leave-as-is choice (format 1 gains all, format 2 loses all -> picks all + core/none)", () => {
  const m = mkModel(
    [mkNode("fmt1", "dev0", "g1"), mkNode("fmt2", "dev0", "g2")],
    [{ from: "fmt1", to: "fmt2", kind: "data", source: "ir" }],
    { stepUs: 500 },
  );
  const t = mkCsv(["fmt1", "fmt2"], [[3, 2, "t1", 300, 200]]);
  const ch = (id: string, target: string, delta: number, excludes: string[]): Change => ({
    id, text: id, optional: true, needs: [], excludes, touches: [target],
    effects: [{ kind: "time", target, forecast: { lo: delta, mid: delta, hi: delta, unit: "us", source: "mb" } }], source: "mb",
  });
  // Case A: fmt1 all (+39) > core (+15); fmt2 all (-5) loses, core (+5.7) gains -> best picks fmt1_all + fmt2_core
  const fA = mkFile(m, t, [
    ch("f1_all", "fmt1", 39, ["f1_core"]), ch("f1_core", "fmt1", 15, ["f1_all"]),
    ch("f2_all", "fmt2", -5, ["f2_core"]), ch("f2_core", "fmt2", 5.7, ["f2_all"]),
  ]);
  const rA = searchChanges(m, t, fA, { targets: [9] });
  assert.equal(rA.targets[9].verdict, "possible in the model");
  assert.deepEqual(rA.targets[9].minimalSets.map((s) => s.ids), [["f1_all", "f2_core"]]);

  // Case B: fmt2 both all (-5) and core (-2) lose -> best leaves fmt2 completely as-is (only f1_all)!
  const fB = mkFile(m, t, [
    ch("f1_all", "fmt1", 39, ["f1_core"]), ch("f1_core", "fmt1", 15, ["f1_all"]),
    ch("f2_all", "fmt2", -5, ["f2_core"]), ch("f2_core", "fmt2", -2, ["f2_all"]),
  ]);
  const rB = searchChanges(m, t, fB, { targets: [8] });
  assert.deepEqual(rB.targets[8].bestSet?.ids, ["f1_all"]);
  assert.deepEqual(rB.targets[8].minimalSets.map((s) => s.ids), [["f1_all"]]);
});

test("3. synergy pair (0 alone, reaches together), three-window pattern, and condition propagation/violation", () => {
  const m = mkModel([mkNode("p0", "dev0", "g0")], [], { stepUs: 200 });
  const t = mkCsv(["p0"], [[3, 2, "t1", 200]]);
  const sA: Change = {
    id: "synA", text: "prep A", optional: true, needs: [], excludes: [], touches: ["p0"],
    effects: [{ kind: "time", target: "p0", forecast: { lo: 15, mid: 15, hi: 15, unit: "us", source: "m" }, when: { allOf: ["synB"] } }],
    source: "m",
  };
  const sB: Change = {
    id: "synB", text: "prep B", optional: true, needs: [], excludes: [], touches: ["p0"],
    effects: [], source: "m",
  };
  const rSyn = searchChanges(m, t, mkFile(m, t, [sA, sB]), { targets: [7] });
  assert.equal(rSyn.targets[7].verdict, "possible in the model");
  assert.deepEqual(rSyn.targets[7].minimalSets.map((s) => s.ids), [["synA", "synB"]]);
  assert.equal(rSyn.changes.find((c) => c.id === "synA")!.worth.aloneGainPct!.mid, 0);

  // Three-window pattern: O alone loses 6 us, Q+C+O gains +7.5 us on top of Q+C; plus condition violated by hog
  const qCh: Change = { id: "Q", text: "win Q", optional: true, needs: [], excludes: [], touches: ["p0"], effects: [{ kind: "time", target: "p0", forecast: { lo: 10, mid: 10, hi: 10, unit: "us", source: "w3" } }], source: "w3" };
  const cCh: Change = { id: "C", text: "win C", optional: true, needs: [], excludes: [], touches: ["p0"], effects: [{ kind: "time", target: "p0", forecast: { lo: 15, mid: 15, hi: 15, unit: "us", source: "w3" } }], source: "w3" };
  const oCh: Change = {
    id: "O", text: "win O", optional: true, needs: [], excludes: [], touches: ["p0"],
    conditions: [{ id: "inflight", text: "holds only if loader keeps <= 0.5 MiB in flight", class: "predicted", source: "mb", holdsFor: ["*"], violatedBy: ["hog"] }],
    effects: [
      { kind: "time", target: "p0", forecast: { lo: -6, mid: -6, hi: -6, unit: "us", source: "w3" }, when: { noneOf: ["Q"] } },
      { kind: "time", target: "p0", forecast: { lo: 7.5, mid: 7.5, hi: 7.5, unit: "us", source: "w3" }, when: { allOf: ["Q", "C"] } },
    ],
    source: "w3",
  };
  const hog: Change = { id: "hog", text: "4 MiB in flight", optional: true, needs: [], excludes: [], touches: ["p0"], effects: [], source: "mb" };
  const fW3 = mkFile(m, t, [qCh, cCh, oCh, hog]);
  const ctx = prepModel(m, t);
  assert.ok(evalSet(ctx, fW3, new Set(["O"]), "mid").gainPct < 0);
  const qc = evalSet(ctx, fW3, new Set(["Q", "C"]), "mid");
  const qco = evalSet(ctx, fW3, new Set(["Q", "C", "O"]), "mid");
  const qcoHog = evalSet(ctx, fW3, new Set(["Q", "C", "O", "hog"]), "mid");
  assert.ok(Math.abs((qc.stepMs - qco.stepMs) * 1000 - 7.5) < 1e-6);
  assert.equal(qco.activeConditions.find((x) => x.id === "inflight")?.status, "active");
  assert.equal(qcoHog.activeConditions.find((x) => x.id === "inflight")?.status, "violated");
  assert.ok(Math.abs(qcoHog.stepMs - qc.stepMs) < 1e-6, "violated condition disables conditional benefit");
});

test("4. mandatory change with time cost is never pruned or omitted", () => {
  const m = mkModel([mkNode("p0", "dev0", "g0"), mkNode("p1", "dev0", "g1")], [{ from: "p0", to: "p1", kind: "data", source: "ir" }], { stepUs: 100 });
  const t = mkCsv(["p0", "p1"], [[2, 2, "t1", 50, 50]]);
  const mand: Change = {
    id: "mand", text: "mandatory fix costing 10 us", optional: false, needs: [], excludes: [], touches: ["p0"],
    effects: [{ kind: "time", target: "p0", forecast: { lo: -10, mid: -10, hi: -10, unit: "us", source: "s" }, atLeastCost: { value: 10, unit: "us", class: "proven", source: "s" } }],
    source: "s",
  };
  const gain: Change = {
    id: "opt1", text: "save 20 us on p1", optional: true, needs: [], excludes: [], touches: ["p1"],
    effects: [{ kind: "time", target: "p1", forecast: { lo: 20, mid: 20, hi: 20, unit: "us", source: "s" }, atMost: { value: 20, unit: "us", class: "proven", source: "s" } }],
    source: "s",
  };
  // Net with mand+opt1: (50+10)+(50-20) = 90 us (+11.1% vs 100 us). Without mand is invalid; +15% excluded by proven cost + atMost!
  const rep = searchChanges(m, t, mkFile(m, t, [mand, gain]), { targets: [10, 15] });
  assert.equal(rep.targets[10].verdict, "possible in the model");
  assert.deepEqual(rep.targets[10].minimalSets.map((s) => s.ids), [["mand", "opt1"]]);
  assert.equal(rep.targets[15].verdict, "excluded");
  // Same-node cost + benefit without jointLimit: still never omits mand, and soundly returns unlikely (not excluded) at +15%
  const gainSame: Change = { ...gain, touches: ["p0"], effects: [{ ...gain.effects[0], target: "p0" }] };
  const repSame = searchChanges(m, t, mkFile(m, t, [mand, gainSame]), { targets: [10, 15] });
  assert.deepEqual(repSame.targets[10].minimalSets.map((s) => s.ids), [["mand", "opt1"]]);
  assert.equal(repSame.targets[15].verdict, "unlikely");
});

test("5. two changes on one part with joint gain > sum of single limits must not be pruned", () => {
  const m = mkModel([mkNode("p0", "dev0", "g0")], [], { stepUs: 100 });
  const t = mkCsv(["p0"], [[2, 2, "t1", 100]]);
  const c1: Change = {
    id: "c1", text: "first", optional: true, needs: [], excludes: [], touches: ["p0"],
    effects: [
      { kind: "time", target: "p0", forecast: { lo: 4, mid: 4, hi: 4, unit: "us", source: "s" }, atMost: { value: 5, unit: "us", class: "proven", source: "s" }, when: { noneOf: ["c2"] } },
      { kind: "time", target: "p0", forecast: { lo: 25, mid: 25, hi: 25, unit: "us", source: "s" }, when: { allOf: ["c2"] } },
    ],
    source: "s",
  };
  const c2: Change = {
    id: "c2", text: "second", optional: true, needs: [], excludes: [], touches: ["p0"],
    effects: [{ kind: "time", target: "p0", forecast: { lo: 4, mid: 4, hi: 4, unit: "us", source: "s" }, atMost: { value: 5, unit: "us", class: "proven", source: "s" } }],
    source: "s",
  };
  // Sum of single limits = 10 us (+11.1%), but together they save 29 us (+40.8%) -> +20% MUST NOT be pruned!
  const rep = searchChanges(m, t, mkFile(m, t, [c1, c2]), { targets: [20] });
  assert.equal(rep.targets[20].verdict, "possible in the model");
  assert.deepEqual(rep.targets[20].minimalSets.map((s) => s.ids), [["c1", "c2"]]);
});

test("6. breaking a conditional bound assumption, unknownEffects, and --without ID", () => {
  const m = mkModel([mkNode("p0", "dev0", "g0")], [], { stepUs: 100 });
  const t = mkCsv(["p0"], [[2, 2, "t1", 100]]);
  const c1: Change = {
    id: "c1", text: "bounded by reads", optional: true, needs: [], excludes: [], touches: ["p0"],
    effects: [{
      kind: "time", target: "p0",
      forecast: { lo: 3, mid: 3, hi: 3, unit: "us", source: "s" },
      atMost: { value: 4, unit: "us", class: "conditional", source: "s", assumptions: [{ id: "a_reads", kind: "reads", on: ["p0"], class: "conditional" }] },
    }],
    source: "s",
  };
  const breaker: Change = {
    id: "br", text: "reads elsewhere", optional: true, needs: [], excludes: [], touches: ["p0"],
    breaks: [{ kind: "reads", on: ["p0"] }],
    effects: [{ kind: "time", target: "p0", forecast: { lo: 12, mid: 12, hi: 12, unit: "us", source: "s" } }],
    source: "s",
  };
  const unk: Change = {
    id: "unk", text: "unknown", optional: true, needs: [], excludes: [], touches: ["p0"],
    unknownEffects: ["cache eviction"], effects: [], source: "s",
  };
  // Alone c1 is excluded for +10%; with --without a_reads that exclusion reopens!
  const rAlone = searchChanges(m, t, mkFile(m, t, [c1]), { targets: [10] });
  assert.equal(rAlone.targets[10].verdict, "excluded");
  const rWithout = searchChanges(m, t, mkFile(m, t, [c1]), { targets: [10], without: ["a_reads"] });
  assert.equal(rWithout.targets[10].verdict, "unlikely");
  assert.equal(rWithout.withoutDiff?.byTarget[10].reopened, true);
  // With breaker present, c1's conditional bound does not prune {c1, br}
  const rBreak = searchChanges(m, t, mkFile(m, t, [c1, breaker]), { targets: [10] });
  assert.equal(rBreak.targets[10].verdict, "possible in the model");
  // With unknownEffects present, cannot exclude
  const rUnk = searchChanges(m, t, mkFile(m, t, [c1, unk]), { targets: [10] });
  assert.equal(rUnk.targets[10].verdict, "unlikely");
});

test("7. memory enabler (frees room with time cost) and condition-based enabler (worth alone vs on top of S)", () => {
  // Memory: dev0 has 50 MiB free; B needs 200 MiB and saves 30 us; A frees 200 MiB at 5 us cost -> {A,B} saves 25 us (+14.3%)
  const m = mkModel([mkNode("p0", "dev0", "g0")], [], { dev0MemMiB: 250, dev0ResMiB: 200, stepUs: 200 });
  const t = mkCsv(["p0"], [[2, 2, "t1", 200]]);
  const memA: Change = {
    id: "freeM", text: "free 200 MiB", optional: true, needs: [], excludes: [], touches: ["p0"],
    effects: [
      { kind: "memory", target: "dev0", forecast: { lo: 200, mid: 200, hi: 200, unit: "MiB", source: "s" }, atMost: { value: 200, unit: "MiB", class: "proven", source: "s" } },
      { kind: "time", target: "p0", forecast: { lo: -5, mid: -5, hi: -5, unit: "us", source: "s" }, atLeastCost: { value: 5, unit: "us", class: "proven", source: "s" } },
    ],
    source: "s",
  };
  const memB: Change = {
    id: "useM", text: "needs 200 MiB", optional: true, needs: [], excludes: [], touches: ["p0"],
    effects: [
      { kind: "memory", target: "dev0", forecast: { lo: -200, mid: -200, hi: -200, unit: "MiB", source: "s" }, atLeastCost: { value: 200, unit: "MiB", class: "proven", source: "s" } },
      { kind: "time", target: "p0", forecast: { lo: 30, mid: 30, hi: 30, unit: "us", source: "s" }, atMost: { value: 30, unit: "us", class: "proven", source: "s" } },
    ],
    source: "s",
  };
  const rMem = searchChanges(m, t, mkFile(m, t, [memA, memB]), { targets: [10] });
  assert.equal(rMem.targets[10].verdict, "possible in the model");
  assert.deepEqual(rMem.targets[10].minimalSets.map((s) => s.ids), [["freeM", "useM"]]);
  const sumA = rMem.changes.find((c) => c.id === "freeM")!;
  assert.ok(sumA.worth.opensWayFor[10].includes("useM"), "Rule 6: freeM opens the way for useM");
  assert.equal(sumA.worth.frees.memoryBytes.dev0, 200 * 1048576);
  // Without freeM, useM is pruned by memory deficit certificate
  const rNoA = searchChanges(m, t, mkFile(m, t, [memB]), { targets: [10] });
  assert.equal(rNoA.targets[10].verdict, "excluded");
  assert.ok(rNoA.targets[10].certificates.some((c) => c.reason.includes("memory")));

  // Condition-based enabler: B worth 0.05 ms alone, 0.14 ms on top of A (review #3)
  const m2 = mkModel([mkNode("p0", "dev0", "g0")], [], { stepUs: 10000 });
  const t2 = mkCsv(["p0"], [[3, 2, "t1", 10000]]);
  const cA: Change = {
    id: "loadA", text: "load ahead", optional: true, needs: [], excludes: [], touches: ["p0"],
    enablesConditions: ["loaded_ahead"],
    effects: [{ kind: "time", target: "p0", forecast: { lo: 400, mid: 400, hi: 400, unit: "us", source: "s" } }],
    source: "s",
  };
  const cB: Change = {
    id: "readyB", text: "ready in 4 more layers", optional: true, needs: [], excludes: [], touches: ["p0"],
    conditions: [{ id: "loaded_ahead", text: "attention loaded ahead", class: "predicted", source: "s", holdsFor: ["*"], unmetByDefault: true, satisfiedBy: ["loadA"] }],
    effects: [
      { kind: "time", target: "p0", forecast: { lo: 50, mid: 50, hi: 50, unit: "us", source: "s" } },
      { kind: "time", target: "p0", forecast: { lo: 90, mid: 90, hi: 90, unit: "us", source: "s" }, requiresCondition: "loaded_ahead" },
    ],
    source: "s",
  };
  const rCond = searchChanges(m2, t2, mkFile(m2, t2, [cA, cB]), { targets: [5] });
  const bSum = rCond.changes.find((c) => c.id === "readyB")!;
  const aSum = rCond.changes.find((c) => c.id === "loadA")!;
  assert.ok(bSum.worth.aloneGainPct!.mid < 0.6 && bSum.worth.aloneGainPct!.mid > 0.4, "B alone ~+0.5% (0.05 ms / 10 ms)");
  assert.ok((bSum.worth.onTopOf.loadA ?? 0) > 1.4, "B on top of A ~+1.5% (0.14 ms / 9.6 ms)");
  assert.ok(aSum.worth.opensWayFor[5].includes("readyB"), "loadA opens the way for readyB via condition");
});

test("8. fixed-text steps (CERTIFICATE_FORMAT section 6): +0.9%, not +3.3%", () => {
  const m = mkModel([mkNode("step", "dev0", "g0")], [], { stepUs: 42100 });
  const rows: Array<Array<string | number>> = [];
  for (let i = 0; i < 50; i++) rows.push([2, 2, "slow", 40000]);
  for (let i = 0; i < 10; i++) rows.push([6, 6, "fast", 52600]);
  const t = mkCsv(["step"], rows);
  const draft: Change = {
    id: "more_draft", text: "one more draft", optional: true, needs: [], excludes: [], touches: ["step"],
    effects: [
      { kind: "steps", target: "fast", forecast: { lo: 0.86, mid: 0.86, hi: 0.86, unit: "tok/step", source: "s" } },
      { kind: "time", target: "step", where: { text: "fast" }, forecast: { lo: -5, mid: -5, hi: -5, unit: "ms", source: "s" } },
    ],
    source: "s",
  };
  const ev = evalSet(prepModel(m, t), mkFile(m, t, [draft]), new Set(["more_draft"]), "mid");
  assert.ok(ev.feasible);
  assert.ok(Math.abs(ev.gainPct - 0.887) < 0.02, `expected ~+0.89% (not +3.3%), got ${ev.gainPct.toFixed(3)}%`);
});

test("9. result vs worth separation: candidate excluded alone in the only target-reaching set shows both", () => {
  const m = mkModel([mkNode("p0", "dev0", "g0"), mkNode("p1", "dev0", "g1")], [{ from: "p0", to: "p1", kind: "data", source: "ir" }], { stepUs: 100 });
  const t = mkCsv(["p0", "p1"], [[2, 2, "t1", 50, 50]]);
  const a: Change = {
    id: "candA", text: "small gain on p0", optional: true, needs: [], excludes: [], touches: ["p0"],
    effects: [{ kind: "time", target: "p0", forecast: { lo: 3, mid: 3, hi: 3, unit: "us", source: "s" }, atMost: { value: 3, unit: "us", class: "proven", source: "s" } }],
    source: "s",
  };
  const b: Change = {
    id: "candB", text: "small gain on p1", optional: true, needs: [], excludes: [], touches: ["p1"],
    effects: [{ kind: "time", target: "p1", forecast: { lo: 3, mid: 3, hi: 3, unit: "us", source: "s" }, atMost: { value: 3, unit: "us", class: "proven", source: "s" } }],
    source: "s",
  };
  // Alone each is excluded for +5% (at most +3.09%); together they reach 94 us (+6.38%)!
  const rep = searchChanges(m, t, mkFile(m, t, [a, b]), { targets: [5] });
  assert.equal(rep.targets[5].verdict, "possible in the model");
  assert.deepEqual(rep.targets[5].minimalSets.map((s) => s.ids), [["candA", "candB"]]);
  const sumA = rep.changes.find((c) => c.id === "candA")!;
  assert.equal(sumA.result[5].status, "excluded");
  assert.deepEqual(sumA.worth.inTargetSets[5], [["candA", "candB"]]);
  const txt = formatSearchReport(rep);
  const lineA = txt.split("\n").find((l) => l.includes("candA") && l.includes("worth:"));
  assert.ok(lineA && lineA.includes("excluded") && lineA.includes("candB"), `expected both result and worth on candA line: ${lineA}`);
  assert.ok(!/\breject\b|\bclosed\b/i.test(txt), "report must never write reject or closed");
});

test("10. what is still missing: planted critical/half-critical/off-critical graph -> prose + missing.v1 JSON", () => {
  // Serial p_crit (100 us) -> parallel p_half (dev0) || p_other (dev1); plus p_off (dev1, 10 us, always behind p_half/p_other)
  // Step 0: p_half=100, p_other=60 (p_half critical). Step 1: p_half=60, p_other=100 (p_other critical).
  // Mean step = 100 + 100 = 200 us = 0.200 ms. For +10%, target = 200/1.1 = 181.818 us, missing = 18.182 us = 0.0182 ms.
  // p_crit counts 100% ("full"), p_half counts ~50% ("part"), p_off counts 0% ("little").
  const m = mkModel(
    [mkNode("p_crit", "dev0", "g_crit"), mkNode("p_half", "dev0", "g_half"), mkNode("p_other", "dev1", "g_other"), mkNode("p_off", "dev1", "g_off")],
    [
      { from: "p_crit", to: "p_half", kind: "data", source: "ir" },
      { from: "p_crit", to: "p_other", kind: "data", source: "ir" },
      { from: "p_crit", to: "p_off", kind: "data", source: "ir" },
      { from: "p_off", to: "p_other", kind: "order", source: "ir" }, // wait: keep p_off truly off-critical by putting it on dev1 parallel to p_half? Wait: exclusive dev1 requires order!
    ],
    { dev0MemMiB: 200, dev0ResMiB: 120, stepUs: 200, dev1: true },
  );
  // Make dev1 non-exclusive OR put p_off on dev1 with 10 us before p_other? No: if p_off -> p_other on dev1, p_off is on the dev1 chain!
  // Better: put p_off on a non-exclusive link device or make dev1 non-exclusive so p_off runs in parallel with p_half/p_other!
  m.devices[1].exclusive = false;
  m.edges = [
    { from: "p_crit", to: "p_half", kind: "data", source: "ir" },
    { from: "p_crit", to: "p_other", kind: "data", source: "ir" },
    { from: "p_crit", to: "p_off", kind: "data", source: "ir" },
  ];
  const t = mkCsv(["p_crit", "p_half", "p_other", "p_off"], [
    [2, 2, "t1", 100, 100, 60, 10],
    [2, 2, "t1", 100, 60, 100, 10],
  ]);
  const tiny: Change = {
    id: "tiny", text: "save 2 us on p_crit", optional: true, needs: [], excludes: [], touches: ["p_crit"],
    effects: [{ kind: "time", target: "p_crit", forecast: { lo: 2, mid: 2, hi: 2, unit: "us", source: "s" }, atMost: { value: 2, unit: "us", class: "conditional", source: "s", assumptions: [{ id: "a_r", kind: "reads", on: ["p_crit"], class: "conditional" }] } }],
    source: "s",
  };
  const rep = searchChanges(m, t, mkFile(m, t, [tiny]), { targets: [10] });
  const miss = rep.targets[10].missing;
  assert.ok(miss && miss.format === MISSING_FORMAT_VERSION && miss.sets.length >= 1);
  const s0 = miss.sets[0];
  // Best set is ["tiny"]: step = 198 us, target = 200/1.1 = 181.818 us, missing = 16.182 us = 0.01618 ms
  assert.ok(Math.abs(s0.missingMs - (198 - 200 / 1.1) / 1000) < 1e-4);
  const critRow = s0.parts.find((p) => p.part === "p_crit")!;
  const halfRow = s0.parts.find((p) => p.part === "p_half")!;
  const offRow = s0.parts.find((p) => p.part === "p_off")!;
  assert.equal(critRow.band, "full");
  assert.ok(Math.abs(critRow.counts - 1) < 0.05);
  assert.equal(halfRow.band, "part");
  assert.ok(halfRow.counts > 0.4 && halfRow.counts < 0.8);
  assert.equal(offRow.band, "little");
  assert.ok(offRow.counts < 0.05 && offRow.needCut === null);
  assert.equal(s0.freeMemoryBytes.dev0, 80 * 1048576);
  assert.ok(s0.summary.includes("p_crit") && s0.summary.includes("missing"));
  assert.ok(s0.assumptionsToBreak.sets.length >= 1);
});

test("11. 220 seeded random graphs (<= 10 changes) match brute-force oracle with zero false prunes", () => {
  const rng = mkPrng(20261228);
  let totalPruned = 0, totalTargetsHit = 0;
  for (let g = 0; g < 220; g++) {
    const nNodes = 2 + Math.floor(rng() * 3); // 2..4 nodes
    const nodes: ModelNode[] = [], edges: ModelEdge[] = [];
    for (let i = 0; i < nNodes; i++) nodes.push(mkNode(`n${i}`, i === nNodes - 1 && nNodes > 2 ? "dev1" : "dev0", `g${i}`));
    for (let i = 0; i < nNodes - 1; i++) {
      if (i + 1 === nNodes - 1 && nNodes > 2) edges.push({ from: "n0", to: `n${i + 1}`, kind: "data", source: "r" });
      else edges.push({ from: `n${i}`, to: `n${i + 1}`, kind: "data", source: "r" });
    }
    const nSteps = 2 + Math.floor(rng() * 2);
    const cols = nodes.map((n) => n.id), rows: Array<Array<string | number>> = [];
    for (let s = 0; s < nSteps; s++) rows.push([2, 2, "t1", ...nodes.map(() => Math.round(40 + rng() * 80))]);
    const freeMem = Math.round(20 + rng() * 80);
    const m = mkModel(nodes, edges, { dev0MemMiB: 100 + freeMem, dev0ResMiB: 100, stepUs: 200, dev1: nNodes > 2 });
    const t = mkCsv(cols, rows);
    const useBus = rng() < 0.35;
    const resources: SharedResource[] = useBus ? [{
      id: "bus0", kind: "bus", device: "dev0", rate: 500e9, rateClass: "proven",
      cachedUs: { n0: 25 }, cachedUsClass: rng() < 0.5 ? "conditional" : undefined,
      baseUse: { n0: 20 * 1048576 }, baseUseClass: rng() < 0.5 ? "proven" : undefined,
      k: { mid: rng() < 0.5 ? 0 : 0.15, source: "mb" }, source: "mb",
    }] : [];
    const nCh = 4 + Math.floor(rng() * 5); // 4..8 changes
    const changes: Change[] = [];
    for (let i = 0; i < nCh; i++) {
      const id = `c${i}`, tgt = `n${Math.floor(rng() * nNodes)}`;
      const optional = !(i === 0 && rng() < 0.25);
      const effects: Change["effects"] = [];
      const delta = Math.round((rng() * 34 - 8) * 10) / 10;
      const bounded = rng() < 0.65;
      const hasWhen = i > 0 && rng() < 0.2;
      const when = hasWhen ? { allOf: [`c${Math.floor(rng() * i)}`] } : undefined;
      effects.push({
        kind: "time", target: tgt,
        forecast: { lo: delta - 1, mid: delta, hi: delta + 1, unit: "us", source: "r" },
        ...(bounded && delta >= 0 ? { atMost: { value: delta + 2, unit: "us", class: rng() < 0.5 ? "proven" : "conditional", source: "r" } } : {}),
        ...(bounded && delta < 0 ? { atLeastCost: { value: Math.max(0, -delta - 1), unit: "us", class: "proven", source: "r" } } : {}),
        when,
      });
      if (rng() < 0.25) {
        const mb = Math.round(rng() * 80 - 40);
        effects.push({
          kind: "memory", target: "dev0",
          forecast: { lo: mb, mid: mb, hi: mb, unit: "MiB", source: "r" },
          ...(mb > 0 ? { atMost: { value: mb, unit: "MiB", class: "proven", source: "r" } } : {}),
          ...(mb < 0 ? { atLeastCost: { value: -mb, unit: "MiB", class: "proven", source: "r" } } : {}),
        });
      }
      const uses = useBus && rng() < 0.35 ? [{ resource: "bus0", node: "n0", amount: Math.round(rng() * 14 - 7), unit: "MiB" }] : undefined;
      changes.push({
        id, text: id, optional, needs: i > 0 && rng() < 0.15 ? [`c${Math.floor(rng() * i)}`] : [],
        excludes: [], touches: [tgt], effects, uses, source: "r",
      });
    }
    if (nCh >= 2 && rng() < 0.3) { changes[0].excludes.push("c1"); changes[1].excludes.push("c0"); }
    const file = mkFile(m, t, changes, { resources });
    const target = [5, 10, 15][g % 3];
    const oracle = bruteMinimalSets(m, t, file, target);
    const rep = searchChanges(m, t, file, { targets: [target] });
    const got = rep.targets[target].minimalSets.map((s) => [...s.ids].sort())
      .sort((a, b) => a.length - b.length || a.join(",").localeCompare(b.join(",")));
    assert.deepEqual(got, oracle, `graph ${g} target +${target}% mismatch`);
    totalPruned += rep.targets[target].nodesPruned;
    if (oracle.length) totalTargetsHit++;
  }
  assert.ok(totalPruned > 20, `expected active pruning across 220 random graphs, got ${totalPruned}`);
  assert.ok(totalTargetsHit > 20, `expected non-trivial target hits, got ${totalTargetsHit}`);
});

test("12. workload mismatch -> unknown, early stop -> not found + coverage, sensitivity order, and CLI smoke test", () => {
  const m = mkModel([mkNode("p0", "dev0", "g0")], [], { stepUs: 100 });
  const t = mkCsv(["p0"], [[2, 2, "t1", 100]]);
  const c1: Change = { id: "a", text: "a", optional: true, needs: [], excludes: [], touches: ["p0"], effects: [{ kind: "time", target: "p0", forecast: { lo: 2, mid: 10, hi: 20, unit: "us", source: "s" } }], source: "s" };
  const c2: Change = { id: "b", text: "b", optional: true, needs: [], excludes: [], touches: ["p0"], effects: [{ kind: "time", target: "p0", forecast: { lo: 4, mid: 5, hi: 6, unit: "us", source: "s" } }], addsTo: ["a"], source: "s" };
  // Workload mismatch -> unknown naming diff
  const bad = { ...mkFile(m, t, [c1]), workload: { ...modelWorkload(m, t), answerSteps: [200] } };
  const chk = checkChanges(m, t, bad);
  assert.equal(chk.ok, false);
  assert.ok(chk.workloadMismatch.some((d) => d.includes("answerSteps")));
  const rBad = searchChanges(m, t, bad, { targets: [5] });
  assert.equal(rBad.targets[5].verdict, "unknown");
  // Sensitivity ordering: `a` has huge swing (2..20 us) vs `b` (4..6 us)
  const rSens = searchChanges(m, t, mkFile(m, t, [c1, c2]), { targets: [15] });
  assert.equal(rSens.targets[15].minimalSets[0].sensitivity[0].id, "a");
  // Early stop -> not found with coverage < 1 and maxOpenBoundPct
  const many = Array.from({ length: 7 }, (_, i) => ({
    id: `m${i}`, text: `m${i}`, optional: true, needs: [], excludes: [], touches: ["p0"],
    effects: [{ kind: "time" as const, target: "p0", forecast: { lo: 0.5, mid: 0.5, hi: 0.5, unit: "us", source: "s" } }], source: "s",
  }));
  const rCut = searchChanges(m, t, mkFile(m, t, many), { targets: [50], maxNodes: 15 });
  assert.equal(rCut.targets[50].verdict, "not found");
  assert.ok(rCut.targets[50].coverage > 0 && rCut.targets[50].coverage < 1);
  // CLI smoke test
  const dir = tmp("discover-2b-cli-");
  const mp = path.join(dir, "m.json"), tp = path.join(dir, "t.csv"), cp = path.join(dir, "c.json");
  fs.writeFileSync(mp, JSON.stringify(m));
  fs.writeFileSync(tp, "rows,accepted,text,p0\n2,2,t1,100\n");
  fs.writeFileSync(cp, JSON.stringify(mkFile(m, t, [c1, c2])));
  const bin = path.resolve(import.meta.dirname, "../bin/loom-pi");
  const out = execFileSync(bin, ["discover", "search", mp, tp, cp, "--target", "5,15", "--json"], { encoding: "utf-8" });
  const parsed = JSON.parse(out);
  assert.equal(parsed.targets["5"].verdict, "possible in the model");
  assert.equal(parsed.targets["15"].verdict, "possible in the model");
  const txt = execFileSync(bin, ["discover", "search", mp, tp, cp, "--target", "5,15"], { encoding: "utf-8" });
  assert.ok(txt.includes("possible in the model"));
});

test("13. general missing-class rule: no missing/predicted/unknown class may exclude (every class field in 2b)", () => {
  const m = mkModel([mkNode("q", "dev0", "gq"), mkNode("o", "dev0", "go")], [{ from: "q", to: "o", kind: "data", source: "ir" }], { dev0MemMiB: 150, dev0ResMiB: 100, stepUs: 100 });
  const t = mkCsv(["q", "o"], [[3, 2, "t1", 40, 60], [3, 2, "t1", 40, 60]]);
  const ahead: Change = { id: "ahead", text: "load ahead", optional: true, needs: [], excludes: [], touches: ["q", "o"], effects: [], uses: [{ resource: "bus0", node: "q", amount: 15, unit: "MiB" }, { resource: "bus0", node: "o", amount: -30, unit: "MiB" }], source: "s" };
  // (a) SharedResource.cachedUsClass (probe_2b matrix) + class propagation (proven vs conditional)
  for (const [cls, want] of [[undefined, "unlikely"], ["predicted", "unlikely"], ["unknown", "unlikely"], ["conditional", "excluded"], ["proven", "excluded"]] as const) {
    const bus: SharedResource = { id: "bus0", kind: "bus", device: "dev0", rate: 500e9, rateClass: "proven", cachedUs: { q: 40, o: 55 }, ...(cls ? { cachedUsClass: cls } : {}), baseUse: { q: 0, o: 30 * 1048576 }, k: { mid: 0, source: "s" }, source: "s" };
    const r = searchChanges(m, t, mkFile(m, t, [ahead], { resources: [bus] }), { targets: [10] });
    assert.equal(r.targets[10].verdict, want, `cachedUsClass=${String(cls)}`);
    assert.equal(r.changes[0].result[10].status, want, `alone cachedUsClass=${String(cls)}`);
  }
  const mandAhead: Change = { ...ahead, optional: false, effects: [{ kind: "steps", target: "*", forecast: { lo: 0, mid: 0, hi: 0, unit: "tok/step", source: "s" }, atMost: { value: 0, unit: "tok/step", class: "proven", source: "s" } }] };
  for (const cls of ["proven", "conditional"] as const) {
    const bus: SharedResource = { id: "bus0", kind: "bus", device: "dev0", rate: 500e9, rateClass: "proven", cachedUs: { q: 40, o: 55 }, cachedUsClass: cls, baseUse: { q: 0, o: 30 * 1048576 }, k: { mid: 0, source: "s" }, source: "s" };
    const r = searchChanges(m, t, mkFile(m, t, [mandAhead], { resources: [bus] }), { targets: [10] });
    assert.equal(r.targets[10].verdict, "excluded"); assert.equal(r.targets[10].class, cls, `cachedUsClass ${cls} propagates to cert`);
  }
  // (b) ResourceUse.cachedUsClass + open u.cachedUs > base does not falsely prune when r.cachedUs absent
  for (const [cls, want] of [[undefined, "unlikely"], ["predicted", "unlikely"], ["unknown", "unlikely"], ["conditional", "excluded"], ["proven", "excluded"]] as const) {
    const bus: SharedResource = { id: "bus0", kind: "bus", device: "dev0", rate: 500e9, rateClass: "proven", baseUse: { q: 0, o: 30 * 1048576 }, k: { mid: 0, source: "s" }, source: "s" };
    const cu: Change = { ...ahead, uses: [{ resource: "bus0", node: "q", amount: 15, unit: "MiB", cachedUs: 40, ...(cls ? { cachedUsClass: cls } : {}) }, { resource: "bus0", node: "o", amount: -30, unit: "MiB", cachedUs: 55, ...(cls ? { cachedUsClass: cls } : {}) }] };
    assert.equal(searchChanges(m, t, mkFile(m, t, [cu], { resources: [bus] }), { targets: [10] }).targets[10].verdict, want, `use.cachedUsClass=${String(cls)}`);
  }
  // (c) SharedResource.baseUseClass (bus & capacity) + (e) rateClass + (f) capacityClass + (g) overCapacity.class
  const off10: Change = { id: "off", text: "offload 10", optional: true, needs: [], excludes: [], touches: ["o"], effects: [], uses: [{ resource: "bus0", node: "o", amount: -10, unit: "MiB" }], source: "s" };
  const busBase = (extra: Partial<SharedResource>): SharedResource => ({ id: "bus0", kind: "bus", device: "dev0", rate: 500e9, rateClass: "proven", baseUse: { o: 30 * 1048576 }, baseUseClass: "proven", k: { mid: 0, source: "s" }, source: "s", ...extra });
  assert.equal(searchChanges(m, t, mkFile(m, t, [off10], { resources: [busBase({})] }), { targets: [30] }).targets[30].verdict, "excluded");
  assert.equal(searchChanges(m, t, mkFile(m, t, [off10], { resources: [busBase({ baseUseClass: undefined })] }), { targets: [30] }).targets[30].verdict, "unlikely", "missing baseUseClass on bus");
  assert.equal(searchChanges(m, t, mkFile(m, t, [off10], { resources: [busBase({ rateClass: undefined })] }), { targets: [30] }).targets[30].verdict, "unlikely", "missing rateClass on bus");
  const h1: Change = { id: "h1", text: "hold 10", optional: false, needs: [], excludes: [], touches: ["o"], effects: [{ kind: "time", target: "o", forecast: { lo: 30, mid: 30, hi: 30, unit: "us", source: "s" } }], uses: [{ resource: "c0", node: "o", amount: 10, unit: "MiB" }], source: "s" };
  const capRes = (extra: Partial<SharedResource>): SharedResource => ({ id: "c0", kind: "cache", capacity: 16, capacityUnit: "MiB", capacityClass: "proven", baseUse: { o: 12 * 1048576 }, baseUseClass: "proven", overCapacity: { mode: "infeasible" }, source: "s", ...extra });
  assert.equal(searchChanges(m, t, mkFile(m, t, [h1], { resources: [capRes({})] }), { targets: [10] }).targets[10].class, "proven");
  assert.equal(searchChanges(m, t, mkFile(m, t, [h1], { resources: [capRes({ baseUseClass: "conditional" })] }), { targets: [10] }).targets[10].class, "conditional");
  assert.equal(searchChanges(m, t, mkFile(m, t, [h1], { resources: [capRes({ baseUseClass: undefined })] }), { targets: [10] }).targets[10].verdict, "unlikely", "missing baseUseClass on cap");
  assert.equal(searchChanges(m, t, mkFile(m, t, [h1], { resources: [capRes({ capacityClass: undefined })] }), { targets: [10] }).targets[10].verdict, "unlikely", "missing capacityClass");
  const dispRes = (cls?: "proven"): SharedResource => ({ id: "c0", kind: "cache", capacity: 16, capacityUnit: "MiB", capacityClass: "proven", baseUse: { o: 12 * 1048576 }, baseUseClass: "proven", overCapacity: { mode: "displace", usPerUnit: 5 / 1048576, targetNode: "o", ...(cls ? { class: cls } : {}) }, source: "s" });
  const hDisp: Change = { ...h1, optional: true, effects: [{ kind: "time", target: "o", forecast: { lo: 30, mid: 30, hi: 30, unit: "us", source: "s" }, atMost: { value: 30, unit: "us", class: "proven", source: "s" } }] };
  assert.equal(searchChanges(m, t, mkFile(m, t, [hDisp], { resources: [dispRes("proven")] }), { targets: [10] }).targets[10].verdict, "excluded");
  assert.equal(searchChanges(m, t, mkFile(m, t, [hDisp], { resources: [dispRes(undefined)] }), { targets: [10] }).targets[10].verdict, "unlikely", "missing overCapacity.class must not inherit capacityClass");
  // (h-m) missing BoundSpec.class (time/bytes/memory/steps atMost, time/memory atLeastCost, jointLimit), BoundAssumption.class, ChangeCond.class, node.floor.level
  const noCls = <T extends object>(x: T) => x as T & { class: "proven" };
  const cAtMost: Change = { id: "cm", text: "cm", optional: true, needs: [], excludes: [], touches: ["o"], effects: [{ kind: "time", target: "o", forecast: { lo: 2, mid: 2, hi: 2, unit: "us", source: "s" }, atMost: noCls({ value: 2, unit: "us", source: "s" }) }], source: "s" };
  assert.equal(searchChanges(m, t, mkFile(m, t, [cAtMost]), { targets: [10] }).targets[10].verdict, "unlikely", "missing time atMost.class");
  const cAss: Change = { id: "ca", text: "ca", optional: true, needs: [], excludes: [], touches: ["o"], effects: [{ kind: "time", target: "o", forecast: { lo: 2, mid: 2, hi: 2, unit: "us", source: "s" }, atMost: { value: 2, unit: "us", class: "proven", source: "s", assumptions: [{ id: "a1", kind: "reads", on: ["o"] }] } }], source: "s" };
  assert.equal(searchChanges(m, t, mkFile(m, t, [cAss]), { targets: [10] }).targets[10].verdict, "unlikely", "missing BoundAssumption.class must not inherit atMost.class");
  const t30: Change["effects"][number] = { kind: "time", target: "o", forecast: { lo: 30, mid: 30, hi: 30, unit: "us", source: "s" } };
  const cMemCost = (cls?: "proven"): Change => ({ id: "mc", text: "mc", optional: false, needs: [], excludes: [], touches: ["o"], effects: [t30, { kind: "memory", target: "dev0", forecast: { lo: -100, mid: -100, hi: -100, unit: "MiB", source: "s" }, atLeastCost: cls ? { value: 100, unit: "MiB", class: cls, source: "s" } : noCls({ value: 100, unit: "MiB", source: "s" }) }], source: "s" });
  assert.equal(searchChanges(m, t, mkFile(m, t, [cMemCost("proven")]), { targets: [10] }).targets[10].verdict, "excluded");
  assert.equal(searchChanges(m, t, mkFile(m, t, [cMemCost(undefined)]), { targets: [10] }).targets[10].verdict, "unlikely", "missing memory atLeastCost.class");
  const cTimeCost: Change = { id: "tc", text: "tc", optional: false, needs: [], excludes: [], touches: ["q"], effects: [{ kind: "time", target: "q", forecast: { lo: -20, mid: -20, hi: -20, unit: "us", source: "s" }, atLeastCost: noCls({ value: 20, unit: "us", source: "s" }) }], source: "s" };
  const cGain: Change = { id: "cg", text: "cg", optional: true, needs: [], excludes: [], touches: ["o"], effects: [{ kind: "time", target: "o", forecast: { lo: 20, mid: 20, hi: 20, unit: "us", source: "s" }, atMost: { value: 20, unit: "us", class: "proven", source: "s" } }], source: "s" };
  assert.equal(searchChanges(m, t, mkFile(m, t, [cTimeCost, cGain]), { targets: [10] }).targets[10].verdict, "unlikely", "missing time atLeastCost.class");
  const cStep: Change = { id: "cs", text: "cs", optional: true, needs: [], excludes: [], touches: ["o"], effects: [{ kind: "steps", target: "*", forecast: { lo: 0.05, mid: 0.05, hi: 0.05, unit: "tok/step", source: "s" }, atMost: noCls({ value: 0.05, unit: "tok/step", source: "s" }) }], source: "s" };
  assert.equal(searchChanges(m, t, mkFile(m, t, [cStep]), { targets: [20] }).targets[20].verdict, "unlikely", "missing steps atMost.class");
  const j1: Change = { id: "j1", text: "j1", optional: true, needs: [], excludes: [], touches: ["o"], effects: [{ kind: "time", target: "o", forecast: { lo: 2, mid: 2, hi: 2, unit: "us", source: "s" } }], source: "s" };
  const j2: Change = { ...j1, id: "j2", text: "j2" };
  assert.equal(searchChanges(m, t, mkFile(m, t, [j1, j2], { jointLimits: [{ changes: ["j1", "j2"], target: "o", kind: "time", atMost: noCls({ value: 5, unit: "us", source: "s" }) }] }), { targets: [15] }).targets[15].verdict, "unlikely", "missing jointLimit.atMost.class");
  const cCond = (cls?: "proven" | "predicted"): Change => ({ id: "cc", text: "cc", optional: true, needs: [], excludes: [], touches: ["o"], conditions: [{ id: "cd1", text: "cd", class: cls as "proven", source: "s", holdsFor: ["*"], unmetByDefault: true }], effects: [{ kind: "time", target: "o", forecast: { lo: 5, mid: 5, hi: 5, unit: "us", source: "s" }, requiresCondition: "cd1" }], source: "s" });
  assert.equal(searchChanges(m, t, mkFile(m, t, [cCond("proven")]), { targets: [10] }).targets[10].verdict, "excluded");
  assert.equal(searchChanges(m, t, mkFile(m, t, [cCond(undefined)]), { targets: [10] }).targets[10].verdict, "unlikely", "missing ChangeCond.class");
  assert.equal(searchChanges(m, t, mkFile(m, t, [cCond("predicted")]), { targets: [10] }).targets[10].verdict, "unlikely", "predicted ChangeCond.class");
  const mFl = (lvl: Quantity["level"]) => mkModel([mkNode("q", "dev0", "gq", 38, lvl), mkNode("o", "dev0", "go", 58, lvl)], [{ from: "q", to: "o", kind: "data", source: "ir" }], { stepUs: 100 });
  const cUnb: Change = { id: "cu", text: "cu", optional: true, needs: [], excludes: [], touches: ["o"], effects: [{ kind: "time", target: "o", forecast: { lo: 2, mid: 2, hi: 2, unit: "us", source: "s" } }], source: "s" };
  assert.equal(searchChanges(mFl("proved"), t, mkFile(mFl("proved"), t, [cUnb]), { targets: [10] }).targets[10].verdict, "excluded");
  const mNoLvl = mFl("proved"); delete (mNoLvl.nodes[0].floor as { level?: unknown }).level; delete (mNoLvl.nodes[1].floor as { level?: unknown }).level;
  assert.equal(searchChanges(mNoLvl, t, mkFile(mNoLvl, t, [cUnb]), { targets: [10] }).targets[10].verdict, "unlikely", "missing floor.level");
  assert.equal(searchChanges(mFl("measured"), t, mkFile(mFl("measured"), t, [cUnb]), { targets: [10] }).targets[10].verdict, "unlikely", "measured floor.level");
  // bytes atMost missing class, memory atMost missing class, jointLimit steps missing class, ChangeCond violatedBy missing class
  const mB = mFl("proved"); mB.nodes[1].bytes = q(100, "MiB", "proved");
  const cByt: Change = { id: "cb", text: "cb", optional: true, needs: [], excludes: [], touches: ["o"], effects: [{ kind: "bytes", target: "o", forecast: { lo: 1, mid: 1, hi: 1, unit: "MiB", source: "s" }, atMost: noCls({ value: 1, unit: "MiB", source: "s" }) }, { kind: "time", target: "o", forecast: { lo: 2, mid: 2, hi: 2, unit: "us", source: "s" } }], source: "s" };
  assert.equal(searchChanges(mB, t, mkFile(mB, t, [cByt]), { targets: [10] }).targets[10].verdict, "unlikely", "missing bytes atMost.class");
  const cMF = (cls?: "proven"): Change => ({ id: "mf", text: "mf", optional: true, needs: [], excludes: [], touches: ["o"], effects: [{ kind: "memory", target: "dev0", forecast: { lo: 10, mid: 10, hi: 10, unit: "MiB", source: "s" }, atMost: cls ? { value: 10, unit: "MiB", class: cls, source: "s" } : noCls({ value: 10, unit: "MiB", source: "s" }) }], source: "s" });
  const cMC2: Change = { id: "mc2", text: "mc2", optional: false, needs: [], excludes: [], touches: ["o"], effects: [t30, { kind: "memory", target: "dev0", forecast: { lo: -100, mid: -100, hi: -100, unit: "MiB", source: "s" }, atLeastCost: { value: 100, unit: "MiB", class: "proven", source: "s" } }], source: "s" };
  assert.equal(searchChanges(m, t, mkFile(m, t, [cMC2, cMF("proven")]), { targets: [10] }).targets[10].verdict, "excluded");
  assert.equal(searchChanges(m, t, mkFile(m, t, [cMC2, cMF(undefined)]), { targets: [10] }).targets[10].verdict, "unlikely", "missing memory atMost.class");
  const js1: Change = { id: "js1", text: "js1", optional: true, needs: [], excludes: [], touches: ["o"], effects: [{ kind: "steps", target: "*", forecast: { lo: 0.05, mid: 0.05, hi: 0.05, unit: "tok/step", source: "s" } }], source: "s" };
  const js2: Change = { ...js1, id: "js2", text: "js2" };
  assert.equal(searchChanges(m, t, mkFile(m, t, [js1, js2], { jointLimits: [{ changes: ["js1", "js2"], target: "*", kind: "steps", atMost: noCls({ value: 0.1, unit: "tok/step", source: "s" }) }] }), { targets: [20] }).targets[20].verdict, "unlikely", "missing jointLimit steps atMost.class");
  const cViol = (cls?: "proven"): Change => ({ id: "cv", text: "cv", optional: false, needs: [], excludes: [], touches: ["o"], conditions: [{ id: "v1", text: "v", class: cls as "proven", source: "s", holdsFor: ["*"], violatedBy: ["hog"] }], effects: [{ kind: "time", target: "o", forecast: { lo: 5, mid: 5, hi: 5, unit: "us", source: "s" } }], source: "s" });
  const hogM: Change = { id: "hog", text: "hog", optional: false, needs: [], excludes: [], touches: ["o"], effects: [], source: "s" };
  assert.equal(searchChanges(m, t, mkFile(m, t, [cViol("proven"), hogM]), { targets: [10] }).targets[10].verdict, "excluded");
  assert.equal(searchChanges(m, t, mkFile(m, t, [cViol(undefined), hogM]), { targets: [10] }).targets[10].verdict, "unlikely", "missing violatedBy ChangeCond.class");
});

test("14. exclusion certificates hold against the best case (hi) across 200 seeded random problems", () => {
  const rng = mkPrng(5), pickCls = () => ([undefined, "predicted", "conditional", "proven"] as const)[Math.floor(rng() * 4)];
  let total = 0, wrong = 0;
  for (let g = 0; g < 200; g++) {
    const nNodes = 2 + Math.floor(rng() * 3), nodes: ModelNode[] = [], edges: ModelEdge[] = [];
    for (let i = 0; i < nNodes; i++) nodes.push(mkNode(`n${i}`, i === nNodes - 1 && nNodes > 2 ? "dev1" : "dev0", `g${i}`));
    for (let i = 0; i < nNodes - 1; i++) edges.push({ from: i + 1 === nNodes - 1 && nNodes > 2 ? "n0" : `n${i}`, to: `n${i + 1}`, kind: "data", source: "r" });
    const nSteps = 2 + Math.floor(rng() * 2), cols = nodes.map((n) => n.id), rows: Array<Array<string | number>> = [];
    for (let s = 0; s < nSteps; s++) rows.push([2, 2, "t1", ...nodes.map(() => Math.round(40 + rng() * 80))]);
    const freeMem = Math.round(20 + rng() * 80), m = mkModel(nodes, edges, { dev0MemMiB: 100 + freeMem, dev0ResMiB: 100, stepUs: 200, dev1: nNodes > 2 }), t = mkCsv(cols, rows);
    const useBus = rng() < 0.6, cc = pickCls(), bc = pickCls();
    const resources: SharedResource[] = useBus ? [{ id: "bus0", kind: "bus", device: "dev0", rate: 500e9, rateClass: "proven", cachedUs: { n0: 25 }, ...(cc ? { cachedUsClass: cc } : {}), baseUse: { n0: 20 * 1048576 }, ...(bc ? { baseUseClass: bc } : {}), k: { mid: rng() < 0.5 ? 0 : 0.15, source: "mb" }, source: "mb" }] : [];
    const nCh = 4 + Math.floor(rng() * 5), changes: Change[] = [];
    for (let i = 0; i < nCh; i++) {
      const id = `c${i}`, tgt = `n${Math.floor(rng() * nNodes)}`, optional = !(i === 0 && rng() < 0.25), effects: Change["effects"] = [];
      const delta = Math.round((rng() * 34 - 8) * 10) / 10, bounded = rng() < 0.65, when = i > 0 && rng() < 0.2 ? { allOf: [`c${Math.floor(rng() * i)}`] } : undefined;
      effects.push({ kind: "time", target: tgt, forecast: { lo: delta - 1, mid: delta, hi: delta + 1, unit: "us", source: "r" }, ...(bounded && delta >= 0 ? { atMost: { value: delta + 2, unit: "us", class: rng() < 0.5 ? "proven" : "conditional", source: "r" } } : {}), ...(bounded && delta < 0 ? { atLeastCost: { value: Math.max(0, -delta - 1), unit: "us", class: "proven", source: "r" } } : {}), when });
      if (rng() < 0.25) { const mb = Math.round(rng() * 80 - 40); effects.push({ kind: "memory", target: "dev0", forecast: { lo: mb, mid: mb, hi: mb, unit: "MiB", source: "r" }, ...(mb > 0 ? { atMost: { value: mb, unit: "MiB", class: "proven", source: "r" } } : {}), ...(mb < 0 ? { atLeastCost: { value: -mb, unit: "MiB", class: "proven", source: "r" } } : {}) }); }
      const uc = pickCls(), uses = useBus && rng() < 0.35 ? [{ resource: "bus0", node: "n0", amount: Math.round(rng() * 14 - 7), unit: "MiB", ...(rng() < 0.3 ? { cachedUs: Math.round(20 + rng() * 30), ...(uc ? { cachedUsClass: uc } : {}) } : {}) }] : undefined;
      changes.push({ id, text: id, optional, needs: i > 0 && rng() < 0.15 ? [`c${Math.floor(rng() * i)}`] : [], excludes: [], touches: [tgt], effects, uses, source: "r" });
    }
    if (nCh >= 2 && rng() < 0.3) { changes[0].excludes.push("c1"); changes[1].excludes.push("c0"); }
    const file = mkFile(m, t, changes, { resources }), target = [5, 10, 15][g % 3];
    const rep = searchChanges(m, t, file, { targets: [target] }), ctx = prepModel(m, t), hits: Set<string>[] = [];
    for (let mask = 0; mask < (1 << nCh); mask++) { const sel = new Set(changes.filter((_, i) => mask & (1 << i)).map((c) => c.id)); const ev = evalSet(ctx, file, sel, "hi"); if (ev.feasible && ev.gainPct >= target + 1e-6) hits.push(sel); }
    for (const c of rep.targets[target].certificates) { total++; if (hits.some((h) => c.node.used.every((u) => h.has(u)) && c.node.excluded.every((x) => !h.has(x)))) wrong++; }
  }
  assert.ok(total > 500, `expected >500 certificates, got ${total}`);
  assert.equal(wrong, 0, `${wrong} wrong exclusion certificates against hi best case`);
});

test("15. fastPerStepUs and fast evalSet match replay() to <= 1e-6 us across 300 random DAGs", () => {
  const rng = mkPrng(314159);
  let maxDiffUs = 0, checks = 0;
  for (let g = 0; g < 300; g++) {
    const N = 1 + Math.floor(rng() * 18), S = 1 + Math.floor(rng() * 8), twoDevs = N >= 3 && rng() < 0.5;
    const nodes: ModelNode[] = [], edges: ModelEdge[] = [];
    for (let i = 0; i < N; i++) nodes.push(mkNode(`n${i}`, twoDevs && rng() < 0.4 ? "dev1" : "dev0", `g${i % 4}`));
    const edgeP = [0.0, 0.25, 0.5, 0.85][g % 4];
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
      if (rng() < edgeP) edges.push({ from: `n${i}`, to: `n${j}`, kind: rng() < 0.7 ? "data" : "order", source: "r", ...(rng() < 0.15 ? { profilerOnly: true } : {}) });
    }
    const cols = nodes.map((n) => n.id), rows: Array<Array<string | number>> = [];
    for (let s = 0; s < S; s++) rows.push([1 + Math.floor(rng() * 4), 1 + Math.floor(rng() * 4), s % 2 ? "t2" : "t1", ...nodes.map(() => rng() < 0.12 ? 0 : Math.round(rng() * 50000) / 100)]);
    const m = mkModel(nodes, edges, { stepUs: 1000, dev1: twoDevs });
    for (const d of m.devices) d.exclusive = false;
    const t = mkCsv(cols, rows), ctx = prepModel(m, t);
    const fBase = fastPerStepUs(ctx), rBase = replay(m, t).perStepUs;
    for (let s = 0; s < S; s++) { const d = Math.abs(fBase[s] - rBase[s]); if (d > maxDiffUs) maxDiffUs = d; assert.ok(d <= 1e-6, `graph ${g} base step ${s}: diff ${d}`); checks++; }
    const modDurs: ArrayLike<number>[] = ctx.baseDurs.slice(), nodeTimes: Record<string, number[]> = {};
    const nMod = 1 + Math.floor(rng() * Math.min(N, 6));
    for (let k = 0; k < nMod; k++) {
      const idx = Math.floor(rng() * N), arr = new Float64Array(S);
      for (let s = 0; s < S; s++) arr[s] = rng() < 0.15 ? 0 : Math.round(rng() * 60000) / 100;
      modDurs[idx] = arr; nodeTimes[nodes[idx].id] = Array.from(arr);
    }
    const fMod = fastPerStepUs(ctx, modDurs), rMod = replay(m, t, { nodeTimes }).perStepUs;
    for (let s = 0; s < S; s++) { const d = Math.abs(fMod[s] - rMod[s]); if (d > maxDiffUs) maxDiffUs = d; assert.ok(d <= 1e-6, `graph ${g} mod step ${s}: diff ${d}`); checks++; }
    if (g % 10 === 0) {
      const res: SharedResource[] = [{ id: "bus0", kind: "bus", device: "dev0", rate: 500e9, cachedUs: { n0: 15 }, baseUse: { n0: 10 * 1048576 }, k: { mid: 0.2, source: "mb" }, source: "mb" }];
      const c0: Change = { id: "c0", text: "c0", optional: true, needs: [], excludes: [], touches: ["n0"], effects: [{ kind: "time", target: "n0", forecast: { lo: 5, mid: 10, hi: 20, unit: "us", source: "r" } }, { kind: "steps", target: "t1", forecast: { lo: 0.9, mid: 0.95, hi: 0.98, unit: "share", source: "r" } }], uses: [{ resource: "bus0", node: "n0", amount: 5, unit: "MiB" }], source: "r" };
      const file = mkFile(m, t, [c0], { resources: res });
      for (const q of ["lo", "mid", "hi"] as const) {
        const ref = evalSet(ctx, file, new Set(["c0"]), q), fast = evalSet(ctx, file, new Set(["c0"]), q, { fast: true });
        assert.equal(fast.feasible, ref.feasible);
        assert.ok(Math.abs(fast.totalUs - ref.totalUs) <= 1e-6, `graph ${g} evalSet ${q} totalUs diff`);
        assert.ok(Math.abs(fast.stepMs - ref.stepMs) <= 1e-6, `graph ${g} evalSet ${q} stepMs diff`);
        assert.ok(Math.abs(fast.gainPct - ref.gainPct) <= 1e-6, `graph ${g} evalSet ${q} gainPct diff`);
      }
    }
  }
  assert.ok(checks >= 600, `expected >=600 step checks across 300 graphs, got ${checks}`);
  assert.ok(maxDiffUs <= 1e-6, `maxDiffUs=${maxDiffUs} > 1e-6`);
});

test("16. checkChanges rejects unknown change IDs in when, needs, excludes, and violatedBy", () => {
  const m = mkModel([mkNode("p0", "dev0", "g0")], [], { stepUs: 100 });
  const t = mkCsv(["p0"], [[2, 2, "t1", 100]]);
  const base: Change = { id: "a", text: "a", optional: true, needs: [], excludes: [], touches: ["p0"], effects: [], source: "s" };
  const badCases: Array<[string, Change]> = [
    ["ghost_all", { ...base, id: "b", effects: [{ kind: "time", target: "p0", forecast: { lo: 1, mid: 1, hi: 1, unit: "us", source: "s" }, when: { allOf: ["ghost_all"] } }] }],
    ["ghost_none", { ...base, id: "b", effects: [{ kind: "time", target: "p0", forecast: { lo: 1, mid: 1, hi: 1, unit: "us", source: "s" }, when: { noneOf: ["ghost_none"] } }] }],
    ["ghost_viol", { ...base, id: "b", conditions: [{ id: "cd1", text: "c", class: "predicted", source: "s", holdsFor: ["*"], violatedBy: ["ghost_viol"] }] }],
    ["ghost_need", { ...base, id: "b", needs: ["ghost_need"] }],
    ["ghost_excl", { ...base, id: "b", excludes: ["ghost_excl"] }],
  ];
  for (const [missingId, bad] of badCases) {
    const chk = checkChanges(m, t, mkFile(m, t, [base, bad]));
    assert.equal(chk.ok, false, `expected error for unknown id ${missingId}`);
    assert.ok(chk.errors.some((e) => e.includes(missingId)), `expected error naming ${missingId}, got: ${chk.errors.join("; ")}`);
  }
  const good: Change = {
    ...base, id: "b", needs: ["a"],
    conditions: [{ id: "cd1", text: "c", class: "predicted", source: "s", holdsFor: ["*"], violatedBy: ["a"] }],
    effects: [{ kind: "time", target: "p0", forecast: { lo: 1, mid: 1, hi: 1, unit: "us", source: "s" }, when: { allOf: ["a"] } }],
  };
  assert.equal(checkChanges(m, t, mkFile(m, t, [base, good])).ok, true);
});

test("17. unstated bus-window vs time/order modifier auto-adds unknown condition (permanent halved-window case)", () => {
  const m = mkModel(
    [mkNode("prep", "dev0", "g_prep"), mkNode("win", "dev0", "g_win"), mkNode("work", "dev0", "g_work")],
    [{ from: "prep", to: "win", kind: "order", id: "e_pw", source: "ir" }, { from: "win", to: "work", kind: "data", source: "ir" }],
    { stepUs: 120 },
  );
  m.devices[0].exclusive = false;
  const t = mkCsv(["prep", "win", "work"], [[2, 2, "t1", 20, 40, 60]]);
  const bus: SharedResource = { id: "bus0", kind: "bus", device: "dev0", rate: 500e9, cachedUs: { win: 40 }, baseUse: { win: 0 }, k: { mid: 0.1, source: "mb" }, source: "mb" };
  // Permanent case: mandatory change halves `win`, optional loader still counts on the whole `win` without naming it.
  const halfWin: Change = {
    id: "mand_half_win", text: "halves win", optional: false, needs: [], excludes: [], touches: ["win"],
    effects: [{ kind: "time", target: "win", forecast: { lo: 20, mid: 20, hi: 20, unit: "us", source: "s" } }], source: "s",
  };
  const optLoad: Change = {
    id: "opt_whole_load", text: "loads during win", optional: true, needs: [], excludes: [], touches: ["win", "work"],
    uses: [{ resource: "bus0", node: "win", amount: 12, unit: "MiB" }],
    effects: [{ kind: "time", target: "work", forecast: { lo: 15, mid: 15, hi: 15, unit: "us", source: "s" } }], source: "s",
  };
  const f1 = mkFile(m, t, [halfWin, optLoad], { resources: [bus] });
  assert.equal(checkChanges(m, t, f1).ok, true, "auto-condition does not reject file");
  const ctx = prepModel(m, t);
  const onlyMand = evalSet(ctx, f1, new Set(["mand_half_win"]), "mid");
  assert.equal(onlyMand.activeConditions.length, 0);
  const both = evalSet(ctx, f1, new Set(["mand_half_win", "opt_whole_load"]), "mid");
  const autoC = both.activeConditions.find((c) => c.class === "unknown" && c.text === "not stated how opt_whole_load and mand_half_win go together");
  assert.ok(autoC && autoC.status === "active", `expected auto unknown condition, got ${JSON.stringify(both.activeConditions)}`);
  const rep = searchChanges(m, t, f1, { targets: [10] });
  assert.equal(rep.targets[10].verdict, "possible in the model");
  for (const ms of rep.targets[10].minimalSets) {
    if (ms.ids.includes("mand_half_win") && ms.ids.includes("opt_whole_load")) {
      assert.ok(ms.conditions.some((c) => c.class === "unknown" && c.text === "not stated how opt_whole_load and mand_half_win go together"));
    }
  }
  // Naming the other in `when` or a condition clears the auto unknown condition.
  const optNamedWhen: Change = { ...optLoad, effects: [{ ...optLoad.effects[0], when: { allOf: ["mand_half_win"] } }] };
  assert.equal(evalSet(ctx, mkFile(m, t, [halfWin, optNamedWhen], { resources: [bus] }), new Set(["mand_half_win", "opt_whole_load"]), "mid").activeConditions.length, 0);
  const optNamedCond: Change = { ...optLoad, conditions: [{ id: "cal", text: "calibrated on half win", class: "conditional", source: "s", holdsFor: ["*"], satisfiedBy: ["mand_half_win"] }] };
  assert.equal(evalSet(ctx, mkFile(m, t, [halfWin, optNamedCond], { resources: [bus] }), new Set(["mand_half_win", "opt_whole_load"]), "mid").activeConditions.filter((c) => c.class === "unknown").length, 0);
  // Active optional change altering `win`'s order via dropEdges also triggers the auto unknown condition.
  const reorder: Change = { id: "opt_reorder", text: "drops prep->win", optional: true, needs: [], excludes: [], touches: ["win"], dropEdges: ["e_pw"], effects: [], source: "s" };
  const fOrd = mkFile(m, t, [optLoad, reorder], { resources: [bus] });
  assert.equal(evalSet(ctx, fOrd, new Set(["opt_whole_load"]), "mid").activeConditions.length, 0);
  const bothOrd = evalSet(ctx, fOrd, new Set(["opt_whole_load", "opt_reorder"]), "mid");
  assert.ok(bothOrd.activeConditions.some((c) => c.class === "unknown" && c.text === "not stated how opt_whole_load and opt_reorder go together"));
});

test("18. scoped order-kept break keeps unrelated order edges and stays sound across 220 random graphs", () => {
  // Deterministic: two order edges e_ab (a->b) and e_cd (c->d). Breaking only a->b saves 10/120 (+9.1%), NOT +20%.
  const m = mkModel(
    [mkNode("a", "dev0", "ga"), mkNode("b", "dev1", "gb"), mkNode("c", "dev0", "gc"), mkNode("d", "dev1", "gd")],
    [
      { id: "e_ab", from: "a", to: "b", kind: "order", source: "ir" },
      { from: "b", to: "c", kind: "data", source: "ir" },
      { id: "e_cd", from: "c", to: "d", kind: "order", source: "ir" },
    ],
    { stepUs: 120, dev1: true },
  );
  m.devices[0].exclusive = false; m.devices[1].exclusive = false;
  const t = mkCsv(["a", "b", "c", "d"], [[2, 2, "t1", 10, 10, 50, 50]]);
  const brkScoped: Change = {
    id: "brk_ab", text: "break a->b only", optional: false, needs: [], excludes: [], touches: ["a", "b"],
    breaks: [{ kind: "order-kept", on: ["a->b"] }], dropEdges: ["e_ab"], effects: [], source: "s",
  };
  const rScoped = searchChanges(m, t, mkFile(m, t, [brkScoped]), { targets: [20] });
  assert.equal(rScoped.targets[20].verdict, "excluded", "scoped order-kept break on a->b must keep e_cd and exclude +20%");
  const brkAll: Change = { ...brkScoped, id: "brk_all", breaks: [{ kind: "order-kept", on: ["*"] }] };
  const rAll = searchChanges(m, t, mkFile(m, t, [brkAll]), { targets: [20] });
  assert.equal(rAll.targets[20].verdict, "unlikely", "wildcard order-kept break may drop all order edges");

  // Brute-force + hi-certificate soundness across 220 seeded random graphs with order edges and scoped order-kept breaks.
  const rng = mkPrng(9876543);
  let totalCerts = 0, wrongCerts = 0, totalPruned = 0;
  for (let g = 0; g < 220; g++) {
    const nNodes = 3 + Math.floor(rng() * 3), nodes: ModelNode[] = [], edges: ModelEdge[] = [], ordEdges: ModelEdge[] = [];
    for (let i = 0; i < nNodes; i++) nodes.push(mkNode(`n${i}`, i % 2 ? "dev1" : "dev0", `g${i}`));
    for (let i = 0; i < nNodes - 1; i++) {
      const kind: ModelEdge["kind"] = rng() < 0.65 ? "order" : "data";
      const e: ModelEdge = { id: `e${i}`, from: `n${i}`, to: `n${i + 1}`, kind, source: "r" };
      edges.push(e);
      if (kind === "order") ordEdges.push(e);
    }
    if (!ordEdges.length) { const e: ModelEdge = { id: "eo0", from: "n0", to: "n1", kind: "order", source: "r" }; edges[0] = e; ordEdges.push(e); }
    const rows: Array<Array<string | number>> = [];
    for (let s = 0; s < 2; s++) rows.push([2, 2, "t1", ...nodes.map(() => Math.round(30 + rng() * 70))]);
    const mR = mkModel(nodes, edges, { stepUs: 250, dev1: true });
    if (rng() < 0.5) { mR.devices[0].exclusive = false; mR.devices[1].exclusive = false; }
    const tR = mkCsv(nodes.map((n) => n.id), rows), nCh = 4 + Math.floor(rng() * 3), changes: Change[] = [];
    for (let i = 0; i < nCh; i++) {
      const id = `c${i}`, tgt = `n${Math.floor(rng() * nNodes)}`, optional = !(i === 0 && rng() < 0.3);
      const delta = Math.round((rng() * 26 - 4) * 10) / 10, bounded = rng() < 0.7;
      const effects: Change["effects"] = [{
        kind: "time", target: tgt, forecast: { lo: delta - 1, mid: delta, hi: delta + 1, unit: "us", source: "r" },
        ...(bounded && delta >= 0 ? { atMost: { value: delta + 2, unit: "us", class: rng() < 0.5 ? "proven" : "conditional", source: "r" } } : {}),
        ...(bounded && delta < 0 ? { atLeastCost: { value: Math.max(0, -delta - 1), unit: "us", class: "proven", source: "r" } } : {}),
      }];
      let breaks: Change["breaks"], dropEdges: Change["dropEdges"];
      if (rng() < 0.45) {
        const pick = ordEdges[Math.floor(rng() * ordEdges.length)], mode = Math.floor(rng() * 4);
        const on = mode === 0 ? [`${pick.from}->${pick.to}`] : mode === 1 ? [pick.id!] : mode === 2 ? [pick.from] : ["*"];
        breaks = [{ kind: "order-kept", on }];
        if (rng() < 0.75) dropEdges = [mode === 1 ? pick.id! : { from: pick.from, to: pick.to, kind: "order" }];
      }
      changes.push({ id, text: id, optional, needs: [], excludes: [], touches: [tgt], effects, breaks, dropEdges, source: "r" });
    }
    const file = mkFile(mR, tR, changes), target = [5, 10, 15, 25][g % 4];
    const oracle = bruteMinimalSets(mR, tR, file, target);
    const rep = searchChanges(mR, tR, file, { targets: [target] });
    const got = rep.targets[target].minimalSets.map((s) => [...s.ids].sort()).sort((a, b) => a.length - b.length || a.join(",").localeCompare(b.join(",")));
    assert.deepEqual(got, oracle, `order-break graph ${g} target +${target}% mismatch`);
    totalPruned += rep.targets[target].nodesPruned;
    const ctxR = prepModel(mR, tR), hiHits: Set<string>[] = [];
    for (let mask = 0; mask < (1 << nCh); mask++) {
      const sel = new Set(changes.filter((_, i) => mask & (1 << i)).map((c) => c.id));
      const ev = evalSet(ctxR, file, sel, "hi");
      if (ev.feasible && ev.gainPct >= target + 1e-6) hiHits.push(sel);
    }
    for (const c of rep.targets[target].certificates) {
      totalCerts++;
      if (hiHits.some((h) => c.node.used.every((u) => h.has(u)) && c.node.excluded.every((x) => !h.has(x)))) wrongCerts++;
    }
  }
  assert.ok(totalPruned > 40, `expected active pruning with scoped order-kept breaks, got ${totalPruned}`);
  assert.ok(totalCerts > 100, `expected >100 certificates, got ${totalCerts}`);
  assert.equal(wrongCerts, 0, `${wrongCerts} wrong exclusion certificates with scoped order-kept breaks`);
});

test("19. an enabler with no gain of its own is credited with what it opens, through a chain of needs and through a condition", () => {
  const m = mkModel([mkNode("a", "dev0", "g0"), mkNode("b", "dev0", "g1")], [{ from: "a", to: "b", kind: "data", source: "ir" }]);
  const t = mkCsv(["a", "b"], [[2, 2, "t1", 500, 500]]);
  const ch = (id: string, needs: string[], effects: Change["effects"] = [], extra: Partial<Change> = {}): Change => ({ id, text: id, optional: true, needs, excludes: [], touches: ["a"], effects, source: "s", ...extra });
  const save60: Change["effects"][number] = { kind: "time", target: "a", forecast: { lo: 60, mid: 60, hi: 60, unit: "us", source: "s" } };
  const rep = searchChanges(m, t, mkFile(m, t, [ch("base", []), ch("mid", ["base"]), ch("user", ["mid"], [save60])]), { targets: [5, 20] });
  const by = (id: string) => rep.changes.find((c) => c.id === id)!;
  const gain = (1000 / 940 - 1) * 100;
  assert.deepEqual(by("base").worth.opensWayFor[5], ["mid", "user"]);
  assert.deepEqual(by("mid").worth.opensWayFor[5], ["user"]);
  assert.deepEqual(by("user").worth.opensWayFor[5], [], "a user does not open the way for what it needs");
  // Also with no target reached (+20%): what rests on it, and what that is worth together.
  assert.deepEqual(by("base").worth.enables.map((e) => [e.id, Number(e.gainPct!.toFixed(2))]), [["mid", 0], ["user", Number(gain.toFixed(2))]]);
  assert.deepEqual(by("user").worth.enables, []);
  const line = formatSearchReport(rep).split("\n").find((l) => l.trim().startsWith("base:"))!;
  assert.match(line, /opens mid,user, enables mid, user \(\+6\.38% together\)$/);

  // A condition that an effect waits for links the same way, whichever side declares it.
  const cond = (extra: Partial<Change>) => ch("user", [], [{ ...save60, requiresCondition: "ready" }], extra);
  for (const pair of [
    [ch("prep", [], [], { enablesConditions: ["ready"] }), cond({})],
    [ch("prep", []), cond({ conditions: [{ id: "ready", text: "prepared", class: "predicted", source: "s", holdsFor: ["*"], unmetByDefault: true, satisfiedBy: ["prep"] }] })],
  ]) {
    const r = searchChanges(m, t, mkFile(m, t, pair), { targets: [5] });
    const prep = r.changes.find((c) => c.id === "prep")!, user = r.changes.find((c) => c.id === "user")!;
    assert.deepEqual([prep.worth.opensWayFor[5], prep.worth.enables.map((e) => e.id), user.worth.opensWayFor[5]], [["user"], ["user"], []]);
  }
});

test("20. two changes saving time on one part are added only when they say they add up; else counted once and flagged", () => {
  const m = mkModel([mkNode("a", "dev0", "g0", 400), mkNode("b", "dev0", "g1")], [{ from: "a", to: "b", kind: "data", source: "ir" }]);
  const t = mkCsv(["a", "b"], [[2, 2, "t1", 500, 500], [2, 2, "t2", 500, 500]]);
  const save = (id: string, us: number, extra: Partial<Change> = {}, where?: { text: string }): Change => ({ id, text: id, optional: true, needs: [], excludes: [], touches: ["a"], effects: [{ kind: "time", target: "a", forecast: { lo: us, mid: us, hi: us, unit: "us", source: "s" }, where }], source: "s", ...extra });
  const run = (changes: Change[]) => evalSet(prepModel(m, t), mkFile(m, t, changes), new Set(changes.map((c) => c.id)), "mid");
  const pct = (us: number) => (1000 / (1000 - us) - 1) * 100;
  const near = (got: number, want: number) => assert.ok(Math.abs(got - want) < 1e-9, `${got} != ${want}`);
  const twice = run([save("x", 300), save("y", 300)]);
  near(twice.gainPct, pct(300));
  assert.deepEqual(twice.activeConditions.map((c) => [c.id, c.class, c.status]), [["overlap:x:y", "unknown", "active"]]);
  // The larger one counts; a cost still adds to it.
  near(run([save("x", 300), save("y", 100)]).gainPct, pct(300));
  near(run([save("x", 300), save("y", 100), save("cost", -20)]).gainPct, pct(280));
  // Said to add up (addsTo, needs): added, and still never more than the part has.
  for (const said of [run([save("x", 300), save("y", 300, { addsTo: ["x"] })]), run([save("x", 300, { needs: ["y"] }), save("y", 300)])]) {
    near(said.gainPct, pct(500));
    assert.equal(said.activeConditions.length, 0);
  }
  // x and y say so, z does not: the larger of x+y and z.
  near(run([save("x", 100), save("y", 100, { needs: ["x"] }), save("z", 150)]).gainPct, pct(200));
  near(run([save("x", 100), save("y", 100, { needs: ["x"] }), save("z", 250)]).gainPct, pct(250));
  // Savings on different steps claim nothing twice.
  assert.equal(run([save("x", 300, {}, { text: "t1" }), save("y", 300, {}, { text: "t2" })]).activeConditions.length, 0);

  // With no floor to rule it out, +50% is only unlikely: the pair reaches what one of them does.
  const open = mkModel([mkNode("a", "dev0", "g0"), mkNode("b", "dev0", "g1")], m.edges);
  const rep = searchChanges(open, t, mkFile(open, t, [save("x", 300), save("y", 300)]), { targets: [50] });
  assert.equal(rep.targets[50].verdict, "unlikely");
  near(rep.targets[50].bestSet!.gainPct.mid, pct(300));
  assert.deepEqual(rep.changes.map((c) => c.worth.overlaps), [["y"], ["x"]]);
  assert.match(formatSearchReport(rep), /x: .*may save the same as y \(counted once\)/);

  // A reference that rests on mandatory changes counted once is not certain: nothing is excluded against it.
  const opt = save("opt", 10, { touches: ["b"] });
  opt.effects[0] = { ...opt.effects[0], target: "b", atMost: { value: 10, unit: "us", class: "proven", source: "s" } };
  const verdict = (second: Partial<Change>) => searchChanges(m, t, mkFile(m, t, [save("p", 100, { optional: false }), save("q", 100, { optional: false, ...second }), opt]), { targets: [5], fromMandatory: true }).targets[5].verdict;
  assert.equal(verdict({ needs: ["p"] }), "excluded");
  assert.equal(verdict({}), "unlikely");
});

test("21. a change may remove a sync edge only by declaring it and what it breaks; the result is conditional, never proven", () => {
  const m = mkModel([mkNode("a", "dev0", "g0"), mkNode("b", "dev1", "g1")], [{ id: "s_ab", from: "a", to: "b", kind: "sync", source: "ir" }], { dev1: true });
  const t = mkCsv(["a", "b"], [[2, 2, "t1", 500, 500]]);
  const unsync: Change = { id: "unsync", text: "no wait", optional: true, needs: [], excludes: [], touches: ["a", "b"], effects: [], dropEdges: [{ from: "a", to: "b", kind: "sync" }], breaks: [{ kind: "order-kept", on: ["s_ab"] }], source: "s" };
  const ev = evalSet(prepModel(m, t), mkFile(m, t, [unsync]), new Set(["unsync"]), "mid");
  assert.ok(Math.abs(ev.gainPct - 100) < 1e-9, `${ev.gainPct}`);
  assert.deepEqual(ev.activeConditions.map((c) => [c.id, c.class]), [["sync:a->b", "conditional"]]);
  const rep = searchChanges(m, t, mkFile(m, t, [unsync]), { targets: [50, 150] });
  assert.equal(rep.targets[50].verdict, "possible in the model");
  assert.equal(rep.targets[50].class, "predicted");
  assert.equal(rep.targets[150].verdict, "excluded");
  assert.ok([rep.targets[150], ...rep.targets[150].certificates].every((c) => c.class !== "proven"));
  assert.match(rep.changes[0].result[50].text, /reaches \+50% alone .*, conditional on removing sync a->b$/);
  assert.match(formatSearchReport(rep), /set \[unsync\]:.*unsync removes the synchronization a->b: holds only if order-kept there can be broken/);

  // Anything less than the declaration is refused: no assumption named, another one, a wildcard, or a reference that does not say sync.
  const refused: Array<Partial<Change>> = [{ breaks: [] }, { breaks: [{ kind: "time-kept", on: ["s_ab"] }] }, { breaks: [{ kind: "order-kept", on: ["*"] }] }, { dropEdges: ["s_ab"] }, { dropEdges: [{ from: "a", to: "b" }] }];
  for (const less of refused) assert.throws(() => searchChanges(m, t, mkFile(m, t, [{ ...unsync, ...less }]), { targets: [50] }), /cannot drop sync edge/, JSON.stringify(less));
});

test("22. traffic that no modelled resource carries is not modelled: unknown, not no gain", () => {
  const m = mkModel([mkNode("a", "dev0", "g0"), mkNode("b", "dev0", "g1")], [{ from: "a", to: "b", kind: "data", source: "ir" }]);
  const t = mkCsv(["a", "b"], [[2, 2, "t1", 500, 500]]);
  const bytes = (target: string): Change["effects"][number] => ({ kind: "bytes", target, forecast: { lo: 500, mid: 500, hi: 500, unit: "MB", source: "s" } });
  const less: Change = { id: "less", text: "fewer bytes", optional: true, needs: [], excludes: [], touches: ["a"], effects: [bytes("a")], source: "s" };
  const rep = searchChanges(m, t, mkFile(m, t, [less]), { targets: [5, 150] });
  assert.deepEqual([rep.changes[0].result[5].status, rep.changes[0].result[5].class, rep.changes[0].result[5].maxGainPct], ["unknown", "unknown", null]);
  assert.equal(rep.changes[0].worth.aloneGainPct, null);
  assert.deepEqual(rep.changes[0].worth.notModelled, ["a"]);
  assert.match(rep.targets[5].reason, /traffic of less is not modelled$/);
  assert.deepEqual(rep.targets[5].certificates.map((c) => c.node.excluded), [["less"]], "only the set without it is ruled out: its part's time is not held against it");
  assert.equal(rep.targets[150].verdict, "excluded", "more than the whole part can give is still excluded");
  assert.match(formatSearchReport(rep), /less: result: not modelled for \+5%: .* \| worth: alone not modelled \(traffic on a\)/);
  assert.deepEqual(evalSet(prepModel(m, t), mkFile(m, t, [less]), new Set(["less"]), "mid").activeConditions.map((c) => [c.id, c.class]), [["bytes:less:a", "unknown"]]);
  // A target that is no part of the model excludes nothing either.
  const lost = searchChanges(m, t, mkFile(m, t, [{ ...less, effects: [bytes("elsewhere")] }]), { targets: [5] });
  assert.deepEqual([lost.changes[0].result[5].status, lost.targets[5].certificates.map((c) => c.node.excluded)], ["unknown", [["less"]]]);
  // Carried: a time saving stated for the part, or bus traffic there.
  const timed: Change = { ...less, effects: [bytes("a"), { kind: "time", target: "a", forecast: { lo: 100, mid: 100, hi: 100, unit: "us", source: "s" } }] };
  const bus: SharedResource = { id: "bus0", kind: "bus", device: "dev0", rate: 500e9, cachedUs: { a: 100 }, source: "s" };
  const used: Change = { ...less, uses: [{ resource: "bus0", node: "a", amount: -12, unit: "MiB" }] };
  for (const file of [mkFile(m, t, [timed]), mkFile(m, t, [used], { resources: [bus] })]) assert.deepEqual(searchChanges(m, t, file, { targets: [5] }).changes[0].worth.notModelled, []);
});
