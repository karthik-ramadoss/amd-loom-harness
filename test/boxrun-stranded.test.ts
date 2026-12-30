// Stranded-job scenarios for box-run (lib/transport-saferun.ts, scripts/box-run.mjs):
//   (a) connection dies mid-job (including >30 failed tries keeping active entry for later recovery),
//   (b) connection hangs silently without error after job ends (single socket + shared ControlMaster),
//   (c) our own machine sleeps for hours (injected clock: wake recovery, box-reported vs upper-bound GPU time, no overlap),
//   (d) our runner process is killed (lock stays held while job runs, next caller recovers after job ends, reattach),
//   plus: different command with same tag refused, box unreachable during recovery leaves state alone, two concurrent
//   waiters recovering the same entry simultaneously. Fake box, injected clock, zero real waiting.
//
//   node --test test/boxrun-stranded.test.ts

import assert from "node:assert/strict";
import { spawn as spawnChild, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { readBoxRuns } from "../lib/boxruns.ts";
import { loadConfig } from "../lib/config.ts";
import { readEvents } from "../lib/events.ts";
import { acquire, detachHolder, gpuStatus, holderTerm, tryAcquire } from "../lib/gpulock.ts";
import { sshArgv } from "../lib/boxrun.ts";
import { runBoxStep } from "../lib/transport-saferun.ts";
import type { SpawnFn } from "../lib/transport.ts";
import { tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const MARGIN_S = 120;

interface FakeJob {
  tag: string;
  cmd: string;
  startedAt: number;
  endsAt: number;
  rc: number;
  output: string;
  starts: number;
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
  tag: string;
  attempt: number;
  args: string[];
  timeoutMs: number;
  maxS: number;
  job: FakeJob;
  nowS: () => number;
  advanceS: (s: number) => void;
}) => Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean } | undefined> | { code: number; stdout: string; stderr: string; timedOut?: boolean } | undefined;

function fakeBoxEnv(t: test.TestContext, opts: { jobS: number; jobRc?: number; jobOut?: string | ((tag: string, jobS: number) => string); onBg?: (ctx: { tag: string; attempt: number; nowS: () => number; advanceS: (s: number) => void }) => { code: number; stdout: string; stderr: string; timedOut?: boolean } | undefined; onWait?: WaitHook }) {
  const t0 = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: t0 });
  t.after(() => t.mock.timers.reset());
  const nowS = () => (Date.now() - t0) / 1000;
  const advanceS = (s: number) => {
    if (s > 0) t.mock.timers.tick(Math.round(s * 1000));
  };
  const { ws, cfg } = fakeWorkspace();
  const jobs = new Map<string, FakeJob>();
  const bgCounts = new Map<string, number>();
  const waitCounts = new Map<string, number>();
  let activeOnBox = 0;
  let maxConcurrentOnBox = 0;

  const sleep = async (ms: number) => {
    advanceS(ms / 1000);
  };

  const spawn: SpawnFn = async (_bin, args, sopts) => {
    const remote = args.at(-1) ?? "";
    if (remote.includes("preflight: ok")) return { code: 0, stdout: "preflight: ok\n", stderr: "" };
    const bgMatch = remote.match(/^fake-bg '([^']+)'/);
    if (bgMatch) {
      const tag = bgMatch[1];
      const bgTry = (bgCounts.get(tag) ?? 0) + 1;
      bgCounts.set(tag, bgTry);
      const bgHook = opts.onBg?.({ tag, attempt: bgTry, nowS, advanceS });
      if (bgHook) return bgHook;
      const cmdMatch = remote.match(/-- bash -c '(.+)'$/);
      const startedAt = nowS();
      // Check overlap with any previously started job still running on the box.
      activeOnBox = [...jobs.values()].filter((j) => j.startedAt <= startedAt && startedAt < j.endsAt).length + 1;
      maxConcurrentOnBox = Math.max(maxConcurrentOnBox, activeOnBox);
      const prev = jobs.get(tag);
      const outText = typeof opts.jobOut === "function" ? opts.jobOut(tag, opts.jobS) : (opts.jobOut ?? `RESULT=${tag}\nEND rc=0 elapsed=${opts.jobS}s\n`);
      jobs.set(tag, {
        tag,
        cmd: cmdMatch?.[1] ?? "",
        startedAt,
        endsAt: startedAt + opts.jobS,
        rc: opts.jobRc ?? 0,
        output: outText,
        starts: (prev?.starts ?? 0) + 1,
      });
      return { code: 0, stdout: `1234 /fake/locks/jobs/${tag}.log\n`, stderr: "" };
    }
    const waitMatch = remote.match(/^fake-wait '([^']+)' (\d+)$/);
    if (waitMatch) {
      const tag = waitMatch[1];
      const maxS = Number(waitMatch[2]);
      const job = jobs.get(tag);
      if (!job) return { code: 1, stdout: "", stderr: `unknown tag ${tag}\n` };
      const attempt = (waitCounts.get(tag) ?? 0) + 1;
      waitCounts.set(tag, attempt);
      const hook = await opts.onWait?.({ tag, attempt, args, timeoutMs: sopts?.timeoutMs ?? 900_000, maxS, job, nowS, advanceS });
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

  const seedStranded = (tag: string, cmd: string, jobEndsAtS: number, timeoutS: number | undefined, output = `RESULT=${tag}\nEND rc=0 elapsed=${opts.jobS}s\n`, extra: { stateDir?: string; pid?: number; host?: string; jobRc?: number } = {}) => {
    const startedAt = nowS();
    jobs.set(tag, { tag, cmd, startedAt, endsAt: jobEndsAtS, rc: extra.jobRc ?? 0, output, starts: 1 });
    const ownerSd = extra.stateDir ?? cfg.stateDir;
    const acq = tryAcquire(cfg.stateDir, "worker1", { who: "dead-lane", purpose: cmd, priority: "quality", timing: true, pid: extra.pid ?? 99999999 });
    assert.ok(acq.ok);
    const exp = new Date(Date.now() + (timeoutS !== undefined ? timeoutS + MARGIN_S : 86_400) * 1000).toISOString();
    detachHolder(cfg.stateDir, "worker1", acq.id, exp);
    const dir = path.join(cfg.stateDir, "gpu", "worker1", "active");
    fs.mkdirSync(dir, { recursive: true });
    const af = path.join(dir, `${tag}.json`);
    fs.writeFileSync(af, JSON.stringify({ tag, box: "worker1", cmd, lockName: "worker1", lockId: acq.id, pid: extra.pid ?? 99999999, host: extra.host ?? "other-or-dead", startedAt: new Date(Date.now()).toISOString(), expiresAt: exp, stateDir: ownerSd }));
    return { lockId: acq.id, activeFile: af };
  };

  return { ws, cfg, t0, nowS, advanceS, jobs, waitCounts, spawn, sleep, req, seedStranded, getMaxConcurrent: () => maxConcurrentOnBox };
}

