/** What a CLI's adapter gives the agent host (lib/host/claude.ts, lib/host/agy.ts). */

import type { AgentHost } from "./host.ts";

/** The harness's MCP server and plugin name in the CLIs. */
export const SERVER = "loom";

export interface Adapter {
  /** One hook of the CLI: drives the host and returns the hook's JSON answer (undefined: no output). */
  hook(host: AgentHost, event: string, payload: any): Promise<unknown>;
  /** What the hook prints when the host cannot be reached (`refuse`: before a tool call, which then does not run). */
  unreachable(event: string): unknown;
  /** Whether the end of the session's transcript says the user interrupted the run: neither CLI has a hook for it. */
  interrupted(tail: string): boolean;
  /** Where the transcript is, from a hook's payload. */
  transcript(payload: any): string | undefined;
  /** Its hooks miss permission prompts and some ends of a run (a declined prompt): a quiet run's pane is looked at. */
  watchPane: boolean;
  /** Whether an idle agent is woken through a waiting hook (Claude Code's asyncRewake) instead of its input box. */
  waits: boolean;
}

export const HOST_DOWN = "the harness is restarting (its guard could not check this call): wait a few seconds and try again";

/** The lines of a JSONL tail that parse (its first line is usually cut). */
export const jsonLines = (tail: string): any[] =>
  tail.split("\n").flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
