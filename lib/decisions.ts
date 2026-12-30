/**
 * T4 Decisions & Cost per Thread: read-only report over T1 threads and existing traces/sessions.
 *
 * For each thread:
 *   - ideas on the table when it started (other open ideas/levers in the same workspace)
 *   - why this one (from the note's own rationale if present, else "not said"; never prompt/answer text)
 *   - knowledge shown before it started (safe doc/tool labels only; never raw content)
 *   - cost: GPU seconds, GPU queue wait, wall time, agent idle/wait gaps, turns, and tokens across
 *     pi, Claude Code, and agy sessions.
 *
 * Rules:
 *   - Monetary cost is reported ONLY when a named, dated list price (or models.json entry) matches;
 *     unpriced models (including agy) report tokens only with no invented price.
 *   - Turns outside every thread window are reported explicitly as `unattributed` with their share
 *     of total workspace tokens — never silently spread onto threads.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Price, priceTable } from "./cost.ts";
import { Ledger, type LedgerEntry } from "./ledger.ts";
import {
  defaultSessionRoots,
  loadSessionActivity,
  type KnowledgeEvent,
  type SessionActivity,
  type SessionCli,
  type SessionRoots,
  type UsageTurn,
} from "./session-usage.ts";
import { mentionsIdent, normId } from "./thread.ts";
import { readThreadsWithMeta, type ThreadCertainty, type ThreadRecord } from "./thread-view.ts";
import { redact } from "./trace.ts";

export interface NamedPrice {
  price: Price;
  /** Published source and date, e.g. "Anthropic list prices (2025-05)" or "pi models.json". */
  source: string;
}

/**
 * Published Anthropic list prices ($/M tokens), named with their publication date.
 * Matched strictly to known published model families; unknown/future models and unpriced CLIs
 * (including agy) stay unpriced with no invented dollar figure.
 */
export const PUBLISHED_CLAUDE_LIST_PRICES: ReadonlyArray<{ match: RegExp; price: Price; source: string }> = [
  { match: /^claude-opus-4-5\b/i, price: { input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0 }, source: "Anthropic Claude Opus 4.5 list price (2025-11)" },
  { match: /^claude-opus-4(?:-[01])?\b/i, price: { input: 15.0, cacheRead: 1.5, cacheWrite: 18.75, output: 75.0 }, source: "Anthropic Claude Opus 4 list price (2025-05)" },
  { match: /^claude-(?:sonnet-4|3-[57]-sonnet)\b/i, price: { input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 }, source: "Anthropic Claude Sonnet list price (2025-05)" },
  { match: /^claude-haiku-4-5\b/i, price: { input: 1.0, cacheRead: 0.1, cacheWrite: 1.25, output: 5.0 }, source: "Anthropic Claude Haiku 4.5 list price (2025-10)" },
  { match: /^claude-3-5-haiku\b/i, price: { input: 0.8, cacheRead: 0.08, cacheWrite: 1.0, output: 4.0 }, source: "Anthropic Claude 3.5 Haiku list price (2024-10)" },
];

export const IDLE_GAP_S = 120;
const KNOWLEDGE_LOOKBACK_MS = 2 * 3600_000;
const DECISION_LOOKBACK_MS = 15 * 60_000;
const PRIOR_GAP_MAX_MS = 2 * 3600_000;

export interface TokenTotals {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** input + cacheRead + cacheWrite + output */
  total: number;
}

export interface TableIdea {
  threadId: string;
  lever?: string;
  target?: string;
  expectedGainPct?: number;
}

export interface KnowledgeShown {
  kind: KnowledgeEvent["kind"] | "lead_ref";
  label: string;
  count: number;
  lastTs?: string;
}

export type WhySource = "decision_note" | "idea_note" | "lever_note" | "not_said";
export type WindowKind = "span" | "prior_gap" | "point";

export interface ThreadCost {
  gpuS: number;
  queueWaitS: number;
  wallS: number;
  idleWaitS: number;
  turns: number;
  /** Number of turns split with >= 1 concurrently active thread in the same workspace. */
  sharedTurns: number;
  tokens: TokenTotals;
  byCli: Partial<Record<SessionCli, { turns: number; tokens: TokenTotals }>>;
  /** USD for priced turns only; omitted when no turns in this thread had a known price. */
  costUsd?: number;
  pricedTokens: number;
  unpricedTokens: number;
  priceSources: string[];
}

