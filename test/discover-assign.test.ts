// Deterministic tests for Steps 3a & 8: lessons/closed-door store & checker, cross-project
// citation with origin labeling, short assignment sheets (<900 words), skipped-part pair
// recomputation, duplicate naming ("similar to" vs "identical"), forecast-vs-measurement
// draft lessons, and --from-mandatory / --anchor-ms / text missing table. Invented models only.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import {
  ASSIGN_FORMAT_VERSION,
  buildAssignments,
  formatAssignmentSheet,
  formatAssignmentsReport,
} from "../lib/discover/assign.ts";
import {
  CHANGES_FORMAT_VERSION,
  type Change,
  type ChangesFile,
  modelWorkload,
} from "../lib/discover/changes.ts";
import {
  LESSONS_FORMAT_VERSION,
  type LessonsStore,
  checkLessons,
  draftLesson,
  findDuplicates,
  loadLessons,
} from "../lib/discover/lessons.ts";
import {
  MODEL_FORMAT_VERSION,
  type ExecutionModel,
  type ModelEdge,
  type ModelNode,
  type Quantity,
  parseTable,
} from "../lib/discover/model.ts";
import { formatSearchReport, searchChanges } from "../lib/discover/search.ts";
import { tmp } from "./helpers.ts";

const CLI = path.resolve(import.meta.dirname, "..", "scripts", "launch.mjs");
const q = (value: number | null, unit: string, level: Quantity["level"] = "measured", source = "syn"): Quantity => ({
  value, unit, level, source,
});

function mkNode(
  id: string, device: string, group: string,
  opts?: { floorUs?: number | null; floorReason?: string; bytes?: number | null; ops?: number | null; launches?: string[] },
): ModelNode {
  const fl = opts?.floorUs ?? null;
  return {
    id, device, group, layer: 0,
    time: { column: id, unit: "us", level: "measured", source: "trace" },
    floor: { ...q(fl, "us", fl != null ? "proved" : "estimated", "spec"), reason: opts?.floorReason ?? (fl != null ? "bw floor" : "none") },
    bytes: q(opts?.bytes ?? null, "B", "measured", "spec"),
    ops: q(opts?.ops ?? null, "ops", "estimated", "spec"),
    hidden: false,
    ...(opts?.launches ? { launches: opts.launches } : {}),
  };
}

function mkModel(
  project: string, devices: string[], nodes: ModelNode[], edges: ModelEdge[], stepUs: number,
  opts?: { memMiB?: number; protectedRes?: boolean },
): ExecutionModel {
  return {
    format: MODEL_FORMAT_VERSION, project, package: { name: `${project}-pkg`, hash: "abc1234" },
    workload: { name: "bench-w1", chats: 1, promptLengths: [1024], draftDepth: 2, sampling: "greedy" },
    anchor: { stepTime: { ...q(stepUs, "us"), runs: 3 }, tokensPerStep: { ...q(2, "tok/step"), runs: 3 } },
    attribution: { profiledStepTime: q(stepUs, "us"), overhead: { explained: q(0, "us"), unexplained: q(0, "us") } },
    devices: devices.map((id) => ({
      id, kind: "gpu" as const, exclusive: true,
      capacities: {
        memory: { total: q(opts?.memMiB ?? 1024, "MiB", "proved", "spec"), used: q(512, "MiB"), reserve: q(64, "MiB", "proved", "spec") },
        bandwidth: { theoretical: q(500, "GB/s", "proved", "spec"), bestMeasured: q(400, "GB/s") },
      },
    })),
    nodes, edges,
    residents: opts?.protectedRes ? [{ id: "kv_pool", device: devices[0], bytes: q(128, "MiB", "proved", "spec"), lifetime: "session", protected: true }] : [],
    assumptions: [],
  };
}

function mkTable(cols: Record<string, number[]>) {
  const keys = Object.keys(cols), n = cols[keys[0]].length;
  const rows = [`rows,accepted,text,${keys.join(",")}`];
  for (let i = 0; i < n; i++) rows.push(`3,2,p1,${keys.map((k) => cols[k][i]).join(",")}`);
  return parseTable(rows.join("\n"));
}

function mkChanges(model: ExecutionModel, table: ReturnType<typeof parseTable>, changes: Change[]): ChangesFile {
  return { format: CHANGES_FORMAT_VERSION, workload: modelWorkload(model, table), changes };
}

test("lessons store checker validates good stores, merges files, and rejects invalid fields", () => {
  const valid: LessonsStore = {
    format: LESSONS_FORMAT_VERSION,
    lessons: [{
      id: "l-cache-hint", project: "proj-alpha", source: "exp-1", class: "conditional", measured_on: "dev0, driver v1",
      was: { kind: "reads", text: "cache hint always keeps lines" },
      now: "Compiler drops the hint on another target unless verified in assembly.",
      holds_if: ["compiler v1 on dev0"], concerns: ["memory", "reads"],
    }],
    closed: [{
      id: "door-prefetch", what: "load extra weights ahead into cache", when: "2026-12-20",
      because: "exceeds cache budget", rests_on: ["both matrices resident at once"],
      part: "memory", reopened_by: ["l-cache-hint"], state: "reopened by l-cache-hint",
    }],
  };
  assert.equal(checkLessons(valid).ok, true);

  // Reject bad class, bad was.kind, duplicate id, missing holds_if, dangling reopened_by
  const broken: LessonsStore = {
    format: LESSONS_FORMAT_VERSION,
    lessons: [
      { ...valid.lessons[0], class: "bogus" as any },
      { ...valid.lessons[0], was: { kind: "bad-kind" as any, text: "x" }, holds_if: [] },
    ],
    closed: [{ ...valid.closed[0], reopened_by: ["no-such-lesson"] }],
  };
  const chk = checkLessons(broken);
  assert.equal(chk.ok, false);
  assert.ok(chk.errors.some((e) => e.includes("invalid class")));
  assert.ok(chk.errors.some((e) => e.includes("duplicate lesson id")));
  assert.ok(chk.errors.some((e) => e.includes("invalid was")));
  assert.ok(chk.errors.some((e) => e.includes("holds_if")));
  assert.ok(chk.errors.some((e) => e.includes("unknown lesson")));

  // Multi-file merge + CLI lessons-check exit codes
  const dir = tmp("assign-chk");
  const f1 = path.join(dir, "l1.json"), f2 = path.join(dir, "l2.json"), fBad = path.join(dir, "bad.json");
  fs.writeFileSync(f1, JSON.stringify({ format: LESSONS_FORMAT_VERSION, lessons: valid.lessons, closed: [] }));
  fs.writeFileSync(f2, JSON.stringify({ format: LESSONS_FORMAT_VERSION, lessons: [], closed: valid.closed }));
  fs.writeFileSync(fBad, JSON.stringify(broken));
  assert.equal(checkLessons(loadLessons([f1, f2])).ok, true);
  const okOut = execFileSync(process.execPath, [CLI, "discover", "lessons-check", f1, f2], { encoding: "utf-8" });
  assert.match(okOut, /ok: lessons store valid/);
  assert.throws(() => execFileSync(process.execPath, [CLI, "discover", "lessons-check", fBad], { stdio: "pipe" }));
});

