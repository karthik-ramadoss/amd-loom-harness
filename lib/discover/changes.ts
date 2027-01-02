/** Change format (`loom.discover.changes.v1`), checker, condition/interaction resolution, and DAG replay evaluation. */
import * as fs from "node:fs";
import { type AnswerSteps, type AssumptionKind, type Candidate, type CandidateEffect, type ChangeCondition, type ChangeVariant, type EvidenceClass, type Workload, workloadDiffs } from "./evidence.ts";
import { type ExecutionModel, type Quantity, type StepTable, isColumnRef, unitScale } from "./model.ts";
import { type EdgeRef, type GraphData, type ReplayResult, analyzeGraph, replay } from "./replay.ts";
import { type ResourceDeficit, type ResourceUse, type SharedResource, evalShared } from "./share.ts";

export const CHANGES_FORMAT_VERSION = "loom.discover.changes.v1" as const;
export type EffectKind = "time" | "bytes" | "memory" | "steps";
export interface WhenClause { allOf?: string[]; noneOf?: string[]; }
export interface StepFilter { text?: string; rows?: number[]; minRows?: number; maxRows?: number; }
export interface ForecastRange { lo: number; mid: number; hi: number; unit: string; source: string; }
export interface BoundAssumption { id: string; kind: AssumptionKind; on: string[]; source?: string; class?: EvidenceClass; }
export interface BoundSpec { value: number; unit: string; class: EvidenceClass; source: string; assumptions?: BoundAssumption[]; }
export interface Effect { kind: EffectKind; target: string; forecast: ForecastRange; atMost?: BoundSpec; atLeastCost?: BoundSpec; when?: WhenClause; where?: StepFilter; requiresCondition?: string; }
export interface ChangeCond extends ChangeCondition { id: string; satisfiedBy?: string[]; violatedBy?: string[]; unmetByDefault?: boolean; }
export interface Change {
  id: string; text: string; optional: boolean; needs: string[]; excludes: string[]; touches: string[];
  effects: Effect[]; unknownEffects?: string[]; workload?: Workload; source: string; uses?: ResourceUse[];
  breaks?: Array<{ kind: AssumptionKind; on: string[] }>; dropEdges?: Array<string | EdgeRef>;
  conditions?: ChangeCond[]; enablesConditions?: string[]; variants?: ChangeVariant[];
  /** Changes whose time saving on the same part this one's comes on top of. Unsaid, the two count as the same saving. */
  addsTo?: string[];
}
export interface JointLimit { id?: string; changes: string[]; target: string; kind: "time" | "bytes" | "steps"; atMost: BoundSpec; }
export interface ChangesFile { format: typeof CHANGES_FORMAT_VERSION; workload: Workload; resources?: SharedResource[]; changes: Change[]; jointLimits?: JointLimit[]; }
export interface ActiveCond { change: string; id: string; text: string; class: EvidenceClass; status: "active" | "violated" | "unmet"; }
export interface ModelCtx {
  model: ExecutionModel; table: StepTable; workload: Workload; baseDurs: Float64Array[]; nodeIdx: Map<string, number>;
  groupNodes: Map<string, string[]>; topoOrder: string[]; graph: GraphData; sinks: number[]; endBuf: Float64Array[];
  baseReplay: ReplayResult; baseTotalUs: number; totalTokens: number; baseFreeBytes: Record<string, number>;
}
export interface SetEvalResult {
  feasible: boolean; reason?: string; gainPct: number; stepMs: number; tokensPerSec: number; totalUs: number;
  replay?: ReplayResult; nodeTimes?: Record<string, number[]>; stepShares?: Float64Array;
  freeBytes: Record<string, number>; activeConditions: ActiveCond[]; resourceDeficits?: ResourceDeficit[]; usesPredictedK: boolean;
}

