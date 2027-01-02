/**
 * Starting a lane on Claude Code, agy or Codex (docs/agents.md): the command, environment and files that connect the CLI
 * to its agent host, and running both. `hostedPlan` is pure; `runHosted` does it. The user's own configuration of these
 * CLIs is read (agy's trusted folders and permissions), never written: Claude Code and Codex take everything on their
 * command line, agy a session-only --settings and a plugin in the lane's folder.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SERVER } from "./adapter.ts";
import { type AgentsCfg, type HostedCli, codexLead, codexTrust, has, withDefaults } from "./agentscfg.ts";
import { AGY_SERVER, OPENING, PLUGIN } from "./agy.ts";

/** The host's exit code that asks to be started again on the code now on disk. */
export const RELOAD_EXIT = 75;

/** pi-only extensions: they work on pi's provider requests (keepwarm, memshare) or its terminal (herdr, dialogs). */
const PI_ONLY = ["keepwarm.ts", "memshare.ts", "herdr.ts", "dialogs.ts"];

/** The manifest's extensions a hosted lane loads, relative to the harness root. */
export function hostedExtensions(root: string): string[] {
  const all: string[] = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8")).pi.extensions;
  return all.filter((f) => !PI_ONLY.includes(path.basename(f)));
}

/** The session a lane's host last saw, so --continue resumes that one and not another in the same folder. */
export const sessionFile = (stateDir: string) => path.join(stateDir, "host", "session.json");

/** The lane's last session on this CLI, when its host saw one. */
function lastSession(cli: string, stateDir: string): string | undefined {
  try {
    const s = JSON.parse(fs.readFileSync(sessionFile(stateDir), "utf-8"));
    if (s.cli === cli && typeof s.id === "string") return s.id;
  } catch {
    // no session yet
  }
  return undefined;
}

/**
 * `args` with --continue turned into a resume of the lane's own last session on this CLI, when it is known. Codex
 * resumes with a subcommand (`resume ID`, else `resume --last`), and its -c is --config, not --continue.
 */
export function resumeArgs(cli: string, args: string[], stateDir: string): string[] {
  const i = args.findIndex((a) => a === "--continue" || (a === "-c" && cli !== "codex"));
  if (i < 0) return args;
  const id = lastSession(cli, stateDir);
  const rest = [...args.slice(0, i), ...args.slice(i + 1)];
  if (cli === "codex") return ["resume", id ?? "--last", ...rest];
  return id ? ["--resume", id, ...rest] : args;
}

/** A value in TOML, for Codex's -c key=value: strings as JSON writes them (valid TOML), tables inline. */
export function toml(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(toml).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)}=${toml(x)}`).join(",")}}`;
  return typeof v === "string" ? JSON.stringify(v) : String(v);
}

export interface HostedPlan {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  /** Files written before the start: path to content. */
  files: Record<string, string>;
  /** Links made before the start (Claude Code's skills): path to target. */
  links: Record<string, string>;
  socket: string;
  /** Where the host writes the lane's prompt: Claude Code's appended system prompt, agy's plugin rules. */
  promptFile: string;
  /**
   * Codex: the config key the prompt goes into, as `-c KEY=TEXT` after the host has written it (promptArgs), with the
   * rules of the folders above the lane's repository that Codex does not read.
   */
  promptKey?: string;
  /** Text put before the prompt in promptKey. */
  promptPrefix?: string;
}

export interface HostedInput {
  cli: HostedCli;
  /** The CLI's binary. */
  bin: string;
  root: string;
  workspace: string;
  stateDir: string;
  agents: AgentsCfg;
  args: string[];
  /** Skill folders the lane gets: the harness's own and the workspace's skillsDir (the ones the CLI does not find itself). */
  skills: string[];
  /** Instruction files above the lane that agy and Codex do not read (unseenByAgy). */
  rules?: string[];
  env: NodeJS.ProcessEnv;
  home?: string;
  /** agy's settings.json, parsed. */
  agySettings?: any;
  node?: string;
  pid?: number;
}

