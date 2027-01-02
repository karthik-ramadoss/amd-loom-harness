// One-shot runs on Claude Code, agy and Codex (lib/host/oneshot.ts, lib/companion.ts execute): their commands, when they
// get a host of their own, and that host holding them to their tools and the guard. No CLI, no model: the host is the
// real agent-host.mjs in one-shot mode, driven by the hook client as the CLIs would.
//
//   node --test test/oneshot.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { execute, isOneShot, prepare, resolveCompanions } from "../lib/companion.ts";
import { resolveConfig } from "../lib/config.ts";
import { type Runner, defaultRunner } from "../lib/exec.ts";
import { ONE_SHOT_MARK, allowedTools, needsHost, oneShotCommand, startOneShotHost } from "../lib/host/oneshot.ts";
import { Ledger } from "../lib/ledger.ts";
import { tmp } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const base = { bin: "/bin/x", model: "m", cwd: "/w", briefFile: "/w/.loom-distro/companion/a.brief.md", outFile: "/w/.loom-distro/companion/a.last.md", root: ROOT, node: "/usr/bin/node" };

test("which one-shots get a host: agy always, Claude Code and Codex only when they edit or run commands", () => {
  assert.equal(needsHost("agy", ["read"]), true);
  assert.equal(needsHost("codex", ["read", "grep"]), false);
  assert.equal(needsHost("codex", ["read", "bash"]), true);
  assert.equal(needsHost("claude", ["Read", "Grep", "Glob"]), false);
  assert.equal(needsHost("claude", ["Read", "Edit"]), true);
  assert.equal(isOneShot({ kind: "claude", tools: ["read"] }), false, "a read-only claude companion runs as before");
  assert.equal(isOneShot({ kind: "claude", tools: ["read", "edit", "bash"] }), false, "and so does any without a preset: its permissions stay the user's own");
  assert.equal(isOneShot({ kind: "claude", tools: ["read", "edit"], run: {} as any }), true);
  assert.equal(isOneShot({ kind: "pi", tools: ["edit"] }), false);
  assert.equal(isOneShot({ kind: "codex", tools: ["read"] }), true);
  assert.deepEqual(allowedTools("codex", ["Read", "Edit", "Bash"]), ["read", "edit", "bash", "apply_patch"], "Codex edits with patches (found live)");
  assert.deepEqual(allowedTools("codex", ["read"]), ["read"]);
  assert.deepEqual(allowedTools("agy", ["read"]), ["read", "update_steps"]);
});

test("Codex: exec with the brief on stdin and its last message in a file; read-only in its sandbox, else its host and guard", () => {
  const ro = oneShotCommand({ ...base, cli: "codex", effort: "high", args: ["--profile", "gw"], role: "You review.", tools: ["read"] });
  assert.deepEqual(ro.args.slice(0, 3), ["exec", "--profile", "gw"]);
  assert.ok(ro.stdin && ro.outFile === base.outFile);
  assert.deepEqual(ro.args.slice(-6), ["--skip-git-repo-check", "--cd", "/w", "--output-last-message", base.outFile, "-"]);
  assert.ok(ro.args.includes('model_reasoning_effort="high"') && ro.args.includes('developer_instructions="You review."'));
  assert.deepEqual(ro.args.slice(ro.args.indexOf("--sandbox"), ro.args.indexOf("--sandbox") + 2), ["--sandbox", "read-only"]);
  assert.deepEqual(ro.env, {});
  const rw = oneShotCommand({ ...base, cli: "codex", tools: ["read", "edit", "bash"], socket: "/run/s.sock" });
  assert.ok(!rw.args.includes("--sandbox"));
  assert.ok(rw.args.includes("--dangerously-bypass-hook-trust") && rw.args.includes("--dangerously-bypass-approvals-and-sandbox"), "the host's guard instead of the sandbox");
  assert.ok(rw.args.some((a) => a.startsWith("mcp_servers.loom=") && a.includes('LOOM_HOST_SOCKET="/run/s.sock"')));
  assert.deepEqual(rw.env, { LOOM_HOST_SOCKET: "/run/s.sock" });
});

test("Claude Code: an editing one-shot gets the host's hooks and tools; a read-only one only its tools", () => {
  const ro = oneShotCommand({ ...base, cli: "claude", tools: ["read", "grep", "find", "ls"] });
  assert.deepEqual(ro.args.slice(ro.args.indexOf("--tools"), ro.args.indexOf("--tools") + 2), ["--tools", "Read,Grep,Glob"]);
  assert.ok(!ro.args.includes("--settings"));
  const rw = oneShotCommand({ ...base, cli: "claude", effort: "max", tools: ["read", "edit", "write", "bash"], socket: "/run/s.sock", args: ["--fallback-model", "x"] });
  const settings = JSON.parse(rw.args[rw.args.indexOf("--settings") + 1]);
  assert.deepEqual(Object.keys(settings.hooks).sort(), ["PostToolUse", "PostToolUseFailure", "PreToolUse", "Stop", "UserPromptSubmit"]);
  assert.ok(rw.args.includes("--dangerously-skip-permissions") && rw.args.includes("--allowedTools"));
  assert.equal(JSON.parse(rw.args[rw.args.indexOf("--mcp-config") + 1]).mcpServers.loom.args.at(-1), "mcp");
  assert.deepEqual(rw.args.slice(-2), ["--fallback-model", "x"]);
});