test("(a1) connection dies mid-job: reconnects, finds result, lock held <= job + margin", async (t) => {
  const env = fakeBoxEnv(t, {
    jobS: 180,
    jobOut: "RESULT=mid-drop-ok\nEND rc=0 elapsed=180s\n",
    onWait: ({ attempt, advanceS }) => {
      if (attempt === 1) { advanceS(40); return { code: 255, stdout: "", stderr: "Connection reset\n" }; }
      if (attempt === 2) { advanceS(5); return { code: 255, stdout: "", stderr: "Connection timed out\n" }; }
      return undefined;
    },
  });
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-drop"), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.match(r.out, /RESULT=mid-drop-ok/);
  assert.equal(env.jobs.get("t-drop")!.starts, 1);
  assert.ok(env.nowS() <= 180 + MARGIN_S);
  assert.equal(gpuStatus(env.cfg.stateDir, "worker1", undefined, Date.now()).holders.length, 0);
});

test("(a2) connection dies right after job ends: reconnects within margin", async (t) => {
  const env = fakeBoxEnv(t, {
    jobS: 180,
    jobOut: "RESULT=post-end-drop\nEND rc=0 elapsed=180s\n",
    onWait: ({ attempt, job, nowS, advanceS }) => {
      if (attempt === 1) { advanceS(Math.max(0, job.endsAt - nowS())); return { code: 255, stdout: "", stderr: "Broken pipe\n" }; }
      if (attempt === 2) return { code: 255, stdout: "", stderr: "No route to host\n" };
      return undefined;
    },
  });
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-postdrop"), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.match(r.out, /RESULT=post-end-drop/);
  assert.ok(env.nowS() <= 180 + MARGIN_S);
});

