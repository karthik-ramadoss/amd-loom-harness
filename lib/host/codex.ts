/**
 * Codex (OpenAI's Codex CLI) as a lane's agent: its hooks turned into the agent host's calls (docs/agents.md). Hooks, the
 * MCP server and the lane's prompt go on its command line as config overrides (lib/host/launch.ts), so nothing is
 * written to ~/.codex.
 *
 * Checked against 0.180.0: hooks given with -c run under --dangerously-bypass-hook-trust; PreToolUse's deny blocks the
 * call; PostToolUse's additionalContext reaches the model before its next request and its `decision: "block"` replaces
 * the result; a Stop answered `decision: "block"` goes on with the reason as the next prompt; SessionStart says
 * `compact` after a compaction; an interrupt (Esc) has its own hook. Nothing outside its input box wakes an idle
 * session (an async hook's output waits for the next turn), so the host types into its pane, as for agy.
 */

import { type Adapter, HOST_DOWN, SERVER } from "./adapter.ts";
import type { AgentHost } from "./host.ts";

const OURS = `mcp__${SERVER}__`;

/** The files an apply_patch call touches: its Add, Update and Delete headers and the targets of moves. */
export function patchPaths(patch: string): string[] {
  const out: string[] = [];
  for (const m of String(patch ?? "").matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) out.push(m[1].trim());
  return [...new Set(out)];
}

/** A Codex tool call as pi's extensions see it: its shell is bash, apply_patch names the files it edits. */
export function piCall(tool: string, input: any = {}): { name: string; input: any; hosted: boolean } {
  if (tool.startsWith(OURS)) return { name: tool.slice(OURS.length), input: { ...input }, hosted: true };
  if (tool === "Bash") return { name: "bash", input: { command: String(input?.command ?? "") }, hosted: false };
  if (tool === "apply_patch") return { name: "apply_patch", input: { command: String(input?.command ?? ""), paths: patchPaths(input?.command) }, hosted: false };
  return { name: tool, input: { ...input }, hosted: false };
}

/** Bash's result is its text; anything else, as JSON. */
const resultText = (r: any): string => (typeof r === "string" ? r : r === undefined ? "" : JSON.stringify(r));

const context = (event: string, text: string | undefined) => (text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : undefined);
const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
const joined = (...parts: Array<string | undefined>) => parts.filter(Boolean).join("\n\n") || undefined;

/** Hosts whose lane ran a tool since the model was last asked: the next request closes that turn. */
const toolsRan = new WeakSet<AgentHost>();

export const codex: Adapter = {
  waits: false,
  watchPane: false,

  async hook(host: AgentHost, event: string, p: any) {
    // A subagent's own tools go through the guard; its turns are not the lane's (it shares the lane's session id).
    const sub = !!p.agent_id;
    if (p.session_id && !sub) host.session(p.session_id);
    if (event === "PreToolUse") {
      const c = piCall(p.tool_name, p.tool_input);
      const r = await host.toolCall(p.tool_use_id, c.name, c.input);
      if (r.block) return deny(r.block);
      if (r.input?.command && c.name === "bash") return { hookSpecificOutput: { hookEventName: event, permissionDecision: "allow", updatedInput: { ...p.tool_input, command: r.input.command } } };
      return undefined;
    }
    if (event === "PostToolUse") {
      const c = piCall(p.tool_name, p.tool_input);
      const r = await host.toolDone(p.tool_use_id, c.name, c.input, resultText(p.tool_response), false, c.hosted);
      if (sub) return r.text && c.name === "bash" ? { decision: "block", reason: r.text } : context(event, r.note);
      toolsRan.add(host);
      // Steers go in with the tool's result: Codex has no hook between a batch of tools and the next request that can add to it.
      const steer = await host.steers();
      if (r.text && c.name === "bash") return { decision: "block", reason: joined(r.text, steer) };
      return context(event, joined(r.note, steer));
    }
    if (sub) return undefined;
    if (event === "PreModelRequest") {
      // Only a count of turns: this hook cannot add to the request.
      if (toolsRan.delete(host)) await host.nextRequest(false);
      return undefined;
    }
    if (event === "UserPromptSubmit") {
      const r = await host.begun(String(p.prompt ?? ""));
      return r.empty ? { decision: "block", reason: "the harness's message was already delivered" } : context(event, r.inject);
    }
    if (event === "Stop") {
      toolsRan.delete(host);
      const next = await host.ended({ text: String(p.last_assistant_message ?? "") });
      return next ? { decision: "block", reason: next } : undefined;
    }
    if (event === "Interrupt") {
      toolsRan.delete(host);
      await host.ended({ stopReason: "aborted" });
      return undefined;
    }
    if (event === "PermissionRequest") {
      await host.dialog(`${p.tool_name}: ${String(p.tool_input?.command ?? p.tool_input?.description ?? "").split("\n")[0].slice(0, 160)}`);
      return undefined;
    }
    if (event === "SessionStart" && p.source === "compact") return context(event, await host.compacted());
    if (event === "SessionStart" && p.source === "clear") return context(event, await host.cleared());
    return undefined;
  },

  unreachable: (event) => (event === "PreToolUse" ? deny(HOST_DOWN) : undefined),

  // Interrupt has a hook of its own.
  interrupted: () => false,

  transcript: (p) => (p.agent_id ? undefined : (p.transcript_path ?? undefined)),
};
