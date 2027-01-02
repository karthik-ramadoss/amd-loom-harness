/**
 * Read-only thread reconstruction, search, gap analysis, and forecast collection (T1 & T2).
 *
 * Reads existing records (`experiments.jsonl`, `box-runs.jsonl`, `jobs/*.meta`, and optional
 * `rdna-admission/v1/events.jsonl`), NEVER writes or modifies any file on disk. New records
 * tie with `certainty: "exact"` via `threadId`; older records tie with an explicit `{ how, certainty }`.
 */

import * as path from "node:path";
import { readBoxRuns, type BoxRunRow } from "./boxruns.ts";
import {
  evaluateForecast,
  extractActualForForecast,
  forecastFromEntry,
  type ForecastOutcome,
  type ForecastRecord,
  type ForecastSpec,
} from "./forecast.ts";
import { Ledger, rowIdeas, type LedgerEntry } from "./ledger.ts";
import { readRdnaEvents, type RdnaConcludedEvent, type RdnaProposedEvent } from "./rdna/events.ts";
import {
  certaintyForThreadBy,
  extractFilePaths,
  fileRefMatches,
  isInfraJob,
  isSpecificIdent,
  jaccard,
  mentionsIdent,
  normId,
  normLever,
  readJobMetas,
  tokensOf,
  type JobMetaRecord,
  type ThreadCertainty,
  type ThreadIdentity,
  type ThreadLink,
} from "./thread.ts";

export interface LinkedItem<T> {
  item: T;
  workspace: string;
  link: ThreadLink;
}

export interface ThreadRecord {
  threadId: string;
  workspace: string;
  stateDir: string;
  lever?: string;
  target?: string;
  outcome?: string;
  startedAt?: string;
  endedAt?: string;
  certainty: ThreadCertainty;
  ideas: Array<LinkedItem<LedgerEntry>>;
  notes: Array<LinkedItem<LedgerEntry>>;
  variants: Array<LinkedItem<LedgerEntry>>;
  conclusions: Array<LinkedItem<LedgerEntry>>;
  jobs: Array<LinkedItem<JobMetaRecord>>;
  boxRuns: Array<LinkedItem<BoxRunRow>>;
  commits: string[];
  /** True if any recorded commit on this thread had uncommitted tracked changes (`dirty: true`). */
  commitDirty?: boolean;
  identities: ThreadIdentity[];
  results: string[];
  forecast?: ForecastSpec;
  forecastOutcome?: ForecastOutcome;
  missing: string[];
}

export interface ThreadGapItem {
  threadId: string;
  workspace: string;
  lever?: string;
  outcome?: string;
  certainty: ThreadCertainty;
  missing: string[];
}

export interface ThreadGapReport {
  totalThreads: number;
  completeThreads: number;
  incompleteThreads: number;
  missingCounts: Record<string, number>;
  unlinkedLocalJobs: number;
  items: ThreadGapItem[];
}

export interface ReadThreadsResult {
  threads: ThreadRecord[];
  unlinkedLocalJobs: JobMetaRecord[];
}

const CERT_RANK: Record<ThreadCertainty, number> = { exact: 4, high: 3, medium: 2, low: 1 };
const worseCert = (a: ThreadCertainty, b: ThreadCertainty): ThreadCertainty => (CERT_RANK[a] <= CERT_RANK[b] ? a : b);

const wsLabel = (stateDir: string): string => path.basename(path.dirname(path.resolve(stateDir))) || path.resolve(stateDir);

/** Specific identifiers derived from a box-run's tag/jobName (stripping workspace prefix and nonce suffix). */
function boxRunIdents(r: BoxRunRow, ws: string): string[] {
  const out = new Set<string>();
  const add = (s?: string) => {
    if (!s) return;
    const n = normId(s);
    if (isSpecificIdent(n)) out.add(n);
  };
  add(r.jobName);
  add(r.tag);
  let stem = normId(r.tag).replace(/-[a-z0-9]{7,9}$/, "");
  const prefixes = [r.who, ...(r.who?.split("/") ?? []), ws].filter((x): x is string => Boolean(x)).map(normId);
  for (const p of prefixes) while (stem.startsWith(`${p}-`)) stem = stem.slice(p.length + 1);
  add(stem);
  return [...out];
}

/** Route a box-run written in a main's stateDir to a lane's stateDir when `run.log` points inside that lane. */
function routedStateDir(run: BoxRunRow, fallbackDir: string, knownDirs: Set<string>): string {
  if (run.log) {
    const m = /(.+\/\.loom-distro)\/jobs\/[^/]+\.log$/.exec(run.log);
    if (m) {
      const candidate = path.resolve(m[1]);
      if (knownDirs.has(candidate)) return candidate;
    }
  }
  return fallbackDir;
}

interface RawWorkspace {
  stateDir: string;
  ws: string;
  entries: LedgerEntry[];
  jobs: JobMetaRecord[];
  boxRuns: Array<{ row: BoxRunRow; ownerDir: string }>;
  rdnaProposed: Map<string, RdnaProposedEvent>;
  rdnaConcludedByNote: Map<string, RdnaConcludedEvent>;
}