export const loadChanges = (file: string): ChangesFile => JSON.parse(fs.readFileSync(file, "utf-8")) as ChangesFile;
export const isShareUnit = (u: string): boolean => u === "share" || u === "ratio";
export const effScale = (k: EffectKind, u: string): number => k === "time" ? (unitScale("time", u) ?? NaN) : k === "bytes" || k === "memory" ? (unitScale("bytes", u) ?? NaN) : isShareUnit(u) ? 1 : (unitScale("tokens", u) ?? NaN);
export const forecastVal = (e: Effect, q: "lo" | "mid" | "hi"): number => e.kind === "steps" && isShareUnit(e.forecast.unit) ? (q === "mid" ? e.forecast.mid : q === "lo" ? Math.max(e.forecast.lo, e.forecast.hi) : Math.min(e.forecast.lo, e.forecast.hi)) : e.forecast[q] * effScale(e.kind, e.forecast.unit);
export const stepMatches = (t: StepTable, s: number, w?: StepFilter, tgt?: string): boolean =>
  (!tgt || tgt === "*" || t.text[s] === tgt) && (!w || ((w.text === undefined || t.text[s] === w.text) && (!w.rows || w.rows.includes(t.rows[s])) && (w.minRows === undefined || t.rows[s] >= w.minRows) && (w.maxRows === undefined || t.rows[s] <= w.maxRows)));

export function modelWorkload(model: ExecutionModel, table: StepTable): Workload {
  let ans: AnswerSteps = null;
  if (table.text?.length === table.steps) {
    const m = new Map<string, number>(); let ok = true;
    for (let s = 0; s < table.steps; s++) { const l = table.text[s]?.trim(); if (!l) { ok = false; break; } m.set(l, (m.get(l) ?? 0) + 1); }
    if (ok && m.size) ans = [...m.values()].sort((a, b) => a - b);
  }
  const w = model.workload;
  return { name: w.name, chats: w.chats, answerSteps: ans, package: `${model.package.name}@${model.package.hash}`, contextLength: Array.isArray(w.promptLengths) ? w.promptLengths.join(",") : String(w.promptLengths), sampling: typeof w.sampling === "string" ? w.sampling : JSON.stringify(w.sampling) };
}

export function prepModel(model: ExecutionModel, table: StepTable): ModelCtx {
  const N = model.nodes.length, S = table.steps, baseDurs: Float64Array[] = new Array(N), nodeIdx = new Map<string, number>(), groupNodes = new Map<string, string[]>();
  for (let i = 0; i < N; i++) {
    const n = model.nodes[i], sc = unitScale("time", n.time.unit)!, col = isColumnRef(n.time) ? table.columns[n.time.column] : null, val = isColumnRef(n.time) ? 0 : (n.time as Quantity).value! * sc;
    const arr = new Float64Array(S); for (let s = 0; s < S; s++) arr[s] = col ? col[s] * sc : val;
    baseDurs[i] = arr; nodeIdx.set(n.id, i); (groupNodes.get(n.group) ?? groupNodes.set(n.group, []).get(n.group)!).push(n.id);
  }
  const g = analyzeGraph(model.nodes, (model.edges ?? []).filter((e) => !e.profilerOnly), true);
  if (!g.order) throw new Error("model graph contains a cycle");
  const baseReplay = replay(model, table); let baseTotalUs = 0, totalTokens = 0;
  for (let s = 0; s < S; s++) { baseTotalUs += baseReplay.perStepUs[s]; totalTokens += table.accepted[s]; }
  const baseFreeBytes = Object.fromEntries(Object.entries(baseReplay.memory.byDevice).map(([d, m]) => [d, m.freeBytes]));
  const sinks: number[] = []; for (let u = 0; u < N; u++) if (!g.succs[u].length) sinks.push(u);
  const endBuf = Array.from({ length: N }, () => new Float64Array(S));
  return { model, table, workload: modelWorkload(model, table), baseDurs, nodeIdx, groupNodes, topoOrder: g.order.map((i) => model.nodes[i].id), graph: g, sinks, endBuf, baseReplay, baseTotalUs, totalTokens, baseFreeBytes };
}
export function fastPerStepUs(ctx: ModelCtx, durs: ArrayLike<number>[] = ctx.baseDurs): Float64Array {
  const { order, preds } = ctx.graph, N = order!.length, S = ctx.table.steps, end = ctx.endBuf;
  for (let oi = 0; oi < N; oi++) {
    const u = order![oi], ps = preds[u], k = ps.length, eu = end[u], du = durs[u];
    if (k === 0) for (let s = 0; s < S; s++) eu[s] = du[s];
    else if (k === 1) { const e0 = end[ps[0]]; for (let s = 0; s < S; s++) eu[s] = e0[s] + du[s]; }
    else if (k === 2) { const e0 = end[ps[0]], e1 = end[ps[1]]; for (let s = 0; s < S; s++) { const a = e0[s], b = e1[s]; eu[s] = (a > b ? a : b) + du[s]; } }
    else { const e0 = end[ps[0]]; for (let s = 0; s < S; s++) eu[s] = e0[s]; for (let j = 1; j < k; j++) { const ej = end[ps[j]]; for (let s = 0; s < S; s++) if (ej[s] > eu[s]) eu[s] = ej[s]; } for (let s = 0; s < S; s++) eu[s] += du[s]; }
  }
  const out = new Float64Array(S);
  if (ctx.sinks.length === 1) out.set(end[ctx.sinks[0]]);
  else for (const u of ctx.sinks) { const eu = end[u]; for (let s = 0; s < S; s++) if (eu[s] > out[s]) out[s] = eu[s]; }
  return out;
}

