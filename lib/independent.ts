/**
 * When an independent look is due (docs/supervision.md "Independent looks"): a lane that keeps finding small gains never
 * fails, so nothing that waits for a failure ever sends it back to first principles. This counts instead: experiments and
 * time since the last look, sooner when the records show signs that the lane goes round in its own ideas. It starts nothing
 * by itself. The work list offers the look (lib/work.ts) and a busy lane is told once per look (extensions/supervise.ts);
 * the work goes on beside it, and budgets decide as they do for any round.
 */

import type { LoomConfig } from "./config.ts";
import type { LedgerEntry } from "./ledger.ts";
import { gainOf, leverFamily } from "./levernotes.ts";
import { readRounds } from "./routing/rounds.ts";
import type { DispositionRow } from "./workstate.ts";

/** Under this many experiments nothing is going round in anything, however long ago the last look was. */
const LEAST = 5;
const RECENT = 20;

export interface Look {
  /** Looks so far plus one: what is offered is `round:look-N`. */
  n: number;
  /** When the last one ended; undefined: there was none. */
  last?: string;
  experiments: number;
  hours: number;
  /** After how many experiments it is due, with the signs taken into account. */
  after: number;
  signs: string[];
  due: boolean;
  /** How far over, 1 when it just became due. */
  over: number;
}

/** What ended a look: a discovery round, or the lane's word on the item (taken up, or rejected with evidence). */
function looks(stateDir: string, decided: Map<string, DispositionRow>): string[] {
  const said = [...decided.values()].filter((d) => d.id.startsWith("round:look-") && ["accepted", "rejected", "superseded"].includes(d.disposition)).map((d) => d.ts);
  return [...readRounds(stateDir).flatMap((r) => (r.openedAt ? [r.openedAt] : [])), ...said].sort();
}

const concludes = (r: LedgerEntry) => (r.kind === "lever" && r.source !== "harness" && !!r.outcome && r.outcome !== "open") || (r.kind === "variant" && !!r.verdict && r.verdict !== "baseline");

/** Signs in the experiments since the last look, oldest first, that the next ones will be more of the same. */
function signsOf(rows: LedgerEntry[], roomPct: number | undefined): string[] {
  const out: string[] = [];
  const recent = rows.slice(-RECENT);
  const families = new Map<string, number>();
  for (const r of recent) {
    const f = leverFamily(r.lever ?? "", r.reason ?? "");
    const key = f.stems[0] ?? f.prefix;
    if (key) families.set(key, (families.get(key) ?? 0) + 1);
  }
  const top = [...families].sort((a, b) => b[1] - a[1])[0];
  if (top && recent.length >= RECENT && top[1] >= 0.6 * recent.length) out.push(`${top[1]} of the last ${recent.length} were on ${top[0]}`);
  const gains = rows.flatMap((r) => (r.outcome === "kept" || r.verdict === "better" ? [gainOf(r) ?? 0] : []));
  const [before, after] = [gains.slice(-10, -5), gains.slice(-5)].map((g) => g.reduce((a, x) => a + x, 0));
  if (gains.length >= 10 && before > 0 && after < before / 2) out.push(`the last five gains came to ${after.toFixed(1)}%, the five before to ${before.toFixed(1)}%`);
  if (roomPct !== undefined && roomPct < 5) out.push(`the largest known part has ${roomPct.toFixed(1)}% left`);
  return out;
}

/** `roomPct`: what the part with the most room could give, when there is a map. */
export function nextLook(cfg: Pick<LoomConfig, "stateDir" | "supervise">, rows: LedgerEntry[], decided: Map<string, DispositionRow>, now: Date, roomPct?: number): Look | undefined {
  const every = cfg.supervise.neverPark.looks;
  if (!every.experiments && !every.hours) return undefined;
  const ended = looks(cfg.stateDir, decided);
  const last = ended.at(-1);
  const since = rows.filter((r) => concludes(r) && (!last || r.ts > last));
  const from = last ?? since[0]?.ts;
  const hours = from ? (now.getTime() - Date.parse(from)) / 3_600_000 : 0;
  const signs = signsOf(since, roomPct);
  const after = Math.ceil(every.experiments * (1 - 0.25 * signs.length));
  const over = since.length < LEAST ? 0 : Math.max(every.experiments ? since.length / after : 0, every.hours ? hours / every.hours : 0);
  return { n: ended.length + 1, ...(last ? { last } : {}), experiments: since.length, hours, after, signs, due: over >= 1, over };
}

export const lookText = (l: Look): string => `${l.experiments} experiments and ${l.hours < 48 ? `${l.hours.toFixed(0)} hours` : `${(l.hours / 24).toFixed(0)} days`} ${l.last ? "since the last independent look" : "on record and no independent look yet"}${l.signs.length ? `; ${l.signs.join("; ")}` : ""}`;

/** What to do for it: several models on their own where the lane has a preset, else the lane itself, from the facts. */
export function lookHow(l: Look, panel: boolean): string {
  const direction = (["mechanism", "bound", "assumptions"] as const)[(l.n - 1) % 3];
  const end = `When it is done, say what came of it: loom-pi work say round:look-${l.n} accepted WHAT CAME OF IT. Your other work goes on beside it.`;
  return panel
    ? `It is time for an independent look: ${lookText(l)}. Ask with loom_round, direction ${direction}: give the facts, the measurements and the constraints, and not what you think or what failed. What it proposes comes back as open work. Your other work goes on beside it.`
    : `It is time for an independent look: ${lookText(l)}. Write the question down with the facts only: what has to be computed, the bytes and operations that takes, the hardware's rates, the time it takes today. Answer it from those before you read your notes again: ${{ mechanism: "three ways that differ in kind from today's, each with its arithmetic", bound: "how fast it can be at best, and which assumption sets that limit", assumptions: "which of the things taken as given (order, precision, placement, batch, what is computed at all) are not needed" }[direction]}. A companion or loom_ask_research that is told only the question is better than you alone. Record what is new as ideas (loom_note kind idea, with target and expected gain). ${end}`;
}
