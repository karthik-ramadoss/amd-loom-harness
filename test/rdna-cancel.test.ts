// Cancel accounting test: job_stop on a running two-device safeRun job ends our side only. Both devices stay locked until
// the box says the job has ended or its limit has passed; gpu-locks.log and box-runs.jsonl stay untouched. It emits shadow `cancelled` (remoteMayRun: true) joined by the same runId, and bills each device ONCE in
// readLeases (never double-billed by clear). Also proves cancelling a queued job bills 0 leases.
//
//   node --test test/rdna-cancel.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { detachHolder, gpuStatus, tryAcquire, release } from "../lib/gpulock.ts";
import { readRdnaEvents } from "../lib/rdna/events.ts";
import { readLeases, summarizeLeases } from "../lib/rdna/leases.ts";
import { tmp } from "./helpers.ts";

function fakeCancelWorld() {
  const ws = tmp("rdna-canc-");
  const remote = tmp("rdna-crem-");
  const bin = path.join(remote, "bin");
  const locks = path.join(remote, "locks");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(locks, "jobs"), { recursive: true });
  const w = (f: string, body: string) => {
    fs.writeFileSync(path.join(bin, f), body);
    fs.chmodSync(path.join(bin, f), 0o755);
  };
  w("ssh", `#!/bin/bash\nfor last; do :; done\nexec bash -c "$last"\n`);
  w("bg", `#!/bin/bash\ntag=$1\nJ=${locks}/jobs\necho "started" > $J/$tag.log\necho "99999 $J/$tag.log"\n`);
  // Always stays running (returns 124 after a brief pause) so job_stop cancels mid-run.
  w("wait", `#!/bin/bash\nsleep 0.2\nexit 124\n`);
  fs.writeFileSync(path.join(remote, "long.sh"), "echo running\n");
  fs.writeFileSync(
    path.join(ws, "loom-distro.json"),
    JSON.stringify({
      workspace: ".",
      model: "cancel-model",
      jobs: { box: true },
      rdnaAdmission: { mode: "shadow" },
      boxes: [{ name: "dualbox", host: "u@box", sshBin: "bash", sshArgs: [path.join(bin, "ssh")], devices: ["igpu", "dgpu"], safeRun: { bg: `bash ${path.join(bin, "bg")}`, wait: `bash ${path.join(bin, "wait")}`, locks, denyOnFault: false } }],
    }),
  );
  return { ws, remote, sd: path.join(ws, ".loom-distro") };
}

