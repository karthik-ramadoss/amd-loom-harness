// Starting a lane on Claude Code, agy or Codex (lib/host/launch.ts, agentscfg.ts, scripts/launch.mjs): the arguments, files and
// environment each CLI gets, and which CLI a lane runs on. Pure plans; nothing is started.
//
//   node --test test/host-launch.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { agentsCfg } from "../lib/host/agentscfg.ts";
import { OPENING } from "../lib/host/agy.ts";
import { hostSocket, hostedExtensions, hostedPlan, promptArgs, resumeArgs, sessionFile, toml, unseenByAgy, writeHosted } from "../lib/host/launch.ts";
import { parseArgs, plan, resolveCli } from "../scripts/launch.mjs";
import { tmp } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const agents = agentsCfg({ cli: "claude", claude: { model: "opus", effort: "high", args: ["--dangerously-skip-permissions"] }, agy: { model: "agy-model-name" }, codex: { model: "codex-model", effort: "xhigh", args: ["--profile", "gw"] } });

function planFor(cli: "claude" | "agy" | "codex", o: { args?: string[]; env?: Record<string, string>; agySettings?: any; stateDir?: string; rules?: string[] } = {}) {
  return hostedPlan({ cli, bin: `/bin/${cli}`, root: ROOT, workspace: "/w/lane", stateDir: o.stateDir ?? "/w/lane/.loom-distro", agents, args: o.args ?? [], skills: [path.join(ROOT, "skills", "loom-distro")], env: { XDG_RUNTIME_DIR: "/run/user/1", ...o.env }, agySettings: o.agySettings, node: "/usr/bin/node", pid: 42, rules: o.rules });
}

test("agents config: pi by default, a wrong CLI named, the lane's own arguments before the configured ones", () => {
  const none = { model: "", effort: "", args: [] };
  assert.deepEqual(resolveConfig({ workspace: "." }, { cwd: "/w" }).agents, { cli: "pi", claude: none, agy: none, codex: none });
  assert.equal(agentsCfg({ cli: "codex" }).cli, "codex");
  assert.throws(() => agentsCfg({ cli: "gemini" }), /agents.cli is pi, claude, agy or codex, not "gemini"/);
  assert.deepEqual(planFor("claude").args.slice(-5), ["--model", "opus", "--effort", "high", "--dangerously-skip-permissions"]);
  assert.deepEqual(planFor("claude", { args: ["--model", "haiku", "Read KICKOFF.md"] }).args.slice(-6), ["--effort", "high", "--dangerously-skip-permissions", "--model", "haiku", "Read KICKOFF.md"]);
});

