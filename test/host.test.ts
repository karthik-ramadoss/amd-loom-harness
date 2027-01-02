// The agent host (lib/host/host.ts): pi's extension API for a lane on Claude Code, agy or Codex. A toy extension shows the
// message rules; then the real supervise, jobs, guard and mail extensions run on it through the CLIs' adapters, fed
// hook payloads as Claude Code 2.1.308, agy 1.6.4 and Codex 0.180.0 sent them. No CLI, no model; timers are mocked.
//
//   node --test test/host.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mock, test } from "node:test";
import { Type } from "typebox";
import compaction from "../extensions/compaction.ts";
import guard from "../extensions/loom-guard.ts";
import jobs from "../extensions/jobs.ts";
import mail from "../extensions/mail.ts";
import supervise from "../extensions/supervise.ts";
import { readEvents } from "../lib/events.ts";
import { OPENING, agy, lastText } from "../lib/host/agy.ts";
import { claude } from "../lib/host/claude.ts";
import { codex, patchPaths } from "../lib/host/codex.ts";
import { AgentHost, WAKE_LINE } from "../lib/host/host.ts";
import { isForeign, serveHost } from "../lib/host/server.ts";
import { addRule, post } from "../lib/inbox.ts";
import { inbox, send } from "../lib/mail.ts";
import { addItem } from "../lib/workqueue.ts";
import { tmp } from "./helpers.ts";

const flush = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
};

/** A host with a toy extension: `pi` to act on, `seen` the events it got. */
async function toy(o: { wake?: () => boolean; now?: () => number } = {}) {
  const dir = tmp("host-");
  const seen: string[] = [];
  let pi: any;
  const host = new AgentHost({
    cwd: dir,
    stateDir: path.join(dir, ".loom-distro"),
    ...o,
    extensions: [
      (p) => {
        pi = p;
        for (const e of ["session_start", "input", "agent_start", "turn_start", "turn_end", "agent_end", "agent_settled", "tool_execution_start", "tool_execution_end", "session_compact"]) p.on(e, (ev: any) => void seen.push(ev.toolName ? `${e}:${ev.toolName}` : ev.source ? `${e}:${ev.source}` : e));
        p.registerTool({ name: "add", description: "Add", parameters: Type.Object({ a: Type.Number(), b: Type.Optional(Type.Number()) }), execute: async (_i: string, x: any) => ({ content: [{ type: "text", text: String(x.a + (x.b ?? 0)) }] }) });
        p.registerTool({ name: "boom", description: "Fails", parameters: Type.Object({}), execute: async () => Promise.reject(new Error("no GPU")) });
      },
    ],
  });
  await host.start();
  const msg = (content: string, deliverAs: string, triggerTurn = true) => pi.sendMessage({ customType: "x", content }, { deliverAs, triggerTurn });
  return { host, pi: () => pi, seen, msg, dir };
}

test("messages follow pi's rules: a steer after the tool calls, a followUp continues the run, nextTurn waits for the next one", async () => {
  const t = await toy();
  assert.deepEqual(await t.host.begun("do it"), { inject: undefined });
  t.msg("steer", "steer");
  t.msg("after the run", "followUp");
  t.msg("with the next prompt", "nextTurn", false);
  assert.equal(await t.host.nextRequest(), "steer");
  assert.equal(await t.host.nextRequest(), undefined);
  assert.equal(await t.host.ended({ text: "done" }), "after the run");
  assert.equal(t.host.running, true, "the followUp continues the run");
  assert.equal(await t.host.ended({ text: "done" }), undefined);
  assert.equal(t.host.running, false);
  assert.equal((await t.host.begun("next")).inject, "with the next prompt");
  assert.deepEqual(t.seen.slice(0, 5), ["session_start", "input:interactive", "agent_start", "turn_start", "turn_end"]);
  assert.equal(t.seen.filter((e) => e === "agent_settled").length, 1, "settled once: the continued run had not ended");
});