test("job_stop on a running two-device job keeps both devices until the job on the box has ended and bills each device once as cancelled", async () => {
  const { ws, remote, sd } = fakeCancelWorld();
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {}, events: { on() {}, emit() {} } };
  (await import("../extensions/jobs.ts")).default(pi);
  for (const f of handlers.session_start ?? []) await f({}, { cwd: ws });

  try {
    // 1. Start a two-device job and wait until it holds both devices and has detached its remote lock.
    const startRes = await tools.job_start.execute("1", { name: "dual-job", cmd: `bash ${remote}/long.sh`, box: "dualbox", device: "both", stage: "gate", lever: "lev-c" }, undefined, undefined, { cwd: ws });
    assert.match(startRes.content[0].text, /started dual-job/);
    for (let i = 0; i < 200; i++) {
      const st = gpuStatus(sd, "dualbox");
      if (st.holders.length === 1 && st.holders[0].devices?.length === 2 && st.holders[0].detached) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(gpuStatus(sd, "dualbox").holders.length, 1, "dual-job should hold the two-device lock");

    // 2. Also start a second job queued behind dual-job, then stop the queued one first (0 leases billed).
    await tools.job_start.execute("2", { name: "queued-job", cmd: `bash ${remote}/long.sh`, box: "dualbox", device: "igpu", stage: "screen" }, undefined, undefined, { cwd: ws });
    for (let i = 0; i < 200 && gpuStatus(sd, "dualbox").waiters.length < 1; i++) await new Promise((r) => setTimeout(r, 50));
    const stopQ = await tools.job_stop.execute("3", { name: "queued-job" });
    assert.equal(stopQ.content[0].text, "stopped queued-job");

    // 3. Stop the running two-device job via job_stop.
    const stopR = await tools.job_stop.execute("4", { name: "dual-job" });
    assert.equal(stopR.content[0].text, "stopped dual-job here; on the box it may run until its limit");

    // 4. Remote job may still run: detached lock holds both devices until the box says it ended or expiresAt passes.
    const blocked = tryAcquire(sd, "dualbox:dgpu+igpu", { who: "next-lane", purpose: "next run", priority: "trial", timing: true });
    assert.equal(blocked.ok, false, "detached lock protects both devices while the remote job may still run");
    detachHolder(sd, "dualbox", gpuStatus(sd, "dualbox").holders[0].id, new Date(Date.now() - 1000).toISOString());
    const next = tryAcquire(sd, "dualbox:dgpu+igpu", { who: "next-lane", purpose: "next run", priority: "trial", timing: true }, { id: blocked.id });
    assert.equal(next.ok, true, "once the detached lock expires, both devices are free for the next run");
    assert.equal(release(sd, "dualbox:dgpu+igpu", next.id), true);

    // 5. Existing files stay untouched: no row in box-runs.jsonl for cancelled runs, clear line has no devices field.
    assert.equal(fs.existsSync(path.join(sd, "box-runs.jsonl")), false, "cancelled job writes no row to box-runs.jsonl");
    const lockLines = fs.readFileSync(path.join(sd, "gpu-locks.log"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    const clearLine = lockLines.find((l) => l.event === "clear");
    assert.ok(clearLine, "next caller wrote clear line");
    assert.equal("devices" in clearLine, false, "existing gpu-locks.log clear format stays untouched");

    // 6. Shadow events join proposed, leased, cancelled (remoteMayRun: true), released (clear) under one runId.
    const { events } = readRdnaEvents(sd);
    const dualProp = events.find((e) => e.type === "proposed" && (e as any).jobName === "dual-job") as any;
    assert.ok(dualProp);
    const dualEvs = events.filter((e) => e.runId === dualProp.runId);
    assert.deepEqual(dualEvs.map((e) => e.type), ["proposed", "leased", "cancelled", "released"]);
    const cancEv = dualEvs.find((e) => e.type === "cancelled") as any;
    assert.equal(cancEv.remoteMayRun, true);

    // 7. Lease accounting bills dual-job ONCE per device (ended: "cancelled", remoteMayRun: true), queued-job 0 times,
    //    and next-lane once as exact release; clear is NOT double-billed into upperBound.
    const parsed = readLeases(sd);
    assert.equal(parsed.leases.length, 2, "only dual-job and next-lane acquired locks; queued-job billed 0 leases");
    const dualLease = parsed.leases.find((l) => l.runId === dualProp.runId)!;
    assert.equal(dualLease.ended, "cancelled");
    assert.equal(dualLease.remoteMayRun, true);
    assert.deepEqual(dualLease.devices, ["dgpu", "igpu"]);
    assert.deepEqual(Object.keys(dualLease.perDeviceS).sort(), ["dualbox:dgpu", "dualbox:igpu"]);
    assert.equal(dualLease.perDeviceS["dualbox:dgpu"], dualLease.heldS);
    assert.equal(dualLease.perDeviceS["dualbox:igpu"], dualLease.heldS);

    const sum = summarizeLeases(parsed);
    assert.equal(sum.cancelled.count, 1);
    assert.equal(sum.cancelled.remoteMayRunCount, 1);
    assert.equal(sum.exact.count, 1);
    assert.equal(sum.upperBound.count, 0, "cancelled lease must not also be billed as clear upperBound");
  } finally {
    for (const f of handlers.session_shutdown ?? []) await f({}, {});
  }
});
