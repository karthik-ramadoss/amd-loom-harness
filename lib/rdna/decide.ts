/**
 * Pure R4 shadow decision (`decide`): evaluates repeat, bound, closed_door and family_review with no file I/O
 * or wall clock, so the same function runs live (via a thin shadow wrapper) and in historical replay.
 * Primary `decision` is the first firing rule in priority order; every firing rule is also recorded in `fired[]`.
 */

import * as os from "node:os";
import * as path from "node:path";
import { scriptsOf } from "../boxrun.ts";
import { heldNow, matchPriorAttempts, readClosedDoors, reopenReason, type ClosedDoor, type HeldNow } from "../closeddoors.ts";
import { sdkVersion } from "../conditions.ts";
import type { LoomConfig } from "../config.ts";
import { Ledger } from "../ledger.ts";
import { familyKeys, kernelStem, leverFamily, leverRows, roofFor, ruleState, stemsMatch, type LeverFamily, type RuleState } from "../levernotes.ts";
import { boundFor, opportunityMap, type LeverClass, type Opportunity } from "../opportunity.ts";
import { readState } from "../state.ts";
import { emitDecided, guardRdna, isRdnaShadow, readRdnaEvents, resolveTargetSet } from "./events.ts";
import { canonicalJson, hashArtifactFile, hashBytes, keysMatch, type IdentityKey } from "./identity.ts";

export const MIN_DECIDE_TIMEOUT_S = 300;
export const CONDITION_KEYS = ["champion", "sdk", "split", "cacheRegime", "acceptancePolicy", "target"] as const;
export type ConditionKey = (typeof CONDITION_KEYS)[number];
export type MeasureConditions = Partial<Record<ConditionKey, string>>;
export type FiredRule = "repeat" | "repeat_command" | "bound" | "closed_door" | "family_review";
export type DecisionKind = FiredRule | "allow" | "unknown";

export interface DecideProposal {
  runId?: string; cmd?: string; executionKey?: IdentityKey; commandKey?: string | null; unreadableScripts?: string[];
  lever?: string; leverClass?: LeverClass; target?: string; text?: string;
  knobs?: Record<string, string>; kernels?: string[]; families?: string[]; targetSet?: string[];
  conditions?: MeasureConditions;
}
export interface PriorRunRecord {
  runId: string; status: "running" | "succeeded" | "failed" | "cancelled";
  executionKey?: IdentityKey; commandKey?: string | null;
}
export interface BoundEvidence {
  id: string; roofPctBefore?: number; roofFrom?: string; opportunities?: Opportunity[]; conditions?: MeasureConditions;
}
export interface LeverOutcomeRecord {
  id: string; ts: string; lever: string; family?: string[]; text?: string;
  outcome: "kept" | "rejected" | "inconclusive" | "open";
}
export interface DoorWithConditions { door: ClosedDoor; conditions?: MeasureConditions }
export interface DecideKnown {
  priorRuns?: PriorRunRecord[]; bound?: BoundEvidence;
  bars?: { roofHeadroomPct?: number; e2eBoundPct?: number; familyRejects?: number; familyWindowH?: number };
  ruleState?: RuleState; concludedLevers?: LeverOutcomeRecord[];
  doors?: DoorWithConditions[]; heldNow?: HeldNow; workspace?: string;
}
export interface FiredRuleEntry { rule: FiredRule; reasons: string[]; evidenceIds: string[] }
export interface DecideResult {
  decision: DecisionKind; fired: FiredRuleEntry[];
  reasons: string[]; evidenceIds: string[]; assumptions: string[]; reopenWhen: string[];
}

/** Canonical digest of a command, its locally hashed scripts, and targetSet; null if empty or any script unreadable. */
export function commandRepeatKey(cmd: string, scriptHashes: Record<string, string | null>, targetSet?: string[]): string | null {
  const norm = cmd.trim().replace(/\s+/g, " ");
  if (!norm) return null;
  const scripts: Record<string, string> = {};
  for (const [k, v] of Object.entries(scriptHashes)) {
    if (typeof v !== "string" || !v) return null;
    scripts[k] = v;
  }
  return hashBytes(canonicalJson({ kind: "rdna.command_repeat.v1", targetSet: [...new Set(targetSet ?? [])].sort(), cmd: norm, scripts }));
}

