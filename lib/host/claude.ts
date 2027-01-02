/**
 * Claude Code as a lane's agent: its hooks turned into the agent host's calls (docs/agents.md). Everything is given on
 * the command line (lib/host/launch.ts), so nothing is written to ~/.claude.
 *
 * Checked against 2.1.308: PostToolBatch's additionalContext reaches the model before its next request; Stop's continues
 * the run; an asyncRewake hook that exits 2 wakes an idle session; updatedInput without a decision rewrites the
 * command and still asks for permission. There is no hook for an interrupt (Esc) before 2.1.335: the transcript says so.
 */

import { type Adapter, HOST_DOWN, SERVER, jsonLines } from "./adapter.ts";
import type { AgentHost } from "./host.ts";

/** Claude Code's file and shell tools by pi's names, which the harness's extensions know. */
const NAMES: Record<string, string> = { Bash: "bash", Read: "read", Edit: "edit", Write: "write", NotebookEdit: "edit", Grep: "grep", Glob: "find" };
const OURS = `mcp__${SERVER}__`;

/** A Claude Code tool call as pi's extensions see it. */
export function piCall(tool: string, input: any = {}): { name: string; input: any; hosted: boolean } {
  if (tool.startsWith(OURS)) return { name: tool.slice(OURS.length), input: { ...input }, hosted: true };
  const name = NAMES[tool] ?? tool;
  const p = input.file_path ?? input.notebook_path ?? input.path;
  if (name === "bash") return { name, input: { command: String(input.command ?? ""), ...(input.timeout ? { timeout: Number(input.timeout) / 1000 } : {}) }, hosted: false };
  if (name === "edit") return { name, input: { path: p, edits: [{ oldText: input.old_string ?? "", newText: input.new_string ?? input.new_source ?? "" }] }, hosted: false };
  return { name, input: { ...input, ...(p === undefined ? {} : { path: p }) }, hosted: false };
}

/** The text of a tool's response: Bash's streams, an MCP or text answer, else its JSON. */
function resultText(r: any): string {
  if (typeof r === "string") return r;
  if (typeof r?.stdout === "string") return [r.stdout, r.stderr].filter(Boolean).join("\n");
  if (Array.isArray(r)) return r.map((c) => c?.text ?? "").join("\n");
  if (typeof r?.file?.content === "string") return r.file.content;
  return r === undefined ? "" : JSON.stringify(r);
}

const context = (event: string, text: string | undefined) => (text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : undefined);
const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

export const claude: Adapter = {
  waits: true,
  watchPane: false,

  async hook(host: AgentHost, event: string, p: any) {
    // A subagent's own tools go through the guard; its turns are not the lane's.
    const sub = !!p.agent_id;
    if (p.session_id && !sub) host.session(p.session_id);
    if (event === "PreToolUse") {
      const c = piCall(p.tool_name, p.tool_input);
      const r = await host.toolCall(p.tool_use_id, c.name, c.input);
      if (r.block) return deny(r.block);
      // The harness's own tools take the call as it came: MCP already has it.
      if (r.input?.command && c.name === "bash") return { hookSpecificOutput: { hookEventName: event, updatedInput: { ...p.tool_input, command: r.input.command } } };
      return undefined;
    }
    if (event === "PostToolUse" || event === "PostToolUseFailure") {
      const c = piCall(p.tool_name, p.tool_input);
      const failed = event === "PostToolUseFailure";
      const r = await host.toolDone(p.tool_use_id, c.name, c.input, failed ? String(p.error ?? "") : resultText(p.tool_response), failed, c.hosted);
      if (r.note) return context(event, r.note);
      // Only Bash's result can be replaced without knowing the tool's own shape; the others cut theirs themselves.
      if (r.text && !failed && c.name === "bash") return { hookSpecificOutput: { hookEventName: event, updatedToolOutput: { stdout: r.text, stderr: "", interrupted: false, isImage: false } } };
      return undefined;
    }
    if (sub) return undefined;
    if (event === "UserPromptSubmit") {
      const r = await host.begun(String(p.prompt ?? ""));
      return r.empty ? { decision: "block", reason: "the harness's message was already delivered" } : context(event, r.inject);
    }
    if (event === "PostToolBatch") return context(event, await host.nextRequest());
    if (event === "Stop") {
      const ownTask = (p.background_tasks ?? []).some((t: any) => t?.status === "running");
      return context(event, await host.ended({ text: p.last_assistant_message, ownTask }));
    }
    if (event === "StopFailure") {
      await host.ended({ stopReason: "error", text: "", errorMessage: [p.error, p.error_details, p.last_assistant_message].filter(Boolean).join(": ") });
      return undefined;
    }
    if (event === "PermissionRequest") {
      await host.dialog(`${p.tool_name}: ${String(p.tool_input?.command ?? p.tool_input?.file_path ?? "").split("\n")[0].slice(0, 160)}`);
      return undefined;
    }
    if (event === "SessionStart" && p.source === "compact") return context(event, await host.compacted());
    if (event === "SessionStart" && p.source === "clear") return context(event, await host.cleared());
    return undefined;
  },

  unreachable: (event) => (event === "PreToolUse" ? deny(HOST_DOWN) : undefined),

  interrupted(tail) {
    const last = jsonLines(tail).filter((e) => e.type === "user" || e.type === "assistant").at(-1);
    const c = last?.type === "user" ? last.message?.content : undefined;
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((x: any) => x?.text ?? "").join("") : "";
    return text.startsWith("[Request interrupted by user");
  },

  transcript: (p) => (p.agent_id ? undefined : p.transcript_path),
};