test("an idle agent is woken once per message, again when no run came of it, and not over an interrupt", async () => {
  let now = 1_000_000;
  let woken = 0;
  let can = true;
  const t = await toy({ wake: () => (woken++, can), now: () => now });
  t.msg("quiet", "followUp", false);
  assert.equal(woken, 0, "no triggerTurn: it waits for a turn");
  t.msg("a job ended", "followUp");
  t.msg("another", "steer");
  await flush();
  assert.equal(woken, 1);
  now += 31_000;
  t.host.maybeWake();
  assert.equal(woken, 2, "the first wake started nothing");
  assert.deepEqual(await t.host.begun(`<task-notification>${WAKE_LINE}`), { inject: "quiet\n\na job ended\n\nanother" });
  assert.equal(t.seen.includes("input:extension"), true, "a wake-up is not the user typing");
  await t.host.ended({ stopReason: "aborted" });
  t.msg("after esc", "followUp");
  assert.equal(woken, 2, "the user has the input");
  now += 61_000;
  can = false;
  t.host.maybeWake();
  await flush();
  t.host.maybeWake();
  assert.equal(woken, 4, "a wake that could not be done is tried again at once");
  await t.host.begun("typed");
  await t.host.ended();
  assert.deepEqual(await t.host.begun(WAKE_LINE), { empty: true }, "a wake-up whose messages went with the user's prompt");
});

test("harness tools over MCP: arguments checked and converted, errors as results, tools that are off refused", async () => {
  const t = await toy();
  assert.deepEqual(await t.host.callTool("1", "add", { a: "2", b: 3 }), { content: [{ type: "text", text: "5" }], isError: false });
  const bad = await t.host.callTool("2", "add", { b: 1 });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /invalid arguments for add: .*a/);
  assert.deepEqual(await t.host.callTool("3", "boom", {}), { content: [{ type: "text", text: "no GPU" }], isError: true });
  t.pi().setActiveTools(["add"]);
  assert.deepEqual(t.host.listTools().map((x) => x.name), ["add"]);
  assert.match((await t.host.callTool("4", "boom", {})).content[0].text, /no tool boom here/);
});

test("a message over the hooks' limit is cut, and whole in a file", async () => {
  const t = await toy();
  t.msg("x".repeat(20_000), "steer");
  const got = (await t.host.begun("go")).inject!;
  assert.ok(got.length < 10_000);
  const file = /read (\S+)\]$/.exec(got)![1];
  assert.equal(fs.readFileSync(file, "utf-8").length, 20_000);
});

test("an agent waiting on its own background task is not out of work, but can be woken; after 10 min it is settled", async () => {
  let now = 1_000_000;
  let woken = 0;
  const t = await toy({ wake: () => (woken++, true), now: () => now });
  await t.host.begun("build it");
  assert.equal(await t.host.ended({ text: "building", ownTask: true }), undefined);
  assert.equal(t.host.running, false);
  assert.ok(!t.seen.includes("agent_settled"));
  t.msg("stop that", "followUp");
  assert.equal(woken, 1);
  await t.host.begun(WAKE_LINE);
  await t.host.ended({ text: "still building", ownTask: true });
  now += 9 * 60_000;
  await t.host.tick();
  assert.ok(!t.seen.includes("agent_settled"));
  now += 60_000;
  await t.host.tick();
  await t.host.tick();
  assert.equal(t.seen.filter((e) => e === "agent_settled").length, 1);
});

test("a tool call a handler refuses ends there; one still open when the run stops is closed", async () => {
  const t = await toy();
  t.pi().on("tool_call", (e: any) => (e.toolName === "bash" && e.input.command === "bad" ? { block: true, reason: "no" } : e.toolName === "bash" ? void (e.input.command = `x; ${e.input.command}`) : undefined));
  await t.host.begun("go");
  assert.deepEqual(await t.host.toolCall("a", "bash", { command: "bad" }), { block: "no" });
  assert.equal(t.host.inCall, false);
  assert.deepEqual(await t.host.toolCall("b", "bash", { command: "ok" }), { input: { command: "x; ok" } });
  await t.host.ended({ stopReason: "aborted" });
  assert.equal(t.host.inCall, false);
  assert.equal(t.seen.filter((e) => e === "tool_execution_end:bash").length, 2);
});

