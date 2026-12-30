/** Two-lane matching (up to 2 whole-part doors/lessons + mechanism cards), per-GPU state, <=6 cards & <=1800 chars. */

import { stemsMatch } from "../levernotes.ts";
import { type Card, type CardState, CARD_STATES } from "./cards.ts";
import { extractFeatures, normGpu } from "./features.ts";
import type { LoadResult, Observation } from "./ingest.ts";

export interface FindQuery { text: string; kernel?: string; gpu?: string; format?: string; limit?: number; maxChars?: number; }
export interface FindHit {
  card: Card; score: number; state: CardState; isOpen: boolean; stateGpu?: string; otherGpuNote?: string;
  crossGpu: boolean; reopenNow?: string; bestObs?: Observation;
  /** Why this card is here, when a model picked it (judge.ts). */
  note?: string;
}

const fmtFamily = (f: string) => f.replace(/_[a-z0-9]+$/, "");
const SIBLING_KIND: Record<string, string[]> = { attention: ["kv_cache"], kv_cache: ["attention"], gemv: ["gemm", "moe"], gemm: ["gemv", "moe"], moe: ["gemv", "gemm"] };
const headroom = (pct?: number, src?: string) => pct !== undefined && src
  ? `${Math.max(0, Math.round((100 - pct) * 10) / 10)}% left (${pct}% roof [${src}])` : "headroom: ?";

function stateForGpu(c: Card, qGpu?: string): Pick<FindHit, "state" | "isOpen" | "stateGpu" | "otherGpuNote" | "crossGpu" | "reopenNow"> {
  if (!qGpu || !c.gpus.length) return { state: c.state, isOpen: c.isOpen, crossGpu: false };
  const local = c.byGpu[qGpu];
  const others = c.gpus.filter((g) => g !== qGpu).map((g) => `${g}:${c.byGpu[g]?.state ?? c.state}`);
  if (local) return { state: local.state, isOpen: local.isOpen, stateGpu: qGpu, otherGpuNote: others.length ? others.join(",") : undefined, crossGpu: false };
  return { state: "unmeasured", isOpen: true, stateGpu: qGpu, otherGpuNote: others.join(","), crossGpu: true, reopenNow: `not measured on ${qGpu}` };
}

/** A kernel's own name (`attn_core_v2`), not a part like "moe": that is a word many records share. */
const kernelName = (k?: string) => { const n = (k ?? "").trim().replace(/^@/, "").toLowerCase(); return n.includes("_") ? n : ""; };
/** The record is about this very kernel: its title is the name, or holds it as a whole word. */
const isAbout = (o: Observation, kernel: string) => o.lever.toLowerCase().split(/[^a-z0-9_.$-]+/).includes(kernel);

/** The GPU a question is about: the one given, else the one its text names. */
export const queryGpu = (q: FindQuery): string | undefined => (q.gpu ? (normGpu(q.gpu) ?? q.gpu.toLowerCase()) : extractFeatures({ lever: q.text, text: q.text }).gpu);
/** A card as a hit without a score, for one that no word of the question matched. */
export const plainHit = (c: Card, gpu?: string): FindHit => ({ card: c, score: 0, ...stateForGpu(c, gpu), bestObs: c.observations[c.observations.length - 1] });

export function findCards(cards: Card[], q: FindQuery): FindHit[] {
  const limit = Math.min(6, Math.max(1, q.limit ?? 6));
  const { mech, part } = rankCards(cards, q);
  const topPart = part.slice(0, Math.min(2, limit));
  const topMech = mech.slice(0, Math.max(0, limit - topPart.length));
  return [...topMech, ...topPart].slice(0, limit);
}