export interface ThreadDecision {
  threadId: string;
  workspace: string;
  lever?: string;
  target?: string;
  outcome?: ThreadRecord["outcome"];
  certainty: ThreadCertainty;
  windowKind: WindowKind;
  startedAt?: string;
  endedAt?: string;
  /** Other ideas/levers already open in this workspace when this thread began. */
  onTheTable: TableIdea[];
  /** Selection rationale from the note itself, or "not said". */
  why: string;
  whySource: WhySource;
  /** Safe doc/tool labels of knowledge shown before this thread started. */
  knowledgeBefore: KnowledgeShown[];
  cost: ThreadCost;
}

export interface WorkspaceDecisionSummary {
  workspace: string;
  stateDir: string;
  clis: SessionCli[];
  sources: SessionActivity["sources"];
  threads: number;
  totalTurns: number;
  totalTokens: TokenTotals;
  attributedTokens: TokenTotals;
  unattributedTurns: number;
  unattributedTokens: TokenTotals;
  unattributedSharePct: number;
  gpuS: number;
  queueWaitS: number;
  costUsd?: number;
  pricedTokens: number;
  unpricedTokens: number;
  priceSources: string[];
  warnings: string[];
}

export interface DecisionsReport {
  workspaces: WorkspaceDecisionSummary[];
  threads: ThreadDecision[];
  totals: {
    threads: number;
    kept: number;
    rejected: number;
    inconclusive: number;
    open: number;
    withReason: number;
    notSaid: number;
    gpuS: number;
    queueWaitS: number;
    wallS: number;
    idleWaitS: number;
    turns: number;
    tokens: TokenTotals;
    attributedTokens: TokenTotals;
    unattributedTurns: number;
    unattributedTokens: TokenTotals;
    unattributedSharePct: number;
    costUsd?: number;
    pricedTokens: number;
    unpricedTokens: number;
    priceSources: string[];
    /** Total workspace tokens (incl. unattributed) per kept thread, when kept > 0. */
    tokensPerKept?: number;
    gpuSPerKept?: number;
  };
}

export interface DecisionOptions {
  roots?: SessionRoots;
  /** Override pi models.json price map (pass `{}` in tests to stay isolated from host home). */
  piPrices?: Record<string, Price>;
  /** Named dated prices for additional models if explicitly provided by caller. */
  extraPrices?: Record<string, NamedPrice>;
  /** Set false to disable built-in Anthropic list prices for Claude Code models. */
  useClaudeListPrices?: boolean;
}

const zeroTokens = (): TokenTotals => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 });

function addTokens(dst: TokenTotals, src: Pick<TokenTotals, "input" | "cacheRead" | "cacheWrite" | "output">, weight = 1): void {
  dst.input += src.input * weight;
  dst.cacheRead += src.cacheRead * weight;
  dst.cacheWrite += src.cacheWrite * weight;
  dst.output += src.output * weight;
  dst.total = dst.input + dst.cacheRead + dst.cacheWrite + dst.output;
}

function roundTokens(t: TokenTotals): TokenTotals {
  const input = Math.round(t.input);
  const cacheRead = Math.round(t.cacheRead);
  const cacheWrite = Math.round(t.cacheWrite);
  const output = Math.round(t.output);
  return { input, cacheRead, cacheWrite, output, total: input + cacheRead + cacheWrite + output };
}

function piModelsSourceLabel(agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent")): string {
  try {
    const d = new Date(fs.statSync(path.join(agentDir, "models.json")).mtimeMs).toISOString().slice(0, 10);
    return `pi models.json (${d})`;
  } catch {
    return "pi models.json";
  }
}

function hasPositivePrice(p: Price): boolean {
  return p.input > 0 || p.output > 0 || p.cacheRead > 0 || p.cacheWrite > 0;
}

function coversTurnBuckets(turn: UsageTurn, p: Price): boolean {
  if (!hasPositivePrice(p)) return false;
  if (turn.input > 0 && p.input <= 0) return false;
  if (turn.cacheRead > 0 && p.cacheRead <= 0) return false;
  if (turn.cacheWrite > 0 && p.cacheWrite <= 0) return false;
  if (turn.output > 0 && p.output <= 0) return false;
  return true;
}