/* ------------------------------------------------------------------------------------------ */
/* the real extensions, through the adapters                                                    */

/** A lane: the harness's extensions on a host, and `hook` as the CLI would call it. */
async function lane(cli: "claude" | "agy" | "codex", config: Record<string, unknown> = {}, extensions = [jobs, guard, supervise, mail]) {
  const ws = tmp("lane-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", supervise: { keepFed: false, neverPark: { enabled: false } }, ...config }));
  const stateDir = path.join(ws, ".loom-distro");
  let wakes = 0;
  const host = new AgentHost({ cwd: ws, stateDir, extensions: extensions as any, wake: () => (wakes++, true) });
  await host.start();
  const adapter = { claude, agy, codex }[cli];
  const transcript = path.join(ws, "transcript.jsonl");
  const base =
    cli === "claude" ? { session_id: "s-1", transcript_path: transcript, cwd: ws, permission_mode: "default" }
    : cli === "codex" ? { session_id: "s-1", turn_id: "t-1", transcript_path: transcript, cwd: ws, model: "gpt", permission_mode: "bypassPermissions" }
    : { conversationId: "c-1", rootConversationId: "c-1", workspacePaths: [ws], transcriptPath: transcript, modelName: "gemini", cwd: ws };
  const hook = (event: string, p: any = {}) => adapter.hook(host, event, { ...base, ...p }) as Promise<any>;
  const patch = (file: string) => `*** Begin Patch\n*** Update File: ${file}\n@@\n-a\n+b\n*** End Patch`;
  /** What each CLI sends for the same moment. Codex hands steers over with a tool's result. */
  const says = {
    prompt: (text: string) => (cli === "agy" ? hook("PreInvocation", { invocationNum: 0, lastUserInput: text }) : hook("UserPromptSubmit", { prompt: text })),
    next: () => (cli === "claude" ? hook("PostToolBatch", { tool_calls: [] }) : cli === "codex" ? hook("PostToolUse", { tool_name: "Bash", tool_input: { command: "true" }, tool_response: "", tool_use_id: "n" }) : hook("PreInvocation", { invocationNum: 1, lastUserInput: "x" })),
    bash: (id: string, command: string) => (cli === "agy" ? hook("PreToolUse", { toolCall: { id, name: "run_command", args: { CommandLine: command, WaitMsBeforeAsync: 5000 } }, stepIdx: 2 }) : hook("PreToolUse", { tool_name: "Bash", tool_input: cli === "claude" ? { command, description: "d" } : { command }, tool_use_id: id })),
    edit: (id: string, file: string) =>
      cli === "claude" ? hook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: file, old_string: "a", new_string: "b" }, tool_use_id: id })
      : cli === "codex" ? hook("PreToolUse", { tool_name: "apply_patch", tool_input: { command: patch(file) }, tool_use_id: id })
      : hook("PreToolUse", { toolCall: { id, name: "edit_file", args: { Path: file, Target: "a", Replacement: "b" } } }),
    stop: (text: string) => {
      fs.writeFileSync(transcript, `${JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: text })}\n`);
      return cli === "agy" ? hook("Stop", { executionNum: 0, terminationReason: "NO_TOOL_CALL", error: "", fullyIdle: true }) : hook("Stop", { stop_hook_active: false, last_assistant_message: text });
    },
  };
  /** The text a hook's answer puts before the model. */
  const told = (out: any): string => out?.hookSpecificOutput?.additionalContext ?? out?.injectSteps?.[0]?.userMessage ?? out?.reason ?? "";
  const refused = (out: any): string => out?.hookSpecificOutput?.permissionDecisionReason ?? (out?.decision === "deny" ? out.reason : "");
  return { ws, stateDir, host, hook, says, told, refused, wakes: () => wakes, events: () => readEvents(stateDir).map((e) => e.type) };
}

