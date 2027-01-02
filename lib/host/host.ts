/**
 * The agent host: the harness's pi extensions running for a session that is not pi (docs/agents.md).
 *
 * A lane can run on Claude Code or agy (Antigravity CLI). Its tools, inbox, mail, auto-continue, guard and stall
 * detection are the same extensions a pi lane loads (extensions/*.ts): this class is the part of pi's extension API
 * they use, in a process of its own beside the CLI. An adapter (lib/host/claude.ts, lib/host/agy.ts) turns the CLI's
 * hooks into the calls below, and the messages these return into the CLI's hook answers; the tools are served over MCP
 * (lib/host/server.ts).
 *
 * Messages follow pi's rules: a steer goes in after the current tool calls, a followUp when the run ends (it continues
 * the run), nextTurn with whatever starts the next run; a triggerTurn message to an idle agent wakes it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Value } from "typebox/value";
import { intentBrief } from "../campaignfile.ts";
import { loadConfig } from "../config.ts";
import { standingRules } from "../inbox.ts";

export type DeliverAs = "steer" | "followUp" | "nextTurn";

export interface Queued {
  content: string;
  as: DeliverAs;
  trigger: boolean;
}

/** What wakes an idle agent: a line in its input that carries no message itself (the hook of that turn delivers it). */
export const WAKE_LINE = "[loom] The harness has messages for you: they are in this turn's context.";

/** Claude Code cuts a hook's text at 10,000 characters: a longer message is kept whole in a file and named. */
const MAX_TEXT = 9500;

/** After the user interrupts, how long a waiting message leaves the input to them. */
const INTERRUPT_HOLD_MS = 60_000;
/** An agent that stopped to wait on its own background task is taken as settled after this long. */
const OWN_TASK_MS = 10 * 60_000;
/** A wake that started no run is sent again after this long. */
const REWAKE_MS = 30_000;

export interface HostOptions {
  cwd: string;
  /** The extensions' default exports, in the manifest's order. */
  extensions: Array<(pi: any) => void>;
  stateDir: string;
  /** Wake the idle agent; false when it could not be done now (tried again on the next tick). */
  wake?: () => boolean | Promise<boolean>;
  /** The harness asked for a reload of its code (loom-pi reload). */
  onReload?: () => void;
  onSession?: (id: string) => void;
  log?: (line: string) => void;
  now?: () => number;
  /**
   * A one-shot's tools (lib/host/oneshot.ts), by pi's names: any other tool of the CLI's own is refused. The harness's
   * tools this host serves are always allowed. Unset: every tool.
   */
  allow?: string[];
}

const textOf = (content: any): string => (Array.isArray(content) ? content : []).map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n");

export class AgentHost {
  running = false;
  readonly tools = new Map<string, any>();
  sessionId: string | undefined;
  private readonly o: HostOptions;
  private readonly now: () => number;
  private readonly handlers = new Map<string, Array<(e: any, ctx: any) => unknown>>();
  private readonly commands = new Map<string, any>();
  private active = new Set<string>();
  private queue: Queued[] = [];
  /** The CLI's tool calls in flight, by its id (from its hooks). */
  private readonly calls = new Map<string, string>();
  /** The harness tools this host is running (from MCP): a call's MCP request need not carry its hooks' id. */
  private readonly runs = new Set<AbortController>();
  private turnOpen = false;
  /** agent_settled is being decided: what it sends continues the run instead of waking the agent. */
  private settling = false;
  /** The run stopped, but a background task of the CLI's own will start it again: not settled yet. */
  private unsettled: { message: any; since: number } | undefined;
  private wokenAt = 0;
  private holdUntil = 0;
  private prompting = false;
  /** When the CLI last showed a sign of life (a hook, a tool call). */
  lastEventAt: number;
  readonly ctx: any;

