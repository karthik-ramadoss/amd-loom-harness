// Tests for T4 (decisions & cost per thread) across pi, Claude Code, and agy sessions.
// Strictly made-up projects and isolated temp roots only.
//
//   node --test test/decisions.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { appendBoxRun } from "../lib/boxruns.ts";
import { buildDecisionsReport, formatDecisionsReport, loadClaudePrices, matchClaudePrice } from "../lib/decisions.ts";
import { Ledger } from "../lib/ledger.ts";
import { encodeClaudeProjectDir, encodePiSessionDir } from "../lib/session-usage.ts";

const LAUNCH = path.resolve(import.meta.dirname, "../scripts/launch.mjs");

function mkEnv(name: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "loom-t4-"));
  const ws = path.join(base, name);
  const stateDir = path.join(ws, ".loom-distro");
  const piDir = path.join(base, "pi-sessions");
  const claudeDir = path.join(base, "claude-projects");
  const agyDir = path.join(base, "agy-home");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(piDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(agyDir, { recursive: true });
  return { base, ws, stateDir, roots: { piSessionsDir: piDir, claudeProjectsDir: claudeDir, agyDir } };
}

function writeJsonl(file: string, rows: unknown[]) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

test("T4 agy session: reads conversation_summaries.db + transcript.jsonl, tokens only (no invented price), no prompt text leaked", async () => {
  const { ws, stateDir, roots } = mkEnv("ws-agy-demo");
  const ledger = new Ledger(path.join(stateDir, "experiments.jsonl"));

  // Two ideas on the table; thread 2 starts while thread 1 is still open.
  ledger.append({
    id: "e_agy_1",
    ts: "2026-04-02T10:00:00.000Z",
    kind: "note",
    noteKind: "idea",
    threadId: "e_agy_1",
    threadBy: "seed",
    target: "gemv_k",
    text: "Try unroll=4 on gemv_k",
  });
  ledger.append({
    id: "e_agy_2",
    ts: "2026-04-02T10:10:00.000Z",
    kind: "note",
    noteKind: "idea",
    threadId: "e_agy_2",
    threadBy: "seed",
    lever: "fuse_norm",
    target: "norm_k",
    text: "Fuse norm into projection",
    mechanism: "norm_k takes 1.4ms (18% of decode) because it writes an intermediate buffer",
  });
  appendBoxRun(stateDir, {
    ts: "2026-04-02T10:18:00.000Z",
    tag: "ws-agy-demo-bench-norm-abc1234",
    box: "box0",
    who: "ws-agy-demo",
    lever: "fuse_norm",
    stage: "bench",
    priority: "trial",
    exit: 0,
    verdict: "ok",
    phases: {
      queued: "2026-04-02T10:15:00.000Z",
      acquired: "2026-04-02T10:15:30.000Z",
      released: "2026-04-02T10:18:00.000Z",
    },
    waitS: 30,
    gpuS: 150,
    threadId: "e_agy_2",
    threadBy: "lever",
  });
  ledger.append({
    id: "e_agy_2_end",
    ts: "2026-04-02T10:20:00.000Z",
    kind: "lever",
    lever: "fuse_norm",
    outcome: "kept",
    reason: "+4.2% dec_tps; gates pass",
    threadId: "e_agy_2",
    threadBy: "lever",
  });

  // Hosted agy leaves empty usage:{} in .loom-distro/trace/events-*.jsonl — must not break or fake usage.
  writeJsonl(path.join(stateDir, "trace", "events-2026-04-02.jsonl"), [
    { v: 1, ts: "2026-04-02T10:05:00.000Z", seq: 0, session: "s1", type: "turn", usage: {}, ctxTokens: 0 },
  ]);

  // Real SQLite conversation_summaries.db (main conv + child subagent conv).
  const dbPath = path.join(roots.agyDir, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, workspace_uris TEXT, parent_conversation_id TEXT, spawner_conversation_id TEXT
  )`);
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)").run(
    "conv-main-1",
    JSON.stringify([`file://${ws}`]),
    "",
    "",
  );
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)").run(
    "conv-sub-1",
    "[]",
    "conv-main-1",
    "",
  );
  db.close();

  const SECRET_PROMPT = "SECRET_USER_PROMPT_DO_NOT_LEAK_9911";
  const SECRET_ANSWER = "SECRET_ASSISTANT_ANSWER_DO_NOT_LEAK_8822";

  // Main agy transcript: unattributed turn at 09:50, knowledge read at 10:05, attributed turns + checkpoint + idle gap + errored step.
  writeJsonl(path.join(roots.agyDir, "brain", "conv-main-1", ".system_generated", "logs", "transcript.jsonl"), [
    { step_index: 0, type: "USER_INPUT", created_at: "2026-04-02T09:50:00Z", content: SECRET_PROMPT },
    // Unattributed turn (outside all thread windows).
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-04-02T09:50:05Z",
      model: "demo-agy-model-xhigh",
      input_tokens: 1000,
      cache_read_tokens: 4000,
      output_tokens: 200,
      content: SECRET_ANSWER,
    },
    // Knowledge read before e_agy_2 starts (10:05 < 10:10; also unattributed because e_agy_1 is a single-point open idea).
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-04-02T10:05:00Z",
      model: "demo-agy-model-xhigh",
      input_tokens: 500,
      cache_read_tokens: 4500,
      output_tokens: 100,
      tool_calls: [
        { name: "read_file", args: `{'Path': '${ws}/KNOWLEDGE.md'}` },
        { name: "call_mcp_tool", args: "{'ToolName': 'loom_lead', 'Arguments': {}}" },
      ],
    },
    // Attributed to e_agy_2 [10:10, 10:20].
    {
      step_index: 3,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-04-02T10:11:00Z",
      model: "demo-agy-model-xhigh",
      input_tokens: 2000,
      cache_read_tokens: 18000,
      output_tokens: 500,
      content: SECRET_ANSWER,
    },
    // Errored step with no tokens — safely skipped.
    { step_index: 4, type: "PLANNER_RESPONSE", status: "ERROR", error: "429", created_at: "2026-04-02T10:11:10Z", model: "demo-agy-model-xhigh" },
    // Compaction CHECKPOINT after a 5-min idle gap (> 120s) during GPU run.
    {
      step_index: 5,
      type: "CHECKPOINT",
      status: "DONE",
      created_at: "2026-04-02T10:16:00Z",
      input_tokens: 1000,
      cache_read_tokens: 19000,
      output_tokens: 400,
    },
  ]);

  // Subagent conversation inside e_agy_2 window.
  writeJsonl(path.join(roots.agyDir, "brain", "conv-sub-1", ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 0,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-04-02T10:12:00Z",
      model: "demo-agy-model-xhigh",
      input_tokens: 300,
      cache_read_tokens: 700,
      output_tokens: 100,
    },
  ]);

  const rep = await buildDecisionsReport(stateDir, { roots, piPrices: {} });
  assert.deepEqual(rep.workspaces[0].clis, ["agy"]);
  assert.equal(rep.workspaces[0].sources.agyConversations, 2);

  const d1 = rep.threads.find((t) => t.threadId === "e_agy_1")!;
  const d2 = rep.threads.find((t) => t.threadId === "e_agy_2")!;

  // Thread 1 had no rationale -> "not said"; open single-point idea gets 0 attributed tokens.
  assert.equal(d1.why, "not said");
  assert.equal(d1.whySource, "not_said");
  assert.equal(d1.windowKind, "point");
  assert.equal(d1.cost.tokens.total, 0);

  // Thread 2 saw thread 1 on the table, had a mechanism rationale, saw KNOWLEDGE.md & loom_lead before start.
  assert.deepEqual(d2.onTheTable.map((x) => x.threadId), ["e_agy_1"]);
  assert.equal(d2.whySource, "idea_note");
  assert.ok(d2.why.includes("1.4ms"));
  assert.deepEqual(d2.knowledgeBefore.map((k) => k.label), ["KNOWLEDGE.md", "loom_lead"]);

  // Tokens: main(20500) + checkpoint(20400) + subagent(1100) = 42000 attributed; 09:50(5200) + 10:05(5100) = 10300 unattributed.
  assert.equal(d2.cost.tokens.total, 42000);
  assert.equal(d2.cost.tokens.cacheWrite, 0);
  assert.equal(d2.cost.gpuS, 150);
  assert.equal(d2.cost.queueWaitS, 30);
  assert.equal(d2.cost.wallS, 600);
  assert.ok(d2.cost.idleWaitS >= 299, `expected ~300s idle gap, got ${d2.cost.idleWaitS}`);

  // No invented price for agy, and the unpriced model is named with its token count!
  assert.equal(d2.cost.costUsd, undefined);
  assert.equal(rep.totals.costUsd, undefined);
  assert.equal(rep.totals.pricedTokens, 0);
  assert.equal(rep.totals.unpricedTokens, 52300);
  assert.deepEqual(rep.totals.unpricedByModel, { "demo-agy-model-xhigh": 52300 });
  assert.deepEqual(d2.cost.unpricedByModel, { "demo-agy-model-xhigh": 42000 });

  // Exact conservation: attributed + unattributed == total, and unattributed share is reported explicitly.
  assert.equal(rep.totals.tokens.total, 52300);
  assert.equal(rep.totals.attributedTokens.total, 42000);
  assert.equal(rep.totals.unattributedTokens.total, 10300);
  assert.equal(rep.totals.unattributedSharePct, 19.7);

  // Privacy: zero prompt or assistant answer text in JSON or formatted report.
  const rendered = formatDecisionsReport(rep);
  const rawJson = JSON.stringify(rep);
  assert.ok(!rendered.includes(SECRET_PROMPT) && !rawJson.includes(SECRET_PROMPT));
  assert.ok(!rendered.includes(SECRET_ANSWER) && !rawJson.includes(SECRET_ANSWER));
  assert.ok(rendered.includes("unattributed:") && rendered.includes("19.7%"));
  assert.ok(rendered.includes("no invented prices"));
  assert.ok(rendered.includes("unpriced models: demo-agy-model-xhigh (52.3k tok)"));
});

