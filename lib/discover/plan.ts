/** Shadow experiment planner (`loom.discover.plan.v1`): gated mid/s ranking, explore reserve, 1-in-10 check, plan comparison. */
import * as fs from "node:fs";
import type { EvidenceClass } from "./evidence.ts";
import type { DraftLesson, ForecastComparison, LessonsStore } from "./lessons.ts";

export const EXPERIMENTS_FORMAT_VERSION = "loom.discover.experiments.v1" as const;
export const PLAN_FORMAT_VERSION = "loom.discover.plan.v1" as const;
export const DEFAULT_EXPLORE_SHARE = 600 / 3600;
export const DEFAULT_LOSS_RATE = 160 / 290;
const CLASSES = new Set<EvidenceClass>(["proven", "conditional", "predicted", "unknown"]);
const ACTIONS = new Set(["drop", "hold", "go"]);
const r4 = (x: number) => Math.round(x * 1e4) / 1e4, sig6 = (x: number) => (x === 0 ? 0 : Number(x.toPrecision(6)));
const pick10 = (blk: number, seed: number) => { let h = (Math.imul(blk + 1, 0x9e3779b1) ^ Math.imul(seed | 0, 0x85ebca6b)) >>> 0; h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0; return ((h ^ (h >>> 12)) >>> 0) % 10; };
export interface CalibrationInfo { inside: number; total: number; source?: string; }
export interface ExperimentInput { id: string; seconds: number; includesLoss?: boolean; lossRate?: number; workload?: string; decision: string; forecast: { lo: number; mid: number; hi: number }; limits: { drop: number; go: number }; sets?: string[]; worthMs?: number; class: EvidenceClass; mechanism: "known" | "new"; defaultAction?: "drop" | "hold" | "go"; }
export interface ExperimentsFile { format: typeof EXPERIMENTS_FORMAT_VERSION; workload?: string; lossRate?: number; calibration?: CalibrationInfo; experiments: ExperimentInput[]; }
export interface PlannedExperiment { id: string; decision: string; mechanism: "known" | "new"; class: EvidenceClass; sets: string[]; forecast: { lo: number; mid: number; hi: number }; limits: { drop: number; go: number }; defaultAction?: "drop" | "hold" | "go"; rawSeconds: number; effectiveSeconds: number; worthMs: number; value: number; bucket: "explore" | "main" | "waiting"; randomCheck: boolean; reason: string; }
export interface PlanReport { format: typeof PLAN_FORMAT_VERSION; workload?: string; budgetSeconds: number; exploreShare: number; exploreBudgetSeconds: number; mainBudgetSeconds: number; usedExploreSeconds: number; unusedExploreSeconds: number; usedMainSeconds: number; unusedMainSeconds: number; lossRate: number; seed: number; calibration: CalibrationInfo | null; run: PlannedExperiment[]; waiting: PlannedExperiment[]; }
export interface PlanComparison { defaultBand: "drop" | "hold" | "go"; measuredBand: "drop" | "hold" | "go"; decisionChanged: boolean; bucket: PlannedExperiment["bucket"]; wasWaiting: boolean; wasRandomCheck: boolean; orderMissedWin: boolean; plannedValue: number; actualSeconds: number | null; actualValue: number | null; }

const readJson = (p: string) => JSON.parse(fs.readFileSync(p, "utf-8"));
export function loadExperiments(filePath: string): ExperimentsFile {
  const raw = readJson(filePath);
  if (!raw || typeof raw !== "object" || raw.format !== EXPERIMENTS_FORMAT_VERSION || !Array.isArray(raw.experiments)) throw new Error(`invalid experiments file (expected format "${EXPERIMENTS_FORMAT_VERSION}"): ${filePath}`);
  return raw as ExperimentsFile;
}
export function loadPlan(filePath: string): PlanReport {
  const raw = readJson(filePath);
  if (!raw || typeof raw !== "object" || raw.format !== PLAN_FORMAT_VERSION || !Array.isArray(raw.run) || !Array.isArray(raw.waiting)) throw new Error(`invalid plan file (expected format "${PLAN_FORMAT_VERSION}"): ${filePath}`);
  return raw as PlanReport;
}
export function calibrationFromLessons(store: LessonsStore): CalibrationInfo | null {
  let inside = 0, total = 0;
  for (const c of store.lessons.map((l) => l.comparison)) if (c && Number.isFinite(c.forecast.lo) && Number.isFinite(c.forecast.hi) && c.forecast.hi > c.forecast.lo + 1e-12) { total++; if (c.inRange) inside++; }
  return total > 0 ? { inside, total, source: "lessons" } : null;
}

