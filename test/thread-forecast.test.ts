// Tests for T1 (experiment threads) and T2 (forecasts) using made-up records only.
//
//   node --test test/thread-forecast.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import compactionExt from "../extensions/compaction.ts";
import jobsExt from "../extensions/jobs.ts";
import { appendBoxRun, readBoxRuns } from "../lib/boxruns.ts";
import { conclude } from "../lib/conclude.ts";
import { resolveConfig } from "../lib/config.ts";
import {
  buildForecastSpec,
  evaluateForecast,
  extractActualForForecast,
  forecastFromEntry,
  formatForecastReport,
  summarizeForecasts,
} from "../lib/forecast.ts";
import { Ledger } from "../lib/ledger.ts";
import {
  guardThread,
  packageIdentityFor,
  prepareJobThread,
  prepareNoteThread,
  readGitCommit,
  readGitState,
  readJobMetas,
  resetThreadErrors,
  threadErrorCount,
  threadErrorReason,
} from "../lib/thread.ts";
import {
  collectThreadForecasts,
  findThread,
  formatThread,
  formatThreadGaps,
  readThreads,
  readThreadsWithMeta,
  threadGaps,
} from "../lib/thread-view.ts";
import { runBoxStep } from "../lib/transport-saferun.ts";

const LAUNCH = path.resolve(import.meta.dirname, "../scripts/launch.mjs");

function mkWorkspace(name = "ws-demo"): { ws: string; stateDir: string; commit: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "loom-t1-t2-"));
  const ws = path.join(base, name);
  const stateDir = path.join(ws, ".loom-distro");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ model: "demo-1b", source: ["src"] }));
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.writeFileSync(path.join(ws, "src", "kernel.txt"), "v1\n");
  execFileSync("git", ["init", "-q"], { cwd: ws });
  execFileSync("git", ["config", "user.email", "dev@example.test"], { cwd: ws });
  execFileSync("git", ["config", "user.name", "Demo Dev"], { cwd: ws });
  execFileSync("git", ["add", "."], { cwd: ws });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: ws });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ws, encoding: "utf-8" }).trim();
  return { ws, stateDir, commit };
}

function fakePi() {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...a: any[]) => any>>();
  const pi: any = {
    on: (ev: string, fn: (...a: any[]) => any) => {
      (handlers.get(ev) ?? handlers.set(ev, []).get(ev)!).push(fn);
    },
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand() {},
    registerShortcut() {},
    sendMessage() {},
    sendUserMessage() {},
    appendEntry() {},
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  };
  return {
    pi,
    tools,
    emit: (ev: string, ...args: any[]) => (handlers.get(ev) ?? []).forEach((fn) => fn(...args)),
  };
}

