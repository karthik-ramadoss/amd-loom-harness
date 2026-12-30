/**
 * T5 Replay cases (`loom.replay.case.v1`): frozen past situations for offline, deterministic
 * evaluation of `know find`, `discover assign`, and `discover plan` when the harness changes.
 *
 * Guarantees:
 *   - Purely offline: needs no network, no LLM/model, and no wall clock.
 *   - Strict completeness: any case with a missing, malformed, or post-cutoff snapshot is refused,
 *     never run with holes.
 *   - Deterministic: canonical JSON + SHA-256 comparison across repeated runs (default repeat=2).
 *   - Privacy: real frozen cases live in a private folder outside the repo; redaction applies on freeze.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type AssignOptions, type AssignmentsReport, buildAssignments } from "./discover/assign.ts";
import { type ChangesFile, checkChanges, loadChanges } from "./discover/changes.ts";
import { type LessonsStore, checkLessons, loadLessons } from "./discover/lessons.ts";
import { type ExecutionModel, checkModel, loadModel, parseTable } from "./discover/model.ts";
import { type ExperimentsFile, type PlanReport, loadExperiments, planExperiments } from "./discover/plan.ts";
import { loadKnowledge } from "./knowledge/index.ts";
import { discoverFiles } from "./knowledge/ingest.ts";
import { type FindHit, type FindQuery, findCards, formatFind } from "./knowledge/query.ts";
import { type AllowLaterRule, filterLessonsBefore, hasAnyDate, scanSnapshotDates } from "./replay-dates.ts";
import { redact } from "./trace.ts";

export { type AllowLaterRule };
export const REPLAY_CASE_FORMAT = "loom.replay.case.v1" as const;
export const REPLAY_RESULTS_FORMAT = "loom.replay.results.v1" as const;

export type ReplayKind = "know_find" | "discover_assign" | "discover_plan";
export type ExpectFrom = "what-happened" | "tool-answer";

export interface FreezeStats {
  lateRows: number;
  undatedRows: number;
  lateLessons: number;
  lateClosedDoors: number;
  undatedFiles: string[];
}

export interface ExpectFromBucket {
  total: number;
  passed: number;
  failed: number;
}

export interface ReplayActual {
  outcome: string;
  summary: string;
  threadId?: string;
  lever?: string;
  measuredMs?: number;
  gainPct?: number;
}

export interface KnowFindExpect {
  minHits?: number;
  maxHits?: number;
  mustInclude?: string[];
  mustExclude?: string[];
  expectStates?: string[];
  expectClosed?: boolean;
}

export interface DiscoverAssignExpect {
  minSheets?: number;
  maxSheets?: number;
  mustIncludeSheets?: string[];
  mustExcludeSheets?: string[];
  mustSkip?: Array<{ part: string; kind?: string }>;
}

export interface DiscoverPlanExpect {
  minRun?: number;
  topId?: string;
  mustRun?: string[];
  mustWait?: string[];
  mustExplore?: string[];
}

export interface KnowFindWorkspaceSnap {
  name: string;
  experiments?: Array<Record<string, unknown>>;
  closedDoors?: Array<Record<string, unknown>>;
  lessons?: LessonsStore;
}

export interface KnowFindSnapshot {
  workspaces: KnowFindWorkspaceSnap[];
  recipes?: Array<Record<string, unknown>>;
}

export interface DiscoverAssignSnapshot {
  model: ExecutionModel;
  tableCsv: string;
  tableLeftOut?: number;
  changes: ChangesFile;
  lessons: LessonsStore;
}

export interface DiscoverPlanSnapshot {
  experiments: ExperimentsFile;
  lessons?: LessonsStore;
}

export type DiscoverAssignQuestion = Pick<
  AssignOptions,
  | "target"
  | "fromMandatory"
  | "anchorMs"
  | "without"
  | "maxNodes"
  | "groupLimits"
  | "proposals"
  | "gpuBudget"
  | "cheapOfflineTest"
  | "lessonsRef"
>;

export interface DiscoverPlanQuestion {
  budget: number;
  seed: number;
  explore?: number;
  lossRate?: number;
}

interface ReplayCaseBase {
  format: typeof REPLAY_CASE_FORMAT;
  id: string;
  frozenAt: string;
  actual: ReplayActual;
  expectFrom?: ExpectFrom;
  allowLater?: AllowLaterRule[];
  undated?: string[];
  note?: string;
}

export interface KnowFindCase extends ReplayCaseBase {
  kind: "know_find";
  question: FindQuery;
  snapshot: KnowFindSnapshot;
  expect?: KnowFindExpect;
}

export interface DiscoverAssignCase extends ReplayCaseBase {
  kind: "discover_assign";
  question: DiscoverAssignQuestion;
  snapshot: DiscoverAssignSnapshot;
  expect?: DiscoverAssignExpect;
}

export interface DiscoverPlanCase extends ReplayCaseBase {
  kind: "discover_plan";
  question: DiscoverPlanQuestion;
  snapshot: DiscoverPlanSnapshot;
  expect?: DiscoverPlanExpect;
}

export type ReplayCase = KnowFindCase | DiscoverAssignCase | DiscoverPlanCase;

export interface KnowFindHitSummary {
  id: string;
  state: FindHit["state"];
  isOpen: boolean;
  partScope: boolean;
  partKind: string | null;
  score: number;
  crossGpu: boolean;
  gpus: string[];
  bestOutcome: string | null;
  bestEffect: string | null;
  bestSource: string | null;
  sources: string[];
}

export interface KnowFindAnswer {
  kind: "know_find";
  counts: {
    observations: number;
    cards: number;
    byOrigin: { experiments: number; "closed-doors": number; recipes: number; lessons: number };
  };
  hits: KnowFindHitSummary[];
  formatted: string;
}

export interface DiscoverAssignAnswer {
  kind: "discover_assign";
  report: AssignmentsReport;
}

export interface DiscoverPlanAnswer {
  kind: "discover_plan";
  report: PlanReport;
}

export type ReplayAnswer = KnowFindAnswer | DiscoverAssignAnswer | DiscoverPlanAnswer;

export interface CheckOutcome {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ReplayCaseResult {
  id: string;
  kind: ReplayKind | "unknown";
  file?: string;
  status: "pass" | "fail" | "refused" | "nondeterministic";
  deterministic: boolean;
  repeats: number;
  expectFrom?: ExpectFrom;
  undated?: string[];
  answerHash?: string;
  summary?: string;
  answer?: ReplayAnswer;
  actual?: ReplayActual;
  checks: CheckOutcome[];
  errors: string[];
}

export interface ReplayDiffEntry {
  id: string;
  kind: string;
  status: "unchanged" | "changed" | "added" | "removed";
  beforeHash?: string;
  afterHash?: string;
  beforeSummary?: string;
  afterSummary?: string;
}

export interface ReplaySuiteResult {
  format: typeof REPLAY_RESULTS_FORMAT;
  ok: boolean;
  total: number;
  passed: number;
  failed: number;
  refused: number;
  nondeterministic: number;
  repeats: number;
  byExpectFrom: {
    whatHappened: ExpectFromBucket;
    toolAnswer: ExpectFromBucket;
    none: ExpectFromBucket;
  };
  cases: ReplayCaseResult[];
  diff?: ReplayDiffEntry[];
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

/* ------------------------------------------------------------------------------------------ */
/* Canonical JSON & hashing (deterministic, no clock)                                         */