/** Every card that matches, best first: mechanism cards, and doors, lessons and ceilings about a whole part. */
export function rankCards(cards: Card[], q: FindQuery): { mech: FindHit[]; part: FindHit[] } {
  const qf = extractFeatures({ lever: q.text, text: q.text, gpu: q.gpu, format: q.format, kernel: q.kernel });
  const qGpu = q.gpu ? (normGpu(q.gpu) ?? q.gpu.toLowerCase()) : qf.gpu;
  const qTokens = new Set(qf.tokens), qConcerns = new Set(qf.concerns);
  const kernel = kernelName(q.kernel);
  const filterOnly = !q.text.trim() && Boolean(q.kernel || q.gpu || q.format);
  const N = Math.max(1, cards.length), chDf = new Map<string, number>(), tokDf = new Map<string, number>();
  for (const c of cards) {
    for (const ch of c.allChanges) chDf.set(ch, (chDf.get(ch) ?? 0) + 1);
    for (const t of c.tokens) tokDf.set(t, (tokDf.get(t) ?? 0) + 1);
  }
  const idf = (df: Map<string, number>, k: string) => 1 + Math.log((N + 1) / (1 + (df.get(k) ?? 0)));

  const mechHits: FindHit[] = [], partHits: FindHit[] = [];
  for (const c of cards) {
    let stemScore = 0;
    for (const qs of qf.stems) if (c.stems.some((cs) => stemsMatch(qs, cs))) stemScore += 6;
    stemScore = Math.min(9, stemScore);
    // Asked for by name: its own record comes first, also when the name is too short or too special to have a stem.
    if (kernel && c.observations.some((o) => isAbout(o, kernel))) stemScore += 12;

    const samePrimary = qf.kernelKind !== "other" && c.kernelKind !== "other" && qf.kernelKind === c.kernelKind;
    const sameKind = samePrimary || (c.kernelKind !== "other" && qf.kernelKinds.includes(c.kernelKind));
    const siblingKind = !sameKind && qf.kernelKind !== "other" && c.kernelKind !== "other" && Boolean(SIBLING_KIND[qf.kernelKind]?.includes(c.kernelKind));
    const kindMismatch = qf.kernelKind !== "other" && c.kernelKind !== "other" && !sameKind && !siblingKind;
    const samePart = sameKind || siblingKind || qf.kernelKinds.some((k) => c.partTags.includes(k));

    let chRaw = 0, chMatched = 0;
    for (const ch of qf.primaryChanges) {
      if (c.changes.includes(ch)) { chRaw += 2.6 * idf(chDf, ch); chMatched++; }
      else if (c.allChanges.includes(ch)) { chRaw += 1.2 * idf(chDf, ch); chMatched += 0.6; }
    }
    const chgScore = chRaw / Math.sqrt(Math.max(1, qf.primaryChanges.length)) / (1 + 0.12 * Math.max(0, c.changes.length - chMatched));
    let lexRaw = 0;
    for (const t of qTokens) if (c.tokens.has(t)) lexRaw += idf(tokDf, t);
    const lexScore = lexRaw / (1 + 0.04 * Math.min(80, c.tokens.size));
    const gpuInfo = stateForGpu(c, qGpu);
    const gpuScore = qGpu ? (c.byGpu[qGpu] ? 1.0 : gpuInfo.crossGpu ? -0.2 : 0) : 0;
    const fmtScore = qf.formats.length
      ? (qf.formats.some((f) => c.formats.includes(f)) ? 1.2 : qf.formats.some((f) => c.formats.some((cf) => fmtFamily(cf) === fmtFamily(f))) ? 0.6 : 0) : 0;

    let bestObs = c.observations[c.observations.length - 1], bestS = -1;
    for (const o of c.observations) {
      let s = (qGpu && o.features.gpu === qGpu ? 2 : 0) + (qf.formats.some((f) => o.features.formats.includes(f)) ? 1.5 : 0) + (o.outcome !== "open" ? 0.3 : 0);
      for (const qs of qf.stems) if (o.features.stems.some((os) => stemsMatch(qs, os))) s += 3;
      if (kernel && isAbout(o, kernel)) s += 12;
      for (const ch of qf.primaryChanges) if (o.features.primaryChanges.includes(ch)) s += 1.5;
      for (const t of qTokens) if (o.features.tokens.some((ot) => ot === t || (t.length >= 4 && ot.length >= 4 && (ot.startsWith(t) || t.startsWith(ot))))) s += idf(tokDf, t) * 0.4;
      if (s >= bestS) { bestS = s; bestObs = o; }
    }

    if (c.partScope) {
      if (kindMismatch && !stemScore && !c.partTags.includes("all")) continue;
      let cOverlap = 0;
      for (const tag of c.partTags) if (qConcerns.has(tag)) cOverlap++;
      const okPart = stemScore > 0 || samePart || (c.partTags.includes("all") && (lexScore >= 1.6 || (cOverlap >= 1 && chMatched >= 1)))
        || (qf.kernelKind === "other" && cOverlap >= 1 && (lexScore >= 1.2 || chMatched >= 1));
      if (!okPart) continue;
      if (filterOnly && q.kernel && !stemScore && !samePart) continue;
      const pScore = stemScore + (sameKind ? 4.5 : siblingKind ? 2.5 : samePart ? 4.0 : 0) + cOverlap * 1.4 + chgScore * 1.4 + lexScore + gpuScore + fmtScore + (c.partKind === "closed" || c.partKind === "ceiling" ? 0.8 : 0);
      if (pScore >= 4.2 || filterOnly) partHits.push({ card: c, score: pScore, ...gpuInfo, bestObs });
      continue;
    }

    const kindScore = samePrimary ? 2.8 : sameKind ? 1.6 : siblingKind ? 0.7 : kindMismatch ? (stemScore ? 0 : -3.2) : 0;
    const measBonus = c.state !== "unmeasured" ? 0.4 : 0;
    let score = stemScore + chgScore + kindScore + lexScore + gpuScore + fmtScore + measBonus;
    if (q.kernel && kindMismatch && !stemScore) score *= 0.4;
    if (filterOnly) {
      if ((q.kernel && !stemScore && !sameKind) || (qf.formats.length && !fmtScore)) continue;
    } else {
      const otherSide = qf.kernelKind === "other" || c.kernelKind === "other";
      const eligible = stemScore > 0 || (sameKind && chMatched >= 1) || (siblingKind && chMatched >= 1)
        || (otherSide && chMatched >= 1 && (chMatched >= 2 || lexScore >= 1.0 || fmtScore > 0))
        || (sameKind && lexScore >= 2.2) || (otherSide && lexScore >= 3.6) || (kindMismatch && chMatched >= 2 && lexScore >= 1.8);
      if (!eligible || score < 2.2) continue;
    }
    mechHits.push({ card: c, score, ...gpuInfo, bestObs });
  }

  const byScore = (a: FindHit, b: FindHit) => b.score - a.score || b.card.observations.length - a.card.observations.length || (b.card.latestTs > a.card.latestTs ? 1 : b.card.latestTs < a.card.latestTs ? -1 : 0);
  return { mech: mechHits.sort(byScore), part: partHits.sort(byScore) };
}

