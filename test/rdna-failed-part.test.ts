// Deterministic tests for advisory failed-part notices (no stops, delays, or reordering).
//   node --test test/rdna-failed-part.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { JobStore } from "../lib/jobs.ts";
import { rdnaDegradedCount } from "../lib/rdna/events.ts";
import { noticeOnNegativeVerdict, noticeOnPackageQueued, recordPackageParts } from "../lib/rdna/failed-part.ts";
import { setTrace } from "../lib/shared.ts";
import { Trace } from "../lib/trace.ts";
import { tmp } from "./helpers.ts";

function makeWorkspace(mode: "off" | "shadow" = "shadow", notices = true) {
  const ws = tmp(`rdna-fp-${mode}-`);
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", model: "test-model", rdnaAdmission: { mode }, failedPartNotices: notices }));
  const sd = path.join(ws, ".loom-distro");
  fs.mkdirSync(sd, { recursive: true });
  return { ws, sd };
}

async function loadTools(ws: string) {
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {}, events: { on() {}, emit() {} } };
  (await import("../extensions/jobs.ts")).default(pi);
  (await import("../extensions/compaction.ts")).default(pi);
  for (const f of handlers.session_start ?? []) await f({}, { cwd: ws });
  return { tools, shutdown: async () => { for (const f of handlers.session_shutdown ?? []) await f({}, {}); } };
}

test("invented bundle-7 case: notice fires immediately when part fails, listing built packages and waiting jobs, without stopping them", async () => {
  const { ws, sd } = makeWorkspace("shadow");
  const { tools, shutdown } = await loadTools(ws);
  const store = new JobStore(path.join(sd, "jobs"));
  try {
    // 08:00: bundle-7 built with three parts; two long gate jobs are waiting in the queue.
    recordPackageParts(sd, "bundle-7", ["attn-v2", "multi-chat-rule", "cache-pack"], "2026-01-15T08:00:00Z");
    const j1 = await tools.job_start.execute("j1", { name: "b7-gate-1", cmd: "sleep 30", pkg: "bundle-7" }, undefined, undefined, { cwd: ws });
    const j2 = await tools.job_start.execute("j2", { name: "b7-gate-2", cmd: "sleep 30", pkg: "bundle-7" }, undefined, undefined, { cwd: ws });
    assert.doesNotMatch(j1.content[0].text, /failed/i, "no part has failed yet at queue time");
    assert.doesNotMatch(j2.content[0].text, /failed/i);

    // 08:30: standalone test fails for multi-chat-rule; notice arrives AT failure time, not hours later.
    const note = await tools.loom_note.execute("n1", {
      kind: "lever", lever: "multi-chat-rule", outcome: "rejected",
      stage: "mc-screen-r2", workload: "8-chat-decode", text: "8 chats -1.8%/-2.2% vs +1.0% bar",
    }, undefined, undefined, { cwd: ws });
    const nText: string = note.content[0].text;
    assert.match(nText, /Notice \(advisory\)/);
    assert.match(nText, /bundle-7/);
    assert.match(nText, /b7-gate-1/);
    assert.match(nText, /b7-gate-2/);

    // Neither waiting job was stopped, delayed, or cancelled.
    assert.equal(store.status("b7-gate-1")?.state, "running");
    assert.equal(store.status("b7-gate-2")?.state, "running");

    // 08:35: queuing another bundle-7 job lists the failed part with test, date, workload, and "alone".
    const j3 = await tools.job_start.execute("j3", { name: "b7-gate-3", cmd: "echo ok", pkg: "bundle-7" }, undefined, undefined, { cwd: ws });
    const j3Text: string = j3.content[0].text;
    assert.match(j3Text, /multi-chat-rule/);
    assert.match(j3Text, /mc-screen-r2/);
    assert.match(j3Text, /\d{4}-\d{2}-\d{2}/);
    assert.match(j3Text, /8-chat-decode/);
    assert.match(j3Text, /\balone\b/);
    await store.stop("b7-gate-1");
    await store.stop("b7-gate-2");
  } finally {
    await shutdown();
  }
});

