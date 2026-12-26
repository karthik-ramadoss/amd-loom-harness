// Versioned shadow events (lib/rdna/events.ts) and hooks (job_start, runBoxStep, gpulock, loom_note):
// - one runId joins proposed, leased, released, measured;
// - unknown plan fields appear once in `unknown: [...]`, not as ten keys saying "unknown";
// - proposed captures roofPctBefore from levernotes.roofFor when known;
// - raw ssh gets route "ssh" with no lease expected;
// - loom_note kind: lever emits concluded tied by exact lever name or named job/tag/spec id (never time);
// - unknown event version, broken lines and unwritable folder still run the job with at most one degraded mark.
//
//   node --test test/rdna-events.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../lib/config.ts";
import { recordNote } from "../lib/compaction.ts";
import { gpuStatus, release, tryAcquire } from "../lib/gpulock.ts";
import { Ledger } from "../lib/ledger.ts";
import { RDNA_EVENT_VERSION, isRawSshCommand, rdnaDegradedCount, rdnaEventsFile, readRdnaEvents } from "../lib/rdna/events.ts";
import { roofBefore } from "../lib/rdna/roof.ts";
import { runBoxStep } from "../lib/transport-saferun.ts";
import { tmp } from "./helpers.ts";

function fakeWorld(mode: "off" | "shadow" = "shadow") {
  const ws = tmp("rdna-ev-");
  const remote = tmp("rdna-rem-");
  const bin = path.join(remote, "bin");
  const locks = path.join(remote, "locks");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(locks, "jobs"), { recursive: true });
  const w = (f: string, body: string) => {
    fs.writeFileSync(path.join(bin, f), body);
    fs.chmodSync(path.join(bin, f), 0o755);
  };
  w("ssh", `#!/bin/bash\nfor last; do :; done\nexec bash -c "$last"\n`);
  w("bg", `#!/bin/bash\ntag=$1; shift; while [ "$1" != "--" ]; do shift; done; shift\nJ=${locks}/jobs; ( "$@" > $J/$tag.out 2>&1; rc=$?; cat $J/$tag.out > $J/$tag.log; echo "END rc=$rc" >> $J/$tag.log; echo $rc > $J/$tag.rc ) &\necho "$! $J/$tag.log"\n`);
  w("wait", `#!/bin/bash\nJ=${locks}/jobs; for i in $(seq 1 40); do [ -e $J/$1.rc ] && { cat $J/$1.log; exit $(cat $J/$1.rc); }; sleep 0.05; done; exit 124\n`);
  fs.writeFileSync(
    path.join(ws, "loom-distro.json"),
    JSON.stringify({
      workspace: ".",
      model: "test-model",
      jobs: { box: true },
      rdnaAdmission: { mode },
      boxes: [{ name: "dualbox", host: "u@box", sshBin: "bash", sshArgs: [path.join(bin, "ssh")], devices: ["igpu", "dgpu"], safeRun: { bg: `bash ${path.join(bin, "bg")}`, wait: `bash ${path.join(bin, "wait")}`, locks, denyOnFault: false } }],
    }),
  );
  return { ws, remote, sd: path.join(ws, ".loom-distro") };
}

async function mountExt(modPath: string, ws: string) {
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const pi: any = {
    on: (e: string, f: Function) => (handlers[e] ??= []).push(f),
    registerTool: (t: any) => (tools[t.name] = t),
    registerCommand() {},
    sendMessage() {},
    events: { on() {}, emit() {} },
  };
  (await import(modPath)).default(pi);
  for (const f of handlers.session_start ?? []) await f({}, { cwd: ws });
  return { tools, shutdown: async () => { for (const f of handlers.session_shutdown ?? []) await f({}, {}); } };
}