const primaryKeys = (f: LeverFamily) => (f.stems.length ? f.stems.map((s) => `@${s}`) : f.prefix ? [`lever:${f.prefix}`] : []);
const keyMatch = (a: string, b: string) => a === b || (a.startsWith("@") && b.startsWith("@") && stemsMatch(a.slice(1), b.slice(1)));
const familyOf = (lever: string, text?: string, stored?: string[]): LeverFamily => {
  const keys = stored?.filter((k) => k.startsWith("@") || k.startsWith("lever:")) ?? [];
  return keys.length
    ? { stems: keys.filter((k) => k.startsWith("@")).map((k) => k.slice(1)), prefix: keys.find((k) => k.startsWith("lever:"))?.slice(6) ?? leverFamily(lever, text ?? "").prefix }
    : leverFamily(lever, text ?? "");
};
const uniq = (xs: string[]) => [...new Set(xs)];

function checkConditions(measured?: MeasureConditions, current?: MeasureConditions) {
  const missing: string[] = [], changed: string[] = [], assumptions: string[] = [], reopenWhen: string[] = [];
  for (const k of CONDITION_KEYS) {
    const m = measured?.[k]?.trim() || undefined, c = current?.[k]?.trim() || undefined;
    if (!m && !c) missing.push(`missing ${k} (measured and now)`);
    else if (!m) missing.push(`missing ${k} (when measured)`);
    else if (!c) missing.push(`missing ${k} (now)`);
    else if (m !== c) changed.push(`${k} changed (${m} -> ${c})`);
    else { assumptions.push(`${k}=${c}`); reopenWhen.push(`${k} != ${c}`); }
  }
  return { valid: !missing.length && !changed.length, missing, changed, issues: [...changed, ...missing], assumptions, reopenWhen };
}