function loadWorkspaces(dirs: string[]): RawWorkspace[] {
  const uniq = [...new Set(dirs.map((d) => path.resolve(d)))];
  const known = new Set(uniq);
  const raw = new Map<string, RawWorkspace>();
  for (const d of uniq) {
    const entries = new Ledger(path.join(d, "experiments.jsonl")).read();
    const jobs = readJobMetas(d).filter((j) => !isInfraJob(j.name));
    const rdna = readRdnaEvents(d).events;
    const rdnaProposed = new Map<string, RdnaProposedEvent>();
    const rdnaConcludedByNote = new Map<string, RdnaConcludedEvent>();
    for (const ev of rdna) {
      if (ev.type === "proposed") rdnaProposed.set(ev.runId, ev);
      else if (ev.type === "concluded") rdnaConcludedByNote.set(ev.noteId, ev);
    }
    raw.set(d, { stateDir: d, ws: wsLabel(d), entries, jobs, boxRuns: [], rdnaProposed, rdnaConcludedByNote });
  }
  // Route box-runs (avoiding duplicates if mirrored into both main and track stateDirs).
  const seenRun = new Set<string>();
  for (const d of uniq) {
    for (const row of readBoxRuns(d)) {
      const ownerDir = routedStateDir(row, d, known);
      const dedupKey = `${ownerDir}\0${row.tag}\0${row.ts}`;
      if (seenRun.has(dedupKey)) continue;
      seenRun.add(dedupKey);
      raw.get(ownerDir)!.boxRuns.push({ row, ownerDir });
    }
  }
  return [...raw.values()];
}

interface MutableThread {
  threadId: string;
  stateDir: string;
  ws: string;
  lever?: string;
  target?: string;
  ideas: Array<LinkedItem<LedgerEntry>>;
  notes: Array<LinkedItem<LedgerEntry>>;
  variants: Array<LinkedItem<LedgerEntry>>;
  conclusions: Array<LinkedItem<LedgerEntry>>;
  jobs: Array<LinkedItem<JobMetaRecord>>;
  boxRuns: Array<LinkedItem<BoxRunRow>>;
  minTs: number;
  maxTs: number;
  conclTs: number;
  hayNorm: string;
  files: string[];
  tokens: Set<string>;
  leverTokens: Set<string>;
  families: Set<string>;
  rdnaRunIds: Set<string>;
}

const mkThread = (threadId: string, stateDir: string, ws: string): MutableThread => ({
  threadId,
  stateDir,
  ws,
  ideas: [],
  notes: [],
  variants: [],
  conclusions: [],
  jobs: [],
  boxRuns: [],
  minTs: Infinity,
  maxTs: 0,
  conclTs: 0,
  hayNorm: "",
  files: [],
  tokens: new Set(),
  leverTokens: new Set(),
  families: new Set(),
  rdnaRunIds: new Set(),
});

function absorbTime(t: MutableThread, iso?: string, isConcl = false): void {
  const ms = Date.parse(iso ?? "");
  if (!Number.isFinite(ms)) return;
  if (ms < t.minTs) t.minTs = ms;
  if (ms > t.maxTs) t.maxTs = ms;
  if (isConcl && ms > t.conclTs) t.conclTs = ms;
}

function absorbEntryText(t: MutableThread, e: LedgerEntry, rdnaConcl?: RdnaConcludedEvent): void {
  if (!t.lever && e.lever) t.lever = e.lever;
  if (!t.target && e.target) t.target = e.target;
  const text = `${e.lever ?? ""} ${e.target ?? ""} ${e.reason ?? ""} ${e.text ?? ""} ${e.evidence ?? ""} ${e.artifact?.path ?? ""}`;
  t.hayNorm += ` ${normId(text)}`;
  for (const f of extractFilePaths(text)) if (!t.files.includes(f)) t.files.push(f);
  if (e.results) for (const f of e.results) if (!t.files.includes(f)) t.files.push(f);
  for (const tok of tokensOf(`${e.lever ?? ""} ${e.target ?? ""} ${e.label ?? ""}`)) t.tokens.add(tok);
  for (const tok of tokensOf(e.lever)) t.leverTokens.add(tok);
  if (e.family) for (const fam of e.family) t.families.add(normId(fam.replace(/^@/, "")));
  if (rdnaConcl) for (const r of rdnaConcl.runs) t.rdnaRunIds.add(r.runId);
}

