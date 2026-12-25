// A stand-in for Claude Code in test/host-e2e.test.ts: it takes a lane's arguments, starts the MCP server from
// --mcp-config, runs the hooks from --settings through sh as Claude Code does, and plays one scenario, writing each step
// to $FAKE_LOG as a JSON line. An asyncRewake hook that exits 2 starts a turn with its stderr as the prompt.
import { spawn } from "node:child_process";
import * as fs from "node:fs";

const argv = process.argv.slice(2);
const opt = (f) => argv[argv.indexOf(f) + 1];
const log = (step, data) => fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ step, data })}\n`);
const { hooks } = JSON.parse(fs.readFileSync(opt("--settings"), "utf-8"));
const base = { session_id: "fake-session", transcript_path: "/nonexistent", cwd: process.cwd() };

function sh(h, payload) {
  return new Promise((resolve) => {
    const c = spawn("sh", ["-c", h.command], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => resolve({ code, out, err }));
    c.stdin.end(JSON.stringify(payload));
  });
}
let woken;
const rearm = () => (woken = Promise.withResolvers());
rearm();
/** Run an event's hooks; the JSON the synchronous ones print. */
async function fire(event, payload = {}) {
  let answer;
  for (const h of hooks[event]?.[0].hooks ?? []) {
    const r = sh(h, { ...base, hook_event_name: event, ...payload });
    if (h.asyncRewake) void r.then((x) => x.code === 2 && woken.resolve(x.err.trim()));
    else {
      const { out, err } = await r;
      if (err) log("hook-stderr", err);
      if (out.trim()) answer = JSON.parse(out);
    }
  }
  return answer;
}

const server = JSON.parse(fs.readFileSync(opt("--mcp-config"), "utf-8")).mcpServers.loom;
const mcp = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "inherit"] });
const replies = new Map();
let buf = "";
mcp.stdout.on("data", (d) => {
  buf += d;
  for (let nl; (nl = buf.indexOf("\n")) >= 0; buf = buf.slice(nl + 1)) {
    const m = JSON.parse(buf.slice(0, nl));
    if (m.id === undefined) log("notification", m.method);
    else replies.get(m.id)(m.result ?? m.error);
  }
});
let seq = 0;
const rpc = (method, params) => new Promise((resolve) => (replies.set(++seq, resolve), mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: seq, method, params })}\n`)));

log("args", argv);
log("prompt", fs.readFileSync(opt("--append-system-prompt-file"), "utf-8"));
await fire("SessionStart", { source: "startup" });
await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
log("tools", (await rpc("tools/list", {})).tools.map((t) => t.name));
// The user's prompt, one harness tool, then the end of the turn.
await fire("UserPromptSubmit", { prompt: "start" });
log("queue", (await rpc("tools/call", { name: "loom_queue", arguments: { action: "list" } })).content[0].text);
await fire("PostToolBatch");
log("stop", (await fire("Stop", { last_assistant_message: "Nothing to do." })) ?? null);
// Idle: only the waiting hook can start a turn now.
log("woken", await woken.promise);
rearm();
log("told", (await fire("UserPromptSubmit", { prompt: "<task-notification>[loom] The harness has messages for you: they are in this turn's context." })).hookSpecificOutput.additionalContext);
await fire("Stop", { last_assistant_message: "Done." });
// A reload: the host comes back on the same socket, and the waiter with it.
log("idle", null);
log("woken", await woken.promise);
log("told", (await fire("UserPromptSubmit", { prompt: "[loom] The harness has messages for you: they are in this turn's context." })).hookSpecificOutput.additionalContext);
log("again", (await rpc("tools/call", { name: "loom_queue", arguments: { action: "list" } })).content[0].text);
mcp.stdin.end();
process.exit(7);
