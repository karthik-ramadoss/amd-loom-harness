/**
 * Experiment thread tracking (T1): one threadId from an idea/lever note across jobs,
 * box runs, result files, commit, package identity (lib/rdna/identity.ts), and conclusion.
 *
 * Uses existing files only (no second trace store). Recording never stops, delays, or
 * fails a job or note: errors are swallowed and counted once per stateDir.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BoxRunRow } from "./boxruns.ts";
import { readBoxRuns } from "./boxruns.ts";
import {
  buildForecastSpec,
  evaluateForecast,
  extractActualForForecast,
  forecastFromEntry,
  type ForecastBasis,
  type ForecastOutcome,
  type ForecastSpec,
} from "./forecast.ts";
import type { JobMeta } from "./jobs.ts";
import { Ledger, type LedgerEntry } from "./ledger.ts";
import {
  buildExecutionKey,
  hashArtifactFile,
  type ExecutionKeyInput,
} from "./rdna/identity.ts";

export type ThreadCertainty = "exact" | "high" | "medium" | "low";

/** How a `threadId` was attached at write time so readers never mistake a guess for an exact link. */
export type ThreadBy = "seed" | "given" | "lever" | "name" | "target" | "words" | "only-open";

const THREAD_BY_SET = new Set<string>(["seed", "given", "lever", "name", "target", "words", "only-open"]);
export const isThreadBy = (v: unknown): v is ThreadBy => typeof v === "string" && THREAD_BY_SET.has(v);

export function certaintyForThreadBy(by?: ThreadBy): ThreadCertainty {
  if (!by || by === "seed" || by === "given") return "exact";
  if (by === "lever" || by === "name") return "high";
  if (by === "target" || by === "words") return "medium";
  return "low";
}

export interface ThreadLink {
  how: string;
  certainty: ThreadCertainty;
}

export interface ThreadIdentity {
  kind: "rdna.execution_key.v1";
  status: "complete" | "incomplete";
  key: string | null;
  artifactSha256: string | null;
  unknownParts: readonly string[];
  pkg?: string;
  parts?: string[];
  artifactPath?: string;
}

export interface JobMetaRecord extends JobMeta {
  exitCode?: number;
  stateDir: string;
  metaPath: string;
}

/* ------------------------------------------------------------------------------------------ */
/* Error swallowing (counted once per stateDir)                                                */

const threadErrors = new Map<string, string>();
export const threadErrorCount = (stateDir: string): number => (threadErrors.has(path.resolve(stateDir)) ? 1 : 0);
export const threadErrorReason = (stateDir: string): string | undefined => threadErrors.get(path.resolve(stateDir));
export const resetThreadErrors = (): void => { threadErrors.clear(); };

export function markThreadError(stateDir: string, err: unknown): void {
  const key = path.resolve(stateDir);
  if (!threadErrors.has(key)) threadErrors.set(key, String((err as Error)?.message ?? err));
}

export function guardThread<T>(stateDir: string, fn: () => T): T | undefined {
  try {
    return fn();
  } catch (e) {
    markThreadError(stateDir, e);
    return undefined;
  }
}