/** Read and reconstruct threads across one or more `.loom-distro` stateDirs. Strictly read-only. */
export function readThreadsWithMeta(stateDirs: string | string[]): ReadThreadsResult {
  const list = Array.isArray(stateDirs) ? stateDirs : [stateDirs];
  const workspaces = loadWorkspaces(list);
  const threads = new Map<string, MutableThread>();
  const entryToThread = new Map<string, string>();
  const allRdnaProposed = new Map<string, RdnaProposedEvent>();
  for (const w of workspaces) for (const [k, v] of w.rdnaProposed) allRdnaProposed.set(k, v);

  const ensure = (tid: string, stateDir: string, ws: string): MutableThread => {
    let t = threads.get(tid);
    if (!t) {
      t = mkThread(tid, stateDir, ws);
      threads.set(tid, t);
    }
    return t;
  };

  // Pass 1: exact `threadId` entries, jobs, and box runs.
  const looseEntries: Array<{ e: LedgerEntry; w: RawWorkspace }> = [];
  const looseJobs: Array<{ j: JobMetaRecord; w: RawWorkspace }> = [];
  const looseRuns: Array<{ r: BoxRunRow; w: RawWorkspace }> = [];

  for (const w of workspaces) {
    for (const e of w.entries) {
      if (e.threadId) {
        const t = ensure(e.threadId, w.stateDir, w.ws);
        const link: ThreadLink = { how: e.threadBy ?? "threadId", certainty: certaintyForThreadBy(e.threadBy) };
        if (e.kind === "note" && e.noteKind === "idea") t.ideas.push({ item: e, workspace: w.ws, link });
        else if (e.kind === "lever" && e.outcome && e.outcome !== "open") {
          t.conclusions.push({ item: e, workspace: w.ws, link });
          absorbTime(t, e.ts, true);
        } else if (e.kind === "variant") t.variants.push({ item: e, workspace: w.ws, link });
        else t.notes.push({ item: e, workspace: w.ws, link });
        absorbTime(t, e.ts);
        absorbEntryText(t, e, w.rdnaConcludedByNote.get(e.id));
        entryToThread.set(e.id, t.threadId);
      } else {
        looseEntries.push({ e, w });
      }
    }
    for (const j of w.jobs) {
      if (j.threadId) {
        const t = ensure(j.threadId, w.stateDir, w.ws);
        t.jobs.push({ item: j, workspace: w.ws, link: { how: j.threadBy ?? "threadId", certainty: certaintyForThreadBy(j.threadBy) } });
        if (!t.lever && j.lever) t.lever = j.lever;
        absorbTime(t, j.startedAt);
      } else {
        looseJobs.push({ j, w });
      }
    }
    for (const { row } of w.boxRuns) {
      if (row.threadId) {
        const t = ensure(row.threadId, w.stateDir, w.ws);
        t.boxRuns.push({ item: row, workspace: w.ws, link: { how: row.threadBy ?? "threadId", certainty: certaintyForThreadBy(row.threadBy) } });
        if (!t.lever && row.lever) t.lever = row.lever;
        absorbTime(t, row.phases.acquired ?? row.ts);
      } else {
        looseRuns.push({ r: row, w });
      }
    }
  }

  // Pass 2: legacy ledger entries without `threadId`.
  // 2a. Seed threads for legacy ideas and lever rows.
  const leverByWsKey = new Map<string, MutableThread>();
  const looseIdeas: Array<{ e: LedgerEntry; w: RawWorkspace }> = [];
  const looseVariants: Array<{ e: LedgerEntry; w: RawWorkspace }> = [];
  const looseNotes: Array<{ e: LedgerEntry; w: RawWorkspace }> = [];

  for (const { e, w } of looseEntries) {
    if (e.kind === "note" && e.noteKind === "idea") {
      looseIdeas.push({ e, w });
    } else if (e.kind === "lever") {
      const nl = normLever(e.lever);
      const key = `${w.stateDir}\0${nl}`;
      const isConcl = !!e.outcome && e.outcome !== "open";
      let t = nl ? leverByWsKey.get(key) : undefined;
      if (t && isConcl && t.conclusions.length > 0 && Math.abs(Date.parse(e.ts) - t.conclTs) > 12 * 3600_000) {
        t = undefined;
      }
      if (!t) {
        t = ensure(e.id, w.stateDir, w.ws);
        if (nl) leverByWsKey.set(key, t);
      }
      const link: ThreadLink = t.threadId === e.id ? { how: "seed", certainty: "exact" } : { how: "lever", certainty: "high" };
      if (isConcl) {
        t.conclusions.push({ item: e, workspace: w.ws, link });
        absorbTime(t, e.ts, true);
      } else {
        t.notes.push({ item: e, workspace: w.ws, link });
      }
      absorbTime(t, e.ts);
      absorbEntryText(t, e, w.rdnaConcludedByNote.get(e.id));
      entryToThread.set(e.id, t.threadId);
    } else if (e.kind === "variant") {
      looseVariants.push({ e, w });
    } else if (e.kind === "note" && e.lever) {
      looseNotes.push({ e, w });
    }
  }

  // 2b. Attach legacy ideas to matching lever threads (same workspace, idea <= conclusion + 1h, within 72h), else own thread.
  const allThreadList = () => [...threads.values()];
  const claimedIdeaThread = new Set<string>();
  for (const { e, w } of looseIdeas) {
    const ideaMs = Date.parse(e.ts || "0");
    const nl = normLever(e.lever);
    const ntNorm = e.target ? normId(e.target.replace(/^@/, "")) : "";
    const iFams = new Set((e.family ?? []).map((f) => normId(f.replace(/^@/, ""))));
    const itoks = tokensOf(`${e.lever ?? ""} ${e.target ?? ""} ${e.text ?? ""}`);
    let matched: { t: MutableThread; link: ThreadLink } | undefined;

    for (const t of allThreadList()) {
      if (t.stateDir !== w.stateDir || !t.conclusions.length) continue;
      if (mentionsIdent(t.hayNorm, normId(e.id))) {
        matched = { t, link: { how: "note_id", certainty: "exact" } };
        break;
      }
      if (nl && normLever(t.lever) === nl) {
        matched = { t, link: { how: "lever", certainty: "high" } };
        break;
      }
    }
    if (!matched) {
      let best: { t: MutableThread; link: ThreadLink; score: number } | undefined;
      for (const t of allThreadList()) {
        if (t.stateDir !== w.stateDir || !t.conclusions.length || claimedIdeaThread.has(t.threadId)) continue;
        const dt = t.conclTs - ideaMs;
        if (dt < -3600_000 || dt > 72 * 3600_000) continue;
        const targetHit = ntNorm.length >= 4 && (mentionsIdent(t.hayNorm, ntNorm) || t.families.has(ntNorm));
        const famHit = iFams.size > 0 && [...iFams].some((f) => t.families.has(f));
        let leverInter = 0;
        for (const tok of t.leverTokens) if (itoks.has(tok)) leverInter++;
        const leverCov = t.leverTokens.size ? leverInter / t.leverTokens.size : 0;
        const timePenalty = Math.abs(dt) / (200 * 3600_000);

        if (t.leverTokens.size >= 2 && leverInter >= 2 && leverCov >= 0.6) {
          const sc = 0.8 + leverCov * 0.2 + (targetHit ? 0.1 : 0) + (famHit ? 0.05 : 0) - timePenalty;
          if (!best || sc > best.score) best = { t, link: { how: "lever_tokens", certainty: "medium" }, score: sc };
        } else if (targetHit && (leverInter >= 1 || (ntNorm.length >= 6 && dt >= 0 && dt <= 24 * 3600_000))) {
          const sc = 0.65 + (leverInter >= 1 ? 0.15 : 0) + (famHit ? 0.05 : 0) - timePenalty;
          if (!best || sc > best.score) best = { t, link: { how: "target", certainty: "medium" }, score: sc };
        } else {
          const j = jaccard(itoks, t.tokens);
          if (j >= 0.45) {
            const sc = j - timePenalty;
            if (!best || sc > best.score) best = { t, link: { how: "fuzzy_idea", certainty: "medium" }, score: sc };
          }
        }
      }
      if (best) {
        matched = { t: best.t, link: best.link };
        claimedIdeaThread.add(best.t.threadId);
      }
    }

    const targetThread = matched ? matched.t : ensure(e.id, w.stateDir, w.ws);
    const link: ThreadLink = matched ? matched.link : { how: "seed", certainty: "exact" };
    targetThread.ideas.push({ item: e, workspace: w.ws, link });
    absorbTime(targetThread, e.ts);
    absorbEntryText(targetThread, e);
    entryToThread.set(e.id, targetThread.threadId);
  }

  // 2c. Attach legacy variants via `idea`/`ideas` or conclusion evidence citing label/id.
  for (const { e, w } of looseVariants) {
    let tid: string | undefined;
    let link: ThreadLink = { how: "seed", certainty: "exact" };
    for (const ideaId of rowIdeas(e)) {
      if (entryToThread.has(ideaId)) {
        tid = entryToThread.get(ideaId);
        link = { how: "idea_ref", certainty: "exact" };
        break;
      }
    }
    if (!tid) {
      for (const t of allThreadList()) {
        if (t.stateDir !== w.stateDir) continue;
        if (mentionsIdent(t.hayNorm, normId(e.id)) || (e.label && mentionsIdent(t.hayNorm, normId(e.label)))) {
          tid = t.threadId;
          link = { how: "variant_ref", certainty: "exact" };
          break;
        }
      }
    }
    const targetThread = tid ? threads.get(tid)! : ensure(e.id, w.stateDir, w.ws);
    targetThread.variants.push({ item: e, workspace: w.ws, link });
    absorbTime(targetThread, e.ts);
    entryToThread.set(e.id, targetThread.threadId);
  }

  // 2d. Attach legacy lever-tagged plain notes.
  for (const { e, w } of looseNotes) {
    const nl = normLever(e.lever);
    const t = nl ? leverByWsKey.get(`${w.stateDir}\0${nl}`) : undefined;
    if (t) {
      t.notes.push({ item: e, workspace: w.ws, link: { how: "lever", certainty: "high" } });
      absorbEntryText(t, e);
    }
  }

  // Pass 3: tie legacy `box-runs.jsonl` rows to threads (waterfall, never rewriting files).
  const byWsThreads = new Map<string, MutableThread[]>();
  for (const t of allThreadList()) {
    (byWsThreads.get(t.stateDir) ?? byWsThreads.set(t.stateDir, []).get(t.stateDir)!).push(t);
  }
  const allT = allThreadList();
  const runToThreadByLog = new Map<string, MutableThread>();

  for (const { r, w } of looseRuns) {
    const rMs = Date.parse(r.phases.released ?? r.ts ?? "0");
    const rLever = normLever(r.lever);
    const rIdents = boxRunIdents(r, w.ws);
    const sameWs = byWsThreads.get(w.stateDir) ?? [];
    let best: { t: MutableThread; link: ThreadLink; rank: number; dt: number } | undefined;

    const consider = (t: MutableThread, link: ThreadLink, rank: number) => {
      const refMs = t.conclTs || t.maxTs || rMs;
      const dt = Math.abs(refMs - rMs);
      if (!best || rank > best.rank || (rank === best.rank && dt < best.dt)) {
        best = { t, link, rank, dt };
      }
    };

    const highHits: Array<{ t: MutableThread; link: ThreadLink }> = [];
    for (const t of sameWs) {
      if (rLever && normLever(t.lever) === rLever) { highHits.push({ t, link: { how: "lever", certainty: "high" } }); continue; }
      if (r.results?.length && t.files.length && r.results.some((rf) => t.files.some((tf) => fileRefMatches(tf, rf)))) {
        highHits.push({ t, link: { how: "result_file", certainty: "high" } });
        continue;
      }
      if (rIdents.some((id) => mentionsIdent(t.hayNorm, id))) {
        highHits.push({ t, link: { how: "run_tag", certainty: "high" } });
        continue;
      }
      if (t.rdnaRunIds.size) {
        let hit = false;
        for (const rid of t.rdnaRunIds) {
          const prop = allRdnaProposed.get(rid);
          if (prop && (prop.tag === r.tag || (r.jobName && prop.jobName === r.jobName))) { hit = true; break; }
        }
        if (hit) { highHits.push({ t, link: { how: "rdna_event", certainty: "high" } }); continue; }
      }
    }

    if (highHits.length) {
      for (const h of highHits) {
        h.t.boxRuns.push({ item: r, workspace: w.ws, link: h.link });
        if (!h.t.lever && r.lever) h.t.lever = r.lever;
        absorbTime(h.t, r.phases.acquired ?? r.ts);
      }
      if (r.log) runToThreadByLog.set(path.resolve(r.log), highHits[0].t);
      continue;
    }

    if (!best && rLever) {
      // Cross-workspace main <-> track exact lever match.
      for (const t of allT) {
        if (t.stateDir === w.stateDir) continue;
        if (normLever(t.lever) === rLever) consider(t, { how: "cross_ws_lever", certainty: "medium" }, 65);
      }
    }

    if (!best) {
      const rToks = tokensOf(`${r.lever ?? ""} ${r.tag} ${r.jobName ?? ""}`);
      for (const t of sameWs) {
        const refMs = t.conclTs || t.maxTs;
        if (refMs && Math.abs(refMs - rMs) > 48 * 3600_000) continue;
        const sc = jaccard(rToks, t.tokens);
        if (sc >= 0.45) consider(t, { how: "fuzzy_lever", certainty: "medium" }, 55 + sc);
      }
    }

    if (!best) {
      // Temporal fallback: run ended shortly before a conclusion in the same workspace.
      for (const t of sameWs) {
        if (!t.conclTs) continue;
        const dt = t.conclTs - rMs;
        if (dt >= -60_000 && dt <= 30 * 60_000) consider(t, { how: "time_30m", certainty: "low" }, 30);
        else if (dt > 30 * 60_000 && dt <= 2 * 3600_000) consider(t, { how: "time_2h", certainty: "low" }, 20);
      }
    }

    const target = best ? best.t : ensure(`run:${r.tag}`, w.stateDir, w.ws);
    const link: ThreadLink = best ? best.link : { how: "orphan_run", certainty: "exact" };
    target.boxRuns.push({ item: r, workspace: w.ws, link });
    if (!target.lever && r.lever) target.lever = r.lever;
    absorbTime(target, r.phases.acquired ?? r.ts);
    if (r.log) runToThreadByLog.set(path.resolve(r.log), target);
  }

  // Pass 4: tie legacy `jobs/*.meta` to threads (waterfall).
  const unlinkedLocalJobs: JobMetaRecord[] = [];
  for (const { j, w } of looseJobs) {
    const logPath = path.resolve(path.join(w.stateDir, "jobs", `${j.name}.log`));
    const fromRun = runToThreadByLog.get(logPath);
    if (fromRun) {
      fromRun.jobs.push({ item: j, workspace: w.ws, link: { how: "box_run_log", certainty: "high" } });
      absorbTime(fromRun, j.startedAt);
      continue;
    }

    const jMs = Date.parse(j.startedAt || "0");
    const jLever = normLever(j.lever);
    const jNameNorm = normId(j.name);
    const jFiles = [...extractFilePaths(j.cmd), ...(j.results ?? [])];
    const sameWs = byWsThreads.get(w.stateDir) ?? [];
    let best: { t: MutableThread; link: ThreadLink; rank: number; dt: number } | undefined;

    const consider = (t: MutableThread, link: ThreadLink, rank: number) => {
      const refMs = t.conclTs || t.maxTs || jMs;
      const dt = Math.abs(refMs - jMs);
      if (!best || rank > best.rank || (rank === best.rank && dt < best.dt)) {
        best = { t, link, rank, dt };
      }
    };

    const highHits: Array<{ t: MutableThread; link: ThreadLink }> = [];
    for (const t of sameWs) {
      if (jLever && normLever(t.lever) === jLever) { highHits.push({ t, link: { how: "lever", certainty: "high" } }); continue; }
      if (isSpecificIdent(j.name) && mentionsIdent(t.hayNorm, jNameNorm)) { highHits.push({ t, link: { how: "job_name", certainty: "high" } }); continue; }
      if (jFiles.length && t.files.length && jFiles.some((jf) => t.files.some((tf) => fileRefMatches(tf, jf)))) {
        highHits.push({ t, link: { how: "cmd_file", certainty: "high" } });
        continue;
      }
      if (t.rdnaRunIds.size) {
        let hit = false;
        for (const rid of t.rdnaRunIds) {
          if (allRdnaProposed.get(rid)?.jobName === j.name) { hit = true; break; }
        }
        if (hit) { highHits.push({ t, link: { how: "rdna_event", certainty: "high" } }); continue; }
      }
    }

    if (highHits.length) {
      for (const h of highHits) {
        h.t.jobs.push({ item: j, workspace: w.ws, link: h.link });
        absorbTime(h.t, j.startedAt);
      }
      continue;
    }

    if (!best) {
      const jToks = tokensOf(`${j.name} ${j.lever ?? ""} ${j.pkg ?? ""}`);
      for (const t of sameWs) {
        const refMs = t.conclTs || t.maxTs;
        if (refMs && Math.abs(refMs - jMs) > 48 * 3600_000) continue;
        const sc = jaccard(jToks, t.tokens);
        if (sc >= 0.45) consider(t, { how: "fuzzy_job", certainty: "medium" }, 55 + sc);
      }
    }

    const looksLikeMeasureJob = Boolean(j.gpu || j.pkg || j.lever || /\b(box-run|box-job|ssh|bench|gate|eval|microbench|profile|serve)\b/i.test(j.cmd));
    if (!best && looksLikeMeasureJob) {
      for (const t of sameWs) {
        if (!t.conclTs) continue;
        const dt = t.conclTs - jMs;
        if (dt >= -60_000 && dt <= 30 * 60_000) consider(t, { how: "time_30m", certainty: "low" }, 25);
      }
    }

    if (best) {
      best.t.jobs.push({ item: j, workspace: w.ws, link: best.link });
      absorbTime(best.t, j.startedAt);
    } else if (j.gpu || j.lever || j.pkg) {
      const orphan = ensure(`job:${j.name}`, w.stateDir, w.ws);
      orphan.jobs.push({ item: j, workspace: w.ws, link: { how: "orphan_job", certainty: "exact" } });
      if (j.lever) orphan.lever = j.lever;
      absorbTime(orphan, j.startedAt);
    } else {
      unlinkedLocalJobs.push(j);
    }
  }

  // Finalize immutable ThreadRecords.
  const result: ThreadRecord[] = [];
  for (const t of threads.values()) {
    const allLinks: ThreadLink[] = [
      ...t.ideas.map((x) => x.link),
      ...t.notes.map((x) => x.link),
      ...t.variants.map((x) => x.link),
      ...t.conclusions.map((x) => x.link),
      ...t.jobs.map((x) => x.link),
      ...t.boxRuns.map((x) => x.link),
    ];
    let certainty: ThreadCertainty = "exact";
    for (const l of allLinks) certainty = worseCert(certainty, l.certainty);

    const commits = [
      ...new Set([
        ...t.ideas.map((x) => x.item.commit),
        ...t.notes.map((x) => x.item.commit),
        ...t.variants.map((x) => x.item.commit ?? x.item.sha),
        ...t.conclusions.map((x) => x.item.commit),
        ...t.jobs.map((x) => x.item.commit),
        ...t.boxRuns.map((x) => x.item.commit),
      ].filter((x): x is string => Boolean(x))),
    ];

    const idSeen = new Set<string>();
    const identities: ThreadIdentity[] = [];
    const addId = (id?: ThreadIdentity) => {
      if (!id) return;
      const k = `${id.key ?? ""}|${id.artifactSha256 ?? ""}|${id.pkg ?? ""}|${id.artifactPath ?? ""}`;
      if (!idSeen.has(k)) { idSeen.add(k); identities.push(id); }
    };
    for (const x of [...t.ideas, ...t.notes, ...t.variants, ...t.conclusions]) addId(x.item.identity);
    for (const x of t.jobs) addId(x.item.identity);
    for (const x of t.boxRuns) addId(x.item.identity);

    const results = [
      ...new Set([
        ...t.conclusions.flatMap((x) => [...(x.item.results ?? []), ...(x.item.artifact?.path ? [x.item.artifact.path] : [])]),
        ...t.jobs.flatMap((x) => x.item.results ?? []),
        ...t.boxRuns.flatMap((x) => x.item.results ?? []),
      ]),
    ];

    const forecastSource = [...t.ideas, ...t.notes, ...t.conclusions].find((x) => forecastFromEntry(x.item));
    const forecast = forecastSource ? forecastFromEntry(forecastSource.item) : undefined;
    const latestConcl = t.conclusions.at(-1)?.item;
    let forecastOutcome = latestConcl?.forecastOutcome;
    if (!forecastOutcome && forecast && latestConcl) {
      const got = extractActualForForecast(forecast, latestConcl, t.variants.at(-1)?.item);
      if (got) {
        forecastOutcome = evaluateForecast(forecast, got.actual, {
          conclusionId: latestConcl.id,
          outcome: latestConcl.outcome,
          actualFrom: got.from,
        });
      }
    }

    const hasRun = t.jobs.length > 0 || t.boxRuns.length > 0 || t.variants.length > 0;
    const missing: string[] = [];
    if (!t.ideas.length) missing.push("idea");
    if (!hasRun) missing.push("run");
    if (!results.length && !t.variants.some((v) => v.item.metrics || v.item.rounds?.length)) missing.push("results");
    if (!t.conclusions.length) missing.push("conclusion");
    if (!commits.length) missing.push("commit");
    if (!identities.length) missing.push("identity");

    const commitDirty =
      [...t.ideas, ...t.notes, ...t.variants, ...t.conclusions].some((x) => x.item.dirty) ||
      t.jobs.some((x) => x.item.dirty) ||
      t.boxRuns.some((x) => x.item.dirty);

    result.push({
      threadId: t.threadId,
      workspace: t.ws,
      stateDir: t.stateDir,
      ...(t.lever ? { lever: t.lever } : {}),
      ...(t.target ? { target: t.target } : {}),
      ...(latestConcl?.outcome ? { outcome: latestConcl.outcome } : {}),
      ...(Number.isFinite(t.minTs) ? { startedAt: new Date(t.minTs).toISOString() } : {}),
      ...(t.maxTs > 0 ? { endedAt: new Date(t.maxTs).toISOString() } : {}),
      certainty,
      ideas: t.ideas,
      notes: t.notes,
      variants: t.variants,
      conclusions: t.conclusions,
      jobs: t.jobs,
      boxRuns: t.boxRuns,
      commits,
      ...(commitDirty ? { commitDirty: true } : {}),
      identities,
      results,
      ...(forecast ? { forecast } : {}),
      ...(forecastOutcome ? { forecastOutcome } : {}),
      missing,
    });
  }

  result.sort((a, b) => Date.parse(b.endedAt ?? b.startedAt ?? "0") - Date.parse(a.endedAt ?? a.startedAt ?? "0"));
  return { threads: result, unlinkedLocalJobs };
}