/** Pure R4 decision: evaluates repeat, bound, closed_door and family_review with no file I/O or wall clock. */
export function decide(proposal: DecideProposal, known: DecideKnown, now: number): DecideResult {
  const fired: FiredRuleEntry[] = [];
  const unknownReasons: string[] = [], reopenNotes: string[] = [];
  const assumptions: string[] = [], reopenWhen: string[] = [], clearAssumptions: string[] = [], clearReopenWhen: string[] = [];

  // 1. Repeat (complete R3 executionKey) or repeat_command (fallback without executionKey).
  const eligible = (known.priorRuns ?? []).filter((r) => r.status === "running" || r.status === "succeeded");
  if (proposal.executionKey !== undefined) {
    if (proposal.executionKey.status === "complete") {
      const hits = eligible.filter((r) => r.executionKey && keysMatch(proposal.executionKey!, r.executionKey));
      if (hits.length) {
        fired.push({ rule: "repeat", reasons: [`identical execution key matches ${hits[0].status} run ${hits[0].runId}`], evidenceIds: hits.map((h) => h.runId) });
        assumptions.push("complete rdna.execution_key.v1 match");
        reopenWhen.push("artifact, launch, binding, toolchain, or workload changes");
      }
    } else unknownReasons.push(...(proposal.executionKey.unknownParts.length ? proposal.executionKey.unknownParts : ["key"]).map((p) => `missing executionKey.${p}`));
  } else if (typeof proposal.commandKey === "string" && proposal.commandKey) {
    const hits = eligible.filter((r) => !r.executionKey && r.commandKey === proposal.commandKey);
    if (hits.length) {
      fired.push({ rule: "repeat_command", reasons: [`identical command and script bytes match ${hits[0].status} run ${hits[0].runId} (no executionKey)`], evidenceIds: hits.map((h) => h.runId) });
      assumptions.push("same command, script bytes, and targetSet (no executionKey)");
      reopenWhen.push("command, named script bytes, or targetSet changes");
    }
  } else unknownReasons.push(proposal.unreadableScripts?.length ? `unreadable script(s): ${proposal.unreadableScripts.join(", ")}` : proposal.cmd ? "missing commandKey" : "missing executionKey and cmd");

  // 2. Bound: pre-run roof headroom or opportunity boundFor, dropped if any of the 6 conditions differs or is missing.
  const roofBar = known.bars?.roofHeadroomPct ?? 15, e2eBar = known.bars?.e2eBoundPct ?? 1;
  const roofPct = typeof known.bound?.roofPctBefore === "number" && Number.isFinite(known.bound.roofPctBefore) ? known.bound.roofPctBefore : undefined;
  const headroom = roofPct !== undefined ? Math.max(0, 100 - roofPct) : undefined;
  let e2e: number | undefined;
  if (known.bound?.opportunities?.length) { try { e2e = boundFor(known.bound.opportunities, proposal.leverClass ?? "kernel", proposal.target); } catch { e2e = undefined; } }
  if (headroom === undefined && e2e === undefined) {
    unknownReasons.push("missing figure: roofPctBefore");
  } else {
    const cond = checkConditions(known.bound?.conditions, proposal.conditions);
    if (!cond.valid) unknownReasons.push(...cond.issues.map((i) => `bound dropped: ${i}`));
    else {
      const reasons = [
        ...(headroom !== undefined && headroom < roofBar ? [`pre-run headroom ${headroom.toFixed(1)}% < ${roofBar}% bar (roof ${roofPct}%${known.bound?.roofFrom ? ` from ${known.bound.roofFrom}` : ""})`] : []),
        ...(e2e !== undefined && e2e < e2eBar ? [`opportunity bound ${e2e.toFixed(2)}% < ${e2eBar}% bar`] : []),
      ];
      if (reasons.length) { fired.push({ rule: "bound", reasons, evidenceIds: known.bound?.id ? [known.bound.id] : [] }); assumptions.push(...cond.assumptions); reopenWhen.push(...cond.reopenWhen); }
      else { clearAssumptions.push(...cond.assumptions); clearReopenWhen.push(...cond.reopenWhen); }
    }
  }

  // 3. Closed door: matchPriorAttempts + reopenReason + 6-key condition check.
  if (known.doors === undefined) unknownReasons.push("missing figure: closedDoors");
  else if (known.doors.length && (proposal.lever || proposal.text || proposal.kernels?.length || Object.keys(proposal.knobs ?? {}).length)) {
    const byDoor = new Map<ClosedDoor, DoorWithConditions>(known.doors.map((d) => [d.door, d]));
    const matches = matchPriorAttempts(known.doors.map((d) => d.door), { lever: proposal.lever, knobs: proposal.knobs, kernels: proposal.kernels, families: proposal.families, text: proposal.text }, { max: 5, workspace: known.workspace });
    const active: Array<{ id: string; reason: string; assumptions: string[]; reopenWhen: string[] }> = [];
    for (const m of matches) {
      const reopen = reopenReason(m.door, known.heldNow);
      const cond = checkConditions(byDoor.get(m.door)?.conditions, proposal.conditions);
      if (reopen || !cond.valid) {
        if (reopen) reopenNotes.push(`door ${m.door.trial} reopened: ${reopen}`);
        reopenNotes.push(...cond.changed.map((ch) => `door ${m.door.trial} reopened: ${ch}`));
        unknownReasons.push(...cond.missing.map((ms) => `door ${m.door.trial} dropped: ${ms}`));
      } else active.push({ id: m.door.trial, reason: `${m.door.trial}: ${m.why.join("; ")}`, assumptions: cond.assumptions, reopenWhen: cond.reopenWhen });
    }
    if (active.length) { fired.push({ rule: "closed_door", reasons: active.map((a) => a.reason), evidenceIds: active.map((a) => a.id) }); assumptions.push(...active[0].assumptions); reopenWhen.push(...active[0].reopenWhen); }
  }

  // 4. Family review (hint): N concluded rejects of the family within windowH before `now`, no keep between.
  const famN = known.bars?.familyRejects ?? 3, famH = known.bars?.familyWindowH ?? 24, famMs = famH * 3_600_000;
  if (!proposal.lever && !proposal.text && !proposal.families?.length) unknownReasons.push("missing figure: lever");
  else {
    const pKeys = primaryKeys(familyOf(proposal.lever ?? "", proposal.text, proposal.families));
    if (!pKeys.length) unknownReasons.push("missing figure: leverFamily");
    else if (known.concludedLevers !== undefined) {
      const seen = new Set<string>();
      const rows: Array<{ id: string; tsMs: number; keys: string[]; outcome: "kept" | "rejected" }> = [];
      for (const r of known.concludedLevers) {
        const tsMs = Date.parse(r.ts);
        if (!Number.isFinite(tsMs) || tsMs > now || (r.outcome !== "kept" && r.outcome !== "rejected")) continue;
        seen.add(r.id);
        rows.push({ id: r.id, tsMs, keys: familyKeys(familyOf(r.lever, r.text, r.family)), outcome: r.outcome });
      }
      for (const { door } of known.doors ?? []) {
        if (known.workspace && door.workspace === known.workspace) continue;
        const id = door.trial.replace(/^note:/, ""), tsMs = Date.parse(door.ts);
        if (seen.has(id) || !Number.isFinite(tsMs) || tsMs > now) continue;
        rows.push({ id: door.trial, tsMs, keys: familyKeys(familyOf(door.lever, door.result, door.familyKeys)), outcome: "rejected" });
      }
      rows.sort((a, b) => b.tsMs - a.tsMs);
      const hitReasons: string[] = [], hitIds: string[] = [];
      for (const pk of pKeys) {
        const rej: string[] = [];
        for (const r of rows) {
          if (!r.keys.some((rk) => keyMatch(pk, rk))) continue;
          if (now - r.tsMs > famMs || r.outcome === "kept") break;
          rej.push(r.id);
        }
        if (rej.length >= famN) { hitReasons.push(`${rej.length} concluded rejects in ${pk} within ${famH}h with no keep between`); hitIds.push(...rej); reopenWhen.push(`a kept lever in ${pk}`, `${famH}h without rejects in ${pk}`); }
      }
      if (hitReasons.length) { fired.push({ rule: "family_review", reasons: hitReasons, evidenceIds: uniq(hitIds) }); assumptions.push(`family window ${famH}h, threshold ${famN} rejects without intervening keep`); }
    } else if (known.ruleState !== undefined) {
      const hits = known.ruleState.hot.filter((h) => h.count >= famN && pKeys.some((pk) => keyMatch(pk, h.key)));
      if (hits.length) { fired.push({ rule: "family_review", reasons: hits.map((h) => `${h.count} rejects in ${h.key} within ${famH}h`), evidenceIds: uniq(hits.flatMap((h) => h.levers)) }); assumptions.push(`ruleState.hot (${famH}h, threshold ${famN})`); reopenWhen.push(...hits.map((h) => `a kept lever in ${h.key}`)); }
    } else unknownReasons.push("missing figure: concludedLevers");
  }

  if (fired.length) return { decision: fired[0].rule, fired, reasons: uniq([...fired.flatMap((f) => f.reasons), ...reopenNotes]), evidenceIds: uniq(fired.flatMap((f) => f.evidenceIds)), assumptions: uniq(assumptions), reopenWhen: uniq(reopenWhen) };
  if (unknownReasons.length) return { decision: "unknown", fired: [], reasons: uniq([...unknownReasons, ...reopenNotes]), evidenceIds: [], assumptions: [], reopenWhen: [] };
  return { decision: "allow", fired: [], reasons: uniq([...reopenNotes, "checked: no repeat, headroom above bar, no active closed door or family review"]), evidenceIds: known.bound?.id ? [known.bound.id] : [], assumptions: uniq(clearAssumptions), reopenWhen: uniq(clearReopenWhen) };
}

