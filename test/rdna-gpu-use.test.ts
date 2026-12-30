// Complete GPU accounting (lib/rdna/gpu-use.ts): interchange JSONL & improvements JSONL parsing,
// broken lines, deduplication, same-device overlap reporting & single-counting in held, open runs
// (never 0), UTC midnight day splitting, strict exact vs bounded separation, harness lock joining
// via leases.ts (including cross-lane clears) and lock share, improvement-window upper bounds,
// CLI `loom-pi gpu report`, and unchanged `loom-pi gpu usage`.
//
//   node --test test/rdna-gpu-use.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import {
  formatGpuUseReport,
  parseGpuRuns,
  parseImprovements,
  readGpuUse,
  summarizeGpuUse,
  type GpuRunRecord,
  type ImprovementRecord,
} from "../lib/rdna/gpu-use.ts";
import { tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const j = (o: Record<string, unknown>) => JSON.stringify(o);
const run = (o: Partial<GpuRunRecord> & { start: string }): GpuRunRecord => ({
  gpu: "box-a",
  devices: [],
  end: null,
  who: "lane-1",
  name: "job-1",
  exit: 0,
  origin: "queue",
  exact: true,
  project: "proj-x",
  ...o,
});

test("parseGpuRuns and parseImprovements skip and count broken lines without crashing", () => {
  const lines = [
    "",
    "   ",
    j({ gpu: "box-a", devices: ["dev0"], start: "2026-12-20T01:00:00Z", end: "2026-12-20T01:10:00Z", who: "lane-1", name: "ok", exit: 0, origin: "queue", exact: true, project: "proj-x" }),
    '{"gpu":"box-a","start":"2026-12-20T01:00:00Z"', // truncated JSON
    "not json",
    j({ gpu: "", start: "2026-12-20T01:00:00Z", who: "a", name: "b", origin: "q", exact: true }), // empty gpu
    j({ gpu: "box-a", start: "not-a-date", who: "a", name: "b", origin: "q", exact: true }), // bad start
    j({ gpu: "box-a", start: "2026-12-20T02:00:00Z", end: "2026-12-20T01:00:00Z", who: "a", name: "b", origin: "q", exact: true }), // end < start
    j({ gpu: "box-a", start: "2026-12-20T02:00:00Z", end: "bad-end", who: "a", name: "b", origin: "q", exact: true }), // bad end
    j({ gpu: "box-a", start: "2026-12-20T02:00:00Z", who: "a", name: "b", origin: "q", exact: "yes" }), // non-boolean exact
    j({ gpu: "box-a", start: "2026-12-20T02:00:00Z", who: "a", name: "b", exact: true }), // missing origin
    j({ gpu: "box-a", start: "2026-12-20T03:00:00Z", end: null, who: "lane-2", name: "still-open", exit: null, origin: "ssh", exact: false }),
  ];
  const parsed = parseGpuRuns(lines, { defaultProject: "proj-def" });
  assert.equal(parsed.runs.length, 2);
  assert.equal(parsed.brokenLines, 8);
  assert.equal(parsed.runs[0].project, "proj-x");
  assert.equal(parsed.runs[1].project, "proj-def");
  assert.equal(parsed.runs[1].end, null);

  const imp = parseImprovements([
    "",
    j({ project: "proj-x", from: "v1", to: "v2", time: "2026-12-20T10:00:00Z", gains: "+4% speed", source: "bench-1" }),
    "{broken",
    j({ project: "proj-x", from: "v2", to: "v3", time: "bad-time", gains: "+2%", source: "bench-2" }),
    j({ project: "proj-x", from: "v2", time: "2026-12-20T12:00:00Z", gains: "+2%", source: "bench-2" }), // missing to
  ]);
  assert.equal(imp.improvements.length, 1);
  assert.equal(imp.brokenLines, 3);
});

test("deduplication: same run recorded twice counts once, prefers exact, preserves lock-seen, and upgrades open to closed", () => {
  const runs: GpuRunRecord[] = [
    // Exact duplicate with slightly different ISO formatting (.000Z vs Z)
    run({ start: "2026-12-20T10:00:00Z", end: "2026-12-20T10:10:00Z", name: "dup-a", origin: "queue" }),
    run({ start: "2026-12-20T10:00:00.000Z", end: "2026-12-20T10:10:00.000Z", name: "dup-a", origin: "queue" }),
    // Same run recorded as bounded external AND exact harness lock -> counts once, exact, seen by lock
    run({ start: "2026-12-20T11:00:00Z", end: "2026-12-20T11:20:00Z", name: "both-src", origin: "ssh", exact: false }),
    run({ start: "2026-12-20T11:00:00Z", end: "2026-12-20T11:20:00Z", name: "both-src", origin: "lock", exact: true }),
    // Append-only JSONL: open row followed by closed row with same id -> not left open
    run({ id: "run-9", start: "2026-12-20T12:00:00Z", end: null, name: "appended", origin: "queue", exact: true }),
    run({ id: "run-9", start: "2026-12-20T12:00:00Z", end: "2026-12-20T12:05:00Z", name: "appended", exit: 0, origin: "queue", exact: true }),
    // Two distinct runs at the exact same timestamp -> NOT duplicates, must stay as an overlap
    run({ start: "2026-12-20T13:00:00Z", end: "2026-12-20T13:10:00Z", who: "lane-1", name: "clash-a" }),
    run({ start: "2026-12-20T13:00:00Z", end: "2026-12-20T13:10:00Z", who: "lane-2", name: "clash-b" }),
  ];
  const rep = summarizeGpuUse(runs);
  assert.equal(rep.duplicatesDropped, 3);
  assert.equal(rep.total.runsExact, 5);
  assert.equal(rep.total.runsBounded, 0);
  assert.equal(rep.total.openCount, 0);
  // 600 + 1200 + 300 + 600 (clash counted once) = 2700s
  assert.equal(rep.total.exactHeldS, 2700);
  // lock saw the 1200s run
  assert.equal(rep.total.lockExactS, 1200);
  assert.equal(rep.overlaps.length, 1);
  assert.equal(rep.overlaps[0].overlapS, 600);
});

test("overlaps on one device count once in held and are reported; distinct devices and touching ends do not overlap", () => {
  const runs: GpuRunRecord[] = [
    // Same device dev0 overlap: [00:00, 00:10] and [00:05, 00:15] -> overlap 300s, held 900s
    run({ devices: ["dev0"], start: "2026-12-20T00:00:00Z", end: "2026-12-20T00:10:00Z", who: "lane-1", name: "a" }),
    run({ devices: ["dev0"], start: "2026-12-20T00:05:00Z", end: "2026-12-20T00:15:00Z", who: "lane-2", name: "b" }),
    // Touching interval on dev0: [00:15, 00:20] -> NO overlap, dev0 total = 1200s
    run({ devices: ["dev0"], start: "2026-12-20T00:15:00Z", end: "2026-12-20T00:20:00Z", who: "lane-3", name: "touch" }),
    // Concurrent on DIFFERENT device dev1: [00:00, 00:10] -> NO overlap with dev0
    run({ devices: ["dev1"], start: "2026-12-20T00:00:00Z", end: "2026-12-20T00:10:00Z", who: "lane-4", name: "other-dev" }),
    // Whole-machine run ([]) overlapping dev1: [01:00, 01:10] vs dev1 [01:05, 01:15] -> overlap on dev1 (300s)
    run({ devices: [], start: "2026-12-20T01:00:00Z", end: "2026-12-20T01:10:00Z", who: "lane-1", name: "whole" }),
    run({ devices: ["dev1"], start: "2026-12-20T01:05:00Z", end: "2026-12-20T01:15:00Z", who: "lane-2", name: "part" }),
  ];
  const rep = summarizeGpuUse(runs);
  assert.equal(rep.overlaps.length, 2);
  const ov0 = rep.overlaps.find((o) => o.device === "dev0")!;
  const ov1 = rep.overlaps.find((o) => o.device === "dev1")!;
  assert.equal(ov0.overlapS, 300);
  assert.equal(ov0.possiblySameRun, false);
  assert.equal(ov0.start, "2026-12-20T00:05:00.000Z");
  assert.equal(ov0.end, "2026-12-20T00:10:00.000Z");
  assert.equal(ov0.runs.length, 2);
  assert.equal(ov1.overlapS, 300);
  assert.equal(ov1.possiblySameRun, false);
  assert.equal(ov1.start, "2026-12-20T01:05:00.000Z");
  assert.equal(ov1.end, "2026-12-20T01:10:00.000Z");
  // Machine held union: [00:00, 00:20] (1200s) + [01:00, 01:15] (900s) = 2100s
  assert.equal(rep.byMachine["box-a"].exactHeldS, 2100);
  // Per-device held: dev0 = 1200 + 600 (from whole) = 1800s; dev1 = 600 + 900 = 1500s
  assert.equal(rep.byMachine["box-a"].perDeviceExactS["dev0"], 1800);
  assert.equal(rep.byMachine["box-a"].perDeviceExactS["dev1"], 1500);

  // Near-identical run in lock log and external log differing by a few seconds (>90% overlap) -> flagged possiblySameRun
  const near = summarizeGpuUse([
    run({ start: "2026-12-20T03:00:00Z", end: "2026-12-20T03:10:00Z", origin: "lock", name: "lock-cmd" }),
    run({ start: "2026-12-20T03:00:02Z", end: "2026-12-20T03:10:03Z", origin: "queue", name: "ext-tag" }),
  ]);
  assert.equal(near.total.exactHeldS, 603);
  assert.equal(near.overlaps.length, 1);
  assert.equal(near.overlaps[0].possiblySameRun, true);
  assert.match(formatGpuUseReport(near), /possibly the same run/);
});

test("open runs stay open and are never counted as 0 in held or closed run counts", () => {
  const runs: GpuRunRecord[] = [
    run({ start: "2026-12-20T10:00:00Z", end: null, name: "still-going", exact: true }),
    run({ start: "2026-12-20T11:00:00Z", end: undefined, name: "also-open", exact: false }),
    run({ start: "2026-12-20T12:00:00Z", end: "2026-12-20T12:05:00Z", name: "done", exact: true }),
  ];
  const rep = summarizeGpuUse(runs);
  assert.equal(rep.open.length, 2);
  assert.equal(rep.total.openCount, 2);
  assert.deepEqual(rep.total.openNames.sort(), ["also-open", "still-going"]);
  assert.equal(rep.total.runsExact, 1);
  assert.equal(rep.total.runsBounded, 0);
  assert.equal(rep.total.exactHeldS, 300);
  assert.equal(rep.byDay["2026-12-20"].openCount, 2);
  assert.equal(rep.byMachine["box-a"].openCount, 2);
  assert.equal(rep.byProject["proj-x"].openCount, 2);
});

test("clock running over UTC midnight splits intervals across days accurately", () => {
  const runs: GpuRunRecord[] = [
    // Crosses one midnight: 30m on 12-26, 60m on 12-27
    run({ start: "2026-12-26T23:30:00Z", end: "2026-12-27T01:00:00Z", name: "overnight" }),
    // Spans across a full UTC day: 1h on 12-27, 24h on 12-28, 2h on 12-29
    run({ gpu: "box-b", start: "2026-12-27T23:00:00Z", end: "2026-12-29T02:00:00Z", name: "multi-day", exact: false }),
  ];
  const rep = summarizeGpuUse(runs);
  assert.equal(rep.byDay["2026-12-26"].exactHeldS, 1800);
  assert.equal(rep.byDay["2026-12-27"].exactHeldS, 3600);
  assert.equal(rep.byDay["2026-12-27"].boundedHeldS, 3600);
  assert.equal(rep.byDay["2026-12-28"].boundedHeldS, 86400);
  assert.equal(rep.byDay["2026-12-29"].boundedHeldS, 7200);
  assert.equal(rep.total.exactHeldS, 5400);
  assert.equal(rep.total.boundedHeldS, 97200);
  assert.equal(rep.byMachineDay["box-a 2026-12-26"].exactHeldS, 1800);
  assert.equal(rep.byMachineDay["box-a 2026-12-27"].exactHeldS, 3600);
});

test("bounded time is never mixed into exact time; boundedExtraS measures additional upper-bound time", () => {
  const runs: GpuRunRecord[] = [
    // Exact: [10:00, 11:00] = 3600s
    run({ start: "2026-12-20T10:00:00Z", end: "2026-12-20T11:00:00Z", name: "exact-1", exact: true, origin: "lock" }),
    // Bounded overlapping half of exact: [10:30, 11:30] = 3600s bounded alone, +1800s extra beyond exact
    run({ start: "2026-12-20T10:30:00Z", end: "2026-12-20T11:30:00Z", name: "ssh-bound", exact: false, origin: "ssh" }),
    // Disjoint bounded: [12:00, 12:10] = 600s
    run({ start: "2026-12-20T12:00:00Z", end: "2026-12-20T12:10:00Z", name: "ssh-bound-2", exact: false, origin: "ssh" }),
  ];
  const rep = summarizeGpuUse(runs);
  assert.equal(rep.total.exactHeldS, 3600, "bounded runs must never enter exactHeldS");
  assert.equal(rep.total.boundedHeldS, 4200);
  assert.equal(rep.total.boundedExtraS, 2400);
  assert.equal(rep.total.runsExact, 1);
  assert.equal(rep.total.runsBounded, 2);
  assert.equal(rep.total.lockShareExact, 1);
  assert.equal(rep.total.lockShareUpper, 3600 / 6000);
});

test("readGpuUse joins harness locks (including cross-lane clears and open locks) with external JSONL and computes lock share", () => {
  const dir = tmp("rdna-gpu-use-");
  const sdA = path.join(dir, "lane-a", ".loom-distro");
  const sdB = path.join(dir, "lane-b", ".loom-distro");
  fs.mkdirSync(sdA, { recursive: true });
  fs.mkdirSync(sdB, { recursive: true });

  // Lane A: one exact released lock (600s), one dead lock cleared by Lane B (1800s -> bounded!), one open lock
  fs.writeFileSync(path.join(sdA, "gpu-locks.log"), [
    j({ ts: "2026-12-21T01:00:00Z", gpu: "box-a", event: "acquire", id: "L-rel", who: "lane-a", purpose: "p1", devices: ["dev0"] }),
    j({ ts: "2026-12-21T01:10:00Z", gpu: "box-a", event: "release", id: "L-rel", who: "lane-a", purpose: "p1", devices: ["dev0"], heldS: 600 }),
    j({ ts: "2026-12-21T02:00:00Z", gpu: "box-a", event: "acquire", id: "L-clr", who: "lane-a", purpose: "p2", devices: ["dev0"] }),
    j({ ts: "2026-12-21T04:00:00Z", gpu: "box-a", event: "acquire", id: "L-open", who: "lane-a", purpose: "p3", devices: ["dev1"] }),
    "{torn lock line",
  ].join("\n") + "\n");
  // Lane B clears Lane A's dead lock (cross-lane clear)
  fs.writeFileSync(path.join(sdB, "gpu-locks.log"), [
    j({ ts: "2026-12-21T02:30:00Z", gpu: "box-a", event: "clear", id: "L-clr", who: "lane-a", purpose: "p2", heldS: 1800, why: "holder pid 99 died" }),
  ].join("\n") + "\n");

  // External queue file: one 600s exact run unseen by locks, plus one duplicate of L-rel
  const extPath = path.join(dir, "ext.jsonl");
  fs.writeFileSync(extPath, [
    j({ gpu: "box-a", devices: ["dev0"], start: "2026-12-21T03:00:00Z", end: "2026-12-21T03:10:00Z", who: "lane-c", name: "ext-1", exit: 0, origin: "queue", exact: true, project: "proj-x" }),
    j({ id: "L-rel", gpu: "box-a", devices: ["dev0"], start: "2026-12-21T01:00:00Z", end: "2026-12-21T01:10:00Z", who: "lane-a", name: "p1", exit: 0, origin: "queue", exact: true, project: "proj-x" }),
  ].join("\n") + "\n");

  const rep = readGpuUse({
    locks: [{ stateDir: sdA, project: "proj-x" }, { stateDir: sdB, project: "proj-x" }],
    runFiles: [{ path: extPath }],
  });
  assert.equal(rep.brokenLines, 1);
  assert.equal(rep.duplicatesDropped, 1);
  assert.equal(rep.total.exactHeldS, 1200); // 600 (L-rel) + 600 (ext-1)
  assert.equal(rep.total.boundedHeldS, 1800); // L-clr joined cross-lane, kept bounded!
  assert.equal(rep.total.lockExactS, 600);
  assert.equal(rep.total.lockBoundedS, 1800);
  assert.equal(rep.total.lockShareExact, 0.5);
  assert.equal(rep.total.lockShareUpper, 2400 / 3000);
  assert.equal(rep.total.openCount, 1);
  assert.deepEqual(rep.total.openNames, ["p3"]);
  assert.equal(rep.byProject["proj-x"].exactHeldS, 1200);
  assert.equal(rep.byProject["proj-x"].boundedHeldS, 1800);
  assert.equal(rep.byProject["proj-x"].lockShareExact, 0.5);
  assert.equal(rep.byProject["undefined"], undefined);
});

test("improvements: GPU hours held between consecutive confirmed improvements with clipping and upper-bound note", () => {
  const runs: GpuRunRecord[] = [
    // Starts before v1 (08:00..09:00) -> only 30m (08:30..09:00) falls in [v1, v2]
    run({ start: "2026-12-27T08:00:00Z", end: "2026-12-27T09:00:00Z", name: "edge-left" }),
    // Fully inside [v1, v2]: 2h
    run({ start: "2026-12-27T10:00:00Z", end: "2026-12-27T12:00:00Z", name: "mid" }),
    // Bounded run inside [v1, v2]: 1h
    run({ start: "2026-12-27T13:00:00Z", end: "2026-12-27T14:00:00Z", name: "mid-bound", exact: false, origin: "ssh" }),
    // Other project inside [v1, v2]: must NOT count toward proj-x
    run({ project: "proj-other", start: "2026-12-27T14:00:00Z", end: "2026-12-27T16:00:00Z", name: "other-proj" }),
    // Crosses v2 (18:00..19:00) -> 30m in [v1, v2], 30m after
    run({ start: "2026-12-27T18:00:00Z", end: "2026-12-27T19:00:00Z", name: "edge-right" }),
    // Open run started inside [v1, v2]
    run({ start: "2026-12-27T15:00:00Z", end: null, name: "open-in-win" }),
  ];
  const improvements: ImprovementRecord[] = [
    { project: "proj-x", from: "v0", to: "v1", time: "2026-12-27T08:30:00Z", gains: "+3% decode", source: "rep-1" },
    { project: "proj-x", from: "v1", to: "v2", time: "2026-12-27T18:30:00Z", gains: "+4% decode, +10% prefill", source: "rep-2" },
  ];
  const rep = summarizeGpuUse(runs, { improvements });
  assert.equal(rep.improvements.length, 1);
  const ic = rep.improvements[0];
  assert.equal(ic.from, "v1");
  assert.equal(ic.to, "v2");
  assert.equal(ic.windowS, 36000);
  // 1800 (edge-left) + 7200 (mid) + 1800 (edge-right) = 10800s (3.0h)
  assert.equal(ic.exactHeldS, 10800);
  assert.equal(ic.boundedHeldS, 3600);
  assert.equal(ic.boundedExtraS, 3600);
  assert.equal(ic.openCount, 1);
  assert.match(ic.note, /upper bound/i);

  const txt = formatGpuUseReport(rep);
  assert.match(txt, /upper bound/i);
  assert.match(txt, /v1 -> v2/);
  assert.match(txt, /\+4% decode/);
});

test("CLI `loom-pi gpu report` works and existing `loom-pi gpu usage` output is unchanged", () => {
  const dir = tmp("rdna-gpu-use-cli-");
  const sd = path.join(dir, ".loom-distro");
  fs.mkdirSync(sd, { recursive: true });
  fs.writeFileSync(path.join(dir, "loom-distro.json"), JSON.stringify({ model: "m", gpuLocks: { gpus: ["box-a"] } }));
  fs.writeFileSync(path.join(sd, "gpu-locks.log"), [
    j({ ts: "2026-12-22T00:00:00Z", gpu: "box-a", event: "acquire", id: "L1", who: "w", purpose: "p" }),
    j({ ts: "2026-12-22T00:30:00Z", gpu: "box-a", event: "release", id: "L1", who: "w", purpose: "p", heldS: 1800 }),
  ].join("\n") + "\n");
  const runsFile = path.join(dir, "runs.jsonl");
  fs.writeFileSync(runsFile, j({ gpu: "box-a", devices: [], start: "2026-12-22T01:00:00Z", end: "2026-12-22T01:30:00Z", who: "w", name: "ext", exit: 0, origin: "queue", exact: true, project: "proj-x" }) + "\n");
  const impFile = path.join(dir, "imp.jsonl");
  fs.writeFileSync(impFile, [
    j({ project: "proj-x", from: "v0", to: "v1", time: "2026-12-22T00:00:00Z", gains: "base", source: "s0" }),
    j({ project: "proj-x", from: "v1", to: "v2", time: "2026-12-22T02:00:00Z", gains: "+5%", source: "s1" }),
  ].join("\n") + "\n");

  const rJson = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts/launch.mjs"), "gpu", "report", "--locks", `proj-x=${sd}`, "--runs", runsFile, "--improvements", impFile, "--json"], { cwd: dir, encoding: "utf-8" });
  assert.equal(rJson.status, 0, rJson.stderr);
  const parsed = JSON.parse(rJson.stdout);
  assert.equal(parsed.total.exactHeldS, 3600);
  assert.equal(parsed.total.lockShareExact, 0.5);
  assert.equal(parsed.improvements.length, 1);
  assert.equal(parsed.improvements[0].exactHeldS, 3600);

  const rText = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts/launch.mjs"), "gpu", "report", "--locks", `proj-x=${sd}`, "--runs", runsFile, "--improvements", impFile], { cwd: dir, encoding: "utf-8" });
  assert.equal(rText.status, 0, rText.stderr);
  assert.match(rText.stdout, /box-a/);
  assert.match(rText.stdout, /upper bound/i);

  // Existing `loom-pi gpu usage` must remain completely unchanged.
  const rUsage = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts/launch.mjs"), "gpu", "usage"], { cwd: dir, encoding: "utf-8" });
  assert.equal(rUsage.status, 0, rUsage.stderr);
  assert.match(rUsage.stdout, /no box runs in the last 24 h \(box-runs\.jsonl\)/);
});

test("H1 fix 1: boundedExtraS and lockShare* use device-seconds while held stays machine wall-clock", () => {
  const mixed = summarizeGpuUse([
    run({ devices: ["dev0"], start: "2026-12-20T00:00:00Z", end: "2026-12-20T01:00:00Z", origin: "lock", exact: true, name: "d0" }),
    run({ devices: ["dev1"], start: "2026-12-20T00:00:00Z", end: "2026-12-20T01:00:00Z", origin: "ssh", exact: false, name: "d1" }),
  ]);
  assert.equal(mixed.total.exactHeldS, 3600);
  assert.equal(mixed.total.boundedHeldS, 3600);
  assert.equal(mixed.total.boundedExtraS, 3600);
  assert.equal(mixed.total.lockShareExact, 1);
  assert.equal(mixed.total.lockShareUpper, 0.5);
  const bothExact = summarizeGpuUse([
    run({ devices: ["dev0"], start: "2026-12-20T00:00:00Z", end: "2026-12-20T01:00:00Z", origin: "lock", exact: true, name: "d0" }),
    run({ devices: ["dev1"], start: "2026-12-20T00:00:00Z", end: "2026-12-20T01:00:00Z", origin: "ssh", exact: true, name: "d1" }),
  ]);
  assert.equal(bothExact.total.exactHeldS, 3600);
  assert.equal(bothExact.total.lockShareExact, 0.5);
  assert.equal(bothExact.total.lockShareUpper, 0.5);
  assert.match(formatGpuUseReport(mixed), /machine-held/i);
  assert.match(formatGpuUseReport(mixed), /dev-s/i);
});

test("H1 fix 2: readGpuUse passes LockSource.devicesOf to summarizeGpuUse for whole-box locks", () => {
  const dir = tmp("rdna-gpu-use-f2-");
  const sd = path.join(dir, ".loom-distro");
  fs.mkdirSync(sd, { recursive: true });
  fs.writeFileSync(path.join(sd, "gpu-locks.log"), [
    j({ ts: "2026-12-20T00:00:00Z", gpu: "box-a", event: "acquire", id: "L1", who: "w", purpose: "p" }),
    j({ ts: "2026-12-20T01:00:00Z", gpu: "box-a", event: "release", id: "L1", who: "w", purpose: "p", heldS: 3600 }),
  ].join("\n") + "\n");
  const rep = readGpuUse({ locks: [{ stateDir: sd, project: "proj-x", devicesOf: () => ["dev0", "dev1"] }] });
  assert.deepEqual(rep.byMachine["box-a"].perDeviceExactS, { dev0: 3600, dev1: 3600 });
});

test("H1 fix 3: cancelled leases with remoteMayRun count as open", () => {
  const dir = tmp("rdna-gpu-use-f3-");
  const sd = path.join(dir, ".loom-distro");
  const evDir = path.join(sd, "rdna-admission", "v1");
  fs.mkdirSync(evDir, { recursive: true });
  fs.writeFileSync(path.join(sd, "gpu-locks.log"), [
    j({ ts: "2026-12-20T00:00:00Z", gpu: "box-a", event: "acquire", id: "L-open", who: "w", purpose: "rem-may-run" }),
    j({ ts: "2026-12-20T01:00:00Z", gpu: "box-a", event: "acquire", id: "L-done", who: "w", purpose: "rem-stopped" }),
  ].join("\n") + "\n");
  fs.writeFileSync(path.join(evDir, "events.jsonl"), [
    j({ version: 1, eventId: "e1", runId: "r1", ts: "2026-12-20T00:00:00Z", project: "proj-x", type: "leased", leaseId: "L-open", gpu: "box-a", who: "w" }),
    j({ version: 1, eventId: "e2", runId: "r1", ts: "2026-12-20T00:05:00Z", project: "proj-x", type: "cancelled", jobName: "j1", remoteMayRun: true, why: "job_stop" }),
    j({ version: 1, eventId: "e3", runId: "r2", ts: "2026-12-20T01:00:00Z", project: "proj-x", type: "leased", leaseId: "L-done", gpu: "box-a", who: "w" }),
    j({ version: 1, eventId: "e4", runId: "r2", ts: "2026-12-20T01:05:00Z", project: "proj-x", type: "cancelled", jobName: "j2", remoteMayRun: false, why: "job_stop" }),
  ].join("\n") + "\n");
  const rep = readGpuUse({ locks: [{ stateDir: sd, project: "proj-x" }] });
  assert.equal(rep.total.openCount, 1);
  assert.deepEqual(rep.open.map((r) => r.id), ["L-open"]);
  assert.equal(rep.total.runsBounded, 1);
  assert.equal(rep.total.boundedHeldS, 300);
});

test("H1 fix 8: broken event lines in rdna events.jsonl are counted into brokenLines", () => {
  const dir = tmp("rdna-gpu-use-f8-");
  const sd = path.join(dir, ".loom-distro");
  const evDir = path.join(sd, "rdna-admission", "v1");
  fs.mkdirSync(evDir, { recursive: true });
  fs.writeFileSync(path.join(sd, "gpu-locks.log"), "");
  fs.writeFileSync(path.join(evDir, "events.jsonl"), "{torn event line 1\nnot-json-2\n");
  const rep = readGpuUse({ locks: [{ stateDir: sd, project: "proj-x" }] });
  assert.equal(rep.brokenLines, 2);
});

test("H1 fix 4: open runs started before since or improvement window count whenever startMs <= untilMs", () => {
  const runs: GpuRunRecord[] = [
    run({ start: "2026-12-26T23:00:00Z", end: null, name: "prior-open" }),
    run({ start: "2026-12-27T10:00:00Z", end: "2026-12-27T11:00:00Z", name: "in-win" }),
    run({ start: "2026-12-28T01:00:00Z", end: null, name: "after-until" }),
  ];
  const improvements: ImprovementRecord[] = [
    { project: "proj-x", from: "v0", to: "v1", time: "2026-12-27T08:00:00Z", gains: "base", source: "s0" },
    { project: "proj-x", from: "v1", to: "v2", time: "2026-12-27T18:00:00Z", gains: "+5%", source: "s1" },
  ];
  const rep = summarizeGpuUse(runs, { since: "2026-12-27T00:00:00Z", until: "2026-12-28T00:00:00Z", improvements });
  assert.equal(rep.total.openCount, 1);
  assert.equal(rep.improvements[0].openCount, 1);
  assert.equal(rep.byDay["2026-12-27"].openCount, 1);
  assert.equal(rep.byMachineDay["box-a 2026-12-27"].openCount, 1);
  assert.equal(rep.byDay["2026-12-26"], undefined);
});

test("H1 fix 5: timezone-less date-times count as broken lines; invalid since/until throw", () => {
  const parsed = parseGpuRuns([
    j({ gpu: "box-a", devices: [], start: "2026-12-27T20:00:00", end: "2026-12-27T21:00:00", who: "w", name: "no-tz", origin: "q", exact: true }),
    j({ gpu: "box-a", devices: [], start: "2026-12-27T12:00:00-08:00", end: "2026-12-27T13:00:00-08:00", who: "w", name: "with-tz", origin: "q", exact: true }),
  ]);
  assert.equal(parsed.runs.length, 1);
  assert.equal(parsed.brokenLines, 1);
  assert.equal(parsed.runs[0].name, "with-tz");
  assert.throws(() => summarizeGpuUse([], { since: "not-a-date" }), /since/i);
  assert.throws(() => summarizeGpuUse([], { until: "2026-12-27T20:00:00" }), /until/i);
  const badCli = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts/launch.mjs"), "gpu", "report", "--since", "not-a-date"], { cwd: ROOT, encoding: "utf-8" });
  assert.notEqual(badCli.status, 0);
});

test("H1 fix 6: dedupRuns updates project/devices/startMs on upgrade and never merges distinct non-empty ids", () => {
  const up = summarizeGpuUse([
    run({ id: "run-9", devices: [], start: "2026-12-20T12:00:00Z", end: null, project: "unknown", name: "j" }),
    run({ id: "run-9", devices: ["dev0"], start: "2026-12-20T12:01:00Z", end: "2026-12-20T12:11:00Z", project: "proj-x", name: "j" }),
  ]);
  assert.equal(up.duplicatesDropped, 1);
  assert.equal(up.byProject["proj-x"].exactHeldS, 600);
  assert.equal(up.byProject["unknown"], undefined);
  assert.deepEqual(up.byMachine["box-a"].perDeviceExactS, { dev0: 600 });

  const distinct = summarizeGpuUse([
    run({ id: "A", devices: ["dev0"], start: "2026-12-20T12:00:00Z", end: "2026-12-20T12:10:00Z", who: "w", name: "job" }),
    run({ id: "B", devices: ["dev0"], start: "2026-12-20T12:00:00Z", end: "2026-12-20T12:10:00Z", who: "w", name: "job" }),
  ]);
  assert.equal(distinct.duplicatesDropped, 0);
  assert.equal(distinct.total.runsExact, 2);
  assert.equal(distinct.overlaps.length, 1);
});