test("T1 round-trip: threadId travels automatically and is findable from every step", async () => {
  const { ws, stateDir, commit } = mkWorkspace("ws-roundtrip");
  assert.equal(readGitCommit(ws), commit);

  // Create a dummy package artifact so lib/rdna/identity.ts hashes it.
  const pkgRel = "pkg/demo_widget.bin";
  const pkgAbs = path.join(ws, pkgRel);
  fs.mkdirSync(path.dirname(pkgAbs), { recursive: true });
  fs.writeFileSync(pkgAbs, "fake-artifact-bytes-001");
  const expectedPkgSha = crypto.createHash("sha256").update("fake-artifact-bytes-001").digest("hex");

  const { pi, tools, emit } = fakePi();
  compactionExt(pi);
  jobsExt(pi);
  const ctx = { cwd: ws, sessionManager: { getBranch: () => [] } };
  emit("session_start", {}, ctx);

  // 1. Idea note starts the thread (agent omits threadId).
  const ideaRes = await tools.get("loom_note").execute(
    "c1",
    {
      kind: "idea",
      target: "vec_dot",
      expectedGainPct: 6,
      expectedGainRange: [4, 8],
      metric: "dec_tps",
      unit: "%",
      basis: "roofline",
      text: "Vectorize vec_dot inner reduction for higher bandwidth utilization",
    },
    undefined,
    undefined,
    ctx,
  );
  const ideaId = ideaRes.details.id as string;
  assert.ok(ideaId.startsWith("e"));

  // 2. job_start picks up the thread automatically, exports LOOM_THREAD_ID, records commit & identity.
  const envOut = path.join(ws, "job-thread-env.txt");
  await tools.get("job_start").execute(
    "c2",
    {
      name: "bench-vec-dot",
      cmd: `printf '%s' "$LOOM_THREAD_ID" > "${envOut}"`,
      lever: "vec_dot_v1",
      stage: "gate",
      pkg: pkgRel,
      parts: ["vec_dot"],
      results: ["out/vec_dot_ab.json"],
    },
    undefined,
    undefined,
    ctx,
  );

  // Wait briefly for the tiny local job to exit and write LOOM_THREAD_ID.
  for (let i = 0; i < 40 && !fs.existsSync(envOut); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.readFileSync(envOut, "utf-8"), ideaId);

  // 3. Box-run row carrying the same threadId (as box-run.mjs writes from job_start's reqFile).
  const idObj = packageIdentityFor({ pkg: pkgRel, parts: ["vec_dot"], cwd: ws, device: "gpu0" });
  assert.ok(idObj);
  assert.equal(idObj.kind, "rdna.execution_key.v1");
  assert.equal(idObj.artifactSha256, expectedPkgSha);
  assert.equal(idObj.status, "incomplete");
  assert.equal(idObj.key, null);

  const runTag = "ws-roundtrip-bench-vec-dot-m9abc01";
  appendBoxRun(stateDir, {
    ts: new Date().toISOString(),
    tag: runTag,
    box: "boxA",
    who: "ws-roundtrip",
    lever: "vec_dot_v1",
    stage: "gate",
    priority: "trial",
    exit: 0,
    verdict: "ok",
    phases: { queued: new Date().toISOString(), acquired: new Date().toISOString(), released: new Date().toISOString() },
    waitS: 2,
    gpuS: 45,
    results: ["out/vec_dot_ab.json"],
    log: path.join(stateDir, "jobs", "bench-vec-dot.log"),
    threadId: ideaId,
    jobName: "bench-vec-dot",
    commit,
    identity: idObj,
  });

  // 4. Lever conclusion picks up the thread, runs, results, commit, identity, and evaluates the forecast.
  const conclRes = await tools.get("loom_note").execute(
    "c3",
    {
      kind: "lever",
      lever: "vec_dot_v1",
      outcome: "kept",
      gainPct: 5.2,
      text: "Measured +5.2% dec_tps across 6 ABBA pairs in out/vec_dot_ab.json; gates pass.",
    },
    undefined,
    undefined,
    ctx,
  );
  const conclId = conclRes.details.id as string;

  emit("session_shutdown");

  const threads = readThreads(stateDir);
  assert.equal(threads.length, 1);
  const t = threads[0];
  assert.equal(t.threadId, ideaId);
  // Idea seeded the thread (exact), job matched by target name (high), conclusion matched by lever (high).
  assert.equal(t.certainty, "high");
  assert.equal(t.ideas[0].link.how, "seed");
  assert.equal(t.ideas[0].link.certainty, "exact");
  assert.equal(t.jobs[0].link.how, "name");
  assert.equal(t.jobs[0].link.certainty, "high");
  assert.equal(t.conclusions[0].link.how, "lever");
  assert.equal(t.conclusions[0].link.certainty, "high");
  assert.equal(t.commitDirty, undefined);
  assert.deepEqual(t.missing, []);
  assert.equal(t.ideas.length, 1);
  assert.equal(t.jobs.length, 1);
  assert.equal(t.boxRuns.length, 1);
  assert.equal(t.conclusions.length, 1);
  assert.deepEqual(t.commits, [commit]);
  assert.ok(t.results.includes("out/vec_dot_ab.json"));
  assert.equal(t.identities[0].artifactSha256, expectedPkgSha);
  assert.ok(t.forecast);
  assert.deepEqual(t.forecast.range, [4, 8]);
  assert.equal(t.forecast.basis, "roofline");
  assert.ok(t.forecastOutcome);
  assert.equal(t.forecastOutcome.actual, 5.2);
  assert.equal(t.forecastOutcome.insideRange, true);
  assert.equal(t.forecastOutcome.signedErr, -0.8);
  assert.equal(t.forecastOutcome.direction, "over");

  // Every step locates the exact same thread.
  const queries = [
    ideaId,
    conclId,
    "vec_dot_v1",
    "bench-vec-dot",
    runTag,
    commit,
    commit.slice(0, 8),
    expectedPkgSha.slice(0, 12),
    pkgRel,
    "out/vec_dot_ab.json",
    "vec_dot_ab.json",
  ];
  for (const q of queries) {
    const hits = findThread(threads, q);
    assert.equal(hits.length, 1, `expected 1 hit for query ${JSON.stringify(q)}, got ${hits.length}`);
    assert.equal(hits[0].threadId, ideaId, `wrong thread for query ${q}`);
  }
  assert.ok(formatThread(t).includes(`thread ${ideaId}`));
});