/* ------------------------------------------------------------------------------------------ */
/* thin shadow wrapper (file I/O stays here, never inside decide)                              */

function commandKeyFor(cmd: string, cwd: string, targetSet?: string[]): { commandKey: string | null; unreadableScripts: string[] } {
  const hashes: Record<string, string | null> = {};
  const unreadableScripts: string[] = [];
  for (const s of scriptsOf(cmd)) {
    const abs = s.startsWith("~/") ? path.join(os.homedir(), s.slice(2)) : path.resolve(cwd, s);
    try { hashes[s] = hashArtifactFile(abs); } catch { hashes[s] = null; unreadableScripts.push(s); }
  }
  return { commandKey: commandRepeatKey(cmd, hashes, targetSet), unreadableScripts };
}

function priorRunsFromEvents(stateDir: string, excludeRunId?: string): PriorRunRecord[] {
  const byId = new Map<string, PriorRunRecord>();
  for (const e of readRdnaEvents(stateDir).events) {
    if (!e.runId || e.runId === excludeRunId) continue;
    if (e.type === "decided" && e.commandKey) byId.set(e.runId, { runId: e.runId, status: "running", commandKey: e.commandKey });
    else if (e.type === "measured") {
      const r = byId.get(e.runId);
      if (r) r.status = e.exitCode === 0 ? "succeeded" : "failed";
    } else if (e.type === "cancelled") {
      const r = byId.get(e.runId);
      if (r) r.status = "cancelled";
    }
  }
  return [...byId.values()];
}