export const resolveTargets = (ctx: ModelCtx, target: string): string[] => ctx.nodeIdx.has(target) ? [target] : (ctx.groupNodes.get(target) ?? []);
/** A traffic effect on a part where the change states neither bus traffic (`uses`) nor a time saving: no modelled resource
 * carries it, so what it gives is unknown, not zero. */
export const notModelled = (ctx: ModelCtx, file: ChangesFile, c: Change, e: Effect): boolean => {
  const at = resolveTargets(ctx, e.target);
  return e.kind === "bytes" && !!(e.forecast.lo || e.forecast.mid || e.forecast.hi) && (!at.length || !at.every((nid) => c.effects.some((x) => x.kind === "time" && resolveTargets(ctx, x.target).includes(nid))
    || (c.uses ?? []).some((u) => u.node === nid && (file.resources ?? []).some((r) => r.id === u.resource && r.kind === "bus" && (r.rate ?? 0) > 0))));
};
export const toCandidate = (c: Change): Candidate => {
  const eff = new Set<CandidateEffect>(c.effects.map((e) => (e.kind === "steps" ? "tokens" : e.kind)));
  const bm: Partial<Record<AssumptionKind, CandidateEffect>> = { reads: "reads-elsewhere", "order-kept": "order", "placement-kept": "placement", "tokens-kept": "tokens", "overlap-free": "neighbors" };
  for (const b of c.breaks ?? []) if (bm[b.kind]) eff.add(bm[b.kind]!);
  if (c.dropEdges?.length) eff.add("order");
  if (c.uses?.length) { eff.add("neighbors"); if (c.uses.some((u) => u.amount < 0)) eff.add("reads-elsewhere"); }
  return { id: c.id, touches: [...new Set([...c.touches, ...c.effects.map((e) => e.target), ...(c.uses?.map((u) => u.node) ?? [])])], effects: [...eff], beside: c.uses?.map((u) => u.node), unknownEffects: c.unknownEffects };
};