export function planExperiments(file: ExperimentsFile, opts: { budget: number; explore?: number; seed?: number; lossRate?: number; lessons?: LessonsStore }): PlanReport {
  const budget = opts.budget, explore = opts.explore ?? DEFAULT_EXPLORE_SHARE, seed = opts.seed ?? 1, baseLoss = opts.lossRate ?? file.lossRate ?? DEFAULT_LOSS_RATE;
  if (!Number.isFinite(budget) || budget <= 0) throw new Error("budget must be a positive number of seconds");
  if (!Number.isFinite(explore) || explore < 0 || explore > 1) throw new Error("explore share must be in [0, 1]");
  if (!Number.isFinite(baseLoss) || baseLoss < 0 || baseLoss >= 1) throw new Error("lossRate must be in [0, 1)");
  if (!Number.isInteger(seed)) throw new Error("seed must be a finite integer");
  if (file.calibration && (!Number.isInteger(file.calibration.inside) || !Number.isInteger(file.calibration.total) || file.calibration.inside < 0 || file.calibration.inside > file.calibration.total)) throw new Error("calibration must have integer 0 <= inside <= total");
  if (file.format !== EXPERIMENTS_FORMAT_VERSION || !Array.isArray(file.experiments)) throw new Error(`expected format "${EXPERIMENTS_FORMAT_VERSION}"`);
  const ids = new Set<string>(), workloads = new Set<string>(file.workload ? [file.workload] : []), items: PlannedExperiment[] = [];
  for (const e of file.experiments) {
    if (!e?.id || typeof e.id !== "string" || ids.has(e.id)) throw new Error(`missing or duplicate experiment id "${String(e?.id)}"`);
    ids.add(e.id);
    if (typeof e.decision !== "string" || !e.decision.trim()) throw new Error(`${e.id}: decision must be a non-empty string`);
    if (e.workload) workloads.add(e.workload);
    if (workloads.size > 1) throw new Error(`experiments must share one workload (got: ${[...workloads].join(", ")})`);
    const lr = e.lossRate ?? baseLoss, { lo, mid, hi } = e.forecast ?? ({} as any), { drop, go } = e.limits ?? ({} as any);
    if (!Number.isFinite(e.seconds) || e.seconds <= 0 || !Number.isFinite(lr) || lr < 0 || lr >= 1) throw new Error(`${e.id}: seconds must be > 0 and lossRate in [0, 1)`);
    if (![lo, mid, hi].every(Number.isFinite) || lo > mid + 1e-12 || mid > hi + 1e-12) throw new Error(`${e.id}: forecast must satisfy lo <= mid <= hi`);
    if (![drop, go].every(Number.isFinite) || drop > go + 1e-12) throw new Error(`${e.id}: limits must satisfy drop <= go`);
    if (e.worthMs !== undefined && !Number.isFinite(e.worthMs)) throw new Error(`${e.id}: worthMs must be finite`);
    if (!CLASSES.has(e.class) || (e.mechanism !== "known" && e.mechanism !== "new") || (e.defaultAction !== undefined && !ACTIONS.has(e.defaultAction))) throw new Error(`${e.id}: invalid class, mechanism, or defaultAction`);
    const eff = e.includesLoss ? e.seconds : e.seconds / (1 - lr), sets = Array.isArray(e.sets) ? e.sets : [];
    const worth = e.worthMs !== undefined ? e.worthMs : (e.sets !== undefined && sets.length === 0 ? 0 : Math.max(0, mid));
    const zero = e.class === "proven" ? "value 0: already proven" : worth <= 0 ? (e.sets !== undefined && sets.length === 0 ? "value 0: no dependent search sets" : "value 0: non-positive worth") : hi < drop ? `value 0: high forecast ${hi.toFixed(3)} below drop limit ${drop.toFixed(3)} ms` : null;
    const value = zero ? 0 : worth / eff;
    const reason = zero ?? (lo >= go ? `above go ${go.toFixed(3)} ms (drop ${drop.toFixed(3)})` : mid < drop ? `mid below drop ${drop.toFixed(3)} ms; hi reaches ${hi.toFixed(3)}` : `limits drop ${drop.toFixed(3)} / go ${go.toFixed(3)} ms`);
    items.push({ id: e.id, decision: e.decision, mechanism: e.mechanism, class: e.class, sets, forecast: { lo, mid, hi }, limits: { drop, go }, ...(e.defaultAction ? { defaultAction: e.defaultAction } : {}), rawSeconds: r4(e.seconds), effectiveSeconds: r4(eff), worthMs: r4(worth), value: sig6(value), bucket: "waiting", randomCheck: false, reason });
  }
  items.sort((a, b) => b.value - a.value || a.effectiveSeconds - b.effectiveSeconds || a.id.localeCompare(b.id));
  const exploreBudget = budget * explore, mainBudget = budget - exploreBudget, runExp: PlannedExperiment[] = [], runMain: PlannedExperiment[] = [], chosen = new Set<string>();
  let usedExp = 0, usedMain = 0;
  for (const x of items) if (x.mechanism === "new" && x.value > 0 && usedExp + x.effectiveSeconds <= exploreBudget + 1e-9) { x.bucket = "explore"; runExp.push(x); usedExp += x.effectiveSeconds; chosen.add(x.id); }
  for (const x of items) if (!chosen.has(x.id) && x.value > 0 && usedMain + x.effectiveSeconds <= mainBudget + 1e-9) { x.bucket = "main"; runMain.push(x); usedMain += x.effectiveSeconds; chosen.add(x.id); }
  const waiting = items.filter((x) => !chosen.has(x.id));
  for (let blk = 0; blk < waiting.length; blk += 10) { const idx = pick10(blk / 10, seed); if (blk + idx < waiting.length) waiting[blk + idx].randomCheck = true; }
  const cal = (opts.lessons ? calibrationFromLessons(opts.lessons) : null) ?? file.calibration ?? null;
  return { format: PLAN_FORMAT_VERSION, ...(workloads.size === 1 ? { workload: [...workloads][0] } : {}), budgetSeconds: r4(budget), exploreShare: r4(explore), exploreBudgetSeconds: r4(exploreBudget), mainBudgetSeconds: r4(mainBudget), usedExploreSeconds: r4(usedExp), unusedExploreSeconds: r4(Math.max(0, exploreBudget - usedExp)), usedMainSeconds: r4(usedMain), unusedMainSeconds: r4(Math.max(0, mainBudget - usedMain)), lossRate: r4(baseLoss), seed, calibration: cal, run: [...runExp, ...runMain], waiting };
}