function resolveTurnPrice(
  turn: UsageTurn,
  piPrices: Record<string, Price>,
  piSource: string,
  extraPrices: Record<string, NamedPrice>,
  useClaudeList: boolean,
): NamedPrice | undefined {
  const m = turn.model;
  if (!m) return undefined;
  if (extraPrices[m] && coversTurnBuckets(turn, extraPrices[m].price)) return extraPrices[m];
  if (turn.cli === "pi" && piPrices[m] && coversTurnBuckets(turn, piPrices[m])) return { price: piPrices[m], source: piSource };
  if (turn.cli === "claude" && useClaudeList) {
    const hit = PUBLISHED_CLAUDE_LIST_PRICES.find((c) => c.match.test(m));
    if (hit && coversTurnBuckets(turn, hit.price)) return { price: hit.price, source: hit.source };
  }
  // Never invent a price for agy or any model missing a complete dated price.
  return undefined;
}

const turnPriceUsd = (t: UsageTurn, p: Price): number =>
  (t.input * p.input + t.cacheRead * p.cacheRead + t.cacheWrite * p.cacheWrite + t.output * p.output) / 1e6;

const RATIONALE_RE =
  /\b(because|since|why:|reason:|chosen over|instead of|highest|largest|biggest|dominant|bottleneck|roofline|ceiling|gap|bound|takes\s+\d+(?:\.\d+)?\s*(?:ms|us|s)|%\s*of\s+(?:decode|prefill|total|step|time))\b/i;

function cleanReason(raw: string): string {
  const one = redact(raw).replace(/\s+/g, " ").trim();
  return one.length > 200 ? `${one.slice(0, 197)}...` : one;
}

function extractWhy(
  t: ThreadRecord,
  startMs: number,
  decisionNotes: Array<{ tsMs: number; entry: LedgerEntry }>,
): { why: string; whySource: WhySource } {
  // 1. Explicit decision note linked to this thread or shortly before it naming this lever/target/thread.
  const linkedDecision = t.notes.find((n) => n.item.noteKind === "decision" && n.item.text?.trim());
  if (linkedDecision?.item.text) return { why: cleanReason(linkedDecision.item.text), whySource: "decision_note" };

  if (Number.isFinite(startMs)) {
    const idents = [t.threadId, t.lever, t.target].filter((x): x is string => Boolean(x && x.length >= 3)).map(normId);
    for (let i = decisionNotes.length - 1; i >= 0; i--) {
      const dn = decisionNotes[i];
      if (dn.tsMs > startMs) continue;
      if (startMs - dn.tsMs > DECISION_LOOKBACK_MS) break;
      const txt = dn.entry.text?.trim();
      if (!txt) continue;
      const hay = normId(txt);
      if (idents.some((id) => mentionsIdent(hay, id))) {
        return { why: cleanReason(txt), whySource: "decision_note" };
      }
    }
  }

  // 2. Rationale written on the starting idea note (mechanism or text with explicit rationale cue).
  for (const idea of t.ideas) {
    const mech = idea.item.mechanism?.trim();
    if (mech && RATIONALE_RE.test(mech)) return { why: cleanReason(mech), whySource: "idea_note" };
    const txt = idea.item.text?.trim();
    if (txt && RATIONALE_RE.test(txt)) return { why: cleanReason(txt), whySource: "idea_note" };
  }

  // 3. Rationale written on a pre-run open lever proposal (never a post-hoc conclusion's result text).
  for (const n of t.notes) {
    if (n.item.kind !== "lever") continue;
    const mech = n.item.mechanism?.trim();
    if (mech && RATIONALE_RE.test(mech)) return { why: cleanReason(mech), whySource: "lever_note" };
    const rsn = (n.item.reason ?? n.item.text ?? "").trim();
    if (rsn && RATIONALE_RE.test(rsn)) return { why: cleanReason(rsn), whySource: "lever_note" };
  }

  return { why: "not said", whySource: "not_said" };
}

interface ThreadWindow {
  t: ThreadRecord;
  startMs: number;
  endMs: number;
  conclMs: number;
  winStartMs: number;
  winEndMs: number;
  windowKind: WindowKind;
}