test("Claude Code: hooks, the MCP server and the prompt on its command line, nothing of the user's touched", () => {
  const p = planFor("claude");
  const dir = "/w/lane/.loom-distro/host/claude";
  assert.deepEqual(p.args.slice(0, 10), ["--mcp-config", `${dir}/mcp.json`, "--allowedTools", "mcp__loom", "--settings", `${dir}/settings.json`, "--append-system-prompt-file", `${dir}/prompt.md`, "--plugin-dir", `${dir}/plugin`]);
  for (const f of [...Object.keys(p.files), ...Object.keys(p.links)]) assert.ok(f.startsWith("/w/lane/.loom-distro/host/"), f);
  const { hooks, showThinkingSummaries } = JSON.parse(p.files[`${dir}/settings.json`]);
  assert.equal(showThinkingSummaries, true);
  assert.deepEqual(Object.keys(hooks).sort(), ["PermissionRequest", "PostToolBatch", "PostToolUse", "PostToolUseFailure", "PreToolUse", "SessionStart", "Stop", "StopFailure", "UserPromptSubmit"]);
  for (const e of ["SessionStart", "Stop"]) assert.deepEqual(hooks[e][0].hooks.map((h: any) => !!h.asyncRewake), [false, true], `${e} leaves a waiter behind`);
  assert.match(hooks.PreToolUse[0].hooks[0].command, /'\/usr\/bin\/node' .*host-client\.mjs' hook claude PreToolUse$/);
  assert.equal(JSON.parse(p.files[`${dir}/mcp.json`]).mcpServers.loom.alwaysLoad, true);
  assert.equal(p.links[`${dir}/plugin/skills/loom-distro`], path.join(ROOT, "skills", "loom-distro"));
  assert.deepEqual(p.env, { LOOM_HOST_SOCKET: p.socket, CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0", CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0", CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "100" });
  assert.equal(planFor("claude", { env: { CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "8" } }).env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP, undefined, "the user's own value wins");
  assert.throws(() => planFor("claude", { args: ["--settings", "{}"] }), /put yours in .claude\/settings.local.json/);
});

test("agy: a plugin in the lane's folder, and the user's trust and permissions with the lane's added for the session", () => {
  const p = planFor("agy", { agySettings: { model: "x", trustedWorkspaces: ["/w"], permissions: { allow: ["command(git status)"], deny: ["command(rm)"] } } });
  assert.deepEqual(p.args.slice(0, 2), ["--no-server", "--settings"]);
  assert.deepEqual(JSON.parse(p.args[2]), { showThinking: true, verbosity: "high", showFeedbackSurvey: false, trustedWorkspaces: ["/w", "/w/lane"], permissions: { allow: ["command(git status)", "mcp(loomhost_loom/*)"], deny: ["command(rm)"] } });
  assert.deepEqual(p.args.slice(3), ["-i", OPENING, "--model", "agy-model-name"]);
  assert.equal(p.env.LOOM_HOST_OPENING, "1");
  assert.ok(!planFor("agy", { args: ["-p", "hi"] }).args.includes(OPENING), "a one-shot run waits for the tools itself");
  const own = JSON.parse(planFor("agy", { agySettings: { showThinking: false, verbosity: "low" } }).args[2]);
  assert.deepEqual([own.showThinking, own.verbosity], [false, "low"], "the user's own choice");
  const dir = "/w/lane/.agents/plugins/loomhost";
  assert.deepEqual(Object.keys(p.files).map((f) => path.relative(dir, f)).sort(), ["hooks.json", "mcp_config.json", "plugin.json", "skills/loom-distro/SKILL.md"]);
  assert.equal(p.promptFile, `${dir}/rules/AGENTS.md`);
  assert.equal(JSON.parse(p.files[`${dir}/mcp_config.json`]).mcpServers.loom.timeoutSeconds, 7200);
  assert.deepEqual(Object.keys(JSON.parse(p.files[`${dir}/hooks.json`]).loom).sort(), ["PostToolUse", "PreInvocation", "PreToolUse", "Stop"]);
  assert.ok(!planFor("agy", { args: ["--settings", "/my.json"] }).args.includes("--settings=") && planFor("agy", { args: ["--settings", "/my.json"] }).args.filter((a) => a === "--settings").length === 1, "the user's own --settings wins");
});

test("--continue resumes the lane's own last session on the same CLI, else the CLI's latest", () => {
  const stateDir = path.join(tmp("hl-"), ".loom-distro");
  assert.deepEqual(resumeArgs("agy", ["--continue"], stateDir), ["--continue"]);
  fs.mkdirSync(path.dirname(sessionFile(stateDir)), { recursive: true });
  fs.writeFileSync(sessionFile(stateDir), JSON.stringify({ cli: "agy", id: "c-7" }));
  assert.deepEqual(resumeArgs("agy", ["--model", "m", "--continue"], stateDir), ["--resume", "c-7", "--model", "m"]);
  assert.deepEqual(resumeArgs("claude", ["-c"], stateDir), ["-c"], "another CLI's session");
  assert.deepEqual(resumeArgs("agy", ["--model", "m"], stateDir), ["--model", "m"], "a fresh start stays fresh");
});

test("the files are written, stale skill links replaced; the socket path is short", () => {
  const stateDir = path.join(tmp("hl-"), ".loom-distro");
  const p = planFor("claude", { stateDir });
  const stale = path.join(stateDir, "host", "claude", "plugin", "skills", "gone");
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.symlinkSync("/nonexistent", stale);
  writeHosted(p);
  writeHosted(p);
  assert.deepEqual(fs.readdirSync(path.dirname(stale)), ["loom-distro"]);
  assert.ok(fs.existsSync(path.join(path.dirname(stale), "loom-distro", "SKILL.md")));
  assert.ok(hostSocket(`/very/${"long/".repeat(60)}`, { XDG_RUNTIME_DIR: "/run/user/50116930" }, 4_194_304).length < 100);
});

test("agy does not look above the lane's repository: its plugin brings the rules and skills pi would read there", () => {
  const has = (...files: string[]) => (f: string) => files.includes(f);
  assert.deepEqual(unseenByAgy("/p/loom/work/lane", "/p/loom/.agents/skills", has("/p/loom/AGENTS.md", "/p/CLAUDE.md", "/p/loom/work/lane/AGENTS.md")), { rules: ["/p/CLAUDE.md", "/p/loom/AGENTS.md"], skills: true });
  assert.deepEqual(unseenByAgy("/p/loom/work/lane", "/p/loom/.agents/skills", has("/p/loom/.git", "/p/loom/AGENTS.md", "/p/AGENTS.md")), { rules: ["/p/AGENTS.md"], skills: false }, "one repository holds both");
  const d = tmp("agyabove-");
  const skill = path.join(d, "skills", "loom-optimize");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: loom-optimize\ndescription: x\n---\nRun scripts/a.py.\n");
  fs.writeFileSync(path.join(d, "AGENTS.md"), "Never upload.");
  const ws = path.join(d, "lane");
  const p = hostedPlan({ cli: "agy", bin: "agy", root: ROOT, workspace: ws, stateDir: path.join(ws, ".loom-distro"), agents, args: [], skills: [skill], rules: [path.join(d, "AGENTS.md")], env: {} });
  const dir = path.join(ws, ".agents", "plugins", "loomhost");
  fs.mkdirSync(path.join(dir, "skills", "gone"), { recursive: true });
  writeHosted(p);
  assert.deepEqual(fs.readdirSync(path.join(dir, "skills")), ["loom-optimize"]);
  assert.match(fs.readFileSync(path.join(dir, "skills", "loom-optimize", "SKILL.md"), "utf-8"), new RegExp(`^---\\n[\\s\\S]*\\n---\\n\\nThe files of this skill \\(scripts, references\\) are in ${skill}\\.\\nRun scripts`));
  assert.match(fs.readFileSync(path.join(dir, "rules", "above-1.md"), "utf-8"), /^---\ntrigger: always_on\n---\n# From .*AGENTS\.md\n\nNever upload\.$/);
});

test("a hosted lane loads every extension but the ones that are pi's own", () => {
  const got = hostedExtensions(ROOT).map((f) => path.basename(f));
  for (const f of ["supervise.ts", "mail.ts", "jobs.ts", "loom-bench.ts", "loom-guard.ts", "compaction.ts"]) assert.ok(got.includes(f), f);
  for (const f of ["keepwarm.ts", "memshare.ts", "herdr.ts", "dialogs.ts"]) assert.ok(!got.includes(f), f);
});

test("which CLI: --cli, else agents.cli, else pi; each found by its own variable or on PATH", () => {
  const files: Record<string, string> = { "/w/loom-distro.json": JSON.stringify({ agents: { cli: "agy" } }) };
  const at = (args: string[], env: Record<string, string> = { PATH: "/usr/bin" }) => plan(parseArgs(args), env, "/w", { exists: (x: string) => x in files || ["/usr/bin/pi", "/usr/bin/claude", "/usr/bin/agy"].includes(x), home: "/h", read: (f: string) => files[f] });
  assert.deepEqual([at([]).cli, at([]).cmd], ["agy", "/usr/bin/agy"]);
  assert.deepEqual([at(["--cli", "claude", "--", "--model", "x"]).cmd, at(["--cli", "claude", "--", "--model", "x"]).args], ["/usr/bin/claude", ["--model", "x"]]);
  assert.equal(at(["--cli", "pi"]).cmd, "/usr/bin/pi");
  assert.ok(at(["--cli", "pi"]).args.includes("-e"), "pi's own start as before");
  assert.equal(resolveCli("claude", { LOOM_CLAUDE_BIN: "/x/claude" }), "/x/claude");
  files["/w/loom-distro.json"] = JSON.stringify({ agents: { cli: "agy", agy: { bin: "pi" } } });
  assert.equal(at([]).cmd, "/usr/bin/pi", "agents.agy.bin: another command on PATH that runs it");
  assert.equal(resolveCli("agy", { PATH: "/usr/bin" }, (p: string) => p === "/opt/wrap", "/opt/wrap"), "/opt/wrap");
  files["/w/loom-distro.json"] = JSON.stringify({ agents: { cli: "agy" } });
  assert.throws(() => at([], { PATH: "/none" }), /agy was not found on PATH \(set LOOM_AGY_BIN/);
  assert.equal(parseArgs(["--cli", "codex"]).cli, "codex");
  assert.throws(() => parseArgs(["--cli", "gemini"]), /--cli is pi, claude, agy, codex, not gemini/);
});

test("Codex: hooks and the MCP server as config overrides, its effort as a config key, nothing written", () => {
  const p = planFor("codex");
  assert.deepEqual(Object.keys(p.files), [], "everything on its command line");
  assert.deepEqual(p.env, { LOOM_HOST_SOCKET: p.socket });
  const at = (key: string) => p.args[p.args.findIndex((a) => a.startsWith(`${key}=`))];
  const server = at("mcp_servers.loom");
  assert.match(server, /^mcp_servers\.loom=\{command="\/usr\/bin\/node",args=\[.*"mcp"\],env=\{LOOM_HOST_SOCKET="[^"]+\.sock"\},startup_timeout_sec=60,tool_timeout_sec=7200,required=true\}$/);
  const hooks = at("hooks");
  for (const e of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PreModelRequest", "PermissionRequest", "Stop", "Interrupt"]) assert.match(hooks, new RegExp(`${e}=\\[\\{hooks=\\[\\{type="command",command=".*hook codex ${e}",timeout=${e === "Interrupt" ? 3 : 120}\\}\\]\\}\\]`), e);
  assert.ok(p.args.includes("--dangerously-bypass-hook-trust"), "the harness's own hooks, given on its command line");
  assert.deepEqual(p.args.slice(-6), ["--model", "codex-model", "-c", 'model_reasoning_effort="xhigh"', "--profile", "gw"]);
  assert.deepEqual(planFor("codex", { args: ["-c", "model_reasoning_effort=low", "-m", "other"] }).args.slice(-6), ["--profile", "gw", "-c", "model_reasoning_effort=low", "-m", "other"], "the lane's own model and effort win");
  assert.equal(p.promptKey, "developer_instructions");
  assert.equal(p.promptFile, "/w/lane/.loom-distro/host/codex/prompt.md");
});

test("Codex: --continue resumes the lane's own session with the subcommand in front; its -c stays a config", () => {
  const stateDir = path.join(tmp("hl-"), ".loom-distro");
  assert.deepEqual(resumeArgs("codex", ["--model", "m", "--continue"], stateDir), ["resume", "--last", "--model", "m"]);
  assert.deepEqual(resumeArgs("codex", ["-c", "x=1"], stateDir), ["-c", "x=1"]);
  fs.mkdirSync(path.dirname(sessionFile(stateDir)), { recursive: true });
  fs.writeFileSync(sessionFile(stateDir), JSON.stringify({ cli: "codex", id: "019-a" }));
  const p = planFor("codex", { args: ["--continue"], stateDir });
  assert.deepEqual(p.args.slice(0, 3), ["resume", "019-a", "-c"]);
  assert.deepEqual(p.args.slice(-6), ["--model", "codex-model", "-c", 'model_reasoning_effort="xhigh"', "--profile", "gw"]);
  const withPrompt = promptArgs(p, "Be careful.");
  assert.deepEqual(withPrompt.slice(0, 3), ["resume", "019-a", "-c"], "the prompt goes after the subcommand");
  assert.match(withPrompt[3], /^developer_instructions=".*Be careful\."$/s);
});

test("Codex: the prompt carries the rules above the repository and the skills, as one TOML string", () => {
  const dir = tmp("hl-");
  const rules = path.join(dir, "AGENTS.md");
  fs.writeFileSync(rules, 'Say "hi"\\n\tthen stop.');
  const p = planFor("codex", { rules: [rules] });
  const value = promptArgs(p, "The lane's prompt.").find((a) => a.startsWith("developer_instructions="))!;
  const text = JSON.parse(value.slice("developer_instructions=".length));
  assert.match(text, new RegExp(`^# From ${rules}\\n\\nSay "hi"\\\\n\\tthen stop\\.`));
  assert.match(text, /# Skills of this lane[\s\S]*- loom-distro: .*skills\/loom-distro\/SKILL\.md\n\nThe lane's prompt\.$/);
  assert.deepEqual(promptArgs({ args: ["a"] }, "x"), ["a"], "the other CLIs read the file themselves");
  assert.equal(toml({ "a.b": [1, true, 'q"'] }), '{"a.b"=[1,true,"q\\""]}');
});
