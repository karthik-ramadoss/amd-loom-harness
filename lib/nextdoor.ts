/**
 * What the lanes beside this one concluded on the same idea (docs/supervision.md "Choosing the work"). Each lane knows only
 * its own record, so lanes of one project measure the same thing one after the other. A result next door is told with the
 * work it is about, with where it was measured; it closes nothing and changes no score: another build, part or workload may
 * answer otherwise. An idea this lane rejected and a lane beside it kept later is worth another look.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { Ledger, type LedgerEntry } from "./ledger.ts";
import { type LeverFamily, familyFromKeys, gainOf, leverFamily, leverRows, sameFamily } from "./levernotes.ts";
import { lanesBeside } from "./workstate.ts";

export interface Door {
  lane: string;
  ts: string;
  lever: string;
  outcome: "kept" | "rejected" | "inconclusive";
  gainPct?: number;
  why: string;
  sdk?: string;
  family: LeverFamily;
}

const seen = new Map<string, { key: string; doors: Door[] }>();

const doorOf = (lane: string, r: LedgerEntry): Door[] => {
  if (!r.ts || (r.outcome !== "kept" && r.outcome !== "rejected" && r.outcome !== "inconclusive")) return [];
  const gain = r.outcome === "kept" ? gainOf(r) : undefined;
  return [{ lane, ts: r.ts, lever: r.lever!, outcome: r.outcome, ...(gain !== undefined ? { gainPct: gain } : {}), why: r.reason ?? "", ...(r.conditions?.sdk ? { sdk: r.conditions.sdk } : {}), family: familyFromKeys(r.family) ?? leverFamily(r.lever!, r.reason ?? "") }];
};

/** The concluded levers of the lanes beside this one. A lane's records are read again only when they change. */
export function doorsBeside(cfg: Pick<LoomConfig, "workspace" | "stateDir">): Door[] {
  return lanesBeside(cfg.workspace, cfg.stateDir).flatMap((dir) => {
    const file = path.join(dir, "experiments.jsonl");
    const s = fs.statSync(file, { throwIfNoEntry: false });
    if (!s) return [];
    const key = `${s.mtimeMs}:${s.size}`;
    const hit = seen.get(file);
    if (hit?.key === key) return hit.doors;
    const lane = path.basename(path.dirname(dir));
    const doors = leverRows(new Ledger(file)).flatMap((r) => doorOf(lane, r));
    seen.set(file, { key, doors });
    return doors;
  });
}

const PLAIN = new Set(["the", "and", "for", "with", "from", "into", "one", "per", "its", "not", "that", "this", "than", "instead", "use", "using", "try", "new", "kernel", "variant", "version"]);
const words = (s: string) => new Set(s.toLowerCase().replace(/@[\w{},]+/g, " ").split(/[^a-z0-9]+/).filter((w) => (w.length > 2 || /\d/.test(w)) && !PLAIN.has(w)));

/** Words in one lever of twenty or more name the part everybody works on, not what is done to it. */
const COMMON = 0.05;
const commonOf = new WeakMap<Door[], Set<string>>();
function common(doors: Door[]): Set<string> {
  const hit = commonOf.get(doors);
  if (hit) return hit;
  const n = new Map<string, number>();
  for (const d of doors) for (const w of words(d.lever)) n.set(w, (n.get(w) ?? 0) + 1);
  const out = new Set([...n].flatMap(([w, k]) => (k > Math.max(3, COMMON * doors.length) ? [w] : [])));
  commonOf.set(doors, out);
  return out;
}

/** Most of the shorter one's words are in the other, two at least. */
function alike(a: string, b: string, plain: Set<string>): boolean {
  const [x, y] = [words(a), words(b)].map((s) => new Set([...s].filter((w) => !plain.has(w)))).sort((p, q) => p.size - q.size);
  const both = [...x].filter((w) => y.has(w)).length;
  return both >= 2 && both >= 0.6 * x.size;
}

/** Results next door of the same idea on the same part, the newest first. */
export function likeIt(doors: Door[], text: string, part?: string): Door[] {
  const family = leverFamily(part ? `@${part.replace(/^@/, "")}` : text, text);
  return doors.filter((d) => alike(text, d.lever, common(doors)) && (!family.stems.length || !d.family.stems.length || !!sameFamily({ family }, { family: d.family }))).sort((a, b) => b.ts.localeCompare(a.ts));
}

export function doorText(d: Door, sdk?: string): string {
  const what = d.outcome === "kept" ? `kept${d.gainPct !== undefined ? ` (+${d.gainPct}%)` : ""}` : d.outcome;
  return `${d.lane} ${what} "${d.lever.slice(0, 80)}" on ${d.ts.slice(0, 10)}${d.why ? `: ${d.why.replace(/\s+/g, " ").slice(0, 160)}` : ""}${d.sdk && sdk && d.sdk !== sdk ? ` [on SDK ${d.sdk}]` : ""}`;
}
