// `loom-pi row` (lib/row.ts): append-only queue of reviewed jobs, pre-start checks, rule freeze,
// machine faults (including exit 137 nuance), dead-runner reconciliation, fake safeRun box, CLI.
// No real GPU, no SSH, no sleeps (injected clock and sleep).
//
//   node --test test/row.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { appendBoxRun } from "../lib/boxruns.ts";
import { loadConfig } from "../lib/config.ts";
import { readEvents } from "../lib/events.ts";
import { clearFaultLatch, writeFaultLatch } from "../lib/gpuhang.ts";
import { release, tryAcquire } from "../lib/gpulock.ts";
import { inbox } from "../lib/mail.ts";
import {
  addRowJob,
  depState,
  dropRowJob,
  formatRow,
  loadJobFile,
  moveRowJob,
  pauseRow,
  readRow,
  resumeRow,
  runRow,
  stepRow,
} from "../lib/row.ts";
import { spawnCollect } from "../lib/transport.ts";
import { sleepNone, tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

function makeClock(startMs = Date.parse("2026-12-30T10:00:00.000Z")) {
  let t = startMs;
  return () => { t += 1000; return t; };
}

/** Workspace with optional fake safeRun box "dualrig" (no network, no GPU, zero sleeps). */
function makeWorld(withBox = false) {
  const ws = tmp("row-ws-");
  const mail = tmp("row-mail-");
  const boxInfo: { remote?: string; locks?: string; jobsDir?: string } = {};
  const boxes: unknown[] = [];
  if (withBox) {
    const remote = tmp("row-box-");
    const bin = path.join(remote, "bin");
    const locks = path.join(remote, "locks");
    const jobsDir = path.join(locks, "jobs");
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(jobsDir, { recursive: true });
    const w = (f: string, body: string) => {
      fs.writeFileSync(path.join(bin, f), body);
      fs.chmodSync(path.join(bin, f), 0o755);
    };
    w("ssh", `#!/bin/bash\nfor last; do :; done\nexec bash -c "$last"\n`);
    // Synchronous stand-in for safe-run-bg: finishes before returning, no sleep needed in wait.
    w("bg", `#!/bin/bash\ntag=$1; shift; while [ "$1" != "--" ]; do shift; done; shift\nJ=${jobsDir}; "$@" > "$J/$tag.out" 2>&1; rc=$?; [ -e "${locks}/HALT" ] && rc=99; cat "$J/$tag.out" > "$J/$tag.log"; echo "END rc=$rc" >> "$J/$tag.log"; echo $rc > "$J/$tag.rc"; echo "1 $J/$tag.log"\n`);
    w("wait", `#!/bin/bash\nJ=${jobsDir}; if [ -e "$J/$1.rc" ]; then cat "$J/$1.log"; exit $(cat "$J/$1.rc"); fi; exit 124\n`);
    boxes.push({
      name: "dualrig",
      host: "user@box",
      sshBin: "bash",
      sshArgs: [path.join(bin, "ssh")],
      safeRun: { bg: `bash ${path.join(bin, "bg")}`, wait: `bash ${path.join(bin, "wait")}`, locks, denyOnFault: false, dryRunEnv: "DRY_RUN=1" },
    });
    boxInfo.remote = remote;
    boxInfo.locks = locks;
    boxInfo.jobsDir = jobsDir;
  }
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", ...(boxes.length ? { boxes } : {}) }));
  const cfg = loadConfig(ws);
  const now = makeClock();
  const baseOpts = () => ({ now, sleep: sleepNone, mailRoot: mail, checkDState: () => [] });
  return { ws, mail, cfg, now, baseOpts, ...boxInfo };
}

function writeJob(
  dir: string,
  spec: {
    name: string;
    command: string;
    folder?: string;
    machine?: string;
    timeLimitS?: number;
    files?: Record<string, string>;
    rule?: string;
    ruleText?: string;
    reviewedBy?: string;
    owner?: string;
    after?: string[];
    judge?: string;
    device?: string;
  },
) {
  const folder = spec.folder ?? dir;
  const rule = spec.rule ?? `${spec.name}.rule`;
  if (spec.ruleText !== undefined) fs.writeFileSync(path.resolve(folder, rule), spec.ruleText);
  else if (!spec.rule) fs.writeFileSync(path.resolve(folder, rule), "pass if exit 0\n");
  const file = path.join(dir, `${spec.name}.job.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({
      name: spec.name,
      command: spec.command,
      folder,
      machine: spec.machine ?? "local",
      timeLimitS: spec.timeLimitS ?? 60,
      files: spec.files ?? {},
      rule,
      reviewedBy: spec.reviewedBy ?? "alice",
      ...(spec.owner ? { owner: spec.owner } : {}),
      ...(spec.after ? { after: spec.after } : {}),
      ...(spec.judge ? { judge: spec.judge } : {}),
      ...(spec.device ? { device: spec.device } : {}),
    }),
  );
  return file;
}

test("order, live move while running, drop, and nothing starts without run", async () => {
  const { ws, cfg, mail, now, baseOpts } = makeWorld();
  const log = path.join(ws, "order.log");
  for (const name of ["a", "b", "c"]) {
    addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name, command: `echo ${name} >> ${log}` })), { now });
  }
  assert.equal(fs.existsSync(log), false, "adding jobs never auto-starts anything");
  moveRowJob(cfg.stateDir, "c", 0, now);
  assert.deepEqual(readRow(cfg.stateDir).jobs.map((j) => j.name), ["c", "a", "b"]);

  // Live move during `run`: when `c` completes its command, move `b` to index 0 before the next pick.
  let moved = false;
  const spawn = async (cmd: string, args: string[], opts?: any) => {
    const r = await spawnCollect(cmd, args, opts);
    if (!moved && args.join(" ").includes("echo c")) {
      moved = true;
      moveRowJob(cfg.stateDir, "b", 0, now);
    }
    return r;
  };
  const res = await runRow(cfg, { ...baseOpts(), spawn });
  assert.equal(res.last.action, "idle");
  assert.deepEqual(fs.readFileSync(log, "utf-8").trim().split("\n"), ["c", "b", "a"]);

  dropRowJob(cfg.stateDir, "a", now);
  assert.deepEqual(readRow(cfg.stateDir).jobs.map((j) => j.name), ["b", "c"]);

  const evs = readEvents(cfg.stateDir);
  assert.equal(evs.filter((e) => e.type === "row-start").length, 3);
  assert.equal(evs.filter((e) => e.type === "row-end").length, 3);
  const mails = inbox("alice", {}, mail);
  assert.equal(mails.length, 6, "owner receives mail on every start and end");
});

test("pause between two jobs stops before the second job until resume", async () => {
  const { ws, cfg, now, baseOpts } = makeWorld();
  const log = path.join(ws, "seq.log");
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "j1", command: `echo j1 >> ${log}` })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "j2", command: `echo j2 >> ${log}` })), { now });

  const spawn = async (cmd: string, args: string[], opts?: any) => {
    const r = await spawnCollect(cmd, args, opts);
    if (args.join(" ").includes("echo j1")) pauseRow(cfg.stateDir, "operator pause", { now });
    return r;
  };
  const r1 = await runRow(cfg, { ...baseOpts(), spawn });
  assert.equal(r1.last.action, "paused");
  assert.equal(r1.last.reason, "operator pause");
  assert.deepEqual(fs.readFileSync(log, "utf-8").trim().split("\n"), ["j1"]);
  assert.equal(readRow(cfg.stateDir).jobs.find((j) => j.name === "j2")?.status, "queued");

  // Running again while paused still does nothing.
  const r2 = await runRow(cfg, baseOpts());
  assert.equal(r2.last.action, "paused");
  assert.deepEqual(fs.readFileSync(log, "utf-8").trim().split("\n"), ["j1"]);

  resumeRow(cfg.stateDir, now);
  const r3 = await runRow(cfg, baseOpts());
  assert.equal(r3.last.action, "idle");
  assert.deepEqual(fs.readFileSync(log, "utf-8").trim().split("\n"), ["j1", "j2"]);
});

test("changed dependency file or missing/empty rule sets job aside and continues the row", async () => {
  const { ws, cfg, mail, now, baseOpts } = makeWorld();
  const dep = path.join(ws, "script.sh");
  fs.writeFileSync(dep, "echo v1\n");
  const h1 = sha256("echo v1\n");

  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "changed", command: "true", files: { "script.sh": h1 } })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "no-rule", command: "true", rule: "missing.rule" })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "empty-rule", command: "true", ruleText: "   \n" })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "good", command: "true" })), { now });

  // Mutate script.sh before `run`.
  fs.writeFileSync(dep, "echo v2\n");

  const r = await runRow(cfg, baseOpts());
  assert.equal(r.last.action, "idle");
  const byName = Object.fromEntries(readRow(cfg.stateDir).jobs.map((j) => [j.name, j]));
  assert.equal(byName["changed"].status, "aside");
  assert.match(byName["changed"].reason ?? "", /changed file script\.sh/);
  assert.equal(byName["no-rule"].status, "aside");
  assert.match(byName["no-rule"].reason ?? "", /missing rule/);
  assert.equal(byName["empty-rule"].status, "aside");
  assert.match(byName["empty-rule"].reason ?? "", /empty rule/);
  assert.equal(byName["good"].status, "passed");
  assert.ok(inbox("alice", {}, mail).some((m) => m.text.includes("set aside") && m.text.includes("changed file")));
});

test("after dependencies: pass chain runs, failed dep leaves dependent queued with reason, independent runs", async () => {
  const { ws, cfg, now, baseOpts } = makeWorld();
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "a", command: "true" })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "b", command: "true", after: ["a"] })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "c", command: "false" })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "d", command: "true", after: ["c"] })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "e", command: "true" })), { now });
  // Cycle should not hang runRow.
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "cyc1", command: "true", after: ["cyc2"] })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "cyc2", command: "true", after: ["cyc1"] })), { now });

  const r = await runRow(cfg, baseOpts());
  assert.equal(r.last.action, "idle");
  const st = readRow(cfg.stateDir);
  const byName = Object.fromEntries(st.jobs.map((j) => [j.name, j]));
  assert.equal(byName.a.status, "passed");
  assert.equal(byName.b.status, "passed");
  assert.equal(byName.c.status, "failed");
  assert.equal(byName.d.status, "queued");
  assert.equal(depState(byName.d, st.jobs).kind, "blocked");
  assert.match(depState(byName.d, st.jobs).reason ?? "", /c failed/);
  assert.ok(formatRow(st).some((l) => l.includes("d") && l.includes("c failed")));
  assert.equal(byName.e.status, "passed");
});

test("frozen rule copy counts even if original changes mid-run, and judge exit 0/1/other", async () => {
  const { ws, cfg, now, baseOpts } = makeWorld();
  const origRule = path.join(ws, "orig.rule");
  fs.writeFileSync(origRule, "TARGET=42\n");
  // Job overwrites the original rule file while running; judge verifies $LOOM_ROW_RULE and {rule} still have TARGET=42.
  addRowJob(
    cfg.stateDir,
    loadJobFile(
      writeJob(ws, {
        name: "frozen-pass",
        command: `echo "TARGET=999" > ${origRule}`,
        rule: "orig.rule",
        ruleText: "TARGET=42\n",
        judge: `grep -qx "TARGET=42" "$LOOM_ROW_RULE" && grep -qx "TARGET=42" "{rule}"`,
      }),
    ),
    { now },
  );
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "judge-fail", command: "true", judge: "exit 1" })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "judge-nov", command: "true", judge: "exit 2" })), { now });

  const r = await runRow(cfg, baseOpts());
  assert.equal(r.last.action, "idle");
  const byName = Object.fromEntries(readRow(cfg.stateDir).jobs.map((j) => [j.name, j]));
  assert.equal(fs.readFileSync(origRule, "utf-8").trim(), "TARGET=999", "original rule was modified mid-run");
  assert.equal(fs.readFileSync(byName["frozen-pass"].ruleCopy!, "utf-8").trim(), "TARGET=42", "frozen copy kept original rule");
  assert.equal(byName["frozen-pass"].status, "passed");
  assert.equal(byName["judge-fail"].status, "failed");
  assert.equal(byName["judge-nov"].status, "no_verdict");
});

test("exit 137 alone is job failure (row goes on), exit 137 with fault sign pauses row", async () => {
  const { ws, cfg, now, baseOpts } = makeWorld();
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "oom-137", command: "exit 137" })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "after-137", command: "true" })), { now });
  const r1 = await runRow(cfg, { ...baseOpts(), readKernelLog: () => "Out of memory: Killed process 1234" });
  assert.equal(r1.last.action, "idle");
  const st1 = readRow(cfg.stateDir);
  assert.equal(st1.paused, false);
  assert.equal(st1.jobs.find((j) => j.name === "oom-137")?.status, "failed");
  assert.equal(st1.jobs.find((j) => j.name === "after-137")?.status, "passed");

  // Exit 137 together with a kernel GPU reset sign -> machine fault, pauses row!
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "kfault-137", command: "exit 137" })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "never-yet", command: "true" })), { now });
  const r2 = await runRow(cfg, { ...baseOpts(), readKernelLog: () => "amdgpu 0000:03:00.0: GPU reset begin!" });
  assert.equal(r2.last.action, "faulted");
  const st2 = readRow(cfg.stateDir);
  assert.equal(st2.paused, true);
  assert.equal(st2.pauseFault, true);
  assert.equal(st2.jobs.find((j) => j.name === "kfault-137")?.status, "faulted");
  assert.equal(st2.jobs.find((j) => j.name === "never-yet")?.status, "queued");

  // Exit 137 with device lost in log also faults.
  resumeRow(cfg.stateDir, now);
  dropRowJob(cfg.stateDir, "never-yet", now);
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "dlost-137", command: "echo hipErrorDeviceLost; exit 137" })), { now });
  const r3 = await runRow(cfg, { ...baseOpts(), readKernelLog: () => "" });
  assert.equal(r3.last.action, "faulted");
  assert.equal(readRow(cfg.stateDir).paused, true);

  // Local D-state GPU hang also faults and pauses row.
  resumeRow(cfg.stateDir, now);
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "dstate-hang", command: "false" })), { now });
  const r4 = await runRow(cfg, { ...baseOpts(), checkDState: () => [{ pid: 7777, comm: "gpu-worker", state: "D" }] });
  assert.equal(r4.last.action, "faulted");
  assert.match(r4.last.reason ?? "", /D-state GPU hang/);
  assert.equal(readRow(cfg.stateDir).paused, true);
});

test("machine faults (local timeout 124 and fake safeRun box halt 99) stop everything until resume", async () => {
  const { ws, cfg, mail, now, baseOpts, remote, locks } = makeWorld(true);
  // 1. Local timeout (124) stops row.
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "timeout-job", command: "true", owner: "bob" })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "after-timeout", command: "true", owner: "bob" })), { now });
  const r1 = await runRow(cfg, {
    ...baseOpts(),
    spawn: async () => ({ code: 124, stdout: "", stderr: "", timedOut: true }),
  });
  assert.equal(r1.last.action, "faulted");
  assert.equal(readRow(cfg.stateDir).paused, true);
  assert.equal(readRow(cfg.stateDir).jobs.find((j) => j.name === "after-timeout")?.status, "queued");
  assert.ok(readEvents(cfg.stateDir).some((e) => e.type === "incident"));
  assert.ok(inbox("bob", {}, mail).some((m) => m.urgent && m.text.includes("time limit")));

  // 2. Resume and run on fake safeRun box "dualrig": passing job succeeds, then HALT (exit 99) pauses row.
  resumeRow(cfg.stateDir, now);
  fs.writeFileSync(path.join(remote!, "ok.sh"), "echo box_ok\nexit 0\n");
  fs.writeFileSync(path.join(remote!, "halt.sh"), `echo "amdgpu page fault" > ${locks}/HALT\nexit 1\n`);
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "box-ok", command: `bash ${remote}/ok.sh`, folder: remote!, machine: "dualrig", owner: "bob" })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "box-halt", command: `bash ${remote}/halt.sh`, folder: remote!, machine: "dualrig", owner: "bob" })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "box-after", command: `bash ${remote}/ok.sh`, folder: remote!, machine: "dualrig", owner: "bob" })), { now });

  const prevTest = process.env.LOOM_DISTRO_TEST;
  process.env.LOOM_DISTRO_TEST = "1";
  try {
    const r2 = await runRow(cfg, baseOpts());
    assert.equal(r2.last.action, "faulted");
    const st = readRow(cfg.stateDir);
    assert.equal(st.paused, true);
    assert.equal(st.jobs.find((j) => j.name === "after-timeout")?.status, "passed");
    assert.equal(st.jobs.find((j) => j.name === "box-ok")?.status, "passed");
    assert.equal(st.jobs.find((j) => j.name === "box-halt")?.status, "faulted");
    assert.equal(st.jobs.find((j) => j.name === "box-after")?.status, "queued");
    assert.match(fs.readFileSync(path.join(cfg.stateDir, "gpu-locks.log"), "utf-8"), /dualrig/, "box job used harness GPU lock");

    // Clear HALT and resume -> box-after now runs and passes.
    fs.rmSync(path.join(locks!, "HALT"), { force: true });
    clearFaultLatch(cfg.stateDir, "dualrig");
    resumeRow(cfg.stateDir, now);
    const r3 = await runRow(cfg, baseOpts());
    assert.equal(r3.last.action, "idle");
    assert.equal(readRow(cfg.stateDir).jobs.find((j) => j.name === "box-after")?.status, "passed");
  } finally {
    if (prevTest === undefined) delete process.env.LOOM_DISTRO_TEST;
    else process.env.LOOM_DISTRO_TEST = prevTest;
  }
});

test("restart of run: never re-runs finished or live running jobs, reconciles dead runners via store/box, pauses if unknown", async () => {
  const { ws, cfg, now, baseOpts, remote, jobsDir } = makeWorld(true);
  const countFile = path.join(ws, "runs.txt");
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "done-once", command: `echo x >> ${countFile}` })), { now });
  await runRow(cfg, baseOpts());
  await runRow(cfg, baseOpts());
  assert.equal(fs.readFileSync(countFile, "utf-8").trim().split("\n").length, 1, "finished job never runs again");

  // 1. Live running job: restart sees it running, returns busy, never starts it or next job on same machine.
  const rowPath = path.join(cfg.stateDir, "row.jsonl");
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "live-job", command: `echo live >> ${countFile}` })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "queued-next", command: `echo next >> ${countFile}` })), { now });
  fs.appendFileSync(rowPath, JSON.stringify({ op: "state", ts: new Date(now()).toISOString(), name: "live-job", status: "running", pid: 424242, tag: "t-live" }) + "\n");
  const rLive = await runRow(cfg, { ...baseOpts(), once: true, pidAlive: (p) => p === 424242 });
  assert.equal(rLive.last.action, "busy");
  assert.equal(fs.readFileSync(countFile, "utf-8").trim().split("\n").length, 1);

  // 2. Dead runner whose outcome IS in box-runs.jsonl: reconciled without re-running, then queued-next runs!
  appendBoxRun(cfg.stateDir, { ts: new Date(now()).toISOString(), tag: "t-live", box: "local", who: "alice", stage: "bench", priority: "trial", exit: 0, verdict: "done", phases: {}, waitS: 0, gpuS: 1 });
  const rRec = await runRow(cfg, { ...baseOpts(), pidAlive: () => false });
  assert.equal(rRec.last.action, "idle");
  assert.equal(readRow(cfg.stateDir).jobs.find((j) => j.name === "live-job")?.status, "passed");
  assert.equal(readRow(cfg.stateDir).jobs.find((j) => j.name === "queued-next")?.status, "passed");
  assert.deepEqual(fs.readFileSync(countFile, "utf-8").trim().split("\n"), ["x", "next"], "live-job was reconciled, never restarted");

  // 2b. Dead runner whose outcome IS in box-run/<tag>.result.json, judged with its frozen ruleCopy.
  const frozenRule = path.join(cfg.stateDir, "row", "rules", "res-stranded.rule");
  fs.mkdirSync(path.dirname(frozenRule), { recursive: true });
  fs.writeFileSync(frozenRule, "NEED=7\n");
  fs.mkdirSync(path.join(cfg.stateDir, "box-run"), { recursive: true });
  fs.writeFileSync(path.join(cfg.stateDir, "box-run", "t-res.result.json"), JSON.stringify({ tag: "t-res", rc: 0, verdict: "done", out: "ok\n" }));
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "res-stranded", command: "false", judge: `grep -qx "NEED=7" "$LOOM_ROW_RULE"` })), { now });
  fs.appendFileSync(rowPath, JSON.stringify({ op: "state", ts: new Date(now()).toISOString(), name: "res-stranded", status: "running", pid: 999990, tag: "t-res", ruleCopy: frozenRule }) + "\n");
  const rRes = await runRow(cfg, { ...baseOpts(), pidAlive: () => false });
  assert.equal(rRes.last.action, "idle");
  assert.equal(readRow(cfg.stateDir).jobs.find((j) => j.name === "res-stranded")?.status, "passed");

  // 3. Dead runner on fake safeRun box: asks box via safeRun.wait (still running -> busy; finished -> reconciled).
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "box-stranded", command: `bash ${remote}/ok.sh`, folder: remote!, machine: "dualrig" })), { now });
  fs.appendFileSync(rowPath, JSON.stringify({ op: "state", ts: new Date(now()).toISOString(), name: "box-stranded", status: "running", pid: 999991, tag: "t-box-str" }) + "\n");
  const rBoxBusy = await runRow(cfg, { ...baseOpts(), once: true, pidAlive: () => false });
  assert.equal(rBoxBusy.last.action, "busy", "wait exit 124 means job is still running on box");
  assert.equal(readRow(cfg.stateDir).paused, false);
  fs.writeFileSync(path.join(jobsDir!, "t-box-str.log"), "ok\nEND rc=0\n");
  fs.writeFileSync(path.join(jobsDir!, "t-box-str.rc"), "0\n");
  const rBoxDone = await runRow(cfg, { ...baseOpts(), pidAlive: () => false });
  assert.equal(rBoxDone.last.action, "idle");
  assert.equal(readRow(cfg.stateDir).jobs.find((j) => j.name === "box-stranded")?.status, "passed");

  // 4. Dead runner whose outcome NOBODY knows: pauses the row with reason instead of skipping or restarting.
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "ghost-job", command: `echo ghost >> ${countFile}` })), { now });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "after-ghost", command: `echo after >> ${countFile}` })), { now });
  fs.appendFileSync(rowPath, JSON.stringify({ op: "state", ts: new Date(now()).toISOString(), name: "ghost-job", status: "running", pid: 999992, tag: "t-ghost" }) + "\n");
  const rGhost = await runRow(cfg, { ...baseOpts(), pidAlive: () => false });
  assert.equal(rGhost.last.action, "paused");
  assert.match(rGhost.last.reason ?? "", /ghost-job.*outcome is unknown/);
  assert.equal(readRow(cfg.stateDir).paused, true);
  assert.equal(readRow(cfg.stateDir).jobs.find((j) => j.name === "ghost-job")?.status, "running");
  assert.equal(readRow(cfg.stateDir).jobs.find((j) => j.name === "after-ghost")?.status, "queued");
  assert.deepEqual(fs.readFileSync(countFile, "utf-8").trim().split("\n"), ["x", "next"]);
  // Dead-runner stranded job can be dropped by operator before resuming.
  dropRowJob(cfg.stateDir, "ghost-job", now, () => false);
});

test("busy machine waits via injected sleep, fault latch pauses, and CLI smoke test", async () => {
  const { ws, cfg, mail, now, baseOpts } = makeWorld();
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "wait-gpu", command: "true" })), { now });
  const held = tryAcquire(cfg.stateDir, "local", { who: "other", purpose: "busy", priority: "trial", timing: true });
  assert.equal(held.ok, true);
  let sleeps = 0;
  const rBusy = await stepRow(cfg, baseOpts());
  assert.equal(rBusy.action, "busy");
  const rDone = await runRow(cfg, {
    ...baseOpts(),
    sleep: async () => { sleeps++; if (held.ok) release(cfg.stateDir, "local", held.id); },
  });
  assert.equal(sleeps, 1);
  assert.equal(rDone.last.action, "idle");
  assert.equal(readRow(cfg.stateDir).jobs[0].status, "passed");

  // Fault latch blocks before start.
  writeFaultLatch(cfg.stateDir, { box: "local", reason: "prior hang", procs: [] });
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "latched", command: "true" })), { now });
  const rLatch = await runRow(cfg, baseOpts());
  assert.equal(rLatch.last.action, "paused");
  assert.match(rLatch.last.reason ?? "", /fault latch/);
  clearFaultLatch(cfg.stateDir, "local");
  resumeRow(cfg.stateDir, now);
  dropRowJob(cfg.stateDir, "latched", now);

  // CLI smoke test via bin/loom-pi (no real sleeps, uses LOOM_MAIL_ROOT temp dir).
  const cliJob = writeJob(ws, { name: "cli-one", command: "true" });
  const cliJob2 = writeJob(ws, { name: "cli-two", command: "true" });
  const cli = (...args: string[]) =>
    spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/launch.mjs`, "row", ...args], {
      cwd: ws,
      encoding: "utf-8",
      env: { ...process.env, LOOM_MAIL_ROOT: mail, LOOM_DISTRO_TEST: "1" },
      timeout: 30_000,
    });
  assert.equal(cli("add", cliJob).status, 0);
  assert.equal(cli("add", cliJob2).status, 0);
  assert.equal(cli("move", "cli-two", "1").status, 0);
  const movedOut = cli("list").stdout;
  assert.ok(movedOut.indexOf("cli-two") < movedOut.indexOf("cli-one"), movedOut);
  assert.equal(cli("drop", "cli-two").status, 0);
  assert.match(cli("list").stdout, /\[queued\] cli-one/);
  assert.equal(cli("pause", "hold").status, 0);
  assert.match(cli("list").stdout, /PAUSED: hold/);
  assert.equal(cli("resume").status, 0);
  const runOut = cli("run", "--once");
  assert.equal(runOut.status, 0, runOut.stdout + runOut.stderr);
  assert.match(runOut.stdout, /\[passed\] cli-one/);
});