test("cross-project citation & origin labeling: proj-beta cites proj-alpha lesson with not-checked-here", () => {
  const store: LessonsStore = {
    format: LESSONS_FORMAT_VERSION,
    lessons: [
      {
        id: "hint-on-dev0", project: "proj-alpha", source: "alpha-exp1", class: "conditional", measured_on: "dev0",
        was: { kind: "reads", text: "no-keep hint works identically on every device" },
        now: "The no-keep hint saves 15% on dev0 but is silently dropped on another device.",
        holds_if: ["device honors non-temporal load hint"], concerns: ["memory"],
      },
      {
        id: "bus-queue", project: "proj-alpha", source: "alpha-exp2", class: "predicted", measured_on: "dev0",
        was: { kind: "overlap-free", text: "small loader beside compute is free" },
        now: "Co-running loader slows neighbour linearly with in-flight bytes.",
        holds_if: ["neighbour hits cache", "in-flight bytes under 0.5 MiB"], concerns: ["memory", "overlap"],
      },
    ],
    closed: [{
      what: "preload second matrix concurrently", when: "2026-12-21", because: "fills shared cache",
      rests_on: ["loader keeps 4 MiB in flight"], part: "all", project: "proj-alpha", measured_on: "dev0",
      reopened_by: ["bus-queue"], state: "reopened by bus-queue",
    }],
  };

  // Same project, two devices (dev0 vs dev1): dev0 is local, dev1 says "not checked here"
  const mA = mkModel("proj-alpha", ["dev0", "dev1"], [
    mkNode("n0", "dev0", "g0", { floorUs: 250, bytes: 10e6 }),
    mkNode("n1", "dev1", "g1", { floorUs: 250, bytes: 10e6 }),
  ], [{ from: "n0", to: "n1", kind: "order", source: "prog" }], 1000);
  const tA = mkTable({ n0: [500, 500], n1: [500, 500] });
  const rA = buildAssignments(mA, tA, mkChanges(mA, tA, []), store, { target: 20 });
  const sDev0 = rA.sheets.find((s) => s.device === "dev0")!;
  const sDev1 = rA.sheets.find((s) => s.device === "dev1")!;
  const l0 = sDev0.lessons.find((l) => l.id === "hint-on-dev0")!;
  const l1 = sDev1.lessons.find((l) => l.id === "hint-on-dev0")!;
  assert.equal(l0.local, true);
  assert.doesNotMatch(l0.origin, /not checked here/);
  assert.equal(l1.local, false);
  assert.match(l1.origin, /seen on dev0, not checked here; holds if: device honors non-temporal load hint/);
  assert.equal(sDev0.alreadyTried.closedDoors[0].local, true);
  assert.equal(sDev1.alreadyTried.closedDoors[0].local, false);
  assert.match(sDev1.alreadyTried.closedDoors[0].origin, /seen on dev0, not checked here/);

  // Second invented project (proj-beta) with unrelated device/group names (chipX, stage_m)
  const mB = mkModel("proj-beta", ["chipX", "chipY"], [
    mkNode("stage_m", "chipX", "matmul", { floorUs: 300, bytes: 8e6 }),
    mkNode("stage_n", "chipY", "reduce", { floorUs: 200, bytes: 4e6 }),
  ], [{ from: "stage_m", to: "stage_n", kind: "order", source: "prog" }], 1000);
  const tB = mkTable({ stage_m: [600, 600], stage_n: [400, 400] });
  const rB = buildAssignments(mB, tB, mkChanges(mB, tB, []), store, { target: 25 });
  assert.equal(rB.format, ASSIGN_FORMAT_VERSION);
  const sBeta = rB.sheets.find((s) => s.part === "stage_m")!;
  assert.ok(sBeta.lessons.some((l) => l.id === "hint-on-dev0"));
  assert.ok(sBeta.lessons.some((l) => l.id === "bus-queue"));
  for (const l of sBeta.lessons) {
    assert.equal(l.local, false);
    assert.match(l.origin, /seen on dev0, not checked here; holds if:/);
  }
  assert.equal(sBeta.alreadyTried.closedDoors[0].local, false);
  assert.match(sBeta.alreadyTried.closedDoors[0].origin, /seen on proj-alpha, not checked here/);
  const md = formatAssignmentSheet(sBeta);
  assert.match(md, /hint-on-dev0/);
  assert.match(md, /not checked here/);
  assert.match(md, /preload second matrix concurrently.*seen on proj-alpha, not checked here/);
});

test("short sheets: full text only for challengeable assumptions or closed-door reopeners, under 900 words", () => {
  const longPara = "First crisp takeaway sentence. Second long background sentence explaining many extra calibration details, microbenchmark sweeps, compiler flags, and secondary measurements that should never bloat brief lines. Third extra paragraph of verbose context that belongs only in full citations.";
  const store: LessonsStore = {
    format: LESSONS_FORMAT_VERSION,
    lessons: [
      {
        id: "l-reopener", source: "exp-r", class: "conditional", measured_on: "chipA",
        was: { kind: "overlap-free", text: "waves cannot share the bus" },
        now: longPara, holds_if: ["small loader"], concerns: ["memory"],
      },
      ...Array.from({ length: 13 }, (_, i) => ({
        id: `l-brief-${i}`, source: `exp-${i}`, class: "predicted" as const, measured_on: "chipA",
        was: { kind: "recording" as const, text: `old assumption ${i}` },
        now: longPara, holds_if: ["trace runs"], concerns: ["memory"],
      })),
    ],
    closed: [{
      what: "old memory trick", when: "2026-12-20", because: "too slow",
      rests_on: ["fixed waves"], part: "core", reopened_by: ["l-reopener"], state: "reopened",
    }],
  };
  const m = mkModel("proj-short", ["chipA"], [
    mkNode("core", "chipA", "main", { floorUs: 700, bytes: 12e6 }),
  ], [], 1000);
  const t = mkTable({ core: [1000, 1000] });
  const rep = buildAssignments(m, t, mkChanges(m, t, []), store, { target: 15 });
  assert.equal(rep.sheets.length, 1);
  const sh = rep.sheets[0];
  assert.equal(sh.lessons.find((l) => l.id === "l-reopener")!.full, true);
  assert.equal(sh.lessons.filter((l) => !l.full).length, 8);
  assert.deepEqual(sh.moreLessons, { count: 5, ref: "`loom-pi discover lessons`" });
  const md = formatAssignmentSheet(sh);
  assert.match(md, /5 more: `loom-pi discover lessons`/);
  assert.ok(md.includes("Second long background sentence"), "full lesson includes full text");
  // Brief lessons omit second sentence (only appear once from the 1 full lesson)
  assert.equal(md.split("Second long background sentence").length - 1, 1);
  const words = md.trim().split(/\s+/).length;
  assert.ok(words < 900, `expected < 900 words, got ${words}`);
});

