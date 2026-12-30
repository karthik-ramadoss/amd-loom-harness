// Lease accounting from gpu-locks.log (lib/rdna/leases.ts): one lease per lock id, per-device billing for two-device
// runs, deduplication across release+clear and duplicates, torn lines skipped, cross-lane clear joining, cancelled
// shadow leases (ended "cancelled", remoteMayRun: true, once per device), and exact vs upper-bound clear separation.
// Also proves `loom-pi gpu usage` output is unchanged.
//
//   node --test test/rdna-leases.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../lib/config.ts";
import { tryAcquire } from "../lib/gpulock.ts";
import { readRdnaEvents } from "../lib/rdna/events.ts";
import { parseLeases, readLeases, summarizeLeases } from "../lib/rdna/leases.ts";
import { tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const j = (o: Record<string, unknown>) => JSON.stringify(o);

test("single-device and two-device leases: coupled run costs its seconds on each device once", () => {
  const lines = [
    j({ ts: "2026-12-20T00:00:00Z", gpu: "dualbox", event: "acquire", id: "L1", who: "lane-a", purpose: "bench", priority: "trial", timing: true, devices: ["igpu"], waitedS: 2 }),
    j({ ts: "2026-12-20T00:01:00Z", gpu: "dualbox", event: "release", id: "L1", who: "lane-a", purpose: "bench", priority: "trial", timing: true, devices: ["igpu"], heldS: 60 }),
    j({ ts: "2026-12-20T00:02:00Z", gpu: "dualbox", event: "acquire", id: "L2", who: "lane-b", purpose: "dual", priority: "trial", timing: true, devices: ["igpu", "dgpu"], waitedS: 5 }),
    j({ ts: "2026-12-20T00:03:00Z", gpu: "dualbox", event: "release", id: "L2", who: "lane-b", purpose: "dual", priority: "trial", timing: true, devices: ["igpu", "dgpu"], heldS: 60 }),
  ];
  const parsed = parseLeases(lines);
  assert.equal(parsed.tornLines, 0);
  assert.equal(parsed.leases.length, 2);

  const l2 = parsed.leases.find((l) => l.id === "L2")!;
  assert.deepEqual(l2.devices, ["dgpu", "igpu"]);
  assert.equal(l2.heldS, 60);
  assert.equal(l2.exact, true);
  assert.equal(l2.ended, "release");
  assert.deepEqual(l2.perDeviceS, { "dualbox:dgpu": 60, "dualbox:igpu": 60 });

  const sum = summarizeLeases(parsed);
  assert.equal(sum.exact.count, 2);
  assert.equal(sum.exact.wallS, 120);
  assert.equal(sum.exact.totalDeviceS, 180);
  assert.deepEqual(sum.exact.perDeviceS, { "dualbox:igpu": 120, "dualbox:dgpu": 60 });
  assert.equal(sum.cancelled.count, 0);
  assert.equal(sum.upperBound.count, 0);
  assert.equal(sum.upperBound.totalDeviceS, 0);
});

test("deduplication and torn lines: release+clear billed once (release wins), duplicate rows billed once, torn lines counted", () => {
  const lines = [
    j({ ts: "2026-12-20T01:00:00Z", gpu: "dualbox", event: "acquire", id: "L-both", who: "lane-a", purpose: "gate", devices: ["igpu", "dgpu"] }),
    '{"ts":"2026-12-20T01:00:30Z","gpu":"dualbox","event":"relea', // torn line
    j({ ts: "2026-12-20T01:01:00Z", gpu: "dualbox", event: "release", id: "L-both", who: "lane-a", purpose: "gate", devices: ["igpu", "dgpu"], heldS: 60 }),
    j({ ts: "2026-12-20T01:02:00Z", gpu: "dualbox", event: "clear", id: "L-both", who: "lane-a", purpose: "gate", heldS: 900, why: "holder pid 123 died" }),
    j({ ts: "2026-12-20T01:01:05Z", gpu: "dualbox", event: "release", id: "L-both", who: "lane-a", purpose: "gate", devices: ["igpu", "dgpu"], heldS: 65 }),
    "not json at all",
    j({ ts: "2026-12-20T02:00:00Z", gpu: "dualbox", event: "acquire", id: "L-dup-clr", who: "lane-b", purpose: "sweep", devices: ["dgpu"] }),
    j({ ts: "2026-12-20T02:10:00Z", gpu: "dualbox", event: "clear", id: "L-dup-clr", who: "lane-b", purpose: "sweep", heldS: 600, why: "holder pid 456 died" }),
    j({ ts: "2026-12-20T02:15:00Z", gpu: "dualbox", event: "clear", id: "L-dup-clr", who: "lane-b", purpose: "sweep", heldS: 900, why: "holder pid 456 died" }),
  ];
  const parsed = parseLeases(lines);
  assert.equal(parsed.tornLines, 2);
  assert.equal(parsed.leases.length, 2);

  const both = parsed.leases.find((l) => l.id === "L-both")!;
  assert.equal(both.ended, "release");
  assert.equal(both.exact, true);
  assert.equal(both.heldS, 60);
  assert.deepEqual(both.perDeviceS, { "dualbox:dgpu": 60, "dualbox:igpu": 60 });

  const dupClr = parsed.leases.find((l) => l.id === "L-dup-clr")!;
  assert.equal(dupClr.ended, "clear");
  assert.equal(dupClr.exact, false);
  assert.equal(dupClr.clearKind, "holder-died");
  assert.equal(dupClr.heldS, 600);
  assert.deepEqual(dupClr.perDeviceS, { "dualbox:dgpu": 600 });

  const sum = summarizeLeases(parsed);
  assert.equal(sum.exact.count, 1);
  assert.equal(sum.exact.totalDeviceS, 120);
  assert.equal(sum.upperBound.count, 1);
  assert.equal(sum.upperBound.totalDeviceS, 600);
  assert.equal(sum.tornLines, 2);
});

test("cancelled shadow event ends two-device lease at cancel time once per device with remoteMayRun and beats late clear", () => {
  const lines = [
    j({ ts: "2026-12-20T06:00:00Z", gpu: "dualbox", event: "acquire", id: "L-canc", who: "lane-a", purpose: "dual", devices: ["igpu", "dgpu"] }),
    // Clear happens 2 hours later without devices; lease must end at cancelled.ts (45s), NOT 7200s.
    j({ ts: "2026-12-20T08:00:00Z", gpu: "dualbox", event: "clear", id: "L-canc", who: "lane-a", purpose: "dual", heldS: 7200, why: "holder pid 777 died" }),
  ];
  const events: any[] = [
    { version: 1, eventId: "e1", runId: "R-canc", ts: "2026-12-20T06:00:00Z", project: "m", type: "leased", leaseId: "L-canc", gpu: "dualbox", devices: ["dgpu", "igpu"], who: "lane-a" },
    { version: 1, eventId: "e2", runId: "R-canc", ts: "2026-12-20T06:00:45Z", project: "m", type: "cancelled", jobName: "j1", box: "dualbox", remoteMayRun: true, why: "job_stop" },
    // Queued job cancelled without ever acquiring a lock: must bill 0 leases.
    { version: 1, eventId: "e3", runId: "R-queued", ts: "2026-12-20T06:01:00Z", project: "m", type: "cancelled", jobName: "j2", box: "dualbox", remoteMayRun: true, why: "job_stop" },
  ];
  const parsed = parseLeases(lines, { events });
  assert.equal(parsed.leases.length, 1);
  const c = parsed.leases[0];
  assert.equal(c.id, "L-canc");
  assert.equal(c.runId, "R-canc");
  assert.equal(c.ended, "cancelled");
  assert.equal(c.endedAt, "2026-12-20T06:00:45Z");
  assert.equal(c.heldS, 45);
  assert.equal(c.remoteMayRun, true);
  assert.equal(c.exact, false, "remoteMayRun means GPU seconds are unknown even though lock seconds are exact");
  assert.deepEqual(c.perDeviceS, { "dualbox:dgpu": 45, "dualbox:igpu": 45 });

  const sum = summarizeLeases(parsed);
  assert.equal(sum.exact.count, 0);
  assert.equal(sum.upperBound.count, 0, "late clear must not double-bill into upperBound");
  assert.equal(sum.cancelled.count, 1);
  assert.equal(sum.cancelled.remoteMayRunCount, 1);
  assert.equal(sum.cancelled.wallS, 45);
  assert.equal(sum.cancelled.totalDeviceS, 90);
  assert.deepEqual(sum.cancelled.perDeviceS, { "dualbox:dgpu": 45, "dualbox:igpu": 45 });
});

test("clear leases are kept strictly separate as upper bounds (holder-died and detached-expired) and join cross-lane logs", () => {
  const sdA = tmp("rdna-la-");
  const sdB = tmp("rdna-lb-");
  // Lane A acquires two devices, then dies; Lane B's clearDead writes the clear row (without devices) in Lane B's log.
  fs.writeFileSync(
    path.join(sdA, "gpu-locks.log"),
    [
      j({ ts: "2026-12-20T03:00:00Z", gpu: "dualbox", event: "acquire", id: "L-cross", who: "lane-a", purpose: "prof", devices: ["igpu", "dgpu"] }),
      j({ ts: "2026-12-20T04:00:00Z", gpu: "winbox", event: "acquire", id: "L-det", who: "lane-a", purpose: "mb" }),
      j({ ts: "2026-12-20T05:00:00Z", gpu: "local", event: "acquire", id: "L-open", who: "lane-a", purpose: "live" }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(sdB, "gpu-locks.log"),
    [
      j({ ts: "2026-12-20T09:00:00Z", gpu: "dualbox", event: "clear", id: "L-cross", who: "lane-a", purpose: "prof", heldS: 21600, why: "holder pid 999 died" }),
      j({ ts: "2026-12-20T05:30:00Z", gpu: "winbox", event: "clear", id: "L-det", who: "lane-a", purpose: "mb", heldS: 5400, why: "detached lock expired at 2026-12-20T05:30:00Z" }),
    ].join("\n") + "\n",
  );

  const parsed = readLeases([sdA, sdB]);
  assert.equal(parsed.leases.length, 3);
  const cross = parsed.leases.find((l) => l.id === "L-cross")!;
  assert.deepEqual(cross.devices, ["dgpu", "igpu"], "devices inherited from lane-a acquire");
  assert.equal(cross.ended, "clear");
  assert.equal(cross.exact, false);
  assert.equal(cross.clearKind, "holder-died");
  assert.deepEqual(cross.perDeviceS, { "dualbox:dgpu": 21600, "dualbox:igpu": 21600 });

  const det = parsed.leases.find((l) => l.id === "L-det")!;
  assert.equal(det.clearKind, "detached-expired");
  assert.equal(det.exact, false);
  assert.deepEqual(det.perDeviceS, { winbox: 5400 });

  const open = parsed.leases.find((l) => l.id === "L-open")!;
  assert.equal(open.ended, "open");
  assert.equal(open.exact, false);
  assert.equal(open.heldS, undefined);

  const sum = summarizeLeases(parsed);
  assert.equal(sum.exact.count, 0);
  assert.equal(sum.exact.totalDeviceS, 0);
  assert.equal(sum.upperBound.count, 2);
  assert.equal(sum.upperBound.totalDeviceS, 21600 * 2 + 5400);
  assert.deepEqual(sum.upperBound.byReason, { "holder-died": 1, "detached-expired": 1, unknown: 0 });
  assert.deepEqual(sum.open, { count: 1, ids: ["L-open"] });
});

test("whole-box lock without devices expands via devicesOf when configured", () => {
  const lines = [
    j({ ts: "2026-12-20T00:00:00Z", gpu: "dualbox", event: "acquire", id: "L-whole", who: "lane-a", purpose: "whole" }),
    j({ ts: "2026-12-20T00:02:00Z", gpu: "dualbox", event: "release", id: "L-whole", who: "lane-a", purpose: "whole", heldS: 120 }),
  ];
  const parsed = parseLeases(lines, { devicesOf: (g) => (g === "dualbox" ? ["igpu", "dgpu"] : undefined) });
  assert.deepEqual(parsed.leases[0].perDeviceS, { "dualbox:dgpu": 120, "dualbox:igpu": 120 });
});

test("whole-box shadow lock cleared by another process with no box config still bills each device", () => {
  const root = tmp("rdna-xproc-");
  const locksRoot = path.join(root, "locks");
  const wsA = path.join(root, "a");
  const wsB = path.join(root, "b");
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.writeFileSync(path.join(wsA, "loom-distro.json"), JSON.stringify({ workspace: ".", locks: { root: locksRoot }, rdnaAdmission: { mode: "shadow" }, boxes: [{ name: "dualbox", host: "u@b", devices: ["igpu", "dgpu"] }] }));
  fs.writeFileSync(path.join(wsB, "loom-distro.json"), JSON.stringify({ workspace: ".", locks: { root: locksRoot } }));

  const cfgA = loadConfig(wsA);
  const dead = spawnSync(process.execPath, ["-e", ""]);
  const acq = tryAcquire(cfgA.stateDir, "dualbox", { who: "lane-a", purpose: "whole-box", priority: "trial", timing: true, pid: dead.pid! });
  assert.equal(acq.ok, true);

  // Separate process loads only wsB (no boxes, no wsA config) and clears wsA's dead holder.
  const child = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "-e",
      `
        const { loadConfig } = await import(${JSON.stringify(path.join(ROOT, "lib", "config.ts"))});
        const { tryAcquire, release } = await import(${JSON.stringify(path.join(ROOT, "lib", "gpulock.ts"))});
        const { readLeases } = await import(${JSON.stringify(path.join(ROOT, "lib", "rdna", "leases.ts"))});
        const cfgB = loadConfig(${JSON.stringify(wsB)});
        const r = tryAcquire(cfgB.stateDir, "dualbox", { who: "lane-b", purpose: "next", priority: "trial", timing: true });
        if (!r.ok) throw new Error("expected acquire after clear");
        release(cfgB.stateDir, "dualbox", r.id);
        const parsed = readLeases([${JSON.stringify(cfgA.stateDir)}, cfgB.stateDir]);
        const cleared = parsed.leases.find((l) => l.id === ${JSON.stringify(acq.id)});
        console.log(JSON.stringify(cleared));
      `,
    ],
    { encoding: "utf-8" },
  );
  assert.equal(child.status, 0, child.stderr);
  const cleared = JSON.parse(child.stdout.trim());
  assert.deepEqual(cleared.devices, ["dgpu", "igpu"]);
  assert.deepEqual(Object.keys(cleared.perDeviceS).sort(), ["dualbox:dgpu", "dualbox:igpu"]);

  // Shadow released (clear) event emitted by the other process must also bill each device, not bare "dualbox".
  const relEv = readRdnaEvents(cfgA.stateDir).events.find((e) => e.type === "released" && (e as any).leaseId === acq.id) as any;
  assert.ok(relEv);
  assert.equal(relEv.ended, "clear");
  assert.deepEqual(relEv.devices, ["dgpu", "igpu"]);
  assert.deepEqual(Object.keys(relEv.perDeviceS).sort(), ["dualbox:dgpu", "dualbox:igpu"]);

  // Existing gpu-locks.log stays untouched (no devices added to whole-box acquire or clear).
  const acqRow = JSON.parse(fs.readFileSync(path.join(cfgA.stateDir, "gpu-locks.log"), "utf-8").trim().split("\n")[0]);
  assert.equal("devices" in acqRow, false);
});

test("loom-pi gpu usage prints what it printed before (unchanged with rdnaAdmission off or shadow)", () => {
  const ws = tmp("rdna-usage-");
  const sd = path.join(ws, ".loom-distro");
  fs.mkdirSync(sd, { recursive: true });
  const now = Date.now();
  const at = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
  fs.writeFileSync(
    path.join(sd, "box-runs.jsonl"),
    j({ ts: at(10), tag: "t1", box: "dualbox", devices: ["igpu"], who: "lane-a", stage: "gate", priority: "quality", exit: 0, verdict: "done", phases: { queued: at(15), acquired: at(14), released: at(10) }, waitS: 60, gpuS: 240 }) + "\n",
  );
  const runUsage = () =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/launch.mjs`, "gpu", "usage", "--hours", "2"], { cwd: ws, encoding: "utf-8" });

  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  const off = runUsage();
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stdout, /^box usage, last 2 h \(box-runs\.jsonl\):\n  dualbox: busy /);

  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", rdnaAdmission: { mode: "shadow" } }));
  const shadow = runUsage();
  assert.equal(shadow.status, 0, shadow.stderr);
  assert.equal(shadow.stdout, off.stdout);
});
