// The agent host of one lane session on Claude Code, agy or Codex (lib/host/host.ts), started and supervised by the launcher
// (lib/host/launch.ts): node agent-host.mjs WORKSPACE CLI SOCKET PROMPT_FILE. It writes the lane's prompt to PROMPT_FILE,
// says {ready} on its IPC channel, and exits 75 when the harness asks for a reload: the launcher starts it again on the
// new code. Its output is the log (STATE/host/host.log).
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../lib/config.ts";
import { agy } from "../lib/host/agy.ts";
import { claude } from "../lib/host/claude.ts";
import { codex } from "../lib/host/codex.ts";
import { AgentHost, WAKE_LINE } from "../lib/host/host.ts";
import { RELOAD_EXIT, hostedExtensions, sessionFile } from "../lib/host/launch.ts";
import { ONE_SHOT_SCOPE } from "../lib/host/oneshot.ts";
import { serveHost } from "../lib/host/server.ts";
import { paneStatus, ping } from "../lib/mux.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const [workspace, cli, socket, promptFile] = process.argv.slice(2);
const adapter = { claude, agy, codex }[cli];
if (!adapter) throw new Error(`agent-host: no adapter for ${cli}`);
const log = (l) => console.error(`${new Date().toISOString()} ${l}`);
process.on("uncaughtException", (e) => log(`uncaught: ${e?.stack ?? e}`));
process.on("unhandledRejection", (e) => log(`unhandled: ${e?.stack ?? e}`));
// The terminal's ctrl+c is the CLI's, and its hangup (the pane closed) the launcher's: it ends the CLI, then this host.
process.on("SIGINT", () => {});
process.on("SIGHUP", () => {});

const cfg = loadConfig(workspace);
// A one-shot's host (lib/host/oneshot.ts): only its own extensions, its tools only, and never a wake through a pane.
const oneShot = process.env.LOOM_HOST_ONESHOT ? JSON.parse(process.env.LOOM_HOST_ONESHOT) : undefined;
const extensions = [];
for (const f of oneShot?.extensions ?? hostedExtensions(ROOT).map((f) => path.join(ROOT, f))) extensions.push((await import(f)).default);

const pane = oneShot ? undefined : (process.env.HERDR_PANE_ID ?? process.env.TMUX_PANE);
let server;
let lastWhy;
/** Through the CLI's waiting hook, else a line typed into its input box (never over a draft or a dialog). */
const wake = async () => {
  if (server?.wake()) return true;
  if (adapter.waits || !pane) return false;
  const why = await ping(pane, WAKE_LINE);
  // Tried again every few seconds: said once.
  if (why && why !== lastWhy) log(`wake: ${why}`);
  lastWhy = why;
  return !why;
};
let stopping = false;
const stop = async (code) => {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  await Promise.race([host.shutdown(), new Promise((r) => setTimeout(r, 3000))]);
  await server?.close();
  process.exit(code);
};
// The hook that settled the run gets its answer before the reload.
const host = new AgentHost({ cwd: cfg.workspace, stateDir: cfg.stateDir, extensions, wake, log, ...(oneShot ? { allow: oneShot.allow } : {}), onSession: oneShot ? undefined : (id) => fs.writeFileSync(sessionFile(cfg.stateDir), JSON.stringify({ cli, id })), onReload: () => void setTimeout(() => void stop(RELOAD_EXIT), 300) });
// agy's opening turn (lib/host/agy.ts OPENING): its end lets the waiting messages through.
if (process.env.LOOM_HOST_OPENING && !process.env.LOOM_HOST_RESTARTED) host.holdWakes(60_000);
const timer = setInterval(() => void server?.tick().catch((e) => log(`tick: ${e?.stack ?? e}`)), 2000);

await host.start(process.env.LOOM_HOST_RESTARTED ? "reload" : "startup");
const loomRules = cfg.prompt?.appendAgentsLoom === false ? [] : [fs.readFileSync(path.join(ROOT, "config", "AGENTS.loom.md"), "utf-8").trim()];
// agy reads a lane's rules in every session in its folder, a one-shot's too (lib/host/oneshot.ts): they say whose they are.
const scope = cli === "agy" ? [ONE_SHOT_SCOPE] : [];
if (!oneShot) fs.writeFileSync(promptFile, [...scope, await host.prompt([...loomRules, fs.readFileSync(path.join(ROOT, "config", "AGENTS.hosted.md"), "utf-8").trim()])].join("\n\n"));
server = await serveHost(host, adapter, socket, { log, ...(pane ? { look: async () => (await paneStatus(pane)).state } : {}) });
process.on("SIGTERM", () => void stop(0));
process.on("message", (m) => m?.cliPid && server.setCliPid(m.cliPid));
// The launcher is gone, and the session with it.
process.on("disconnect", () => void stop(0));
process.send?.({ ready: true });
log(`ready: ${host.listTools().length} tools for ${cli} in ${cfg.workspace}`);