test("skipped parts report share and smallest recomputed pair (serial + tied parallel), and skip when target met", () => {
  const store: LessonsStore = { format: LESSONS_FORMAT_VERSION, lessons: [], closed: [] };
  // Serial chain big(1000) -> mid_a(220) -> mid_b(250), plus off-critical dead(100) parallel to big.
  // Total = 1470 us; target +38% -> targetStep = 1470/1.38 = 1065.2 us -> missing = 404.8 us = 0.405 ms.
  // big (1.000 ms) reaches alone; mid_a (0.220 ms, 54%) and mid_b (0.250 ms, 62%) cannot alone,
  // together mid_a + mid_b = 0.470 ms >= 0.405 ms! dead gives 0 ms.
  const m = mkModel("proj-skip", ["d0", "d1"], [
    mkNode("big", "d0", "g_big"), mkNode("dead", "d1", "g_dead"),
    mkNode("mid_a", "d0", "g_ma"), mkNode("mid_b", "d0", "g_mb"),
  ], [
    { from: "big", to: "mid_a", kind: "data", source: "p" },
    { from: "dead", to: "mid_a", kind: "sync", source: "p" },
    { from: "mid_a", to: "mid_b", kind: "data", source: "p" },
  ], 1470);
  const t = mkTable({ big: [1000, 1000], dead: [100, 100], mid_a: [220, 220], mid_b: [250, 250] });
  const rep = buildAssignments(m, t, mkChanges(m, t, []), store, { target: 38 });
  assert.deepEqual(rep.sheets.map((s) => s.part), ["big"]);
  const skDead = rep.skipped.find((s) => s.part === "dead")!;
  const skA = rep.skipped.find((s) => s.part === "mid_a")!;
  assert.equal(skDead.kind, "nothing-left");
  assert.match(skDead.reason, /gives nothing/);
  assert.equal(skA.kind, "cannot-reach-alone");
  assert.ok(skA.shareOfMissing! > 0.5 && skA.shareOfMissing! < 0.6);
  assert.equal(skA.pairWith?.partner, "mid_b");
  assert.ok(Math.abs(skA.pairWith!.pairGoneMs - 0.47) < 0.002);
  assert.match(skA.reason, /best pair that closes it: mid_a \+ mid_b.*recomputed/);
  // Each still gets a sheet for its share of the gap; only what gives nothing has none.
  assert.deepEqual(rep.partial.map((s) => s.part), ["mid_b", "mid_a"]);
  assert.ok(Math.abs(rep.partial[1].partial!.goneMs - 0.22) < 0.002);
  assert.match(formatAssignmentSheet(rep.partial[1]), /any proven cut counts: at most \*\*0\.220 ms\*\* \(54% of the missing\) alone.*with mid_b up to 0\.470 ms, which closes it/);
  assert.match(rep.sheets[0].refutedIf, /low end of the change's own forecast.*not a refutation/);

  // Tied parallel branches: par_a(500) || par_b(500) -> serial tail(500). Total 1000 us.
  // Target +40% -> need 285.7 us. Alone goneMs(par_a)=0, goneMs(par_b)=0, TOGETHER = 500 us!
  const mPar = mkModel("proj-par", ["d0", "d1"], [
    mkNode("par_a", "d0", "ga"), mkNode("par_b", "d1", "gb"), mkNode("tail", "d0", "gt"),
  ], [
    { from: "par_a", to: "tail", kind: "sync", source: "p" },
    { from: "par_b", to: "tail", kind: "sync", source: "p" },
  ], 1000);
  const tPar = mkTable({ par_a: [500, 500], par_b: [500, 500], tail: [500, 500] });
  const rPar = buildAssignments(mPar, tPar, mkChanges(mPar, tPar, []), store, { target: 40 });
  const skPa = rPar.skipped.find((s) => s.part === "par_a")!;
  assert.equal(skPa.kind, "cannot-reach-alone");
  assert.equal(skPa.pairWith?.partner, "par_b");
  assert.ok(Math.abs(skPa.pairWith!.pairGoneMs - 0.5) < 0.002);

  // Already reached target -> said so, and the sheets are for 5% beyond the best set
  const cfHit = mkChanges(mPar, tPar, [{
    id: "fast_tail", text: "speed up tail", optional: true, needs: [], excludes: [], touches: ["tail"],
    effects: [{ kind: "time", target: "tail", forecast: { lo: 200, mid: 200, hi: 200, unit: "us", source: "est" } }],
    source: "s",
  }]);
  const rHit = buildAssignments(mPar, tPar, cfHit, store, { target: 10 });
  assert.equal(rHit.metPct, 10);
  assert.equal(rHit.skipped[0].kind, "nothing-missing");
  assert.equal(rHit.targetPct, 31.25, "the best set gives +25%; 5% beyond it");
  assert.match(rHit.skipped[0].reason, /already reaches \+10% at mid.*sheets are for \+31\.25%, 5% beyond it/);
  assert.deepEqual(rHit.sheets.map((s) => s.part), ["tail"]);
});

test("all 12 PLAN.md section 5 fields, unknown when missing, and CLI --out writes every sheet", () => {
  const store: LessonsStore = { format: LESSONS_FORMAT_VERSION, lessons: [], closed: [] };
  const m = mkModel("proj-fields", ["d0"], [
    mkNode("main", "d0", "g_main"), // no floor, no launches
    mkNode("tiny", "d0", "g_tiny"),
  ], [{ from: "main", to: "tiny", kind: "data", source: "p" }], 1000, { protectedRes: true });
  const t = mkTable({ main: [950, 950], tiny: [50, 50] });
  const cf = mkChanges(m, t, []);
  const rep = buildAssignments(m, t, cf, store, { target: 20 });
  assert.equal(rep.sheets.length, 1);
  const sh = rep.sheets[0];
  assert.equal(sh.limitingConstraint, "unknown");
  assert.equal(sh.graphPart.launches, "unknown");
  assert.equal(sh.cheapOfflineTest, "unknown");
  assert.equal(sh.gpuBudget, "unknown");
  assert.match(sh.refutedIf, /replay on recorded steps/);
  assert.deepEqual(sh.mustStaySame.protectedResidents, ["kv_pool (d0)"]);
  const txt = formatAssignmentsReport(rep);
  for (const label of ["Baseline & workload", "Target & missing", "Part of graph", "Required number", "Limiting constraint", "Must stay the same", "Evidence", "Cheap offline test", "Refuted if", "GPU budget", "Assumptions to Challenge", "Already Tried"]) {
    assert.ok(txt.includes(label), `missing section ${label}`);
  }

  // CLI --out DIR writes the sheet that closes the gap (main.md) and the one for a share of it (tiny.md)
  const dir = tmp("assign-cli");
  const mF = path.join(dir, "m.json"), tF = path.join(dir, "t.csv"), cF = path.join(dir, "c.json"), lF = path.join(dir, "l.json"), outD = path.join(dir, "sheets");
  fs.writeFileSync(mF, JSON.stringify(m));
  fs.writeFileSync(tF, "rows,accepted,text,main,tiny\n3,2,p1,950,50\n3,2,p1,950,50\n");
  fs.writeFileSync(cF, JSON.stringify(cf));
  fs.writeFileSync(lF, JSON.stringify(store));
  execFileSync(process.execPath, [CLI, "discover", "assign", mF, tF, cF, "--lessons", lF, "--target", "20", "--out", outD], { encoding: "utf-8" });
  assert.deepEqual(fs.readdirSync(outD).sort(), ["main.md", "tiny.md"]);
});

test("duplicates are named not dropped: identical vs similar-to (person decides)", () => {
  const store: LessonsStore = {
    format: LESSONS_FORMAT_VERSION,
    lessons: [{
      id: "l-reopen", source: "s", class: "conditional", measured_on: "d0",
      was: { kind: "reads", text: "old" }, now: "new", holds_if: ["always"], concerns: ["g0"],
    }],
    closed: [{
      id: "door-split", what: "split matrix kernel into two launches", when: "2026-12-20",
      because: "code fetch overhead", rests_on: ["one queue"], part: "g0", reopened_by: ["l-reopen"], state: "reopened",
    }],
  };
  const ch: Change = {
    id: "opt_fuse", text: "fuse epilogue kernel on g0", optional: true, needs: [], excludes: [], touches: ["n0"],
    effects: [{ kind: "time", target: "n0", forecast: { lo: 30, mid: 50, hi: 70, unit: "us", source: "est" } }], source: "s",
  };
  const res = findDuplicates([
    { id: "opt_fuse", text: "different words" },
    { id: "renamed_exact", text: "same exact effect", effects: ch.effects },
    { id: "diff_nums", text: "tweak epilogue on g0", touches: ["n0"], effects: [{ kind: "time", target: "n0", forecast: { lo: 10, mid: 20, hi: 30, unit: "us", source: "est" } }] },
    { id: "prop_door", text: "split matrix kernel into two launches for cache", part: "g0" },
    { id: "brand_new", text: "completely unrelated algorithmic rewrite", part: "g9" },
  ], [ch], store);
  assert.equal(res.length, 5, "no proposal is ever dropped");
  assert.equal(res[0].matches[0].relation, "identical");
  assert.equal(res[1].matches[0].relation, "identical");
  assert.equal(res[2].matches[0].relation, "similar");
  assert.match(res[2].matches[0].text, /similar to change "opt_fuse".*person decides/);
  assert.doesNotMatch(res[2].matches[0].text, /is the same/);
  assert.equal(res[3].matches[0].kind, "closed");
  assert.equal(res[3].matches[0].relation, "similar");
  assert.deepEqual(res[3].matches[0].reopenedBy, ["l-reopen"]);
  assert.equal(res[4].matches.length, 0);
});

test("forecast vs measurement draftLesson handles direct effects, DAG replay, in/out range, and sign flip", () => {
  const m = mkModel("proj-draft", ["d0", "d1"], [
    mkNode("a", "d0", "ga"), mkNode("b", "d1", "gb"),
  ], [], 1000);
  const t = mkTable({ a: [1000, 1000], b: [800, 800] });
  // Saving 300 us on 'a' only saves 200 us on the step because parallel 'b' is 800 us!
  const cf = mkChanges(m, t, [{
    id: "opt_a", text: "speed up a", optional: true, needs: [], excludes: [], touches: ["a"],
    effects: [{ kind: "time", target: "a", forecast: { lo: 100, mid: 200, hi: 300, unit: "us", source: "est" } }],
    source: "s",
  }]);

  const dIn = draftLesson(cf, "opt_a", 180, { unit: "us" });
  assert.equal(dIn.status, "draft");
  assert.equal(dIn.needsReview, true);
  assert.equal(dIn.class, "unknown");
  assert.equal(dIn.comparison.inRange, true);
  assert.equal(dIn.comparison.verdict, "inside range");
  assert.ok(Math.abs(dIn.comparison.share! - 0.9) < 1e-9);

  const dLow = draftLesson(cf, "opt_a", 60, { unit: "us" });
  assert.equal(dLow.comparison.inRange, false);
  assert.equal(dLow.comparison.verdict, "below forecast range");
  assert.ok(Math.abs(dLow.comparison.share! - 0.3) < 1e-9);

  const dFlip = draftLesson(cf, "opt_a", -40, { unit: "us" });
  assert.equal(dFlip.comparison.inRange, false);
  assert.equal(dFlip.comparison.verdict, "sign flipped");

  // Replayed on DAG: 'a' lo=100->step saves 0.1ms, mid=200->0.2ms, hi=300->capped at 0.2ms by parallel 'b'
  const dRep = draftLesson(cf, "opt_a", 0.25, { model: m, table: t });
  assert.equal(dRep.comparison.forecast.unit, "ms");
  assert.ok(Math.abs(dRep.comparison.forecast.hi - 0.2) < 1e-9);
  assert.equal(dRep.comparison.verdict, "above forecast range");

  // CLI draft-lesson
  const dir = tmp("assign-draft"), cF = path.join(dir, "c.json");
  fs.writeFileSync(cF, JSON.stringify(cf));
  const out = JSON.parse(execFileSync(process.execPath, [CLI, "discover", "draft-lesson", cF, "opt_a", "150", "--unit", "us"], { encoding: "utf-8" }));
  assert.equal(out.comparison.inRange, true);
  assert.equal(out.id, "draft-opt_a");
});

test("--from-mandatory, --anchor-ms, pruning soundness on uncertain mandatory, and text missing/without report", () => {
  const m = mkModel("proj-ref", ["d0"], [
    mkNode("n0", "d0", "g0", { floorUs: 500 }),
    mkNode("n1", "d0", "g1", { floorUs: 200 }),
  ], [{ from: "n0", to: "n1", kind: "data", source: "p" }], 1000);
  const t = mkTable({ n0: [700, 700], n1: [300, 300] });
  const cf = mkChanges(m, t, [
    {
      id: "mand_base", text: "already shipped", optional: false, needs: [], excludes: [], touches: ["n0"],
      effects: [{ kind: "time", target: "n0", forecast: { lo: 100, mid: 100, hi: 100, unit: "us", source: "meas" }, atMost: { value: 100, unit: "us", class: "conditional", source: "meas" } }],
      source: "meas",
    },
    {
      id: "opt_small", text: "small win", optional: true, needs: [], excludes: [], touches: ["n1"],
      effects: [{ kind: "time", target: "n1", forecast: { lo: 45, mid: 45, hi: 45, unit: "us", source: "est" }, atMost: { value: 50, unit: "us", class: "conditional", source: "lim", assumptions: [{ id: "a_n1", kind: "reads", on: ["n1"], class: "conditional" }] } }],
      source: "est",
    },
  ]);

  // Mandatory base is 900 us = 0.900 ms. +5% from mandatory needs 900/1.05 = 857.14 us (save 42.86 us) -> opt_small (45 us) reaches!
  const repM = searchChanges(m, t, cf, { targets: [5, 10], fromMandatory: true });
  assert.ok(Math.abs(repM.referenceStepMs! - 0.9) < 1e-6);
  assert.equal(repM.targets[5].verdict, "possible in the model");
  assert.equal(repM.targets[10].verdict, "excluded");

  // With anchorMs = 0.800 ms and fromMandatory: +10% needs 0.8 - 0.8/1.1 = 0.07273 ms off 0.900 ms -> target 0.82727 ms.
  // opt_small saves 0.045 ms -> best step 0.855 ms -> missing 0.02773 ms!
  const repA = searchChanges(m, t, cf, { targets: [10], fromMandatory: true, anchorMs: 0.8 });
  assert.equal(repA.anchorStepMs, 0.8);
  assert.ok(Math.abs(repA.targets[10].missing!.sets[0].missingMs - (0.855 - (0.9 - (0.8 - 0.8 / 1.1)))) < 0.001);

  // Text report includes missing.v1 leverage table AND withoutDiff!
  const repW = searchChanges(m, t, cf, { targets: [10], fromMandatory: true, without: ["a_n1"] });
  const txt = formatSearchReport(repW);
  assert.match(txt, /part \| today ms \| counts \| at zero ms \| need cut/);
  assert.match(txt, /Without \[a_n1\]:/);
  assert.match(txt, /excluded -> unlikely \(reopened\)/);

  // Uncertain mandatory change (lo != hi) must NEVER falsely prune!
  const cfUnc = mkChanges(m, t, [
    {
      id: "mand_unc", text: "uncertain mandatory", optional: false, needs: [], excludes: [], touches: ["n0"],
      effects: [{ kind: "time", target: "n0", forecast: { lo: 50, mid: 100, hi: 150, unit: "us", source: "est" }, atMost: { value: 150, unit: "us", class: "conditional", source: "lim" } }],
      source: "est",
    },
    cf.changes[1],
  ]);
  const repU = searchChanges(m, t, cfUnc, { targets: [10], fromMandatory: true });
  assert.notEqual(repU.targets[10].verdict, "excluded");
});

test("review fixes: graph-derived assumptionsToChallenge order and unknown fallback", () => {
  const store: LessonsStore = { format: LESSONS_FORMAT_VERSION, lessons: [], closed: [] };
  const m = mkModel("proj-gassump", ["devA", "devB"], [
    mkNode("prev_sm", "devA", "g_prev"),
    mkNode("hot", "devA", "g_hot", { bytes: 12e6 }),
    mkNode("next_bg", "devA", "g_next"),
  ], [
    { from: "prev_sm", to: "hot", kind: "order", source: "prog" },
    { from: "hot", to: "next_bg", kind: "order", source: "prog" },
  ], 1400);
  const t = mkTable({ prev_sm: [100, 100], hot: [800, 800], next_bg: [500, 500] });
  const rep = buildAssignments(m, t, mkChanges(m, t, []), store, { target: 25 });
  const sh = rep.sheets.find((s) => s.part === "hot")!;
  assert.equal(sh.assumptionsSource, "graph");
  assert.ok(Array.isArray(sh.assumptionsToChallenge));
  assert.equal(sh.assumptionsToChallenge.length, 4);
  assert.match(sh.assumptionsToChallenge[0], /^order-kept on hot->next_bg/);
  assert.match(sh.assumptionsToChallenge[1], /^placement-kept on hot \(devA; other device: devB\)/);
  assert.match(sh.assumptionsToChallenge[2], /^reads on hot \(12\.0 MB\/step\)/);
  assert.match(sh.assumptionsToChallenge[3], /^time-kept on unchanged parts/);
  const md = formatAssignmentSheet(sh);
  assert.match(md, /from the graph, not from a certificate/);

  // Single-node, single-device, no bytes, no order edges -> unknown
  const m1 = mkModel("proj-one", ["devA"], [mkNode("solo", "devA", "g_solo")], [], 1000);
  const t1 = mkTable({ solo: [1000, 1000] });
  const r1 = buildAssignments(m1, t1, mkChanges(m1, t1, []), store, { target: 10 });
  assert.equal(r1.sheets[0].assumptionsSource, "none");
  assert.equal(r1.sheets[0].assumptionsToChallenge, "unknown");
  assert.match(formatAssignmentSheet(r1.sheets[0]), /## Assumptions to Challenge\n- unknown/);
});

test("review fixes: lessons cap<=8 ranked by concerns overlap, file ref, and positive-slack guardrails + zero-slack count", () => {
  const store: LessonsStore = {
    format: LESSONS_FORMAT_VERSION,
    lessons: [
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `one-${i}`, source: "s", class: "predicted" as const, measured_on: "dev0",
        was: { kind: "recording" as const, text: "x" }, now: "One tag match.", holds_if: ["always"], concerns: ["memory"],
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        id: `two-${i}`, source: "s", class: "predicted" as const, measured_on: "dev0",
        was: { kind: "recording" as const, text: "x" }, now: "Two tags match.", holds_if: ["always"], concerns: ["memory", "g_hot"],
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        id: `three-${i}`, source: "s", class: "predicted" as const, measured_on: "dev0",
        was: { kind: "recording" as const, text: "x" }, now: "Three tags match.", holds_if: ["always"], concerns: ["memory", "g_hot", "dev0"],
      })),
    ],
    closed: [],
  };
  // Critical chain: critA(700) -> (critB(300) || hid(299) || br_10(290)..br_60(240)) = 1000 us.
  // critA and critB have 0 slack (2 visible); hid has 1 us slack (hidden); br_10..60 have 10..60 us slack.
  const nodes: ModelNode[] = [
    mkNode("critA", "dev0", "g_hot", { bytes: 4e6 }),
    mkNode("critB", "dev0", "g_tail"),
    { ...mkNode("hid", "devH", "g_hid"), hidden: true },
    ...[10, 20, 30, 40, 50, 60].map((sl) => mkNode(`br_${sl}`, `d_${sl}`, `g_${sl}`)),
  ];
  const m = mkModel("proj-guard", ["dev0", "devH", ...[10, 20, 30, 40, 50, 60].map((s) => `d_${s}`)], nodes, [
    { from: "critA", to: "critB", kind: "data", source: "p" },
    { from: "critA", to: "hid", kind: "sync", source: "p" },
    ...[10, 20, 30, 40, 50, 60].map((sl) => ({ from: "critA", to: `br_${sl}`, kind: "sync" as const, source: "p" })),
  ], 1000);
  const t = mkTable({
    critA: [700, 700], critB: [300, 300], hid: [299, 299],
    br_10: [290, 290], br_20: [280, 280], br_30: [270, 270], br_40: [260, 260], br_50: [250, 250], br_60: [240, 240],
  });
  const rep = buildAssignments(m, t, mkChanges(m, t, []), store, { target: 20, lessonsRef: "my-lessons.json" });
  const sh = rep.sheets.find((s) => s.part === "critA")!;
  assert.deepEqual(sh.lessons.map((l) => l.id), ["three-0", "three-1", "two-0", "two-1", "two-2", "one-0", "one-1", "one-2"]);
  assert.deepEqual(sh.moreLessons, { count: 2, ref: "my-lessons.json" });
  assert.equal(sh.mustStaySame.zeroSlackParts, 2);
  assert.deepEqual(sh.mustStaySame.guardrails.map((g) => g.part), ["br_10", "br_20", "br_30", "br_40", "br_50"]);
  const md = formatAssignmentSheet(sh);
  assert.match(md, /2 more: my-lessons\.json/);
  assert.match(md, /br_10\(10us\).*\(2 with no slack\)/);
  assert.doesNotMatch(md, /hid\(/);
});