export const readThreads = (stateDirs: string | string[]): ThreadRecord[] => readThreadsWithMeta(stateDirs).threads;

/** Locate thread(s) from ANY step: threadId, note id, lever, job name, box-run tag, commit prefix, identity hash/pkg, or result file. */
export function findThread(threads: ThreadRecord[], query: string, unlinkedLocalJobs: JobMetaRecord[] = []): ThreadRecord[] {
  const q = query.trim();
  if (!q) return [];
  const qLow = q.toLowerCase();
  const qNorm = normLever(q);
  const qBase = path.basename(q);
  const isHexPrefix = /^[0-9a-f]{7,64}$/i.test(q);

  const hit = threads.filter((t) => {
    if (t.threadId === q || t.threadId.toLowerCase() === qLow) return true;
    if (t.lever && (t.lever === q || normLever(t.lever) === qNorm)) return true;
    if ([...t.ideas, ...t.notes, ...t.variants, ...t.conclusions].some((x) => x.item.id === q || x.item.label === q)) return true;
    if (t.jobs.some((j) => j.item.name === q || j.item.tag === q)) return true;
    if (t.boxRuns.some((r) => r.item.tag === q || r.item.jobName === q)) return true;
    if (t.commits.some((c) => c.toLowerCase() === qLow || (isHexPrefix && c.toLowerCase().startsWith(qLow)))) return true;
    if (t.identities.some((id) =>
      id.pkg === q ||
      id.artifactPath === q ||
      (id.artifactPath && path.basename(id.artifactPath) === qBase && qBase.length >= 4) ||
      (id.key && (id.key.toLowerCase() === qLow || (isHexPrefix && id.key.toLowerCase().startsWith(qLow)))) ||
      (id.artifactSha256 && (id.artifactSha256.toLowerCase() === qLow || (isHexPrefix && id.artifactSha256.toLowerCase().startsWith(qLow))))
    )) return true;
    if (t.results.some((rf) => rf === q || rf.endsWith(`/${q}`) || (qBase.length >= 4 && path.basename(rf) === qBase))) return true;
    return false;
  });

  if (hit.length) return hit;

  // Fallback: check unlinked local CPU jobs so even an untagged job is findable by name.
  const local = unlinkedLocalJobs.filter((j) => j.name === q || j.tag === q);
  return local.map((j) => ({
    threadId: `job:${j.name}`,
    workspace: wsLabel(j.stateDir),
    stateDir: j.stateDir,
    ...(j.lever ? { lever: j.lever } : {}),
    startedAt: j.startedAt,
    endedAt: j.startedAt,
    certainty: "exact",
    ideas: [],
    notes: [],
    variants: [],
    conclusions: [],
    jobs: [{ item: j, workspace: wsLabel(j.stateDir), link: { how: "orphan_job", certainty: "exact" } }],
    boxRuns: [],
    commits: j.commit ? [j.commit] : [],
    identities: j.identity ? [j.identity] : [],
    results: j.results ?? [],
    missing: ["idea", "results", "conclusion", ...(j.commit ? [] : ["commit"]), ...(j.identity ? [] : ["identity"])],
  }));
}