export function formatFind(hits: FindHit[], q: FindQuery): string {
  const maxChars = Math.min(1800, Math.max(200, q.maxChars ?? 1800));
  if (!hits.length) return "no matching cards (try broader terms or --roots)";
  const shown = hits.slice(0, 6), cap = Math.floor((maxChars - Math.max(0, shown.length - 1)) / shown.length);
  const blocks: string[] = [];
  let used = 0;
  for (const h of shown) {
    const c = h.card, rep = h.bestObs ?? c.observations[c.observations.length - 1];
    const tag = c.partScope ? ` [${c.partKind ?? "part"}]` : "";
    const stateTxt = h.crossGpu
      ? `unmeasured on ${h.stateGpu} (${h.otherGpuNote}; caveats only, no speed promise)`
      : `${h.state}${h.stateGpu ? ` on ${h.stateGpu}` : ""}${h.isOpen ? " (open)" : ""}${h.otherGpuNote ? ` [also ${h.otherGpuNote}]` : ""}`;
    const scope = [c.gpus.join("/") || "gpu?", ...(c.formats.length ? [c.formats.slice(0, 2).join("/")] : []), c.rungs.slice(0, 2).join("/") || "paper"].join("·");
    const gs = h.stateGpu ? c.byGpu[h.stateGpu] : undefined;
    const roof = gs?.roofPct !== undefined ? headroom(gs.roofPct, gs.roofSource) : rep?.roofPct !== undefined ? headroom(rep.roofPct, rep.roofSource ?? rep.source) : headroom(c.roofPct, c.roofSource);
    const held = rep?.heldFixed ?? c.conditions[0];
    const reo = h.crossGpu ? `not measured on ${h.stateGpu}`
      : h.state === c.state ? (c.reopenIf[0] ?? "n/a")
      : h.state === "won_here" ? "re-verify on different GPU/format/SDK"
      : h.state === "at_limit" ? "algorithmic lever lowering bytes/FLOPs"
      : h.state === "lost_here" ? `GPU != ${h.stateGpu}, new SDK or workload`
      : h.state === "contradictory" ? "open — split by conditions"
      : h.state === "version_lost" ? `open (<3 server runs on ${h.stateGpu})`
      : "open — needs timed silicon run";
    const mk = (sw: number, rw: number, hw: number) => [
      `[${c.id}]${tag} ${stateTxt} | ${scope} | ${roof}`,
      `  ${rep ? `${rep.outcome}${rep.effect ? ` ${rep.effect}` : ""}: ${rep.summary.slice(0, sw)} [${rep.source}]` : ""}`,
      `  reopen: ${reo.slice(0, rw)}${held && hw > 0 ? ` | held: ${held.slice(0, hw)}` : ""}`,
      ...(h.note ? [`  ${h.note}`] : []),
    ].join("\n");
    const rem = maxChars - used - (blocks.length ? 1 : 0);
    const lim = Math.min(rem, cap);
    let block = mk(60, 44, 30);
    if (block.length > lim) block = mk(42, 34, 20);
    if (block.length > lim) block = mk(28, 26, 0);
    const extra = blocks.length ? 1 : 0;
    if (used + extra + block.length > maxChars) { if (!blocks.length) blocks.push(`${block.slice(0, maxChars - 1)}…`); break; }
    blocks.push(block); used += extra + block.length;
  }
  return blocks.join("\n");
}