test("T1 safeRun mirrors box-run row to trackStateDir and deduplicates on read", async () => {
  const { ws: mainWs, stateDir: mainState, commit } = mkWorkspace("ws-main");
  const { stateDir: trackState } = mkWorkspace("ws-track");
  const cfg = resolveConfig({
    boxes: [{
      name: "box1",
      host: "box1.test",
      sshBin: "ssh",
      safeRun: { bg: "sr-bg", wait: "sr-wait", locks: path.join(mainWs, "locks"), denyOnFault: false },
    }],
  }, { cwd: mainWs });

  const fakeSpawn = async () => ({ code: 0, stdout: "preflight: ok\n", stderr: "" });
  const res = await runBoxStep(
    cfg,
    "box1",
    {
      tag: "ws-track-run1-m9xyz01",
      cmd: "echo ok",
      priority: "trial",
      who: "ws-main/trackA",
      lever: "shared_lever",
      stage: "bench",
      threadId: "e_track_thread_1",
      jobName: "run1",
      commit,
      results: ["out/r1.json"],
      log: path.join(trackState, "jobs", "run1.log"),
      trackStateDir: trackState,
    },
    { spawn: fakeSpawn, sleep: async () => {}, test: true },
  );
  assert.equal(res.rc, 0);
  const mainRows = readBoxRuns(mainState);
  const trackRows = readBoxRuns(trackState);
  assert.equal(mainRows.length, 1);
  assert.equal(trackRows.length, 1);
  assert.equal(mainRows[0].threadId, "e_track_thread_1");
  assert.equal(trackRows[0].threadId, "e_track_thread_1");
  assert.equal(trackRows[0].commit, commit);

  // Reading both main and track deduplicates the mirrored box-run cleanly.
  const combined = readThreads([mainState, trackState]);
  assert.equal(combined.length, 1);
  assert.equal(combined[0].boxRuns.length, 1);
});

