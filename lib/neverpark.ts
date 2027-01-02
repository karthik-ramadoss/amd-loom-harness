/**
 * Never park: a lane whose run ends with nothing queued, nothing running and nothing it waits on takes its next goal
 * from the harness instead of "standing by" (483 of 1,393 nothing-pending final messages, 2026-11-30..12-10; out-of-work
 * idle was 58 of the 101 herdr-era idle hours and 38.5 blocked hours; "next assignment from the overseer" was the
 * largest wake cause of idle lanes, 209). In order (supervise.neverPark):
 *   a. the project backlog: the workspace queue (decideEnd already continues it), then BACKLOG.md, written ahead of
 *      time by the user or an overseer; an item is claimed by one lane and added to its queue;
 *   b. the best of what is on record (lib/work.ts): answers and findings nobody has dealt with, ideas, techniques,
 *      proposals, the parts with room, what the ranking lacks, small changes together; last the question what the
 *      ceilings take as fixed. Each once per champion, and not what a lane beside this one has taken;
 *   c. a held-out re-measure of the champion, once per champion (off by default: it spends GPU time on a measurement
 *      nobody asked for);
 *   d. only then the idle event, for the overseer, with what is still open.
 * A lane's "Done when" is a checkpoint: it is recorded when it is reached, and the next goal follows.
 * supervise.neverPark.mode says which of a and b a lane takes: a lane whose work is handed out (overseer) takes only a.
 * lib/autofeed.ts is the runner-side counterpart (trial candidates for an idle GPU); this one gives the agent a goal.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import type { Ledger } from "./ledger.ts";
import { readState } from "./state.ts";
import { type WorkKind, workList } from "./work.ts";
import { type WorkItem, addItem } from "./workqueue.ts";
import { claim } from "./workstate.ts";

export interface BacklogItem {
  text: string;
  /** Stable id of the item's text: its claim's name. */
  id: string;
  /** `@name` at the start: only the lane (workspace name or mail role) of that name takes it. */
  for?: string;
}

/** The backlog file for a workspace: supervise.neverPark.backlogFile, relative to the workspace. */
export const backlogFile = (cfg: LoomConfig) => path.resolve(cfg.workspace, cfg.supervise.neverPark.backlogFile);

/**
 * Open items of a backlog file: list lines (`- text`, `* text`, `- [ ] text`), not checked ones (`- [x]`). A line may
 * start with `@lane` to say which lane takes it.
 */
export function readBacklog(file: string): BacklogItem[] {
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    return [];
  }
  return raw.split("\n").flatMap((line) => {
    const m = /^\s*[-*]\s+(?:\[( |x|X)\]\s+)?(.+?)\s*$/.exec(line);
    if (!m || (m[1] && m[1] !== " ")) return [];
    const t = /^@([\w.-]+)\s+(.+)$/.exec(m[2]);
    const text = t ? t[2] : m[2];
    return [{ text, id: crypto.createHash("sha1").update(text).digest("hex").slice(0, 12), ...(t ? { for: t[1] } : {}) }];
  });
}

/** Claims live beside the backlog, one file per item, so lanes sharing a project backlog never take the same item. */
const claimFile = (file: string, id: string) => path.join(path.dirname(file), ".loom-backlog", `${path.basename(file)}-${id}.claim`);

/** The first item no lane has claimed that this lane may take (`names`: its workspace name and mail role). */
export function peekBacklog(file: string, names: string[]): BacklogItem | undefined {
  return readBacklog(file).find((it) => (!it.for || names.includes(it.for)) && !fs.existsSync(claimFile(file, it.id)));
}