test("T4 Claude Code + pi mixed workspace: streaming dedupe, subagents, overlapping thread split, dated list prices", async () => {
  const { ws, stateDir, roots } = mkEnv("ws-mixed-demo");
  const ledger = new Ledger(path.join(stateDir, "experiments.jsonl"));

  // Explicit decision note before thread A.
  ledger.append({
    id: "e_dec_0",
    ts: "2026-04-03T11:55:00.000Z",
    kind: "note",
    noteKind: "decision",
    text: "Pick lev_alpha first because decode is memory-bound and it has the largest gap",
  });

  // Two overlapping threads: A [12:00, 12:20] (kept) and B [12:10, 12:30] (rejected).
  ledger.append({ id: "e_a", ts: "2026-04-03T12:00:00.000Z", kind: "note", noteKind: "idea", threadId: "e_a", threadBy: "seed", lever: "lev_alpha", text: "Vectorize loads" });
  ledger.append({ id: "e_b", ts: "2026-04-03T12:10:00.000Z", kind: "note", noteKind: "idea", threadId: "e_b", threadBy: "seed", lever: "lev_beta", text: "Try tile=32" });
  ledger.append({ id: "e_a_end", ts: "2026-04-03T12:20:00.000Z", kind: "lever", lever: "lev_alpha", outcome: "kept", reason: "+3.0%", threadId: "e_a", threadBy: "lever" });
  ledger.append({ id: "e_b_end", ts: "2026-04-03T12:30:00.000Z", kind: "lever", lever: "lev_beta", outcome: "rejected", reason: "-0.5%", threadId: "e_b", threadBy: "lever" });

  // pi trace turn at 12:05:30 (turn_end 30s after native pi assistant response at 12:05:00 -> must dedupe!) + unique pi native turn at 12:06.
  writeJsonl(path.join(stateDir, "trace", "events-2026-04-03.jsonl"), [
    { v: 1, ts: "2026-04-03T11:58:00.000Z", seq: 0, session: "p1", type: "tool_call", name: "loom_status", preview: "{}" },
    { v: 1, ts: "2026-04-03T12:05:30.000Z", seq: 1, session: "p1", type: "turn", model: "demo/m1", ms: 900, usage: { input: 1000, cacheRead: 9000, cacheWrite: 0, output: 200 } },
  ]);
  const piEnc = path.join(roots.piSessionsDir, encodePiSessionDir(ws));
  writeJsonl(path.join(piEnc, "sess1.jsonl"), [
    { type: "session", id: "p1", cwd: ws },
    // Native pi assistant response at 12:05:00 (30s before trace turn_end -> single turn, never double-counted!).
    { type: "message", timestamp: "2026-04-03T12:05:00.000Z", message: { role: "assistant", provider: "demo", model: "m1", responseId: "r1", usage: { input: 1000, cacheRead: 9000, cacheWrite: 0, output: 200 } } },
    // Unique pi turn at 12:06 (only A active).
    { type: "message", timestamp: "2026-04-03T12:06:00.000Z", message: { role: "assistant", provider: "demo", model: "m1", responseId: "r2", usage: { input: 500, cacheRead: 500, cacheWrite: 0, output: 100 } } },
  ]);

  // Claude Code main session (streaming duplicate message.id at 12:15 during A+B overlap!) + subagent at 12:25 (only B active) + unlisted Claude model at 12:28.
  const claudeEnc = path.join(roots.claudeProjectsDir, encodeClaudeProjectDir(ws));
  writeJsonl(path.join(claudeEnc, "c-main.jsonl"), [
    // Streaming partial (output_tokens=50) and final (output_tokens=400) for same message.id -> keep 400 only!
    { type: "assistant", cwd: ws, timestamp: "2026-04-03T12:15:00.000Z", message: { id: "msg_1", model: "claude-sonnet-4-20250514", usage: { input_tokens: 2000, cache_read_input_tokens: 8000, cache_creation_input_tokens: 1000, output_tokens: 50 } } },
    { type: "assistant", cwd: ws, timestamp: "2026-04-03T12:15:02.000Z", message: { id: "msg_1", model: "claude-sonnet-4-20250514", usage: { input_tokens: 2000, cache_read_input_tokens: 8000, cache_creation_input_tokens: 1000, output_tokens: 400 } } },
    // Unlisted future model -> must stay unpriced!
    { type: "assistant", cwd: ws, timestamp: "2026-04-03T12:28:00.000Z", message: { id: "msg_2", model: "claude-future-9-9", usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100 } } },
  ]);
  writeJsonl(path.join(claudeEnc, "c-main", "subagents", "sub1.jsonl"), [
    { type: "assistant", cwd: ws, timestamp: "2026-04-03T12:25:00.000Z", message: { id: "sub_1", model: "claude-haiku-4-5-20251001", usage: { input_tokens: 400, cache_read_input_tokens: 600, cache_creation_input_tokens: 0, output_tokens: 200 } } },
  ]);

  const rep = await buildDecisionsReport(stateDir, {
    roots,
    piPrices: { "demo/m1": { input: 2.0, cacheRead: 0.2, cacheWrite: 0, output: 10.0 } },
  });

  assert.deepEqual(rep.workspaces[0].clis.sort(), ["claude", "pi"]);
  assert.equal(rep.workspaces[0].sources.claudeSessions, 1);
  assert.equal(rep.workspaces[0].sources.claudeSubagents, 1);
  // Deduplicated turn count: 2 pi + 2 claude main + 1 claude subagent = 5 total turns.
  assert.equal(rep.totals.turns, 5);
  assert.equal(rep.totals.unattributedTurns, 0);

  const da = rep.threads.find((t) => t.threadId === "e_a")!;
  const db = rep.threads.find((t) => t.threadId === "e_b")!;

  assert.equal(da.whySource, "decision_note");
  assert.ok(da.why.includes("memory-bound"));
  assert.equal(db.whySource, "not_said");
  assert.equal(db.why, "not said");
  assert.deepEqual(db.onTheTable.map((x) => x.threadId), ["e_a"]);
  assert.ok(da.knowledgeBefore.some((k) => k.label === "loom_status"));

  // Overlap split check: msg_1 (11,400 tokens) split 50/50 between A and B -> 5,700 each!
  // A: pi(10200 + 1100 = 11300) + half msg_1(5700) = 17,000 tokens.
  // B: half msg_1(5700) + sub_1(1200) + msg_2(1100) = 8,000 tokens.
  assert.equal(da.cost.sharedTurns, 1);
  assert.equal(db.cost.sharedTurns, 1);
  assert.equal(da.cost.tokens.total, 17000);
  assert.equal(db.cost.tokens.total, 8000);
  assert.equal(da.cost.tokens.total + db.cost.tokens.total, rep.totals.tokens.total);

  // Dated list prices applied to known published Claude models + pi models.json, NOT claude-future-9-9.
  assert.ok(da.cost.costUsd !== undefined && da.cost.costUsd > 0);
  assert.equal(db.cost.unpricedTokens, 1100);
  assert.deepEqual(db.cost.unpricedByModel, { "claude-future-9-9": 1100 });
  assert.deepEqual(rep.totals.unpricedByModel, { "claude-future-9-9": 1100 });
  assert.ok(rep.totals.priceSources.some((s) => s.includes("2026-12-30") && s.includes("platform.claude.com")));
  assert.equal(rep.totals.pricedTokens + rep.totals.unpricedTokens, rep.totals.tokens.total);
  assert.equal(rep.totals.tokensPerKept, 25000);
  const rendered = formatDecisionsReport(rep);
  assert.ok(rendered.includes("unpriced models: claude-future-9-9 (1.1k tok)"));
});

