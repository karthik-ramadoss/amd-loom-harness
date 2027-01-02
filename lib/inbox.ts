/**
 * The inbox: messages from the user (or the overseer) to the running agent, and standing rules, without typing into
 * its pane (docs/supervision.md).
 *
 * `loom-pi tell` writes one file per message; the session's supervise extension delivers it:
 *   now    at the next turn boundary (pi's steer), never in the middle of a tool call
 *   next   when the current run ends (a follow-up), the default
 *   after  when the current queue item is finished (or at the end of a run with no item in progress)
 *   wake   with the agent's next wake-up for another reason (a trial result, a job's end, another message): while it is
 *          idle waiting on a trial or job the message waits too, instead of re-sending its whole context uncached
 *          for a note that can wait (an idle wake-up cost about $1 at Neon's ~350k context, and one overseer broadcast
 *          woke 15-20 lanes; docs/cost-analysis-2026-12.md). Delivered at once when nothing is in flight to wake it,
 *          and after supervise.wakeMaxHoldMin in any case; to a running agent, at its next turn boundary (a steer)
 * Delivered messages move to inbox/delivered/, so nothing is delivered twice and the record stays.
 * Standing rules are kept apart (rules.jsonl): they are steered in once and then repeated in every compaction summary.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type When = "now" | "next" | "after" | "wake";

export interface InboxMessage {
  id: string;
  ts: string;
  text: string;
  when: When;
  from: string;
  /** Sent with loom-pi tell. */
  tell?: boolean;
  /** When the agent got it. */
  delivered?: string;
}

const dir = (stateDir: string) => path.join(stateDir, "inbox");

/** How the message begins that tells a lane of a change of its campaign (lib/campaignfile.ts). */
export const CHANGED = "What matters has changed.";

/** A person at a terminal: an agent's shell has the launcher's variable or its client's own, and no terminal. */
export const atTerminal = (env: NodeJS.ProcessEnv = process.env, tty = !!process.stdin.isTTY && !!process.stdout.isTTY): boolean => tty && !env.LOOM_DISTRO_ROOT && !env.CLAUDECODE;

/** Who sends with `loom-pi tell`: the user only from a terminal, else the role the shell was given. */
export const senderOf = (person: boolean, env: NodeJS.ProcessEnv = process.env): string => (person ? "user" : env.LOOM_MAIL_ROLE || "an overseer or a script");

export function post(stateDir: string, text: string, opts: { when?: When; from?: string; tell?: boolean } = {}, now: () => Date = () => new Date()): InboxMessage {
  if (!text.trim()) throw new Error("empty message");
  const t = now();
  const msg: InboxMessage = { id: `${t.getTime()}-${Math.random().toString(36).slice(2, 8)}`, ts: t.toISOString(), text: text.trim(), when: opts.when ?? "next", from: opts.from ?? "user", ...(opts.tell ? { tell: true } : {}) };
  fs.mkdirSync(dir(stateDir), { recursive: true });
  const f = path.join(dir(stateDir), `${msg.id}.json`);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(msg));
  fs.renameSync(`${f}.tmp`, f);
  return msg;
}

export function pending(stateDir: string): InboxMessage[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir(stateDir)).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  return names.flatMap((n) => {
    try {
      return [JSON.parse(fs.readFileSync(path.join(dir(stateDir), n), "utf-8")) as InboxMessage];
    } catch {
      return [];
    }
  });
}

/** Take the pending messages for these delivery moments (and `due`, if given), oldest first, marking them delivered. */
export function take(stateDir: string, when: When[], due: (m: InboxMessage) => boolean = () => true, now: () => Date = () => new Date()): InboxMessage[] {
  const out: InboxMessage[] = [];
  for (const m of pending(stateDir).filter((x) => when.includes(x.when) && due(x))) {
    const from = path.join(dir(stateDir), `${m.id}.json`);
    const to = path.join(dir(stateDir), "delivered", `${m.id}.json`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
      fs.renameSync(from, to); // the rename is the claim: two readers cannot both deliver it
    } catch {
      continue; // taken by someone else
    }
    out.push(m);
    try {
      fs.writeFileSync(to, JSON.stringify({ ...m, delivered: now().toISOString() }));
    } catch {
      // the record lacks the time; the message is delivered
    }
  }
  return out;
}

/**
 * The last `n` directions delivered since `since` (loom-pi tell: the user's or an overseer's word), oldest first. What the
 * harness itself posts and a report ([fact], [result]) are none; nor is the announcement of a standing rule or of a change
 * of the campaign, which the prompt has after the next compaction.
 */
export function directions(stateDir: string, n: number, since = ""): InboxMessage[] {
  const done = path.join(dir(stateDir), "delivered");
  let names: string[] = [];
  try {
    names = fs.readdirSync(done).filter((f) => f.endsWith(".json"));
  } catch {
    return []; // nothing was delivered yet
  }
  return names
    .flatMap((f) => {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(done, f), "utf-8")) as InboxMessage;
        return (m.tell || m.from === "user") && !/^(\[(fact|result)\]|New standing rule)/.test(m.text) && !m.text.startsWith(CHANGED) ? [{ ...m, delivered: m.delivered ?? m.ts }] : [];
      } catch {
        return []; // not a message
      }
    })
    .filter((m) => m.delivered >= since)
    .sort((a, b) => a.delivered.localeCompare(b.delivered) || a.id.localeCompare(b.id))
    .slice(-n);
}

/**
 * Whether a "wake" message goes now: the agent is running or about to (its context is warm, or a wake-up is already
 * coming), nothing in flight would wake it, or it has waited maxHoldMin.
 */
export function wakeDue(m: Pick<InboxMessage, "ts">, o: { idle: boolean; waiting: boolean; maxHoldMin: number }, now = Date.now()): boolean {
  return !o.idle || !o.waiting || now - Date.parse(m.ts) >= o.maxHoldMin * 60_000;
}

/** How a message reads to the agent. */
export function formatMessage(m: InboxMessage): string {
  const who = m.from === "user" ? "the user" : m.from;
  return `Message from ${who} (${m.ts.slice(11, 16)} UTC): ${m.text}`;
}

/* ------------------------------------------------------------------------------------------ */
/* standing rules                                                                              */

const rulesFile = (stateDir: string) => path.join(stateDir, "rules.jsonl");

export function addRule(stateDir: string, text: string, now: () => Date = () => new Date(), by?: string): void {
  if (!text.trim()) throw new Error("empty rule");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(rulesFile(stateDir), JSON.stringify({ ts: now().toISOString(), text: text.trim(), ...(by ? { by } : {}) }) + "\n");
}

/** The standing rules, oldest first; with `upTo`, only those added by then (the ones folded into the prompt). */
export function standingRules(stateDir: string, upTo?: string): string[] {
  try {
    return fs
      .readFileSync(rulesFile(stateDir), "utf-8")
      .split("\n")
      .filter((l) => l.trim())
      .flatMap((l) => {
        try {
          const r = JSON.parse(l);
          return upTo !== undefined && String(r.ts) > upTo ? [] : [`${r.text}${r.by && r.by !== "user" ? ` (passed on by ${r.by})` : ""}`];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}