test("part good in combination: advisory notice arrives, job still runs to completion without delay or reorder", async () => {
  const { ws, sd } = makeWorkspace("shadow");
  const { tools, shutdown } = await loadTools(ws);
  const store = new JobStore(path.join(sd, "jobs"));
  try {
    await tools.loom_note.execute("n1", {
      kind: "lever", lever: "draft-slim", outcome: "rejected",
      stage: "draft-solo-mb", workload: "decode-1chat", text: "+0.11 ms < 0.15 ms bar",
    }, undefined, undefined, { cwd: ws });
    recordPackageParts(sd, "bundle-combo", ["draft-slim", "head-pack"], "2026-01-15T09:00:00Z");

    const res = await tools.job_start.execute("jc", { name: "combo-run", cmd: "echo COMBO_PASS", pkg: "bundle-combo" }, undefined, undefined, { cwd: ws });
    const msg: string = res.content[0].text;
    assert.match(msg, /Notice \(advisory\)/);
    assert.match(msg, /draft-slim/);
    assert.match(msg, /draft-solo-mb/);
    assert.match(msg, /decode-1chat/);
    assert.match(msg, /\balone\b/);

    for (let i = 0; i < 100 && store.status("combo-run")?.state === "running"; i++) await new Promise((r) => setTimeout(r, 20));
    const st = store.status("combo-run")!;
    assert.equal(st.state, "done");
    assert.equal(st.exitCode, 0);
    assert.match(store.tail("combo-run", 500), /COMBO_PASS/);
  } finally {
    await shutdown();
  }
});

test("failed together-with context and unknown parts list (never 'fine')", async () => {
  const { ws, sd } = makeWorkspace("shadow");
  const { tools, shutdown } = await loadTools(ws);
  try {
    await tools.loom_note.execute("n1", {
      kind: "lever", lever: "sched-alpha", outcome: "rejected",
      stage: "combo-gate", workload: "prefill-32k", withParts: ["tile-v1", "pack-b"], text: "regressed in combo",
    }, undefined, undefined, { cwd: ws });

    const q1 = noticeOnPackageQueued(sd, { pkg: "pkg-next", parts: ["sched-alpha", "tile-v2"] });
    assert.equal(q1.status, "failed-parts");
    assert.match(q1.text!, /sched-alpha/);
    assert.match(q1.text!, /combo-gate/);
    assert.match(q1.text!, /prefill-32k/);
    assert.match(q1.text!, /together with tile-v1, pack-b/);

    // Missing parts list -> explicitly "unknown", never "fine"/"clean"/"ok".
    const qUnk = await tools.job_start.execute("ju", { name: "unk-gate", cmd: "echo RAN_UNK", pkg: "pkg-unlisted" }, undefined, undefined, { cwd: ws });
    const uText: string = qUnk.content[0].text;
    assert.match(uText, /parts: unknown/i);
    assert.doesNotMatch(uText, /\b(fine|clean|ok)\b/i);

    // Negative verdict also flags packages with unknown parts (both manifest null and R1 unlisted) without claiming they are fine.
    recordPackageParts(sd, "pkg-mystery", null, "2026-01-15T10:00:00Z");
    const nv = noticeOnNegativeVerdict(sd, "sched-alpha");
    assert.deepEqual(nv.unknownPackages, ["pkg-mystery", "pkg-unlisted"]);
    assert.match(nv.text!, /pkg-mystery/);
    assert.match(nv.text!, /unknown/i);
  } finally {
    await shutdown();
  }
});