export function checkChanges(model: ExecutionModel, table: StepTable, file: ChangesFile) {
  const errors: string[] = [], contradictions: string[] = [], mw = modelWorkload(model, table);
  const workloadMismatch = file?.workload ? workloadDiffs(mw, file.workload) : ["missing workload"];
  if (!file || file.format !== CHANGES_FORMAT_VERSION) errors.push(`expected format "${CHANGES_FORMAT_VERSION}"`);
  const ids = new Set<string>(), resIds = new Set((file?.resources ?? []).map((r) => r.id));
  for (const c of file?.changes ?? []) {
    if (!c.id || ids.has(c.id)) errors.push(`invalid or duplicate change id "${c.id}"`); else ids.add(c.id);
    if (c.workload) workloadMismatch.push(...workloadDiffs(mw, c.workload).map((d) => `${c.id}: ${d}`));
    for (const u of c.uses ?? []) if (!resIds.has(u.resource)) errors.push(`change "${c.id}" uses unknown resource "${u.resource}"`);
    for (const e of c.effects) {
      if (!Number.isFinite(effScale(e.kind, e.forecast.unit))) errors.push(`change "${c.id}" invalid unit "${e.forecast.unit}" for ${e.kind}`);
      const lo = forecastVal(e, "lo"), mid = forecastVal(e, "mid"), hi = forecastVal(e, "hi");
      if (e.atMost) { const am = e.atMost.value * effScale(e.kind, e.atMost.unit); if (e.kind === "steps" && isShareUnit(e.atMost.unit) ? hi < am - 1e-9 : hi > am + 1e-9) contradictions.push(`${c.id}.${e.target}: forecast.hi exceeds atMost`); }
      if (e.atLeastCost && e.kind !== "steps") { const al = e.atLeastCost.value * effScale(e.kind, e.atLeastCost.unit); if (Math.max(0, -hi) < al - 1e-9 || Math.max(0, -mid) < al - 1e-9) contradictions.push(`${c.id}.${e.target}: atLeastCost exceeds forecast cost`); }
      if (!(Math.min(lo, hi) - 1e-9 <= mid && mid <= Math.max(lo, hi) + 1e-9)) errors.push(`change "${c.id}" mid outside lo..hi`);
    }
  }
  for (const c of file?.changes ?? []) {
    const refs = [...c.needs, ...c.excludes, ...(c.addsTo ?? []), ...c.effects.flatMap((e) => [...(e.when?.allOf ?? []), ...(e.when?.noneOf ?? [])]), ...(c.conditions ?? []).flatMap((cd) => [...(cd.violatedBy ?? []), ...(cd.satisfiedBy ?? [])])];
    for (const ref of refs) if (!ids.has(ref)) errors.push(`change "${c.id}" references unknown id "${ref}"`);
  }
  return { ok: errors.length === 0 && workloadMismatch.length === 0, errors, workloadMismatch, contradictions };
}

const nm = (a: string, b: string) => a === "*" || b === "*" || a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
/** x says how it goes with y: excludes it, has an effect that depends on it, or a condition it meets or violates. */
const names = (x: Change, y: Change) => x.excludes.includes(y.id)
  || x.effects.some((e) => e.when?.allOf?.includes(y.id) || e.when?.noneOf?.includes(y.id))
  || (x.conditions ?? []).some((cd) => cd.violatedBy?.includes(y.id) || cd.satisfiedBy?.includes(y.id) || !!y.enablesConditions?.includes(cd.id));
/** Two changes that save time on one part without saying that they add up (`addsTo`, `names`, `needs`) may be claiming the
 * same saving: there only the most that changes saying so save together is counted, and the pair is an unknown condition. */