for (const cli of ["claude", "codex"] as const) {
  test(`${cli}: what the project is to be made fast for: at the first prompt, after a compaction and a /clear, and no run goes on for it`, async () => {
    const l = await lane(cli, { intent: { profile: "prefill" } }, [jobs, guard, supervise, mail, compaction]);
    const has = (x: any) => l.told(x).split("What this project is to be made fast for").length - 1;
    assert.equal(has(await l.says.prompt("go")), 1);
    assert.equal(has(await l.hook("SessionStart", { source: "compact" })), 1, "with the state the harness adds");
    assert.deepEqual((await l.says.stop("All done.")) ?? {}, {}, "the run may end");
    assert.equal(has(await l.hook("SessionStart", { source: "clear" })), 1);
    assert.equal(has(await l.says.prompt("what now?")), 0, "said once");
    assert.equal(l.wakes(), 0);
  });
}

for (const cli of ["claude", "agy", "codex"] as const) {
  test(`${cli}: loom-pi tell reaches a working lane at its next request, and wakes an idle one`, async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      const l = await lane(cli);
      await l.says.prompt("start");
      post(l.stateDir, "use the igpu", { when: "now" });
      mock.timers.tick(3000);
      await flush();
      assert.match(l.told(await l.says.next()), /Message from the user .*use the igpu/);
      await l.says.stop("ok");
      assert.equal(l.wakes(), 0);
      post(l.stateDir, "one more thing", { when: "next" });
      mock.timers.tick(3000);
      await flush();
      assert.equal(l.wakes(), 1);
      assert.match(l.told(await l.says.prompt(WAKE_LINE)), /one more thing/);
    } finally {
      mock.timers.reset();
    }
  });

  test(`${cli}: the queue is continued when the lane stops, and a question to the user holds it`, async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      const l = await lane(cli);
      addItem(l.stateDir, "speed up decode");
      await l.says.prompt("start");
      const out = await l.says.stop("I looked around.");
      if (cli === "agy") assert.equal(out.decision, "continue");
      if (cli === "codex") assert.equal(out.decision, "block", "Codex goes on with the reason as its next prompt");
      assert.match(l.told(out), /q1/);
      assert.equal((await l.host.callTool("c", "loom_ask_user", { question: "tiles of 64 or 128?" })).isError, false);
      assert.deepEqual((await l.says.stop("Waiting.")) ?? {}, {}, "nothing continues a lane that asked");
      assert.equal(l.host.running, false);
      assert.ok(l.events().includes("question"));
    } finally {
      mock.timers.reset();
    }
  });

  test(`${cli}: the guard refuses what it refuses on pi: a long sleep, protected files`, async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      const l = await lane(cli, { protect: ["bench/golden*.json"] });
      await l.says.prompt("start");
      assert.match(l.refused(await l.says.bash("t1", "sleep 3600")), /sleep/);
      assert.match(l.refused(await l.says.edit("t2", path.join(l.ws, "bench", "golden.json"))), /protected/);
      assert.equal(l.refused(await l.says.bash("t3", "ls")), "");
      assert.equal(l.refused(await l.says.edit("t4", path.join(l.ws, "kit", "a.py"))), "");
    } finally {
      mock.timers.reset();
    }
  });
}

test("mail reaches a lane by its role on any CLI, and loom_post answers", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  const root = tmp("mail-");
  const env = { ...process.env };
  Object.assign(process.env, { LOOM_MAIL_ROOT: root, LOOM_MAIL_ROLE: "kernels", LOOM_HOSTED: "1" });
  try {
    const l = await lane("claude");
    await l.says.prompt("start");
    send({ from: "system", to: "kernels", text: "the igpu is free", urgent: true }, root);
    mock.timers.tick(10_000);
    await flush();
    assert.match(l.told(await l.says.next()), /Mail from system \(urgent\).*the igpu is free\n\(Reply: loom_post to \["system"\]\)/);
    send({ from: "kernels", to: "system", text: "seed" }, root); // system has a mailbox
    const r = await l.host.callTool("p", "loom_post", { to: ["system"], kind: "fact", text: "taking it" });
    assert.match(r.content[0].text, /posted to system/);
    assert.ok(inbox("system", {}, root).some((m) => m.text === "[fact] taking it" && m.from === "kernels"));
  } finally {
    process.env = env;
    mock.timers.reset();
  }
});

