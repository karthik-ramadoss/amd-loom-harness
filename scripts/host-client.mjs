#!/usr/bin/env node
// The small processes a CLI starts to reach the lane's agent host on $LOOM_HOST_SOCKET (lib/host/server.ts):
//   host-client.mjs hook claude|agy|codex EVENT   one hook: its JSON on stdin, the hook's answer on stdout
//   host-client.mjs wait                    Claude Code's asyncRewake hook: exits 2 with a line when the lane must wake
//   host-client.mjs mcp                     the MCP server: stdio on the CLI's side, the host's socket on ours
// Without $LOOM_HOST_SOCKET (someone opened the CLI in a lane's folder by hand) they do nothing.
import * as fs from "node:fs";
import * as net from "node:net";
import { onLines } from "../lib/host/server.ts";

const SOCKET = process.env.LOOM_HOST_SOCKET;
const [mode, cli, event] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A connection to the host, tried for `forMs` (it may be restarting); undefined when it is not there. */
async function connect(forMs) {
  for (const until = Date.now() + forMs; ; await sleep(200)) {
    const c = await new Promise((resolve) => {
      const s = net.createConnection(SOCKET, () => resolve(s));
      s.on("error", () => resolve(undefined));
    });
    if (c || Date.now() >= until) return c;
  }
}

/** This process's ancestors, nearest first, and which of them run `name` (Linux; [] elsewhere). */
function ancestors(name) {
  const out = [];
  try {
    for (let pid = process.ppid; pid > 1; ) {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
      const end = stat.lastIndexOf(")");
      out.push({ pid, cli: stat.slice(stat.indexOf("(") + 1, end) === name });
      pid = Number(stat.slice(end + 2).split(" ")[1]);
    }
  } catch {
    // no /proc
  }
  return out;
}

async function stdin() {
  let s = "";
  for await (const d of process.stdin) s += d;
  return s;
}

async function hook() {
  const { claude } = await import("../lib/host/claude.ts");
  const { agy } = await import("../lib/host/agy.ts");
  const { codex } = await import("../lib/host/codex.ts");
  const adapter = { claude, agy, codex }[cli];
  const print = (out) => out !== undefined && process.stdout.write(`${JSON.stringify(out)}\n`);
  const text = await stdin();
  if (!SOCKET) return print(cli === "agy" ? {} : undefined);
  const c = await connect(10_000);
  if (!c) return print(adapter.unreachable(event));
  const out = await new Promise((resolve) => {
    onLines(c, (m) => resolve(m.out));
    c.on("close", () => resolve(adapter.unreachable(event)));
    c.write(`${JSON.stringify({ hook: event, payload: JSON.parse(text || "{}"), pids: cli === "agy" ? ancestors("agy") : [] })}\n`);
  });
  c.destroy();
  // agy reads an empty object as "nothing to say".
  print(out ?? (cli === "agy" ? {} : undefined));
}

async function wait() {
  await stdin();
  if (!SOCKET) return;
  for (;;) {
    // A reload brings the host back within seconds; a minute without it means the session is over.
    const c = await connect(60_000);
    if (!c) return;
    const m = await new Promise((resolve) => {
      onLines(c, resolve);
      c.on("close", () => resolve(undefined));
      c.write(`${JSON.stringify({ wait: true })}\n`);
    });
    c.destroy();
    if (m?.bye) return;
    if (!m?.wake) continue;
    process.stderr.write(`${m.wake}\n`);
    process.exitCode = 2;
    return;
  }
}

async function mcp() {
  const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  const waiting = new Map();
  let host;
  let up;
  const link = async () => {
    const c = SOCKET && (await connect(60_000));
    if (!c) return;
    host = c;
    onLines(c, (m) => {
      if (!m.mcp) return;
      waiting.delete(m.mcp.id);
      out(m.mcp);
    });
    c.on("close", () => {
      host = undefined;
      for (const id of waiting.keys()) out({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "The harness reloaded during this call. Check what it did (loom_status, job_status) before you call it again." }], isError: true } });
      waiting.clear();
      up = link().then(() => host && out({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
    });
  };
  up = link();
  process.stdin.on("end", () => process.exit(0));
  let buf = "";
  for await (const d of process.stdin) {
    buf += d;
    for (let nl; (nl = buf.indexOf("\n")) >= 0; ) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      await up;
      if (host) {
        if (m.id !== undefined && m.method === "tools/call") waiting.set(m.id, true);
        host.write(`${JSON.stringify({ mcp: m })}\n`);
      } else if (m.id !== undefined) {
        // No lane here: a server without tools, so the CLI starts as if there were none.
        if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "loom", version: "1" } } });
        else if (m.method === "tools/list") out({ jsonrpc: "2.0", id: m.id, result: { tools: [] } });
        else out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "the Loom harness is not running for this session" } });
      }
    }
  }
}

await { hook, wait, mcp }[mode]();