  constructor(o: HostOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.lastEventAt = this.now();
    const log = (m: unknown) => o.log?.(String(m));
    this.ctx = {
      cwd: o.cwd,
      mode: "tui",
      hasUI: false,
      ui: { notify: log, setStatus: () => {} },
      isIdle: () => !this.running,
      hasPendingMessages: () => this.queue.some((m) => m.as !== "nextTurn"),
      sessionManager: { getSessionId: () => this.sessionId, getSessionFile: () => undefined, getBranch: () => [] },
      // No compact: Claude Code and agy compact on their own (extensions/compaction.ts and supervise.ts check for it).
      reload: async () => o.onReload?.(),
      // Neither CLI takes a new session from outside: the orientation goes into the one there is.
      newSession: async (n: any) => n?.withSession?.({ sendMessage: async (m: any, opts: any) => this.send(m, opts) }),
    };
    for (const ext of o.extensions) ext(this.pi());
  }

  /** The CLI's session id, as its hooks name it: a restart resumes this session (lib/host/launch.ts resumeArgs). */
  session(id: string): void {
    if (id === this.sessionId) return;
    this.sessionId = id;
    this.o.onSession?.(id);
  }

  /** The part of pi's ExtensionAPI the harness's extensions use. */
  private pi(): any {
    return {
      on: (event: string, fn: (e: any, ctx: any) => unknown) => {
        this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
        return () => this.handlers.set(event, (this.handlers.get(event) ?? []).filter((f) => f !== fn));
      },
      registerTool: (t: any) => {
        this.tools.set(t.name, t);
        this.active.add(t.name);
      },
      registerCommand: (name: string, c: any) => this.commands.set(name, c),
      getActiveTools: () => [...this.active],
      setActiveTools: (names: string[]) => {
        this.active = new Set(names.filter((n) => this.tools.has(n)));
      },
      sendMessage: (m: any, opts: any) => this.send(m, opts),
      sendUserMessage: (content: any, opts: any = {}) => {
        const text = typeof content === "string" ? content : textOf(content);
        const cmd = /^\/([\w-]+)\s*(.*)$/s.exec(text);
        const c = opts.expandPromptTemplates && cmd ? this.commands.get(cmd[1]) : undefined;
        if (c) void Promise.resolve(c.handler(cmd![2], this.ctx)).catch((e) => this.o.log?.(`/${cmd![1]}: ${e?.message ?? e}`));
        else this.send({ content: text }, { deliverAs: opts.deliverAs ?? "followUp", triggerTurn: true });
      },
    };
  }

  private send(m: { content: any }, opts: { deliverAs?: DeliverAs; triggerTurn?: boolean } = {}): void {
    const content = typeof m.content === "string" ? m.content : textOf(m.content);
    if (!content.trim()) return;
    this.queue.push({ content, as: opts.deliverAs ?? "steer", trigger: !!opts.triggerTurn });
    this.maybeWake();
  }

  /** Run an event's handlers in order; the last answer that is not undefined, as pi returns it. */
  private async emit(event: string, e: any = {}): Promise<any> {
    let out: any;
    for (const fn of this.handlers.get(event) ?? []) {
      try {
        const r: any = await fn({ type: event, ...e }, this.ctx);
        if (r !== undefined) out = r;
        // A tool call one handler blocked is blocked.
        if (event === "tool_call" && r?.block) return r;
      } catch (err) {
        this.o.log?.(`${event}: ${(err as Error)?.stack ?? err}`);
      }
    }
    return out;
  }

  /** Take the queued messages for these moments, as one text (undefined when there are none). */
  private take(as: DeliverAs[]): string | undefined {
    const got = this.queue.filter((m) => as.includes(m.as));
    if (!got.length) return undefined;
    this.queue = this.queue.filter((m) => !as.includes(m.as));
    return this.fit(got.map((m) => m.content).join("\n\n"));
  }

