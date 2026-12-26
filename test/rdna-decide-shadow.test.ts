// Integration tests for R4 shadow wrapper + `decided` event:
// 5-minute timeoutS gate (<300s or omitted => no decided event), live repeat_command across
// jobs (same bytes vs edited script vs different device vs missing script), live family_review,
// direct runBoxStep hook, and guardRdna resilience on corrupted state.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/rdna-decide-shadow.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../lib/config.ts";
import { JobStore } from "../lib/jobs.ts";
import { rdnaDegradedCount, readRdnaEvents, type RdnaDecidedEvent, type RdnaProposedEvent } from "../lib/rdna/events.ts";
import { runBoxStep } from "../lib/transport-saferun.ts";
import { tmp } from "./helpers.ts";

function setupWorkspace(mode: "off" | "shadow") {
  const ws = tmp(`rdna-dec-${mode}-`);
  const remote = tmp(`rdna-drem-${mode}-`);
  const bin = path.join(remote, "bin");
  const locks = path.join(remote, "locks");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(locks, "jobs"), { recursive: true });
  const w = (f: string, body: string) => {
    fs.writeFileSync(path.join(bin, f), body);
    fs.chmodSync(path.join(bin, f), 0o755);
  };
  w("ssh", `#!/bin/bash\nfor last; do :; done\nexec bash -c "$last"\n`);
  w(
    "bg",
    `#!/bin/bash
tag=$1; shift; while [ "$1" != "--" ]; do shift; done; shift
J=${locks}/jobs
( "$@" > $J/$tag.out 2>&1; rc=$?; cat $J/$tag.out > $J/$tag.log; echo $rc > $J/$tag.rc ) &
echo "$! $J/$tag.log"
`,
  );
  w("wait", `#!/bin/bash\nJ=${locks}/jobs; for i in $(seq 1 40); do [ -e $J/$1.rc ] && { cat $J/$1.log; exit $(cat $J/$1.rc); }; sleep 0.05; done; exit 124\n`);
  fs.writeFileSync(
    path.join(ws, "loom-distro.json"),
    JSON.stringify({
      workspace: ".",
      model: "dec-test",
      jobs: { box: true },
      boxRun: { lookAhead: false, deepPreflight: false },
      rdnaAdmission: { mode },
      boxes: [{ name: "dualbox", host: "u@box", sshBin: "bash", sshArgs: [path.join(bin, "ssh")], devices: ["igpu", "dgpu"], safeRun: { bg: `bash ${path.join(bin, "bg")}`, wait: `bash ${path.join(bin, "wait")}`, locks, denyOnFault: false } }],
    }),
  );
  return { ws, remote, sd: path.join(ws, ".loom-distro") };
}

async function bootTools(ws: string) {
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {}, events: { on() {}, emit() {} } };
  (await import("../extensions/jobs.ts")).default(pi);
  (await import("../extensions/compaction.ts")).default(pi);
  for (const f of handlers.session_start ?? []) await f({}, { cwd: ws });
  const store = new JobStore(path.join(ws, ".loom-distro", "jobs"));
  const runJob = async (p: Record<string, unknown>) => {
    await tools.job_start.execute("t", p, undefined, undefined, { cwd: ws });
    const name = String(p.name);
    for (let i = 0; i < 300 && (!store.status(name) || store.status(name)?.state === "running"); i++) await new Promise((r) => setTimeout(r, 50));
    return store.status(name)!;
  };
  const shutdown = async () => { for (const f of handlers.session_shutdown ?? []) await f({}, {}); };
  return { tools, runJob, shutdown };
}

