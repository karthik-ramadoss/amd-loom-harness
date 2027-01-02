/**
 * The headless driver: run one task as a pi session without a human, and make
 * sure it ends with a result.
 *
 * Borrowed from weaver's trials: pi runs with stdin closed (an open pipe makes
 * `--mode json` wait for input forever), the task must finish with one
 * `LOOM_RESULT {json}` line, and a session that stops without it is continued.
 * Only continuations in which the agent did nothing count against the limit, so
 * a long session that hits the output limit while thinking but keeps working is
 * not cut off. A hard deadline always applies.
 *
 * With a budget, a result also says why the work ends: the task was bounded and all of it is done, something outside is
 * missing, or nothing more is justified now, with what stays open. A met target is a checkpoint: with budget left the
 * session goes on.
 */

import { type ChildProcess, spawn } from "node:child_process";

export const RESULT_RE = /^LOOM_RESULT\s+(\{.*\})\s*$/m;

export function parseResult(text: string): Record<string, unknown> | undefined {
  const m = RESULT_RE.exec(text);
  if (!m) return undefined;
  try {
    return JSON.parse(m[1]);
  } catch {
    return undefined;
  }
}

/** Why a headless run may end before its budget does. */
export const END_REASONS = ["complete", "blocked", "nothing-justified"] as const;

export const RESULT_INSTRUCTIONS = `When the work ends, end your final message with exactly one line:
LOOM_RESULT {"status": "ok" | "failed" | "stopped", "reason": "complete" | "blocked" | "nothing-justified", "summary": "<one sentence>", "open": ["<what is still open>"], "champion": "<label or null>"}
complete: the task was bounded and all of it is done. blocked: something outside is missing. nothing-justified: no further step is worth its cost now, and "open" lists what would be next. A target met, a percentage gained or a reference beaten is a checkpoint, not a reason: while there is budget, go on.
Nobody is watching: do not ask questions; decide, record your reasoning with loom_note, and continue.`;

export function buildTaskPrompt(task: string, orientation?: string): string {
  return [orientation ? `${orientation}\n\n---\n` : "", `# Task\n${task.trim()}`, "", RESULT_INSTRUCTIONS].join("\n");
}

export function continuePrompt(stopReason: string | undefined): string {
  const why =
    stopReason === "length"
      ? "Your last reply hit the output limit. Think briefly, then act with a tool call."
      : "You stopped without the LOOM_RESULT line.";
  return `${why} Continue from where you are (loom_status shows the state), and end your final message with the LOOM_RESULT line.`;
}

/** What is missing for a result to end a run that still has budget, or undefined when it may. */
export function endsTooEarly(r: Record<string, unknown>): string | undefined {
  if (r.status === "failed" || r.status === "stopped") return undefined;
  if (!(END_REASONS as readonly unknown[]).includes(r.reason)) return `it gives no reason to end (${END_REASONS.join(", ")})`;
  if (r.reason === "nothing-justified" && !(Array.isArray(r.open) && r.open.length)) return 'it says that nothing more is justified without listing what is still open ("open")';
  return undefined;
}

export const goOnPrompt = (why: string, leftMs: number) =>
  `Your result is recorded as a checkpoint, and ${Math.round(leftMs / 60_000)} minutes of the budget are left: ${why}. Go on: what prevents this from being faster now, and what shows that it has to be so? Work the largest opening (another level, a ceiling's assumption, a combination of small exact changes). End with the LOOM_RESULT line again when the budget is spent or one of its reasons holds.`;

export interface SessionResult {
  result?: Record<string, unknown>;
  finalText: string;
  stopReason?: string;
  toolCalls: number;
  outputTokens: number;
  timedOut: boolean;
  exitCode: number | null;
  seconds: number;
}

export interface SessionOpts {
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs?: number;
  onEvent?: (e: any) => void;
  spawnFn?: typeof spawn;
  now?: () => number;
}