/** Gather `known` from workspace files, call pure `decide`, and emit shadow `decided` for runs asking >= 5 min. */
export function rdnaDecideJob(
  cfg: LoomConfig,
  evStateDir: string,
  p: { runId: string; cmd: string; cwd?: string; timeoutS?: number; lever?: string; box?: string; device?: string; locked?: boolean; now?: number },
): DecideResult | undefined {
  return guardRdna(evStateDir, () => {
    if (!isRdnaShadow(evStateDir) || typeof p.timeoutS !== "number" || p.timeoutS < MIN_DECIDE_TIMEOUT_S) return undefined;
    const now = p.now ?? Date.now();
    const targetSet = resolveTargetSet(evStateDir, p.box, p.device, p.locked);
    const { commandKey, unreadableScripts } = commandKeyFor(p.cmd, p.cwd ?? cfg.workspace, targetSet);
    const ledger = new Ledger(cfg.ledgerPath);
    const champ = readState(cfg.stateDir).champion?.label;
    const sdk = cfg.venv ? sdkVersion(cfg.venv) : undefined;
    const target = targetSet?.length ? targetSet.join("+") : undefined;
    const curConds: MeasureConditions = { ...(champ ? { champion: champ } : {}), ...(sdk ? { sdk } : {}), ...(target ? { target } : {}) };
    const f = p.lever ? leverFamily(p.lever) : undefined;
    const roof = f ? roofFor(ledger, f.stems.length ? f : { stems: kernelStem(p.lever!) ? [kernelStem(p.lever!)!] : [], prefix: f.prefix }, champ) : undefined;
    const opportunities = opportunityMap(cfg, ledger);
    const bound: BoundEvidence | undefined = roof || opportunities.length ? { id: roof?.from ?? "opportunity-map", roofPctBefore: roof?.pct, roofFrom: roof?.from, opportunities } : undefined;
    const doors: DoorWithConditions[] = readClosedDoors(cfg).map((door) => ({ door, conditions: door.held?.sdk ? { sdk: door.held.sdk } : undefined }));
    const concludedLevers: LeverOutcomeRecord[] = leverRows(ledger).map((e) => ({ id: e.id, ts: e.ts, lever: e.lever!, family: e.family, text: e.reason, outcome: e.outcome ?? "open" }));
    const res = decide(
      { runId: p.runId, cmd: p.cmd, commandKey, unreadableScripts, lever: p.lever, targetSet, conditions: curConds },
      {
        priorRuns: priorRunsFromEvents(evStateDir, p.runId),
        bound,
        bars: { roofHeadroomPct: cfg.leverRules.roofHeadroomPct, e2eBoundPct: cfg.noiseFloorPct, familyRejects: cfg.leverRules.familyRejects, familyWindowH: cfg.leverRules.familyWindowH },
        ruleState: ruleState(cfg, ledger, now),
        concludedLevers,
        doors,
        heldNow: heldNow(cfg),
        workspace: path.basename(cfg.workspace),
      },
      now,
    );
    emitDecided(evStateDir, { runId: p.runId, decision: res.decision, fired: res.fired, reasons: res.reasons, evidenceIds: res.evidenceIds, assumptions: res.assumptions, reopenWhen: res.reopenWhen, timeoutS: p.timeoutS, ...(commandKey ? { commandKey } : {}) });
    return res;
  });
}