function countOverlaps(ctx: ModelCtx, claims: Map<string, Map<Change, Float64Array>>, timeDelta: Record<string, Float64Array>, out: ActiveCond[]) {
  const flagged = new Map<string, { a: string; b: string; parts: Set<string> }>();
  for (const [nid, by] of claims) {
    const says = (a: Change, b: Change) => !!a.addsTo?.includes(b.id) || a.needs.includes(b.id) || names(a, b), addUp = (a: Change, b: Change) => says(a, b) || says(b, a);
    const cs = [...by.keys()], open = cs.flatMap((a, i) => cs.slice(i + 1).filter((b) => !addUp(a, b)).map((b) => [a, b]));
    if (!open.length) continue;
    for (let s = 0; s < ctx.table.steps; s++) {
      const desc = cs.filter((c) => by.get(c)![s] > 0).sort((a, b) => by.get(b)![s] - by.get(a)![s]);
      let total = 0, most = 0;
      for (const first of desc) {
        const set = [first]; for (const c of desc) if (c !== first && set.every((x) => addUp(x, c))) set.push(c);
        total += by.get(first)![s]; most = Math.max(most, set.reduce((sum, c) => sum + by.get(c)![s], 0));
      }
      timeDelta[nid][s] -= total - most;
      for (const [a, b] of open) if (by.get(a)![s] > 0 && by.get(b)![s] > 0) (flagged.get(`${a.id}:${b.id}`) ?? flagged.set(`${a.id}:${b.id}`, { a: a.id, b: b.id, parts: new Set() }).get(`${a.id}:${b.id}`)!).parts.add(nid);
    }
  }
  for (const [pair, f] of flagged) out.push({ change: f.a, id: `overlap:${pair}`, text: `not stated that ${f.a} and ${f.b} add up on ${[...f.parts].join(", ")}: their saving there is counted once`, class: "unknown", status: "active" });
}
function addWindowConds(ctx: ModelCtx, file: ChangesFile, chosen: Change[], selected: Set<string>, out: ActiveCond[]) {
  const bus = new Set((file.resources ?? []).filter((r) => r.kind === "bus").map((r) => r.id));
  if (!bus.size) return;
  const wins = chosen.map((c) => ({ c, nodes: new Set((c.uses ?? []).filter((u) => bus.has(u.resource) && u.amount > 0).map((u) => u.node)) })).filter((w) => w.nodes.size);
  if (!wins.length) return;
  const edgeHit = (ref: string | EdgeRef, nid: string) => typeof ref === "string"
    ? (ref.includes("->") ? ref.split("->").includes(nid) : (ctx.model.edges ?? []).some((e) => e.id === ref && (e.from === nid || e.to === nid)))
    : (ref.from === nid || ref.to === nid);
  const alters = (b: Change, nid: string) => {
    const nd = ctx.model.nodes[ctx.nodeIdx.get(nid)!];
    return b.effects.some((e) => e.kind === "time" && (e.forecast.lo || e.forecast.mid || e.forecast.hi) && (!e.when?.allOf || e.when.allOf.every((id) => selected.has(id))) && (!e.when?.noneOf || e.when.noneOf.every((id) => !selected.has(id))) && resolveTargets(ctx, e.target).includes(nid))
      || (b.dropEdges ?? []).some((r) => edgeHit(r, nid))
      || (b.breaks ?? []).some((bk) => (bk.kind === "time-kept" || bk.kind === "order-kept") && bk.on.some((x) => nm(x, nid) || (nd && (nm(x, nd.group) || nm(x, nd.device))) || (bk.kind === "order-kept" && edgeHit(x, nid))));
  };
  const seen = new Set<string>();
  for (const { c: a, nodes } of wins) for (const b of chosen) {
    const pair = a.id < b.id ? `${a.id}\0${b.id}` : `${b.id}\0${a.id}`;
    if (b.id === a.id || seen.has(pair) || names(a, b) || names(b, a)) continue;
    if ([...nodes].some((nid) => alters(b, nid))) { seen.add(pair); out.push({ change: a.id, id: `window:${a.id}:${b.id}`, text: `not stated how ${a.id} and ${b.id} go together`, class: "unknown", status: "active" }); }
  }
}

