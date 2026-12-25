// A lane on another CLI end to end: `loom-pi DIR --cli claude` with a stand-in for Claude Code
// (test/fixtures/agentcli/fake-claude.mjs). Real processes: the launcher, the agent host with every extension, the hook
// and MCP clients, the idle waiter. No model, no network; each step waits for the one before it, never for a time.
//
//   node --test test/host-e2e.test.ts

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { requestReload } from "../lib/supervise.ts";
import { readEvents } from "../lib/events.ts";
import { post } from "../lib/inbox.ts";
import { tmp } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

function setup(config: Record<string, unknown> = {}) {
  const d = tmp("lane-e2e-");
  const ws = path.join(d, "ws");
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", supervise: { keepFed: false, neverPark: { enabled: false } }, agents: { cli: "claude", claude: { model: "haiku", effort: "low", args: ["--dangerously-skip-permissions"] } }, ...config }));
  const log = path.join(d, "log.jsonl");
  fs.writeFileSync(log, "");
  const env: Record<string, string> = { ...(process.env as Record<string, string>), HOME: path.join(d, "home"), XDG_RUNTIME_DIR: path.join(d, "run"), LOOM_CLAUDE_BIN: path.join(ROOT, "test", "fixtures", "agentcli", "claude"), FAKE_LOG: log, LOOM_MAIL_ROOT: path.join(d, "mail"), LOOM_DISTRO_TEST: "1" };
  for (const k of ["LOOM_MAIL_ROLE", "HERDR_ENV", "HERDR_PANE_ID", "TMUX_PANE"]) delete env[k];
  return { d, ws, log, env, stateDir: path.join(ws, ".loom-distro") };
}

test("a lane on Claude Code: its tools, the prompt, a message to the idle agent, a reload, and the CLI's exit code", { timeout: 120_000 }, async () => {
  const s = setup();
  const lane = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts", "launch.mjs"), s.ws, "--", "start"], { cwd: s.d, env: s.env, stdio: ["ignore", "inherit", "inherit"] });
  const ended = new Promise<number | null>((r) => lane.on("exit", (c) => r(c)));
  const steps = () => fs.readFileSync(s.log, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  /** The nth entry of a step, once the CLI got there. */
  const step = async (name: string, n = 0): Promise<any> => {
    for (;;) {
      const got = steps().filter((x) => x.step === name);
      if (got.length > n) return got[n].data;
      if (lane.exitCode !== null) throw new Error(`the lane ended before ${name}: ${JSON.stringify(steps())}\n${fs.readFileSync(path.join(s.stateDir, "host", "host.log"), "utf-8")}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  try {
    const args = await step("args");
    assert.deepEqual(args.slice(-6), ["--model", "haiku", "--effort", "low", "--dangerously-skip-permissions", "start"]);
    assert.match(await step("prompt"), /You are Neon[\s\S]*Loom optimization rules[\s\S]*This lane's agent CLI/);
    const tools = await step("tools");
    for (const t of ["loom_try", "loom_note", "job_start", "loom_queue", "loom_post", "loom_status"]) assert.ok(tools.includes(t), t);
    assert.ok(!tools.includes("loom_submit"), "no recipes: hidden, as on pi");
    assert.equal(await step("queue"), "the queue is empty");
    assert.equal(await step("stop"), null);
    post(s.stateDir, "try tiles of 128", { when: "next" });
    assert.match(await step("woken"), /^\[loom\] /);
    assert.match(await step("told"), /Message from the user .*try tiles of 128/);
    await step("idle");
    requestReload(s.stateDir, new Date(), { now: true });
    while (!readEvents(s.stateDir).some((e) => e.type === "reloaded")) await new Promise((r) => setTimeout(r, 50));
    post(s.stateDir, "after the reload", { when: "next" });
    assert.match(await step("told", 1), /after the reload/);
    assert.equal(await step("again"), "the queue is empty", "the MCP client found the new host");
    assert.equal(await ended, 7, "the CLI's exit code is the lane's");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.stateDir, "host", "session.json"), "utf-8")), { cli: "claude", id: "fake-session" });
    assert.deepEqual(fs.readdirSync(path.join(s.d, "run", "loom-host")), [], "the socket is gone");
  } finally {
    lane.kill("SIGKILL");
  }
});

test("without a lane's host the clients do nothing: a CLI opened by hand in a lane's folder works as if they were not there", () => {
  const client = path.join(ROOT, "scripts", "host-client.mjs");
  const env = { ...process.env, LOOM_HOST_SOCKET: "" };
  const run = (args: string[], input: string) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", client, ...args], { input, env, encoding: "utf-8" });
  assert.equal(run(["hook", "claude", "PreToolUse"], "{}"), "");
  assert.equal(run(["hook", "agy", "PreToolUse"], "{}"), "{}\n");
  assert.equal(run(["wait"], "{}"), "");
  const out = run(["mcp"], `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "x" } })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  assert.deepEqual(out.trim().split("\n").map((l) => JSON.parse(l).result.tools), [undefined, []]);
});