export function formatPlanReport(rep: PlanReport): string {
  const c = rep.calibration, calLine = c && c.total > 0 ? `forecast calibration: ${c.inside} of ${c.total} past ranged forecasts landed inside [lo, hi] (${Math.round((100 * c.inside) / c.total)}%)${c.source ? ` [${c.source}]` : ""}` : "forecast calibration: unknown (no past ranged forecasts supplied)";
  const expNote = rep.unusedExploreSeconds > 1e-6 ? ` (unused ${rep.unusedExploreSeconds.toFixed(1)}s kept reserved for new mechanisms; not moved to known)` : "";
  const out = [`discover plan (shadow only${rep.workload ? `, workload=${rep.workload}` : ""}): budget ${rep.budgetSeconds.toFixed(1)}s, explore ${(rep.exploreShare * 100).toFixed(1)}% (${rep.usedExploreSeconds.toFixed(1)}/${rep.exploreBudgetSeconds.toFixed(1)}s)${expNote}, main ${rep.usedMainSeconds.toFixed(1)}/${rep.mainBudgetSeconds.toFixed(1)}s, loss ${(rep.lossRate * 100).toFixed(1)}%, seed ${rep.seed}`, calLine, `RUN ORDER (${rep.run.length}):`];
  for (const [i, x] of rep.run.entries()) out.push(`  ${i + 1}. [${x.bucket}] ${x.id} (${x.mechanism}, ${x.class}) — ${x.effectiveSeconds.toFixed(1)}s eff (${x.rawSeconds.toFixed(1)}s raw), forecast ${x.forecast.lo.toFixed(3)}..${x.forecast.mid.toFixed(3)}..${x.forecast.hi.toFixed(3)} ms, value ${(x.value * 1e3).toFixed(2)}e-3 ms/s | ${x.decision} (${x.reason})`);
  out.push(`WAITING (${rep.waiting.length}):`);
  for (const x of rep.waiting) out.push(`  - ${x.randomCheck ? "[run anyway] " : ""}${x.id} (${x.mechanism}, ${x.class}) — ${x.effectiveSeconds.toFixed(1)}s eff, forecast ${x.forecast.lo.toFixed(3)}..${x.forecast.mid.toFixed(3)}..${x.forecast.hi.toFixed(3)} ms, value ${(x.value * 1e3).toFixed(2)}e-3 ms/s | ${x.reason}`);
  return out.join("\n");
}