function threadTimeSpan(t: ThreadRecord): { startMs: number; endMs: number; conclMs: number } {
  let startMs = Infinity;
  let endMs = 0;
  let conclMs = 0;
  const absorb = (iso?: string, isConcl = false) => {
    const ms = Date.parse(iso ?? "");
    if (!Number.isFinite(ms)) return;
    if (ms < startMs) startMs = ms;
    if (ms > endMs) endMs = ms;
    if (isConcl && ms > conclMs) conclMs = ms;
  };
  for (const x of t.ideas) absorb(x.item.ts);
  for (const x of t.notes) absorb(x.item.ts);
  for (const x of t.variants) absorb(x.item.ts);
  for (const x of t.conclusions) absorb(x.item.ts, true);
  for (const x of t.jobs) {
    absorb(x.item.startedAt);
    if (x.item.exitCode !== undefined) {
      const exitFile = `${x.item.metaPath.slice(0, -5)}.exit`;
      try {
        const em = fs.statSync(exitFile).mtimeMs;
        if (em > endMs) endMs = em;
      } catch {
        // exit mtime unavailable
      }
    }
  }
  for (const x of t.boxRuns) {
    absorb(x.item.phases.queued ?? x.item.phases.acquired ?? x.item.ts);
    absorb(x.item.phases.released ?? x.item.ts);
  }
  return { startMs, endMs, conclMs };
}

function computeWindows(wsThreads: ThreadRecord[]): ThreadWindow[] {
  const raw = wsThreads
    .map((t) => ({ t, ...threadTimeSpan(t) }))
    .filter((x) => Number.isFinite(x.startMs) && x.endMs > 0)
    .sort((a, b) => a.startMs - b.startMs);

  const out: ThreadWindow[] = [];
  let prevConclEnd = 0;
  for (const r of raw) {
    let winStartMs = r.startMs;
    let winEndMs = r.endMs;
    let windowKind: WindowKind = "span";
    if (r.endMs <= r.startMs) {
      if (r.conclMs > 0 || r.t.boxRuns.length > 0 || r.t.jobs.length > 0) {
        const floor = prevConclEnd > 0 ? Math.max(prevConclEnd, r.endMs - PRIOR_GAP_MAX_MS) : r.endMs - PRIOR_GAP_MAX_MS;
        winStartMs = Math.min(r.endMs, floor);
        windowKind = winStartMs < winEndMs ? "prior_gap" : "point";
      } else {
        windowKind = "point";
      }
    }
    out.push({ ...r, winStartMs, winEndMs, windowKind });
    if (r.conclMs > prevConclEnd) prevConclEnd = r.conclMs;
  }
  return out;
}

function localGpuSeconds(t: ThreadRecord): number {
  const boxJobNames = new Set(t.boxRuns.map((r) => r.item.jobName).filter(Boolean));
  let s = 0;
  for (const j of t.jobs) {
    if (!j.item.gpu || boxJobNames.has(j.item.name)) continue;
    const start = Date.parse(j.item.startedAt ?? "");
    if (!Number.isFinite(start)) continue;
    try {
      const em = fs.statSync(`${j.item.metaPath.slice(0, -5)}.exit`).mtimeMs;
      if (em > start) s += (em - start) / 1000;
    } catch {
      // no exit file
    }
  }
  return s;
}