test("R1 records alone supply package-parts and waiting-job provenance with deterministic timestamps (zero files in packages/)", () => {
  const { sd } = makeWorkspace("shadow");
  const evFile = path.join(sd, "rdna-admission", "v1", "events.jsonl");
  fs.mkdirSync(path.dirname(evFile), { recursive: true });
  const evs = [
    { version: 1, eventId: "e1", runId: "r-pkg7-1", ts: "2026-01-15T08:05:00Z", project: "p", type: "proposed", route: "safeRun", source: "job_start", jobName: "pkg7-long-gate", leaseExpected: true, pkg: "pkg-seven-r1", parts: ["fast-attn", "mc-rule"] },
    { version: 1, eventId: "e2", runId: "r-mc-1", ts: "2026-01-15T08:25:00Z", project: "p", type: "proposed", route: "safeRun", source: "job_start", jobName: "mc-solo-screen", leaseExpected: true, lever: "mc-rule", stage: "screen", workload: "8-chat" },
    { version: 1, eventId: "e3", ts: "2026-01-15T08:30:00Z", project: "p", type: "concluded", noteId: "n-mc", lever: "mc-rule", outcome: "rejected", stage: "mc-solo-screen", runs: [{ runId: "r-mc-1", how: "lever" }] },
  ];
  fs.writeFileSync(evFile, evs.map((e) => JSON.stringify(e)).join("\n") + "\n");

  // Immediate notice at 08:30 from R1 records alone (no packages/*.json needed).
  const nv = noticeOnNegativeVerdict(sd, "mc-rule");
  assert.deepEqual(nv.packages, ["pkg-seven-r1"]);
  assert.deepEqual(nv.waitingJobs, ["pkg7-long-gate"]);
  assert.match(nv.text!, /pkg-seven-r1/);
  assert.match(nv.text!, /pkg7-long-gate/);

  // Queueing another pkg-seven-r1 job surfaces linked run workload, date, test, and "alone".
  const q = noticeOnPackageQueued(sd, { pkg: "pkg-seven-r1" });
  assert.equal(q.status, "failed-parts");
  assert.match(q.text!, /mc-rule: failed mc-solo-screen on 2026-01-15 \(workload: 8-chat, alone\)/);
});

const readTraceErrors = (sd: string) => {
  const dir = path.join(sd, "trace");
  if (!fs.existsSync(dir)) return [] as any[];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).flatMap((f) =>
    fs.readFileSync(path.join(dir, f), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
  ).filter((e) => e.type === "failed_part_error");
};

const waitDone = async (store: JobStore, name: string) => {
  for (let i = 0; i < 100 && store.status(name)?.state === "running"; i++) await new Promise((r) => setTimeout(r, 20));
  return store.status(name)!;
};

test("error in notice (packages/ file, unreadable dir, or broken record) logs one line and never stops job or note", async () => {
  // Case A: a regular file in place of packages/
  const { ws, sd } = makeWorkspace("shadow");
  fs.writeFileSync(path.join(sd, "packages"), "not-a-directory\n");
  setTrace(new Trace(path.join(sd, "trace"), { session: "fp-err-a" }));
  const { tools, shutdown } = await loadTools(ws);
  const store = new JobStore(path.join(sd, "jobs"));
  try {
    const res = await tools.job_start.execute("je1", { name: "job-bad-pkgs", cmd: "echo RAN_FILE_PKGS", pkg: "bundle-bad" }, undefined, undefined, { cwd: ws });
    assert.match(res.content[0].text, /started job-bad-pkgs/);
    const st = await waitDone(store, "job-bad-pkgs");
    assert.equal(st.state, "done");
    assert.equal(st.exitCode, 0);
    assert.match(store.tail("job-bad-pkgs", 300), /RAN_FILE_PKGS/);
    assert.equal(rdnaDegradedCount(sd), 1);
    assert.equal(readTraceErrors(sd).length, 1, "one error line logged on job_start");

    const nRes = await tools.loom_note.execute("ne1", { kind: "lever", lever: "bad-part", outcome: "rejected", text: "-2.1% on screen-r1 vs +1.0% bar" }, undefined, undefined, { cwd: ws });
    assert.match(nRes.content[0].text, /^recorded /);
    assert.equal(readTraceErrors(sd).length, 2, "one error line logged on loom_note");
  } finally {
    setTrace(undefined);
    await shutdown();
  }

  // Case B: unreadable packages/ directory (chmod 000)
  if (process.getuid?.() !== 0) {
    const { ws: ws2, sd: sd2 } = makeWorkspace("shadow");
    const pdir = path.join(sd2, "packages");
    fs.mkdirSync(pdir, { recursive: true });
    fs.chmodSync(pdir, 0o000);
    setTrace(new Trace(path.join(sd2, "trace"), { session: "fp-err-b" }));
    const t2 = await loadTools(ws2);
    const store2 = new JobStore(path.join(sd2, "jobs"));
    try {
      const res = await t2.tools.job_start.execute("je2", { name: "job-unr-pkgs", cmd: "echo RAN_UNREAD", pkg: "bundle-unr" }, undefined, undefined, { cwd: ws2 });
      assert.match(res.content[0].text, /started job-unr-pkgs/);
      const st = await waitDone(store2, "job-unr-pkgs");
      assert.equal(st.state, "done");
      assert.equal(st.exitCode, 0);
      assert.match(store2.tail("job-unr-pkgs", 300), /RAN_UNREAD/);
      assert.equal(rdnaDegradedCount(sd2), 1);
      assert.equal(readTraceErrors(sd2).length, 1);
    } finally {
      fs.chmodSync(pdir, 0o755);
      setTrace(undefined);
      await t2.shutdown();
    }
  }

  // Case C: broken concluded record (missing runs/ts) never stops job_start
  const { ws: ws3, sd: sd3 } = makeWorkspace("shadow");
  const evFile = path.join(sd3, "rdna-admission", "v1", "events.jsonl");
  fs.mkdirSync(path.dirname(evFile), { recursive: true });
  fs.writeFileSync(evFile, JSON.stringify({ version: 1, type: "concluded", noteId: "n-broken", lever: "part-x", outcome: "rejected" }) + "\n");
  const t3 = await loadTools(ws3);
  const store3 = new JobStore(path.join(sd3, "jobs"));
  try {
    const res = await t3.tools.job_start.execute("je3", { name: "job-broken-rec", cmd: "echo RAN_BROKEN", pkg: "bundle-x", parts: ["part-x"] }, undefined, undefined, { cwd: ws3 });
    assert.match(res.content[0].text, /started job-broken-rec/);
    const st = await waitDone(store3, "job-broken-rec");
    assert.equal(st.state, "done");
    assert.equal(st.exitCode, 0);
  } finally {
    await t3.shutdown();
  }
});

