/**
 * One-shot runs on Claude Code, agy and Codex (lib/companion.ts: the implementer, the reviewer, the designer ...): the
 * CLI's print mode, beside an agent host of the run's own when it needs one. That host loads only the run's extensions
 * (the implementer's guard, spill, edit tools and wrap-up, as pi loads them with -e) and refuses any of the CLI's tools
 * the run was not given, so a run on these CLIs is held to what the same run on pi is.
 *
 * Which runs need a host: agy's always (its print mode takes no list of tools); Claude Code's and Codex's when the run
 * may change files or run commands (their own read-only modes hold otherwise: --tools, --sandbox read-only).
 *
 * agy reads the plugin and rules of the folder it runs in, a lane's too (checked 1.6.4: neither a session setting nor
 * --add-dir keeps them out). Its hooks reach the host that the process's own LOOM_HOST_SOCKET names, so the lane's plugin
 * serves a one-shot as well; the lane's rules say that a task marked ONE_SHOT_MARK is not the lane's (agent-host.mjs).
 * agy's print mode takes no prompt on stdin: it is told where the brief is and reads it.
 */

import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { AGY_SERVER } from "./agy.ts";
import { SERVER } from "./adapter.ts";
import { agyPluginCore, claudeHooks, codexOverrides, hostSocket, toml } from "./launch.ts";

/** How a one-shot's task begins, so that a lane's rules in the same folder (agy) can tell it is not the lane. */
export const ONE_SHOT_MARK = "[loom one-shot]";

/** The first of an agy lane's rules: whose they are. */
export const ONE_SHOT_SCOPE = `These are the rules of this folder's Loom lane session. A one-shot run in this folder, whose task begins with ${ONE_SHOT_MARK}, is not the lane: it does its own task and ignores these rules.`;

export type OneShotCli = "claude" | "agy" | "codex";

/** pi's names of a run's tools from Claude Code's, which the companions' config may use. */
const PI_NAMES: Record<string, string> = { Read: "read", Grep: "grep", Glob: "find", Edit: "edit", Write: "write", Bash: "bash" };
const CLAUDE_NAMES: Record<string, string | undefined> = { read: "Read", grep: "Grep", find: "Glob", ls: undefined, edit: "Edit", write: "Write", bash: "Bash" };
/** Tools that change files or run commands. */
const ACTING = new Set(["edit", "write", "bash", "apply_patch"]);

export const piTools = (tools: string[] | undefined): string[] => [...new Set((tools ?? []).map((t) => PI_NAMES[t] ?? t))];

/**
 * The CLI's own tools a run may use, by pi's names, for its host: its tools, Codex's apply_patch where it may edit,
 * and agy's plan of steps (update_steps, which only draws its progress).
 */
export function allowedTools(cli: OneShotCli, tools: string[] | undefined): string[] {
  const t = piTools(tools);
  return [...t, ...(cli === "codex" && (t.includes("edit") || t.includes("write")) ? ["apply_patch"] : []), ...(cli === "agy" ? ["update_steps"] : [])];
}

/** Whether a one-shot on this CLI needs a host of its own (see the top of this file). */
export function needsHost(cli: OneShotCli, tools: string[] | undefined): boolean {
  return cli === "agy" || piTools(tools).some((t) => ACTING.has(t));
}

export interface OneShotInput {
  cli: OneShotCli;
  /** The CLI or a wrapper that runs it. */
  bin: string;
  model: string;
  effort?: string;
  /** The route's own arguments (a Codex profile, a Claude setting). */
  args?: string[];
  role?: string;
  /** The run's tools, by pi's or Claude Code's names. */
  tools?: string[];
  cwd: string;
  /** The brief, already on disk: agy reads it from there, the others get it on stdin. */
  briefFile: string;
  /** Where Codex writes its last message. */
  outFile: string;
  root: string;
  /** The run's host, when it has one (needsHost). */
  socket?: string;
  /** Claude Code answers in JSON with its use (a routed run, lib/routing/slots.ts). */
  json?: boolean;
  /** agy's settings.json, parsed: its trusted folders and permissions go into the session's. */
  agySettings?: any;
  node?: string;
}

export interface OneShotSpec {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  /** The brief goes on stdin. */
  stdin: boolean;
  /** The answer is this file, not stdout (Codex: its transcript goes to stdout). */
  outFile?: string;
  /** Files to write before the start (agy's plugin when the folder has none). */
  files: Record<string, string>;
}