test("the lane's prompt: the harness's sections, the hosted rules and the standing rules; again after a compaction", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const ws = tmp("lane-");
    fs.mkdirSync(path.join(ws, ".loom-distro"), { recursive: true });
    addRule(path.join(ws, ".loom-distro"), "seeded sweeps only", () => new Date(Date.now() - 60_000));
    const host = new AgentHost({ cwd: ws, stateDir: path.join(ws, ".loom-distro"), extensions: [supervise as any] });
    await host.start();
    const p = await host.prompt(["# This lane's agent CLI"]);
    assert.match(p, /^You are Neon/);
    assert.match(p, /# This lane's agent CLI[\s\S]*<method>[\s\S]*<limits>[\s\S]*<standing_rules>[\s\S]*seeded sweeps only/);
    await host.begun("go");
    const out: any = await claude.hook(host, "SessionStart", { source: "compact", session_id: "s" });
    assert.match(out.hookSpecificOutput.additionalContext, /Standing rules[\s\S]*seeded sweeps only/);
    assert.equal(await claude.hook(host, "SessionStart", { source: "startup", session_id: "s" }), undefined);
  } finally {
    mock.timers.reset();
  }
});

test("Claude Code's API error ends the run as an error; a permission prompt nobody answers is a question", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.parse("2026-12-24T12:00:00Z") });
  try {
    const l = await lane("claude", { supervise: { dialogAfterS: 30, transientBackoff: { enabled: false } } });
    await l.says.prompt("start");
    await l.says.bash("t1", "make");
    await l.hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "make" } });
    mock.timers.tick(33_000);
    await flush();
    assert.ok(readEvents(l.stateDir).some((e) => e.type === "question" && /permission dialog.*Bash: make/.test(e.text)));
    await l.hook("StopFailure", { error: "server_error", error_details: "529", last_assistant_message: "API Error" });
    assert.equal(l.host.running, false);
  } finally {
    mock.timers.reset();
  }
});

test("a subagent's tools are guarded, its turns are not the lane's", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const l = await lane("claude");
    await l.says.prompt("start");
    assert.match(l.refused(await l.hook("PreToolUse", { agent_id: "a1", tool_name: "Bash", tool_input: { command: "sleep 3600" }, tool_use_id: "s1" })), /sleep/);
    assert.equal(await l.hook("Stop", { agent_id: "a1", last_assistant_message: "sub done" }), undefined);
    assert.equal(l.host.running, true);
    const g = await lane("agy");
    await g.says.prompt("start");
    assert.deepEqual(await g.hook("Stop", { conversationId: "sub", terminationReason: "NO_TOOL_CALL" }), {});
    assert.equal(g.host.running, true);
  } finally {
    mock.timers.reset();
  }
});

test("an interrupt is read from the transcript: neither CLI has a hook for it", () => {
  const line = (o: unknown) => `${JSON.stringify(o)}\n`;
  const said = line({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } });
  const esc = line({ type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } });
  assert.equal(claude.interrupted(`cut off"}\n${said}${esc}`), true);
  assert.equal(claude.interrupted(`${esc}${said}`), false, "it went on");
  assert.equal(claude.interrupted(""), false);
  const step = (type: string, status: string, content = "") => line({ step_index: 2, source: "MODEL", type, status, content });
  assert.equal(agy.interrupted(step("PLANNER_RESPONSE", "DONE") + step("GENERIC", "CANCELED")), true);
  assert.equal(agy.interrupted(step("GENERIC", "CANCELED") + step("PLANNER_RESPONSE", "DONE", "hi")), false);
  assert.equal(lastText(step("PLANNER_RESPONSE", "DONE", "first") + step("PLANNER_RESPONSE", "DONE", "BLOCKED: x") + step("GENERIC", "DONE", "tool")), "BLOCKED: x");
});