function collectKnowledgeBefore(t: ThreadRecord, startMs: number, wsKnowledge: KnowledgeEvent[]): KnowledgeShown[] {
  const map = new Map<string, KnowledgeShown>();
  const add = (kind: KnowledgeShown["kind"], label: string, ts?: string) => {
    const k = `${kind}|${label}`;
    const prev = map.get(k);
    if (prev) {
      prev.count++;
      if (ts && (!prev.lastTs || ts > prev.lastTs)) prev.lastTs = ts;
    } else {
      map.set(k, { kind, label, count: 1, ...(ts ? { lastTs: ts } : {}) });
    }
  };
  if (Number.isFinite(startMs)) {
    for (const ev of wsKnowledge) {
      if (ev.tsMs > startMs) break;
      const maxAge = ev.kind === "knowledge_doc" ? 24 * 3600_000 : KNOWLEDGE_LOOKBACK_MS;
      if (startMs - ev.tsMs <= maxAge) add(ev.kind, ev.label, ev.ts);
    }
  }
  // Explicit lead references recorded on ledger entries in this thread (self-tags like `family` are not prior knowledge).
  for (const x of [...t.ideas, ...t.notes, ...t.conclusions]) {
    if (x.item.lead) add("lead_ref", `lead:${x.item.lead}`, x.item.ts);
  }
  return [...map.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
}

/** Build the T4 decisions & cost report across one or more `.loom-distro` stateDirs. Strictly read-only. */
export async function buildDecisionsReport(
  stateDirs: string | string[],
  opts: DecisionOptions = {},
): Promise<DecisionsReport> {
  const list = [...new Set((Array.isArray(stateDirs) ? stateDirs : [stateDirs]).map((d) => path.resolve(d)))];
  const { threads } = readThreadsWithMeta(list);
  const roots = opts.roots ?? defaultSessionRoots();
  const piPrices = opts.piPrices ?? priceTable();
  const piSource = opts.piPrices ? "pi models.json (override)" : piModelsSourceLabel();
  const extraPrices = opts.extraPrices ?? {};
  const useClaudeList = opts.useClaudeListPrices ?? true;

  const byStateDir = new Map<string, ThreadRecord[]>();
  for (const d of list) byStateDir.set(d, []);
  for (const t of threads) {
    const k = path.resolve(t.stateDir);
    if (!byStateDir.has(k)) byStateDir.set(k, []);
    byStateDir.get(k)!.push(t);
  }

  const wsSummaries: WorkspaceDecisionSummary[] = [];
  const allDecisions: ThreadDecision[] = [];

  for (const [sd, wsThreads] of byStateDir) {
    const activity = await loadSessionActivity(sd, roots);
    const ledgerEntries = new Ledger(path.join(sd, "experiments.jsonl")).read();
    const decisionNotes = ledgerEntries
      .filter((e) => e.kind === "note" && e.noteKind === "decision")
      .map((entry) => ({ tsMs: Date.parse(entry.ts || "0"), entry }))
      .filter((x) => Number.isFinite(x.tsMs))
      .sort((a, b) => a.tsMs - b.tsMs);

    const windows = computeWindows(wsThreads);
    const acc = windows.map((w) => ({
      w,
      turns: 0,
      sharedTurns: 0,
      tokens: zeroTokens(),
      byCli: {} as Record<string, { turns: number; tokens: TokenTotals }>,
      idleWaitS: 0,
      costUsd: 0,
      hasPriced: false,
      pricedTokens: 0,
      unpricedTokens: 0,
      priceSources: new Set<string>(),
    }));

    const wsTotalTokens = zeroTokens();
    const wsAttributedTokens = zeroTokens();
    const wsUnattributedTokens = zeroTokens();
    let wsUnattributedTurns = 0;
    let wsCostUsd = 0;
    let wsHasPriced = false;
    let wsPricedTokens = 0;
    let wsUnpricedTokens = 0;
    const wsPriceSources = new Set<string>();

    // Attribute each turn strictly to threads whose window contains turn.tsMs; never spread unattributed turns.
    for (const turn of activity.turns) {
      addTokens(wsTotalTokens, turn, 1);
      const turnTok = turn.input + turn.cacheRead + turn.cacheWrite + turn.output;
      const priced = resolveTurnPrice(turn, piPrices, piSource, extraPrices, useClaudeList);
      const usd = priced ? turnPriceUsd(turn, priced.price) : undefined;
      if (usd !== undefined && priced) {
        wsCostUsd += usd;
        wsHasPriced = true;
        wsPricedTokens += turnTok;
        wsPriceSources.add(priced.source);
      } else {
        wsUnpricedTokens += turnTok;
      }

      const active = acc.filter((a) => a.w.windowKind !== "point" && turn.tsMs >= a.w.winStartMs && turn.tsMs <= a.w.winEndMs);
      if (!active.length) {
        wsUnattributedTurns++;
        addTokens(wsUnattributedTokens, turn, 1);
        continue;
      }
      addTokens(wsAttributedTokens, turn, 1);
      const weight = 1 / active.length;
      const shared = active.length > 1;
      for (const a of active) {
        a.turns += weight;
        if (shared) a.sharedTurns++;
        addTokens(a.tokens, turn, weight);
        const bc = (a.byCli[turn.cli] ??= { turns: 0, tokens: zeroTokens() });
        bc.turns += weight;
        addTokens(bc.tokens, turn, weight);
        if (usd !== undefined && priced) {
          a.costUsd += usd * weight;
          a.hasPriced = true;
          a.pricedTokens += turnTok * weight;
          a.priceSources.add(priced.source);
        } else {
          a.unpricedTokens += turnTok * weight;
        }
      }
    }

    // Idle/wait gaps (> IDLE_GAP_S) between consecutive turns within the same session.
    const prevBySession = new Map<string, number>();
    for (const turn of activity.turns) {
      const sk = `${turn.cli}:${turn.session}`;
      const prev = prevBySession.get(sk);
      prevBySession.set(sk, turn.tsMs);
      if (prev === undefined) continue;
      const gapS = (turn.tsMs - prev) / 1000;
      if (gapS <= IDLE_GAP_S) continue;
      // Clip gap to active thread windows (splitting across concurrent overlaps).
      const overlapping = acc.filter((a) => a.w.windowKind !== "point" && a.w.winEndMs > prev && a.w.winStartMs < turn.tsMs);
      if (!overlapping.length) continue;
      for (const a of overlapping) {
        const lo = Math.max(prev, a.w.winStartMs);
        const hi = Math.min(turn.tsMs, a.w.winEndMs);
        if (hi > lo) a.idleWaitS += ((hi - lo) / 1000) / overlapping.length;
      }
    }

    let wsGpuS = 0;
    let wsQueueWaitS = 0;

    for (const a of acc) {
      const { t, startMs, winStartMs, winEndMs, windowKind } = a.w;
      const isIdeaOrProposal = (o: ThreadWindow) =>
        o.t.ideas.length > 0 || o.t.notes.some((n) => n.item.kind === "lever");
      const onTheTable: TableIdea[] = windows
        .filter((o) => o.t.threadId !== t.threadId && isIdeaOrProposal(o) && o.startMs < startMs && (o.conclMs === 0 || o.conclMs > startMs))
        .map((o) => ({
          threadId: o.t.threadId,
          ...(o.t.lever ? { lever: o.t.lever } : {}),
          ...(o.t.target ? { target: o.t.target } : {}),
          ...(o.t.forecast?.value !== undefined ? { expectedGainPct: o.t.forecast.value } : {}),
        }));

      const { why, whySource } = extractWhy(t, startMs, decisionNotes);
      const knowledgeBefore = collectKnowledgeBefore(t, startMs, activity.knowledge);

      const boxGpuS = t.boxRuns.reduce((s, r) => s + (Number(r.item.gpuS) || 0), 0);
      const gpuS = +(boxGpuS + localGpuSeconds(t)).toFixed(1);
      const queueWaitS = +t.boxRuns.reduce((s, r) => s + (Number(r.item.waitS) || 0), 0).toFixed(1);
      const wallS = +Math.max(0, (winEndMs - winStartMs) / 1000).toFixed(1);
      wsGpuS += gpuS;
      wsQueueWaitS += queueWaitS;

      const byCli: ThreadCost["byCli"] = {};
      for (const [k, v] of Object.entries(a.byCli)) {
        byCli[k as SessionCli] = { turns: +v.turns.toFixed(1), tokens: roundTokens(v.tokens) };
      }

      allDecisions.push({
        threadId: t.threadId,
        workspace: t.workspace,
        ...(t.lever ? { lever: t.lever } : {}),
        ...(t.target ? { target: t.target } : {}),
        ...(t.outcome ? { outcome: t.outcome } : {}),
        certainty: t.certainty,
        windowKind,
        ...(t.startedAt ? { startedAt: t.startedAt } : {}),
        ...(t.endedAt ? { endedAt: t.endedAt } : {}),
        onTheTable,
        why,
        whySource,
        knowledgeBefore,
        cost: {
          gpuS,
          queueWaitS,
          wallS,
          idleWaitS: +a.idleWaitS.toFixed(1),
          turns: +a.turns.toFixed(1),
          sharedTurns: a.sharedTurns,
          tokens: roundTokens(a.tokens),
          byCli,
          ...(a.hasPriced ? { costUsd: +a.costUsd.toFixed(4) } : {}),
          pricedTokens: Math.round(a.pricedTokens),
          unpricedTokens: Math.round(a.unpricedTokens),
          priceSources: [...a.priceSources].sort(),
        },
      });
    }

    const totalTok = roundTokens(wsTotalTokens);
    const attrTok = roundTokens(wsAttributedTokens);
    const unattrTok = roundTokens(wsUnattributedTokens);
    wsSummaries.push({
      workspace: path.basename(activity.workspace) || activity.workspace,
      stateDir: sd,
      clis: activity.clis,
      sources: activity.sources,
      threads: acc.length,
      totalTurns: activity.turns.length,
      totalTokens: totalTok,
      attributedTokens: attrTok,
      unattributedTurns: wsUnattributedTurns,
      unattributedTokens: unattrTok,
      unattributedSharePct: totalTok.total > 0 ? +((100 * unattrTok.total) / totalTok.total).toFixed(1) : 0,
      gpuS: +wsGpuS.toFixed(1),
      queueWaitS: +wsQueueWaitS.toFixed(1),
      ...(wsHasPriced ? { costUsd: +wsCostUsd.toFixed(4) } : {}),
      pricedTokens: Math.round(wsPricedTokens),
      unpricedTokens: Math.round(wsUnpricedTokens),
      priceSources: [...wsPriceSources].sort(),
      warnings: activity.warnings,
    });
  }

  // Project-wide totals.
  const totTokens = zeroTokens();
  const totAttr = zeroTokens();
  const totUnattr = zeroTokens();
  let totTurns = 0;
  let totUnattrTurns = 0;
  let totCostUsd = 0;
  let totHasPriced = false;
  let pricedTokens = 0;
  let unpricedTokens = 0;
  const allPriceSources = new Set<string>();
  for (const w of wsSummaries) {
    addTokens(totTokens, w.totalTokens, 1);
    addTokens(totAttr, w.attributedTokens, 1);
    addTokens(totUnattr, w.unattributedTokens, 1);
    totTurns += w.totalTurns;
    totUnattrTurns += w.unattributedTurns;
    if (w.costUsd !== undefined) {
      totCostUsd += w.costUsd;
      totHasPriced = true;
    }
    pricedTokens += w.pricedTokens;
    unpricedTokens += w.unpricedTokens;
    for (const s of w.priceSources) allPriceSources.add(s);
  }
  const kept = allDecisions.filter((d) => d.outcome === "kept").length;
  const rejected = allDecisions.filter((d) => d.outcome === "rejected").length;
  const inconclusive = allDecisions.filter((d) => d.outcome === "inconclusive").length;
  const open = allDecisions.length - kept - rejected - inconclusive;
  const withReason = allDecisions.filter((d) => d.whySource !== "not_said").length;
  const gpuS = +allDecisions.reduce((s, d) => s + d.cost.gpuS, 0).toFixed(1);
  const queueWaitS = +allDecisions.reduce((s, d) => s + d.cost.queueWaitS, 0).toFixed(1);
  const wallS = +allDecisions.reduce((s, d) => s + d.cost.wallS, 0).toFixed(1);
  const idleWaitS = +allDecisions.reduce((s, d) => s + d.cost.idleWaitS, 0).toFixed(1);
  const costUsd = totHasPriced ? +totCostUsd.toFixed(4) : undefined;
  const priceSources = [...allPriceSources].sort();

  const totTokR = roundTokens(totTokens);
  const totUnattrR = roundTokens(totUnattr);

  return {
    workspaces: wsSummaries,
    threads: allDecisions,
    totals: {
      threads: allDecisions.length,
      kept,
      rejected,
      inconclusive,
      open,
      withReason,
      notSaid: allDecisions.length - withReason,
      gpuS,
      queueWaitS,
      wallS,
      idleWaitS,
      turns: totTurns,
      tokens: totTokR,
      attributedTokens: roundTokens(totAttr),
      unattributedTurns: totUnattrTurns,
      unattributedTokens: totUnattrR,
      unattributedSharePct: totTokR.total > 0 ? +((100 * totUnattrR.total) / totTokR.total).toFixed(1) : 0,
      ...(costUsd !== undefined ? { costUsd } : {}),
      pricedTokens,
      unpricedTokens,
      priceSources,
      ...(kept > 0 ? { tokensPerKept: Math.round(totTokR.total / kept), gpuSPerKept: +(gpuS / kept).toFixed(1) } : {}),
    },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Formatting (counts + note reason only; never prompt/answer text)                            */

function fmtTok(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtDur(s: number): string {
  if (s >= 3600) return `${(s / 3600).toFixed(1)}h`;
  if (s >= 60) return `${(s / 60).toFixed(1)}m`;
  return `${Math.round(s)}s`;
}

export function formatThreadDecision(d: ThreadDecision): string {
  const c = d.cost;
  const clis = Object.keys(c.byCli).join("+") || "none";
  const costPart =
    c.costUsd !== undefined
      ? `$${c.costUsd.toFixed(2)}${c.unpricedTokens > 0 ? ` + ${fmtTok(c.unpricedTokens)} unpriced tok` : ""}`
      : c.tokens.total > 0
        ? "tokens only (no list price)"
        : "-";
  const lines = [
    `thread ${d.threadId} | ${d.lever ?? d.target ?? "-"} | ${d.outcome ?? "open"} | ${d.certainty} | ws=${d.workspace}`,
    `  on table (${d.onTheTable.length}): ${d.onTheTable.length ? d.onTheTable.slice(0, 6).map((x) => x.lever ?? x.target ?? x.threadId).join(", ") : "none"}`,
    `  why (${d.whySource}): ${d.why}`,
    `  knowledge before (${d.knowledgeBefore.length}): ${d.knowledgeBefore.length ? d.knowledgeBefore.map((k) => `${k.label}${k.count > 1 ? ` x${k.count}` : ""}`).join(", ") : "none"}`,
    `  cost [${clis}, ${d.windowKind}]: gpu=${fmtDur(c.gpuS)} queueWait=${fmtDur(c.queueWaitS)} wall=${fmtDur(c.wallS)} idleWait=${fmtDur(c.idleWaitS)} | turns=${c.turns}${c.sharedTurns ? ` (${c.sharedTurns} shared)` : ""} | tok=${fmtTok(c.tokens.total)} (in=${fmtTok(c.tokens.input)} cacheRead=${fmtTok(c.tokens.cacheRead)} cacheWrite=${fmtTok(c.tokens.cacheWrite)} out=${fmtTok(c.tokens.output)}) | ${costPart}`,
  ];
  return lines.join("\n");
}

export function formatDecisionsReport(
  rep: DecisionsReport,
  opts: { limit?: number; sort?: "recent" | "tokens" | "gpu" | "wall" } = {},
): string {
  const t = rep.totals;
  const clis = [...new Set(rep.workspaces.flatMap((w) => w.clis))].join(", ") || "none";
  const lines: string[] = [
    `decisions: ${t.threads} threads (${t.kept} kept, ${t.rejected} rejected, ${t.inconclusive} inconclusive, ${t.open} open) across ${rep.workspaces.length} workspace(s); CLIs: ${clis}`,
    `  reasons: ${t.withReason} stated, ${t.notSaid} not said`,
    `  gpu: ${fmtDur(t.gpuS)} (queue wait ${fmtDur(t.queueWaitS)}) | thread wall: ${fmtDur(t.wallS)} (idle wait ${fmtDur(t.idleWaitS)})`,
    `  tokens: ${fmtTok(t.tokens.total)} total (in=${fmtTok(t.tokens.input)} cacheRead=${fmtTok(t.tokens.cacheRead)} cacheWrite=${fmtTok(t.tokens.cacheWrite)} out=${fmtTok(t.tokens.output)}) over ${t.turns} turns`,
    `  unattributed: ${fmtTok(t.unattributedTokens.total)} tokens (${t.unattributedSharePct}% of total, ${t.unattributedTurns} turns; not spread onto threads)`,
  ];
  if (t.costUsd !== undefined) {
    lines.push(
      `  priced cost: $${t.costUsd.toFixed(2)} (${fmtTok(t.pricedTokens)} priced tok; ${fmtTok(t.unpricedTokens)} unpriced tok; sources: ${t.priceSources.join("; ")})`,
    );
  } else if (t.tokens.total > 0) {
    lines.push(`  priced cost: none (all ${fmtTok(t.unpricedTokens)} tokens unpriced; no invented prices)`);
  }
  if (t.tokensPerKept !== undefined) {
    lines.push(`  per kept thread: ${fmtTok(t.tokensPerKept)} total workspace tokens, ${fmtDur(t.gpuSPerKept ?? 0)} GPU`);
  }

  const sort = opts.sort ?? "recent";
  const sorted = [...rep.threads].sort((a, b) => {
    if (sort === "tokens") return b.cost.tokens.total - a.cost.tokens.total;
    if (sort === "gpu") return b.cost.gpuS - a.cost.gpuS;
    if (sort === "wall") return b.cost.wallS - a.cost.wallS;
    return Date.parse(b.endedAt ?? b.startedAt ?? "0") - Date.parse(a.endedAt ?? a.startedAt ?? "0");
  });
  const limit = opts.limit ?? 25;
  const shown = sorted.slice(0, limit);
  if (shown.length) {
    lines.push(`threads (showing ${shown.length} of ${sorted.length}, sorted by ${sort}):`);
    for (const d of shown) lines.push(formatThreadDecision(d));
  }
  return lines.join("\n");
}