/**
 * What pi and Claude Code read from the folders above a lane and agy does not: it looks no higher than the lane's git
 * repository, and only in the lane's own folder outside one. The AGENTS.md (else CLAUDE.md) files there, outermost first,
 * and whether it finds the skills of `skillsDir` itself.
 */
export function unseenByAgy(workspace: string, skillsDir?: string, exists = fs.existsSync): { rules: string[]; skills: boolean } {
  const up: string[] = [];
  for (let d = path.resolve(workspace); ; d = path.dirname(d)) {
    up.push(d);
    if (path.dirname(d) === d) break;
  }
  const root = up.findIndex((d) => exists(path.join(d, ".git")));
  const seen = up.slice(0, root < 0 ? 1 : root + 1);
  const rules = up.slice(seen.length).flatMap((d) => ["AGENTS.md", "CLAUDE.md"].map((f) => path.join(d, f)).filter((f) => exists(f)).slice(0, 1));
  return { rules: rules.reverse(), skills: !!skillsDir && !seen.some((d) => path.join(d, ".agents", "skills") === path.resolve(skillsDir)) };
}

/** A skill's SKILL.md for the plugin, which holds only that file: it says where the skill's other files are. */
const skillText = (dir: string) => fs.readFileSync(path.join(dir, "SKILL.md"), "utf-8").replace(/^(---\n[\s\S]*?\n---\n)?/, (head) => `${head}\nThe files of this skill (scripts, references) are in ${dir}.\n`);

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The host's socket: short (a unix socket path is at most 107 bytes), private, one per launcher (or one-shot run). */
export function hostSocket(stateDir: string, env: NodeJS.ProcessEnv, pid: number | string = process.pid): string {
  const dir = env.XDG_RUNTIME_DIR ? path.join(env.XDG_RUNTIME_DIR, "loom-host") : path.join(os.tmpdir(), `loom-host-${os.userInfo().uid}`);
  return path.join(dir, `${createHash("sha256").update(stateDir).digest("hex").slice(0, 10)}-${pid}.sock`);
}

/** The command a CLI's hook or MCP server runs: scripts/host-client.mjs with these arguments. */
const clientOf = (root: string, node: string) => {
  const client = path.join(root, "scripts", "host-client.mjs");
  return {
    run: (...a: string[]) => [sq(node), "--disable-warning=ExperimentalWarning", sq(client), ...a].join(" "),
    mcp: { command: node, args: ["--disable-warning=ExperimentalWarning", client, "mcp"] },
  };
};

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/** Claude Code's hooks for these events, each calling the host (settings.json's `hooks`). */
export function claudeHooks(root: string, node: string, events: string[]): Record<string, unknown> {
  const { run } = clientOf(root, node);
  return Object.fromEntries(events.map((e) => [e, [{ hooks: [{ type: "command", command: run("hook", "claude", e), timeout: 120 }] }]]));
}

/**
 * Codex's connection to a host, as -c overrides: the MCP server (the socket in its own environment: Codex gives an MCP
 * server only a few variables of its own, 0.180.0; job_status waits up to an hour, its limit per call is a minute) and
 * the hooks, which run without a trust review because they are given here.
 */
export function codexOverrides(root: string, node: string, socket: string): string[] {
  const { run, mcp } = clientOf(root, node);
  // Interrupt's hook may take at most 3 s.
  const hook = (event: string) => ({ type: "command", command: run("hook", "codex", event), timeout: event === "Interrupt" ? 3 : 120 });
  const events = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PreModelRequest", "PermissionRequest", "Stop", "Interrupt"];
  const hooks = Object.fromEntries(events.map((e) => [e, [{ hooks: [hook(e)] }]]));
  const server = { ...mcp, env: { LOOM_HOST_SOCKET: socket }, startup_timeout_sec: 60, tool_timeout_sec: 7200, required: true };
  return ["-c", `mcp_servers.${SERVER}=${toml(server)}`, "-c", `hooks=${toml(hooks)}`, "--dangerously-bypass-hook-trust"];
}