test("T1 older records tie on read with stated certainty and are never rewritten", () => {
  const { stateDir } = mkWorkspace("ws-legacy");
  const ledger = new Ledger(path.join(stateDir, "experiments.jsonl"));
  const t0 = Date.parse("2026-01-10T10:00:00.000Z");
  const iso = (min: number) => new Date(t0 + min * 60_000).toISOString();

  // Case 1: exact lever match (high certainty).
  ledger.append({ id: "e_leg_1", ts: iso(0), kind: "note", noteKind: "idea", lever: "alpha_fuse", text: "Try fusing alpha", expectedGain: { metric: "dec_tps", pct: 5 } });
  appendBoxRun(stateDir, {
    ts: iso(10), tag: "ws-legacy-alpha-m100001", box: "box1", who: "ws-legacy", lever: "alpha_fuse",
    stage: "gate", priority: "trial", exit: 0, verdict: "ok",
    phases: { queued: iso(5), acquired: iso(6), released: iso(10) }, waitS: 60, gpuS: 240, results: ["out/alpha.json"],
  });
  ledger.append({ id: "e_leg_2", ts: iso(12), kind: "lever", lever: "alpha_fuse", outcome: "kept", gainPct: 4.5, reason: "Measured +4.5% dec_tps" });

  // Case 2: drifted lever name, tied via result file glob (high certainty).
  appendBoxRun(stateDir, {
    ts: iso(30), tag: "ws-legacy-beta-m100002", box: "box1", who: "ws-legacy", lever: "beta_old_name",
    stage: "bench", priority: "trial", exit: 0, verdict: "ok",
    phases: { queued: iso(25), acquired: iso(26), released: iso(30) }, waitS: 60, gpuS: 240, results: ["out/beta_run_*.json"],
  });
  ledger.append({ id: "e_leg_3", ts: iso(32), kind: "lever", lever: "beta_final", outcome: "rejected", reason: "No gain (-0.3%) in out/beta_run_01.json" });

  // Case 3: local job name mentioned in conclusion text (high certainty).
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(jobsDir, "eval-gamma-03.meta"), JSON.stringify({
    name: "eval-gamma-03", cmd: "python3 bench.py", cwd: "/tmp", pid: 999999, startedAt: iso(50), gpu: true,
  }));
  fs.writeFileSync(path.join(jobsDir, "eval-gamma-03.exit"), "0\n");
  ledger.append({ id: "e_leg_4", ts: iso(55), kind: "lever", lever: "gamma_opt", outcome: "rejected", reason: "eval-gamma-03 regressed -1.1%" });

  // Case 4: temporal proximity within 30 min (low certainty).
  appendBoxRun(stateDir, {
    ts: iso(90), tag: "ws-legacy-misc-m100004", box: "box1", who: "ws-legacy",
    stage: "bench", priority: "trial", exit: 0, verdict: "ok",
    phases: { queued: iso(85), acquired: iso(86), released: iso(90) }, waitS: 60, gpuS: 240,
  });
  ledger.append({ id: "e_leg_5", ts: iso(95), kind: "lever", lever: "delta_probe", outcome: "inconclusive", reason: "Too noisy to call" });

  // Snapshot file contents and mtimes before reading.
  const files = [
    path.join(stateDir, "experiments.jsonl"),
    path.join(stateDir, "box-runs.jsonl"),
    path.join(jobsDir, "eval-gamma-03.meta"),
  ];
  const before = files.map((f) => ({ f, text: fs.readFileSync(f, "utf-8"), mtimeMs: fs.statSync(f).mtimeMs }));

  const threads = readThreads(stateDir);
  const byLever = new Map(threads.map((t) => [t.lever, t]));

  assert.equal(byLever.get("alpha_fuse")?.boxRuns[0]?.link.how, "lever");
  assert.equal(byLever.get("alpha_fuse")?.boxRuns[0]?.link.certainty, "high");
  assert.equal(byLever.get("alpha_fuse")?.forecastOutcome?.actual, 4.5);

  assert.equal(byLever.get("beta_final")?.boxRuns[0]?.link.how, "result_file");
  assert.equal(byLever.get("beta_final")?.boxRuns[0]?.link.certainty, "high");

  assert.equal(byLever.get("gamma_opt")?.jobs[0]?.link.how, "job_name");
  assert.equal(byLever.get("gamma_opt")?.jobs[0]?.link.certainty, "high");

  assert.equal(byLever.get("delta_probe")?.boxRuns[0]?.link.how, "time_30m");
  assert.equal(byLever.get("delta_probe")?.boxRuns[0]?.link.certainty, "low");

  // Files on disk are completely untouched.
  for (const b of before) {
    assert.equal(fs.readFileSync(b.f, "utf-8"), b.text);
    assert.equal(fs.statSync(b.f).mtimeMs, b.mtimeMs);
  }
});

test("T1 gaps report surfaces missing steps and unlinked jobs", () => {
  const { stateDir } = mkWorkspace("ws-gaps");
  const ledger = new Ledger(path.join(stateDir, "experiments.jsonl"));
  ledger.append({ id: "e_idea_only", threadId: "e_idea_only", ts: "2026-01-10T10:00:00.000Z", kind: "note", noteKind: "idea", text: "Untried idea" });
  appendBoxRun(stateDir, {
    ts: "2026-01-10T11:00:00.000Z", tag: "ws-gaps-orphan-m1", box: "box1", who: "ws-gaps",
    stage: "bench", priority: "trial", exit: 0, verdict: "ok", phases: {}, waitS: 0, gpuS: 10,
  });
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(jobsDir, "quick-cpu-check.meta"), JSON.stringify({
    name: "quick-cpu-check", cmd: "echo ok", cwd: "/tmp", pid: 999999, startedAt: "2026-01-10T12:00:00.000Z",
  }));

  const { threads, unlinkedLocalJobs } = readThreadsWithMeta(stateDir);
  const gaps = threadGaps(threads, unlinkedLocalJobs.length);
  assert.equal(gaps.totalThreads, 2);
  assert.equal(gaps.completeThreads, 0);
  assert.equal(gaps.incompleteThreads, 2);
  assert.equal(gaps.unlinkedLocalJobs, 1);
  assert.equal(gaps.missingCounts.conclusion, 2);
  assert.ok(formatThreadGaps(gaps).includes("missing counts:"));
});

