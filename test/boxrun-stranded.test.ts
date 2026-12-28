// Stranded-job scenarios for box-run (lib/transport-saferun.ts, scripts/box-run.mjs):
//   (a) connection dies mid-job,
//   (b) connection hangs silently without error after the job ended,
//   (c) our own machine sleeps for hours (injected clock),
//   (d) the runner process on our side is killed.
// Contract in all four: the job's result (output + exit code) is found, and the lock on the box is held no longer
// than the job itself plus MARGIN_S (and never dropped while the detached job still runs). Fake box, no real waiting.
//
//   node --test test/boxrun-stranded.test.ts

import assert from "node:assert/strict";
import { spawn as spawnChild, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../lib/config.ts";
import { gpuStatus } from "../lib/gpulock.ts";
import { runBoxStep } from "../lib/transport-saferun.ts";
import type { SpawnFn } from "../lib/transport.ts";
import { tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
/** Stated lock-hold margin past job completion (seconds): enough for keepalive + reconnect, far below 15 min / hours. */
const MARGIN_S = 120;

interface FakeJob {
  tag: string;
  startedAt: number;
  endsAt: number;
  rc: number;
  output: string;
  starts: number;
}

interface SshCall {
  bin: string;
  args: string[];
  remote: string;
  timeoutMs?: number;
  atS: number;
}

function sshOpt(args: string[], key: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const v = a === "-o" ? args[i + 1] : a.startsWith("-o") ? a.slice(2) : undefined;
    if (v?.toLowerCase().startsWith(`${key.toLowerCase()}=`)) return v.slice(key.length + 1);
  }
  return undefined;
}

function keepaliveMs(args: string[]): number | undefined {
  const iv = Number(sshOpt(args, "ServerAliveInterval"));
  if (!(iv > 0)) return undefined;
  const cnt = Number(sshOpt(args, "ServerAliveCountMax") ?? "3");
  return iv * (cnt > 0 ? cnt : 3) * 1000;
}

const bypassesControlMaster = (args: string[]) =>
  sshOpt(args, "ControlMaster")?.toLowerCase() === "no" || sshOpt(args, "ControlPath")?.toLowerCase() === "none";

function fakeWorkspace() {
  const ws = tmp("stranded-");
  fs.writeFileSync(
    path.join(ws, "loom-distro.json"),
    JSON.stringify({
      workspace: ".",
      boxRun: { deepPreflight: false },
      boxes: [{ name: "worker1", host: "u@box", sshBin: "ssh", sshArgs: [], safeRun: { bg: "fake-bg", wait: "fake-wait", locks: "/fake/locks" } }],
    }),
  );
  return { ws, cfg: loadConfig(ws) };
}

type WaitHook = (ctx: {
  attempt: number;
  args: string[];
  timeoutMs: number;
  maxS: number;
  job: FakeJob;
  nowS: () => number;
  advanceS: (s: number) => void;
}) => { code: number; stdout: string; stderr: string; timedOut?: boolean } | undefined;

function fakeBoxEnv(t: test.TestContext, opts: { jobS: number; jobRc?: number; jobOut?: string; onWait?: WaitHook }) {
  const t0 = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: t0 });
  t.after(() => t.mock.timers.reset());
  const nowS = () => (Date.now() - t0) / 1000;
  const advanceS = (s: number) => {
    if (s > 0) t.mock.timers.tick(Math.round(s * 1000));
  };
  const { ws, cfg } = fakeWorkspace();
  const jobs = new Map<string, FakeJob>();
  const calls: SshCall[] = [];
  let waitAttempts = 0;

  const sleep = async (ms: number) => {
    advanceS(ms / 1000);
  };

  const spawn: SpawnFn = async (bin, args, sopts) => {
    const remote = args.at(-1) ?? "";
    calls.push({ bin, args: [...args], remote, timeoutMs: sopts?.timeoutMs, atS: nowS() });
    if (remote.includes("preflight: ok")) return { code: 0, stdout: "preflight: ok\n", stderr: "" };
    const bgMatch = remote.match(/^fake-bg '([^']+)'/);
    if (bgMatch) {
      const tag = bgMatch[1];
      const prev = jobs.get(tag);
      const startedAt = nowS();
      const job: FakeJob = {
        tag,
        startedAt,
        endsAt: startedAt + opts.jobS,
        rc: opts.jobRc ?? 0,
        output: opts.jobOut ?? "RESULT=ok\nEND rc=0\n",
        starts: (prev?.starts ?? 0) + 1,
      };
      jobs.set(tag, job);
      return { code: 0, stdout: `1234 /fake/locks/jobs/${tag}.log\n`, stderr: "" };
    }
    const waitMatch = remote.match(/^fake-wait '([^']+)' (\d+)$/);
    if (waitMatch) {
      const tag = waitMatch[1];
      const maxS = Number(waitMatch[2]);
      const job = jobs.get(tag);
      if (!job) return { code: 1, stdout: "", stderr: `unknown tag ${tag}\n` };
      waitAttempts++;
      const hook = opts.onWait?.({ attempt: waitAttempts, args, timeoutMs: sopts?.timeoutMs ?? 900_000, maxS, job, nowS, advanceS });
      if (hook) return hook;
      if (nowS() >= job.endsAt) return { code: job.rc, stdout: job.output, stderr: "" };
      const rem = job.endsAt - nowS();
      if (rem <= maxS) {
        advanceS(rem);
        return { code: job.rc, stdout: job.output, stderr: "" };
      }
      advanceS(maxS);
      return { code: 124, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected remote: ${remote}\n` };
  };

  const req = (tag: string, extra: Record<string, unknown> = {}) => ({
    tag,
    cmd: "bash bench.sh",
    priority: "quality" as const,
    who: "lane-a",
    timeoutS: opts.jobS,
    ...extra,
  });

  return { ws, cfg, t0, nowS, advanceS, jobs, calls, spawn, sleep, req };
}

test("(a) connection dies mid-job: reconnects, finds result, lock held <= job + margin", async (t) => {
  const env = fakeBoxEnv(t, {
    jobS: 180,
    jobOut: "RESULT=mid-drop-ok\nEND rc=0\n",
    onWait: ({ attempt, advanceS }) => {
      if (attempt === 1) {
        advanceS(40);
        return { code: 255, stdout: "", stderr: "Connection reset by peer\n" };
      }
      if (attempt === 2) {
        advanceS(5);
        return { code: 255, stdout: "", stderr: "Connection timed out\n" };
      }
      return undefined;
    },
  });
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-drop"), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.match(r.out, /RESULT=mid-drop-ok/);
  const job = env.jobs.get("t-drop")!;
  assert.equal(job.starts, 1, "started once on box");
  assert.ok(job.endsAt - job.startedAt <= 180 + MARGIN_S, "box lock held <= job + margin");
  assert.ok(r.gpuS <= 180 + MARGIN_S, `harness lock held ${r.gpuS}s > ${180 + MARGIN_S}s`);
  assert.equal(gpuStatus(env.cfg.stateDir, "worker1", undefined, Date.now()).holders.length, 0);
});

test("(a-edge) connection dies right after job ends (short outage): reconnects within margin", async (t) => {
  const env = fakeBoxEnv(t, {
    jobS: 180,
    jobOut: "RESULT=post-end-drop\nEND rc=0\n",
    onWait: ({ attempt, job, nowS, advanceS }) => {
      if (attempt === 1) {
        advanceS(Math.max(0, job.endsAt - nowS()));
        return { code: 255, stdout: "", stderr: "Broken pipe\n" };
      }
      if (attempt === 2) return { code: 255, stdout: "", stderr: "No route to host\n" };
      return undefined;
    },
  });
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-postdrop"), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.match(r.out, /RESULT=post-end-drop/);
  assert.ok(r.gpuS <= 180 + MARGIN_S, `harness lock held ${r.gpuS}s > ${180 + MARGIN_S}s`);
});

test("(b1) connection hangs silently without error after job ends (single hung socket): result found and lock <= job + margin", async (t) => {
  const env = fakeBoxEnv(t, {
    jobS: 180,
    jobOut: "RESULT=silent-hang-ok\nEND rc=0\n",
    onWait: ({ attempt, args, timeoutMs, job, nowS, advanceS }) => {
      if (attempt !== 1) return undefined;
      // Job finishes at t=180s, then the socket stops delivering anything (no EOF, no error).
      // Real OpenSSH breaks out via ServerAliveInterval*ServerAliveCountMax if set; otherwise waits until spawn's timeoutMs.
      const kaMs = keepaliveMs(args);
      const hangUntilS = kaMs !== undefined ? Math.min(timeoutMs / 1000, job.endsAt + kaMs / 1000) : timeoutMs / 1000;
      const byTimeout = kaMs === undefined || job.endsAt + kaMs / 1000 >= timeoutMs / 1000;
      advanceS(Math.max(0, hangUntilS - nowS()));
      return byTimeout
        ? { code: 124, stdout: "", stderr: "", timedOut: true }
        : { code: 255, stdout: "", stderr: "Timeout, server not responding.\n" };
    },
  });
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-hang"), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, `result not found: rc=${r.rc}`);
  assert.match(r.out, /RESULT=silent-hang-ok/);
  assert.ok(r.gpuS <= 180 + MARGIN_S, `silent hang held harness lock ${r.gpuS}s (${r.gpuS - 180}s past job end, margin ${MARGIN_S}s)`);
});

test("(b2) shared ControlMaster hangs silently after job ends (1.9 h case): must bypass hung master, find result, lock <= job + margin", async (t) => {
  const env = fakeBoxEnv(t, {
    jobS: 180,
    jobOut: "RESULT=cm-hang-ok\nEND rc=0\n",
    onWait: ({ args, timeoutMs, job, nowS, advanceS }) => {
      // A hung shared ControlMaster traps every ssh call that does not opt out with ControlMaster=no / ControlPath=none.
      if (bypassesControlMaster(args)) return undefined;
      const kaMs = keepaliveMs(args);
      const sliceWaitS = kaMs !== undefined ? Math.min(timeoutMs, kaMs) / 1000 : timeoutMs / 1000;
      const startS = nowS();
      const targetS = Math.max(job.endsAt, startS) + (startS < job.endsAt ? Math.max(0, sliceWaitS - (job.endsAt - startS)) : sliceWaitS);
      advanceS(Math.max(0, targetS - nowS()));
      return { code: 124, stdout: "", stderr: "", timedOut: true };
    },
  });
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-cm"), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, `hung ControlMaster lost result (rc=${r.rc}, held ${r.gpuS}s)`);
  assert.match(r.out, /RESULT=cm-hang-ok/);
  assert.ok(r.gpuS <= 180 + MARGIN_S, `hung ControlMaster held harness lock ${r.gpuS}s > ${180 + MARGIN_S}s`);
});

test("(c) our own machine sleeps 5 hours mid-job (injected clock): result found on wake and lock not held past job + margin during sleep", async (t) => {
  const jobS = 600;
  const sleepS = 5 * 3600;
  let holdersPastMargin = -1;
  let holdersBeforeWake = -1;
  const env = fakeBoxEnv(t, {
    jobS,
    jobOut: "RESULT=after-5h-sleep\nEND rc=0\n",
    onWait: ({ attempt, advanceS }) => {
      if (attempt !== 1) return undefined;
      // 100 s into the 10 min job, our machine suspends for 5 h. The box finishes at t=600 s.
      advanceS(100);
      // Sample harness lock status at jobS + MARGIN_S + 1 s (while still asleep) and just before wake.
      holdersPastMargin = gpuStatus(env.cfg.stateDir, "worker1", undefined, env.t0 + (jobS + MARGIN_S + 1) * 1000).holders.length;
      holdersBeforeWake = gpuStatus(env.cfg.stateDir, "worker1", undefined, env.t0 + (100 + sleepS) * 1000).holders.length;
      advanceS(sleepS);
      return { code: 255, stdout: "", stderr: "client_loop: send disconnect: Broken pipe\n" };
    },
  });
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-sleep"), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, `result not found after wake: rc=${r.rc}`);
  assert.match(r.out, /RESULT=after-5h-sleep/);
  assert.equal(holdersPastMargin, 0, `harness lock still held at t=${jobS + MARGIN_S + 1}s (past job ${jobS}s + margin ${MARGIN_S}s) during 5h sleep`);
  assert.equal(holdersBeforeWake, 0, `harness lock still held at t=${100 + sleepS}s right before wake (5h hold)`);
});

test("(d) runner process on our side (box-run.mjs) is killed mid-job: lock stays protected until job ends and result is recovered without duplicate start", async () => {
  const ws = tmp("str-kill-ws-");
  const remote = tmp("str-kill-box-");
  const bin = path.join(remote, "bin");
  const locks = path.join(remote, "locks");
  const jobsDir = path.join(locks, "jobs");
  fs.mkdirSync(bin);
  fs.mkdirSync(jobsDir, { recursive: true });
  const w = (f: string, body: string) => {
    fs.writeFileSync(path.join(bin, f), body);
    fs.chmodSync(path.join(bin, f), 0o755);
  };
  w("ssh", `#!/bin/bash\nfor last; do :; done\nexec bash -c "$last"\n`);
  // Trigger-file detached job: holds box.lock until $J/$tag.go is created, counts starts in $J/$tag.starts.
  w(
    "bg",
    `#!/bin/bash\ntag=$1; shift; while [ "$1" != "--" ]; do shift; done; shift\nJ=${jobsDir}\necho 1 >> "$J/$tag.starts"\ntouch "${locks}/box.lock" "$J/$tag.started"\n( while [ ! -e "$J/$tag.go" ]; do sleep 0.02; done; "$@" > "$J/$tag.out" 2>&1; rc=$?; cat "$J/$tag.out" > "$J/$tag.log"; echo "END rc=$rc" >> "$J/$tag.log"; echo $rc > "$J/$tag.rc"; rm -f "${locks}/box.lock" ) >/dev/null 2>&1 &\necho "$! $J/$tag.log"\n`,
  );
  w(
    "wait",
    `#!/bin/bash\nJ=${jobsDir}\nfor i in $(seq 1 100); do [ -e "$J/$1.rc" ] && { cat "$J/$1.log"; exit $(cat "$J/$1.rc"); }; sleep 0.02; done\nexit 124\n`,
  );
  fs.writeFileSync(
    path.join(ws, "loom-distro.json"),
    JSON.stringify({
      workspace: ".",
      boxRun: { deepPreflight: false },
      boxes: [{ name: "worker1", host: "u@box", sshBin: "bash", sshArgs: [path.join(bin, "ssh")], safeRun: { bg: `bash ${path.join(bin, "bg")}`, wait: `bash ${path.join(bin, "wait")}`, locks } }],
    }),
  );
  const script = path.join(remote, "job.sh");
  fs.writeFileSync(script, "echo RESULT=after-runner-kill\nexit 0\n");
  const reqFile = path.join(ws, "req.json");
  fs.writeFileSync(reqFile, JSON.stringify({ tag: "t-kill", cmd: `bash ${script}`, priority: "quality", who: "lane-a", timeoutS: 180 }));
  const sd = path.join(ws, ".loom-distro");

  const child = spawnChild(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/box-run.mjs`, ws, "worker1", reqFile], {
    env: { ...process.env, LOOM_DISTRO_TEST: "1" },
    stdio: "pipe",
  });
  const exited = new Promise<void>((res) => child.on("exit", () => res()));
  const startedFlag = path.join(jobsDir, "t-kill.started");
  for (let i = 0; i < 300 && !(fs.existsSync(startedFlag) && gpuStatus(sd, "worker1").holders.length === 1); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(fs.existsSync(startedFlag), "detached job started on fake box");
  assert.equal(gpuStatus(sd, "worker1").holders.length, 1, "harness lock acquired");

  // Kill the local runner process mid-job.
  child.kill("SIGKILL");
  await exited;

  // 1. While the detached job is STILL running on the box, the harness lock must stay held (no collision),
  //    yet still expire by timeoutS + MARGIN_S if nobody recovers it.
  const holdersWhileBoxBusy = gpuStatus(sd, "worker1").holders;
  const holdersPastMargin = gpuStatus(sd, "worker1", undefined, Date.now() + (180 + MARGIN_S + 1) * 1000).holders;
  // Let the detached job finish cleanly on the fake box (always clean up background worker).
  fs.writeFileSync(path.join(jobsDir, "t-kill.go"), "");
  const rcFile = path.join(jobsDir, "t-kill.rc");
  for (let i = 0; i < 300 && !fs.existsSync(rcFile); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(fs.existsSync(rcFile), "detached job finished on fake box");

  // 2. Re-running box-run with the same request must recover the finished result without starting a second job.
  const recover = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/box-run.mjs`, ws, "worker1", reqFile], {
    encoding: "utf-8",
    env: { ...process.env, LOOM_DISTRO_TEST: "1" },
    timeout: 15_000,
  });
  const starts = fs.readFileSync(path.join(jobsDir, "t-kill.starts"), "utf-8").trim().split("\n").length;

  const failures: string[] = [];
  if (holdersWhileBoxBusy.length !== 1) failures.push(`harness lock vanished while detached job still ran (holders=${holdersWhileBoxBusy.length})`);
  if (holdersPastMargin.length !== 0) failures.push(`harness lock did not expire by timeoutS+MARGIN_S (holders=${holdersPastMargin.length})`);
  if (starts !== 1) failures.push(`re-run started duplicate bg job (starts=${starts}) instead of reattaching to wait`);
  if (recover.status !== 0) failures.push(`recovery exit=${recover.status}`);
  if (!/RESULT=after-runner-kill/.test(recover.stdout)) failures.push("recovered output missing RESULT=after-runner-kill");
  if (gpuStatus(sd, "worker1").holders.length !== 0) failures.push("harness lock still held after recovery");
  assert.deepEqual(failures, [], failures.join("; "));
});