test("T4 CLI `loom-pi decisions` prints report and single-thread view", () => {
  const { ws, stateDir } = mkEnv("ws-cli-demo");
  const ledger = new Ledger(path.join(stateDir, "experiments.jsonl"));
  ledger.append({ id: "e_cli_1", ts: "2026-04-04T08:00:00.000Z", kind: "note", noteKind: "idea", threadId: "e_cli_1", threadBy: "seed", lever: "cli_lev", text: "Simple tweak" });
  ledger.append({ id: "e_cli_2", ts: "2026-04-04T08:10:00.000Z", kind: "lever", lever: "cli_lev", outcome: "kept", reason: "+1.5%", threadId: "e_cli_1", threadBy: "lever" });

  const outJson = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", LAUNCH, "decisions", "--dirs", ws, "--json"], { encoding: "utf-8" });
  const rep = JSON.parse(outJson);
  assert.equal(rep.totals.threads, 1);
  assert.equal(rep.threads[0].why, "not said");

  const outOne = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", LAUNCH, "decisions", "cli_lev", "--dirs", ws], { encoding: "utf-8" });
  assert.ok(outOne.includes("thread e_cli_1"));
  assert.ok(outOne.includes("why (not_said): not said"));
});

test("T4 guardrails: incomplete cacheRead=0 price stays unpriced, prior_gap wallS >= idleWaitS, orphan runs excluded from onTheTable", async () => {
  const { ws, stateDir, roots } = mkEnv("ws-guardrails");
  const ledger = new Ledger(path.join(stateDir, "experiments.jsonl"));

  // Orphan box run (not an idea, >3h before conclusion so it stays unlinked) before a conclusion-only legacy thread.
  appendBoxRun(stateDir, {
    ts: "2026-04-05T05:00:00.000Z",
    tag: "ws-guardrails-orphan-abc1234",
    box: "box0",
    who: "ws-guardrails",
    stage: "profile",
    priority: "other",
    exit: 0,
    verdict: "ok",
    phases: { queued: "2026-04-05T04:59:00.000Z", acquired: "2026-04-05T04:59:10.000Z", released: "2026-04-05T05:00:00.000Z" },
    waitS: 10,
    gpuS: 50,
  });
  ledger.append({
    id: "e_legacy_concl",
    ts: "2026-04-05T10:00:00.000Z",
    kind: "lever",
    lever: "legacy_opt",
    outcome: "kept",
    reason: "+2.0% measured",
    family: ["@kernel_a", "lever:legacy_opt"],
  });

  // Two pi turns with a 10-min idle gap inside the prior_gap window, on a model whose models.json has cacheRead=0.
  writeJsonl(path.join(stateDir, "trace", "events-2026-04-05.jsonl"), [
    { v: 1, ts: "2026-04-05T09:30:00.000Z", seq: 0, session: "p1", type: "turn", model: "gw/incomplete-price", usage: { input: 100, cacheRead: 50000, cacheWrite: 0, output: 100 } },
    { v: 1, ts: "2026-04-05T09:40:00.000Z", seq: 1, session: "p1", type: "turn", model: "gw/incomplete-price", usage: { input: 100, cacheRead: 50000, cacheWrite: 0, output: 100 } },
  ]);

  const rep = await buildDecisionsReport(stateDir, {
    roots,
    piPrices: { "gw/incomplete-price": { input: 4, cacheRead: 0, cacheWrite: 0, output: 20 } },
  });
  const d = rep.threads.find((t) => t.lever === "legacy_opt")!;
  assert.equal(d.windowKind, "prior_gap");
  assert.ok(d.cost.wallS >= d.cost.idleWaitS && d.cost.idleWaitS >= 599, `expected wallS (${d.cost.wallS}) >= idleWaitS (${d.cost.idleWaitS})`);
  assert.deepEqual(d.onTheTable, [], "orphan box-run must not appear as an idea on the table");
  assert.deepEqual(d.knowledgeBefore, [], "thread's own family tags must not appear as prior knowledge");
  assert.equal(d.cost.costUsd, undefined, "cacheRead=0 price must not pretend to price cached turns");
  assert.equal(rep.totals.unpricedTokens, d.cost.tokens.total);
  assert.deepEqual(rep.totals.unpricedByModel, { "gw/incomplete-price": d.cost.tokens.total });
});