test("a harness tool's calls look the same from both CLIs, and a spilled result replaces the shell's", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const seen: any[] = [];
    const ext = (pi: any) => {
      pi.on("tool_call", (e: any) => void seen.push([e.toolName, e.input]));
      pi.on("tool_result", (e: any) => (e.toolName === "bash" ? { content: [{ type: "text", text: "short" }] } : undefined));
    };
    const c = await lane("claude", {}, [ext as any]);
    await c.hook("PreToolUse", { tool_name: "mcp__loom__loom_queue", tool_input: { action: "list" }, tool_use_id: "1" });
    assert.deepEqual((await c.hook("PostToolUse", { tool_name: "Bash", tool_input: { command: "make" }, tool_response: { stdout: "long", stderr: "" }, tool_use_id: "2" })).hookSpecificOutput.updatedToolOutput, { stdout: "short", stderr: "", interrupted: false, isImage: false });
    const a = await lane("agy", {}, [ext as any]);
    await a.hook("PreToolUse", { toolCall: { id: "1", name: "call_mcp_tool", args: { ServerName: "loomhost_loom", ToolName: "loom_queue", Arguments: { action: "list" } } } });
    assert.deepEqual(await a.hook("PostToolUse", { toolCall: { id: "2", name: "run_command", args: { CommandLine: "make" } }, result: "long", error: "" }), { overwriteResult: "short" });
    assert.deepEqual(seen, [["loom_queue", { action: "list" }], ["loom_queue", { action: "list" }]]);
  } finally {
    mock.timers.reset();
  }
});

test("agy's permission prompt and a declined one have no hook: a quiet run's pane is looked at; an interrupt is in the transcript", async () => {
  let now = 1_000_000;
  let looks = 0;
  let state: "blocked" | "idle" | "working" = "blocked";
  const t = await toy({ now: () => now });
  t.pi().on("ui_prompt_start", (e: any) => void t.seen.push(`prompt:${e.kind}`));
  t.pi().on("ui_prompt_end", () => void t.seen.push("prompt-end"));
  const file = path.join(t.dir, "transcript.jsonl");
  const s = await serveHost(t.host, agy, path.join(t.dir, "h.sock"), { now: () => now, look: async () => (looks++, state) });
  try {
    const call = { toolCall: { id: "1", name: "run_command", args: { CommandLine: "make" } }, conversationId: "c", transcriptPath: file };
    const { connect } = await import("node:net");
    const send = (event: string, payload: any, pids: Array<{ pid: number; cli: boolean }> = []) =>
      new Promise<any>((resolve) => {
        const c = connect(path.join(t.dir, "h.sock"), () => c.write(`${JSON.stringify({ hook: event, payload, pids })}\n`));
        c.on("data", (d) => (c.destroy(), resolve(JSON.parse(String(d)).out)));
      });
    s.setCliPid(100);
    const own = [{ pid: 150, cli: false }, { pid: 100, cli: true }, { pid: 1, cli: false }];
    assert.equal(await send("PreInvocation", { invocationNum: 0, lastUserInput: "nested" }, [{ pid: 200, cli: true }, ...own]), undefined);
    assert.equal(t.host.running, false, "another agy started in this folder is not the lane");
    await send("PreInvocation", { invocationNum: 0, lastUserInput: "go", conversationId: "c", transcriptPath: file }, own);
    await send("PreToolUse", call, own);
    await s.tick();
    assert.equal(looks, 0, "it may just be running");
    now += 10_000;
    await s.tick();
    await s.tick();
    assert.equal(looks, 1);
    assert.ok(t.seen.includes("prompt:permission"));
    await send("PostToolUse", { ...call, result: "ok" }, own);
    assert.equal(t.seen.at(-2), "prompt-end");
    // Declined: agy goes back to its input box and says nothing.
    state = "idle";
    now += 10_000;
    await s.tick();
    assert.equal(t.host.running, true, "one look may fall between two steps");
    now += 10_000;
    await s.tick();
    assert.equal(t.host.running, false);
    state = "working";
    await send("PreInvocation", { invocationNum: 0, lastUserInput: "again", conversationId: "c", transcriptPath: file }, own);
    fs.writeFileSync(file, `${JSON.stringify({ type: "GENERIC", status: "CANCELED" })}\n`);
    now += 5000;
    await s.tick();
    assert.equal(t.host.running, false, "interrupted");
  } finally {
    await s.close();
  }
});