export function draftLessonFromPlan(plan: PlanReport, expId: string, measured: number, opts: { actualSeconds?: number; source?: string; measuredOn?: string; holdsIf?: string[] } = {}): DraftLesson & { planCheck: PlanComparison } {
  const x = [...plan.run, ...plan.waiting].find((e) => e.id === expId);
  if (!x) throw new Error(`unknown experiment id "${expId}" in plan`);
  if (!Number.isFinite(measured)) throw new Error("measured value must be a finite number");
  if (opts.actualSeconds !== undefined && (!Number.isFinite(opts.actualSeconds) || opts.actualSeconds <= 0)) throw new Error("actualSeconds must be a positive number");
  const { lo, mid, hi } = x.forecast, share = Math.abs(mid) > 1e-12 ? measured / mid : null, inRange = lo - 1e-9 <= measured && measured <= hi + 1e-9;
  const verdict: ForecastComparison["verdict"] = (mid > 1e-9 && measured < -1e-9) || (mid < -1e-9 && measured > 1e-9) ? "sign flipped" : inRange ? "inside range" : measured < lo ? "below forecast range" : "above forecast range";
  const band = (v: number): "drop" | "hold" | "go" => (v < x.limits.drop ? "drop" : v >= x.limits.go ? "go" : "hold");
  const defaultBand = x.defaultAction ?? (x.class === "predicted" || x.class === "unknown" ? "drop" : band(mid)), measuredBand = band(measured), actS = opts.actualSeconds ?? null;
  const planCheck: PlanComparison = { defaultBand, measuredBand, decisionChanged: measuredBand !== defaultBand, bucket: x.bucket, wasWaiting: x.bucket === "waiting", wasRandomCheck: x.randomCheck, orderMissedWin: x.bucket === "waiting" && measured >= x.limits.drop, plannedValue: x.value, actualSeconds: actS, actualValue: actS ? sig6(measured / actS) : null };
  const comparison: ForecastComparison = { changeId: x.id, forecast: { lo, mid, hi, unit: "ms" }, measured: { value: measured, unit: "ms" }, share, inRange, verdict };
  return { status: "draft", needsReview: true, id: `draft-${x.id}`, source: opts.source ?? "unknown (fill in experiment receipt)", class: "unknown", measured_on: opts.measuredOn ?? "unknown", was: { kind: "complete", text: `planned forecast for ${x.id} (${x.decision}): ${lo.toFixed(3)}..${hi.toFixed(3)} (mid ${mid.toFixed(3)}) ms` }, now: `Measured ${measured.toFixed(3)} ms vs planned ${lo.toFixed(3)}..${hi.toFixed(3)} (mid ${mid.toFixed(3)}) ms: ${share === null ? "n/a" : `${(share * 100).toFixed(0)}% of mid`} (${verdict}); decision ${defaultBand} -> ${measuredBand}${planCheck.orderMissedWin ? " [waiting win missed by order]" : ""}.`, holds_if: opts.holdsIf?.length ? opts.holdsIf : ["unknown (person/overseer to state scope)"], concerns: ["plan", x.mechanism], comparison, planCheck };
}