test("T2 forecasts: works from expectedGain, ignores 0% non-idea defaults, summarizes per basis", () => {
  const { stateDir } = mkWorkspace("ws-forecasts");
  const ledger = new Ledger(path.join(stateDir, "experiments.jsonl"));

  // Legacy bogus 0% default on a finding note must be ignored.
  const bogus = ledger.append({ kind: "note", noteKind: "finding", text: "Just a note", expectedGain: { metric: "dec_tps", pct: 0 } });
  assert.equal(forecastFromEntry(bogus), undefined);

  // 1. kernel_test (inferred from text), overestimates: predicted 8%, got +3.0%.
  ledger.append({ id: "e_f1", threadId: "e_f1", ts: "2026-01-10T10:00:00.000Z", kind: "note", noteKind: "idea", lever: "f1", text: "Microbench showed 8% kernel speedup", expectedGain: { metric: "dec_tps", pct: 8 } });
  ledger.append({ id: "e_f1_c", threadId: "e_f1", ts: "2026-01-10T10:10:00.000Z", kind: "lever", lever: "f1", outcome: "kept", gainPct: 3.0, reason: "Measured +3.0% dec_tps" });

  // 2. roofline ranged [4, 8]%, inside range: got +6.5% (mid=6, err=+0.5).
  const spec2 = buildForecastSpec({ expectedGainRange: [4, 8], metric: "dec_tps", unit: "%", basis: "roofline" });
  assert.ok(spec2);
  ledger.append({ id: "e_f2", threadId: "e_f2", ts: "2026-01-10T11:00:00.000Z", kind: "note", noteKind: "idea", lever: "f2", text: "Roofline bound", forecast: spec2 });
  ledger.append({ id: "e_f2_c", threadId: "e_f2", ts: "2026-01-10T11:10:00.000Z", kind: "lever", lever: "f2", outcome: "kept", gainPct: 6.5, reason: "Measured +6.5%" });

  // 3. model ranged [2, 4]%, underestimates: got +5.5% (mid=3, err=+2.5, outside range).
  const spec3 = buildForecastSpec({ expectedGainRange: [2, 4], metric: "dec_tps", unit: "%", basis: "model" });
  ledger.append({ id: "e_f3", threadId: "e_f3", ts: "2026-01-10T12:00:00.000Z", kind: "note", noteKind: "idea", lever: "f3", text: "Model estimate", forecast: spec3 });
  ledger.append({ id: "e_f3_c", threadId: "e_f3", ts: "2026-01-10T12:10:00.000Z", kind: "lever", lever: "f3", outcome: "kept", reason: "Measured +5.5% on dec_tps" });

  // 4. Pending guess (no conclusion yet).
  ledger.append({ id: "e_f4", threadId: "e_f4", ts: "2026-01-10T13:00:00.000Z", kind: "note", noteKind: "idea", lever: "f4", text: "Hunch idea", expectedGain: { metric: "dec_tps", pct: 10 } });

  // Also test lower-is-better metric sign extraction from variant rounds.
  const latSpec = buildForecastSpec({ expectedGainPct: 10, metric: "lat_ms", unit: "%", basis: "kernel test" });
  assert.equal(latSpec?.basis, "kernel_test");
  const latActual = extractActualForForecast(
    latSpec!,
    { id: "c", ts: "", kind: "lever", outcome: "kept", reason: "faster" },
    { id: "v", ts: "", kind: "variant", rounds: [{ c: { lat_ms: 100 }, t: { lat_ms: 90 } }] },
  );
  assert.equal(latActual?.actual, 10);
  assert.equal(evaluateForecast(latSpec!, latActual!.actual).direction, "exact");

  const records = collectThreadForecasts(readThreads(stateDir));
  const rep = summarizeForecasts(records, "basis");
  assert.equal(rep.totalForecasts, 4);
  assert.equal(rep.withResult, 3);
  assert.equal(rep.pending, 1);

  const byKey = new Map(rep.buckets.map((b) => [b.key, b]));
  assert.equal(byKey.get("kernel_test")?.direction, "overestimates");
  assert.equal(byKey.get("kernel_test")?.medianSignedErr, -5);
  assert.equal(byKey.get("roofline")?.rangedInsidePct, 100);
  assert.equal(byKey.get("model")?.rangedInsidePct, 0);
  assert.equal(byKey.get("model")?.direction, "underestimates");
  assert.equal(byKey.get("guess")?.pending, 1);

  const text = formatForecastReport(rep);
  assert.ok(text.includes("kernel_test"));
  assert.ok(text.includes("roofline"));
});

test("guardThread swallows errors and counts them once per stateDir", () => {
  resetThreadErrors();
  const dir = path.join(os.tmpdir(), "loom-err-test-dir");
  assert.equal(threadErrorCount(dir), 0);
  const r1 = guardThread(dir, () => { throw new Error("first failure"); });
  const r2 = guardThread(dir, () => { throw new Error("second failure"); });
  assert.equal(r1, undefined);
  assert.equal(r2, undefined);
  assert.equal(threadErrorCount(dir), 1);
  assert.equal(threadErrorReason(dir), "first failure");
});