export const newThreadId = (now = new Date()): string =>
  `e${now.getTime().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

/* ------------------------------------------------------------------------------------------ */
/* Pure-fs git HEAD and package identity (lib/rdna/identity.ts)                                */

function findGitDir(startCwd: string): { gitDir: string; commonDir: string } | undefined {
  let cur = path.resolve(startCwd);
  for (let i = 0; i < 32; i++) {
    const dot = path.join(cur, ".git");
    try {
      const st = fs.statSync(dot);
      if (st.isDirectory()) return { gitDir: dot, commonDir: dot };
      if (st.isFile()) {
        const raw = fs.readFileSync(dot, "utf-8").trim();
        const m = /^gitdir:\s*(.+)$/i.exec(raw);
        if (m) {
          const gitDir = path.resolve(cur, m[1].trim());
          let commonDir = gitDir;
          try {
            const cd = fs.readFileSync(path.join(gitDir, "commondir"), "utf-8").trim();
            if (cd) commonDir = path.resolve(gitDir, cd);
          } catch {
            // standard gitdir without commondir
          }
          return { gitDir, commonDir };
        }
      }
    } catch {
      // keep walking up
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

/**
 * Resolve git HEAD SHA from `.git` without spawning a subprocess.
 * Note: this is HEAD of the folder only and does not cover uncommitted working-tree changes.
 */
export function readGitCommit(cwd?: string): string | undefined {
  if (!cwd) return undefined;
  const g = findGitDir(cwd);
  if (!g) return undefined;
  try {
    const head = fs.readFileSync(path.join(g.gitDir, "HEAD"), "utf-8").trim();
    if (/^[0-9a-f]{40}$/i.test(head)) return head.toLowerCase();
    const m = /^ref:\s*(.+)$/i.exec(head);
    if (!m) return undefined;
    const ref = m[1].trim();
    for (const dir of [g.gitDir, g.commonDir]) {
      try {
        const sha = fs.readFileSync(path.join(dir, ref), "utf-8").trim();
        if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
      } catch {
        // try packed-refs
      }
    }
    const packed = fs.readFileSync(path.join(g.commonDir, "packed-refs"), "utf-8");
    for (const line of packed.split("\n")) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 2 && parts[1] === ref && /^[0-9a-f]{40}$/i.test(parts[0])) {
        return parts[0].toLowerCase();
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Resolve git HEAD commit (does not cover uncommitted changes) plus cheap `dirty: true` when tracked
 * files differ from HEAD (bounded to 40 ms so slow/huge trees simply omit `dirty`).
 */
export function readGitState(cwd?: string): { commit?: string; dirty?: true } {
  const commit = readGitCommit(cwd);
  if (!commit || !cwd) return {};
  try {
    execFileSync("git", ["--no-optional-locks", "diff", "--quiet", "HEAD", "--"], { cwd, stdio: "ignore", timeout: process.env.LOOM_DISTRO_TEST ? 10_000 : 40 });
    return { commit };
  } catch (e: any) {
    if (e && e.status === 1) return { commit, dirty: true };
    return { commit };
  }
}

const MAX_IDENTITY_HASH_BYTES = 64 * 1024 * 1024;

/**
 * Build a package/artifact identity via `lib/rdna/identity.ts` (`buildExecutionKey`).
 * Hashes local artifact files up to 64 MiB; missing execution context stays explicitly incomplete.
 */
export function packageIdentityFor(opts: {
  pkg?: string;
  parts?: string[];
  cwd?: string;
  artifactPath?: string;
  artifactSha256?: string;
  device?: string;
  execution?: ExecutionKeyInput;
}): ThreadIdentity | undefined {
  const rawPath = opts.artifactPath ?? opts.pkg;
  let resolvedPath: string | undefined;
  let sha256 = opts.artifactSha256;

  if (rawPath) {
    const candidate = opts.cwd && !path.isAbsolute(rawPath) ? path.resolve(opts.cwd, rawPath) : rawPath;
    try {
      const st = fs.statSync(candidate);
      if (st.isFile()) {
        resolvedPath = candidate;
        if (!sha256 && st.size <= MAX_IDENTITY_HASH_BYTES) sha256 = hashArtifactFile(candidate);
      }
    } catch {
      // pkg may be a logical name rather than a local file path
    }
  }

  if (!opts.execution && !sha256 && !opts.pkg) return undefined;

  const target = opts.device || "unknown";
  const format = resolvedPath ? path.extname(resolvedPath).replace(/^\./, "") || "file" : undefined;
  const input: ExecutionKeyInput = opts.execution ?? {
    ...(sha256
      ? { artifacts: [{ target, sha256, ...(format ? { format } : {}), role: "package" }] }
      : {}),
  };
  const key = buildExecutionKey(input);
  return {
    kind: "rdna.execution_key.v1",
    status: key.status,
    key: key.key,
    artifactSha256: key.artifactSha256 ?? sha256 ?? null,
    unknownParts: key.unknownParts,
    ...(opts.pkg ? { pkg: opts.pkg } : {}),
    ...(opts.parts?.length ? { parts: opts.parts } : {}),
    ...(resolvedPath ? { artifactPath: resolvedPath } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Shared matching helpers (used by both write-path and read-time reconstruction)              */

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "over", "under", "test", "bench",
  "run", "job", "box", "gpu", "cpu", "gate", "guard", "check", "perf", "eval", "trial", "lever",
  "idea", "note", "loom", "serve", "model", "json", "jsonl", "log", "txt", "out", "tmp", "var",
]);

export const normLever = (s?: string): string =>
  (s ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

export const normId = (s: string): string => s.toLowerCase().replace(/_/g, "-");

export function tokensOf(s?: string): Set<string> {
  const out = new Set<string>();
  for (const tok of (s ?? "").toLowerCase().split(/[^a-z0-9]+/)) {
    if (tok.length >= 3 && !STOPWORDS.has(tok) && !/^\d+$/.test(tok)) out.add(tok);
  }
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export const isSpecificIdent = (s: string): boolean => {
  const n = normId(s);
  return n.length >= 5 && /[\d-]/.test(n);
};

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const globMatch = (pattern: string, target: string): boolean => {
  if (!pattern.includes("*")) return false;
  const re = new RegExp(`^${pattern.split("*").map(escRe).join(".*")}$`);
  return re.test(target);
};

export const mentionsIdent = (hayNorm: string, identNorm: string): boolean =>
  identNorm.length >= 3 && new RegExp(`(?<![a-z0-9-])${escRe(identNorm)}(?![a-z0-9-])`).test(hayNorm);

/** Match a kernel target or lever stem at alphanumeric boundaries (e.g. `vec_dot` inside `bench-vec-dot`). */
export const mentionsStem = (hayNorm: string, stemNorm: string): boolean =>
  stemNorm.length >= 4 && new RegExp(`(?<![a-z0-9])${escRe(stemNorm)}(?![a-z0-9])`).test(hayNorm);

const GENERIC_BASENAMES = new Set([
  "result.json", "results.json", "summary.json", "report.json", "metrics.json",
  "output.json", "verdict.json", "state.json", "config.json", "events.jsonl",
  "experiments.jsonl", "box-runs.jsonl", "run.log", "step.log", "out.log",
]);

export function extractFilePaths(text?: string): string[] {
  if (!text) return [];
  const out = new Set<string>();
  const re = /(?:^|[\s"'`(=,:])([A-Za-z0-9_./*-]+\.(?:json|jsonl|log|txt|md|csv|tsv|loom|hsaco))(?=$|[\s"'`),;:])/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const p = m[1].replace(/^\.\//, "");
    if (p.length >= 5) out.add(p);
  }
  return [...out];
}

export function fileRefMatches(ref: string, candidate: string): boolean {
  const a = ref.replace(/^\.\//, "");
  const b = candidate.replace(/^\.\//, "");
  if (a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)) return true;
  if (globMatch(b, a) || globMatch(a, b)) return true;
  const ba = path.basename(a);
  const bb = path.basename(b);
  if (ba === bb && !GENERIC_BASENAMES.has(ba.toLowerCase()) && ba.length >= 6) return true;
  if (!GENERIC_BASENAMES.has(ba.toLowerCase()) && !GENERIC_BASENAMES.has(bb.toLowerCase())) {
    if (bb.length >= 6 && globMatch(bb, ba)) return true;
    if (ba.length >= 6 && globMatch(ba, bb)) return true;
  }
  return false;
}

export const isInfraJob = (name: string): boolean =>
  /^(?:loom-trials|supervise-|autorelease-|loom-fill|loom-champion-check|companion-)/.test(name);

export function readJobMetas(
  stateDir: string,
  opts: { sinceMs?: number; skipExit?: boolean; skipInfra?: boolean; maxFiles?: number; keepName?: (name: string) => boolean } = {},
): JobMetaRecord[] {
  const dir = path.join(stateDir, "jobs");
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".meta"));
  } catch {
    return [];
  }
  const candidates: Array<{ f: string; metaPath: string; mtimeMs: number; force: boolean }> = [];
  for (const f of names) {
    const jobName = f.slice(0, -5);
    if (opts.skipInfra && isInfraJob(jobName)) continue;
    const metaPath = path.join(dir, f);
    const force = !!opts.keepName?.(jobName);
    try {
      let mtimeMs = 0;
      if (opts.sinceMs !== undefined || opts.maxFiles !== undefined) {
        mtimeMs = fs.statSync(metaPath).mtimeMs;
        if (!force && opts.sinceMs !== undefined && mtimeMs < opts.sinceMs) continue;
      }
      candidates.push({ f, metaPath, mtimeMs, force });
    } catch {
      // skip vanished/unreadable meta
    }
  }
  let chosen = candidates;
  if (opts.maxFiles !== undefined && candidates.length > opts.maxFiles) {
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const forced = candidates.filter((c) => c.force);
    const rest = candidates.filter((c) => !c.force).slice(0, opts.maxFiles);
    chosen = [...forced, ...rest];
  }
  const out: JobMetaRecord[] = [];
  for (const { f, metaPath } of chosen) {
    try {
      const m = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as JobMeta;
      if (!m || typeof m.name !== "string") continue;
      let exitCode: number | undefined;
      if (!opts.skipExit) {
        try {
          const raw = fs.readFileSync(path.join(dir, `${f.slice(0, -5)}.exit`), "utf-8").trim();
          const n = Number(raw);
          if (Number.isFinite(n)) exitCode = n;
        } catch {
          // still running or no exit file
        }
      }
      out.push({ ...m, ...(exitCode !== undefined ? { exitCode } : {}), stateDir: path.resolve(stateDir), metaPath });
    } catch {
      // skip corrupt meta
    }
  }
  out.sort((a, b) => Date.parse(a.startedAt || "0") - Date.parse(b.startedAt || "0"));
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Automatic write-path propagation (no extra fields required from agents)                     */

const OPEN_WINDOW_MS = 2 * 3600_000;
const MATCH_WINDOW_MS = 48 * 3600_000;
const WRITE_MAX_JOB_METAS = 64;

interface OpenThreadInfo {
  threadId: string;
  lever?: string;
  target?: string;
  tsMs: number;
  entry?: LedgerEntry;
}

function collectOpenThreads(entries: LedgerEntry[], jobs: JobMetaRecord[], nowMs: number): OpenThreadInfo[] {
  const concluded = new Set<string>();
  const concludedLevers = new Set<string>();
  for (const e of entries) {
    if (e.kind === "lever" && e.outcome && e.outcome !== "open") {
      if (e.threadId) concluded.add(e.threadId);
      if (e.lever) concludedLevers.add(normLever(e.lever));
    }
  }
  const byId = new Map<string, OpenThreadInfo>();
  for (const e of entries) {
    const isStart = (e.kind === "note" && e.noteKind === "idea") || (e.kind === "lever" && (!e.outcome || e.outcome === "open"));
    if (!isStart) continue;
    const tid = e.threadId ?? e.id;
    if (concluded.has(tid)) continue;
    const nl = normLever(e.lever);
    if (nl && concludedLevers.has(nl) && !e.threadId) continue;
    const tsMs = Date.parse(e.ts || "0") || nowMs;
    const prev = byId.get(tid);
    byId.set(tid, {
      threadId: tid,
      lever: e.lever ?? prev?.lever,
      target: e.target ?? prev?.target,
      tsMs: Math.max(tsMs, prev?.tsMs ?? 0),
      entry: e.noteKind === "idea" || !prev?.entry ? e : prev.entry,
    });
  }
  for (const j of jobs) {
    if (isInfraJob(j.name) || !j.threadId || concluded.has(j.threadId)) continue;
    const tsMs = Date.parse(j.startedAt || "0") || nowMs;
    const prev = byId.get(j.threadId);
    byId.set(j.threadId, {
      threadId: j.threadId,
      lever: prev?.lever ?? j.lever,
      target: prev?.target,
      tsMs: Math.max(tsMs, prev?.tsMs ?? 0),
      entry: prev?.entry,
    });
  }
  return [...byId.values()].sort((a, b) => b.tsMs - a.tsMs);
}

const envThreadBy = (): ThreadBy => (isThreadBy(process.env.LOOM_THREAD_BY) ? process.env.LOOM_THREAD_BY : "given");

export interface PreparedNoteThread {
  id: string;
  threadId?: string;
  threadBy?: ThreadBy;
  commit?: string;
  dirty?: boolean;
  runs?: string[];
  results?: string[];
  identity?: ThreadIdentity;
  forecast?: ForecastSpec;
  forecastOutcome?: ForecastOutcome;
}

export function prepareNoteThread(opts: {
  stateDir: string;
  cwd?: string;
  entries: LedgerEntry[];
  params: {
    kind: string;
    text?: string;
    lever?: string;
    outcome?: string;
    evidence?: string;
    target?: string;
    expectedGainPct?: number;
    expectedGainRange?: [number, number];
    metric?: string;
    unit?: string;
    basis?: ForecastBasis;
    sourceClass?: string;
    roofPct?: number;
    gainPct?: number;
    artifact?: { path: string; sha256: string; bytes: number };
    threadId?: string;
  };
  extraStateDirs?: string[];
  now?: Date;
}): PreparedNoteThread {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const p = opts.params;
  const id = newThreadId(now);
  const dirs = [...new Set([opts.stateDir, ...(opts.extraStateDirs ?? [])].map((d) => path.resolve(d)))];
  const sinceMs = nowMs - MATCH_WINDOW_MS;

  const forecast =
    p.expectedGainPct !== undefined || p.expectedGainRange !== undefined
      ? buildForecastSpec({
          expectedGainPct: p.expectedGainPct,
          expectedGainRange: p.expectedGainRange,
          metric: p.metric,
          unit: p.unit,
          basis: p.basis,
          sourceClass: p.sourceClass,
          roofPct: p.roofPct,
          text: p.text,
          evidence: p.evidence,
        })
      : undefined;

  // 1. Idea note: starts a new thread without scanning job metas or box runs.
  if (p.kind === "idea") {
    const git = readGitState(opts.cwd);
    return {
      id,
      threadId: p.threadId || id,
      threadBy: p.threadId ? "given" : "seed",
      ...(git.commit ? { commit: git.commit } : {}),
      ...(git.dirty ? { dirty: true } : {}),
      ...(forecast ? { forecast } : {}),
    };
  }

  // 2. Lever note (open proposal vs conclusion).
  if (p.kind === "lever") {
    const isConcl = p.outcome === "kept" || p.outcome === "rejected" || p.outcome === "inconclusive";
    const nl = normLever(p.lever);
    const hay = `${p.text ?? ""} ${p.evidence ?? ""} ${p.artifact?.path ?? ""}`;
    const hayNorm = normId(hay);
    const pTokens = tokensOf(`${p.lever ?? ""} ${p.target ?? ""} ${p.text ?? ""}`);
    const needJobs = isConcl || (!p.threadId && !(nl && collectOpenThreads(opts.entries, [], nowMs).some((o) => normLever(o.lever) === nl)));
    const jobs = needJobs
      ? dirs.flatMap((d) =>
          readJobMetas(d, {
            sinceMs,
            skipExit: true,
            skipInfra: true,
            maxFiles: WRITE_MAX_JOB_METAS,
            ...(isConcl ? { keepName: (name) => isSpecificIdent(name) && mentionsIdent(hayNorm, normId(name)) } : {}),
          }),
        )
      : [];
    const boxRuns = isConcl ? dirs.flatMap((d) => readBoxRuns(d)) : [];
    const open = collectOpenThreads(opts.entries, jobs, nowMs);

    let threadId: string | undefined;
    let threadBy: ThreadBy | undefined;
    const set = (tid: string | undefined, by: ThreadBy) => { if (tid && !threadId) { threadId = tid; threadBy = by; } };

    if (p.threadId) set(p.threadId, "given");
    if (!threadId && nl) set(open.find((o) => normLever(o.lever) === nl)?.threadId, "lever");
    if (!threadId) set(open.find((o) => mentionsIdent(hayNorm, normId(o.threadId)))?.threadId, "given");
    if (!threadId && isConcl) {
      const mentionedFiles = extractFilePaths(hay);
      for (const r of [...boxRuns].reverse()) {
        if (!r.threadId) continue;
        if (nl && normLever(r.lever) === nl) { set(r.threadId, "lever"); break; }
        if (isSpecificIdent(r.tag) && mentionsIdent(hayNorm, normId(r.tag))) { set(r.threadId, "name"); break; }
        if (r.jobName && isSpecificIdent(r.jobName) && mentionsIdent(hayNorm, normId(r.jobName))) { set(r.threadId, "name"); break; }
        if (mentionedFiles.length && r.results?.some((rf) => mentionedFiles.some((mf) => fileRefMatches(mf, rf)))) { set(r.threadId, "name"); break; }
      }
      if (!threadId) {
        for (const j of [...jobs].reverse()) {
          if (!j.threadId) continue;
          if (nl && normLever(j.lever) === nl) { set(j.threadId, "lever"); break; }
          if (isSpecificIdent(j.name) && mentionsIdent(hayNorm, normId(j.name))) { set(j.threadId, "name"); break; }
        }
      }
    }
    if (!threadId && p.target) {
      const nt = normLever(p.target);
      const matches = open.filter((o) => (!nl || !o.lever || normLever(o.lever) === nl) && o.target && normLever(o.target) === nt && nowMs - o.tsMs <= MATCH_WINDOW_MS);
      if (matches.length === 1) set(matches[0].threadId, "target");
    }
    if (!threadId && pTokens.size >= 2) {
      let best: { id: string; score: number } | undefined;
      for (const o of open) {
        if (nowMs - o.tsMs > MATCH_WINDOW_MS) continue;
        if (nl && o.lever && normLever(o.lever) !== nl) continue;
        const ot = tokensOf(`${o.lever ?? ""} ${o.target ?? ""} ${o.entry?.text ?? ""}`);
        const s = jaccard(pTokens, ot);
        if (s >= 0.45 && (!best || s > best.score)) best = { id: o.threadId, score: s };
      }
      if (best) set(best.id, "words");
    }
    if (!threadId && isConcl) {
      const recentOpen = open.filter((o) => nowMs - o.tsMs <= OPEN_WINDOW_MS && (!nl || !o.lever || normLever(o.lever) === nl));
      if (recentOpen.length === 1) set(recentOpen[0].threadId, "only-open");
    }
    if (!threadId && process.env.LOOM_THREAD_ID?.trim()) set(process.env.LOOM_THREAD_ID.trim(), envThreadBy());
    if (!threadId) set(id, "seed");

    if (!isConcl) {
      const git = readGitState(opts.cwd);
      return {
        id,
        threadId,
        threadBy,
        ...(git.commit ? { commit: git.commit } : {}),
        ...(git.dirty ? { dirty: true } : {}),
        ...(forecast ? { forecast } : {}),
      };
    }

    // Conclusion: gather associated runs, results, commit, identity, and forecast outcome.
    const matchedRuns: BoxRunRow[] = boxRuns.filter((r) => (r.threadId && r.threadId === threadId) || (nl && normLever(r.lever) === nl));
    const matchedJobs: JobMetaRecord[] = jobs.filter((j) => !isInfraJob(j.name) && ((j.threadId && j.threadId === threadId) || (nl && normLever(j.lever) === nl)));
    const runs = [...new Set([...matchedRuns.map((r) => r.tag), ...matchedJobs.map((j) => j.name)])];
    const results = [
      ...new Set([
        ...matchedRuns.flatMap((r) => r.results ?? []),
        ...matchedJobs.flatMap((j) => j.results ?? []),
        ...(p.artifact?.path ? [p.artifact.path] : []),
      ]),
    ];
    const runCommit = [...matchedRuns].reverse().find((r) => r.commit) ?? [...matchedJobs].reverse().find((j) => j.commit);
    const git = runCommit ? { commit: runCommit.commit, dirty: runCommit.dirty ? (true as const) : undefined } : readGitState(opts.cwd);
    const identity =
      [...matchedRuns].reverse().find((r) => r.identity)?.identity ??
      [...matchedJobs].reverse().find((j) => j.identity)?.identity ??
      (p.artifact ? packageIdentityFor({ artifactPath: p.artifact.path, artifactSha256: p.artifact.sha256, cwd: opts.cwd }) : undefined);

    // Evaluate forecast automatically if an earlier note in this thread had one.
    let forecastOutcome: ForecastOutcome | undefined;
    const priorWithForecast = [...opts.entries]
      .reverse()
      .find((e) => (e.threadId === threadId || e.id === threadId || (nl && normLever(e.lever) === nl)) && forecastFromEntry(e));
    const spec = priorWithForecast ? forecastFromEntry(priorWithForecast) : undefined;
    if (spec) {
      const conclProbe: LedgerEntry = {
        id,
        ts: now.toISOString(),
        kind: "lever",
        lever: p.lever,
        outcome: p.outcome as LedgerEntry["outcome"],
        reason: p.text,
        evidence: p.evidence,
        ...(typeof p.gainPct === "number" ? { gainPct: p.gainPct } : {}),
      };
      const variant = [...opts.entries].reverse().find((e) => e.kind === "variant" && (e.threadId === threadId || (priorWithForecast && (e.idea === priorWithForecast.id || e.ideas?.includes(priorWithForecast.id)))));
      const got = extractActualForForecast(spec, conclProbe, variant);
      if (got) {
        forecastOutcome = evaluateForecast(spec, got.actual, {
          conclusionId: id,
          outcome: p.outcome,
          actualFrom: got.from,
        });
      }
    }

    return {
      id,
      threadId,
      threadBy,
      ...(git.commit ? { commit: git.commit } : {}),
      ...(git.dirty ? { dirty: true } : {}),
      ...(runs.length ? { runs } : {}),
      ...(results.length ? { results } : {}),
      ...(identity ? { identity } : {}),
      ...(forecastOutcome ? { forecastOutcome } : {}),
    };
  }

  // 3. Plain notes (finding, gotcha, decision, ceiling, handoff): attach threadId if unambiguous.
  let threadId: string | undefined;
  let threadBy: ThreadBy | undefined;
  if (p.threadId) {
    threadId = p.threadId;
    threadBy = "given";
  } else if (p.lever) {
    const nl = normLever(p.lever);
    const fromEntries =
      collectOpenThreads(opts.entries, [], nowMs).find((o) => normLever(o.lever) === nl)?.threadId ??
      [...opts.entries].reverse().find((e) => e.threadId && normLever(e.lever) === nl)?.threadId;
    if (fromEntries) {
      threadId = fromEntries;
      threadBy = "lever";
    } else {
      const jobs = dirs.flatMap((d) => readJobMetas(d, { sinceMs, skipExit: true, skipInfra: true, maxFiles: WRITE_MAX_JOB_METAS }));
      const found = collectOpenThreads(opts.entries, jobs, nowMs).find((o) => normLever(o.lever) === nl)?.threadId;
      if (found) { threadId = found; threadBy = "lever"; }
    }
  }
  if (!threadId && process.env.LOOM_THREAD_ID?.trim()) {
    threadId = process.env.LOOM_THREAD_ID.trim();
    threadBy = envThreadBy();
  }
  return {
    id,
    ...(threadId ? { threadId, threadBy } : {}),
    ...(forecast ? { forecast } : {}),
  };
}

export interface PreparedJobThread {
  threadId?: string;
  threadBy?: ThreadBy;
  commit?: string;
  dirty?: boolean;
  identity?: ThreadIdentity;
}

export function prepareJobThread(opts: {
  stateDir: string;
  cwd?: string;
  ledgerPath: string;
  name: string;
  cmd: string;
  lever?: string;
  pkg?: string;
  parts?: string[];
  device?: string;
  threadId?: string;
  extraStateDirs?: string[];
  now?: Date;
}): PreparedJobThread {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const sinceMs = nowMs - MATCH_WINDOW_MS;
  const dirs = [...new Set([opts.stateDir, ...(opts.extraStateDirs ?? [])].map((d) => path.resolve(d)))];
  const nl = normLever(opts.lever);

  let threadId: string | undefined;
  let threadBy: ThreadBy | undefined;
  const set = (tid: string | undefined, by: ThreadBy) => { if (tid && !threadId) { threadId = tid; threadBy = by; } };

  if (opts.threadId) set(opts.threadId, "given");
  if (!threadId) {
    const entries = new Ledger(opts.ledgerPath).read();
    const openFromEntries = collectOpenThreads(entries, [], nowMs);
    if (nl) set(openFromEntries.find((o) => normLever(o.lever) === nl)?.threadId, "lever");
    if (!threadId && process.env.LOOM_THREAD_ID?.trim()) set(process.env.LOOM_THREAD_ID.trim(), envThreadBy());
    if (!threadId) {
      const jobs = dirs.flatMap((d) => readJobMetas(d, { sinceMs, skipExit: true, skipInfra: true, maxFiles: WRITE_MAX_JOB_METAS }));
      const open = collectOpenThreads(entries, jobs, nowMs);
      if (nl) set(open.find((o) => normLever(o.lever) === nl)?.threadId, "lever");
      if (!threadId) {
        // Match open idea target/lever against job name, pkg, or cmd (never steal a thread owned by a different lever).
        const jobHay = normId(`${opts.name} ${opts.pkg ?? ""} ${opts.cmd}`);
        const jobToks = tokensOf(`${opts.name} ${opts.lever ?? ""} ${opts.pkg ?? ""}`);
        let best: { id: string; by: ThreadBy; score: number } | undefined;
        for (const o of open) {
          if (nowMs - o.tsMs > MATCH_WINDOW_MS) continue;
          if (nl && o.lever && normLever(o.lever) !== nl) continue;
          if (o.target && mentionsStem(jobHay, normId(o.target))) {
            best = { id: o.threadId, by: "name", score: 1 };
            break;
          }
          if (o.lever && mentionsStem(jobHay, normId(o.lever))) {
            best = { id: o.threadId, by: "name", score: 0.95 };
            break;
          }
          const ot = tokensOf(`${o.lever ?? ""} ${o.target ?? ""}`);
          const s = jaccard(jobToks, ot);
          if (s >= 0.4 && (!best || s > best.score)) best = { id: o.threadId, by: "words", score: s };
        }
        if (best) set(best.id, best.by);
      }
      if (!threadId) {
        // Single unambiguous active thread within 2 hours (only match lever-less ideas when opts.lever is set).
        const recent = open.filter((o) => nowMs - o.tsMs <= OPEN_WINDOW_MS && (!nl || !o.lever));
        if (recent.length === 1) set(recent[0].threadId, "only-open");
      }
    }
  }
  if (!threadId && opts.lever) {
    // Job starts a lever without a prior idea note: mint one so subsequent runs & conclusion share it.
    set(newThreadId(now), "seed");
  }

  const git = readGitState(opts.cwd);
  const identity = packageIdentityFor({
    pkg: opts.pkg,
    parts: opts.parts,
    cwd: opts.cwd,
    device: opts.device,
  });

  return {
    ...(threadId ? { threadId, threadBy } : {}),
    ...(git.commit ? { commit: git.commit } : {}),
    ...(git.dirty ? { dirty: true } : {}),
    ...(identity ? { identity } : {}),
  };
}

export function prepareSubmitThread(opts: {
  stateDir: string;
  entries: LedgerEntry[];
  lever: string;
  idea?: string | string[];
  threadId?: string;
  now?: Date;
}): { threadId: string; threadBy: ThreadBy } {
  if (opts.threadId) return { threadId: opts.threadId, threadBy: "given" };
  const ideaId = Array.isArray(opts.idea) ? opts.idea[0] : opts.idea;
  if (ideaId) {
    const found = opts.entries.find((e) => e.id === ideaId);
    return { threadId: found?.threadId ?? ideaId, threadBy: "given" };
  }
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const nl = normLever(opts.lever);
  const byEntryLever = nl ? collectOpenThreads(opts.entries, [], nowMs).find((o) => normLever(o.lever) === nl)?.threadId : undefined;
  if (byEntryLever) return { threadId: byEntryLever, threadBy: "lever" };
  if (process.env.LOOM_THREAD_ID?.trim()) return { threadId: process.env.LOOM_THREAD_ID.trim(), threadBy: envThreadBy() };
  const jobs = readJobMetas(opts.stateDir, { sinceMs: nowMs - MATCH_WINDOW_MS, skipExit: true, skipInfra: true, maxFiles: WRITE_MAX_JOB_METAS });
  const open = collectOpenThreads(opts.entries, jobs, nowMs);
  const byLever = nl ? open.find((o) => normLever(o.lever) === nl)?.threadId : undefined;
  if (byLever) return { threadId: byLever, threadBy: "lever" };
  const recent = open.filter((o) => nowMs - o.tsMs <= OPEN_WINDOW_MS && (!nl || !o.lever));
  if (recent.length === 1) return { threadId: recent[0].threadId, threadBy: "only-open" };
  return { threadId: newThreadId(now), threadBy: "seed" };
}