function normalizeJsonValue(v: unknown): unknown {
  if (typeof v === "number") return Object.is(v, -0) ? 0 : v;
  if (Array.isArray(v)) return v.map(normalizeJsonValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[k];
      if (val !== undefined) out[k] = normalizeJsonValue(val);
    }
    return out;
  }
  return v;
}

export function canonicalJson(v: unknown): string {
  return JSON.stringify(normalizeJsonValue(v));
}

export function sha256Hex(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

/* ------------------------------------------------------------------------------------------ */
/* Strict completeness validation (refuses any hole or post-cutoff leak)                       */

const ID_RE = /^[A-Za-z0-9._-]+$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
const SAFE_SEG_RE = /^[A-Za-z0-9._-]+$/;
const FORBIDDEN_SNAP_KEYS = new Set(["path", "file", "dir", "root", "roots", "modelPath", "tablePath", "changesPath", "lessonsPath", "experimentsPath"]);
const EXP_CLASSES = new Set(["proven", "conditional", "predicted", "unknown"]);
const EXP_ACTIONS = new Set(["drop", "hold", "go"]);

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

function checkTimestampsBeforeCutoff(rows: unknown[], label: string, frozenAt: string, frozenMs: number, errors: string[]): void {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!isObj(r)) {
      errors.push(`${label}[${i}]: entry must be a JSON object`);
      continue;
    }
    if (r.ts === undefined || r.ts === null || r.ts === "") {
      errors.push(`${label}[${i}]: missing ts (cannot prove record predates frozenAt "${frozenAt}")`);
      continue;
    }
    if (typeof r.ts !== "string") {
      errors.push(`${label}[${i}]: ts must be an ISO string`);
    } else {
      const ms = Date.parse(r.ts);
      if (!Number.isFinite(ms)) errors.push(`${label}[${i}]: invalid ts "${r.ts}"`);
      else if (ms >= frozenMs || r.ts >= frozenAt) {
        errors.push(`${label}[${i}]: ts "${r.ts}" is at or after frozenAt "${frozenAt}" (post-cutoff leak)`);
      }
    }
  }
}