test("CLI: loom-pi thread ID, thread --gaps, and forecasts work end-to-end", () => {
  const { ws, stateDir, commit } = mkWorkspace("ws-cli");
  const ledger = new Ledger(path.join(stateDir, "experiments.jsonl"));
  ledger.append({
    id: "e_cli_1", threadId: "e_cli_1", ts: "2026-01-10T10:00:00.000Z",
    kind: "note", noteKind: "idea", lever: "cli_lever", commit,
    text: "Roofline idea", forecast: buildForecastSpec({ expectedGainRange: [3, 6], basis: "roofline" }),
  });
  ledger.append({
    id: "e_cli_2", threadId: "e_cli_1", ts: "2026-01-10T10:15:00.000Z",
    kind: "lever", lever: "cli_lever", outcome: "kept", gainPct: 4.2, commit,
    reason: "Measured +4.2% dec_tps",
  });

  const runCli = (args: string[]) =>
    execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", LAUNCH, ...args], { cwd: ws, encoding: "utf-8" });

  const byCommit = JSON.parse(runCli(["thread", commit.slice(0, 8), "--dirs", ws, "--json"]));
  assert.equal(byCommit.length, 1);
  assert.equal(byCommit[0].threadId, "e_cli_1");

  const gaps = JSON.parse(runCli(["thread", "--gaps", "--dirs", ws, "--json"]));
  assert.equal(gaps.totalThreads, 1);
  assert.ok(gaps.missingCounts.run >= 1);

  const fc = JSON.parse(runCli(["forecasts", "--dirs", ws, "--json"]));
  assert.equal(fc.totalForecasts, 1);
  assert.equal(fc.withResult, 1);
  assert.equal(fc.buckets[0].key, "roofline");
  assert.equal(fc.buckets[0].rangedInsidePct, 100);
});

test("T1 concurrent open levers get distinct threadIds and never hijack each other", async () => {
  const { ws, stateDir } = mkWorkspace("ws-distinct");
  const { pi, tools, emit } = fakePi();
  jobsExt(pi);
  const ctx = { cwd: ws, sessionManager: { getBranch: () => [] } };
  emit("session_start", {}, ctx);
  try {
    await tools.get("job_start").execute("1", { name: "j-a1", cmd: "true", lever: "lev_alpha" }, undefined, undefined, ctx);
    await tools.get("job_start").execute("2", { name: "j-b1", cmd: "true", lever: "lev_beta" }, undefined, undefined, ctx);
    await tools.get("job_start").execute("3", { name: "j-b2", cmd: "true", lever: "lev_beta" }, undefined, undefined, ctx);
    await tools.get("job_start").execute("4", { name: "j-ambig", cmd: "true" }, undefined, undefined, ctx);
  } finally {
    emit("session_shutdown");
  }
  const readMeta = (n: string) => JSON.parse(fs.readFileSync(path.join(stateDir, "jobs", `${n}.meta`), "utf-8"));
  const a1 = readMeta("j-a1");
  const b1 = readMeta("j-b1");
  const b2 = readMeta("j-b2");
  const ambig = readMeta("j-ambig");
  assert.ok(a1.threadId);
  assert.ok(b1.threadId);
  assert.notEqual(a1.threadId, b1.threadId, "distinct levers must not share a threadId");
  assert.equal(b1.threadId, b2.threadId, "repeat job for same lever must share its threadId");
  assert.equal(ambig.threadId, undefined, "untagged job with multiple open levers must not guess");
});