/**
 * The part of agy's workspace plugin that connects any agy session in the folder to the host its own LOOM_HOST_SOCKET
 * names: manifest, hooks and MCP server (a lane's plugin adds its skills and rules).
 */
export function agyPluginCore(workspace: string, root: string, node: string): Record<string, string> {
  const { run, mcp } = clientOf(root, node);
  const dir = path.join(workspace, ".agents", "plugins", PLUGIN);
  const hook = (event: string) => ({ type: "command", command: run("hook", "agy", event), timeout: 120 });
  const flat = (event: string) => [hook(event)];
  const perTool = (event: string) => [{ matcher: "*", hooks: [hook(event)] }];
  return {
    [path.join(dir, "plugin.json")]: json({ name: PLUGIN }),
    [path.join(dir, "hooks.json")]: json({ loom: { PreInvocation: flat("PreInvocation"), Stop: flat("Stop"), PreToolUse: perTool("PreToolUse"), PostToolUse: perTool("PostToolUse") } }),
    // agy stops a tool call after 3 minutes otherwise; job_status waits up to an hour.
    [path.join(dir, "mcp_config.json")]: json({ mcpServers: { [SERVER]: { ...mcp, timeoutSeconds: 7200 } } }),
  };
}

export function hostedPlan(o: HostedInput): HostedPlan {
  const node = o.node ?? process.execPath;
  const { run, mcp } = clientOf(o.root, node);
  const socket = hostSocket(o.stateDir, o.env, o.pid);
  // Codex's resume is a subcommand, so it goes in front of the configured model and effort.
  const args = o.cli === "codex" ? resumeArgs("codex", withDefaults("codex", o.agents, o.args), o.stateDir) : withDefaults(o.cli, o.agents, resumeArgs(o.cli, o.args, o.stateDir));
  if (o.cli === "claude") {
    if (has(args, "--settings")) throw new Error("a lane's hooks are in its own --settings: put yours in .claude/settings.local.json of the lane's folder instead");
    const dir = path.join(o.stateDir, "host", "claude");
    const promptFile = path.join(dir, "prompt.md");
    // Waits as long as the session is idle; a week, because Claude Code does enforce a timeout on it.
    const waiter = { type: "command", command: run("wait"), asyncRewake: true, timeout: 604_800 };
    const own = claudeHooks(o.root, node, ["UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PostToolBatch", "PermissionRequest", "StopFailure", "SessionStart", "Stop"]) as Record<string, any>;
    const hooks = { ...own, SessionStart: [{ hooks: [...own.SessionStart[0].hooks, waiter] }], Stop: [{ hooks: [...own.Stop[0].hooks, waiter] }] };
    const plugin = path.join(dir, "plugin");
    const env: Record<string, string> = {
      LOOM_HOST_SOCKET: socket,
      // job_status waits up to an hour for a job: not moved to the background, not cut as idle.
      CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
      CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
      // The harness has its own limit on continuing a lane that makes no progress (supervise.maxIdleContinues).
      CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "100",
    };
    return {
      cmd: o.bin,
      // The variadic --allowedTools and --mcp-config must not be followed by a bare prompt: the lane's own arguments end.
      args: ["--mcp-config", path.join(dir, "mcp.json"), "--allowedTools", `mcp__${SERVER}`, "--settings", path.join(dir, "settings.json"), "--append-system-prompt-file", promptFile, "--plugin-dir", plugin, ...args],
      env: Object.fromEntries(Object.entries(env).filter(([k]) => k === "LOOM_HOST_SOCKET" || o.env[k] === undefined)),
      files: { [path.join(dir, "settings.json")]: json({ showThinkingSummaries: true, hooks }), [path.join(dir, "mcp.json")]: json({ mcpServers: { [SERVER]: { ...mcp, alwaysLoad: true } } }), [path.join(plugin, ".claude-plugin", "plugin.json")]: json({ name: "loom-lane", version: "1.0.0", description: "Skills of this Loom lane" }) },
      links: Object.fromEntries(o.skills.map((s) => [path.join(plugin, "skills", path.basename(s)), s])),
      socket,
      promptFile,
    };
  }
  if (o.cli === "codex") {
    const dir = path.join(o.stateDir, "host", "codex");
    const own = [...codexOverrides(o.root, node, socket), ...(args.some((a) => a.startsWith("projects=")) ? [] : codexTrust(o.workspace))];
    // `resume ID` (or `resume --last`) is a subcommand: it comes first.
    const sub = args.slice(0, codexLead(args));
    const skills = o.skills.map((s) => `- ${path.basename(s)}: ${path.join(s, "SKILL.md")}`);
    const above = (o.rules ?? []).map((f) => `# From ${f}\n\n${fs.readFileSync(f, "utf-8").trim()}`);
    return {
      cmd: o.bin,
      args: [...sub, ...own, ...args.slice(sub.length)],
      env: { LOOM_HOST_SOCKET: socket },
      files: {},
      links: {},
      socket,
      promptFile: path.join(dir, "prompt.md"),
      promptKey: "developer_instructions",
      promptPrefix: [...above, ...(skills.length ? [`# Skills of this lane\n\nRead a skill's SKILL.md when its task comes up:\n${skills.join("\n")}`] : [])].join("\n\n"),
    };
  }
  const dir = path.join(o.workspace, ".agents", "plugins", PLUGIN);
  const opens = !["-p", "--print", "--prompt", "-i", "--prompt-interactive"].some((f) => has(args, f));
  const s = o.agySettings ?? {};
  const settings = {
    // A person who opens the lane's pane sees what it thinks, live and in full (/thinking on; "medium" folds thoughts and
    // tool calls into summaries), unless their own settings say otherwise.
    showThinking: s.showThinking ?? true,
    verbosity: s.verbosity ?? "high",
    // The survey replaces the input box, and then nothing can reach the lane.
    showFeedbackSurvey: s.showFeedbackSurvey ?? false,
    trustedWorkspaces: [...new Set([...(s.trustedWorkspaces ?? []), o.workspace])],
    permissions: { ...(s.permissions ?? {}), allow: [...new Set([...(s.permissions?.allow ?? []), `mcp(${AGY_SERVER}/*)`])] },
  };
  return {
    cmd: o.bin,
    // --no-server: the hooks and the MCP server must run in this session's environment, not in a shared server's.
    args: ["--no-server", ...(has(args, "--settings") ? [] : ["--settings", JSON.stringify(settings)]), ...(opens ? ["-i", OPENING] : []), ...args],
    env: { LOOM_HOST_SOCKET: socket, ...(opens ? { LOOM_HOST_OPENING: "1" } : {}) },
    files: {
      ...agyPluginCore(o.workspace, o.root, node),
      ...Object.fromEntries(o.skills.map((k) => [path.join(dir, "skills", path.basename(k), "SKILL.md"), skillText(k)])),
      // A rule file by another name than AGENTS.md is only read with this trigger.
      ...Object.fromEntries((o.rules ?? []).map((f, i) => [path.join(dir, "rules", `above-${i + 1}.md`), `---\ntrigger: always_on\n---\n# From ${f}\n\n${fs.readFileSync(f, "utf-8")}`])),
    },
    links: {},
    socket,
    promptFile: path.join(dir, "rules", "AGENTS.md"),
  };
}