test("(a3) connection fails >30 tries: active entry stays and later start recovers result without duplicate bg", async (t) => {
  let online = false;
  const env = fakeBoxEnv(t, {
    jobS: 180,
    jobOut: "RESULT=after-30-drops\nEND rc=0 elapsed=180s\n",
    onWait: () => (online ? undefined : { code: 255, stdout: "", stderr: "Network unreachable\n" }),
  });
  const first = await runBoxStep(env.cfg, "worker1", env.req("t-30", { timeoutS: 1800 }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(first.rc, 255);
  assert.equal(env.jobs.get("t-30")!.starts, 1);
  // Detached lock & active entry stay intact while box is unreachable.
  assert.equal(gpuStatus(env.cfg.stateDir, "worker1", undefined, Date.now()).holders.length, 1);
  // Later when the box comes back, re-running with the same tag reattaches and gets the result.
  online = true;
  const second = await runBoxStep(env.cfg, "worker1", env.req("t-30", { timeoutS: 1800 }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(second.rc, 0, second.log);
  assert.match(second.out, /RESULT=after-30-drops/);
  assert.equal(env.jobs.get("t-30")!.starts, 1, "reattached without calling bg a second time");
  assert.equal(gpuStatus(env.cfg.stateDir, "worker1", undefined, Date.now()).holders.length, 0);
});

test("(b1) silent hang after job ends (single socket): result found and lock <= job + margin", async (t) => {
  const env = fakeBoxEnv(t, {
    jobS: 180,
    jobOut: "RESULT=silent-hang-ok\nEND rc=0 elapsed=180s\n",
    onWait: ({ attempt, args, timeoutMs, job, nowS, advanceS }) => {
      if (attempt !== 1) return undefined;
      const kaMs = keepaliveMs(args);
      const startS = nowS();
      const sliceEnd = startS + timeoutMs / 1000;
      const kaEnd = kaMs !== undefined ? job.endsAt + kaMs / 1000 : Infinity;
      const targetS = Math.min(sliceEnd, kaEnd);
      advanceS(Math.max(0, targetS - nowS()));
      return kaEnd < sliceEnd ? { code: 255, stdout: "", stderr: "Timeout, server not responding.\n" } : { code: 124, stdout: "", stderr: "", timedOut: true };
    },
  });
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-hang"), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.match(r.out, /RESULT=silent-hang-ok/);
  assert.ok(env.nowS() <= 180 + MARGIN_S, `lock held until t=${env.nowS()}s > ${180 + MARGIN_S}s`);
});

test("(b2) shared ControlMaster hangs silently after job ends: bypasses hung master, finds result, lock <= job + margin", async (t) => {
  const env = fakeBoxEnv(t, {
    jobS: 180,
    jobOut: "RESULT=cm-hang-ok\nEND rc=0 elapsed=180s\n",
    onWait: ({ args, timeoutMs, job, nowS, advanceS }) => {
      if (bypassesControlMaster(args)) return undefined;
      advanceS(Math.max(job.endsAt - nowS(), 0) + timeoutMs / 1000);
      return { code: 124, stdout: "", stderr: "", timedOut: true };
    },
  });
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-cm"), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, `hung ControlMaster lost result (rc=${r.rc})`);
  assert.match(r.out, /RESULT=cm-hang-ok/);
  assert.ok(env.nowS() <= 180 + MARGIN_S, `held until t=${env.nowS()}s > ${180 + MARGIN_S}s`);
});

test("(c1) machine sleeps 5 h (box reports elapsed): result found & lock free within margin of wake, GPU time = box time (not 5 h)", async (t) => {
  const jobS = 600;
  const wakeAtS = 100 + 5 * 3600;
  const env = fakeBoxEnv(t, {
    jobS,
    jobOut: `RESULT=after-5h-sleep\nEND rc=0 elapsed=${jobS}s\n`,
    onWait: ({ attempt, advanceS, nowS }) => {
      if (attempt !== 1) return undefined;
      advanceS(wakeAtS - nowS());
      return { code: 255, stdout: "", stderr: "Broken pipe\n" };
    },
  });
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-sleep-exact"), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.match(r.out, /RESULT=after-5h-sleep/);
  assert.ok(env.nowS() <= wakeAtS + MARGIN_S, `released at ${env.nowS()}s > wake+${MARGIN_S}s`);
  assert.equal(gpuStatus(env.cfg.stateDir, "worker1", undefined, Date.now()).holders.length, 0);
  assert.equal(r.gpuS, jobS, `booked ${r.gpuS}s instead of box-reported ${jobS}s`);
  assert.equal(r.gpuSUpperBound, undefined);
  const row = readBoxRuns(env.cfg.stateDir).at(-1)!;
  assert.equal(row.gpuS, jobS);
  assert.equal(row.gpuSUpperBound, undefined);
});

test("(c2) machine sleeps 5 h (box does NOT report duration): result found, lock free after wake, GPU time marked upper limit", async (t) => {
  const jobS = 600;
  const wakeAtS = 100 + 5 * 3600;
  const env = fakeBoxEnv(t, {
    jobS,
    jobOut: "RESULT=after-5h-nodur\nEND rc=0\n",
    onWait: ({ attempt, advanceS, nowS }) => {
      if (attempt !== 1) return undefined;
      advanceS(wakeAtS - nowS());
      return { code: 255, stdout: "", stderr: "Broken pipe\n" };
    },
  });
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-sleep-ub"), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.match(r.out, /RESULT=after-5h-nodur/);
  assert.ok(env.nowS() <= wakeAtS + MARGIN_S);
  assert.equal(r.gpuSUpperBound, true, "must mark GPU time as an upper limit when box did not report duration");
  assert.equal(readBoxRuns(env.cfg.stateDir).at(-1)!.gpuSUpperBound, true);
});

test("(c3) machine sleeps mid-job while job STILL runs on box: second job never starts beside first", async (t) => {
  const jobS = 600;
  let startedJob2: Promise<any> | undefined;
  const env = fakeBoxEnv(t, {
    jobS,
    onWait: ({ tag, attempt, advanceS, nowS }) => {
      if (tag === "t-c3-first" && attempt === 1) {
        // Machine sleeps 200 s (wakes at t=300 s while t-c3-first still runs until t=600 s).
        advanceS(300 - nowS());
        // A second job arrives immediately on wake.
        startedJob2 = runBoxStep(env.cfg, "worker1", env.req("t-c3-second", { who: "lane-b", cmd: "bash other.sh" }), { spawn: env.spawn, sleep: env.sleep, test: false });
        return { code: 255, stdout: "", stderr: "Broken pipe\n" };
      }
      return undefined;
    },
  });
  const r1 = await runBoxStep(env.cfg, "worker1", env.req("t-c3-first"), { spawn: env.spawn, sleep: env.sleep, test: false });
  const r2 = await startedJob2!;
  assert.equal(r1.rc, 0);
  assert.equal(r2.rc, 0);
  assert.equal(env.getMaxConcurrent(), 1, "second job overlapped first on the box");
  assert.ok(env.jobs.get("t-c3-second")!.startedAt >= env.jobs.get("t-c3-first")!.endsAt);
});

test("different command with same tag is refused (both active and recovered result)", async (t) => {
  const env = fakeBoxEnv(t, { jobS: 180 });
  const { activeFile } = env.seedStranded("t-dup", "bash original.sh", 180, 180, "RESULT=old-cmd\nEND rc=0 elapsed=180s\n");
  const errs1: string[] = [];
  const r1 = await runBoxStep(env.cfg, "worker1", env.req("t-dup", { cmd: "bash different.sh" }), { spawn: env.spawn, sleep: env.sleep, err: (s) => errs1.push(s), test: false });
  assert.equal(r1.rc, 2);
  assert.match(errs1.join("") + r1.log, /different command/i);
  assert.doesNotMatch(r1.out, /RESULT=old-cmd/);
  assert.equal(env.jobs.get("t-dup")!.starts, 1, "did not start a second job");
  assert.ok(fs.existsSync(activeFile), "existing active entry left intact");

  // Once another job recovers t-dup into .result.json, a different command with the same tag is still refused.
  env.advanceS(180);
  const other = await runBoxStep(env.cfg, "worker1", env.req("t-other", { who: "lane-b", cmd: "bash other.sh" }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(other.rc, 0, other.log);
  const errs2: string[] = [];
  const r2 = await runBoxStep(env.cfg, "worker1", env.req("t-dup", { cmd: "bash different.sh" }), { spawn: env.spawn, sleep: env.sleep, err: (s) => errs2.push(s), test: false });
  assert.equal(r2.rc, 2);
  assert.match(errs2.join("") + r2.log, /different command/i);
  assert.doesNotMatch(r2.out, /RESULT=old-cmd/);
  // The original command still gets its saved result.
  const ok = await runBoxStep(env.cfg, "worker1", env.req("t-dup", { cmd: "bash original.sh" }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(ok.rc, 0);
  assert.match(ok.out, /RESULT=old-cmd/);
  assert.equal(env.jobs.get("t-dup")!.starts, 1);
});

test("box unreachable during recovery: leaves active entry and detached lock intact, does not start next job early", async (t) => {
  const env = fakeBoxEnv(t, {
    jobS: 180,
    onWait: ({ tag }) => (tag === "t-unreach" ? { code: 255, stdout: "", stderr: "Host unreachable\n" } : undefined),
  });
  const { activeFile } = env.seedStranded("t-unreach", "bash first.sh", 180, 180);
  // Advance past job end (t=200 s) while still within timeoutS + MARGIN_S (300 s); box refuses to answer recovery probe.
  env.advanceS(200);
  let probes = 0;
  const origSpawn = env.spawn;
  const spawn: SpawnFn = async (bin, args, sopts) => {
    const remote = args.at(-1) ?? "";
    if (remote.includes("fake-wait 't-unreach'")) probes++;
    return origSpawn(bin, args, sopts);
  };
  // Run job B with a short check: while box cannot be asked (t < 300s), t-unreach stays active & locked.
  // Once t passes expiresAt (300s), it gets one last question and then is cleaned up as "unknown" (does not stay forever).
  const rB = await runBoxStep(env.cfg, "worker1", env.req("t-after-unreach", { who: "lane-b", cmd: "bash second.sh" }), { spawn, sleep: env.sleep, test: false });
  assert.equal(rB.rc, 0, rB.log);
  assert.ok(probes >= 1 && probes <= 3, `expected throttled probes + 1 last question, got ${probes}`);
  assert.ok(env.jobs.get("t-after-unreach")!.startedAt >= 180 + MARGIN_S, `started at ${env.jobs.get("t-after-unreach")!.startedAt}s before timeoutS+margin (${180 + MARGIN_S}s) despite unreachable box`);
  assert.equal(fs.existsSync(activeFile), false, "expired entry cleaned up after one last question");
  const saved = JSON.parse(fs.readFileSync(path.join(env.cfg.stateDir, "box-run", "t-unreach.result.json"), "utf-8"));
  assert.equal(saved.verdict, "unknown");
});

test("two waiting jobs recover the same stranded entry at the exact same moment: single probe, saved result, serialized runs", async (t) => {
  let releaseProbe!: () => void;
  const gate = new Promise<void>((r) => (releaseProbe = r));
  let probeCalls = 0;
  const env = fakeBoxEnv(t, {
    jobS: 180,
    onWait: async ({ tag }) => {
      if (tag === "t-race") {
        probeCalls++;
        // Hold first probe open briefly while the second waiter enters recoverStranded simultaneously.
        if (probeCalls === 1) await gate;
      }
      return undefined;
    },
  });
  const { activeFile } = env.seedStranded("t-race", "bash raced.sh", 180, 180, "RESULT=shared-recovery\nEND rc=0 elapsed=180s\n");
  env.advanceS(190); // t-race already finished on box

  const pB = runBoxStep(env.cfg, "worker1", env.req("t-wait-b", { who: "lane-b", cmd: "bash b.sh" }), { spawn: env.spawn, sleep: env.sleep, test: false });
  const pC = runBoxStep(env.cfg, "worker1", env.req("t-wait-c", { who: "lane-c", cmd: "bash c.sh" }), { spawn: env.spawn, sleep: env.sleep, test: false });
  // Let both enter recoverStranded, then let the winning probe finish.
  await new Promise((r) => setImmediate(r));
  releaseProbe();
  const [rB, rC] = await Promise.all([pB, pC]);

  assert.equal(rB.rc, 0, rB.log);
  assert.equal(rC.rc, 0, rC.log);
  assert.equal(probeCalls, 1, `expected exactly 1 recovery probe, got ${probeCalls}`);
  assert.equal(fs.existsSync(activeFile), false, "active entry removed after recovery");
  assert.equal(env.getMaxConcurrent(), 1, "two waiters never overlapped on the box");
  // Original lane still gets its recovered result without restarting bg.
  const rA = await runBoxStep(env.cfg, "worker1", env.req("t-race", { cmd: "bash raced.sh" }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(rA.rc, 0);
  assert.match(rA.out, /RESULT=shared-recovery/);
  assert.equal(env.jobs.get("t-race")!.starts, 1);
});

function realFakeBoxWorld() {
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
  // Trigger-file detached job: checks overlap on box.lock, waits for $J/$tag.go (or runs immediately if $tag != t-kill).
  w(
    "bg",
    `#!/bin/bash\ntag=$1; shift; while [ "$1" != "--" ]; do shift; done; shift\nJ=${jobsDir}\necho 1 >> "$J/$tag.starts"\n[ -e "${locks}/box.lock" ] && echo "$tag" >> "${locks}/overlap.log"\ntouch "${locks}/box.lock" "$J/$tag.started"\n( if [ "$tag" = "t-kill" ]; then while [ ! -e "$J/$tag.go" ]; do sleep 0.02; done; fi; "$@" > "$J/$tag.out" 2>&1; rc=$?; cat "$J/$tag.out" > "$J/$tag.log"; echo "END rc=$rc elapsed=180s" >> "$J/$tag.log"; echo $rc > "$J/$tag.rc"; rm -f "${locks}/box.lock" ) >/dev/null 2>&1 &\necho "$! $J/$tag.log"\n`,
  );
  w(
    "wait",
    `#!/bin/bash\nJ=${jobsDir}\nmax=\${2:-2}\n[ "$max" -le 1 ] && { [ -e "$J/$1.rc" ] && { cat "$J/$1.log"; exit $(cat "$J/$1.rc"); }; exit 124; }\nfor i in $(seq 1 100); do [ -e "$J/$1.rc" ] && { cat "$J/$1.log"; exit $(cat "$J/$1.rc"); }; sleep 0.02; done\nexit 124\n`,
  );
  fs.writeFileSync(
    path.join(ws, "loom-distro.json"),
    JSON.stringify({
      workspace: ".",
      boxRun: { deepPreflight: false },
      boxes: [{ name: "worker1", host: "u@box", sshBin: "bash", sshArgs: [path.join(bin, "ssh")], safeRun: { bg: `bash ${path.join(bin, "bg")}`, wait: `bash ${path.join(bin, "wait")}`, locks } }],
    }),
  );
  return { ws, remote, locks, jobsDir, sd: path.join(ws, ".loom-distro") };
}

test("(d1) runner killed mid-job: second job never starts while first still runs, then recovers first's result and runs", async () => {
  const { ws, remote, locks, jobsDir, sd } = realFakeBoxWorld();
  const s1 = path.join(remote, "job1.sh");
  const s2 = path.join(remote, "job2.sh");
  fs.writeFileSync(s1, "echo RESULT=from-killed-runner\nexit 0\n");
  fs.writeFileSync(s2, "echo RESULT=second-job-ok\nexit 0\n");
  const req1 = path.join(ws, "req1.json");
  const req2 = path.join(ws, "req2.json");
  fs.writeFileSync(req1, JSON.stringify({ tag: "t-kill", cmd: `bash ${s1}`, priority: "quality", who: "lane-a", timeoutS: 180 }));
  fs.writeFileSync(req2, JSON.stringify({ tag: "t-next", cmd: `bash ${s2}`, priority: "quality", who: "lane-b", timeoutS: 60 }));

  const c1 = spawnChild(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/box-run.mjs`, ws, "worker1", req1], { env: { ...process.env, LOOM_DISTRO_TEST: "1" }, stdio: "pipe" });
  const c1Exit = new Promise<void>((res) => c1.on("exit", () => res()));
  // The runner says "started" only after it has set the lock's final limit; killed earlier, the lock still has the start's longer one.
  let c1Out = "";
  await new Promise<void>((res) => { c1.stdout.on("data", (d) => { if (/started t-kill on worker1/.test((c1Out += d))) res(); }); c1.on("exit", () => res()); });
  assert.match(c1Out, /started t-kill on worker1/);
  assert.ok(fs.existsSync(path.join(jobsDir, "t-kill.started")));

  // Kill runner 1 while t-kill still runs on the fake box.
  c1.kill("SIGKILL");
  await c1Exit;
  assert.equal(gpuStatus(sd, "worker1").holders.length, 1, "detached lock survives runner death");
  assert.equal(gpuStatus(sd, "worker1", undefined, Date.now() + (180 + MARGIN_S + 1) * 1000).holders.length, 0, "lock still bounded by timeoutS + margin");

  // Start second job (different tag & lane) while t-kill is STILL running on the box.
  const c2 = spawnChild(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/box-run.mjs`, ws, "worker1", req2], { env: { ...process.env, LOOM_DISTRO_TEST: "1" }, stdio: "pipe" });
  let c2Out = "";
  c2.stdout.on("data", (d) => (c2Out += d));
  const c2Exit = new Promise<number>((res) => c2.on("exit", (code) => res(code ?? -1)));
  // Wait until job 2 has definitely queued behind t-kill's detached lock.
  for (let i = 0; i < 200 && !/queued for worker1/.test(c2Out); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.existsSync(path.join(jobsDir, "t-next.started")), false, "second job must NEVER start while t-kill still runs");

  // Now let t-kill finish on the fake box; job 2 recovers t-kill, releases its lock, and then runs t-next.
  fs.writeFileSync(path.join(jobsDir, "t-kill.go"), "");
  assert.equal(await c2Exit, 0, c2Out);
  assert.match(c2Out, /RESULT=second-job-ok/);
  assert.equal(fs.existsSync(path.join(locks, "overlap.log")), false, "zero overlap on the box");

  // Lane A re-runs box-run with req1 and gets its recovered result without starting bg a second time.
  const r1 = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/box-run.mjs`, ws, "worker1", req1], { encoding: "utf-8", env: { ...process.env, LOOM_DISTRO_TEST: "1" }, timeout: 15_000 });
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.match(r1.stdout, /RESULT=from-killed-runner/);
  assert.equal(fs.readFileSync(path.join(jobsDir, "t-kill.starts"), "utf-8").trim().split("\n").length, 1);
  assert.equal(gpuStatus(sd, "worker1").holders.length, 0);
});

test("(d2) runner killed mid-job: same tag reattaches directly without duplicate bg", async () => {
  const { ws, remote, jobsDir, sd } = realFakeBoxWorld();
  const s1 = path.join(remote, "job1.sh");
  fs.writeFileSync(s1, "echo RESULT=direct-reattach\nexit 0\n");
  const req1 = path.join(ws, "req1.json");
  fs.writeFileSync(req1, JSON.stringify({ tag: "t-kill", cmd: `bash ${s1}`, priority: "quality", who: "lane-a", timeoutS: 180 }));

  const c1 = spawnChild(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/box-run.mjs`, ws, "worker1", req1], { env: { ...process.env, LOOM_DISTRO_TEST: "1" }, stdio: "pipe" });
  const c1Exit = new Promise<void>((res) => c1.on("exit", () => res()));
  for (let i = 0; i < 300 && !(fs.existsSync(path.join(jobsDir, "t-kill.started")) && gpuStatus(sd, "worker1").holders[0]?.detached); i++) await new Promise((r) => setTimeout(r, 20));
  c1.kill("SIGKILL");
  await c1Exit;

  fs.writeFileSync(path.join(jobsDir, "t-kill.go"), "");
  for (let i = 0; i < 300 && !fs.existsSync(path.join(jobsDir, "t-kill.rc")); i++) await new Promise((r) => setTimeout(r, 20));

  const r1 = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/box-run.mjs`, ws, "worker1", req1], { encoding: "utf-8", env: { ...process.env, LOOM_DISTRO_TEST: "1" }, timeout: 15_000 });
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.match(r1.stdout, /RESULT=direct-reattach/);
  assert.equal(fs.readFileSync(path.join(jobsDir, "t-kill.starts"), "utf-8").trim().split("\n").length, 1);
  assert.equal(gpuStatus(sd, "worker1").holders.length, 0);
});

test("no timeoutS: 2 h job, runner drops at 10 min, second job at 90 min does not start early (lock lasts 24 h)", async (t) => {
  let dropFirst = false;
  const env = fakeBoxEnv(t, {
    jobS: 7200,
    onWait: ({ tag, nowS, advanceS }) => {
      if (tag === "t-nolim" && nowS() < 600) { advanceS(600 - nowS()); dropFirst = true; return { code: 255, stdout: "", stderr: "killed\n" }; }
      if (tag === "t-nolim" && dropFirst) return { code: 255, stdout: "", stderr: "killed\n" };
      return undefined;
    },
  });
  // Runner 1 starts without timeoutS, drops at 10 min (keepActive leaves detached lock & active entry).
  const r1 = await runBoxStep(env.cfg, "worker1", env.req("t-nolim", { timeoutS: undefined }), { spawn: env.spawn, sleep: async () => {}, test: false });
  assert.equal(r1.rc, 255);
  const holder = gpuStatus(env.cfg.stateDir, "worker1", undefined, Date.now()).holders[0];
  assert.ok(holder?.detached && holder.expiresAt, "detached lock held");
  assert.ok(Date.parse(holder.expiresAt) >= env.t0 + 24 * 3600_000, `expiresAt ${holder.expiresAt} < 24 h`);
  // At 90 min (5400 s), job 1 is STILL running until 120 min (7200 s). Box is reachable again; job 2 must NOT start at 90 min!
  dropFirst = false;
  env.advanceS(5400 - env.nowS());
  const r2 = await runBoxStep(env.cfg, "worker1", env.req("t-after-nolim", { who: "lane-b", cmd: "bash other.sh", timeoutS: 60 }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r2.rc, 0, r2.log);
  assert.equal(env.getMaxConcurrent(), 1, "second job overlapped 2 h job without timeoutS");
  assert.ok(env.jobs.get("t-after-nolim")!.startedAt >= 7200, `started at ${env.jobs.get("t-after-nolim")!.startedAt}s < 7200s`);
});

test("slow start (2 hung tries = 30 min): expiresAt refreshed after start succeeds so job gets its whole limit", async (t) => {
  let dropFirst = false;
  const env = fakeBoxEnv(t, {
    jobS: 1800,
    onBg: ({ tag, attempt, advanceS }) => {
      if (tag === "t-slowbg" && attempt <= 2) { advanceS(900); return { code: 124, stdout: "", stderr: "", timedOut: true }; }
      return undefined;
    },
    onWait: ({ tag }) => (tag === "t-slowbg" && dropFirst ? { code: 255, stdout: "", stderr: "lost\n" } : undefined),
  });
  // First 2 start tries hang 15 min each (30 min); job starts at t=30 min (ends at t=60 min, timeoutS=30 min).
  dropFirst = true;
  const r1 = await runBoxStep(env.cfg, "worker1", env.req("t-slowbg", { timeoutS: 1800 }), { spawn: env.spawn, sleep: async () => {}, test: false });
  assert.equal(r1.rc, 255);
  assert.equal(env.jobs.get("t-slowbg")!.startedAt, 1800);
  // At t=50 min (3000 s > old pre-start expiresAt 1920 s, < real end 3600 s), job 2 arrives while job 1 still runs.
  dropFirst = false;
  env.advanceS(3000 - env.nowS());
  const r2 = await runBoxStep(env.cfg, "worker1", env.req("t-after-slowbg", { who: "lane-b", cmd: "bash other.sh", timeoutS: 60 }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r2.rc, 0, r2.log);
  assert.equal(env.getMaxConcurrent(), 1, "second job overlapped slow-started job before its limit");
  assert.ok(env.jobs.get("t-after-slowbg")!.startedAt >= 3600, `started at ${env.jobs.get("t-after-slowbg")!.startedAt}s < 3600s`);
});

test("slow start of a short job (15 min hung, limit 90 s): nobody else gets the lock while the start is still being tried", async (t) => {
  let other: { ok: boolean } | undefined;
  const env = fakeBoxEnv(t, {
    jobS: 90,
    onBg: ({ attempt, advanceS }) => {
      if (attempt > 1) return undefined;
      advanceS(900);
      other = tryAcquire(env.cfg.stateDir, "worker1", { who: "lane-b", purpose: "next", priority: "quality", timing: true, pid: process.pid });
      return { code: 0, stdout: "", stderr: "", timedOut: true };
    },
  });
  const r = await runBoxStep(env.cfg, "worker1", env.req("short-slow-start"), { spawn: env.spawn, sleep: env.sleep, now: () => Date.now(), test: true });
  assert.equal(other?.ok, false, "the lock is still ours while the start is being retried");
  assert.equal(r.rc, 0);
});

test("recovery probe throttled to at most once per minute per entry while waiting", async (t) => {
  const probeTimes: number[] = [];
  const env = fakeBoxEnv(t, {
    jobS: 150,
    onWait: ({ tag, nowS }) => {
      if (tag === "t-throt") probeTimes.push(nowS());
      return undefined;
    },
  });
  env.seedStranded("t-throt", "bash slow.sh", 150, 300);
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-wait-throt", { who: "lane-b", cmd: "bash b.sh" }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.ok(probeTimes.length <= 4, `probed ${probeTimes.length} times in 150 s (expected <= 4 at >=60 s spacing): ${probeTimes.join(",")}`);
  for (let i = 1; i < probeTimes.length; i++) assert.ok(probeTimes[i] - probeTimes[i - 1] >= 60, `probes too close: ${probeTimes[i - 1]} -> ${probeTimes[i]}`);
});

test("expired entry whose job ends with 124 gets one last question then is cleaned up as unknown", async (t) => {
  let probes = 0;
  const env = fakeBoxEnv(t, {
    jobS: 180,
    onWait: ({ tag }) => {
      if (tag === "t-124") { probes++; return { code: 124, stdout: "", stderr: "" }; }
      return undefined;
    },
  });
  const { activeFile } = env.seedStranded("t-124", "bash timed.sh", 180, 180, "", { jobRc: 124 });
  env.advanceS(180 + MARGIN_S + 10); // past expiresAt
  const r1 = await runBoxStep(env.cfg, "worker1", env.req("t-after-124", { who: "lane-b", cmd: "bash b.sh" }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r1.rc, 0, r1.log);
  assert.equal(probes, 1, "exactly one last question after expiry");
  assert.equal(fs.existsSync(activeFile), false, "expired 124 entry removed");
  assert.match(r1.log, /recovered stranded t-124.*unknown/i);
  const saved = JSON.parse(fs.readFileSync(path.join(env.cfg.stateDir, "box-run", "t-124.result.json"), "utf-8"));
  assert.equal(saved.verdict, "unknown");
  const r2 = await runBoxStep(env.cfg, "worker1", env.req("t-after-124-2", { who: "lane-b", cmd: "bash c.sh" }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r2.rc, 0);
  assert.equal(probes, 1, "never probed again once cleaned up");
});

test("recovery announces in recovering run output and writes a result event in the owner state folder", async (t) => {
  const ownerSd = tmp("stranded-owner-sd-");
  const env = fakeBoxEnv(t, { jobS: 60 });
  env.seedStranded("t-notify", "bash owner.sh", 60, 180, "RESULT=owner-ok\nEND rc=0 elapsed=60s\n", { stateDir: ownerSd });
  env.advanceS(70);
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-recoverer", { who: "lane-b", cmd: "bash b.sh" }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.match(r.log, /recovered stranded t-notify on worker1/i);
  const evs = readEvents(ownerSd);
  assert.ok(evs.some((e) => e.type === "result" && e.text.includes("t-notify") && e.data?.tag === "t-notify"), `expected result event in owner events.jsonl, got ${JSON.stringify(evs)}`);
});

test("same tag while first runner is still alive is refused", async (t) => {
  const env = fakeBoxEnv(t, { jobS: 180 });
  const { activeFile } = env.seedStranded("t-alive", "bash same.sh", 180, 180, undefined, { pid: process.pid, host: os.hostname() });
  const errs: string[] = [];
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-alive", { cmd: "bash same.sh" }), { spawn: env.spawn, sleep: env.sleep, err: (s) => errs.push(s), test: false });
  assert.equal(r.rc, 2);
  assert.match(errs.join("") + r.log, /still running/i);
  assert.equal(env.jobs.get("t-alive")!.starts, 1, "did not start a duplicate job");
  assert.ok(fs.existsSync(activeFile), "alive runner's active entry untouched");
});

test("no timeoutS: a job of 30 h keeps its lock while its runner lives, and gives it up at the end", async (t) => {
  const env = fakeBoxEnv(t, { jobS: 30 * 3600, onWait: ({ nowS }) => {
    const h = gpuStatus(env.cfg.stateDir, "worker1", undefined, Date.now()).holders;
    assert.equal(h.length, 1, `nobody holds the box after ${nowS()} s, the job still runs`);
    return undefined;
  } });
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-30h", { timeoutS: undefined }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.equal(gpuStatus(env.cfg.stateDir, "worker1", undefined, Date.now()).holders.length, 0);
});

test("under a lock its caller holds: the caller has it back as it was, whether it lived with its process or until a time", async (t) => {
  const env = fakeBoxEnv(t, { jobS: 60 });
  t.after(() => { delete process.env.LOOM_GPU_LOCK_HELD; });
  const lock = await acquire(env.cfg.stateDir, "worker1", { who: "gates", purpose: "a row of steps", priority: "quality", timing: true });
  let during: unknown;
  const spawn: SpawnFn = async (bin, args, o) => {
    if ((args.at(-1) ?? "").startsWith("fake-wait")) during = holderTerm(env.cfg.stateDir, "worker1", lock.id);
    return env.spawn(bin, args, o);
  };
  // Two steps in a row: the second one must not queue behind its own caller.
  for (const tag of ["t-under-1", "t-under-2"]) {
    const r = await runBoxStep(env.cfg, "worker1", env.req(tag), { spawn, sleep: env.sleep, test: false });
    assert.equal(r.rc, 0, r.log);
    assert.equal((during as { detached?: boolean }).detached, true, "while the job runs the lock does not hang on a process");
    assert.deepEqual(holderTerm(env.cfg.stateDir, "worker1", lock.id), {}, "afterwards it lives with the caller again");
  }
  // A hold until a time (loom-pi gpu acquire) is never shortened.
  const until = new Date(Date.now() + 5 * 3600_000).toISOString();
  detachHolder(env.cfg.stateDir, "worker1", lock.id, until);
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-under-3"), { spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.deepEqual(during, { detached: true, expiresAt: until });
  assert.deepEqual(holderTerm(env.cfg.stateDir, "worker1", lock.id), { detached: true, expiresAt: until });
  lock.release();
});

test("a stranded entry that cannot be recovered does not stop the next run", async (t) => {
  const env = fakeBoxEnv(t, { jobS: 30 });
  // Its owner's state folder cannot be written: a file is in the way.
  const blocked = path.join(env.ws, "blocked");
  fs.writeFileSync(blocked, "");
  const { lockId } = env.seedStranded("t-broken", "bash old.sh", 0, 0, undefined, { stateDir: blocked });
  detachHolder(env.cfg.stateDir, "worker1", lockId, new Date(Date.now() - 1000).toISOString());
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-goes-on"), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.match(r.log, /could not recover stranded t-broken on worker1/);
});

test("a box's own ssh options win over the defaults, in every way of writing them", () => {
  const opts = (sshArgs: string[]) => sshArgv({ sshBin: "ssh", sshArgs, host: "u@box" }, "true")[1].join(" ");
  assert.match(opts([]), /ControlMaster=no/);
  for (const own of [["-o", "ControlMaster=auto"], ["-oControlMaster=auto"], ["-o", "ControlMaster auto"], ["-o", "controlmaster = auto"]]) assert.doesNotMatch(opts(own), /ControlMaster=no/, own.join(" "));
});

test("the job's meta file is replaced in one step: a reader never sees half of it", async (t) => {
  const env = fakeBoxEnv(t, { jobS: 30 });
  const meta = path.join(env.ws, "bench.meta"), before = JSON.stringify({ name: "bench", pid: 1, startedAt: new Date().toISOString() });
  fs.writeFileSync(meta, before);
  const fd = fs.openSync(meta, "r"); // a reader that has the file open while the run writes its phases
  t.after(() => fs.closeSync(fd));
  const r = await runBoxStep(env.cfg, "worker1", env.req("t-meta", { jobMeta: meta }), { spawn: env.spawn, sleep: env.sleep, test: false });
  assert.equal(r.rc, 0, r.log);
  assert.equal(fs.readFileSync(fd, "utf-8"), before, "the open file is the old one, whole");
  assert.ok(JSON.parse(fs.readFileSync(meta, "utf-8")).phases.released, "the path has the new one");
});