test("T1+T2 conclude propagates threadId, commit, verdict.json, and evaluates forecastOutcome", async () => {
  const { ws, stateDir, commit } = mkWorkspace("ws-conclude");
  const cfg = resolveConfig({ model: "demo-1b", source: ["src"] }, { cwd: ws });
  const ledger = new Ledger(cfg.ledgerPath);
  const idea = ledger.append({
    id: "e_sub_idea_1",
    threadId: "e_sub_idea_1",
    kind: "note",
    noteKind: "idea",
    lever: "sub_lever",
    text: "Model predicts 4-7% speedup",
    forecast: buildForecastSpec({ expectedGainRange: [4, 7], metric: "dec_tps", unit: "%", basis: "model" }),
  });

  const resultDir = path.join(stateDir, "submit", "t1");
  const fakeGit: any = { adopt: async (c: string) => c };
  await conclude(
    { cfg, ledger, git: fakeGit },
    {
      frozen: { trial: "t1", hash: "abc123", commit, env: {}, submittedAt: new Date().toISOString() },
      input: { lever: "sub_lever", hypothesis: "faster inner loop", threadId: idea.id },
    },
    {
      status: "kept",
      why: "dec_tps +5.0%",
      decided: {
        verdict: "keep",
        reason: "dec_tps +5.0%",
        comparisons: { dec_tps: { base: 100, cand: 105, deltaPct: 5.0, ciLowPct: 4.1, ciHighPct: 5.9, verdict: "better", pairs: 3, meanBase: 100, meanCand: 105, noisePct: 1 } },
      } as any,
      rounds: [{ champ: { dec_tps: 100 }, trial: { dec_tps: 105 } }],
      gates: [],
      steps: [],
      retries: 0,
      uncalibrated: false,
      champion: { label: "base", commit },
      commit,
      recipe: "default",
      measuredOn: "local",
      resultDir,
    },
  );

  const verdict = JSON.parse(fs.readFileSync(path.join(resultDir, "verdict.json"), "utf-8"));
  assert.equal(verdict.threadId, "e_sub_idea_1");
  const threads = readThreads(stateDir);
  assert.equal(threads.length, 1);
  assert.equal(threads[0].threadId, "e_sub_idea_1");
  assert.equal(threads[0].certainty, "exact");
  assert.equal(threads[0].variants.length, 1);
  assert.equal(threads[0].conclusions.length, 1);
  assert.equal(threads[0].forecastOutcome?.actual, 5);
  assert.equal(threads[0].forecastOutcome?.insideRange, true);
  assert.ok(threads[0].results.some((r) => r.endsWith("verdict.json")));
});

test("T1 write-time threadBy preserves certainty so guesses never look exact", async () => {
  const { ws, stateDir } = mkWorkspace("ws-threadby");
  const ledgerPath = path.join(stateDir, "experiments.jsonl");
  const ledger = new Ledger(ledgerPath);
  const t0 = new Date("2026-04-01T10:00:00.000Z");

  // Idea 1: tested with an unambiguous 'only-open' guess from an untagged job.
  const pIdea1 = prepareNoteThread({
    stateDir,
    cwd: ws,
    entries: ledger.read(),
    params: { kind: "idea", text: "Reduce sync barriers in attention loop" },
    now: t0,
  });
  assert.equal(pIdea1.threadBy, "seed");
  ledger.append({
    id: pIdea1.id,
    ts: t0.toISOString(),
    kind: "note",
    noteKind: "idea",
    threadId: pIdea1.threadId,
    threadBy: pIdea1.threadBy,
    text: "Reduce sync barriers in attention loop",
  });

  const jOnlyOpen = prepareJobThread({
    stateDir,
    cwd: ws,
    ledgerPath,
    name: "misc-probe",
    cmd: "echo hi",
    now: new Date(t0.getTime() + 10 * 60_000),
  });
  assert.equal(jOnlyOpen.threadId, pIdea1.threadId);
  assert.equal(jOnlyOpen.threadBy, "only-open");
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "jobs", "misc-probe.meta"),
    JSON.stringify({
      name: "misc-probe",
      cmd: "echo hi",
      cwd: ws,
      pid: 1,
      pgid: 1,
      startedAt: new Date(t0.getTime() + 10 * 60_000).toISOString(),
      log: path.join(stateDir, "jobs", "misc-probe.log"),
      threadId: jOnlyOpen.threadId,
      threadBy: jOnlyOpen.threadBy,
    }),
  );

  // Word-overlap conclusion match (medium certainty, never exact).
  const pWords = prepareNoteThread({
    stateDir,
    cwd: ws,
    entries: ledger.read(),
    params: { kind: "lever", lever: "sync_trim_v1", outcome: "kept", text: "Reduce sync barriers in attention loop +2.1%" },
    now: new Date(t0.getTime() + 3 * 3600_000),
  });
  assert.equal(pWords.threadId, pIdea1.threadId);
  assert.equal(pWords.threadBy, "words");
  ledger.append({
    id: pWords.id,
    ts: new Date(t0.getTime() + 3 * 3600_000).toISOString(),
    kind: "lever",
    lever: "sync_trim_v1",
    outcome: "kept",
    reason: "Reduce sync barriers in attention loop +2.1%",
    threadId: pWords.threadId,
    threadBy: pWords.threadBy,
  });

  // Explicit threadId stays exact.
  const pGiven = prepareNoteThread({
    stateDir,
    cwd: ws,
    entries: ledger.read(),
    params: { kind: "finding", threadId: pIdea1.threadId, text: "Explicitly linked finding" },
    now: new Date(t0.getTime() + 3 * 3600_000 + 60_000),
  });
  assert.equal(pGiven.threadBy, "given");
  ledger.append({
    id: pGiven.id,
    ts: new Date(t0.getTime() + 3 * 3600_000 + 60_000).toISOString(),
    kind: "note",
    noteKind: "finding",
    threadId: pGiven.threadId,
    threadBy: pGiven.threadBy,
    text: "Explicitly linked finding",
  });

  const threads = readThreads(stateDir);
  assert.equal(threads.length, 1);
  const t = threads[0];
  assert.equal(t.jobs[0].link.how, "only-open");
  assert.equal(t.jobs[0].link.certainty, "low");
  assert.equal(t.conclusions[0].link.how, "words");
  assert.equal(t.conclusions[0].link.certainty, "medium");
  assert.equal(t.notes[0].link.how, "given");
  assert.equal(t.notes[0].link.certainty, "exact");
  assert.equal(t.certainty, "low", "thread certainty reflects weakest write-time guess");
});