export function threadGaps(threads: ThreadRecord[], unlinkedLocalJobs = 0): ThreadGapReport {
  const missingCounts: Record<string, number> = {};
  const items: ThreadGapItem[] = [];
  let completeThreads = 0;
  for (const t of threads) {
    if (!t.missing.length) {
      completeThreads++;
      continue;
    }
    for (const m of t.missing) missingCounts[m] = (missingCounts[m] ?? 0) + 1;
    items.push({
      threadId: t.threadId,
      workspace: t.workspace,
      ...(t.lever ? { lever: t.lever } : {}),
      ...(t.outcome ? { outcome: t.outcome } : {}),
      certainty: t.certainty,
      missing: t.missing,
    });
  }
  return {
    totalThreads: threads.length,
    completeThreads,
    incompleteThreads: items.length,
    missingCounts,
    unlinkedLocalJobs,
    items,
  };
}

export function collectThreadForecasts(threads: ThreadRecord[]): ForecastRecord[] {
  const out: ForecastRecord[] = [];
  for (const t of threads) {
    const src = [...t.ideas, ...t.notes, ...t.conclusions].find((x) => forecastFromEntry(x.item));
    if (!src || !t.forecast) continue;
    const conclLink = t.conclusions.at(-1)?.link;
    const linkCertainty = conclLink ? worseCert(src.link.certainty, conclLink.certainty) : src.link.certainty;
    out.push({
      threadId: t.threadId,
      noteId: src.item.id,
      ts: src.item.ts,
      ...(t.lever ? { lever: t.lever } : {}),
      ...(t.target ? { target: t.target } : {}),
      spec: t.forecast,
      ...(t.forecastOutcome ? { result: t.forecastOutcome, concludedAt: t.conclusions.at(-1)?.item.ts } : {}),
      linkCertainty,
      workspace: t.workspace,
    });
  }
  return out;
}