test("review fixes: assign skips parts excluded by limits (0.5 ms room vs 0.7 ms needed) and respects groupLimits", () => {
  const store: LessonsStore = { format: LESSONS_FORMAT_VERSION, lessons: [], closed: [] };
  // Serial: floored(1500 us, proved floor 1000 us -> 0.5 ms room) + open_p(1000 us, no floor) = 2500 us.
  // Target +38.9% needs 2.5 - 2.5/1.389 = 0.7001 ms > 0.5 ms room -> floored MUST NOT get a sheet!
  const m = mkModel("proj-lim", ["d0"], [
    mkNode("floored", "d0", "g_fl", { floorUs: 1000, bytes: 10e6 }),
    mkNode("open_p", "d0", "g_op"),
  ], [{ from: "floored", to: "open_p", kind: "data", source: "p" }], 2500);
  const t = mkTable({ floored: [1500, 1500], open_p: [1000, 1000] });
  const rep = buildAssignments(m, t, mkChanges(m, t, []), store, { target: 38.9 });
  assert.deepEqual(rep.sheets.map((s) => s.part), ["open_p"]);
  const sk = rep.skipped.find((s) => s.part === "floored")!;
  assert.equal(sk.kind, "excluded-by-limit");
  assert.equal(sk.limitMs, 1);
  assert.equal(sk.limitSource, "spec");
  assert.match(sk.reason, /excluded by limit: floor 1\.000 ms \(spec\) leaves at most 0\.500 ms/);

  // CLI --out writes only open_p.md, never floored.md
  const dir = tmp("assign-lim");
  const mF = path.join(dir, "m.json"), tF = path.join(dir, "t.csv"), cF = path.join(dir, "c.json"), lF = path.join(dir, "l.json"), outD = path.join(dir, "out");
  fs.writeFileSync(mF, JSON.stringify(m));
  fs.writeFileSync(tF, "rows,accepted,text,floored,open_p\n3,2,p1,1500,1000\n3,2,p1,1500,1000\n");
  fs.writeFileSync(cF, JSON.stringify(mkChanges(m, t, [])));
  fs.writeFileSync(lF, JSON.stringify(store));
  execFileSync(process.execPath, [CLI, "discover", "assign", mF, tF, cF, "--lessons", lF, "--target", "38.9", "--out", outD], { encoding: "utf-8" });
  // floored's limit leaves 0.5 of the 0.7 ms: not the whole gap, so its sheet is for that share.
  assert.deepEqual(fs.readdirSync(outD).sort(), ["floored.md", "open_p.md"]);
  assert.match(fs.readFileSync(path.join(outD, "floored.md"), "utf-8"), /at most \*\*0\.500 ms\*\* \(71% of the missing\) alone/);

  // Same exclusion via groupLimits when node has no inline floor
  const mG = mkModel("proj-glim", ["d0"], [mkNode("gl_part", "d0", "g_gl"), mkNode("open_p", "d0", "g_op")], [{ from: "gl_part", to: "open_p", kind: "data", source: "p" }], 2500);
  const tG = mkTable({ gl_part: [1500, 1500], open_p: [1000, 1000] });
  const rG = buildAssignments(mG, tG, mkChanges(mG, tG, []), store, {
    target: 38.9,
    groupLimits: [{ device: "d0", group: "g_gl", bytes: 500e6, rateBytesPerSec: 500e9, rateClass: "proven", source: "bw-spec" }],
  });
  assert.deepEqual(rG.sheets.map((s) => s.part), ["open_p"]);
  const skG = rG.skipped.find((s) => s.part === "gl_part")!;
  assert.equal(skG.kind, "excluded-by-limit");
  assert.equal(skG.limitSource, "bw-spec");
});