export function formatCard(c: Card): string {
  const gpuLine = Object.entries(c.byGpu).map(([g, s]) => `${g}=${s.state}(${s.obsCount})`).join(", ");
  return [
    `card: ${c.id}${c.partScope ? ` [${c.partKind ?? "part"}]` : ""}  state: ${c.state} (${c.isOpen ? "open" : "closed in scope"})`,
    ...(gpuLine ? [`by gpu: ${gpuLine}`] : []),
    `kernel: ${c.kernelKind}${c.stems.length ? ` [@${c.stems.slice(0, 5).join(", @")}]` : ""}  changes: ${c.changes.join(", ") || "none"}`,
    `scope: gpu=${c.gpus.join(",") || "unknown"}  format=${c.formats.join(",") || "unknown"}  rungs=${c.rungs.join(",") || "none"}`,
    `headroom: ${headroom(c.roofPct, c.roofSource)}${c.differsBy.length ? `  differs: ${c.differsBy.join(", ")}` : ""}`,
    `reopen if: ${c.reopenIf.join("; ")}`,
    ...(c.conditions.length ? [`held-fixed: ${c.conditions.join(" | ")}`] : []),
    ...(c.caveats.length ? [`caveats:\n${c.caveats.map((x) => `  - ${x}`).join("\n")}`] : []),
    `observations (${c.observations.length}):`,
    ...c.observations.map((o) => `  - ${o.ts.slice(0, 10) || "n/a"} ${o.outcome} (${o.features.rung}${o.features.gpu ? `,${o.features.gpu}` : ""})${o.effect ? ` ${o.effect}` : ""}: ${o.lever} — ${o.summary} [${o.source}]`),
  ].join("\n");
}

export function listCards(cards: Card[], opts: { state?: CardState; byHeadroom?: boolean; limit?: number } = {}): Card[] {
  return (opts.state ? cards.filter((c) => c.state === opts.state) : [...cards]).sort((a, b) =>
    opts.byHeadroom ? (b.headroomPct ?? -1) - (a.headroomPct ?? -1) || b.observations.length - a.observations.length
      : b.observations.length - a.observations.length || (b.latestTs > a.latestTs ? 1 : b.latestTs < a.latestTs ? -1 : 0)).slice(0, opts.limit ?? 30);
}

export function formatList(cards: Card[], opts: { state?: CardState; byHeadroom?: boolean; limit?: number } = {}): string {
  const out = listCards(cards, opts);
  if (!out.length) return opts.state ? `no cards in state ${opts.state}` : "no cards";
  return out.map((c) => `${c.id} | ${c.state} | obs=${c.observations.length} | ${headroom(c.roofPct, c.roofSource)} | ${c.gpus.join("/") || "gpu?"} | [${c.observations[c.observations.length - 1]?.source ?? ""}]`).join("\n");
}

export function formatStats(loaded: LoadResult, cards: Card[]): string {
  const counts = Object.fromEntries(CARD_STATES.map((s) => [s, 0])) as Record<CardState, number>;
  let partCards = 0;
  for (const c of cards) { counts[c.state]++; if (c.partScope) partCards++; }
  return [
    `files: ${loaded.filesRead}  observations: ${loaded.observations.length} (experiments=${loaded.byOrigin.experiments}, closed-doors=${loaded.byOrigin["closed-doors"]}, recipes=${loaded.byOrigin.recipes}, lessons=${loaded.byOrigin.lessons})  torn: ${loaded.tornLines}  read: ${loaded.elapsedMs}ms`,
    `cards: ${cards.length} (part=${partCards})  states: ${CARD_STATES.map((s) => `${s}=${counts[s]}`).join(" ")}`,
  ].join("\n");
}