test("isRawSshCommand classifies raw ssh invocations accurately", () => {
  assert.equal(isRawSshCommand("ssh host 'safe-run-bg tag -- cmd'"), true);
  assert.equal(isRawSshCommand("FOO=1 timeout 60 ssh -o BatchMode=yes host cmd"), true);
  assert.equal(isRawSshCommand("cd /tmp && /usr/bin/ssh host ls"), true);
  assert.equal(isRawSshCommand("bash bench.sh --ssh-mode"), false);
  assert.equal(isRawSshCommand("python3 run.py"), false);
});

test("job_start box: (safeRun) joins proposed, leased, released, measured by one runId with unknown list and roofPctBefore", async () => {
  const { ws, remote, sd } = fakeWorld("shadow");
  fs.writeFileSync(path.join(remote, "ok.sh"), "echo metric=123\n");
  // Record a ceiling note BEFORE job_start so roofFor knows the target's pre-run %-of-roof.
  const cfg = loadConfig(ws);
  recordNote(new Ledger(cfg.ledgerPath), { kind: "ceiling", target: "g_moe_gu_le16", ceilingPct: 96.4, text: "measured roof", evidence: "microbench 241 GB/s" });
  assert.equal(roofBefore(cfg, "@g_moe_gu_le16"), 96.4);
  assert.equal(roofBefore(cfg, "g_moe_gu_le16"), 96.4);
  assert.equal(roofBefore(cfg, "unrelated-lever"), undefined);

  const { tools, shutdown } = await mountExt("../extensions/jobs.ts", ws);
  try {
    const res = await tools.job_start.execute("1", { name: "g1", cmd: `bash ${remote}/ok.sh`, box: "dualbox", device: "both", stage: "gate", lever: "@g_moe_gu_le16", priority: "quality" }, undefined, undefined, { cwd: ws });
    assert.match(res.content[0].text, /started g1/);
    const { JobStore } = await import("../lib/jobs.ts");
    const store = new JobStore(path.join(sd, "jobs"));
    for (let i = 0; i < 300 && (!store.status("g1") || store.status("g1")?.state === "running"); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(store.status("g1")?.state, "done");

    const { events, degraded } = readRdnaEvents(sd);
    assert.equal(degraded, undefined);
    assert.deepEqual(events.map((e) => e.type), ["proposed", "leased", "released", "measured"]);
    assert.equal(new Set(events.map((e) => e.runId)).size, 1, "one runId joins all four events");
    for (const e of events) {
      assert.equal(e.version, RDNA_EVENT_VERSION);
      assert.equal(e.project, "test-model");
      // Unknown plan fields must be in `unknown: [...]`, never as literal "unknown" property values.
      for (const [k, v] of Object.entries(e)) if (k !== "unknown") assert.notEqual(v, "unknown", `${e.type}.${k} should not be literal "unknown"`);
    }
    const [prop, leased, released, meas] = events as any[];
    assert.equal(prop.route, "safeRun");
    assert.equal(prop.jobName, "g1");
    assert.deepEqual(prop.targetSet, ["dualbox:dgpu", "dualbox:igpu"]);
    assert.equal(prop.lever, "@g_moe_gu_le16");
    assert.equal(prop.roofPctBefore, 96.4);
    assert.ok(Array.isArray(prop.unknown) && prop.unknown.includes("mechanism") && prop.unknown.includes("workload"));
    assert.ok(!prop.unknown.includes("roofPctBefore"), "known roofPctBefore is not listed in unknown");
    assert.deepEqual(leased.devices, ["dgpu", "igpu"]);
    assert.ok(Array.isArray(leased.unknown) && leased.unknown.includes("physicalDeviceIds"));
    assert.equal(released.leaseId, leased.leaseId);
    assert.equal(released.ended, "release");
    assert.equal(released.exact, true);
    assert.deepEqual(Object.keys(released.perDeviceS).sort(), ["dualbox:dgpu", "dualbox:igpu"]);
    assert.equal(meas.stage, "gate");
    assert.equal(meas.exitCode, 0);
    assert.ok(Array.isArray(meas.unknown) && meas.unknown.includes("abOrder") && meas.unknown.includes("seeds"));
  } finally {
    await shutdown();
  }
});

test("job_start raw ssh emits proposed with route ssh, no lease known, and unknown targetSet & roofPctBefore", async () => {
  const { ws, sd } = fakeWorld("shadow");
  const { tools, shutdown } = await mountExt("../extensions/jobs.ts", ws);
  try {
    const fakeBin = tmp("rdna-sshbin-");
    fs.writeFileSync(path.join(fakeBin, "ssh"), "#!/bin/bash\necho remote-ok\n");
    fs.chmodSync(path.join(fakeBin, "ssh"), 0o755);
    const res = await tools.job_start.execute("1", { name: "rawssh", cmd: `${fakeBin}/ssh fakehost 'echo hi'` }, undefined, undefined, { cwd: ws });
    assert.match(res.content[0].text, /started rawssh/);
    const { JobStore } = await import("../lib/jobs.ts");
    const store = new JobStore(path.join(sd, "jobs"));
    for (let i = 0; i < 200 && (!store.status("rawssh") || store.status("rawssh")?.state === "running"); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(store.status("rawssh")?.state, "done");

    const { events } = readRdnaEvents(sd);
    const prop = events.find((e) => e.type === "proposed") as any;
    assert.ok(prop);
    assert.equal(prop.route, "ssh");
    assert.equal(prop.leaseExpected, false);
    assert.equal(prop.targetSet, undefined);
    assert.ok(prop.unknown.includes("targetSet") && prop.unknown.includes("roofPctBefore"));
    assert.equal(events.filter((e) => e.type === "leased" || e.type === "released").length, 0);
  } finally {
    await shutdown();
  }
});

test("loom_note kind: lever emits concluded tied by lever name or named job/tag in text, never by time", async () => {
  const { ws, remote, sd } = fakeWorld("shadow");
  fs.writeFileSync(path.join(remote, "a.sh"), "echo ok\n");
  const jobsExt = await mountExt("../extensions/jobs.ts", ws);
  const compExt = await mountExt("../extensions/compaction.ts", ws);
  try {
    await jobsExt.tools.job_start.execute("1", { name: "bench-alpha", cmd: `bash ${remote}/a.sh`, box: "dualbox", device: "igpu", stage: "screen", lever: "fuse-qkv" }, undefined, undefined, { cwd: ws });
    await jobsExt.tools.job_start.execute("2", { name: "gate-beta", cmd: `bash ${remote}/a.sh`, box: "dualbox", device: "dgpu", stage: "gate" }, undefined, undefined, { cwd: ws });
    const { JobStore } = await import("../lib/jobs.ts");
    const store = new JobStore(path.join(sd, "jobs"));
    for (let i = 0; i < 300 && (!store.status("bench-alpha") || store.status("bench-alpha")?.state === "running" || !store.status("gate-beta") || store.status("gate-beta")?.state === "running"); i++) await new Promise((r) => setTimeout(r, 50));

    const props = readRdnaEvents(sd).events.filter((e) => e.type === "proposed") as any[];
    const rAlpha = props.find((p) => p.jobName === "bench-alpha")!.runId;
    const rBeta = props.find((p) => p.jobName === "gate-beta")!.runId;

    // 1. Open lever note does not emit concluded.
    await compExt.tools.loom_note.execute("n0", { kind: "lever", lever: "fuse-qkv", outcome: "open", text: "proposing fuse-qkv" }, undefined, undefined, { cwd: ws });
    assert.equal(readRdnaEvents(sd).events.filter((e) => e.type === "concluded").length, 0);

    // 2. Lever note matching rAlpha by lever name AND rBeta by naming job `gate-beta` in evidence.
    const r1 = await compExt.tools.loom_note.execute("n1", { kind: "lever", lever: "fuse-qkv", outcome: "kept", gainPct: 3.4, stage: "gate", text: "+3.4% dec_tps", evidence: "jobs/gate-beta.log" }, undefined, undefined, { cwd: ws });
    assert.match(r1.content[0].text, /^recorded /);

    // 3. Lever note naming a run by its box-run tag (no matching lever name) ties as "named".
    const betaTag = props.find((p) => p.jobName === "gate-beta")!.tag;
    assert.ok(betaTag);
    await compExt.tools.loom_note.execute("n2", { kind: "lever", lever: "tag-only", outcome: "inconclusive", text: `noise on ${betaTag}` }, undefined, undefined, { cwd: ws });

    // 4. Unrelated lever note (no matching lever name, no job/tag/spec named in text): must tie to NONE (no guess by time).
    await compExt.tools.loom_note.execute("n3", { kind: "lever", lever: "other-lever", outcome: "rejected", stage: "microbench", text: "flat -0.2% on synthetic microbench" }, undefined, undefined, { cwd: ws });

    const concluded = readRdnaEvents(sd).events.filter((e) => e.type === "concluded") as any[];
    assert.equal(concluded.length, 3);
    assert.equal(concluded[0].lever, "fuse-qkv");
    assert.equal(concluded[0].outcome, "kept");
    assert.equal(concluded[0].gainPct, 3.4);
    assert.equal(concluded[0].stage, "gate");
    assert.ok(concluded[0].noteId);
    assert.deepEqual(concluded[0].runs, [
      { runId: rAlpha, how: "lever" },
      { runId: rBeta, how: "named" },
    ]);
    assert.deepEqual(concluded[1].runs, [{ runId: rBeta, how: "named" }]);
    assert.equal(concluded[2].lever, "other-lever");
    assert.equal(concluded[2].outcome, "rejected");
    assert.deepEqual(concluded[2].runs, [], "unrelated note must not be tied by time");
  } finally {
    await jobsExt.shutdown();
    await compExt.shutdown();
  }
});

test("concluded ignores plain-word/short names and matches shortened tags with _ and - equivalent", async () => {
  const { ws, remote, sd } = fakeWorld("shadow");
  fs.writeFileSync(path.join(remote, "a.sh"), "echo ok\n");
  const cfg = loadConfig(ws);
  const jobsExt = await mountExt("../extensions/jobs.ts", ws);
  const compExt = await mountExt("../extensions/compaction.ts", ws);
  try {
    // Plain-word and short job names.
    await jobsExt.tools.job_start.execute("1", { name: "bench", cmd: `bash ${remote}/a.sh`, box: "dualbox", device: "igpu" }, undefined, undefined, { cwd: ws });
    await jobsExt.tools.job_start.execute("2", { name: "test", cmd: `bash ${remote}/a.sh`, box: "dualbox", device: "igpu" }, undefined, undefined, { cwd: ws });
    await jobsExt.tools.job_start.execute("3", { name: "g1", cmd: `bash ${remote}/a.sh`, box: "dualbox", device: "igpu" }, undefined, undefined, { cwd: ws });
    const { JobStore } = await import("../lib/jobs.ts");
    const store = new JobStore(path.join(sd, "jobs"));
    for (let i = 0; i < 300 && ["bench", "test", "g1"].some((n) => !store.status(n) || store.status(n)?.state === "running"); i++) await new Promise((r) => setTimeout(r, 50));

    // Direct runBoxStep with lane prefix + underscore + random -m....... suffix, plus a plain-word tag.
    await runBoxStep(cfg, "dualbox", { tag: "lane-x-prefill_v2-m1a2b3c4", cmd: `bash ${remote}/a.sh`, priority: "trial", device: "igpu", who: "lane-x" }, { test: true });
    await runBoxStep(cfg, "dualbox", { tag: "lane-x-bench-m9z8y7x6", cmd: `bash ${remote}/a.sh`, priority: "trial", device: "igpu", who: "lane-x" }, { test: true });

    const props = readRdnaEvents(sd).events.filter((e) => e.type === "proposed") as any[];
    const rPrefill = props.find((p) => p.tag === "lane-x-prefill_v2-m1a2b3c4")!.runId;
    const rBenchTag = props.find((p) => p.tag === "lane-x-bench-m9z8y7x6")!.runId;

    // 1. Plain words "bench", "test" and short "g1" must NOT match any run.
    await compExt.tools.loom_note.execute("n1", { kind: "lever", lever: "plain-words", outcome: "rejected", text: "ran bench test g1, flat -0.1%" }, undefined, undefined, { cwd: ws });
    // 2. Shortened tag without lane prefix and -m....... suffix, with '-' instead of '_', MUST match rPrefill.
    await compExt.tools.loom_note.execute("n2", { kind: "lever", lever: "short-tag", outcome: "kept", gainPct: 2.0, text: "+2.0% in prefill-v2 run" }, undefined, undefined, { cwd: ws });
    // 3. Full tag of plain-word run DOES match because the full tag is >= 5 chars with '-' and digits.
    await compExt.tools.loom_note.execute("n3", { kind: "lever", lever: "full-tag", outcome: "rejected", text: "regression on lane-x-bench-m9z8y7x6" }, undefined, undefined, { cwd: ws });

    const concluded = readRdnaEvents(sd).events.filter((e) => e.type === "concluded") as any[];
    assert.deepEqual(concluded[0].runs, [], "plain words bench/test and short g1 must not tie runs");
    assert.deepEqual(concluded[1].runs, [{ runId: rPrefill, how: "named" }]);
    assert.deepEqual(concluded[2].runs, [{ runId: rBenchTag, how: "named" }]);
  } finally {
    await jobsExt.shutdown();
    await compExt.shutdown();
  }
});

test("tracks: concluded for a track finds box runs recorded in main's stateDir without mixing other tracks", async () => {
  const { ws, remote, sd } = fakeWorld("shadow");
  fs.writeFileSync(path.join(remote, "a.sh"), "echo ok\n");
  const mainCfg = JSON.parse(fs.readFileSync(path.join(ws, "loom-distro.json"), "utf-8"));
  mainCfg.tracks = { alpha: "./lanes/alpha", beta: "./lanes/beta" };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(mainCfg));
  for (const name of ["alpha", "beta"]) {
    const dir = path.join(ws, "lanes", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "loom-distro.json"), JSON.stringify({ extends: "../../loom-distro.json", workspace: "." }));
  }
  const alphaSd = path.join(ws, "lanes", "alpha", ".loom-distro");
  const betaSd = path.join(ws, "lanes", "beta", ".loom-distro");

  const jobsExt = await mountExt("../extensions/jobs.ts", ws);
  const compExt = await mountExt("../extensions/compaction.ts", ws);
  try {
    await jobsExt.tools.job_start.execute("1", { name: "alpha-run1", cmd: `bash ${remote}/a.sh`, box: "dualbox", device: "igpu", track: "alpha", lever: "lev-alpha" }, undefined, undefined, { cwd: ws });
    await jobsExt.tools.job_start.execute("2", { name: "alpha-run2", cmd: `bash ${remote}/a.sh`, box: "dualbox", device: "igpu", track: "alpha" }, undefined, undefined, { cwd: ws });
    await jobsExt.tools.job_start.execute("3", { name: "beta-run1", cmd: `bash ${remote}/a.sh`, box: "dualbox", device: "dgpu", track: "beta", lever: "lev-alpha" }, undefined, undefined, { cwd: ws });
    const { JobStore } = await import("../lib/jobs.ts");
    const stA = new JobStore(path.join(alphaSd, "jobs"));
    const stB = new JobStore(path.join(betaSd, "jobs"));
    for (let i = 0; i < 300 && (
      !stA.status("alpha-run1") || stA.status("alpha-run1")?.state === "running" ||
      !stA.status("alpha-run2") || stA.status("alpha-run2")?.state === "running" ||
      !stB.status("beta-run1") || stB.status("beta-run1")?.state === "running"
    ); i++) await new Promise((r) => setTimeout(r, 50));

    const props = readRdnaEvents(sd).events.filter((e) => e.type === "proposed") as any[];
    const rAlpha1 = props.find((p) => p.jobName === "alpha-run1")!.runId;
    const rAlpha2 = props.find((p) => p.jobName === "alpha-run2")!.runId;

    await compExt.tools.loom_note.execute("n1", { kind: "lever", track: "alpha", lever: "lev-alpha", outcome: "kept", gainPct: 2.5, stage: "gate", text: "+2.5% dec_tps", evidence: "jobs/alpha-run2.log" }, undefined, undefined, { cwd: ws });

    const concluded = readRdnaEvents(alphaSd).events.filter((e) => e.type === "concluded") as any[];
    assert.equal(concluded.length, 1);
    assert.deepEqual(concluded[0].runs, [
      { runId: rAlpha1, how: "lever" },
      { runId: rAlpha2, how: "named" },
    ]);
  } finally {
    await jobsExt.shutdown();
    await compExt.shutdown();
  }
});