test("review fixes: sheet and skipped-pair order by (time - floor) * counts, limit unknown header, and foreign closed doors", () => {
  // Sheet ordering: big_tight(2.0 - 1.7 = 0.3 ms) < big_loose(1.8 - 0.9 = 0.9 ms) < mid_open(1.2, no floor = 1.2 ms)
  const dir = tmp("assign-order");
  const foreignFile = path.join(dir, "foreign.json");
  fs.writeFileSync(foreignFile, JSON.stringify({
    format: LESSONS_FORMAT_VERSION, project: "other-proj", lessons: [],
    closed: [{ what: "old trick", when: "2026-12-20", because: "slow", rests_on: ["one queue"], part: "all", reopened_by: [], state: "stays closed" }],
  }));
  const store = loadLessons([foreignFile]);
  const m = mkModel("proj-ord", ["d0"], [
    mkNode("big_tight", "d0", "g1", { floorUs: 1700 }),
    mkNode("big_loose", "d0", "g2", { floorUs: 900 }),
    mkNode("mid_open", "d0", "g3"),
  ], [
    { from: "big_tight", to: "big_loose", kind: "data", source: "p" },
    { from: "big_loose", to: "mid_open", kind: "data", source: "p" },
  ], 5000);
  const t = mkTable({ big_tight: [2000, 2000], big_loose: [1800, 1800], mid_open: [1200, 1200] });
  const rep = buildAssignments(m, t, mkChanges(m, t, []), store, { target: 5 });
  assert.deepEqual(rep.sheets.map((s) => s.part), ["mid_open", "big_loose", "big_tight"]);
  const mdOpen = formatAssignmentSheet(rep.sheets[0]), mdTight = formatAssignmentSheet(rep.sheets[2]);
  assert.match(mdOpen.split("\n")[0], /limit unknown/);
  assert.doesNotMatch(mdTight.split("\n")[0], /limit unknown/);
  assert.equal(rep.sheets[0].alreadyTried.closedDoors[0].local, false);
  assert.match(mdOpen, /old trick.*seen on other-proj, not checked here/);

  // Skipped pairs use room above floor: q_sat (floor=today -> 0 room) rejected; q_lg (0.55 ms room) beats q_sm (0.35 ms room)
  const mP = mkModel("proj-pair", ["d0"], [
    mkNode("p_main", "d0", "g0", { floorUs: 100 }), // today 500, room 400
    mkNode("q_sat", "d0", "g1", { floorUs: 500 }),  // today 500, room 0
    mkNode("q_sm", "d0", "g2"),                     // today 350, room 350
    mkNode("q_lg", "d0", "g3"),                     // today 550, room 550
    mkNode("anchor", "d0", "g4", { floorUs: 600 }), // today 600, room 0
  ], [
    { from: "p_main", to: "q_sat", kind: "data", source: "p" },
    { from: "q_sat", to: "q_sm", kind: "data", source: "p" },
    { from: "q_sm", to: "q_lg", kind: "data", source: "p" },
    { from: "q_lg", to: "anchor", kind: "data", source: "p" },
  ], 2500);
  const tP = mkTable({ p_main: [500, 500], q_sat: [500, 500], q_sm: [350, 350], q_lg: [550, 550], anchor: [600, 600] });
  // +38.9% on 2.5 ms needs 0.700 ms; none reaches alone; p_main + q_sat = 0.400 (<0.7), p_main + q_lg = 0.950 beats p_main + q_sm = 0.750!
  const rP = buildAssignments(mP, tP, mkChanges(mP, tP, []), { format: LESSONS_FORMAT_VERSION, lessons: [], closed: [] }, { target: 38.9 });
  assert.equal(rP.sheets.length, 0);
  const skP = rP.skipped.find((s) => s.part === "p_main")!;
  assert.equal(skP.pairWith?.partner, "q_lg");
  assert.ok(Math.abs(skP.pairWith!.pairGoneMs - 0.95) < 0.002);
  const skSat = rP.skipped.find((s) => s.part === "q_sat")!;
  assert.equal(skSat.pairWith, null);
});