test("agy: told where its brief is, marked as a one-shot, the folder's plugin reused or its core written", () => {
  const ws = tmp("1s-agy-");
  const o = { ...base, cli: "agy" as const, cwd: ws, tools: ["read"], socket: "/run/s.sock", role: "You implement one change.", agySettings: { trustedWorkspaces: ["/t"], permissions: { allow: ["command(ls)"] } } };
  assert.throws(() => oneShotCommand({ ...o, socket: undefined }), /needs its host/);
  const a = oneShotCommand(o);
  assert.equal(a.stdin, false);
  const task = a.args[a.args.indexOf("-p") + 1];
  assert.ok(task.startsWith(`${ONE_SHOT_MARK} You implement one change.`));
  assert.match(task, new RegExp(`Your task is in ${base.briefFile}`));
  assert.deepEqual(JSON.parse(a.args[a.args.indexOf("--settings") + 1]), { trustedWorkspaces: ["/t", ws], permissions: { allow: ["command(ls)", "mcp(loomhost_loom/*)"] } });
  assert.deepEqual(Object.keys(a.files).map((f) => path.relative(ws, f)).sort(), [".agents/plugins/loomhost/hooks.json", ".agents/plugins/loomhost/mcp_config.json", ".agents/plugins/loomhost/plugin.json"]);
  fs.mkdirSync(path.join(ws, ".agents", "plugins", "loomhost"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agents", "plugins", "loomhost", "hooks.json"), "{}");
  assert.deepEqual(oneShotCommand(o).files, {}, "a lane's plugin in the folder serves as it is");
});

function world(companions: Record<string, any>) {
  const ws = tmp("1s-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  const cfg = resolveConfig({ workspace: ws, piModel: "gw/x", companions }, { cwd: ws });
  return { ws, cfg, ledger: new Ledger(cfg.ledgerPath) };
}

test("execute: a Codex one-shot's answer is its last message; an editing one runs beside its host, stopped after", async () => {
  const { cfg, ledger } = world({ reviewer: { kind: "codex", model: "gpt-x", effort: "high", args: ["--profile", "gw"] }, implementer: { kind: "codex", model: "gpt-y" } });
  const calls: Array<{ args: string[]; input?: string; env?: any }> = [];
  const run: Runner = async (_cmd, args, o: any) => {
    calls.push({ args, input: o?.input, env: o?.env });
    const out = args[args.indexOf("--output-last-message") + 1];
    fs.writeFileSync(out, "FINAL ANSWER");
    return { code: 0, stdout: "transcript ... FINAL ANSWER", stderr: "", timedOut: false };
  };
  const c = resolveCompanions(cfg);
  const prep = await prepare(defaultRunner, cfg, ledger, c.reviewer, { name: "reviewer", question: "Is the tiling right?" });
  let started = 0;
  const startHost = async () => (started++, { socket: "/run/x.sock", stop: async () => void (started += 10) });
  const r = await execute(run, cfg, prep, Date.now, { startHost });
  assert.equal(r.answer, "FINAL ANSWER");
  assert.equal(started, 0, "a read-only run needs no host");
  assert.match(calls[0].input ?? "", /Is the tiling right\?/);
  const impl = await prepare(defaultRunner, cfg, ledger, c.implementer, { name: "implementer", question: "Make tiles 64 wide." });
  await execute(run, cfg, impl, Date.now, { startHost });
  assert.equal(started, 11, "started, then stopped");
  assert.equal(calls[1].env.LOOM_HOST_SOCKET, "/run/x.sock");
});

test("a one-shot's host refuses tools the run lacks and guards protected files, as the same run on pi", async () => {
  const ws = tmp("1s-host-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", protect: ["golden.json"], supervise: { keepFed: false } }));
  const cfg = resolveConfig({ workspace: ".", protect: ["golden.json"] }, { cwd: ws });
  const guard = path.join(ROOT, "extensions", "loom-guard.ts");
  const host = await startOneShotHost({ root: ROOT, workspace: ws, stateDir: cfg.stateDir, cli: "codex", id: "t1", extensions: [guard], allow: ["read", "edit"], env: { ...process.env, XDG_RUNTIME_DIR: ws } });
  try {
    const hook = (payload: any) => {
      const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts", "host-client.mjs"), "hook", "codex", "PreToolUse"], { input: JSON.stringify({ session_id: "s", cwd: ws, hook_event_name: "PreToolUse", ...payload }), env: { ...process.env, LOOM_HOST_SOCKET: host.socket }, encoding: "utf-8" });
      return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput?.permissionDecisionReason ?? "" : "";
    };
    assert.match(hook({ tool_name: "Bash", tool_input: { command: "rm -rf build" }, tool_use_id: "1" }), /this run has no bash tool/);
    assert.match(hook({ tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Update File: ${path.join(ws, "golden.json")}\n@@\n-1\n+2\n*** End Patch` }, tool_use_id: "2" }), /protected/);
    assert.equal(hook({ tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Update File: ${path.join(ws, "kit.py")}\n@@\n-1\n+2\n*** End Patch` }, tool_use_id: "3" }), "");
    assert.ok(!fs.existsSync(path.join(cfg.stateDir, "host", "session.json")), "a one-shot is not the lane's session");
  } finally {
    await host.stop();
  }
  assert.ok(!fs.existsSync(host.socket));
});