/**
 * The CLI's arguments with the lane's prompt, for a CLI that takes it as a config value (Codex: `-c
 * developer_instructions=...`), put after its subcommand. The others read the prompt file themselves.
 */
export function promptArgs(p: Pick<HostedPlan, "args" | "promptKey" | "promptPrefix">, prompt: string): string[] {
  if (!p.promptKey) return p.args;
  const text = [p.promptPrefix, prompt.trim()].filter(Boolean).join("\n\n");
  if (!text) return p.args;
  const at = codexLead(p.args);
  return [...p.args.slice(0, at), "-c", `${p.promptKey}=${toml(text)}`, ...p.args.slice(at)];
}

/** Write the plan's files and links; agy's plugin is written whole, so a skill or rule that is gone goes there too. */
export function writeHosted(p: HostedPlan): void {
  const plugin = Object.keys(p.files).find((f) => f.endsWith(path.join(PLUGIN, "plugin.json")));
  for (const d of plugin ? ["skills", "rules"] : []) fs.rmSync(path.join(path.dirname(plugin!), d), { recursive: true, force: true });
  for (const [f, text] of Object.entries(p.files)) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  for (const dir of new Set(Object.keys(p.links).map((l) => path.dirname(l)))) fs.rmSync(dir, { recursive: true, force: true });
  for (const [l, target] of Object.entries(p.links)) {
    fs.mkdirSync(path.dirname(l), { recursive: true });
    fs.symlinkSync(target, l);
  }
  fs.mkdirSync(path.dirname(p.promptFile), { recursive: true });
}