test("direct runBoxStep (without job_start) emits proposed, leased, released, measured joined by one runId", async () => {
  const { ws, remote, sd } = fakeWorld("shadow");
  fs.writeFileSync(path.join(remote, "direct.sh"), "echo ok\n");
  const cfg = loadConfig(ws);
  const r = await runBoxStep(cfg, "dualbox", { tag: "direct-1", cmd: `bash ${remote}/direct.sh`, priority: "trial", device: "igpu", who: "lane-a", stage: "gate", lever: "lev-b" }, { test: true });
  assert.equal(r.rc, 0);
  const { events } = readRdnaEvents(sd);
  assert.deepEqual(events.map((e) => e.type), ["proposed", "leased", "released", "measured"]);
  assert.equal(new Set(events.map((e) => e.runId)).size, 1);
  assert.equal((events[0] as any).source, "runBoxStep");
});

test("failure behavior: unknown event version, broken lines, and unwritable folder still run the job with at most one degraded mark", async () => {
  // 1. Unknown event version + broken lines already in stream
  {
    const { ws, remote, sd } = fakeWorld("shadow");
    fs.writeFileSync(path.join(remote, "ok.sh"), "echo fine\n");
    const evFile = rdnaEventsFile(sd);
    fs.mkdirSync(path.dirname(evFile), { recursive: true });
    fs.writeFileSync(evFile, '{"version":99,"eventId":"x1","runId":"r0","ts":"2026-12-20T00:00:00Z","project":"p","type":"future"}\n{broken json\n{"version":99,"type":"future2"}\n');
    const cfg = loadConfig(ws);
    const r = await runBoxStep(cfg, "dualbox", { tag: "deg-1", cmd: `bash ${remote}/ok.sh`, priority: "trial", device: "igpu", who: "lane-a" }, { test: true });
    assert.equal(r.rc, 0, "job still runs despite unknown version and broken lines");
    const parsed = readRdnaEvents(sd);
    assert.deepEqual(parsed.events.map((e) => e.type), ["proposed", "leased", "released", "measured"]);
    assert.deepEqual(parsed.unknownVersions, [99]);
    assert.equal(parsed.unknownVersionLines, 2);
    assert.equal(parsed.brokenLines, 1);
    assert.ok(parsed.degraded, "reader summarizes skipped lines/versions once");
  }

  // 2. Unwritable folder (blocked by a regular file at STATE/rdna-admission)
  {
    const { ws, remote, sd } = fakeWorld("shadow");
    fs.writeFileSync(path.join(remote, "ok.sh"), "echo still-runs\n");
    fs.mkdirSync(sd, { recursive: true });
    fs.writeFileSync(path.join(sd, "rdna-admission"), "not a directory");
    const cfg = loadConfig(ws);
    const r = await runBoxStep(cfg, "dualbox", { tag: "unw-1", cmd: `bash ${remote}/ok.sh`, priority: "trial", device: "igpu", who: "lane-a" }, { test: true });
    assert.equal(r.rc, 0, "job still runs when rdna-admission folder is unwritable");
    assert.match(r.out, /still-runs/);
    assert.equal(rdnaDegradedCount(sd), 1, "at most one degraded mark per process across all failed appends");
  }
});

