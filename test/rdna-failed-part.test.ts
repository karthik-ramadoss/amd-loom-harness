// Deterministic tests for advisory failed-part notices (no stops, delays, or reordering).
//   node --test test/rdna-failed-part.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { JobStore } from "../lib/jobs.ts";
import { noticeOnNegativeVerdict, noticeOnPackageQueued, recordPackageParts } from "../lib/rdna/failed-part.ts";
import { tmp } from "./helpers.ts";

function makeWorkspace(mode: "off" | "shadow" = "shadow") {
  const ws = tmp(`rdna-fp-${mode}-`);
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", model: "test-model", rdnaAdmission: { mode } }));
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