/**
 * Run the lane: the host first (the CLI's hooks and MCP server need it), then the CLI in this terminal. A host that
 * exits is started again, on the code now on disk when it asked for a reload; the lane ends when the CLI does. Returns
 * the CLI's exit code.
 */
export async function runHosted(p: HostedPlan, o: { root: string; workspace: string; stateDir: string; cli: string; env: NodeJS.ProcessEnv; onCrash?: (why: string) => void }): Promise<number> {
  writeHosted(p);
  const log = path.join(o.stateDir, "host", "host.log");
  fs.mkdirSync(path.dirname(log), { recursive: true });
  let host: ChildProcess;
  let cli: ChildProcess | undefined;
  let over = false;
  let crashes: number[] = [];
  const startHost = (restarted: boolean) =>
    new Promise<void>((resolve, reject) => {
      const fd = fs.openSync(log, "a");
      host = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(o.root, "scripts", "agent-host.mjs"), o.workspace, o.cli, p.socket, p.promptFile], { cwd: o.workspace, env: { ...o.env, ...p.env, LOOM_HOSTED: "1", ...(restarted ? { LOOM_HOST_RESTARTED: "1" } : {}) }, stdio: ["ignore", fd, fd, "ipc"] });
      fs.closeSync(fd);
      host.on("message", (m: any) => {
        if (!m?.ready) return;
        if (cli?.pid) host.send({ cliPid: cli.pid });
        resolve();
      });
      host.on("exit", (code) => {
        reject(new Error(`the agent host ended (exit ${code}): see ${log}`));
        if (over || !cli) return;
        if (code !== RELOAD_EXIT) {
          crashes = [...crashes.filter((t) => Date.now() - t < 600_000), Date.now()];
          o.onCrash?.(`the agent host of this lane ended (exit ${code}; ${log})${crashes.length > 5 ? "; it ended 6 times in 10 min and is not started again: restart the lane" : "; starting it again"}`);
          if (crashes.length > 5) return;
        }
        setTimeout(() => void startHost(true).catch(() => {}), code === RELOAD_EXIT ? 0 : 1000);
      });
    });
  await startHost(false);
  // ctrl+c is for the CLI, which has the terminal.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  let prompt = "";
  try {
    prompt = p.promptKey ? fs.readFileSync(p.promptFile, "utf-8") : "";
  } catch {
    // the host wrote none
  }
  cli = spawn(p.cmd, promptArgs(p, prompt), { cwd: o.workspace, env: { ...o.env, ...p.env }, stdio: "inherit" });
  if (cli.pid) host!.send({ cliPid: cli.pid });
  const code = await new Promise<number>((resolve) => {
    cli!.on("exit", (c, sig) => resolve(c ?? (sig ? 1 : 0)));
    cli!.on("error", (e) => {
      console.error(`loom-pi: ${p.cmd}: ${e.message}`);
      resolve(127);
    });
    for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => cli!.kill(sig));
  });
  over = true;
  process.off("SIGINT", ignore);
  if (host!.exitCode === null) {
    const gone = new Promise((r) => host.once("exit", r));
    host!.kill("SIGTERM");
    await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
  }
  fs.rmSync(p.socket, { force: true });
  return code;
}