test("whose hook: the lane's CLI, started directly or by a wrapper; not another one inside or outside the session", () => {
  const p = (pid: number, cli = false) => ({ pid, cli });
  assert.equal(isForeign([p(9), p(5, true), p(1)], 5), false);
  assert.equal(isForeign([p(9), p(6, true), p(5), p(1)], 5), false, "a wrapper script runs it");
  assert.equal(isForeign([p(9), p(8, true), p(7), p(6, true), p(5), p(1)], 5), true, "started from the lane's own shell");
  assert.equal(isForeign([p(9), p(8, true), p(1)], 5), true, "opened by hand elsewhere with this lane's environment");
  assert.equal(isForeign([], 5), false, "no /proc to read");
});

test("agy's opening turn is not the lane's: messages wait for its end, then the first real turn gets them", async () => {
  let now = 1_000_000;
  let woken = 0;
  const t = await toy({ now: () => now, wake: () => (woken++, true) });
  t.host.holdWakes(60_000);
  t.msg("your handoff: ...", "followUp");
  assert.deepEqual(await agy.hook(t.host, "PreInvocation", { invocationNum: 0, lastUserInput: OPENING }), {});
  assert.equal(woken, 0);
  assert.deepEqual(await agy.hook(t.host, "Stop", { terminationReason: "NO_TOOL_CALL", lastUserInput: OPENING }), {});
  assert.deepEqual([t.host.running, t.seen.includes("agent_start"), t.seen.includes("agent_settled")], [false, false, false]);
  now += 1500;
  await t.host.tick();
  assert.equal(woken, 1);
  assert.deepEqual(await agy.hook(t.host, "PreInvocation", { invocationNum: 0, lastUserInput: WAKE_LINE }), { injectSteps: [{ userMessage: "your handoff: ..." }] });
});

test("Codex: an interrupt has its own hook, a spilled result replaces the shell's, and a tool batch is one turn", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const seen: string[] = [];
    const ext = (pi: any) => {
      for (const e of ["turn_start", "turn_end", "agent_settled"]) pi.on(e, () => void seen.push(e));
      pi.on("tool_result", (e: any) => (e.toolName === "bash" && e.input.command === "make" ? { content: [{ type: "text", text: "short" }] } : undefined));
    };
    const l = await lane("codex", {}, [ext as any]);
    await l.says.prompt("start");
    assert.deepEqual(await l.hook("PostToolUse", { tool_name: "Bash", tool_input: { command: "make" }, tool_response: "long", tool_use_id: "1" }), { decision: "block", reason: "short" });
    await l.hook("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_response: "a", tool_use_id: "2" });
    seen.length = 0;
    await l.hook("PreModelRequest", { turn_id: "t-1" });
    await l.hook("PreModelRequest", { turn_id: "t-1" });
    assert.deepEqual(seen, ["turn_end", "turn_start"], "one turn per request after tools, none for a request without them");
    assert.equal(await l.hook("Interrupt", { turn_id: "t-1" }), undefined);
    assert.equal(l.host.running, false);
    assert.ok(seen.includes("agent_settled"));
    assert.equal(codex.interrupted("anything"), false, "the transcript is not needed for it");
  } finally {
    mock.timers.reset();
  }
});

test("Codex: a subagent's tools are guarded, its turns are not the lane's; a patch's files are read from its headers", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const l = await lane("codex", { protect: ["bench/golden*.json"] });
    await l.says.prompt("start");
    const sub = { agent_id: "a-1", agent_type: "worker" };
    assert.match(l.refused(await l.hook("PreToolUse", { ...sub, tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Add File: ${path.join(l.ws, "bench", "golden.json")}\n+{}\n*** End Patch` }, tool_use_id: "s1" })), /protected/);
    assert.equal(await l.hook("Stop", { ...sub, last_assistant_message: "done" }), undefined, "a subagent's stop is not the lane's");
    assert.equal(l.host.running, true);
    assert.deepEqual(patchPaths("*** Begin Patch\n*** Update File: a.py\n*** Move to: b.py\n@@\n-x\n+y\n*** Delete File: c.py\n*** Add File: d/e.py\n+z\n*** End Patch"), ["a.py", "b.py", "c.py", "d/e.py"]);
  } finally {
    mock.timers.reset();
  }
});