export function evalSet(ctx: ModelCtx, file: ChangesFile, selected: Set<string>, q: "lo" | "mid" | "hi", opts?: { without?: Set<string>; overridesQ?: Record<string, "lo" | "mid" | "hi">; fast?: boolean }): SetEvalResult {
  const without = opts?.without ?? new Set<string>(), S = ctx.table.steps;
  const fail = (reason: string, activeConditions: ActiveCond[] = [], freeBytes = { ...ctx.baseFreeBytes }, resourceDeficits?: ResourceDeficit[]): SetEvalResult =>
    ({ feasible: false, reason, gainPct: -Infinity, stepMs: Infinity, tokensPerSec: 0, totalUs: Infinity, freeBytes, activeConditions, resourceDeficits, usesPredictedK: false });
  for (const c of file.changes) {
    if (!c.optional && !selected.has(c.id)) return fail(`missing mandatory change ${c.id}`);
    if (!selected.has(c.id)) continue;
    for (const r of c.needs) if (!selected.has(r)) return fail(`${c.id} needs ${r}`);
    for (const x of c.excludes) if (selected.has(x)) return fail(`${c.id} excludes ${x}`);
  }
  const chosen = file.changes.filter((c) => selected.has(c.id)), enabledConds = new Set<string>(without);
  for (const c of chosen) for (const cid of c.enablesConditions ?? []) enabledConds.add(cid);
  const activeConditions: ActiveCond[] = [], condStatus = new Map<string, ActiveCond["status"]>(), blocked = new Set<string>();
  for (const c of chosen) for (const cd of c.conditions ?? []) {
    const st: ActiveCond["status"] = without.has(cd.id) ? "active" : cd.violatedBy?.some((v) => selected.has(v)) ? "violated" : cd.unmetByDefault && !enabledConds.has(cd.id) && !cd.satisfiedBy?.some((v) => selected.has(v)) ? "unmet" : "active";
    condStatus.set(`${c.id}\0${cd.id}`, st); activeConditions.push({ change: c.id, id: cd.id, text: cd.text, class: cd.class ?? "unknown", status: st });
    if (st === "violated") blocked.add(c.id);
  }
  addWindowConds(ctx, file, chosen, selected, activeConditions);
  // Removing a synchronization must name what it breaks, as an order drop does; the result is then conditional on it.
  for (const c of chosen) for (const r of c.dropEdges ?? []) if (typeof r !== "string" && r.kind === "sync") {
    const edge = `${r.from}->${r.to}`, ids = (ctx.model.edges ?? []).filter((e) => e.kind === "sync" && e.from === r.from && e.to === r.to).map((e) => e.id);
    if (!(c.breaks ?? []).some((b) => b.kind === "order-kept" && b.on.some((x) => x === edge || ids.includes(x)))) throw new Error(`cannot drop sync edge ${edge}: "${c.id}" must list order-kept on that edge in breaks`);
    activeConditions.push({ change: c.id, id: `sync:${edge}`, text: `${c.id} removes the synchronization ${edge}: holds only if order-kept there can be broken`, class: "conditional", status: "active" });
  }
  const effOk = (c: Change, e: Effect, val: number) =>
    (!e.when?.allOf || e.when.allOf.every((id) => selected.has(id))) && (!e.when?.noneOf || e.when.noneOf.every((id) => !selected.has(id)))
    && (!e.requiresCondition || condStatus.get(`${c.id}\0${e.requiresCondition}`) === "active" || enabledConds.has(e.requiresCondition))
    && !(blocked.has(c.id) && (e.kind === "steps" ? (isShareUnit(e.forecast.unit) ? val < 1 : val > 0) : val > 0));
  const sh = evalShared(file.resources ?? [], chosen.flatMap((c) => c.uses ?? []), ctx.topoOrder, q);
  if (!sh.feasible) return fail(`resource over capacity: ${sh.deficits[0].resource}`, activeConditions, { ...ctx.baseFreeBytes }, sh.deficits);
  const timeDelta: Record<string, Float64Array> = {}, freeBytes = { ...ctx.baseFreeBytes }, dropEdges = chosen.flatMap((c) => c.dropEdges ?? []);
  const stepMult = new Float64Array(S).fill(1), stepTokDelta = new Float64Array(S), claims = new Map<string, Map<Change, Float64Array>>();
  for (const c of chosen) {
    const cq = opts?.overridesQ?.[c.id] ?? q;
    for (const e of c.effects) {
      const val = forecastVal(e, cq); if (!effOk(c, e, val)) continue;
      if (e.kind === "memory") { if (freeBytes[e.target] !== undefined) freeBytes[e.target] += val; }
      else if (e.kind === "time") {
        const tgts = resolveTargets(ctx, e.target);
        for (let s = 0; s < S; s++) if (stepMatches(ctx.table, s, e.where)) {
          let sum = 0; for (const nid of tgts) sum += ctx.baseDurs[ctx.nodeIdx.get(nid)!][s];
          for (const nid of tgts) {
            const share = tgts.length === 1 ? 1 : sum > 0 ? ctx.baseDurs[ctx.nodeIdx.get(nid)!][s] / sum : 1 / tgts.length; (timeDelta[nid] ??= new Float64Array(S))[s] += val * share;
            if (val * share > 0) { const by = claims.get(nid) ?? claims.set(nid, new Map()).get(nid)!; (by.get(c) ?? by.set(c, new Float64Array(S)).get(c)!)[s] += val * share; }
          }
        }
      } else if (e.kind === "bytes" && notModelled(ctx, file, c, e)) {
        activeConditions.push({ change: c.id, id: `bytes:${c.id}:${e.target}`, text: `traffic of ${c.id} on ${e.target} is not modelled (no modelled resource carries it): its gain is unknown`, class: "unknown", status: "active" });
      } else if (e.kind === "steps") {
        for (let s = 0; s < S; s++) if (stepMatches(ctx.table, s, e.where, e.target)) { if (isShareUnit(e.forecast.unit)) stepMult[s] *= val; else stepTokDelta[s] += val; }
      }
    }
  }
  countOverlaps(ctx, claims, timeDelta, activeConditions);
  for (const [d, fb] of Object.entries(freeBytes)) if (fb < -1e-6) return fail(`memory deficit on ${d}: ${(-fb).toFixed(0)} B`, activeConditions, freeBytes);
  const fast = !!opts?.fast && !dropEdges.length, durs: ArrayLike<number>[] = fast ? ctx.baseDurs.slice() : [], nodeTimes: Record<string, number[]> = {}, fullTimes: Record<string, number[]> = {};
  let dirty = false;
  for (const n of ctx.model.nodes) {
    const i = ctx.nodeIdx.get(n.id)!, td = timeDelta[n.id], bn = sh.busNodes[n.id], disp = sh.dispAddUs[n.id] ?? 0;
    if (fast && !td && !bn && !disp) continue;
    const arr = fast ? new Float64Array(S) : new Array<number>(S);
    for (let s = 0; s < S; s++) {
      const base = ctx.baseDurs[i][s], saved = td ? td[s] : 0;
      const v = bn ? (base === 0 && bn.B === 0 ? 0 : (() => { const A = Math.max(0, (bn.A ?? base) - saved); return Math.max(A, bn.B) + bn.k * Math.min(A, bn.B); })()) : Math.max(0, base - saved);
      arr[s] = Math.max(0, v + disp);
    }
    if (fast) { durs[i] = arr; dirty = true; } else { fullTimes[n.id] = arr as number[]; if (td || bn || disp) nodeTimes[n.id] = arr as number[]; }
  }
  const ov = !fast && (Object.keys(nodeTimes).length || dropEdges.length) ? { ...(Object.keys(nodeTimes).length ? { nodeTimes } : {}), ...(dropEdges.length ? { dropEdges, allowOverlap: true } : {}) } : undefined;
  const rep = fast ? undefined : ov ? replay(ctx.model, ctx.table, ov) : ctx.baseReplay;
  const perStep = fast ? (dirty ? fastPerStepUs(ctx, durs) : ctx.baseReplay.perStepUs) : rep!.perStepUs;
  const stepShares = new Float64Array(S); let totalUs = 0;
  for (let s = 0; s < S; s++) { stepShares[s] = stepMult[s] * (stepTokDelta[s] ? ctx.table.accepted[s] / Math.max(1e-9, ctx.table.accepted[s] + stepTokDelta[s]) : 1); totalUs += stepShares[s] * perStep[s]; }
  return { feasible: true, gainPct: totalUs > 0 ? (ctx.baseTotalUs / totalUs - 1) * 100 : Infinity, stepMs: totalUs / S / 1e3, tokensPerSec: totalUs > 0 ? ctx.totalTokens / (totalUs / 1e6) : 0, totalUs, ...(rep ? { replay: rep, nodeTimes: fullTimes } : {}), stepShares, freeBytes, activeConditions, usesPredictedK: sh.usesPredictedK };
}