/** The command of a one-shot. Pure. */
export function oneShotCommand(o: OneShotInput): OneShotSpec {
  const node = o.node ?? process.execPath;
  const own = o.args ?? [];
  const env: Record<string, string> = o.socket ? { LOOM_HOST_SOCKET: o.socket } : {};
  const tools = piTools(o.tools);
  if (o.cli === "claude") {
    const hosted = o.socket
      ? ["--mcp-config", JSON.stringify({ mcpServers: { [SERVER]: { command: node, args: ["--disable-warning=ExperimentalWarning", path.join(o.root, "scripts", "host-client.mjs"), "mcp"] } } }), "--allowedTools", `mcp__${SERVER}`, "--settings", JSON.stringify({ hooks: claudeHooks(o.root, node, ["UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop"]) }), "--dangerously-skip-permissions"]
      : [];
    const mapped = [...new Set(tools.map((t) => (t in CLAUDE_NAMES ? CLAUDE_NAMES[t] : t)).filter((t): t is string => !!t))];
    return {
      cmd: o.bin,
      args: ["-p", "--model", o.model, ...(o.effort ? ["--effort", o.effort] : []), "--no-session-persistence", "--tools", mapped.join(","), "--output-format", o.json ? "json" : "text", ...(o.role ? ["--append-system-prompt", o.role] : []), ...hosted, ...own],
      env,
      stdin: true,
      files: {},
    };
  }
  if (o.cli === "codex") {
    const hosted = o.socket ? [...codexOverrides(o.root, node, o.socket), "--dangerously-bypass-approvals-and-sandbox"] : ["--sandbox", "read-only"];
    return {
      cmd: o.bin,
      args: ["exec", ...own, "--model", o.model, ...(o.effort ? ["-c", `model_reasoning_effort="${o.effort}"`] : []), ...(o.role ? ["-c", `developer_instructions=${toml(o.role)}`] : []), ...hosted, "--skip-git-repo-check", "--cd", o.cwd, "--output-last-message", o.outFile, "-"],
      env,
      stdin: true,
      outFile: o.outFile,
      files: {},
    };
  }
  if (!o.socket) throw new Error("a one-shot on agy needs its host: agy takes no list of tools");
  const s = o.agySettings ?? {};
  const settings = {
    trustedWorkspaces: [...new Set([...(s.trustedWorkspaces ?? []), o.cwd])],
    permissions: { ...(s.permissions ?? {}), allow: [...new Set([...(s.permissions?.allow ?? []), `mcp(${AGY_SERVER}/*)`])] },
  };
  const task = [`${ONE_SHOT_MARK} ${o.role ?? ""}`.trim(), `Your task is in ${o.briefFile}: read all of it first, then do it. Your last message is your answer.`].join("\n\n");
  // The plugin a lane on agy already has in this folder serves as it is; without one, its core is written.
  const core = agyPluginCore(o.cwd, o.root, node);
  const files = Object.keys(core).some((f) => fs.existsSync(f)) ? {} : core;
  // Tools the run lacks are refused by its host, so agy's own prompts would only stop it.
  return { cmd: o.bin, args: ["--no-server", "--settings", JSON.stringify(settings), "--output-format", "text", "--model", o.model, ...(o.effort ? ["--effort", o.effort] : []), "--dangerously-skip-permissions", ...own, "-p", task], env, stdin: false, files };
}

export interface OneShotHost {
  socket: string;
  stop: () => Promise<void>;
}

/**
 * Start a one-shot's host (scripts/agent-host.mjs in one-shot mode) and wait until it serves: only `extensions`, the
 * CLI's own tools limited to `allow`, no wake through a pane. Its log is STATE/host/oneshot-ID.log.
 */
export function startOneShotHost(o: { root: string; workspace: string; stateDir: string; cli: OneShotCli; id: string; extensions: string[]; allow: string[]; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<OneShotHost> {
  const env = o.env ?? process.env;
  const socket = hostSocket(o.stateDir, env, `1s-${o.id.slice(0, 10)}`);
  const log = path.join(o.stateDir, "host", `oneshot-${o.id}.log`);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const fd = fs.openSync(log, "a");
  const child: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(o.root, "scripts", "agent-host.mjs"), o.workspace, o.cli, socket, path.join(o.stateDir, "host", `oneshot-${o.id}.prompt.md`)], {
    cwd: o.workspace,
    env: { ...env, LOOM_HOSTED: "1", LOOM_HOST_ONESHOT: JSON.stringify({ extensions: o.extensions, allow: allowedTools(o.cli, o.allow) }) },
    stdio: ["ignore", fd, fd, "ipc"],
  });
  fs.closeSync(fd);
  const stop = async () => {
    if (child.exitCode === null) {
      const gone = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
    }
    fs.rmSync(socket, { force: true });
  };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => void stop().then(() => reject(new Error(`the one-shot's host did not start within ${(o.timeoutMs ?? 30_000) / 1000}s: see ${log}`))), o.timeoutMs ?? 30_000);
    child.on("message", (m: any) => {
      if (!m?.ready) return;
      clearTimeout(timer);
      resolve({ socket, stop });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the one-shot's host ended (exit ${code}): see ${log}`));
    });
  });
}