export function validateReplayCase(raw: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ["case must be a JSON object"] };
  if (raw.format !== REPLAY_CASE_FORMAT) errors.push(`expected format "${REPLAY_CASE_FORMAT}", got "${String(raw.format)}"`);
  if (!nonEmpty(raw.id) || !ID_RE.test(raw.id)) errors.push(`id must match ${ID_RE}`);
  const kind = raw.kind;
  if (kind !== "know_find" && kind !== "discover_assign" && kind !== "discover_plan") {
    errors.push(`invalid kind "${String(kind)}" (expected know_find, discover_assign, or discover_plan)`);
  }
  const frozenAt = raw.frozenAt;
  const frozenMs = typeof frozenAt === "string" ? Date.parse(frozenAt) : NaN;
  if (!nonEmpty(frozenAt) || !ISO_RE.test(frozenAt) || !Number.isFinite(frozenMs)) {
    errors.push(`frozenAt must be a valid ISO-8601 timestamp (got "${String(frozenAt)}")`);
  }
  if (!isObj(raw.actual)) {
    errors.push("missing actual (what really followed)");
  } else {
    if (!nonEmpty(raw.actual.outcome)) errors.push("actual.outcome must be a non-empty string");
    if (!nonEmpty(raw.actual.summary)) errors.push("actual.summary must be a non-empty string");
    if (raw.actual.measuredMs !== undefined && (typeof raw.actual.measuredMs !== "number" || !Number.isFinite(raw.actual.measuredMs))) {
      errors.push("actual.measuredMs must be a finite number");
    }
    if (raw.actual.gainPct !== undefined && (typeof raw.actual.gainPct !== "number" || !Number.isFinite(raw.actual.gainPct))) {
      errors.push("actual.gainPct must be a finite number");
    }
  }
  if (!isObj(raw.question)) errors.push("missing question object");
  if (raw.expectFrom !== undefined && raw.expectFrom !== "what-happened" && raw.expectFrom !== "tool-answer") {
    errors.push(`expectFrom must be "what-happened" or "tool-answer", got "${String(raw.expectFrom)}"`);
  }
  if (raw.expect !== undefined && raw.expectFrom === undefined) {
    errors.push(`expect requires expectFrom ("what-happened" or "tool-answer")`);
  }
  const allowedWhere = new Set<string>();
  if (raw.allowLater !== undefined) {
    if (!Array.isArray(raw.allowLater)) {
      errors.push("allowLater must be an array of { where, why }");
    } else {
      for (let i = 0; i < raw.allowLater.length; i++) {
        const r = raw.allowLater[i];
        if (!isObj(r) || !nonEmpty(r.where) || !nonEmpty(r.why)) {
          errors.push(`allowLater[${i}]: must have non-empty where and why`);
        } else {
          allowedWhere.add(r.where);
        }
      }
    }
  }
  if (raw.undated !== undefined) {
    if (!Array.isArray(raw.undated) || !raw.undated.every(nonEmpty)) {
      errors.push("undated must be an array of non-empty strings");
    }
  }
  if (!isObj(raw.snapshot)) {
    errors.push("missing snapshot object");
  } else {
    for (const k of Object.keys(raw.snapshot)) {
      if (FORBIDDEN_SNAP_KEYS.has(k)) errors.push(`snapshot.${k}: external file/path references are not allowed; embed records inline`);
    }
  }
  if (errors.length) return { ok: false, errors };

  const q = raw.question as Record<string, unknown>;
  const snap = raw.snapshot as Record<string, unknown>;

  if (kind === "know_find") {
    if (typeof q.text !== "string") errors.push("question.text must be a string");
    else if (!q.text.trim() && !nonEmpty(q.kernel) && !nonEmpty(q.gpu) && !nonEmpty(q.format)) {
      errors.push("question must provide non-empty text, kernel, gpu, or format");
    }
    if (!Array.isArray(snap.workspaces) || snap.workspaces.length === 0) {
      errors.push("snapshot.workspaces must be a non-empty array");
    } else {
      const names = new Set<string>();
      let totalRecords = 0;
      for (let i = 0; i < snap.workspaces.length; i++) {
        const ws = snap.workspaces[i];
        if (!isObj(ws)) {
          errors.push(`snapshot.workspaces[${i}]: must be an object`);
          continue;
        }
        if (!nonEmpty(ws.name) || !SAFE_SEG_RE.test(ws.name) || ws.name === "." || ws.name === "..") {
          errors.push(`snapshot.workspaces[${i}].name: invalid workspace name "${String(ws.name)}"`);
        } else if (names.has(ws.name)) {
          errors.push(`snapshot.workspaces[${i}].name: duplicate workspace "${ws.name}"`);
        } else {
          names.add(ws.name);
        }
        if (ws.experiments !== undefined) {
          if (!Array.isArray(ws.experiments)) errors.push(`snapshot.workspaces[${i}].experiments must be an array`);
          else {
            checkTimestampsBeforeCutoff(ws.experiments, `snapshot.workspaces[${i}].experiments`, frozenAt as string, frozenMs, errors);
            totalRecords += ws.experiments.length;
          }
        }
        if (ws.closedDoors !== undefined) {
          if (!Array.isArray(ws.closedDoors)) errors.push(`snapshot.workspaces[${i}].closedDoors must be an array`);
          else {
            checkTimestampsBeforeCutoff(ws.closedDoors, `snapshot.workspaces[${i}].closedDoors`, frozenAt as string, frozenMs, errors);
            totalRecords += ws.closedDoors.length;
          }
        }
        if (ws.lessons !== undefined) {
          const lc = checkLessons(ws.lessons as LessonsStore);
          if (!lc.ok) errors.push(...lc.errors.map((e) => `snapshot.workspaces[${i}].lessons: ${e}`));
          else totalRecords += (ws.lessons as LessonsStore).lessons.length + (ws.lessons as LessonsStore).closed.length;
        }
      }
      if (snap.recipes !== undefined) {
        if (!Array.isArray(snap.recipes)) errors.push("snapshot.recipes must be an array");
        else {
          checkTimestampsBeforeCutoff(snap.recipes, "snapshot.recipes", frozenAt as string, frozenMs, errors);
          totalRecords += snap.recipes.length;
        }
      }
      if (totalRecords === 0) errors.push("snapshot has 0 records across workspaces and recipes");
    }
  } else if (kind === "discover_assign") {
    if (typeof q.target !== "number" || !Number.isFinite(q.target) || q.target <= 0) {
      errors.push("question.target must be a positive finite number");
    }
    if (snap.tableLeftOut !== undefined && (typeof snap.tableLeftOut !== "number" || !Number.isInteger(snap.tableLeftOut) || snap.tableLeftOut < 0)) {
      errors.push("snapshot.tableLeftOut must be a non-negative integer");
    }
    if (!isObj(snap.model)) errors.push("snapshot.model is required");
    if (!nonEmpty(snap.tableCsv)) errors.push("snapshot.tableCsv must be a non-empty CSV string");
    if (!isObj(snap.changes)) errors.push("snapshot.changes is required");
    if (!isObj(snap.lessons)) errors.push("snapshot.lessons is required");
    if (!errors.length) {
      let table;
      try {
        table = parseTable(snap.tableCsv as string, snap.tableLeftOut !== undefined ? { leftOut: Number(snap.tableLeftOut) } : undefined);
      } catch (e) {
        errors.push(`snapshot.tableCsv invalid: ${(e as Error).message}`);
      }
      if (table) {
        if (table.steps <= 0) errors.push("snapshot.tableCsv must have at least 1 step");
        const mChk = checkModel(snap.model as unknown as ExecutionModel, table);
        if (!mChk.ok) errors.push(...mChk.errors.map((e) => `snapshot.model: ${e.rule}: ${e.message}`));
        if (mChk.ok) {
          if (!Array.isArray((snap.changes as Record<string, unknown>).changes)) {
            errors.push("snapshot.changes.changes must be an array");
          } else {
            const cChk = checkChanges(snap.model as unknown as ExecutionModel, table, snap.changes as unknown as ChangesFile);
            if (cChk.errors.length) errors.push(...cChk.errors.map((e) => `snapshot.changes: ${e}`));
            if (cChk.workloadMismatch.length) errors.push(...cChk.workloadMismatch.map((e) => `snapshot.changes workload: ${e}`));
          }
        }
      }
      const lChk = checkLessons(snap.lessons as unknown as LessonsStore);
      if (!lChk.ok) errors.push(...lChk.errors.map((e) => `snapshot.lessons: ${e}`));
    }
  } else if (kind === "discover_plan") {
    if (typeof q.budget !== "number" || !Number.isFinite(q.budget) || q.budget <= 0) {
      errors.push("question.budget must be a positive finite number");
    }
    if (typeof q.seed !== "number" || !Number.isInteger(q.seed)) {
      errors.push("question.seed must be an explicit finite integer");
    }
    if (q.explore !== undefined && (typeof q.explore !== "number" || !Number.isFinite(q.explore) || q.explore < 0 || q.explore > 1)) {
      errors.push("question.explore must be in [0, 1]");
    }
    if (q.lossRate !== undefined && (typeof q.lossRate !== "number" || !Number.isFinite(q.lossRate) || q.lossRate < 0 || q.lossRate >= 1)) {
      errors.push("question.lossRate must be in [0, 1)");
    }
    if (!isObj(snap.experiments)) {
      errors.push("snapshot.experiments is required");
    } else {
      const ef = snap.experiments;
      if (ef.format !== "loom.discover.experiments.v1") {
        errors.push(`snapshot.experiments: expected format "loom.discover.experiments.v1", got "${String(ef.format)}"`);
      }
      if (!Array.isArray(ef.experiments) || ef.experiments.length === 0) {
        errors.push("snapshot.experiments.experiments must be a non-empty array");
      } else {
        const ids = new Set<string>();
        const workloads = new Set<string>(nonEmpty(ef.workload) ? [ef.workload] : []);
        for (let i = 0; i < ef.experiments.length; i++) {
          const e = ef.experiments[i];
          if (!isObj(e)) {
            errors.push(`snapshot.experiments[${i}]: must be an object`);
            continue;
          }
          if (!nonEmpty(e.id) || ids.has(e.id)) errors.push(`snapshot.experiments[${i}]: missing or duplicate id`);
          else ids.add(e.id);
          if (!nonEmpty(e.decision)) errors.push(`snapshot.experiments[${i}]: missing decision`);
          if (nonEmpty(e.workload)) workloads.add(e.workload);
          if (typeof e.seconds !== "number" || !Number.isFinite(e.seconds) || e.seconds <= 0) {
            errors.push(`snapshot.experiments[${i}]: seconds must be > 0`);
          }
          const fc = e.forecast;
          if (!isObj(fc) || ![fc.lo, fc.mid, fc.hi].every((x) => typeof x === "number" && Number.isFinite(x)) || (fc.lo as number) > (fc.mid as number) + 1e-12 || (fc.mid as number) > (fc.hi as number) + 1e-12) {
            errors.push(`snapshot.experiments[${i}]: forecast must satisfy lo <= mid <= hi`);
          }
          const lm = e.limits;
          if (!isObj(lm) || ![lm.drop, lm.go].every((x) => typeof x === "number" && Number.isFinite(x)) || (lm.drop as number) > (lm.go as number) + 1e-12) {
            errors.push(`snapshot.experiments[${i}]: limits must satisfy drop <= go`);
          }
          if (!EXP_CLASSES.has(String(e.class))) errors.push(`snapshot.experiments[${i}]: invalid class`);
          if (e.mechanism !== "known" && e.mechanism !== "new") errors.push(`snapshot.experiments[${i}]: invalid mechanism`);
          if (e.defaultAction !== undefined && !EXP_ACTIONS.has(String(e.defaultAction))) {
            errors.push(`snapshot.experiments[${i}]: invalid defaultAction`);
          }
        }
        if (workloads.size > 1) errors.push(`snapshot.experiments: multiple workloads (${[...workloads].join(", ")})`);
      }
    }
    if (snap.lessons !== undefined) {
      const lc = checkLessons(snap.lessons as unknown as LessonsStore);
      if (!lc.ok) errors.push(...lc.errors.map((e) => `snapshot.lessons: ${e}`));
    }
  }

  scanSnapshotDates(snap, "snapshot", frozenAt as string, frozenMs, allowedWhere, errors);
  return { ok: errors.length === 0, errors };
}