export function formatThread(t: ThreadRecord): string {
  const head = [
    `thread ${t.threadId}`,
    t.lever ? `lever=${t.lever}` : "",
    t.outcome ? `outcome=${t.outcome}` : "open",
    `certainty=${t.certainty}`,
    `ws=${t.workspace}`,
  ].filter(Boolean).join(" | ");
  const lines = [head];
  if (t.startedAt || t.endedAt) lines.push(`  time: ${t.startedAt ?? "?"} -> ${t.endedAt ?? "?"}`);
  if (t.commits.length) lines.push(`  commit: ${t.commits.map((c) => c.slice(0, 12)).join(", ")}${t.commitDirty ? " (dirty)" : ""}`);
  if (t.identities.length) {
    lines.push(`  identity: ${t.identities.map((id) => `${id.status} pkg=${id.pkg ?? "-"} sha=${(id.key ?? id.artifactSha256 ?? "none").slice(0, 12)}`).join("; ")}`);
  }
  for (const x of t.ideas) {
    lines.push(`  idea (${x.item.id}, ${x.link.how}/${x.link.certainty}): ${(x.item.text ?? "").slice(0, 120)}`);
  }
  if (t.forecast) {
    const rStr = t.forecast.range ? `[${t.forecast.range[0]}, ${t.forecast.range[1]}]` : String(t.forecast.value);
    const oStr = t.forecastOutcome
      ? ` -> actual ${t.forecastOutcome.actual}${t.forecastOutcome.unit} (${t.forecastOutcome.insideRange ? "inside" : "outside"}, err ${t.forecastOutcome.signedErr >= 0 ? "+" : ""}${t.forecastOutcome.signedErr})`
      : " -> pending";
    lines.push(`  forecast: ${t.forecast.metric} ${rStr}${t.forecast.unit} (basis=${t.forecast.basis}${t.forecast.basisInferred ? ", inferred" : ""})${oStr}`);
  }
  for (const j of t.jobs) {
    lines.push(`  job (${j.item.name}, ${j.link.how}/${j.link.certainty}): exit=${j.item.exitCode ?? "running"} ${j.item.gpu ? "gpu " : ""}${j.item.cmd.slice(0, 80)}`);
  }
  for (const r of t.boxRuns) {
    lines.push(`  box-run (${r.item.tag}, ${r.link.how}/${r.link.certainty}): box=${r.item.box} stage=${r.item.stage} verdict=${r.item.verdict} gpu=${r.item.gpuS}s wait=${r.item.waitS}s`);
  }
  for (const v of t.variants) {
    lines.push(`  variant (${v.item.label ?? v.item.id}, ${v.link.how}/${v.link.certainty}): ${v.item.verdict ?? ""}`);
  }
  if (t.results.length) lines.push(`  results: ${t.results.join(", ")}`);
  for (const c of t.conclusions) {
    lines.push(`  conclusion (${c.item.id}, ${c.link.how}/${c.link.certainty}): ${c.item.outcome} ${(c.item.reason ?? "").slice(0, 120)}`);
  }
  if (t.missing.length) lines.push(`  missing: ${t.missing.join(", ")}`);
  return lines.join("\n");
}

export function formatThreadGaps(rep: ThreadGapReport, limit = 40): string {
  const counts = Object.entries(rep.missingCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(", ");
  const lines = [
    `threads: ${rep.totalThreads} total (${rep.completeThreads} complete, ${rep.incompleteThreads} with gaps; unlinked local jobs=${rep.unlinkedLocalJobs})`,
    ...(counts ? [`missing counts: ${counts}`] : []),
  ];
  for (const it of rep.items.slice(0, limit)) {
    lines.push(`  ${it.threadId} | ${it.lever ?? "-"} | ${it.outcome ?? "open"} | ${it.certainty} | missing: ${it.missing.join(", ")}`);
  }
  if (rep.items.length > limit) lines.push(`  ... (${rep.items.length - limit} more; use --json for all)`);
  return lines.join("\n");
}
