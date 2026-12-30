/** Feature-first + lexical-IDF matching, cross-GPU caveat gating, and compact <=6 cards / <=1800 chars formatting. */

import { stemsMatch } from "../levernotes.ts";
import { type Card, type CardState, CARD_STATES } from "./cards.ts";
import { extractFeatures, normGpu } from "./features.ts";
import type { LoadResult, Observation } from "./ingest.ts";

export interface FindQuery { text: string; kernel?: string; gpu?: string; format?: string; limit?: number; maxChars?: number; }
export interface FindHit { card: Card; score: number; crossGpu: boolean; reopenNow?: string; bestObs?: Observation; }

const fmtFamily = (f: string) => f.replace(/_[a-z0-9]+$/, "");
const headroom = (pct?: number, src?: string) => pct !== undefined && src
  ? `${Math.max(0, Math.round((100 - pct) * 10) / 10)}% left (${pct}% roof [${src}])` : "headroom: unknown";

export function findCards(cards: Card[], q: FindQuery): FindHit[] {
  const limit = Math.min(6, Math.max(1, q.limit ?? 6));
  const qf = extractFeatures({ lever: q.text, text: q.text, gpu: q.gpu, format: q.format, kernel: q.kernel });
  const qGpu = q.gpu ? (normGpu(q.gpu) ?? q.gpu.toLowerCase()) : qf.gpu;
  const qTokens = new Set(qf.tokens), filterOnly = !q.text.trim() && Boolean(q.kernel || q.gpu || q.format);
  const N = Math.max(1, cards.length), chDf = new Map<string, number>(), tokDf = new Map<string, number>();
  for (const c of cards) {
    for (const ch of c.allChanges) chDf.set(ch, (chDf.get(ch) ?? 0) + 1);
    for (const t of c.tokens) tokDf.set(t, (tokDf.get(t) ?? 0) + 1);
  }
  const idf = (df: Map<string, number>, k: string) => 1 + Math.log((N + 1) / (1 + (df.get(k) ?? 0)));

  const scored: FindHit[] = [];
  for (const c of cards) {
    let stemScore = 0;
    for (const qs of qf.stems) if (c.stems.some((cs) => stemsMatch(qs, cs))) stemScore += 5;
    stemScore = Math.min(8, stemScore);

    let chRaw = 0;
    for (const ch of qf.primaryChanges) chRaw += (c.changes.includes(ch) ? 2.8 : c.allChanges.includes(ch) ? 0.7 : 0) * idf(chDf, ch);
    const chgScore = chRaw / Math.sqrt(Math.max(1, qf.primaryChanges.length) * Math.max(1, c.changes.length));
    const kindScore = qf.kernelKind !== "other" && c.kernelKind !== "other"
      ? (qf.kernelKind === c.kernelKind ? 2.4 : stemScore ? 0 : -3.0) : 0;

    let lexRaw = 0;
    for (const t of qTokens) if (c.tokens.has(t)) lexRaw += idf(tokDf, t);
    const lexScore = lexRaw / (1 + 0.04 * Math.min(80, c.tokens.size));
    const crossGpu = Boolean(qGpu && c.gpus.length > 0 && !c.gpus.includes(qGpu));
    const gpuScore = qGpu ? (c.gpus.includes(qGpu) ? 1.0 : crossGpu ? -0.2 : 0) : 0;
    const fmtScore = qf.formats.length
      ? (qf.formats.some((f) => c.formats.includes(f)) ? 1.2 : qf.formats.some((f) => c.formats.some((cf) => fmtFamily(cf) === fmtFamily(f))) ? 0.6 : 0) : 0;

    let score = stemScore + chgScore + kindScore + lexScore + gpuScore + fmtScore;
    if (q.kernel && qf.kernelKind !== "other" && c.kernelKind !== qf.kernelKind && !stemScore) score *= 0.4;
    if (filterOnly) { if ((q.kernel && !stemScore && c.kernelKind !== qf.kernelKind) || (qf.formats.length && !fmtScore)) continue; }
    else if (!(stemScore > 0 || chgScore >= 1.2 || lexScore >= 2.3) || score < 2.4) continue;

    const pool = c.observations.filter((o) => o.outcome !== "gotcha"), obsPool = pool.length ? pool : c.observations;
    let bestObs = obsPool[obsPool.length - 1], bestS = -1;
    for (const o of obsPool) {
      let s = (qGpu && o.features.gpu === qGpu ? 2 : 0) + (qf.formats.some((f) => o.features.formats.includes(f)) ? 2 : 0);
      for (const t of qTokens) if (o.features.tokens.includes(t)) s += 1;
      if (s >= bestS) { bestS = s; bestObs = o; }
    }
    scored.push({ card: c, score, crossGpu, reopenNow: crossGpu ? `not measured on ${qGpu}` : undefined, bestObs });
  }

  scored.sort((a, b) => b.score - a.score || b.card.observations.length - a.card.observations.length || b.card.latestTs.localeCompare(a.card.latestTs));
  if (!scored.length) return [];
  const floor = filterOnly ? 0 : Math.max(2.4, scored[0].score * 0.62);
  return scored.filter((h) => h.score >= floor).slice(0, limit);
}