test("shadow decided: 5-min timeoutS gate, live repeat_command, script edit, device diff, missing script, and family_review", async () => {
  const { ws, remote, sd } = setupWorkspace("shadow");
  const script = path.join(remote, "bench.sh");
  fs.writeFileSync(script, "echo v1\n");
  const { tools, runJob, shutdown } = await bootTools(ws);
  try {
    // 1. Short jobs (<300s or omitted) emit NO decided event.
    await runJob({ name: "j-omit", cmd: `bash ${script}`, box: "dualbox", device: "igpu" });
    await runJob({ name: "j-short", cmd: `bash ${script}`, box: "dualbox", device: "igpu", timeoutS: 299 });
    let evs = readRdnaEvents(sd).events;
    assert.equal(evs.filter((e) => e.type === "decided").length, 0, "no decided event under 300s");

    // 2. First >=300s job emits proposed immediately followed by decided (unknown: no pre-run roof).
    await runJob({ name: "j-long1", cmd: `bash ${script}`, box: "dualbox", device: "igpu", timeoutS: 300, lever: "@k_dec_moe a1" });
    evs = readRdnaEvents(sd).events;
    const p1Idx = evs.findIndex((e): e is RdnaProposedEvent => e.type === "proposed" && e.jobName === "j-long1");
    assert.ok(p1Idx >= 0);
    const d1 = evs[p1Idx + 1] as RdnaDecidedEvent;
    assert.equal(d1?.type, "decided", "decided written immediately after proposed");
    assert.equal(d1.runId, evs[p1Idx].runId);
    assert.equal(d1.decision, "unknown");

    // 3. Exact repeat of j-long1 -> repeat_command tying to j-long1's runId.
    await runJob({ name: "j-long2", cmd: `bash ${script}`, box: "dualbox", device: "igpu", timeoutS: 600, lever: "@k_dec_moe a1" });
    evs = readRdnaEvents(sd).events;
    const p2 = evs.find((e): e is RdnaProposedEvent => e.type === "proposed" && e.jobName === "j-long2")!;
    const d2 = evs.find((e): e is RdnaDecidedEvent => e.type === "decided" && e.runId === p2.runId)!;
    assert.equal(d2.decision, "repeat_command");
    assert.ok(d2.evidenceIds.includes(evs[p1Idx].runId!));

    // 4. Editing script bytes breaks repeat_command.
    fs.writeFileSync(script, "echo v2\n");
    await runJob({ name: "j-edit", cmd: `bash ${script}`, box: "dualbox", device: "igpu", timeoutS: 600, lever: "@k_dec_moe a2" });
    evs = readRdnaEvents(sd).events;
    const p3 = evs.find((e): e is RdnaProposedEvent => e.type === "proposed" && e.jobName === "j-edit")!;
    const d3 = evs.find((e): e is RdnaDecidedEvent => e.type === "decided" && e.runId === p3.runId)!;
    assert.notEqual(d3.decision, "repeat_command");

    // 5. Same edited script on another device (dgpu) is NOT repeat_command.
    await runJob({ name: "j-otherdev", cmd: `bash ${script}`, box: "dualbox", device: "dgpu", timeoutS: 600, lever: "@k_dec_moe a2" });
    evs = readRdnaEvents(sd).events;
    const p4 = evs.find((e): e is RdnaProposedEvent => e.type === "proposed" && e.jobName === "j-otherdev")!;
    const d4 = evs.find((e): e is RdnaDecidedEvent => e.type === "decided" && e.runId === p4.runId)!;
    assert.notEqual(d4.decision, "repeat_command");

    // 6. Missing/unreadable script gives unknown naming the script, never repeat_command.
    await runJob({ name: "j-missing", cmd: `bash ${remote}/no-such-script.sh`, box: "dualbox", device: "igpu", timeoutS: 600, lever: "@k_dec_moe a3" });
    evs = readRdnaEvents(sd).events;
    const p5 = evs.find((e): e is RdnaProposedEvent => e.type === "proposed" && e.jobName === "j-missing")!;
    const d5 = evs.find((e): e is RdnaDecidedEvent => e.type === "decided" && e.runId === p5.runId)!;
    assert.equal(d5.decision, "unknown");
    assert.ok(d5.reasons.some((r) => r.includes("no-such-script.sh")), String(d5.reasons));

    // 7. Three rejected lever notes in @k_dec_moe within 24h -> family_review fires on next >=300s job.
    for (const k of ["r1", "r2", "r3"]) {
      await tools.loom_note.execute("n", { kind: "lever", lever: `@k_dec_moe ${k}`, outcome: "rejected", text: "-1.5% dec_tps on paired bench" }, undefined, undefined, { cwd: ws });
    }
    await runJob({ name: "j-fam", cmd: `bash ${script} --v4`, box: "dualbox", device: "igpu", timeoutS: 600, lever: "@k_dec_moe r4" });
    evs = readRdnaEvents(sd).events;
    const p6 = evs.find((e): e is RdnaProposedEvent => e.type === "proposed" && e.jobName === "j-fam")!;
    const d6 = evs.find((e): e is RdnaDecidedEvent => e.type === "decided" && e.runId === p6.runId)!;
    assert.equal(d6.decision, "family_review");
    assert.ok(d6.fired.some((f) => f.rule === "family_review"));
  } finally {
    await shutdown();
  }
});

test("direct runBoxStep emits decided right after proposed only for timeoutS >= 300, and corrupt state never stops jobs", async () => {
  const { ws, remote, sd } = setupWorkspace("shadow");
  const script = path.join(remote, "step.sh");
  fs.writeFileSync(script, "echo step\n");
  const cfg = loadConfig(ws);

  const rShort = await runBoxStep(cfg, "dualbox", { tag: "t-short", cmd: `bash ${script}`, priority: "trial", device: "igpu", timeoutS: 120, who: "lane" }, { test: true });
  assert.equal(rShort.rc, 0);
  assert.equal(readRdnaEvents(sd).events.filter((e) => e.type === "decided").length, 0);

  const rLong = await runBoxStep(cfg, "dualbox", { tag: "t-long", cmd: `bash ${script}`, priority: "trial", device: "igpu", timeoutS: 450, who: "lane", lever: "@k_step a" }, { test: true });
  assert.equal(rLong.rc, 0);
  const evs = readRdnaEvents(sd).events;
  const pIdx = evs.findIndex((e): e is RdnaProposedEvent => e.type === "proposed" && e.tag === "t-long");
  assert.ok(pIdx >= 0);
  assert.equal(evs[pIdx + 1]?.type, "decided");
  assert.equal(evs[pIdx + 1]?.runId, evs[pIdx].runId);

  // Corrupt state.json: job_start still finishes with exit 0 and marks degraded.
  fs.writeFileSync(path.join(sd, "state.json"), "null");
  const { runJob, shutdown } = await bootTools(ws);
  try {
    const st = await runJob({ name: "j-corrupt", cmd: `bash ${script}`, box: "dualbox", device: "igpu", timeoutS: 600, lever: "@k_step b" });
    assert.equal(st.state, "done");
    assert.equal(st.exitCode, 0);
    assert.equal(rdnaDegradedCount(sd), 1);
  } finally {
    await shutdown();
  }
});