  private fit(text: string): string {
    if (text.length <= MAX_TEXT) return text;
    const file = path.join(this.o.stateDir, "host", "messages", `${new Date(this.now()).toISOString().replace(/[:.]/g, "")}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return `${text.slice(0, MAX_TEXT - 400)}\n[... ${text.length - MAX_TEXT + 400} more characters: read ${file}]`;
  }

  /* ---------------------------------------------------------------------------------------- */
  /* the session                                                                               */

  async start(reason: "startup" | "reload" = "startup"): Promise<void> {
    await this.emit("session_start", { reason });
  }

  async shutdown(): Promise<void> {
    for (const r of this.runs) r.abort();
    await this.emit("session_shutdown");
  }

  /** The harness's prompt for this session (lib/prompt.ts through supervise's before_agent_start), as text. */
  async prompt(extra: string[] = []): Promise<string> {
    const options: any = { selectedTools: [...this.active], toolGuidelines: Object.fromEntries([...this.tools].filter(([, t]) => t.promptGuidelines?.length).map(([n, t]) => [n, t.promptGuidelines])), sections: {} };
    await this.emit("before_agent_start", { systemPromptOptions: options });
    return [options.customPrompt, ...extra, ...Object.entries(options.sections).map(([k, v]) => `<${k}>\n${v}\n</${k}>`)].filter(Boolean).join("\n\n");
  }

  /** The tools on offer now (features and recipes that are off hide theirs), as MCP lists them. */
  listTools(): Array<{ name: string; description: string; inputSchema: unknown }> {
    return [...this.active].map((n) => this.tools.get(n)).map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters }));
  }

  /* ---------------------------------------------------------------------------------------- */
  /* a run                                                                                     */

  /** A sign of life from the CLI. A run this host did not see start (it was restarted meanwhile) counts from here. */
  private async alive(): Promise<void> {
    this.lastEventAt = this.now();
    if (!this.running) await this.begin();
  }

  private async begin(): Promise<void> {
    this.running = true;
    this.unsettled = undefined;
    this.wokenAt = 0;
    this.holdUntil = 0;
    await this.emit("agent_start");
    await this.openTurn();
  }

  private async openTurn(): Promise<void> {
    if (this.turnOpen) return;
    this.turnOpen = true;
    await this.emit("turn_start");
  }

  private async closeTurn(message: any = {}): Promise<void> {
    if (!this.turnOpen) return;
    this.turnOpen = false;
    await this.emit("turn_end", { message });
  }

  /**
   * A prompt starts a run: the user's, or the harness's own wake-up (WAKE_LINE in it). Returns every waiting message for
   * its context; `empty` when a wake-up found nothing left to deliver.
   */
  async begun(prompt: string): Promise<{ inject?: string; empty?: boolean }> {
    const own = prompt.includes(WAKE_LINE);
    this.lastEventAt = this.now();
    if (own && !this.running && !this.queue.length) return { empty: true };
    this.prompting = true;
    try {
      await this.emit("input", { text: prompt, source: own ? "extension" : "interactive" });
      await this.dialogClosed();
      if (!this.running) await this.begin();
      return { inject: this.take(["steer", "followUp", "nextTurn"]) };
    } finally {
      this.prompting = false;
    }
  }

  /** No wake for `ms` (0: at once again): the input is somebody else's for now. */
  holdWakes(ms: number): void {
    this.holdUntil = this.now() + ms;
    this.wokenAt = 0;
  }

  /**
   * The current tool calls are done and the model is asked again: returns the steers for it. `deliver` false: only the
   * turn is counted, for a CLI that hands the steers over with each tool's result (steers).
   */
  async nextRequest(deliver = true): Promise<string | undefined> {
    await this.alive();
    await this.closeTurn();
    const inject = deliver ? this.take(["steer"]) : undefined;
    await this.openTurn();
    return inject;
  }

  /** The steers waiting now, for a tool's result (Codex: no hook between its tools and the next request adds context). */
  async steers(): Promise<string | undefined> {
    await this.alive();
    return this.take(["steer"]);
  }

  /**
   * The CLI is about to stop. Returns the message that continues the run (a queued one, or what the supervisor sends on
   * agent_settled), or undefined when the agent is idle now. `ownTask`: it waits on a background task of its own, whose
   * end starts it again; a message still wakes it, but the supervisor does not take it as out of work.
   */
  async ended(last: { text?: string; stopReason?: "stop" | "error" | "aborted"; errorMessage?: string; ownTask?: boolean } = {}): Promise<string | undefined> {
    this.lastEventAt = this.now();
    const stopReason = last.stopReason ?? "stop";
    if (stopReason === "aborted") for (const r of this.runs) r.abort();
    for (const id of [...this.calls.keys()]) await this.closeCall(id, true);
    await this.dialogClosed();
    if (!this.running) await this.begin();
    const message = { role: "assistant", stopReason, errorMessage: last.errorMessage, content: [{ type: "text", text: last.text ?? "" }] };
    await this.closeTurn(message);
    // Messages that came during the run go first: pi runs them before the run counts as settled.
    const next = stopReason === "stop" ? this.take(["steer", "followUp"]) : undefined;
    if (next) {
      await this.openTurn();
      return next;
    }
    this.running = false;
    if (last.ownTask && stopReason === "stop") {
      this.unsettled = { message, since: this.now() };
      return undefined;
    }
    return this.settle(message, stopReason);
  }

  /** The run is over: the supervisor decides what is next. Returns the message that continues it, if it sent one. */
  private async settle(message: any, stopReason: string): Promise<string | undefined> {
    this.unsettled = undefined;
    await this.emit("agent_end", { messages: [message] });
    if (stopReason === "aborted") this.holdUntil = this.now() + INTERRUPT_HOLD_MS;
    this.settling = true;
    try {
      await this.emit("agent_settled", { aborted: stopReason === "aborted" });
    } finally {
      this.settling = false;
    }
    if (stopReason === "stop" && this.queue.some((m) => m.trigger)) {
      const cont = this.take(["steer", "followUp"]);
      if (cont) {
        await this.begin();
        return cont;
      }
    }
    this.maybeWake();
    return undefined;
  }

  /** The CLI compacted: the harness's state for the fresh context (extensions/compaction.ts adds it as nextTurn). */
  async compacted(): Promise<string | undefined> {
    this.lastEventAt = this.now();
    await this.emit("session_compact", {});
    const rules = standingRules(this.o.stateDir);
    if (rules.length) this.queue.push({ content: `Standing rules from the user (they stay in force):\n${rules.map((r) => `- ${r}`).join("\n")}`, as: "nextTurn", trigger: false });
    // Its system prompt has what the project was for when it started.
    const intent = intentBrief(loadConfig(this.o.cwd));
    if (intent) this.queue.push({ content: intent, as: "nextTurn", trigger: false });
    return this.take(["nextTurn"]);
  }

  /** Every 2 s: an agent waiting on its own task too long is settled, and a wake that did not take is tried again. */
  async tick(): Promise<void> {
    const u = this.unsettled;
    if (u && !this.running && this.now() - u.since >= OWN_TASK_MS) {
      // No hook is waiting for the answer: what the supervisor sends wakes the agent.
      this.unsettled = undefined;
      await this.emit("agent_end", { messages: [u.message] });
      await this.emit("agent_settled", { aborted: false });
    }
    this.maybeWake();
  }

  /** Wake the agent when it is idle and a message asks for a turn. */
  maybeWake(): void {
    const t = this.now();
    if (this.running || this.settling || this.prompting || !this.o.wake || t < this.holdUntil) return;
    if (!this.queue.some((m) => m.trigger) || (this.wokenAt && t - this.wokenAt < REWAKE_MS)) return;
    this.wokenAt = t;
    void Promise.resolve(this.o.wake()).then(
      (ok) => {
        if (!ok) this.wokenAt = 0;
      },
      (e) => {
        this.wokenAt = 0;
        this.o.log?.(`wake: ${e?.message ?? e}`);
      },
    );
  }

  /* ---------------------------------------------------------------------------------------- */
  /* tools                                                                                     */

  /** Before a tool call, the CLI's own or the harness's: a refusal, or the input when a handler rewrote it. */
  async toolCall(id: string, name: string, input: any): Promise<{ block?: string; input?: any }> {
    await this.alive();
    if (this.o.allow && !this.o.allow.includes(name) && !this.tools.has(name)) return { block: `this run has no ${name} tool: it may use ${this.o.allow.join(", ") || "none of the CLI's own tools"}` };
    const before = JSON.stringify(input);
    this.calls.set(id, name);
    await this.emit("tool_execution_start", { toolCallId: id, toolName: name, args: input });
    const r = await this.emit("tool_call", { toolCallId: id, toolName: name, input });
    if (r?.block) {
      await this.closeCall(id, true, String(r.reason ?? "refused by the harness"));
      return { block: String(r.reason ?? "refused by the harness") };
    }
    return JSON.stringify(input) === before ? {} : { input };
  }

  /**
   * After a tool call: `text` when a handler replaced the result (a spill), `note` when it only added to it (an edit
   * hint). `hosted`: a harness tool, whose result went through the handlers when it ran (callTool).
   */
  async toolDone(id: string, name: string, input: any, result: string, isError: boolean, hosted = false): Promise<{ text?: string; note?: string }> {
    await this.alive();
    await this.dialogClosed();
    const content = hosted ? undefined : await this.resultHandlers(id, name, input, [{ type: "text", text: result }], isError);
    await this.closeCall(id, isError, result);
    if (!content) return {};
    const text = textOf(content);
    return text.startsWith(result) ? { note: text.slice(result.length).trim() } : { text };
  }

  private async resultHandlers(id: string, name: string, input: any, content: any[], isError: boolean): Promise<any[] | undefined> {
    let cur = content;
    for (const fn of this.handlers.get("tool_result") ?? []) {
      try {
        const r: any = await fn({ type: "tool_result", toolCallId: id, toolName: name, input, content: cur, isError }, this.ctx);
        if (r?.content) cur = r.content;
      } catch (e) {
        this.o.log?.(`tool_result: ${(e as Error)?.stack ?? e}`);
      }
    }
    return cur === content ? undefined : cur;
  }

  private async closeCall(id: string, isError: boolean, result = ""): Promise<void> {
    const name = this.calls.get(id);
    if (name === undefined) return;
    this.calls.delete(id);
    await this.emit("tool_execution_end", { toolCallId: id, toolName: name, isError, result: { content: [{ type: "text", text: result }] } });
  }

  /** Run a harness tool (MCP tools/call). */
  async callTool(id: string, name: string, args: any, signal?: AbortSignal): Promise<{ content: any[]; isError: boolean }> {
    this.lastEventAt = this.now();
    const fail = (text: string) => ({ content: [{ type: "text", text }], isError: true });
    const tool = this.active.has(name) ? this.tools.get(name) : undefined;
    if (!tool) return fail(`no tool ${name} here (it may be turned off in loom-distro.json)`);
    let input = args ?? {};
    try {
      input = Value.Convert(tool.parameters, structuredClone(input));
    } catch {
      // checked below as it came
    }
    if (!Value.Check(tool.parameters, input)) {
      const errs = [...Value.Errors(tool.parameters, input)].slice(0, 5).map((e: any) => `${e.instancePath || e.path || "/"}: ${e.message}`);
      return fail(`invalid arguments for ${name}: ${errs.join("; ")}`);
    }
    const run = new AbortController();
    signal?.addEventListener("abort", () => run.abort(), { once: true });
    this.runs.add(run);
    let content: any[];
    let isError = false;
    try {
      const r = await tool.execute(id, input, run.signal, undefined, this.ctx);
      content = r?.content ?? [];
      isError = !!r?.isError;
    } catch (e) {
      content = [{ type: "text", text: String((e as Error)?.message ?? e) }];
      isError = true;
    } finally {
      this.runs.delete(run);
    }
    this.lastEventAt = this.now();
    return { content: (await this.resultHandlers(id, name, input, content, isError)) ?? content, isError };
  }

  /** The longest the CLI has been quiet, ms: no hook and no harness tool of its running. */
  quietMs(): number {
    return this.runs.size ? 0 : this.now() - this.lastEventAt;
  }

  /** One of the CLI's own tools is running, or waits for a permission. */
  get inCall(): boolean {
    return this.calls.size > 0;
  }

  /* ---------------------------------------------------------------------------------------- */
  /* dialogs                                                                                   */

  private dialogOpen = false;

  /** The CLI waits on a person (a permission prompt): supervise raises a question when nobody answers it. */
  async dialog(title: string): Promise<void> {
    if (this.dialogOpen) return;
    this.dialogOpen = true;
    await this.emit("ui_prompt_start", { kind: "permission", title });
  }

  async dialogClosed(): Promise<void> {
    if (!this.dialogOpen) return;
    this.dialogOpen = false;
    await this.emit("ui_prompt_end");
  }
}
