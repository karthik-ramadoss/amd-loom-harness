/**
 * `loom-pi know find --judge`: words find what was said in the same words. This step finds the same idea in other words,
 * and the general lesson that decides whether an idea can work.
 *
 * The plain search ranks the cards; the nearest ones and every general lesson and closed door go to a cheap model with the
 * question, as numbered records. It answers with at most six numbers, what each one is, and why. It only picks: states,
 * numbers and sources come from the records as before, and a number that was not in the list is dropped. The answer is
 * stored under a hash of all it was asked, so the same question on the same records has the same answer.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "../config.ts";
import type { Runner } from "../exec.ts";
import { ask, parseJson } from "../scout.ts";
import type { Card } from "./cards.ts";
import { extractFeatures } from "./features.ts";
import type { Observation } from "./ingest.ts";
import { type FindHit, type FindQuery, plainHit, queryGpu, rankCards } from "./query.ts";
import { type SlotIo, slotModel, slotRouting } from "../routing/slots.ts";

export const MAX_PICKS = 6;
/** Records shown of one card: the best match, and the ones that share most words with the question. */
const PER_CARD = 3;

export interface JudgeRecord {
  hit: FindHit;
  obs: Observation;
}

export interface Judged {
  hits: FindHit[];
  /** How many records the model read. */
  read: number;
  /** True when the answer was already stored. */
  stored: boolean;
}

const cut = (s: string | undefined, n: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const isGeneral = (c: Card) => Boolean(c.partScope) && c.partKind !== "ceiling";

/** What the model reads: every general lesson and closed door, then the `max` nearest cards with up to three records each. */
export function judgeRecords(cards: Card[], q: FindQuery, max: number): JudgeRecord[] {
  const gpu = queryGpu(q);
  const words = new Set(extractFeatures({ lever: q.text, text: q.text, kernel: q.kernel }).tokens);
  const { mech, part } = rankCards(cards, q);
  const near = [...mech, ...part.filter((h) => !isGeneral(h.card))].sort((a, b) => b.score - a.score).slice(0, max);
  const shared = (o: Observation) => o.features.tokens.filter((t) => words.has(t)).length;
  const out: JudgeRecord[] = cards.filter(isGeneral).flatMap((c) => c.observations.map((obs) => ({ hit: plainHit(c, gpu), obs })));
  for (const hit of near) {
    const rest = hit.card.observations.filter((o) => o !== hit.bestObs).map((o, i) => ({ o, i, s: shared(o) })).sort((a, b) => b.s - a.s || b.i - a.i);
    for (const obs of [...(hit.bestObs ? [hit.bestObs] : []), ...rest.map((r) => r.o)].slice(0, PER_CARD)) out.push({ hit, obs });
  }
  return out;
}

function recordLine(r: JudgeRecord, n: number): string {
  const o = r.obs;
  const what = r.hit.card.partScope ? (r.hit.card.partKind === "closed" ? "closed door" : r.hit.card.partKind === "ceiling" ? "at the limit" : "general lesson") : o.outcome;
  return `[${n}] ${[what, o.features.gpu, cut(o.lever, 140), cut(`${o.effect ? `${o.effect}: ` : ""}${o.summary}`, 240), o.heldFixed ? `holds if: ${cut(o.heldFixed, 120)}` : ""].filter(Boolean).join(" | ")}`;
}

export function judgePrompt(q: FindQuery, records: JudgeRecord[]): string {
  return [
    "Engineers make GPU kernels for language models faster. One of them is about to try the idea below. Which of the numbered records of earlier work should they read first?",
    "",
    `Idea: ${cut(q.text, 800)}`,
    ...(q.kernel ? [`Kernel or part: ${q.kernel}`] : []),
    ...(q.gpu ? [`GPU: ${q.gpu}`] : []),
    ...(q.format ? [`Format: ${q.format}`] : []),
    "",
    `Pick at most ${MAX_PICKS}, the most useful first. A record belongs in the list only if it is one of these:`,
    '- "same": the same change for the same reason was tried or proposed, also in other words, on another kernel or another GPU.',
    '- "lesson": a general lesson or closed door whose point applies to this very change: it cannot work, it works only under a condition, or measured the usual way it would look better or worse than it is.',
    "A shared word, kernel or number format is not enough, and a lesson about another kind of change does not belong, however true it is. Leave a record out when in doubt: a short list that is right is better than a full one, and an empty list is a valid answer.",
    "",
    "Records:",
    ...records.map((r, i) => recordLine(r, i + 1)),
    "",
    'Answer with JSON only: {"picks": [{"n": 3, "kind": "same", "why": "at most 12 words"}]}',
  ].join("\n");
}

/** The picks of a reply that name a record of the list, one per card, in the model's order; undefined when it is no answer. */
export function parsePicks(reply: string, records: JudgeRecord[]): Array<{ n: number; kind: "same" | "lesson"; why: string }> | undefined {
  const picks = (parseJson(reply) as { picks?: unknown } | undefined)?.picks;
  if (!Array.isArray(picks)) return undefined;
  const out: Array<{ n: number; kind: "same" | "lesson"; why: string }> = [];
  const seen = new Set<string>();
  for (const p of picks as Array<Record<string, unknown>>) {
    const n = Number(p?.n);
    const r = Number.isInteger(n) ? records[n - 1] : undefined;
    if (!r || (p.kind !== "same" && p.kind !== "lesson") || seen.has(r.hit.card.id)) continue;
    seen.add(r.hit.card.id);
    out.push({ n, kind: p.kind, why: cut(String(p.why ?? ""), 100) });
  }
  return out.slice(0, MAX_PICKS);
}

export async function judgeFind(
  d: { cfg: LoomConfig; run: Runner; sleep?: (ms: number) => Promise<void>; routing?: SlotIo },
  cards: Card[],
  q: FindQuery,
): Promise<Judged> {
  const j = d.cfg.knowledge.judge;
  const m = slotModel(d.cfg, "knowledge-judge", d.routing);
  const model = m?.model ?? j.model;
  const thinking = m?.effort || j.thinking;
  if (!model && !slotRouting(d.cfg, d.routing)) throw new Error("set knowledge.judge.model in loom-distro.json (a cheap model in pi's provider/id form)");
  const records = judgeRecords(cards, q, j.cards);
  if (!records.length) return { hits: [], read: 0, stored: false };
  const prompt = judgePrompt(q, records);
  const file = path.join(d.cfg.stateDir, "knowledge", "judge", `${createHash("sha256").update(JSON.stringify([model, thinking, prompt])).digest("hex").slice(0, 24)}.json`);
  let reply: string | undefined;
  try {
    reply = (JSON.parse(fs.readFileSync(file, "utf-8")) as { reply: string }).reply;
  } catch {
    // not asked before
  }
  const stored = reply !== undefined;
  let picks = reply === undefined ? undefined : parsePicks(reply, records);
  for (let i = 0; i < 2 && !picks; i++) {
    reply = await ask({ cfg: { ...d.cfg, scout: { ...d.cfg.scout, model, thinking, timeoutS: j.timeoutS } }, run: d.run, sleep: d.sleep, slot: "knowledge-judge", routing: d.routing }, prompt);
    picks = parsePicks(reply, records);
  }
  if (!picks) throw new Error(`the model's answer has no list of picks: ${cut(reply, 160)}`);
  if (!stored) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ model, question: q, reply })}\n`);
  }
  return { read: records.length, stored, hits: picks.map((p) => ({ ...records[p.n - 1].hit, bestObs: records[p.n - 1].obs, note: `${p.kind === "same" ? "same idea" : "lesson"}: ${p.why}` })) };
}