test("box job checks files on the box before running (aside on mismatch, nothing ran) and rule hash pinned at row add", async () => {
  const { ws, cfg, mail, now, baseOpts, remote } = makeWorld(true);
  // 1. Rule hashed at `row add`: editing the rule between add and start sets job aside without running it.
  const ranRule = path.join(ws, "rule-ran.txt");
  const ruleFile = path.join(ws, "pinned.rule");
  fs.writeFileSync(ruleFile, "PASS_V1\n");
  const added = addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "rule-drift", command: `echo ran > ${ranRule}`, rule: "pinned.rule", ruleText: "PASS_V1\n" })), { now });
  assert.equal(added.ruleSha, sha256("PASS_V1\n"), "rule hash stored at row add");
  fs.writeFileSync(ruleFile, "PASS_V2\n");
  addRowJob(cfg.stateDir, loadJobFile(writeJob(ws, { name: "rule-ok", command: "true" })), { now });
  const rRule = await runRow(cfg, baseOpts());
  assert.equal(rRule.last.action, "idle");
  assert.equal(fs.existsSync(ranRule), false, "job with rule changed after add never ran");
  const stRule = readRow(cfg.stateDir);
  const drifted = stRule.jobs.find((j) => j.name === "rule-drift")!;
  assert.equal(drifted.status, "aside");
  assert.match(drifted.reason ?? "", /changed rule/);
  assert.equal(stRule.jobs.find((j) => j.name === "rule-ok")?.status, "passed");

  // 2. Box job checks pinned files ON THE BOX via sha256sum -c relative to folder before running command.
  const boxMarker = path.join(remote!, "should-not-run.txt");
  const boxOkMarker = path.join(remote!, "did-run.txt");
  fs.writeFileSync(path.join(remote!, "run.sh"), `echo ran > ${boxMarker}\nexit 0\n`);
  fs.writeFileSync(path.join(remote!, "weights.cfg"), "v1\n");
  fs.writeFileSync(path.join(remote!, "ok.sh"), `echo ok > ${boxOkMarker}\nexit 0\n`);
  fs.writeFileSync(path.join(remote!, "good.cfg"), "same\n");
  const runSha = sha256(`echo ran > ${boxMarker}\nexit 0\n`);
  const cfgV1Sha = sha256("v1\n");
  const okSha = sha256(`echo ok > ${boxOkMarker}\nexit 0\n`);
  const goodCfgSha = sha256("same\n");

  // Note: weights.cfg and good.cfg exist ONLY on the box (remote), not in local ws.
  addRowJob(
    cfg.stateDir,
    loadJobFile(
      writeJob(ws, {
        name: "box-changed",
        command: `bash run.sh; echo tail > ${boxMarker}`,
        folder: remote!,
        machine: "dualrig",
        files: { "run.sh": runSha, "weights.cfg": cfgV1Sha },
        owner: "carol",
      }),
    ),
    { now },
  );
  addRowJob(
    cfg.stateDir,
    loadJobFile(
      writeJob(ws, {
        name: "box-verified",
        command: "bash ok.sh",
        folder: remote!,
        machine: "dualrig",
        files: { "ok.sh": okSha, "good.cfg": goodCfgSha },
        owner: "carol",
      }),
    ),
    { now },
  );
  // Mutate weights.cfg ON THE BOX after adding the job.
  fs.writeFileSync(path.join(remote!, "weights.cfg"), "v2-tampered\n");

  const prevTest = process.env.LOOM_DISTRO_TEST;
  process.env.LOOM_DISTRO_TEST = "1";
  try {
    const rBox = await runRow(cfg, baseOpts());
    assert.equal(rBox.last.action, "idle");
    const st = readRow(cfg.stateDir);
    assert.equal(st.paused, false, "changed file on box is not a fault and does not pause the row");
    assert.equal(fs.existsSync(boxMarker), false, "command on box never ran when pinned file changed");
    const ch = st.jobs.find((j) => j.name === "box-changed")!;
    assert.equal(ch.status, "aside");
    assert.equal(ch.reason, "changed on dualrig: weights.cfg");
    assert.equal(st.jobs.find((j) => j.name === "box-verified")?.status, "passed");
    assert.equal(fs.existsSync(boxOkMarker), true, "verified box job ran normally");
    assert.equal(readEvents(cfg.stateDir).filter((e) => e.type === "incident").length, 0, "no incident on box file change");
    assert.ok(inbox("carol", {}, mail).some((m) => m.text.includes("changed on dualrig: weights.cfg")));
  } finally {
    if (prevTest === undefined) delete process.env.LOOM_DISTRO_TEST;
    else process.env.LOOM_DISTRO_TEST = prevTest;
  }
});
