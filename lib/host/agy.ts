/**
 * agy (Antigravity CLI) as a lane's agent: its hooks turned into the agent host's calls (docs/agents.md). The hooks, the
 * MCP server and the lane's prompt are a plugin in the workspace (.agents/plugins/loomhost, lib/host/launch.ts).
 *
 * Checked against 1.6.4: PreInvocation's injectSteps reach the model before its next request, a Stop answered "continue"
 * goes on, and `{}` leaves agy's own permission prompt in place. It starts its MCP servers with the first message, and that
 * turn has none of their tools, however long its hooks take; so a lane opens with a turn of its own (OPENING). It has no hook for an interrupt (Esc), a permission
 * prompt or a compaction, and nothing outside its input box wakes it.
 */

import * as fs from "node:fs";
import { type Adapter, HOST_DOWN, SERVER, jsonLines } from "./adapter.ts";
import type { AgentHost } from "./host.ts";

/** The workspace plugin's folder name; agy calls its MCP server `<plugin>_<server>`. */
export const PLUGIN = "loomhost";
export const AGY_SERVER = `${PLUGIN}_${SERVER}`;

/** The first message of a session, given with agy's -i: the harness's tools are there from the next turn on. */
export const OPENING = "[loom] This lane is starting. Reply READY and nothing else; your work comes in the next message.";

const NAMES: Record<string, string> = { run_command: "bash", read_file: "read", view_file: "read", edit_file: "edit", write_file: "write", grep_search: "grep", list_dir: "ls", list_directory: "ls", file_search: "find" };

/** An agy tool call as pi's extensions see it. */
export function piCall(tool: string, args: any = {}): { name: string; input: any; hosted: boolean } {
  if (tool === "call_mcp_tool" && args.ServerName === AGY_SERVER) return { name: String(args.ToolName), input: { ...(args.Arguments ?? {}) }, hosted: true };
  const name = NAMES[tool] ?? tool;
  if (name === "bash") return { name, input: { command: String(args.CommandLine ?? "") }, hosted: false };
  if (name === "edit") return { name, input: { path: args.Path, edits: (args.Edits ?? [args]).map((e: any) => ({ oldText: e.Target ?? "", newText: e.Replacement ?? "" })) }, hosted: false };
  if (name === "write") return { name, input: { path: args.Path, content: args.Content }, hosted: false };
  const p = args.Path ?? args.SearchPath ?? args.DirectoryPath;
  return { name, input: { ...args, ...(p === undefined ? {} : { path: p }) }, hosted: false };
}

const inject = (text: string | undefined) => (text ? { injectSteps: [{ userMessage: text }] } : {});
const deny = (reason: string) => ({ decision: "deny", reason });

/** The last `bytes` of a file as text ("" when it cannot be read). */
export function tailOf(file: string, bytes = 65_536): string {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(bytes, size));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      return buf.toString("utf-8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

/** What the agent said last: Stop does not carry it, the transcript does. */
export const lastText = (tail: string): string => String(jsonLines(tail).filter((e) => e.type === "PLANNER_RESPONSE" && e.content).at(-1)?.content ?? "");

export const agy: Adapter = {
  waits: false,
  watchPane: true,

  async hook(host: AgentHost, event: string, p: any) {
    // A subagent's own tools go through the guard; its turns are not the lane's.
    const sub = !!p.rootConversationId && p.rootConversationId !== p.conversationId;
    if (p.conversationId && !sub) host.session(p.conversationId);
    if (event === "PreToolUse") {
      const c = piCall(p.toolCall?.name, p.toolCall?.args);
      const r = await host.toolCall(p.toolCall?.id, c.name, c.input);
      if (r.block) return deny(r.block);
      return r.input?.command && c.name === "bash" ? { overwrite: { CommandLine: r.input.command } } : {};
    }
    if (event === "PostToolUse") {
      const c = piCall(p.toolCall?.name, p.toolCall?.args);
      const result = String(p.result ?? p.error ?? "");
      const r = await host.toolDone(p.toolCall?.id, c.name, c.input, result, !!p.error, c.hosted);
      return r.text ? { overwriteResult: r.text } : r.note ? { overwriteResult: `${result}\n${r.note}` } : {};
    }
    if (sub) return {};
    if (String(p.lastUserInput ?? "").includes(OPENING)) {
      // Not a run of the lane's: messages wait for its end.
      if (event === "Stop") host.holdWakes(1000);
      return {};
    }
    if (event === "PreInvocation") {
      // 0: a prompt started this run. Later ones follow tool results, or a Stop that was continued.
      if (Number(p.invocationNum ?? 0) > 0) return inject(await host.nextRequest());
      const r = await host.begun(String(p.lastUserInput ?? ""));
      return r.empty ? { terminationBehavior: "terminate" } : inject(r.inject);
    }
    if (event === "Stop") {
      const why = String(p.terminationReason ?? "");
      const stopReason = why === "USER_CANCELED" ? "aborted" : why === "ERROR" || p.error ? "error" : "stop";
      const next = await host.ended({ stopReason, text: lastText(tailOf(String(p.transcriptPath ?? ""))), ownTask: p.fullyIdle === false, ...(p.error ? { errorMessage: String(p.error) } : {}) });
      return next ? { decision: "continue", reason: next } : {};
    }
    return {};
  },

  unreachable: (event) => (event === "PreToolUse" ? deny(HOST_DOWN) : {}),

  // A step the user cancelled is the transcript's last line.
  interrupted: (tail) => jsonLines(tail).at(-1)?.status === "CANCELED",

  transcript: (p) => (p.rootConversationId && p.rootConversationId !== p.conversationId ? undefined : p.transcriptPath),
};