/** Claim an item for `who` (atomic: false when another lane got it first). */
export function claimBacklog(file: string, it: BacklogItem, who: string, now = new Date()): boolean {
  const f = claimFile(file, it.id);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  try {
    fs.writeFileSync(f, JSON.stringify({ by: who, at: now.toISOString(), text: it.text }), { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

/** Take the next backlog item for this lane into its queue: the queue item, or none. */
export function takeBacklog(cfg: LoomConfig, names: string[], now = new Date()): WorkItem | undefined {
  const file = backlogFile(cfg);
  for (let it = peekBacklog(file, names); it; it = peekBacklog(file, names)) {
    if (claimBacklog(file, it, cfg.workspace, now)) return addItem(cfg.stateDir, it.text, { detail: `[backlog ${it.id}] from ${file}` });
  }
  return undefined;
}

export interface Goal {
  source: "backlog" | WorkKind | "remeasure";
  /** Each goal but a backlog item is pulled once per champion: its key. */
  key: string;
  message: string;
}

/**
 * Where a lane's work comes from when its queue is empty (supervise.neverPark.mode):
 *   overseer    only what it is given: the queue, and the backlog when it is on
 *   autonomous  the best of what is on record (lib/work.ts)
 *   hybrid      what it is given first, then the best of what is on record
 * Without a mode, the older switches say it: `hotspot` off means its work is handed out.
 */
export type WorkMode = "overseer" | "autonomous" | "hybrid";
export function modeOf(cfg: LoomConfig): { mode: WorkMode; backlog: boolean; registry: boolean } {
  const np = cfg.supervise.neverPark;
  const mode = np.mode ?? (np.hotspot ? (np.backlog ? "hybrid" : "autonomous") : "overseer");
  return { mode, backlog: np.backlog && mode !== "autonomous", registry: mode !== "overseer" };
}

/** What the agent is told about its lane's checkpoint (supervise.doneWhen). */
export const doneHint = (doneWhen?: string) => (doneWhen ? `\nThis lane's checkpoint: ${doneWhen}. When it is met, say so once with a line "DONE: <one-line summary>" (it is recorded), and go on: it is not the end of the work.` : "");

/** A "DONE: summary" line in the agent's last words, when its lane has a "Done when". */
export function doneLine(text: string): string | undefined {
  return /^\s*\**DONE:?\**:?\s*(.+)$/m.exec(text)?.[1]?.trim();
}

/** A work item's key for "once per champion". */
export const pullKey = (id: string, champion = "none"): string => id.replace(/^(\w+)(?=:|$)/, `$1:${champion}`);

/** What is still open when a lane has nothing left to pull: for the idle event, so that it never reads as finished. */
export function openText(cfg: LoomConfig, ledger: Ledger, max = 4): string {
  const open = workList(cfg, ledger).filter((w) => !w.held && w.kind !== "rethink");
  return open.length ? `still open: ${open.slice(0, max).map((w) => (w.kind === "hotspot" ? w.title : `${w.id} ${w.title.slice(0, 60)}`)).join("; ")}${open.length > max ? `; ${open.length - max} more` : ""}` : "nothing on record to work on: no profile, no idea, no proposal";
}

/**
 * An independent look that is due, for a lane that always has work and so never asks for a goal (`told`: the one it was
 * told of). Once per look, and not one it was given as a goal already.
 */
export function lookDue(cfg: LoomConfig, ledger: Ledger, o: { told?: string; pulled: string[]; now?: Date; dir?: string }): { id: string; message: string } | undefined {
  if (!cfg.supervise.neverPark.enabled || !modeOf(cfg).registry) return undefined;
  const w = workList(cfg, ledger, { now: o.now, dir: o.dir }).find((x) => x.kind === "round" && !x.held);
  if (!w || w.id === o.told || o.pulled.includes(pullKey(w.id, readState(cfg.stateDir).champion?.label))) return undefined;
  return { id: w.id, message: w.how };
}

/**
 * The next goal for a lane with nothing to do (a, b, c above; undefined: raise idle). `pulled`: keys already pulled. The
 * item is claimed for this lane, so that one beside it is offered something else.
 */
export function nextGoal(cfg: LoomConfig, ledger: Ledger, o: { names: string[]; pulled: string[]; now?: Date; dir?: string }): Goal | undefined {
  const np = cfg.supervise.neverPark;
  const from = modeOf(cfg);
  const hint = doneHint(cfg.supervise.doneWhen);
  if (from.backlog) {
    const it = takeBacklog(cfg, o.names, o.now);
    if (it) return { source: "backlog", key: `backlog:${it.id}`, message: `Nothing was queued, so the harness took the next item of the project backlog (${backlogFile(cfg)}) into your queue: ${it.id} ${it.title}\nCall loom_queue start first. If you need a decision from the user, call loom_ask_user.${hint}` };
  }
  const champion = readState(cfg.stateDir).champion?.label;
  const now = o.now ?? new Date();
  for (const w of from.registry ? workList(cfg, ledger, { now, dir: o.dir }) : []) {
    const key = pullKey(w.id, champion);
    if (w.held || o.pulled.includes(key)) continue;
    if (w.topic && !claim(cfg.workspace, { topic: w.topic }, now, o.dir)) continue;
    const say = ["hotspot", "stack", "rethink", "measure"].includes(w.kind) ? "" : `\n${w.id}: ${w.why}. If it is not worth doing, say why, and it is not offered again: loom-pi work say ${w.id} rejected --ref EVIDENCE WHY, or deferred --until WHAT WHY.`;
    return { source: w.kind, key, message: `Nothing is queued. ${w.how}${say}${hint}` };
  }
  if (np.remeasure && champion && cfg.commands.perf) {
    const key = `remeasure:${champion}`;
    if (!o.pulled.includes(key)) return { source: "remeasure", key, message: `Nothing is queued and every open lever has been looked at. Re-measure the champion ${champion} on held-out runs: its perf and its held-out guards, fresh, against its stored numbers; record any drift beyond the noise floor with loom_note.${hint}` };
  }
  return undefined;
}
