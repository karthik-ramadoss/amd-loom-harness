/**
 * The agent host's socket (docs/agents.md): the CLI's hooks, its MCP server and its idle waiter are small processes
 * (scripts/host-client.mjs) that each connect here, one JSON message per line:
 *   {hook, payload, pids}  one hook, and the processes above it; answered {out}
 *   {wait}                 Claude Code's asyncRewake hook; answered {wake: TEXT} when the idle agent has a message, or
 *                          {bye} when a newer waiter replaced it
 *   {mcp}                  one MCP message (JSON-RPC) from the CLI; answers come back as {mcp}
 */

import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { AgentState } from "../mux.ts";
import type { Adapter } from "./adapter.ts";
import { SERVER } from "./adapter.ts";
import { tailOf } from "./agy.ts";
import { type AgentHost, WAKE_LINE } from "./host.ts";

/** Quiet this long in a run, the transcript is read for an interrupt. */
const QUIET_MS = 4000;
/** A run quiet this long may wait for a permission, or have ended unseen: its pane is looked at this often. */
const LOOK_MS = 10_000;

export interface HostServer {
  /** Wake the idle agent through its waiting hook; false when none waits. */
  wake: () => boolean;
  /** Look for an interrupted run (Esc has no hook) and retry a wake; the host script calls it every 2 s. */
  tick: () => Promise<void>;
  /** The process the launcher started: the CLI, or a wrapper that runs it (agents.<cli>.bin). */
  setCliPid: (pid: number) => void;
  close: () => Promise<void>;
}

/** One JSON message per line from a socket. */
export function onLines(c: net.Socket, fn: (msg: any) => void): void {
  let buf = "";
  c.setEncoding("utf-8");
  c.on("data", (d: string) => {
    buf += d;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) fn(JSON.parse(line));
    }
  });
}

const say = (c: net.Socket, m: unknown) => {
  if (!c.destroyed) c.write(`${JSON.stringify(m)}\n`);
};

/**
 * Whether a hook comes from another CLI of this kind, not the lane's: one started from the lane's shell in its folder
 * loads the same plugin (a second one between the hook and the process the launcher started), as does one started
 * elsewhere. `above`: the hook's ancestors, nearest first; none known (not Linux): the lane's.
 */
export function isForeign(above: Array<{ pid: number; cli: boolean }>, launched: number | undefined): boolean {
  if (launched === undefined || !above.length) return false;
  const at = above.findIndex((p) => p.pid === launched);
  return at < 0 || above.slice(0, at + 1).filter((p) => p.cli).length > 1;
}

let callSeq = 0;

/** Answer one MCP message; undefined for a notification. `running`: this connection's calls, by request id. */
export async function mcpAnswer(host: AgentHost, m: any, running: Map<unknown, AbortController>): Promise<any> {
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "notifications/cancelled") running.get(m.params?.requestId)?.abort();
  if (m.id === undefined || !m.method) return undefined;
  if (m.method === "initialize")
    return ok({
      protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: SERVER, version: "1" },
      instructions: "The Loom harness of this lane: trials, submissions, profiles, background jobs, notes, the work queue and messages to other lanes. Use these tools for anything they cover instead of shell commands.",
    });
  if (m.method === "ping") return ok({});
  if (m.method === "tools/list") return ok({ tools: host.listTools() });
  if (m.method === "tools/call") {
    const abort = new AbortController();
    running.set(m.id, abort);
    try {
      const id = m.params?._meta?.["claudecode/toolUseId"] ?? `mcp-${++callSeq}`;
      return ok(await host.callTool(id, String(m.params?.name), m.params?.arguments, abort.signal));
    } finally {
      running.delete(m.id);
    }
  }
  return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `no method ${m.method}` } };
}

export function serveHost(host: AgentHost, adapter: Adapter, socket: string, o: { log?: (l: string) => void; look?: () => Promise<AgentState>; now?: () => number } = {}): Promise<HostServer> {
  let waiter: net.Socket | undefined;
  let transcript: string | undefined;
  let cliPid: number | undefined;
  let lookedAt = 0;
  let idleLooks = 0;
  const now = o.now ?? Date.now;
  const open = new Set<net.Socket>();
  // One hook at a time, in the order they came: a Stop must not overtake the last tool's end.
  let last: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(fn: () => Promise<T>): Promise<T> => {
    const r = last.then(fn);
    last = r.catch(() => undefined);
    return r;
  };

  const onHook = async (c: net.Socket, m: any) => {
    let out: unknown;
    try {
      if (isForeign(m.pids ?? [], cliPid)) out = undefined;
      else {
        idleLooks = 0;
        transcript = adapter.transcript(m.payload ?? {}) ?? transcript;
        out = await inOrder(() => adapter.hook(host, m.hook, m.payload ?? {}));
      }
    } catch (e) {
      o.log?.(`hook ${m.hook}: ${(e as Error)?.stack ?? e}`);
      out = adapter.unreachable(m.hook);
    }
    say(c, { out });
  };

  const server = net.createServer((c) => {
    open.add(c);
    const running = new Map<unknown, AbortController>();
    c.on("error", () => {});
    c.on("close", () => {
      open.delete(c);
      if (waiter === c) waiter = undefined;
      for (const a of running.values()) a.abort();
    });
    onLines(c, (m) => {
      if (m.hook) void onHook(c, m);
      else if (m.wait) {
        if (waiter) say(waiter, { bye: true });
        waiter = c;
        host.maybeWake();
      } else if (m.mcp) void mcpAnswer(host, m.mcp, running).then((a) => a && say(c, { mcp: a }));
    });
  });

  const api: HostServer = {
    wake: () => {
      if (!waiter) return false;
      say(waiter, { wake: WAKE_LINE });
      waiter = undefined;
      return true;
    },
    tick: async () => {
      if (host.running && transcript && host.quietMs() >= QUIET_MS && adapter.interrupted(tailOf(transcript))) await inOrder(() => host.ended({ stopReason: "aborted" }));
      if (adapter.watchPane && o.look && host.running && host.quietMs() >= LOOK_MS && now() - lookedAt >= LOOK_MS) {
        lookedAt = now();
        const state = await o.look().catch(() => "unknown");
        if (state === "blocked") await inOrder(() => host.dialog("a tool call (loom-pi pane read shows it)"));
        idleLooks = state === "idle" || state === "done" ? idleLooks + 1 : 0;
        // An empty input box twice in a row, and no hook between: the run is over.
        if (idleLooks >= 2) await inOrder(() => host.ended({ stopReason: "aborted" }));
      }
      await host.tick();
    },
    setCliPid: (pid) => {
      cliPid = pid;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const c of open) c.end();
      }),
  };
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  fs.rmSync(socket, { force: true });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(socket, () => resolve(api));
  });
}