test("only the latest verdict per part counts (r1 rejected -> r2 kept gives no notice; r1 kept -> r2 rejected gives notice)", async () => {
  const { ws, sd } = makeWorkspace("shadow");
  const { tools, shutdown } = await loadTools(ws);
  try {
    // Part A: r1 rejected, then r2 kept -> latest is positive -> no notice.
    await tools.loom_note.execute("a1", { kind: "lever", lever: "part-rebound", outcome: "rejected", stage: "screen-r1", workload: "8-chat", text: "missed bar in r1" }, undefined, undefined, { cwd: ws });
    await tools.loom_note.execute("a2", { kind: "lever", lever: "part-rebound", outcome: "kept", stage: "screen-r2", workload: "8-chat", text: "fixed and kept in r2" }, undefined, undefined, { cwd: ws });

    // Part B: r1 kept, then r2 rejected -> latest is negative -> notice fires with r2.
    await tools.loom_note.execute("b1", { kind: "lever", lever: "part-regressed", outcome: "kept", stage: "screen-r1", workload: "decode-1chat", text: "good in r1" }, undefined, undefined, { cwd: ws });
    await tools.loom_note.execute("b2", { kind: "lever", lever: "part-regressed", outcome: "rejected", stage: "screen-r2", workload: "decode-1chat", text: "regressed in r2" }, undefined, undefined, { cwd: ws });

    recordPackageParts(sd, "pkg-rebound", ["part-rebound"], "2026-01-15T10:00:00Z");
    const ja = await tools.job_start.execute("ja", { name: "run-rebound", cmd: "echo OK", pkg: "pkg-rebound" }, undefined, undefined, { cwd: ws });
    assert.doesNotMatch(ja.content[0].text, /Notice \(advisory\)/);
    assert.equal(noticeOnPackageQueued(sd, { pkg: "pkg-rebound" }).status, "clean");

    recordPackageParts(sd, "pkg-regressed", ["part-regressed"], "2026-01-15T10:00:00Z");
    const jb = await tools.job_start.execute("jb", { name: "run-regressed", cmd: "echo OK", pkg: "pkg-regressed" }, undefined, undefined, { cwd: ws });
    assert.match(jb.content[0].text, /Notice \(advisory\)/);
    assert.match(jb.content[0].text, /part-regressed: failed screen-r2/);
    assert.doesNotMatch(jb.content[0].text, /screen-r1/);
  } finally {
    await shutdown();
  }

  // Deterministic timestamp ordering (including Z vs .500Z) and double-rejection dedup:
  const { sd: sd2 } = makeWorkspace("shadow");
  const evFile = path.join(sd2, "rdna-admission", "v1", "events.jsonl");
  fs.mkdirSync(path.dirname(evFile), { recursive: true });
  const evs = [
    { version: 1, eventId: "e1", ts: "2026-01-15T08:00:00Z", project: "p", type: "concluded", noteId: "n1", lever: "p-fixed", outcome: "rejected", stage: "s1", runs: [] },
    { version: 1, eventId: "e2", ts: "2026-01-15T08:00:00.500Z", project: "p", type: "concluded", noteId: "n2", lever: "p-fixed", outcome: "kept", stage: "s2", runs: [] },
    { version: 1, eventId: "e3", ts: "2026-01-15T08:00:00Z", project: "p", type: "concluded", noteId: "n3", lever: "p-broke", outcome: "kept", stage: "s1", runs: [] },
    { version: 1, eventId: "e4", ts: "2026-01-15T08:00:00.500Z", project: "p", type: "concluded", noteId: "n4", lever: "p-broke", outcome: "rejected", stage: "s2", runs: [] },
    { version: 1, eventId: "e5", ts: "2026-01-15T08:00:00Z", project: "p", type: "concluded", noteId: "n5", lever: "p-twice", outcome: "rejected", stage: "old-stage", runs: [] },
    { version: 1, eventId: "e6", ts: "2026-01-15T09:00:00Z", project: "p", type: "concluded", noteId: "n6", lever: "p-twice", outcome: "rejected", stage: "new-stage", runs: [] },
  ];
  fs.writeFileSync(evFile, evs.map((e) => JSON.stringify(e)).join("\n") + "\n");

  assert.equal(noticeOnPackageQueued(sd2, { pkg: "p1", parts: ["p-fixed"] }).status, "clean");
  const qBroke = noticeOnPackageQueued(sd2, { pkg: "p2", parts: ["p-broke"] });
  assert.equal(qBroke.status, "failed-parts");
  assert.equal(qBroke.failedParts.length, 1);
  assert.equal(qBroke.failedParts[0].test, "s2");
  const qTwice = noticeOnPackageQueued(sd2, { pkg: "p3", parts: ["p-twice"] });
  assert.equal(qTwice.failedParts.length, 1);
  assert.equal(qTwice.failedParts[0].test, "new-stage");
});