test("T4 shared config/claude-prices.json: exact matching, 1h cache writes, haiku-5-5 100k tier, pi companion & fallback, date filter", async () => {
  const table = loadClaudePrices();
  assert.equal(table.date, "2026-12-30");
  assert.ok(table.source.includes("platform.claude.com"));

  // Exact matching: claude-opus-4 ($15/75) must NEVER match claude-opus-4-6 ($5/25) or claude-opus-4-9 (unpriced).
  assert.equal(matchClaudePrice("claude-opus-4", 1000, table)?.input, 15);
  assert.equal(matchClaudePrice("claude-opus-4-20250514", 1000, table)?.input, 15);
  assert.equal(matchClaudePrice("claude-opus-4-1-20250805", 1000, table)?.input, 15);
  assert.equal(matchClaudePrice("claude-opus-4-6", 1000, table)?.input, 5);
  assert.equal(matchClaudePrice("claude-opus-4-6-20260201", 1000, table)?.output, 25);
  assert.equal(matchClaudePrice("claude-opus-5-6", 1000, table)?.cacheWrite1h, 8);
  assert.equal(matchClaudePrice("claude-sonnet-5", 1000, table)?.cacheRead, 0.2);
  assert.equal(matchClaudePrice("claude-sonnet-5-5", 1000, table)?.cacheRead, 0.1);
  assert.equal(matchClaudePrice("claude-opus-4-9", 1000, table), undefined);
  assert.equal(matchClaudePrice("claude-opus-5-6-beta", 1000, table), undefined);

  // haiku-5-5 prompt tier boundary: <= 100,000 vs > 100,000.
  assert.equal(matchClaudePrice("claude-haiku-5-5", 100_000, table)?.input, 0.1);
  assert.equal(matchClaudePrice("claude-haiku-5-5", 100_001, table)?.input, 0.5);

  const { ws, stateDir, roots } = mkEnv("ws-pricing-check");
  const ledger = new Ledger(path.join(stateDir, "experiments.jsonl"));
  ledger.append({ id: "e_p1", ts: "2026-04-06T10:00:00.000Z", kind: "note", noteKind: "idea", threadId: "e_p1", threadBy: "seed", lever: "lev_p1", text: "Test pricing" });
  ledger.append({ id: "e_p1_end", ts: "2026-04-06T10:30:00.000Z", kind: "lever", lever: "lev_p1", outcome: "kept", reason: "+1%", threadId: "e_p1", threadBy: "lever" });

  const claudeEnc = path.join(roots.claudeProjectsDir, encodeClaudeProjectDir(ws));
  writeJsonl(path.join(claudeEnc, "sess.jsonl"), [
    // Turn outside --since filter (04-05) -> excluded when since=2026-04-06.
    { type: "assistant", cwd: ws, timestamp: "2026-04-05T23:50:00.000Z", message: { id: "old_1", model: "claude-opus-5-6", usage: { input_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } } },
    // Mixed 1h (10k @ $8/M = $0.08) + 5m (2k @ $5/M = $0.01) cache writes on opus-5-6.
    { type: "assistant", cwd: ws, timestamp: "2026-04-06T10:05:00.000Z", message: { id: "c1", model: "claude-opus-5-6", usage: { input_tokens: 1000, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 12_000, cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 10_000 }, output_tokens: 500 } } },
    // haiku-5-5 at exact 100k prompt (reads+writes count, output excluded -> low tier) and 100,001 prompt (high tier).
    { type: "assistant", cwd: ws, timestamp: "2026-04-06T10:10:00.000Z", message: { id: "c2", model: "claude-haiku-5-5", usage: { input_tokens: 10_000, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 10_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10_000 }, output_tokens: 50_000 } } },
    { type: "assistant", cwd: ws, timestamp: "2026-04-06T10:12:00.000Z", message: { id: "c3", model: "claude-haiku-5-5", usage: { input_tokens: 10_001, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 10_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10_000 }, output_tokens: 1_000 } } },
    // Unlisted model stays unpriced and is named.
    { type: "assistant", cwd: ws, timestamp: "2026-04-06T10:15:00.000Z", message: { id: "c4", model: "claude-opus-4-9", usage: { input_tokens: 4000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1000 } } },
  ]);

  // Companion pi session inside stateDir on gw-anth/Claude-Opus-5.6 (incomplete models.json cacheRead=0 -> Claude list fallback)
  // plus an unlisted gw-anth/Claude-Opus-9.9 (stays unpriced and named).
  writeJsonl(path.join(stateDir, "companion", "sessions", "c1", "impl.jsonl"), [
    { type: "session", cwd: ws },
    { type: "message", timestamp: "2026-04-06T10:20:00.000Z", message: { role: "assistant", provider: "gw-anth", model: "Claude-Opus-5.6", responseId: "p1", usage: { input: 100, cacheRead: 1_000_000, cacheWrite: 10_000, cacheWrite1h: 0, output: 1000 } } },
    { type: "message", timestamp: "2026-04-06T10:21:00.000Z", message: { role: "assistant", provider: "gw-anth", model: "Claude-Opus-9.9", responseId: "p2", usage: { input: 100, cacheRead: 1900, cacheWrite: 0, output: 500 } } },
  ]);

  const rep = await buildDecisionsReport(stateDir, {
    roots,
    piPrices: { "gw-anth/Claude-Opus-5.6": { input: 4, cacheRead: 0, cacheWrite: 0, output: 20 } },
    since: "2026-04-06",
    until: "2026-04-07",
  });

  const expC1 = (1000 * 4 + 100_000 * 0.2 + 2_000 * 5 + 10_000 * 8 + 500 * 20) / 1e6;
  const expC2 = (10_000 * 0.1 + 80_000 * 0.01 + 10_000 * 0.2 + 50_000 * 0.5) / 1e6;
  const expC3 = (10_001 * 0.5 + 80_000 * 0.05 + 10_000 * 1.0 + 1_000 * 2.5) / 1e6;
  const expP1 = (100 * 4 + 1_000_000 * 0.2 + 10_000 * 5 + 1000 * 20) / 1e6;
  const expectedUsd = expC1 + expC2 + expC3 + expP1;

  assert.equal(rep.totals.turns, 6, "04-05 turn filtered out by since=2026-04-06");
  assert.ok(rep.totals.costUsd !== undefined && Math.abs(rep.totals.costUsd - expectedUsd) < 1e-4, `expected ${expectedUsd.toFixed(4)}, got ${rep.totals.costUsd}`);
  assert.deepEqual(rep.totals.unpricedByModel, { "claude-opus-4-9": 5000, "gw-anth/Claude-Opus-9.9": 2500 });
  const text = formatDecisionsReport(rep);
  assert.ok(text.includes("unpriced models: claude-opus-4-9 (5.0k tok), gw-anth/Claude-Opus-9.9 (2.5k tok)"));
});