test("every shadow hook is guarded: throwing roof lookup, event folder and emitConcluded never stop job_start, release or loom_note", async () => {
  // 1. Broken state.json ("null") makes roofBefore throw inside job_start; job_start must still run the job.
  {
    const { ws, remote, sd } = fakeWorld("shadow");
    fs.mkdirSync(sd, { recursive: true });
    fs.writeFileSync(path.join(sd, "state.json"), "null");
    fs.writeFileSync(path.join(remote, "ok.sh"), "echo survived-roof-throw\n");
    const { tools, shutdown } = await mountExt("../extensions/jobs.ts", ws);
    try {
      const res = await tools.job_start.execute("1", { name: "guard-job1", cmd: `bash ${remote}/ok.sh`, box: "dualbox", device: "igpu", lever: "@g_moe_gu_le16" }, undefined, undefined, { cwd: ws });
      assert.match(res.content[0].text, /started guard-job1/);
      const { JobStore } = await import("../lib/jobs.ts");
      const store = new JobStore(path.join(sd, "jobs"));
      for (let i = 0; i < 300 && (!store.status("guard-job1") || store.status("guard-job1")?.state === "running"); i++) await new Promise((r) => setTimeout(r, 50));
      assert.equal(store.status("guard-job1")?.state, "done");
      assert.equal(rdnaDegradedCount(sd), 1);
    } finally {
      await shutdown();
    }
  }

  // 2. Unwritable event folder during acquire + release: lock still acquires, releases cleanly and logs to gpu-locks.log.
  {
    const { ws, sd } = fakeWorld("shadow");
    loadConfig(ws);
    fs.mkdirSync(sd, { recursive: true });
    fs.writeFileSync(path.join(sd, "rdna-admission"), "not a directory");
    const acq = tryAcquire(sd, "dualbox:igpu", { who: "lane-a", purpose: "test", priority: "trial", timing: true });
    assert.equal(acq.ok, true);
    assert.equal(release(sd, "dualbox:igpu", acq.id), true);
    assert.equal(gpuStatus(sd, "dualbox").holders.length, 0);
    const lockLog = fs.readFileSync(path.join(sd, "gpu-locks.log"), "utf-8");
    assert.match(lockLog, /"event":"release"/);
    assert.equal(rdnaDegradedCount(sd), 1);
  }

  // 3. Malformed proposed row (non-string lever) makes emitConcluded throw inside loom_note; loom_note still records the note.
  {
    const { ws, sd } = fakeWorld("shadow");
    const evFile = rdnaEventsFile(sd);
    fs.mkdirSync(path.dirname(evFile), { recursive: true });
    fs.writeFileSync(evFile, '{"version":1,"eventId":"e1","runId":"r-bad","ts":"2026-12-20T00:00:00Z","project":"p","type":"proposed","lever":123}\n');
    const compExt = await mountExt("../extensions/compaction.ts", ws);
    try {
      const r = await compExt.tools.loom_note.execute("n1", { kind: "lever", lever: "lev-ok", outcome: "kept", gainPct: 1.5, text: "+1.5% dec_tps on paired gate" }, undefined, undefined, { cwd: ws });
      assert.match(r.content[0].text, /^recorded /);
      assert.equal(new Ledger(loadConfig(ws).ledgerPath).levers().length, 1);
      assert.equal(rdnaDegradedCount(sd), 1);
    } finally {
      await compExt.shutdown();
    }
  }
});