test("T1 readGitState marks dirty working tree and readJobMetas bounds by window", () => {
  const { ws, stateDir, commit } = mkWorkspace("ws-dirty-window");
  assert.deepEqual(readGitState(ws), { commit });

  // A file that was only touched (a checkout, an rsync) is not a change.
  fs.utimesSync(path.join(ws, "src", "kernel.txt"), new Date("2026-01-01T00:00:00.000Z"), new Date("2026-01-01T00:00:00.000Z"));
  assert.deepEqual(readGitState(ws), { commit });

  // Modify a tracked file without committing -> dirty: true surfaces on thread.
  fs.writeFileSync(path.join(ws, "src", "kernel.txt"), "v2-uncommitted\n");
  assert.deepEqual(readGitState(ws), { commit, dirty: true });
  const ledger = new Ledger(path.join(stateDir, "experiments.jsonl"));
  const pIdea = prepareNoteThread({
    stateDir,
    cwd: ws,
    entries: [],
    params: { kind: "idea", text: "Uncommitted prototype" },
  });
  assert.equal(pIdea.dirty, true);
  ledger.append({
    id: pIdea.id,
    kind: "note",
    noteKind: "idea",
    threadId: pIdea.threadId,
    threadBy: pIdea.threadBy,
    commit: pIdea.commit,
    dirty: pIdea.dirty,
    text: "Uncommitted prototype",
  });
  const threads = readThreads(stateDir);
  assert.equal(threads[0].commitDirty, true);
  assert.ok(formatThread(threads[0]).includes("(dirty)"));

  // readJobMetas windowing: old meta outside sinceMs is skipped, recent meta kept, skipExit omits exitCode.
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const oldPath = path.join(jobsDir, "old-job.meta");
  const newPath = path.join(jobsDir, "new-job.meta");
  const baseMeta = { cmd: "true", cwd: ws, pid: 1, pgid: 1, log: path.join(jobsDir, "x.log") };
  fs.writeFileSync(oldPath, JSON.stringify({ ...baseMeta, name: "old-job", startedAt: "2026-01-01T00:00:00.000Z" }));
  fs.writeFileSync(newPath, JSON.stringify({ ...baseMeta, name: "new-job", startedAt: "2026-04-01T12:00:00.000Z" }));
  fs.writeFileSync(path.join(jobsDir, "new-job.exit"), "0\n");
  const oldTime = new Date("2026-01-01T00:00:00.000Z");
  const newTime = new Date("2026-04-01T12:00:00.000Z");
  fs.utimesSync(oldPath, oldTime, oldTime);
  fs.utimesSync(newPath, newTime, newTime);

  const bounded = readJobMetas(stateDir, { sinceMs: Date.parse("2026-03-30T12:00:00.000Z"), skipExit: true });
  assert.deepEqual(bounded.map((m) => m.name), ["new-job"]);
  assert.equal(bounded[0].exitCode, undefined);

  const full = readJobMetas(stateDir);
  assert.deepEqual(full.map((m) => m.name), ["old-job", "new-job"]);
  assert.equal(full[1].exitCode, 0);
});