test("assign local-lessons fixes (gaps 1-4 & 6a): local-first full lessons, per-item origin, exact doors, change text/ms/margin", () => {
  const longLocal = "Tried 4 edits on alpha_down_q6: split-K won +0.110 ms, unroll lost -0.025 ms. Second sentence with full server arrives (24/24 serial) and fixed cost (12.8 us/launch) that must never be cut off.";
  const longForeign = "Foreign first sentence that is short enough. Second foreign sentence with extra background that must stay hidden on brief foreign lines.";
  const store: LessonsStore = {
    format: LESSONS_FORMAT_VERSION,
    lessons: [
      // 11 high-overlap foreign lessons (overlap=4) including one reopening a part:"all" door
      {
        id: "a-f-reopener", project: "proj-foreign", source: "f0", class: "conditional", measured_on: "chip_igpu",
        was: { kind: "reads", text: "foreign assumption" }, now: longForeign,
        holds_if: ["foreign cond"], concerns: ["memory", "reads", "overlap", "compute"],
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `f-hi-${String(i).padStart(2, "0")}`, project: "proj-foreign", source: `f-${i}`, class: "predicted" as const,
        measured_on: "chip_igpu", was: { kind: "rate" as const, text: `foreign rate ${i}` }, now: longForeign,
        holds_if: ["foreign bus"], concerns: ["memory", "reads", "overlap", "compute"],
      })),
      // Project-less lesson whose measured_on matches device name alone (must stay not checked here)
      {
        id: "u-dev-only", source: "u0", class: "proven", measured_on: "chip_igpu",
        was: { kind: "recording", text: "device match without project" }, now: longForeign,
        holds_if: ["always"], concerns: ["memory", "reads", "overlap", "compute"],
      },
      // Same-project general lesson (overlap=1) and same-project + same-part lesson (overlap=1)
      {
        id: "omega-general", project: "proj-omega", source: "om-g", class: "proven", measured_on: "chip_igpu",
        was: { kind: "overlap-free", text: "general omega assumption" }, now: longLocal,
        holds_if: ["proj-omega decode"], concerns: ["chip_igpu"],
      },
      {
        id: "omega-part-z", project: "proj-omega", source: "om-p", class: "proven", measured_on: "chip_igpu",
        was: { kind: "rate", text: "alpha_down_q6 had no fixed-cost gap" }, now: longLocal,
        holds_if: ["proj-omega decode"], concerns: ["alpha_down_q6"],
      },
    ],
    closed: [
      // Gap 4 non-matches: shared word "alpha", shared word "igpu", category "memory"
      { id: "d-sibling", project: "proj-omega", measured_on: "chip_igpu", part: "alpha_gate_q4", what: "sibling alpha trick", when: "2026-12-28", because: "wrong kernel", rests_on: ["r"], reopened_by: [], state: "closed" },
      { id: "d-subdev", project: "proj-foreign", measured_on: "igpu", part: "igpu", what: "other igpu trick", when: "2026-12-28", because: "other chip", rests_on: ["r"], reopened_by: [], state: "closed" },
      { id: "d-cat", project: "proj-omega", measured_on: "chip_igpu", part: "memory", what: "category memory trick", when: "2026-12-28", because: "category only", rests_on: ["r"], reopened_by: [], state: "closed" },
      // Gap 4 exact matches + Gap 3 origin cases:
      { id: "d-local-exact", project: "proj-omega", measured_on: "chip_igpu", part: "alpha_down_q6", what: "local exact part door", when: "2026-12-29", because: "tried here", rests_on: ["r"], reopened_by: [], state: "closed" },
      { id: "d-local-devgrp", project: "proj-omega", measured_on: "chip_igpu", part: "chip_igpu:alpha_down_q6", what: "local dev:group door", when: "2026-12-29", because: "dev:group exact", rests_on: ["r"], reopened_by: [], state: "closed" },
      { id: "d-local-dev", project: "proj-omega", measured_on: "chip_igpu", part: "chip_igpu", what: "local device door", when: "2026-12-29", because: "exact device", rests_on: ["r"], reopened_by: [], state: "closed" },
      { id: "d-foreign-samedev", project: "proj-foreign", measured_on: "chip_igpu", part: "all", what: "foreign door with same device name", when: "2026-12-28", because: "other proj", rests_on: ["r"], reopened_by: ["a-f-reopener"], state: "reopened" },
      { id: "d-noproj-samedev", measured_on: "chip_igpu", part: "all", what: "unattributed door with same device name", when: "2026-12-28", because: "no project field", rests_on: ["r"], reopened_by: [], state: "closed" },
      { id: "d-noproj-blank", part: "all", what: "unattributed door without device", when: "2026-12-28", because: "legacy store", rests_on: ["r"], reopened_by: [], state: "closed" },
    ],
  };

  const m = mkModel("proj-omega", ["chip_igpu"], [
    mkNode("alpha_down_q6", "chip_igpu", "alpha_down_q6", { floorUs: 500, bytes: 20e6, ops: 1e9 }),
    mkNode("tail_node", "chip_igpu", "tail_node", { floorUs: 400 }),
  ], [{ from: "alpha_down_q6", to: "tail_node", kind: "order", source: "prog" }], 2000);
  const t = mkTable({ alpha_down_q6: [1500, 1500], tail_node: [500, 500] });
  const changes: Change[] = [
    {
      id: "c_sym", text: "symmetric split-K pass", optional: true, needs: [], excludes: [], addsTo: ["c_asym"],
      touches: ["alpha_down_q6"],
      effects: [{ kind: "time", target: "alpha_down_q6", forecast: { lo: 0.08, mid: 0.10, hi: 0.12, unit: "ms", source: "s" } }],
      source: "s",
    },
    {
      id: "c_asym", text: "asymmetric speculative preload", optional: true, needs: [], excludes: ["c_neg", "c_exact"],
      touches: ["alpha_down_q6"],
      effects: [{ kind: "time", target: "alpha_down_q6", forecast: { lo: 0.04, mid: 0.12, hi: 0.15, unit: "ms", source: "s" } }],
      source: "s",
    },
    {
      id: "c_neg", text: "slower unrolled loop", optional: true, needs: [], excludes: ["c_asym"],
      touches: ["alpha_down_q6"],
      effects: [{ kind: "time", target: "alpha_down_q6", forecast: { lo: -0.07, mid: -0.05, hi: -0.03, unit: "ms", source: "s" } }],
      source: "s",
    },
    {
      id: "c_exact", text: "zero-margin exact trim", optional: true, needs: [], excludes: ["c_asym"],
      touches: ["alpha_down_q6"],
      effects: [{ kind: "time", target: "alpha_down_q6", forecast: { lo: 0.03, mid: 0.03, hi: 0.03, unit: "ms", source: "s" } }],
      source: "s",
    },
  ];
  const rep = buildAssignments(m, t, mkChanges(m, t, changes), store, { target: 25 });
  assert.deepEqual(rep.sheets.map((s) => s.part), ["alpha_down_q6"]);
  const sh = rep.sheets[0], md = formatAssignmentSheet(sh);

  // Gap 1: same-project + same-part comes FIRST, then same-project general; never pushed into "more"
  assert.equal(sh.lessons[0].id, "omega-part-z");
  assert.equal(sh.lessons[1].id, "omega-general");
  assert.equal(sh.moreLessons?.count, 4); // 12 foreign/unattributed brief lessons -> 8 kept, 4 in "more"

  // Gap 2: same-project lessons printed in full; foreign project stays short even when reopening a door
  assert.equal(sh.lessons[0].full, true);
  assert.equal(sh.lessons[1].full, true);
  assert.equal(md.split("Second sentence with full server arrives").length - 1, 2);
  const fReop = sh.lessons.find((l) => l.id === "a-f-reopener")!;
  assert.equal(fReop.full, false);
  for (const l of sh.lessons.slice(2)) assert.equal(l.full, false);
  assert.ok(!md.includes("Second foreign sentence"), "foreign lessons must stay short");

  // Gap 3: origin per lesson & per door only; missing project or matching device name alone -> not checked here
  assert.equal(sh.lessons[0].local, true);
  assert.doesNotMatch(sh.lessons[0].origin, /not checked here/);
  for (const l of sh.lessons.slice(2)) {
    assert.equal(l.local, false, `${l.id} must not be local`);
    assert.match(l.origin, /not checked here/);
  }
  const doorById = new Map(sh.alreadyTried.closedDoors.map((d) => [d.id, d]));
  assert.equal(doorById.get("d-local-exact")?.local, true);
  assert.equal(doorById.get("d-local-devgrp")?.local, true);
  assert.equal(doorById.get("d-local-dev")?.local, true);
  assert.equal(doorById.get("d-foreign-samedev")?.local, false);
  assert.match(doorById.get("d-foreign-samedev")!.origin, /seen on proj-foreign, not checked here/);
  assert.equal(doorById.get("d-noproj-samedev")?.local, false);
  assert.match(doorById.get("d-noproj-samedev")!.origin, /seen on chip_igpu, not checked here/);
  assert.equal(doorById.get("d-noproj-blank")?.local, false);
  assert.match(doorById.get("d-noproj-blank")!.origin, /seen on another project, not checked here/);

  // Gap 4: exact part/device/all match only (no shared word "alpha" or "igpu", no category "memory")
  assert.equal(doorById.has("d-sibling"), false);
  assert.equal(doorById.has("d-subdev"), false);
  assert.equal(doorById.has("d-cat"), false);
  assert.equal(sh.alreadyTried.closedDoors.length, 6);

  // Gap 6a: alreadyTried.changes carries text, ms, margin (symmetric, asymmetric, negative without "+-", zero-margin)
  const chById = new Map(sh.alreadyTried.changes.map((c) => [c.id, c]));
  assert.equal(chById.get("c_sym")?.text, "symmetric split-K pass");
  assert.ok(Math.abs(chById.get("c_sym")!.ms! - 0.1) < 1e-3);
  assert.ok(Math.abs(chById.get("c_sym")!.marginMs! - 0.02) < 1e-3);
  assert.match(md, /c_sym: symmetric split-K pass \(in set, alone \+5\.26%, \+0\.100 ± 0\.020 ms\)/);
  assert.match(md, /c_asym: asymmetric speculative preload \(in set, alone \+6\.38%, \+0\.120 \(\+0\.040\.\.\+0\.150\) ms\)/);
  assert.match(md, /c_neg: slower unrolled loop \(out, alone -2\.44%, -0\.050 ± 0\.020 ms\)/);
  assert.doesNotMatch(md, /\+-/);
  assert.match(md, /c_exact: zero-margin exact trim \(out, alone \+1\.52%, \+0\.030 ms\)/);
});
