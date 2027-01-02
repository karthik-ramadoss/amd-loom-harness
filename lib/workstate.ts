/**
 * What was decided about each piece of work, and which lane has it (docs/supervision.md "Choosing the work").
 *
 * Decisions are STATE/work.jsonl, append-only, the last row of an item counts: nothing a model found, proposed or objected
 * is dropped without one. Claims are for the machine, one file per project (~/.cache/loom-harness/work, $LOOM_WORK_DIR):
 * lanes beside each other do not start the same thing by accident. A claim runs out by itself, and it only keeps the
 * harness from offering the same twice: a lane that wants to look at it independently may.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withLock } from "./state.ts";

export const DISPOSITIONS = ["accepted", "queued", "requires-verification", "rejected", "superseded", "deferred"] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

export interface DispositionRow {
  ts: string;
  /** The item's id (lib/work.ts): idea:e12, technique:T3, opportunity:o2, finding:f3a9c1, answer:r5, ... */
  id: string;
  disposition: Disposition;
  why: string;
  by: "harness" | "agent" | "user";
  /** rejected: the evidence; superseded: what replaced it. */
  refs?: string[];
  /** deferred: what it waits for; a time makes it eligible again by itself. */
  until?: string;
  /** What it was decided on: another SDK makes a rejection worth another look. */
  champion?: string;
  sdk?: string;
}

const file = (stateDir: string) => path.join(stateDir, "work.jsonl");

/** The decision in force of each item. */
export function readDispositions(stateDir: string): Map<string, DispositionRow> {
  let text = "";
  try {
    text = fs.readFileSync(file(stateDir), "utf-8");
  } catch {
    return new Map();
  }
  return new Map(
    text.split("\n").flatMap((l) => {
      try {
        const r = l.trim() ? (JSON.parse(l) as DispositionRow) : undefined;
        return r ? [[r.id, r] as const] : [];
      } catch {
        return [];
      }
    }),
  );
}

export function dispositionError(r: Partial<DispositionRow>): string | undefined {
  if (!(DISPOSITIONS as readonly string[]).includes(r.disposition ?? "")) return `say one of ${DISPOSITIONS.join(", ")}`;
  if (!r.why?.trim()) return "say why";
  if (r.disposition === "rejected" && !r.refs?.length) return "rejected: give --ref, the evidence; otherwise it is deferred";
  if (r.disposition === "superseded" && !r.refs?.length) return "superseded: give --ref, what replaces it";
  if (r.disposition === "deferred" && !r.until) return "deferred: give --until, what it waits for (a resource, an event, or a time)";
  return undefined;
}

export function dispose(stateDir: string, r: DispositionRow): void {
  const bad = dispositionError(r);
  if (bad) throw new Error(`${r.id}: ${bad}`);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(file(stateDir), `${JSON.stringify(r)}\n`);
}

/** Why a decided item is not offered now, or undefined when it is: decisions hold until what they rest on changes. */
export function settled(r: DispositionRow | undefined, now: { ts: string; sdk?: string }): string | undefined {
  if (!r || r.disposition === "accepted" || r.disposition === "queued" || r.disposition === "requires-verification") return undefined;
  if (r.disposition === "deferred") return !Number.isNaN(Date.parse(r.until!)) && now.ts >= new Date(r.until!).toISOString() ? undefined : `deferred until ${r.until}: ${r.why}`;
  if (r.disposition === "rejected" && r.sdk && now.sdk && r.sdk !== now.sdk) return undefined;
  return `${r.disposition}: ${r.why}`;
}

/* ------------------------------------------------------------------------------------------ */
/* claims                                                                                       */

export interface Claim {
  topic: string;
  /** The part of the program it is about: another lane's general search of the same part is the same work. */
  part?: string;
  lane: string;
  at: string;
  until: string;
}

export const CLAIM_HOURS = 4;

/** Under LOOM_DISTRO_TEST never the user's. */
export const workDir = (env: NodeJS.ProcessEnv = process.env, home = os.homedir()) => env.LOOM_WORK_DIR || (env.LOOM_DISTRO_TEST ? path.join(os.tmpdir(), `loom-work-${process.pid}`) : path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "loom-harness", "work"));

/** The state folders of the project's other lanes: those beside this one. What lies in the system's temp folder is no project. */
export function lanesBeside(workspace: string, stateDir: string): string[] {
  const own = path.resolve(workspace);
  const parent = path.dirname(own);
  const rel = path.relative(own, path.resolve(own, stateDir));
  if (rel.startsWith("..") || parent === path.resolve(os.tmpdir())) return [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(parent);
  } catch {
    // no folder to look in
  }
  return names.map((n) => path.join(parent, n)).filter((d) => d !== own).map((d) => path.join(d, rel)).filter((d) => fs.existsSync(path.join(d, "experiments.jsonl")));
}

/** Lanes of one project are folders beside each other. */
function claimFile(workspace: string, dir: string): string {
  const parent = path.dirname(path.resolve(workspace));
  return path.join(dir, `${path.basename(parent).replace(/[^\w.-]+/g, "_")}-${createHash("sha1").update(parent).digest("hex").slice(0, 8)}.json`);
}

function readClaims(f: string, now: Date): Claim[] {
  try {
    return (JSON.parse(fs.readFileSync(f, "utf-8")) as Claim[]).filter((c) => c.until > now.toISOString());
  } catch {
    return [];
  }
}

export const claims = (workspace: string, now: Date, dir = workDir()): Claim[] => readClaims(claimFile(workspace, dir), now);

/** Take an item for this lane; what the lane had before is free again. False: another lane has it. */
export function claim(workspace: string, o: { topic: string; part?: string }, now: Date, dir = workDir()): boolean {
  fs.mkdirSync(dir, { recursive: true });
  const lane = path.resolve(workspace);
  return withLock(dir, () => {
    const f = claimFile(workspace, dir);
    const others = readClaims(f, now).filter((c) => c.lane !== lane);
    if (others.some((c) => c.topic === o.topic)) return false;
    const mine: Claim = { ...o, lane, at: now.toISOString(), until: new Date(now.getTime() + CLAIM_HOURS * 3_600_000).toISOString() };
    fs.writeFileSync(`${f}.tmp`, JSON.stringify([...others, mine], null, 1));
    fs.renameSync(`${f}.tmp`, f);
    return true;
  });
}