test("failedPartNotices is off by default: the same steps give no notice and no event", async () => {
  const { ws, sd } = makeWorkspace("shadow", false);
  const { tools, shutdown } = await loadTools(ws);
  const store = new JobStore(path.join(sd, "jobs"));
  try {
    recordPackageParts(sd, "bundle-7", ["attn-v2", "multi-chat-rule"], "2026-01-15T08:00:00Z");
    await tools.job_start.execute("j1", { name: "b7-gate-1", cmd: "sleep 30", pkg: "bundle-7" }, undefined, undefined, { cwd: ws });
    const note = await tools.loom_note.execute("n1", { kind: "lever", lever: "multi-chat-rule", outcome: "rejected", stage: "mc-screen-r2", text: "8 chats -1.8%/-2.2% vs +1.0% bar" }, undefined, undefined, { cwd: ws });
    const known = await tools.job_start.execute("j2", { name: "b7-gate-2", cmd: "echo ok", pkg: "bundle-7" }, undefined, undefined, { cwd: ws });
    const unknown = await tools.job_start.execute("j3", { name: "other-gate", cmd: "echo pkgs/some-package" }, undefined, undefined, { cwd: ws });
    for (const r of [note, known, unknown]) assert.doesNotMatch(r.content[0].text, /Notice \(advisory\)/);
    const events = path.join(sd, "events.jsonl");
    assert.doesNotMatch(fs.existsSync(events) ? fs.readFileSync(events, "utf-8") : "", /failed-part/);
    await store.stop("b7-gate-1");
  } finally {
    await shutdown();
  }
});