export function formatFind(hits: FindHit[], q: FindQuery): string {
  const maxChars = Math.min(1800, Math.max(200, q.maxChars ?? 1800));
  if (!hits.length) return "no matching cards (try broader terms or --roots)";
  const blocks: string[] = [];
  let used = 0;
  for (const h of hits.slice(0, 6)) {
    const c = h.card, rep = h.bestObs ?? c.observations[c.observations.length - 1];
    const scope = [c.gpus.join("/") || "gpu?", c.formats.slice(0, 3).join("/") || "fmt?", c.rungs.join("/") || "unmeasured"].join(" · ");
    const cross = h.crossGpu ? (c.state === "won_here" ? ` | ${h.reopenNow} (caveats only, no speed promise)` : ` | reopen: ${h.reopenNow}`) : "";
    const held = rep?.heldFixed ?? c.conditions[0];
    const roof = rep?.roofPct !== undefined ? headroom(rep.roofPct, rep.roofSource ?? rep.source) : headroom(c.roofPct, c.roofSource);
    const block = [
      `[${c.id}] ${c.state}${c.isOpen ? " (open)" : ""} | ${scope} | ${roof}`,
      `  ${rep ? `${rep.outcome}${rep.effect ? ` ${rep.effect}` : ""}: ${rep.summary.slice(0, 95)} [${rep.source}]` : ""}`,
      `  reopen: ${c.reopenIf[0] ?? "n/a"}${cross}${held ? ` | held: ${held.slice(0, 58)}` : ""}`,
    ].join("\n");
    const extra = blocks.length ? 1 : 0;
    if (used + extra + block.length > maxChars) { if (!blocks.length) blocks.push(`${block.slice(0, maxChars - 1)}…`); break; }
    blocks.push(block); used += extra + block.length;
  }
  return blocks.join("\n");
}

export function formatCard(c: Card): string {
  return [
    `card: ${c.id}  state: ${c.state} (${c.isOpen ? "open" : "closed in scope"})`,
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
      : b.observations.length - a.observations.length || b.latestTs.localeCompare(a.latestTs)).slice(0, opts.limit ?? 30);
}

export function formatList(cards: Card[], opts: { state?: CardState; byHeadroom?: boolean; limit?: number } = {}): string {
  const out = listCards(cards, opts);
  if (!out.length) return opts.state ? `no cards in state ${opts.state}` : "no cards";
  return out.map((c) => `${c.id} | ${c.state} | obs=${c.observations.length} | ${headroom(c.roofPct, c.roofSource)} | ${c.gpus.join("/") || "gpu?"} | [${c.observations[c.observations.length - 1]?.source ?? ""}]`).join("\n");
}

export function formatStats(loaded: LoadResult, cards: Card[]): string {
  const counts = Object.fromEntries(CARD_STATES.map((s) => [s, 0])) as Record<CardState, number>;
  for (const c of cards) counts[c.state]++;
  return [
    `files: ${loaded.filesRead}  observations: ${loaded.observations.length} (experiments=${loaded.byOrigin.experiments}, closed-doors=${loaded.byOrigin["closed-doors"]}, recipes=${loaded.byOrigin.recipes})  torn: ${loaded.tornLines}  read: ${loaded.elapsedMs}ms`,
    `cards: ${cards.length}  states: ${CARD_STATES.map((s) => `${s}=${counts[s]}`).join(" ")}`,
  ].join("\n");
}
