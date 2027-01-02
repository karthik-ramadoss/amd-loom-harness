/**
 * What is on the stack (lib/stack.ts), read only: its entries, which are still parked, and the knobs they make together.
 * Apart from stack.ts, which queues trials, because the auto feed reads it and is part of what lib/lite-api.ts loads.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type EnvDiff, championEnv } from "./envmerge.ts";
import type { Ledger } from "./ledger.ts";

export interface StackEntry {
  id: string;
  /** The trial that measured it, if it was measured alone. */
  trial?: string;
  lever: string;
  /** Its change: from base to commit. */
  commit: string;
  base: { label: string; commit: string };
  env: Record<string, string>;
  /** Its own knob change against its base champion's env (lib/envmerge.ts); older entries derive it from env. */
  envDiff?: EnvDiff;
  /** The focus it was tried under (lib/trial.ts focusError). */
  focus?: string;
  ideas: string[];
  estimatePct: number;
  metric: string;
  from: "forecast" | "measured";
  ts: string;
}

export type Row =
  | { op: "park"; entry: StackEntry }
  | { op: "done"; ids: string[]; trial: string; kept: boolean; champion: string; sdk?: string; ts: string }
  /** A stack trial found unfair later (e.g. t79, measured with the champion's knobs undone): its loss does not count. */
  | { op: "void"; trial: string; reason: string; ts: string }
  /** Taken off the stack (e.g. t83's s10, re-run alone under measure.focusAnyWin): no longer parked. */
  | { op: "unpark"; ids: string[]; reason: string; ts: string };

export const stackFile = (stateDir: string) => path.join(stateDir, "stack.jsonl");

export function rows(stateDir: string): Row[] {
  try {
    return fs
      .readFileSync(stackFile(stateDir), "utf-8")
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as Row];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/** Entries still parked (not kept in a stack that won). */
export function parked(stateDir: string): StackEntry[] {
  const all = rows(stateDir);
  const kept = new Set(all.flatMap((r) => (r.op === "done" && r.kept) || r.op === "unpark" ? r.ids : []));
  return all.flatMap((r) => (r.op === "park" && !kept.has(r.entry.id) ? [r.entry] : []));
}

/** A member's own knob change: recorded at park, else its env against its base champion's (the knobs it differs in). */
export function memberDiff(ledger: Ledger | undefined, e: StackEntry): EnvDiff {
  if (e.envDiff) return e.envDiff;
  const base = ledger ? championEnv(ledger, { label: e.base.label }) : {};
  return { vs: e.base.label, set: Object.fromEntries(Object.entries(e.env).filter(([k, v]) => base[k] !== v)), removed: [] };
}

/**
 * The stack's env: the current champion's knobs plus each member's own change. A member whose change matches the
 * champion's value is no clash; two members that set one knob to different values (or one removes what another sets)
 * clash, and the later one waits.
 */
export function stackEnv(champEnv: Record<string, string>, members: Array<{ id: string; diff: EnvDiff }>): { env: Record<string, string>; usable: string[]; clashing: string[] } {
  const env = { ...champEnv };
  const setBy = new Map<string, string | null>();
  const usable: string[] = [];
  const clashing: string[] = [];
  for (const m of members) {
    const mine = new Map<string, string | null>([
      ...Object.entries(m.diff.set).filter(([k, v]) => champEnv[k] !== v),
      ...m.diff.removed.filter((k) => k in champEnv).map((k) => [k, null] as [string, null]),
    ]);
    if ([...mine].some(([k, v]) => setBy.has(k) && setBy.get(k) !== v)) {
      clashing.push(m.id);
      continue;
    }
    for (const [k, v] of mine) {
      setBy.set(k, v);
      if (v === null) delete env[k];
      else env[k] = v;
    }
    usable.push(m.id);
  }
  return { env, usable, clashing };
}