/** One `pi --mode json` run. Reads the event stream; stdin is closed. */
export function runPiSession(o: SessionOpts): Promise<SessionResult> {
  const now = o.now ?? Date.now;
  const t0 = now();
  return new Promise((resolve, reject) => {
    const child: ChildProcess = (o.spawnFn ?? spawn)(o.cmd, o.args, { cwd: o.cwd, env: { ...process.env, ...o.env } as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    let finalText = "";
    let stopReason: string | undefined;
    let toolCalls = 0;
    let outputTokens = 0;
    let timedOut = false;
    let buf = "";
    const onLine = (line: string) => {
      let e: any;
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      o.onEvent?.(e);
      if (e.type === "tool_execution_start") toolCalls++;
      if (e.type === "message_end" && e.message?.role === "assistant") {
        stopReason = e.message.stopReason;
        outputTokens += Number(e.message.usage?.output ?? 0);
        const texts = (e.message.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text ?? "");
        if (texts.some((t: string) => t.trim())) finalText = texts.join("\n");
      }
    };
    child.stdout!.on("data", (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        onLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr!.resume();
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 5000).unref();
        }, o.timeoutMs)
      : undefined;
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (buf.trim()) onLine(buf);
      resolve({ result: parseResult(finalText), finalText, stopReason, toolCalls, outputTokens, timedOut, exitCode: code, seconds: (now() - t0) / 1000 });
    });
  });
}

export interface TaskOpts extends Omit<SessionOpts, "args"> {
  /** pi arguments without the prompt; the driver appends `--continue` and the prompt. */
  baseArgs: string[];
  prompt: string;
  /** Idle (no tool call) continuations allowed before giving up. */
  maxIdleContinues?: number;
  maxTurns?: number;
  deadlineMs?: number;
  /** The time the task was given, when the deadline has slack on top: how much is left is told and judged by this. */
  budgetMs?: number;
  log?: (msg: string) => void;
}

export interface TaskResult {
  status: "ok" | "failed" | "stopped" | "no-result" | "timeout";
  result?: Record<string, unknown>;
  sessions: number;
  toolCalls: number;
  outputTokens: number;
  seconds: number;
}

export async function runTask(o: TaskOpts): Promise<TaskResult> {
  const now = o.now ?? Date.now;
  const start = now();
  const log = o.log ?? (() => {});
  const maxIdle = o.maxIdleContinues ?? 3;
  const maxTurns = o.maxTurns ?? 20;
  let prompt = o.prompt;
  let cont = false;
  let idle = 0;
  let toolCalls = 0;
  let outputTokens = 0;
  let sessions = 0;
  /** The last result that was taken as a checkpoint: what the run returns when it ends without a later one. */
  let checkpoint: Record<string, unknown> | undefined;
  const end = (status: TaskResult["status"], result = checkpoint): TaskResult => ({ status: checkpoint && result === checkpoint ? "ok" : status, ...(result ? { result } : {}), sessions, toolCalls, outputTokens, seconds: (now() - start) / 1000 });
  for (let turn = 0; turn < maxTurns; turn++) {
    const left = o.deadlineMs ? o.deadlineMs - (now() - start) : undefined;
    if (left !== undefined && left <= 0) return end("timeout");
    const r = await runPiSession({ ...o, args: [...o.baseArgs, ...(cont ? ["--continue"] : []), prompt], timeoutMs: left });
    sessions++;
    toolCalls += r.toolCalls;
    outputTokens += r.outputTokens;
    if (r.result) {
      // With a tenth of the budget left or less, or a session that did nothing since the last result, it stands.
      const budget = o.budgetMs ?? o.deadlineMs ?? 0;
      const leftNow = budget - (now() - start);
      const early = budget && leftNow > budget / 10 ? endsTooEarly(r.result) : undefined;
      if (!early || (checkpoint && r.toolCalls === 0)) {
        const s = String(r.result.status ?? "ok");
        return end(s === "failed" ? "failed" : s === "stopped" ? "stopped" : "ok", r.result);
      }
      checkpoint = r.result;
      log(`a result with ${Math.round(leftNow / 60_000)} min of budget left: ${early}; going on`);
      prompt = goOnPrompt(early, leftNow);
      cont = true;
      continue;
    }
    if (r.timedOut) return end("timeout");
    idle = r.toolCalls === 0 ? idle + 1 : 0;
    if (idle >= maxIdle) return end("no-result");
    log(`no LOOM_RESULT yet (stop: ${r.stopReason}); continuing (${r.toolCalls === 0 ? `idle ${idle}/${maxIdle}` : "still working"})`);
    prompt = continuePrompt(r.stopReason);
    cont = true;
  }
  return end("no-result");
}