test("T4 Codex session: rollouts of this workspace by their cwd, one turn per response, cached tokens split out, no invented price", async () => {
  const { loadSessionActivity } = await import("../lib/session-usage.ts");
  const { ws, stateDir, roots, base } = mkEnv("ws-codex-demo");
  const codexDir = path.join(base, "codex-sessions");
  const meta = (cwd: string, id: string) => ({ timestamp: "2026-04-03T12:00:00.000Z", type: "session_meta", payload: { session_id: id, id, cwd, originator: "codex_tui", base_instructions: { text: "You are Codex." } } });
  const usage = (ts: string, resp: string, u: Record<string, number>) => ({ timestamp: ts, type: "token_usage_record", payload: { session_id: "x1", response_id: resp, model: "demo-astra", usage: u } });
  writeJsonl(path.join(codexDir, "2026", "04", "03", "rollout-2026-04-03T12-00-00-x1.jsonl"), [
    meta(ws, "x1"),
    { timestamp: "2026-04-03T12:01:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "SECRET PROMPT" }] } },
    usage("2026-04-03T12:01:05.000Z", "resp_1", { input_tokens: 8554, cached_input_tokens: 8412, cache_write_input_tokens: 139, output_tokens: 26, reasoning_output_tokens: 10 }),
    usage("2026-04-03T12:01:05.000Z", "resp_1", { input_tokens: 8554, cached_input_tokens: 8412, cache_write_input_tokens: 139, output_tokens: 26, reasoning_output_tokens: 10 }),
    usage("2026-04-03T12:02:00.000Z", "resp_2", { input_tokens: 9000, cached_input_tokens: 8551, cache_write_input_tokens: 0, output_tokens: 300 }),
  ]);
  writeJsonl(path.join(codexDir, "2026", "04", "03", "rollout-2026-04-03T12-00-00-other.jsonl"), [meta(path.join(base, "elsewhere"), "o1"), usage("2026-04-03T12:03:00.000Z", "resp_9", { input_tokens: 5, output_tokens: 5 })]);
  const act = await loadSessionActivity(stateDir, { ...roots, codexSessionsDir: codexDir });
  assert.equal(act.sources.codexSessions, 1);
  assert.deepEqual(act.turns.map((t) => [t.cli, t.session, t.model, t.input, t.cacheRead, t.cacheWrite, t.output]), [["codex", "x1", "demo-astra", 3, 8412, 139, 26], ["codex", "x1", "demo-astra", 449, 8551, 0, 300]]);
  assert.ok(!JSON.stringify(act).includes("SECRET PROMPT"));
  const rep = await buildDecisionsReport([stateDir], { roots: { ...roots, codexSessionsDir: codexDir } });
  assert.equal(rep.workspaces[0].sources.codexSessions, 1);
  assert.ok(rep.workspaces[0].unpricedByModel["demo-astra"] > 0, "a model without a dated price stays unpriced");
});