/* ------------------------------------------------------------------------------------------ */
/* Pure offline execution (no network, no model, no clock, no host path leakage)              */

function execKnowFind(c: KnowFindCase): KnowFindAnswer {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-replay-"));
  try {
    // Fixed two-level subdir ("snap/<wsName>") keeps observation source labels ("snap/<wsName>:line")
    // 100% independent of the random tmpDir name so repeat runs are byte-for-byte identical.
    const snapRoot = path.join(tmpDir, "snap");
    fs.mkdirSync(snapRoot, { recursive: true });
    for (const ws of c.snapshot.workspaces) {
      const wsDir = path.join(snapRoot, ws.name);
      const ld = path.join(wsDir, ".loom-distro");
      fs.mkdirSync(ld, { recursive: true });
      if (ws.experiments?.length) {
        fs.writeFileSync(path.join(ld, "experiments.jsonl"), `${ws.experiments.map((r) => JSON.stringify(r)).join("\n")}\n`);
      }
      if (ws.closedDoors?.length) {
        fs.writeFileSync(path.join(ld, "closed-doors.jsonl"), `${ws.closedDoors.map((r) => JSON.stringify(r)).join("\n")}\n`);
      }
      if (ws.lessons) {
        fs.writeFileSync(path.join(wsDir, "lessons.json"), JSON.stringify(ws.lessons));
      }
    }
    let recPath: string | undefined;
    if (c.snapshot.recipes?.length) {
      recPath = path.join(snapRoot, "recipes.jsonl");
      fs.writeFileSync(recPath, `${c.snapshot.recipes.map((r) => JSON.stringify(r)).join("\n")}\n`);
    }
    const store = loadKnowledge([snapRoot], { recipesFile: recPath, beforeTs: c.frozenAt });
    const hits = findCards(store.cards, c.question);
    const formatted = formatFind(hits, c.question);
    return {
      kind: "know_find",
      counts: {
        observations: store.loaded.observations.length,
        cards: store.cards.length,
        byOrigin: { ...store.loaded.byOrigin },
      },
      hits: hits.map((h) => ({
        id: h.card.id,
        state: h.state,
        isOpen: h.isOpen,
        partScope: Boolean(h.card.partScope),
        partKind: h.card.partKind ?? null,
        score: Math.round(h.score * 1e4) / 1e4,
        crossGpu: h.crossGpu,
        gpus: [...h.card.gpus],
        bestOutcome: h.bestObs?.outcome ?? null,
        bestEffect: h.bestObs?.effect ?? null,
        bestSource: h.bestObs?.source ?? null,
        sources: [...new Set(h.card.observations.map((o) => o.source))].sort(),
      })),
      formatted,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function execDiscoverAssign(c: DiscoverAssignCase): DiscoverAssignAnswer {
  const table = parseTable(
    c.snapshot.tableCsv,
    c.snapshot.tableLeftOut !== undefined ? { leftOut: c.snapshot.tableLeftOut } : undefined,
  );
  const q = c.question;
  const opts: AssignOptions = {
    target: q.target,
    ...(q.fromMandatory !== undefined ? { fromMandatory: q.fromMandatory } : {}),
    ...(q.anchorMs !== undefined ? { anchorMs: q.anchorMs } : {}),
    ...(q.without !== undefined ? { without: q.without } : {}),
    ...(q.maxNodes !== undefined ? { maxNodes: q.maxNodes } : {}),
    ...(q.groupLimits !== undefined ? { groupLimits: q.groupLimits } : {}),
    ...(q.proposals !== undefined ? { proposals: q.proposals } : {}),
    ...(q.gpuBudget !== undefined ? { gpuBudget: q.gpuBudget } : {}),
    ...(q.cheapOfflineTest !== undefined ? { cheapOfflineTest: q.cheapOfflineTest } : {}),
    ...(q.lessonsRef !== undefined ? { lessonsRef: q.lessonsRef } : {}),
  };
  const report = buildAssignments(c.snapshot.model, table, c.snapshot.changes, c.snapshot.lessons, opts);
  return { kind: "discover_assign", report };
}

function execDiscoverPlan(c: DiscoverPlanCase): DiscoverPlanAnswer {
  const report = planExperiments(c.snapshot.experiments, {
    budget: c.question.budget,
    seed: c.question.seed,
    ...(c.question.explore !== undefined ? { explore: c.question.explore } : {}),
    ...(c.question.lossRate !== undefined ? { lossRate: c.question.lossRate } : {}),
    ...(c.snapshot.lessons ? { lessons: c.snapshot.lessons } : {}),
  });
  return { kind: "discover_plan", report };
}

function execOnce(c: ReplayCase): ReplayAnswer {
  if (c.kind === "know_find") return execKnowFind(c);
  if (c.kind === "discover_assign") return execDiscoverAssign(c);
  return execDiscoverPlan(c);
}

/* ------------------------------------------------------------------------------------------ */
/* Scoring & summary                                                                           */

function evaluateChecks(c: ReplayCase, ans: ReplayAnswer): CheckOutcome[] {
  const out: CheckOutcome[] = [];
  if (c.kind === "know_find" && ans.kind === "know_find" && c.expect) {
    const ex = c.expect;
    const hitHay = ans.hits.map((h) => `${h.id} ${h.bestSource ?? ""} ${h.sources.join(" ")}`.toLowerCase());
    if (ex.minHits !== undefined) {
      out.push({ name: "minHits", ok: ans.hits.length >= ex.minHits, detail: `${ans.hits.length} >= ${ex.minHits}` });
    }
    if (ex.maxHits !== undefined) {
      out.push({ name: "maxHits", ok: ans.hits.length <= ex.maxHits, detail: `${ans.hits.length} <= ${ex.maxHits}` });
    }
    for (const term of ex.mustInclude ?? []) {
      const needle = term.toLowerCase();
      const ok = hitHay.some((h) => h.includes(needle)) || ans.formatted.toLowerCase().includes(needle);
      out.push({ name: `mustInclude:${term}`, ok, detail: ok ? "matched" : `not in [${ans.hits.map((h) => h.id).join(", ")}]` });
    }
    for (const term of ex.mustExclude ?? []) {
      const needle = term.toLowerCase();
      const ok = !hitHay.some((h) => h.includes(needle));
      out.push({ name: `mustExclude:${term}`, ok, detail: ok ? "absent" : `unexpected match in hits` });
    }
    if (ex.expectStates?.length) {
      const ok = ans.hits.some((h) => ex.expectStates!.includes(h.state));
      out.push({ name: "expectStates", ok, detail: `got [${ans.hits.map((h) => h.state).join(", ")}]` });
    }
    if (ex.expectClosed !== undefined) {
      const hasClosed = ans.hits.some((h) => !h.isOpen);
      out.push({ name: "expectClosed", ok: hasClosed === ex.expectClosed, detail: `hasClosed=${hasClosed}` });
    }
  } else if (c.kind === "discover_assign" && ans.kind === "discover_assign" && c.expect) {
    const ex = c.expect;
    const sheetParts = new Set(ans.report.sheets.map((s) => s.part));
    if (ex.minSheets !== undefined) {
      out.push({ name: "minSheets", ok: ans.report.sheets.length >= ex.minSheets, detail: `${ans.report.sheets.length} >= ${ex.minSheets}` });
    }
    if (ex.maxSheets !== undefined) {
      out.push({ name: "maxSheets", ok: ans.report.sheets.length <= ex.maxSheets, detail: `${ans.report.sheets.length} <= ${ex.maxSheets}` });
    }
    for (const p of ex.mustIncludeSheets ?? []) {
      out.push({ name: `mustIncludeSheet:${p}`, ok: sheetParts.has(p), detail: sheetParts.has(p) ? "present" : `got [${[...sheetParts].join(", ")}]` });
    }
    for (const p of ex.mustExcludeSheets ?? []) {
      out.push({ name: `mustExcludeSheet:${p}`, ok: !sheetParts.has(p), detail: !sheetParts.has(p) ? "absent" : "unexpected sheet" });
    }
    for (const sk of ex.mustSkip ?? []) {
      const hit = ans.report.skipped.find((s) => s.part === sk.part && (!sk.kind || s.kind === sk.kind));
      out.push({ name: `mustSkip:${sk.part}`, ok: Boolean(hit), detail: hit ? hit.kind : "not skipped as expected" });
    }
  } else if (c.kind === "discover_plan" && ans.kind === "discover_plan" && c.expect) {
    const ex = c.expect;
    const runIds = new Set(ans.report.run.map((r) => r.id));
    const waitIds = new Set(ans.report.waiting.map((r) => r.id));
    const expIds = new Set(ans.report.run.filter((r) => r.bucket === "explore").map((r) => r.id));
    if (ex.minRun !== undefined) {
      out.push({ name: "minRun", ok: ans.report.run.length >= ex.minRun, detail: `${ans.report.run.length} >= ${ex.minRun}` });
    }
    if (ex.topId !== undefined) {
      const got = ans.report.run[0]?.id ?? "(none)";
      out.push({ name: `topId:${ex.topId}`, ok: got === ex.topId, detail: `top=${got}` });
    }
    for (const id of ex.mustRun ?? []) {
      out.push({ name: `mustRun:${id}`, ok: runIds.has(id), detail: runIds.has(id) ? "in run" : `waiting/absent` });
    }
    for (const id of ex.mustWait ?? []) {
      out.push({ name: `mustWait:${id}`, ok: waitIds.has(id), detail: waitIds.has(id) ? "in waiting" : `not waiting` });
    }
    for (const id of ex.mustExplore ?? []) {
      out.push({ name: `mustExplore:${id}`, ok: expIds.has(id), detail: expIds.has(id) ? "in explore" : `not in explore` });
    }
  }
  return out;
}

export function summarizeAnswer(ans: ReplayAnswer): string {
  if (ans.kind === "know_find") {
    const top = ans.hits.slice(0, 3).map((h) => `${h.id}(${h.state})`).join(", ") || "none";
    return `${ans.hits.length} hit(s) from ${ans.counts.cards} card(s): ${top}`;
  }
  if (ans.kind === "discover_assign") {
    const sh = ans.report.sheets.map((s) => s.part).join(", ") || "none";
    const sk = ans.report.skipped.map((s) => `${s.part}:${s.kind}`).slice(0, 4).join(", ") || "none";
    return `${ans.report.sheets.length} sheet(s) [${sh}], ${ans.report.skipped.length} skipped [${sk}]`;
  }
  const run = ans.report.run.map((r) => `${r.id}[${r.bucket}]`).join(", ") || "none";
  return `run ${ans.report.run.length} [${run}], waiting ${ans.report.waiting.length}`;
}

export function runReplayCase(raw: unknown, opts: { repeat?: number; file?: string } = {}): ReplayCaseResult {
  const repeats = Math.max(1, Math.floor(opts.repeat ?? 2));
  const id = isObj(raw) && nonEmpty(raw.id) ? raw.id : opts.file ? path.basename(opts.file, ".json") : "(unknown)";
  const kind: ReplayCaseResult["kind"] =
    isObj(raw) && (raw.kind === "know_find" || raw.kind === "discover_assign" || raw.kind === "discover_plan")
      ? raw.kind
      : "unknown";

  const v = validateReplayCase(raw);
  if (!v.ok) {
    return {
      id,
      kind,
      ...(opts.file ? { file: opts.file } : {}),
      status: "refused",
      deterministic: false,
      repeats: 0,
      checks: [],
      errors: v.errors,
    };
  }

  const c = raw as ReplayCase;
  let firstAns: ReplayAnswer;
  let firstCanon: string;
  try {
    firstAns = execOnce(c);
    firstCanon = canonicalJson(firstAns);
  } catch (e) {
    return {
      id: c.id,
      kind: c.kind,
      ...(opts.file ? { file: opts.file } : {}),
      status: "refused",
      deterministic: false,
      repeats: 1,
      actual: c.actual,
      checks: [],
      errors: [`execution error: ${(e as Error).message}`],
    };
  }

  let deterministic = true;
  const errors: string[] = [];
  for (let i = 1; i < repeats; i++) {
    const nextCanon = canonicalJson(execOnce(c));
    if (nextCanon !== firstCanon) {
      deterministic = false;
      errors.push(`repeat ${i + 1} differed from repeat 1`);
      break;
    }
  }

  const checks = evaluateChecks(c, firstAns);
  const allChecksOk = checks.every((ch) => ch.ok);
  const status: ReplayCaseResult["status"] = !deterministic ? "nondeterministic" : allChecksOk ? "pass" : "fail";

  return {
    id: c.id,
    kind: c.kind,
    ...(opts.file ? { file: opts.file } : {}),
    status,
    deterministic,
    repeats,
    ...(c.expectFrom ? { expectFrom: c.expectFrom } : {}),
    ...(c.undated?.length ? { undated: c.undated } : {}),
    answerHash: sha256Hex(firstCanon),
    summary: summarizeAnswer(firstAns),
    answer: firstAns,
    actual: c.actual,
    checks,
    errors,
  };
}

export function loadReplayCaseFiles(dirOrFile: string): Array<{ file: string; raw: unknown; parseError?: string }> {
  const abs = path.resolve(dirOrFile);
  const st = fs.statSync(abs);
  const files = st.isDirectory()
    ? fs
        .readdirSync(abs)
        .filter((f) => f.endsWith(".json"))
        .sort()
        .map((f) => path.join(abs, f))
    : [abs];
  return files.map((file) => {
    try {
      return { file, raw: JSON.parse(fs.readFileSync(file, "utf-8")) };
    } catch (e) {
      return { file, raw: null, parseError: `invalid JSON: ${(e as Error).message}` };
    }
  });
}

export function diffReplayResults(current: ReplaySuiteResult, baseline: ReplaySuiteResult): ReplayDiffEntry[] {
  const baseById = new Map(baseline.cases.map((c) => [c.id, c]));
  const curById = new Map(current.cases.map((c) => [c.id, c]));
  const allIds = [...new Set([...baseById.keys(), ...curById.keys()])].sort();
  const out: ReplayDiffEntry[] = [];
  for (const id of allIds) {
    const b = baseById.get(id);
    const c = curById.get(id);
    if (!b && c) {
      out.push({ id, kind: c.kind, status: "added", afterHash: c.answerHash, afterSummary: c.summary });
    } else if (b && !c) {
      out.push({ id, kind: b.kind, status: "removed", beforeHash: b.answerHash, beforeSummary: b.summary });
    } else if (b && c) {
      const same = b.answerHash !== undefined && b.answerHash === c.answerHash && b.status === c.status;
      out.push({
        id,
        kind: c.kind,
        status: same ? "unchanged" : "changed",
        beforeHash: b.answerHash,
        afterHash: c.answerHash,
        beforeSummary: b.summary,
        afterSummary: c.summary,
      });
    }
  }
  return out;
}

export function runReplaySuite(
  dirOrCases: string | unknown[],
  opts: { repeat?: number; baseline?: ReplaySuiteResult; checkOnly?: boolean } = {},
): ReplaySuiteResult {
  const repeats = opts.checkOnly ? 0 : Math.max(1, Math.floor(opts.repeat ?? 2));
  const inputs: Array<{ file?: string; raw: unknown; parseError?: string }> =
    typeof dirOrCases === "string"
      ? loadReplayCaseFiles(dirOrCases)
      : dirOrCases.map((raw) => ({ raw }));

  const seenIds = new Set<string>();
  const cases: ReplayCaseResult[] = [];

  for (const item of inputs) {
    if (item.parseError) {
      cases.push({
        id: item.file ? path.basename(item.file, ".json") : "(invalid)",
        kind: "unknown",
        ...(item.file ? { file: item.file } : {}),
        status: "refused",
        deterministic: false,
        repeats: 0,
        checks: [],
        errors: [item.parseError],
      });
      continue;
    }
    const id = isObj(item.raw) && nonEmpty(item.raw.id) ? item.raw.id : undefined;
    if (id && seenIds.has(id)) {
      cases.push({
        id,
        kind: "unknown",
        ...(item.file ? { file: item.file } : {}),
        status: "refused",
        deterministic: false,
        repeats: 0,
        checks: [],
        errors: [`duplicate case id "${id}" in suite`],
      });
      continue;
    }
    if (id) seenIds.add(id);

    if (opts.checkOnly) {
      const v = validateReplayCase(item.raw);
      const kind: ReplayCaseResult["kind"] =
        isObj(item.raw) && (item.raw.kind === "know_find" || item.raw.kind === "discover_assign" || item.raw.kind === "discover_plan")
          ? item.raw.kind
          : "unknown";
      const expFrom = isObj(item.raw) && (item.raw.expectFrom === "what-happened" || item.raw.expectFrom === "tool-answer")
        ? item.raw.expectFrom
        : undefined;
      const undated = isObj(item.raw) && Array.isArray(item.raw.undated) && item.raw.undated.every(nonEmpty)
        ? (item.raw.undated as string[])
        : undefined;
      cases.push({
        id: id ?? (item.file ? path.basename(item.file, ".json") : "(unknown)"),
        kind,
        ...(item.file ? { file: item.file } : {}),
        status: v.ok ? "pass" : "refused",
        deterministic: v.ok,
        repeats: 0,
        ...(expFrom ? { expectFrom: expFrom } : {}),
        ...(undated?.length ? { undated } : {}),
        checks: [],
        errors: v.errors,
      });
    } else {
      cases.push(runReplayCase(item.raw, { repeat: repeats, file: item.file }));
    }
  }

  const passed = cases.filter((c) => c.status === "pass").length;
  const failed = cases.filter((c) => c.status === "fail").length;
  const refused = cases.filter((c) => c.status === "refused").length;
  const nondeterministic = cases.filter((c) => c.status === "nondeterministic").length;
  const bucket = (pred: (c: ReplayCaseResult) => boolean): ExpectFromBucket => {
    const xs = cases.filter(pred);
    return {
      total: xs.length,
      passed: xs.filter((c) => c.status === "pass").length,
      failed: xs.filter((c) => c.status !== "pass").length,
    };
  };
  const byExpectFrom = {
    whatHappened: bucket((c) => c.expectFrom === "what-happened"),
    toolAnswer: bucket((c) => c.expectFrom === "tool-answer"),
    none: bucket((c) => !c.expectFrom),
  };
  const result: ReplaySuiteResult = {
    format: REPLAY_RESULTS_FORMAT,
    ok: cases.length > 0 && failed === 0 && refused === 0 && nondeterministic === 0,
    total: cases.length,
    passed,
    failed,
    refused,
    nondeterministic,
    repeats,
    byExpectFrom,
    cases,
  };
  if (opts.baseline) result.diff = diffReplayResults(result, opts.baseline);
  return result;
}

export function formatReplaySuite(res: ReplaySuiteResult): string {
  const parts: string[] = [];
  if (res.byExpectFrom.whatHappened.total > 0) {
    parts.push(`${res.byExpectFrom.whatHappened.passed} of ${res.byExpectFrom.whatHappened.total} against what happened`);
  }
  if (res.byExpectFrom.toolAnswer.total > 0) {
    parts.push(`${res.byExpectFrom.toolAnswer.passed} of ${res.byExpectFrom.toolAnswer.total} unchanged`);
  }
  if (res.byExpectFrom.none.total > 0) {
    parts.push(`${res.byExpectFrom.none.passed} of ${res.byExpectFrom.none.total} unchecked`);
  }
  const lines = [
    `replay: ${res.total} case(s) — ${res.passed} pass, ${res.failed} fail, ${res.refused} refused, ${res.nondeterministic} nondeterministic (repeat=${res.repeats})${parts.length ? ` (${parts.join(", ")})` : ""}`,
  ];
  for (const c of res.cases) {
    const tag = c.expectFrom ? ` [${c.expectFrom}]` : "";
    const hash = c.answerHash ? ` [${c.answerHash.slice(0, 10)}]` : "";
    const sum = c.summary ? ` — ${c.summary}` : "";
    lines.push(`  ${c.status.toUpperCase().padEnd(16)} ${c.id} (${c.kind})${tag}${hash}${sum}`);
    if (c.undated?.length) {
      lines.push(`    undated: ${c.undated.join(", ")}`);
    }
    if (c.actual) {
      lines.push(`    actual (${c.actual.outcome}): ${c.actual.summary}`);
    }
    for (const ch of c.checks) {
      if (!ch.ok) lines.push(`    CHECK FAIL ${ch.name}: ${ch.detail}`);
    }
    for (const err of c.errors) {
      lines.push(`    ERROR: ${err}`);
    }
  }
  if (res.diff) {
    const changed = res.diff.filter((d) => d.status !== "unchanged");
    lines.push(`diff vs baseline: ${res.diff.length - changed.length} unchanged, ${changed.length} changed/added/removed`);
    for (const d of changed) {
      lines.push(`  ${d.status.toUpperCase()} ${d.id}: ${d.beforeSummary ?? "(none)"} -> ${d.afterSummary ?? "(none)"}`);
    }
  }
  return lines.join("\n");
}

/* ------------------------------------------------------------------------------------------ */
/* Read-only freezers (extract private redacted snapshots <= frozenAt from past records)      */

function redactValue(v: unknown): unknown {
  if (typeof v === "string") return redact(v);
  if (Array.isArray(v)) return v.map(redactValue);
  if (isObj(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = redactValue(val);
    return out;
  }
  return v;
}

export function formatFreezeStats(s: FreezeStats): string {
  const parts = [
    `dropped ${s.lateRows} late row(s)`,
    `${s.undatedRows} undated row(s)`,
    `${s.lateLessons} late lesson(s)`,
    `${s.lateClosedDoors} late closed door(s)`,
  ];
  if (s.undatedFiles.length) parts.push(`undated: ${s.undatedFiles.join(", ")}`);
  return parts.join(", ");
}

function readJsonlBefore(
  file: string,
  frozenAt: string,
  frozenMs: number,
): { rows: Array<Record<string, unknown>>; lateRows: number; undatedRows: number } {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    return { rows: [], lateRows: 0, undatedRows: 0 };
  }
  const rows: Array<Record<string, unknown>> = [];
  let lateRows = 0;
  let undatedRows = 0;
  for (const line of raw.split("\n")) {
    const s = line.trim();
    if (!s || s[0] !== "{" || s[s.length - 1] !== "}") continue;
    let o: unknown;
    try {
      o = JSON.parse(s);
    } catch {
      continue;
    }
    if (!isObj(o)) continue;
    if (typeof o.ts !== "string" || !o.ts.trim()) {
      undatedRows++;
      continue;
    }
    const ms = Date.parse(o.ts);
    if (!Number.isFinite(ms)) {
      undatedRows++;
      continue;
    }
    if (ms >= frozenMs || o.ts >= frozenAt) {
      lateRows++;
      continue;
    }
    rows.push(redactValue(o) as Record<string, unknown>);
  }
  return { rows, lateRows, undatedRows };
}

function sanitizeWsName(raw: string, used: Set<string>): string {
  const base = raw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "") || "ws";
  let name = base;
  let k = 2;
  while (used.has(name)) name = `${base}_${k++}`;
  used.add(name);
  return name;
}

export function freezeKnowFindCase(args: {
  id: string;
  frozenAt: string;
  roots: string[];
  recipesFile?: string;
  question: FindQuery;
  actual: ReplayActual;
  expectFrom?: ExpectFrom;
  expect?: KnowFindExpect;
  allowLater?: AllowLaterRule[];
  note?: string;
  onStats?: (stats: FreezeStats) => void;
}): KnowFindCase {
  const frozenMs = Date.parse(args.frozenAt);
  if (!Number.isFinite(frozenMs)) throw new Error(`invalid frozenAt: ${args.frozenAt}`);
  const stats: FreezeStats = { lateRows: 0, undatedRows: 0, lateLessons: 0, lateClosedDoors: 0, undatedFiles: [] };
  const disc = discoverFiles(args.roots);
  const byWs = new Map<string, { exp?: string; doors?: string; lessons?: string }>();
  const wsKey = (file: string) => {
    const parts = file.split(path.sep);
    const idx = parts.lastIndexOf(".loom-distro");
    if (idx >= 1) return parts.slice(0, idx).join(path.sep);
    return path.dirname(file);
  };
  for (const f of disc.exp) { const k = wsKey(f); byWs.set(k, { ...(byWs.get(k) ?? {}), exp: f }); }
  for (const f of disc.doors) { const k = wsKey(f); byWs.set(k, { ...(byWs.get(k) ?? {}), doors: f }); }
  for (const f of disc.lessons) { const k = wsKey(f); byWs.set(k, { ...(byWs.get(k) ?? {}), lessons: f }); }

  const usedNames = new Set<string>();
  const workspaces: KnowFindWorkspaceSnap[] = [];
  for (const [k, files] of [...byWs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const expRes = files.exp ? readJsonlBefore(files.exp, args.frozenAt, frozenMs) : { rows: [], lateRows: 0, undatedRows: 0 };
    const doorRes = files.doors ? readJsonlBefore(files.doors, args.frozenAt, frozenMs) : { rows: [], lateRows: 0, undatedRows: 0 };
    stats.lateRows += expRes.lateRows + doorRes.lateRows;
    stats.undatedRows += expRes.undatedRows + doorRes.undatedRows;
    let lessons: LessonsStore | undefined;
    let lessonsUndated = false;
    if (files.lessons) {
      try {
        const parsed = JSON.parse(fs.readFileSync(files.lessons, "utf-8")) as LessonsStore;
        if (checkLessons(parsed).ok) {
          const fl = filterLessonsBefore(redactValue(parsed) as LessonsStore, frozenMs);
          stats.lateLessons += fl.lateLessons;
          stats.lateClosedDoors += fl.lateClosedDoors;
          lessons = fl.store;
          if (!fl.hasDates) lessonsUndated = true;
        }
      } catch {
        // skip invalid lessons file
      }
    }
    if (!expRes.rows.length && !doorRes.rows.length && !lessons) continue;
    const name = sanitizeWsName(path.basename(k) || "ws", usedNames);
    if (lessonsUndated) stats.undatedFiles.push(`workspaces[${name}].lessons`);
    workspaces.push({
      name,
      ...(expRes.rows.length ? { experiments: expRes.rows } : {}),
      ...(doorRes.rows.length ? { closedDoors: doorRes.rows } : {}),
      ...(lessons ? { lessons } : {}),
    });
  }
  const recFiles = new Set(disc.recipes);
  if (args.recipesFile && fs.existsSync(args.recipesFile)) recFiles.add(path.resolve(args.recipesFile));
  const recipes: Array<Record<string, unknown>> = [];
  for (const f of [...recFiles].sort()) {
    const rr = readJsonlBefore(f, args.frozenAt, frozenMs);
    stats.lateRows += rr.lateRows;
    stats.undatedRows += rr.undatedRows;
    recipes.push(...rr.rows);
  }

  const c: KnowFindCase = {
    format: REPLAY_CASE_FORMAT,
    id: args.id,
    kind: "know_find",
    frozenAt: args.frozenAt,
    question: args.question,
    snapshot: { workspaces, ...(recipes.length ? { recipes } : {}) },
    actual: args.actual,
    ...(args.expectFrom ? { expectFrom: args.expectFrom } : {}),
    ...(args.expect ? { expect: args.expect } : {}),
    ...(args.allowLater?.length ? { allowLater: args.allowLater } : {}),
    ...(stats.undatedFiles.length ? { undated: [...stats.undatedFiles] } : {}),
    ...(args.note ? { note: args.note } : {}),
  };
  args.onStats?.(stats);
  const v = validateReplayCase(c);
  if (!v.ok) throw new Error(`frozen know_find case "${args.id}" is incomplete: ${v.errors.join("; ")}`);
  return c;
}

export function freezeDiscoverAssignCase(args: {
  id: string;
  frozenAt: string;
  modelPath: string;
  tablePath: string;
  tableLeftOut?: number;
  changesPath: string;
  lessonsPaths: string | string[];
  question: DiscoverAssignQuestion;
  actual: ReplayActual;
  expectFrom?: ExpectFrom;
  expect?: DiscoverAssignExpect;
  allowLater?: AllowLaterRule[];
  note?: string;
  onStats?: (stats: FreezeStats) => void;
}): DiscoverAssignCase {
  const frozenMs = Date.parse(args.frozenAt);
  if (!Number.isFinite(frozenMs)) throw new Error(`invalid frozenAt: ${args.frozenAt}`);
  const model = loadModel(args.modelPath);
  const tableCsv = fs.readFileSync(args.tablePath, "utf-8");
  const changes = loadChanges(args.changesPath);
  const fl = filterLessonsBefore(loadLessons(args.lessonsPaths), frozenMs);
  const undatedFiles: string[] = [];
  if (!hasAnyDate(model, frozenMs)) undatedFiles.push("model");
  if (!hasAnyDate(tableCsv, frozenMs)) undatedFiles.push("tableCsv");
  if (!hasAnyDate(changes, frozenMs)) undatedFiles.push("changes");
  if (!fl.hasDates) undatedFiles.push("lessons");
  const stats: FreezeStats = {
    lateRows: 0,
    undatedRows: 0,
    lateLessons: fl.lateLessons,
    lateClosedDoors: fl.lateClosedDoors,
    undatedFiles,
  };
  const c: DiscoverAssignCase = {
    format: REPLAY_CASE_FORMAT,
    id: args.id,
    kind: "discover_assign",
    frozenAt: args.frozenAt,
    question: args.question,
    snapshot: {
      model,
      tableCsv,
      ...(args.tableLeftOut !== undefined ? { tableLeftOut: args.tableLeftOut } : {}),
      changes,
      lessons: fl.store,
    },
    actual: args.actual,
    ...(args.expectFrom ? { expectFrom: args.expectFrom } : {}),
    ...(args.expect ? { expect: args.expect } : {}),
    ...(args.allowLater?.length ? { allowLater: args.allowLater } : {}),
    ...(undatedFiles.length ? { undated: undatedFiles } : {}),
    ...(args.note ? { note: args.note } : {}),
  };
  args.onStats?.(stats);
  const v = validateReplayCase(c);
  if (!v.ok) throw new Error(`frozen discover_assign case "${args.id}" is incomplete: ${v.errors.join("; ")}`);
  return c;
}

export function freezeDiscoverPlanCase(args: {
  id: string;
  frozenAt: string;
  experimentsPath: string;
  lessonsPaths?: string | string[];
  question: DiscoverPlanQuestion;
  actual: ReplayActual;
  expectFrom?: ExpectFrom;
  expect?: DiscoverPlanExpect;
  allowLater?: AllowLaterRule[];
  note?: string;
  onStats?: (stats: FreezeStats) => void;
}): DiscoverPlanCase {
  const frozenMs = Date.parse(args.frozenAt);
  if (!Number.isFinite(frozenMs)) throw new Error(`invalid frozenAt: ${args.frozenAt}`);
  const experiments = loadExperiments(args.experimentsPath);
  const fl = args.lessonsPaths ? filterLessonsBefore(loadLessons(args.lessonsPaths), frozenMs) : undefined;
  const undatedFiles: string[] = [];
  if (!hasAnyDate(experiments, frozenMs)) undatedFiles.push("experiments");
  if (fl && !fl.hasDates) undatedFiles.push("lessons");
  const stats: FreezeStats = {
    lateRows: 0,
    undatedRows: 0,
    lateLessons: fl?.lateLessons ?? 0,
    lateClosedDoors: fl?.lateClosedDoors ?? 0,
    undatedFiles,
  };
  const c: DiscoverPlanCase = {
    format: REPLAY_CASE_FORMAT,
    id: args.id,
    kind: "discover_plan",
    frozenAt: args.frozenAt,
    question: args.question,
    snapshot: {
      experiments,
      ...(fl ? { lessons: fl.store } : {}),
    },
    actual: args.actual,
    ...(args.expectFrom ? { expectFrom: args.expectFrom } : {}),
    ...(args.expect ? { expect: args.expect } : {}),
    ...(args.allowLater?.length ? { allowLater: args.allowLater } : {}),
    ...(undatedFiles.length ? { undated: undatedFiles } : {}),
    ...(args.note ? { note: args.note } : {}),
  };
  args.onStats?.(stats);
  const v = validateReplayCase(c);
  if (!v.ok) throw new Error(`frozen discover_plan case "${args.id}" is incomplete: ${v.errors.join("; ")}`);
  return c;
}
