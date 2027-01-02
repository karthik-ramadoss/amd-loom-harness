/** Backwards branch-and-bound search, minimal sets, sensitivity, and Rule 6 enablers (`Step 2b`). */
import { type BoundSpec, type Change, type ChangesFile, type Effect, type ModelCtx, type SetEvalResult, checkChanges, effScale, evalSet, fastPerStepUs, forecastVal, isShareUnit, notModelled, prepModel, resolveTargets, stepMatches, toCandidate } from "./changes.ts";
import { type CertAssumption, type EvidenceClass, type EvidenceScope, type Workload, classify, escapes, levelToClass, mayPrune } from "./evidence.ts";
import { type GroupLimitSpec, analyzeLimits } from "./limits.ts";
import { type MissingReport, computeMissing } from "./missing.ts";
import { type ExecutionModel, type Quantity, type StepTable, isColumnRef, unitScale } from "./model.ts";
import { type EdgeRef, replay } from "./replay.ts";
import { boundShared } from "./share.ts";
export { MISSING_FORMAT_VERSION, type MissingForSet, type MissingPartLeverage, type MissingReport, formatSearchReport } from "./missing.ts";
export type TargetVerdict = "excluded" | "unlikely" | "not found" | "possible in the model" | "unknown";
export interface PruneCertificate { node: { used: string[]; excluded: string[]; open: string[] }; class: EvidenceClass; scope: EvidenceScope; boundGainPct: number; todayNs: number; boundNs: number; targetNs: number; reason: string; assumptions: CertAssumption[]; }
export interface MinimalSetEntry { ids: string[]; gainPct: { lo: number; mid: number; hi: number }; stepMs: { lo: number; mid: number; hi: number }; tokensPerSec: { lo: number; mid: number; hi: number }; conditions: SetEvalResult["activeConditions"]; sensitivity: Array<{ id: string; loGainPct: number; hiGainPct: number; swingPct: number }>; }
export interface ChangeSummary {
  id: string; text: string; optional: boolean;
  result: Record<number, { status: "reaches" | "excluded" | "unlikely" | "infeasible" | "unknown"; text: string; maxGainPct: number | null; class: EvidenceClass; scope: EvidenceScope }>;
  worth: { status: "examined" | "not examined"; aloneGainPct: { lo: number; mid: number; hi: number } | null; bestSetWith: { ids: string[]; gainPct: number } | null; bestSetWithout: { ids: string[]; gainPct: number } | null; inTargetSets: Record<number, string[][]>; frees: { memoryBytes: Record<string, number>; conditions: string[]; breaks: string[] }; opensWayFor: Record<number, string[]>; enables: Array<{ id: string; gainPct: number | null }>; overlaps: string[]; notModelled: string[]; onTopOf: Record<string, number | null>; };
}
export interface TargetSearchResult { targetPct: number; verdict: TargetVerdict; class: EvidenceClass; scope: EvidenceScope; reason: string; minimalSets: MinimalSetEntry[]; bestSet: MinimalSetEntry | null; coverage: number; maxOpenBoundPct: number | null; nodesVisited: number; nodesPruned: number; certificates: PruneCertificate[]; missing: MissingReport | null; }
export interface WithoutDiff { dropped: string[]; byTarget: Record<number, { reopened: boolean; beforeVerdict: TargetVerdict; afterVerdict: TargetVerdict; addedSets: string[][]; removedSets: string[][] }>; }
export interface SearchOptions { targets?: number[]; without?: string[]; maxNodes?: number; groupLimits?: GroupLimitSpec[]; recordingPath?: string; recordingSha256?: string; fromMandatory?: boolean; anchorMs?: number; }
export interface SearchReport { project: string; steps: number; workload: Workload; workloadMismatch: string[]; baseStepMs: number; baseTokensPerSec: number; referenceStepMs?: number; anchorStepMs?: number; targets: Record<number, TargetSearchResult>; changes: ChangeSummary[]; withoutDiff?: WithoutDiff; }
interface RefBase { refTotalUs: number; anchorTotalUs: number | null; mandUncertain: boolean; custom: boolean; }
const targetUsFor = (tp: number, r: RefBase) => r.anchorTotalUs != null ? r.refTotalUs - (r.anchorTotalUs - r.anchorTotalUs / (1 + tp / 100)) : r.refTotalUs / (1 + tp / 100);
const gainFor = (us: number, r: RefBase) => !Number.isFinite(us) ? -Infinity : r.anchorTotalUs != null ? (() => { const e = r.anchorTotalUs - (r.refTotalUs - us); return e > 0 ? (r.anchorTotalUs / e - 1) * 100 : Infinity; })() : us > 0 ? (r.refTotalUs / us - 1) * 100 : Infinity;
const nameMatch = (a: string, b: string) => a === "*" || b === "*" || a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
const breaksKind = (c: Change, kind: CertAssumption["kind"], on: string[]) => (c.breaks ?? []).some((b) => b.kind === kind && b.on.some((x) => on.some((y) => nameMatch(x, y))));
function closeNode(U: Set<string>, X: Set<string>, O: Set<string>, byId: Map<string, Change>): boolean {
  for (let ch = true; ch; ) {
    ch = false;
    for (const id of [...U]) {
      const c = byId.get(id)!;
      for (const r of c.needs) { if (X.has(r)) return false; if (!U.has(r)) { U.add(r); O.delete(r); ch = true; } }
      for (const ex of c.excludes) { if (U.has(ex)) return false; if (!X.has(ex)) { X.add(ex); O.delete(ex); ch = true; } }
    }
    for (const id of [...O]) if (byId.get(id)!.needs.some((r) => X.has(r)) || byId.get(id)!.excludes.some((ex) => U.has(ex))) { O.delete(id); X.add(id); ch = true; }
  }
  return true;
}
function boundUsable(b: BoundSpec | undefined, ownerId: string, uoList: Change[], cands: Map<string, ReturnType<typeof toCandidate>>, allParts: string[], without: Set<string>, contradicted: boolean): { ok: boolean; cls: EvidenceClass; assumps: CertAssumption[] } {
  if (!b || contradicted || !b.class || !mayPrune(b.class)) return { ok: false, cls: "unknown", assumps: [] };
  let cls: EvidenceClass = b.class; const assumps: CertAssumption[] = [];
  for (const a of b.assumptions ?? []) {
    if (!a.class || !mayPrune(a.class) || without.has(a.id) || without.has(a.kind)) return { ok: false, cls: "unknown", assumps: [] };
    if (a.class === "conditional") cls = "conditional";
    const ca: CertAssumption = { id: a.id, kind: a.kind, on: a.on, class: a.class, source: a.source ?? b.source };
    for (const x of uoList) if (breaksKind(x, ca.kind, ca.on) || ((ca.kind !== "time-kept" || x.id !== ownerId) && escapes({ class: cls, assumptions: [ca], family: { parts: allParts } }, cands.get(x.id)!).status !== "applies")) return { ok: false, cls: "unknown", assumps: [] };
    assumps.push(ca);
  }
  return { ok: true, cls, assumps };
}

function nodeBound(ctx: ModelCtx, file: ChangesFile, U0: Set<string>, X0: Set<string>, O0: Set<string>, targetPct: number, without: Set<string>, byId: Map<string, Change>, cands: Map<string, ReturnType<typeof toCandidate>>, allParts: string[], badFams: Set<string>, badBounds: Set<string>, ref: RefBase): { prune: boolean; boundGainPct: number; cls: EvidenceClass; cert?: PruneCertificate } {
  const U = new Set(U0), X = new Set(X0), O = new Set(O0), S = ctx.table.steps;
  const todayNs = Math.round(ref.refTotalUs * 1000), targetNs = ref.custom ? Math.floor(targetUsFor(targetPct, ref) * 1000) : Math.floor((todayNs * 100) / (100 + targetPct));
  const mkCert = (cls: EvidenceClass, boundNs: number, boundGainPct: number, reason: string, assumptions: CertAssumption[]): PruneCertificate => ({ node: { used: [...U].sort(), excluded: [...X].sort(), open: [...O].sort() }, class: cls, scope: "traces", boundGainPct, todayNs, boundNs, targetNs, reason, assumptions });
  if (!closeNode(U, X, O, byId)) return { prune: true, boundGainPct: -Infinity, cls: "proven", cert: mkCert("proven", Infinity, -Infinity, "needs/excludes conflict", []) };
  const uList = [...U].map((id) => byId.get(id)!), oList = [...O].map((id) => byId.get(id)!), uoList = [...uList, ...oList];
  if (uoList.some((c) => c.unknownEffects?.length || c.effects.some((e) => notModelled(ctx, file, c, e) && !resolveTargets(ctx, e.target).length))) return { prune: false, boundGainPct: Infinity, cls: "unknown" };
  const useB = (b: BoundSpec | undefined, cid: string, key?: string) => boundUsable(b, cid, uoList, cands, allParts, without, key ? badBounds.has(key) : false);
  const whenPoss = (w?: Effect["when"]) => (!w?.allOf || w.allOf.every((id) => U.has(id) || O.has(id))) && (!w?.noneOf || w.noneOf.every((id) => !U.has(id)));
  const whenGuar = (w?: Effect["when"]) => (!w?.allOf || w.allOf.every((id) => U.has(id))) && (!w?.noneOf || w.noneOf.every((id) => !U.has(id) && !O.has(id)));
  const enabledPoss = new Set<string>([...without, ...uoList.flatMap((c) => c.enablesConditions ?? [])]);
  const condBlock = (c: Change, e: Effect): EvidenceClass | null => {
    for (const cd of c.conditions ?? []) if (cd.class && mayPrune(cd.class) && !without.has(cd.id) && cd.violatedBy?.some((v) => U.has(v))) return cd.class;
    const cd = e.requiresCondition && !enabledPoss.has(e.requiresCondition) ? c.conditions?.find((x) => x.id === e.requiresCondition) : undefined;
    return cd && cd.unmetByDefault && cd.class && mayPrune(cd.class) && !without.has(cd.id) && !cd.satisfiedBy?.some((v) => U.has(v) || O.has(v)) ? cd.class : null;
  };
  for (const [dev, free0] of Object.entries(ctx.baseFreeBytes)) {
    let minCost = 0, maxFreed = 0, memUnb = false; const mCls: Array<{ class: EvidenceClass; reason: string }> = [], mAss: CertAssumption[] = [];
    for (const c of uList) for (const e of c.effects) if (e.kind === "memory" && e.target === dev && whenGuar(e.when) && e.atLeastCost) {
      const bu = useB(e.atLeastCost, c.id, `${c.id}.${e.target}`);
      if (bu.ok) { minCost += e.atLeastCost.value * effScale("memory", e.atLeastCost.unit); mCls.push({ class: bu.cls, reason: `memCost ${c.id}` }); mAss.push(...bu.assumps); }
    }
    for (const c of uoList) for (const e of c.effects) if (e.kind === "memory" && e.target === dev && whenPoss(e.when) && (forecastVal(e, "hi") > 0 || e.atMost)) {
      const cb = condBlock(c, e); if (cb) { mCls.push({ class: cb, reason: `cond ${c.id}` }); continue; }
      const bu = useB(e.atMost, c.id, `${c.id}.${e.target}`);
      if (!bu.ok) memUnb = true; else { maxFreed += e.atMost!.value * effScale("memory", e.atMost!.unit); mCls.push({ class: bu.cls, reason: `memFree ${c.id}` }); mAss.push(...bu.assumps); }
    }
    if (!memUnb && free0 - minCost + maxFreed < -1e-6) {
      const cl = classify(mCls.length ? mCls : [{ class: "proven", reason: "memory capacity" }]);
      if (cl.mayPrune) return { prune: true, boundGainPct: -Infinity, cls: cl.class, cert: mkCert(cl.class, Infinity, -Infinity, `memory deficit on ${dev}: need ${Math.round(-(free0 - minCost + maxFreed))} B`, mAss) };
    }
  }
  const clsIn: Array<{ class: EvidenceClass; reason: string }> = [], assumps: CertAssumption[] = [];
  const benByNode = new Map<string, Map<string, Effect[]>>(), bytesByNode = new Map<string, Map<string, Effect[]>>();
  for (const c of uoList) for (const e of c.effects) if (whenPoss(e.when) && (e.kind === "time" || e.kind === "bytes") && (forecastVal(e, "hi") > 0 || e.atMost)) {
    const cb = condBlock(c, e); if (cb) { clsIn.push({ class: cb, reason: `cond ${c.id}` }); continue; }
    const dest = e.kind === "time" ? benByNode : bytesByNode;
    for (const nid of resolveTargets(ctx, e.target)) { const m = dest.get(nid) ?? dest.set(nid, new Map()).get(nid)!; (m.get(c.id) ?? m.set(c.id, []).get(c.id)!).push(e); }
  }
  const sh = boundShared(file.resources ?? [], uList.flatMap((c) => c.uses ?? []), oList.flatMap((c) => c.uses ?? []), ctx.topoOrder, new Set(benByNode.keys()), without);
  if (sh.infeasible && sh.infeasibleClass && mayPrune(sh.infeasibleClass)) return { prune: true, boundGainPct: -Infinity, cls: sh.infeasibleClass, cert: mkCert(sh.infeasibleClass, Infinity, -Infinity, sh.infeasibleReason!, []) };

  const durs: ArrayLike<number>[] = ctx.baseDurs.slice(), nodeTimes: Record<string, number[]> = {};
  const realOrder = (ctx.model.edges ?? []).filter((e) => !e.profilerOnly && e.kind === "order");
  const dropAllOrder = without.has("order-kept") || uoList.some((c) => (c.breaks ?? []).some((b) => b.kind === "order-kept" && b.on.includes("*")));
  const ordHit = (e: (typeof realOrder)[number], on: string[]) => {
    const nf = ctx.model.nodes[ctx.nodeIdx.get(e.from)!], nt = ctx.model.nodes[ctx.nodeIdx.get(e.to)!];
    return on.some((x) => x === "*" || x === e.id || x === `${e.from}->${e.to}` || nameMatch(x, e.from) || nameMatch(x, nf.group) || nameMatch(x, nf.device) || nameMatch(x, e.to) || nameMatch(x, nt.group) || nameMatch(x, nt.device));
  };
  const brokenOrder: EdgeRef[] = (dropAllOrder ? realOrder : realOrder.filter((e) => uoList.some((c) => (c.breaks ?? []).some((b) => b.kind === "order-kept" && ordHit(e, b.on))))).map((e) => ({ from: e.from, to: e.to, kind: "order" as const }));
  const dropEdges: Array<string | EdgeRef> = [...brokenOrder, ...uoList.flatMap((c) => c.dropEdges ?? [])];
  if (dropEdges.some((r) => typeof r !== "string" && r.kind === "sync")) clsIn.push({ class: "conditional", reason: "synchronization removed" });
  const costByNode = new Map<string, Array<{ cid: string; e: Effect }>>();
  for (const c of uList) for (const e of c.effects) if (e.kind === "time" && e.atLeastCost && whenGuar(e.when) && !e.where) { const t = resolveTargets(ctx, e.target); if (t.length === 1) (costByNode.get(t[0]) ?? costByNode.set(t[0], []).get(t[0])!).push({ cid: c.id, e }); }

  for (const n of ctx.model.nodes) {
    const ni = ctx.nodeIdx.get(n.id)!, bm = benByNode.get(n.id), activeIds = bm ? [...bm.keys()] : [];
    const bf = sh.busFloors[n.id], disp = sh.dispFloorUs[n.id] ?? 0;
    if (disp > 0 && sh.dispFloorClass[n.id]) clsIn.push({ class: sh.dispFloorClass[n.id], reason: `disp ${n.id}` });
    const readsBroken = without.has("reads") || without.has("rate") || badFams.has(`${n.device}\0${n.group}`) || uoList.some((c) => breaksKind(c, "reads", [n.id, n.group]) || breaksKind(c, "rate", [n.device]) || (c.uses ?? []).some((u) => u.node === n.id && u.amount < 0));
    // Traffic nothing carries can move the part's time: it is held at its floor, not at its recorded time.
    const timeBroken = [...(bytesByNode.get(n.id) ?? [])].some(([id, es]) => es.some((e) => notModelled(ctx, file, byId.get(id)!, e))) || without.has("time-kept") || uoList.some((c) => breaksKind(c, "time-kept", [n.id, n.group]) || breaksKind(c, "overlap-free", [n.id, n.group, n.device]));
    let floorScale = 1, hasFloor = false, fCol: Float64Array | null = null, fVal = 0, fUnit = 1;
    if (!readsBroken && (isColumnRef(n.floor) || n.floor.value !== null)) {
      const fc = levelToClass(n.floor.level, "bound"), bMap = bytesByNode.get(n.id), bIds = bMap ? [...bMap.keys()] : [];
      if (mayPrune(fc) && bIds.length === 0) hasFloor = true;
      else if (mayPrune(fc) && bIds.length === 1 && n.bytes.value && n.bytes.value > 0) {
        let totB = 0, ok = true;
        for (const e of bMap!.get(bIds[0])!) { const bu = useB(e.atMost, bIds[0], `${bIds[0]}.${e.target}`); if (!bu.ok) ok = false; else { totB += e.atMost!.value * effScale("bytes", e.atMost!.unit); clsIn.push({ class: bu.cls, reason: `bytes ${bIds[0]}` }); assumps.push(...bu.assumps); } }
        if (ok) { hasFloor = true; floorScale = Math.max(0, 1 - totB / (n.bytes.value * (unitScale("bytes", n.bytes.unit) ?? 1))); }
      }
      if (hasFloor) { fUnit = unitScale("time", n.floor.unit) ?? 1; fCol = isColumnRef(n.floor) ? ctx.table.columns[n.floor.column] : null; fVal = isColumnRef(n.floor) ? 0 : (n.floor as Quantity).value! * fUnit; clsIn.push({ class: fc, reason: `floor ${n.id}` }); }
    }
    let mode: "kept" | "single" | "joint" | "floor" = "floor", maxSaveUs = 0, guarCostUs = 0;
    if (!bf?.forced && activeIds.length === 0 && !timeBroken) {
      mode = "kept"; clsIn.push({ class: "conditional", reason: `time-kept ${n.id}` });
      for (const { cid, e } of costByNode.get(n.id) ?? []) { const bu = useB(e.atLeastCost, cid, `${cid}.${e.target}`); if (bu.ok) { guarCostUs += e.atLeastCost!.value * effScale("time", e.atLeastCost!.unit); clsIn.push({ class: bu.cls, reason: `cost ${cid}` }); assumps.push(...bu.assumps); } }
    } else if (!bf?.forced && activeIds.length === 1 && !timeBroken) {
      let ok = true, sum = 0;
      for (const e of bm!.get(activeIds[0])!) { const bu = useB(e.atMost, activeIds[0], `${activeIds[0]}.${e.target}`); if (!bu.ok) ok = false; else { sum += e.atMost!.value * effScale("time", e.atMost!.unit); clsIn.push({ class: bu.cls, reason: `atMost ${activeIds[0]}` }); assumps.push(...bu.assumps); } }
      if (ok) { mode = "single"; maxSaveUs = sum; clsIn.push({ class: "conditional", reason: `time-kept ${n.id}` }); }
    } else if (!bf?.forced && activeIds.length >= 2 && !timeBroken) {
      const jl = (file.jointLimits ?? []).find((j) => j.kind === "time" && resolveTargets(ctx, j.target).includes(n.id) && activeIds.every((id) => j.changes.includes(id)));
      const bu = jl ? useB(jl.atMost, "") : { ok: false, cls: "unknown" as EvidenceClass, assumps: [] };
      if (jl && bu.ok) { mode = "joint"; maxSaveUs = jl.atMost.value * effScale("time", jl.atMost.unit); clsIn.push({ class: bu.cls, reason: `joint ${n.id}` }); assumps.push(...bu.assumps); }
    }
    if (mode === "kept" && guarCostUs === 0 && !bf && disp === 0) continue;
    const arr = new Float64Array(S); let useBA = false, useBB = false;
    for (let s = 0; s < S; s++) {
      const base = ctx.baseDurs[ni][s], l2a = hasFloor ? (fCol ? fCol[s] * fUnit : fVal) * floorScale : 0;
      let t = mode === "kept" ? base + guarCostUs : mode === "single" || mode === "joint" ? Math.max(l2a, base - maxSaveUs) : l2a;
      if (bf) {
        const aLb = bf.A !== null && bf.useBaseA ? Math.min(bf.A, base) : bf.A !== null ? bf.A : bf.useBaseA ? base : 0, bLb = base === 0 && bf.B === 0 ? 0 : Math.max(aLb, bf.B);
        if (bLb > l2a) { if (bf.B > aLb || (bf.B === aLb && bf.bCls === "proven")) useBB = true; else useBA = true; }
        t = bf.forced ? Math.max(l2a, bLb) : Math.min(t, Math.max(l2a, bLb));
      }
      arr[s] = Math.max(0, t + disp);
    }
    if (useBA && bf?.aCls) clsIn.push({ class: bf.aCls, reason: `busA ${n.id}` }); if (useBB && bf?.bCls) clsIn.push({ class: bf.bCls, reason: `busB ${n.id}` });
    durs[ni] = arr; if (dropEdges.length) nodeTimes[n.id] = Array.from(arr);
  }
  if (without.has("tokens-kept") || uoList.some((c) => breaksKind(c, "tokens-kept", ["*"]))) return { prune: false, boundGainPct: Infinity, cls: "unknown" };
  const stepCh = new Map<string, Effect[]>(), minShare = new Float64Array(S).fill(1);
  const shOf = (b: BoundSpec, s: number) => isShareUnit(b.unit) ? b.value : ctx.table.accepted[s] / (ctx.table.accepted[s] + b.value * effScale("steps", b.unit));
  for (const c of uoList) for (const e of c.effects) if (e.kind === "steps" && whenPoss(e.when)) {
    const v = forecastVal(e, "hi"); if ((isShareUnit(e.forecast.unit) ? v < 1 : v > 0) || e.atMost) { const cb = condBlock(c, e); if (cb) clsIn.push({ class: cb, reason: `cond ${c.id}` }); else (stepCh.get(c.id) ?? stepCh.set(c.id, []).get(c.id)!).push(e); }
  }
  if (stepCh.size === 1) {
    const [cid, effs] = [...stepCh.entries()][0];
    for (const e of effs) {
      const bu = useB(e.atMost, cid, `${cid}.${e.target}`); if (!bu.ok) return { prune: false, boundGainPct: Infinity, cls: "unknown" };
      clsIn.push({ class: bu.cls, reason: `steps ${cid}` }); assumps.push(...bu.assumps);
      for (let s = 0; s < S; s++) if (stepMatches(ctx.table, s, e.where, e.target)) minShare[s] *= shOf(e.atMost!, s);
    }
  } else if (stepCh.size >= 2) {
    const ids = [...stepCh.keys()], jl = (file.jointLimits ?? []).find((j) => j.kind === "steps" && ids.every((id) => j.changes.includes(id)));
    const bu = jl ? useB(jl.atMost, "") : { ok: false, cls: "unknown" as EvidenceClass, assumps: [] };
    if (!jl || !bu.ok) return { prune: false, boundGainPct: Infinity, cls: "unknown" };
    clsIn.push({ class: bu.cls, reason: "joint steps" }); assumps.push(...bu.assumps);
    for (let s = 0; s < S; s++) minShare[s] = shOf(jl.atMost, s);
  } else clsIn.push({ class: "conditional", reason: "tokens-kept" });
  const perStep = dropEdges.length ? replay(ctx.model, ctx.table, { nodeTimes, dropEdges, allowOverlap: true }).perStepUs : fastPerStepUs(ctx, durs);
  let lbTotalUs = 0; for (let s = 0; s < S; s++) lbTotalUs += minShare[s] * perStep[s];
  if (ref.mandUncertain) clsIn.push({ class: "predicted", reason: "uncertain mandatory baseline" });
  if (ref.anchorTotalUs != null) clsIn.push({ class: "conditional", reason: "anchor shift" });
  const boundNs = Math.floor(lbTotalUs * 1000), boundGainPct = gainFor(lbTotalUs, ref);
  const cl = classify(clsIn.length ? clsIn : [{ class: "conditional", reason: "recording" }]);
  return (cl.mayPrune && boundNs > targetNs) ? { prune: true, boundGainPct, cls: cl.class, cert: mkCert(cl.class, boundNs, boundGainPct, `certified bound +${boundGainPct.toFixed(2)}% < +${targetPct}%`, assumps) } : { prune: false, boundGainPct, cls: cl.class };
}
function evalEntry(ctx: ModelCtx, file: ChangesFile, ids: string[], without: Set<string>, ref: RefBase): MinimalSetEntry {
  const sel = new Set(ids), lo = evalSet(ctx, file, sel, "lo", { without }), mid = evalSet(ctx, file, sel, "mid", { without }), hi = evalSet(ctx, file, sel, "hi", { without }), g = (ev: SetEvalResult) => gainFor(ev.totalUs, ref);
  const sensitivity = ids.map((id) => { const eL = evalSet(ctx, file, sel, "mid", { without, overridesQ: { [id]: "lo" }, fast: true }), eH = evalSet(ctx, file, sel, "mid", { without, overridesQ: { [id]: "hi" }, fast: true }); return { id, loGainPct: g(eL), hiGainPct: g(eH), swingPct: Math.abs(g(eH) - g(eL)) }; }).sort((a, b) => b.swingPct - a.swingPct || a.id.localeCompare(b.id));
  return { ids, gainPct: { lo: g(lo), mid: g(mid), hi: g(hi) }, stepMs: { lo: lo.stepMs, mid: mid.stepMs, hi: hi.stepMs }, tokensPerSec: { lo: lo.tokensPerSec, mid: mid.tokensPerSec, hi: hi.tokensPerSec }, conditions: mid.activeConditions, sensitivity };
}
function fallbackSets(ctx: ModelCtx, file: ChangesFile, mand: Set<string>, byId: Map<string, Change>, without: Set<string>, ref: RefBase): string[][] {
  const cands: Array<{ ids: string[]; gainPct: number }> = [], seen = new Set<string>();
  const add = (base: Set<string>) => { const s = new Set(base); if (!closeNode(s, new Set(), new Set(), byId)) return; const ids = [...s].sort(), k = ids.join("\0"); if (seen.has(k)) return; seen.add(k); const ev = evalSet(ctx, file, s, "mid", { without, fast: true }); if (ev.feasible) cands.push({ ids, gainPct: gainFor(ev.totalUs, ref) }); };
  add(mand); for (const c of file.changes) add(new Set([...mand, c.id]));
  return cands.sort((a, b) => b.gainPct - a.gainPct || a.ids.length - b.ids.length).slice(0, 3).map((x) => x.ids);
}
function runCore(ctx: ModelCtx, file: ChangesFile, targets: number[], without: Set<string>, maxNodes: number, badFams: Set<string>, badBounds: Set<string>, famCerts: Record<number, Array<{ class: EvidenceClass; assumptions: CertAssumption[] }>>, ref: RefBase) {
  const byId = new Map(file.changes.map((c) => [c.id, c])), cands = new Map(file.changes.map((c) => [c.id, toCandidate(c)])), g = (ev: SetEvalResult) => gainFor(ev.totalUs, ref);
  const allParts = [...new Set([...ctx.model.nodes.flatMap((n) => [n.id, n.group, n.device]), ...ctx.model.devices.map((d) => d.id)])];
  const mand = new Set(file.changes.filter((c) => !c.optional).map((c) => c.id)), opt = file.changes.filter((c) => c.optional).map((c) => c.id);
  const hiScore = new Map(file.changes.map((c) => [c.id, c.effects.reduce((s, e) => s + (e.kind === "time" ? Math.max(0, forecastVal(e, "hi")) : e.kind === "steps" ? 50 : 0), 0)]));
  const allFeas = new Map<string, { ids: string[]; gainPct: number }>(), targetRes: Record<number, TargetSearchResult> = {}, hitByTarget = new Map<number, string[][]>();
  for (const targetPct of targets) {
    const U0 = new Set(mand), X0 = new Set<string>(), O0 = new Set(opt), okRoot = closeNode(U0, X0, O0, byId);
    const totalLeaves = Math.pow(2, O0.size), certs: PruneCertificate[] = [], hits: string[][] = [], feas: Array<{ ids: string[]; gainPct: number }> = [];
    let visited = 0, pruned = 0, covered = 0, unprunedLeaves = 0;
    const queue: Array<{ U: Set<string>; X: Set<string>; O: Set<string>; prio: number; boundPct: number }> = okRoot ? [{ U: U0, X: X0, O: O0, prio: 1e9, boundPct: Infinity }] : [];
    if (!okRoot) { pruned = 1; covered = totalLeaves; certs.push({ node: { used: [...U0], excluded: [...X0], open: [] }, class: "proven", scope: "traces", boundGainPct: -Infinity, todayNs: Math.round(ctx.baseTotalUs * 1000), boundNs: Infinity, targetNs: 0, reason: "mandatory conflict", assumptions: [] }); }
    while (queue.length && visited < maxNodes) {
      queue.sort((a, b) => b.prio - a.prio || a.U.size - b.U.size);
      const cur = queue.shift()!; visited++;
      const nb = nodeBound(ctx, file, cur.U, cur.X, cur.O, targetPct, without, byId, cands, allParts, badFams, badBounds, ref);
      if (nb.prune) { pruned++; covered += Math.pow(2, cur.O.size); if (nb.cert) certs.push(nb.cert); continue; }
      if (cur.O.size === 0) {
        covered += 1; unprunedLeaves++;
        const ev = evalSet(ctx, file, cur.U, "mid", { without, fast: true });
        if (ev.feasible) { const ids = [...cur.U].sort(), gp = g(ev); feas.push({ ids, gainPct: gp }); allFeas.set(ids.join("\0"), { ids, gainPct: gp }); if (gp >= targetPct - 1e-9) hits.push(ids); }
        continue;
      }
      const pick = [...cur.O].sort((a, b) => (hiScore.get(b) ?? 0) - (hiScore.get(a) ?? 0) || a.localeCompare(b))[0];
      const nextO = new Set(cur.O); nextO.delete(pick);
      const basePrio = [...cur.U, ...nextO].reduce((s, id) => s + (hiScore.get(id) ?? 0), 0);
      queue.push({ U: new Set([...cur.U, pick]), X: new Set(cur.X), O: new Set(nextO), prio: basePrio + (hiScore.get(pick) ?? 0), boundPct: nb.boundGainPct });
      queue.push({ U: new Set(cur.U), X: new Set([...cur.X, pick]), O: new Set(nextO), prio: basePrio, boundPct: nb.boundGainPct });
    }
    const truncated = queue.length > 0, coverage = totalLeaves > 0 ? Math.min(1, covered / totalLeaves) : 1;
    const minIds = hits.filter((s) => !hits.some((t) => t.length < s.length && t.every((x) => s.includes(x)))).sort((a, b) => a.length - b.length || a.join(",").localeCompare(b.join(",")));
    const minimalSets = minIds.map((ids) => evalEntry(ctx, file, ids, without, ref));
    feas.sort((a, b) => b.gainPct - a.gainPct || a.ids.length - b.ids.length);
    const bestSet = feas.length ? evalEntry(ctx, file, feas[0].ids, without, ref) : null;
    hitByTarget.set(targetPct, hits);
    let verdict: TargetVerdict, cls: EvidenceClass = "predicted", reason = "";
    if (minimalSets.length) { verdict = "possible in the model"; reason = `${minimalSets.length} minimal set(s) reach +${targetPct}%`; }
    else if (truncated) { verdict = "not found"; cls = "unknown"; reason = `stopped at ${maxNodes} nodes (${(coverage * 100).toFixed(1)}% covered)`; }
    else if (unprunedLeaves === 0) { verdict = "excluded"; cls = classify(certs.map((c) => ({ class: c.class, reason: c.reason }))).class; reason = certs[0]?.reason ?? "certified below target"; }
    else { verdict = "unlikely"; reason = bestSet ? `best set reaches +${bestSet.gainPct.mid.toFixed(2)}% (range +${bestSet.gainPct.lo.toFixed(2)}..+${bestSet.gainPct.hi.toFixed(2)}%)` : "no feasible set"; }
    const unpriced = file.changes.filter((c) => c.effects.some((e) => notModelled(ctx, file, c, e))).map((c) => c.id);
    if (!minimalSets.length && unpriced.length) reason += `; traffic of ${unpriced.join(", ")} is not modelled`;
    const weak = minimalSets.length > 0 && minimalSets.every((s) => s.gainPct.lo < targetPct);
    const missSets = feas.length ? feas.slice(0, 3).map((x) => x.ids) : fallbackSets(ctx, file, mand, byId, without, ref);
    const missing = (verdict !== "possible in the model" || weak) ? computeMissing(ctx, file, missSets, targetPct, [...certs, ...(famCerts[targetPct] ?? [])], without, { targetMs: targetUsFor(targetPct, ref) / ctx.table.steps / 1e3, refGainPct: (u) => gainFor(u, ref) }) : null;
    const rawMaxOpen = truncated ? Math.max(...queue.map((q) => q.boundPct)) : null;
    targetRes[targetPct] = { targetPct, verdict, class: cls, scope: "traces", reason, minimalSets, bestSet, coverage, maxOpenBoundPct: rawMaxOpen !== null && Number.isFinite(rawMaxOpen) ? rawMaxOpen : null, nodesVisited: visited, nodesPruned: pruned, certificates: certs, missing };
  }

  const feasList = [...allFeas.values()].sort((a, b) => b.gainPct - a.gainPct), allIds = file.changes.map((c) => c.id), examinedPairs = allIds.length <= 25;
  const aloneMap = new Map<string, { lo: number; mid: number; hi: number } | null>();
  for (const c of file.changes) {
    const sel = new Set([...mand, c.id]), ev = closeNode(sel, new Set(), new Set(), byId) ? evalSet(ctx, file, sel, "mid", { without, fast: true }) : null;
    aloneMap.set(c.id, ev?.feasible ? { lo: g(evalSet(ctx, file, sel, "lo", { without, fast: true })), mid: g(ev), hi: g(evalSet(ctx, file, sel, "hi", { without, fast: true })) } : null);
  }
  // What a change cannot be taken without, transitively: its `needs`, and (`conds`) whoever meets a condition one of its effects waits for.
  const providers = (b: Change) => b.effects.flatMap((e) => { const id = e.requiresCondition, cd = b.conditions?.find((x) => x.id === id); return id && (!cd || cd.unmetByDefault) ? file.changes.filter((a) => cd?.satisfiedBy?.includes(a.id) || a.enablesConditions?.includes(id)).map((a) => a.id) : []; });
  const restsOn = (id: string, conds: boolean, seen = new Set<string>()): Set<string> => { const b = byId.get(id)!; for (const p of [...b.needs, ...(conds ? providers(b) : [])]) if (!seen.has(p)) { seen.add(p); restsOn(p, conds, seen); } return seen; };
  const needs = new Map(allIds.map((id) => [id, restsOn(id, false)])), rests = new Map(allIds.map((id) => [id, restsOn(id, true)]));
  const changes: ChangeSummary[] = file.changes.map((c) => {
    const resMap: ChangeSummary["result"] = {}, inTgt: Record<number, string[][]> = {}, opens: Record<number, string[]> = {}, alone = aloneMap.get(c.id) ?? null;
    const dark = [...new Set(c.effects.filter((e) => notModelled(ctx, file, c, e)).map((e) => e.target))];
    for (const tp of targets) {
      const Ua = new Set([...mand, c.id]), nb = nodeBound(ctx, file, Ua, new Set(allIds.filter((x) => !Ua.has(x))), new Set(), tp, without, byId, cands, allParts, badFams, badBounds, ref);
      if (alone && alone.mid >= tp - 1e-9) resMap[tp] = { status: "reaches", text: `reaches +${tp}% alone (+${alone.mid.toFixed(2)}%)`, maxGainPct: alone.hi, class: "predicted", scope: "traces" };
      else if (nb.prune) resMap[tp] = { status: "excluded", text: `excluded alone for +${tp}%, at most +${Number.isFinite(nb.boundGainPct) ? nb.boundGainPct.toFixed(2) : "0"}% (${nb.cls}, scope: traces)`, maxGainPct: Number.isFinite(nb.boundGainPct) ? nb.boundGainPct : null, class: nb.cls, scope: "traces" };
      else if (dark.length) resMap[tp] = { status: "unknown", text: `not modelled for +${tp}%: no modelled resource carries its traffic on ${dark.join(", ")}`, maxGainPct: null, class: "unknown", scope: "traces" };
      else if (!alone) resMap[tp] = { status: "infeasible", text: `infeasible alone for +${tp}%`, maxGainPct: null, class: nb.cls, scope: "traces" };
      else resMap[tp] = { status: "unlikely", text: `unlikely alone for +${tp}% (+${alone.mid.toFixed(2)}%)`, maxGainPct: Number.isFinite(nb.boundGainPct) ? nb.boundGainPct : alone.hi, class: "predicted", scope: "traces" };
      for (const r of c.dropEdges ?? []) if (typeof r !== "string" && r.kind === "sync") resMap[tp].text += `, conditional on removing sync ${r.from}->${r.to}`;
      inTgt[tp] = targetRes[tp].minimalSets.filter((s) => s.ids.includes(c.id)).map((s) => s.ids);
      // What needs c is opened by it, however well it does once taken; what has no gain of its own is never what its dependents open.
      opens[tp] = allIds.filter((b) => b !== c.id && (hitByTarget.get(tp) ?? []).some((h) => h.includes(c.id) && h.includes(b)) && (needs.get(b)!.has(c.id) || ((aloneMap.get(b)?.mid ?? -Infinity) < tp - 1e-9 && !(rests.get(c.id)!.has(b) && (aloneMap.get(b)?.mid ?? 0) <= 1e-9))));
    }
    // Whatever rests on c, whether or not any target is reached: an enabler with no gain of its own is not worthless.
    const enables = allIds.filter((b) => b !== c.id && rests.get(b)!.has(c.id)).map((b) => { const s = new Set([...mand, c.id, b]), ev = closeNode(s, new Set(), new Set(), byId) ? evalSet(ctx, file, s, "mid", { without, fast: true }) : null; return { id: b, gainPct: ev?.feasible ? g(ev) : null }; });
    const onTopOf: Record<string, number | null> = {}, memFrees: Record<string, number> = {}, overlaps: string[] = [];
    if (examinedPairs) for (const o of allIds) if (o !== c.id) {
      const sO = new Set([...mand, o]), sOB = new Set([...mand, o, c.id]);
      const eO = closeNode(sO, new Set(), new Set(), byId) ? evalSet(ctx, file, sO, "mid", { without, fast: true }) : null;
      const eOB = closeNode(sOB, new Set(), new Set(), byId) ? evalSet(ctx, file, sOB, "mid", { without, fast: true }) : null;
      onTopOf[o] = eO?.feasible && eOB?.feasible ? g(eOB) - g(eO) : null;
      if (eOB?.activeConditions.some((x) => x.id === `overlap:${c.id}:${o}` || x.id === `overlap:${o}:${c.id}`)) overlaps.push(o);
    }
    for (const e of c.effects) if (e.kind === "memory" && forecastVal(e, "mid") > 0) memFrees[e.target] = (memFrees[e.target] ?? 0) + forecastVal(e, "mid");
    const condFrees = [...new Set([...(c.enablesConditions ?? []), ...file.changes.flatMap((x) => (x.conditions ?? []).filter((cd) => cd.satisfiedBy?.includes(c.id)).map((cd) => cd.id))])];
    return { id: c.id, text: c.text, optional: c.optional, result: resMap, worth: { status: examinedPairs ? "examined" : "not examined", aloneGainPct: dark.length && alone && Math.abs(alone.mid) <= 1e-9 ? null : alone, bestSetWith: feasList.find((f) => f.ids.includes(c.id)) ?? null, bestSetWithout: feasList.find((f) => !f.ids.includes(c.id)) ?? null, inTargetSets: inTgt, frees: { memoryBytes: memFrees, conditions: condFrees, breaks: (c.breaks ?? []).map((b) => `${b.kind}:${b.on.join(",")}`) }, opensWayFor: opens, enables, overlaps, notModelled: dark, onTopOf } };
  });
  return { targets: targetRes, changes };
}
export function searchChanges(model: ExecutionModel, table: StepTable, file: ChangesFile, opts: SearchOptions = {}): SearchReport {
  const targets = (opts.targets?.length ? opts.targets : [5, 10, 20]).slice().sort((a, b) => a - b);
  const ctx = prepModel(model, table), chk = checkChanges(model, table, file);
  if (chk.workloadMismatch.length) {
    const tOut: Record<number, TargetSearchResult> = {};
    for (const tp of targets) tOut[tp] = { targetPct: tp, verdict: "unknown", class: "unknown", scope: "traces", reason: `workload mismatch: ${chk.workloadMismatch.join("; ")}`, minimalSets: [], bestSet: null, coverage: 0, maxOpenBoundPct: null, nodesVisited: 0, nodesPruned: 0, certificates: [], missing: null };
    return { project: model.project, steps: table.steps, workload: ctx.workload, workloadMismatch: chk.workloadMismatch, baseStepMs: ctx.baseReplay.stepUs.mean / 1e3, baseTokensPerSec: ctx.baseReplay.tokensPerSec, targets: tOut, changes: [] };
  }
  const without = new Set(opts.without ?? []), maxNodes = opts.maxNodes ?? 10000, byId0 = new Map(file.changes.map((c) => [c.id, c])), mand0 = new Set(file.changes.filter((c) => !c.optional).map((c) => c.id));
  const anchorTotalUs = opts.anchorMs != null && Number.isFinite(opts.anchorMs) && opts.anchorMs > 0 ? opts.anchorMs * table.steps * 1e3 : null;
  const makeRef = (wo: Set<string>): RefBase => {
    let refTotalUs = ctx.baseTotalUs, mandUncertain = false;
    if (opts.fromMandatory && mand0.size && closeNode(new Set(mand0), new Set(), new Set(), byId0)) {
      const mM = evalSet(ctx, file, mand0, "mid", { without: wo, fast: true }), mL = evalSet(ctx, file, mand0, "lo", { without: wo, fast: true }), mH = evalSet(ctx, file, mand0, "hi", { without: wo, fast: true });
      if (mM.feasible) { refTotalUs = mM.totalUs; mandUncertain = !mL.feasible || !mH.feasible || Math.abs(mH.totalUs - mL.totalUs) > 1e-6 || mM.activeConditions.some((x) => x.id.startsWith("overlap:")); }
    }
    return { refTotalUs, anchorTotalUs, mandUncertain, custom: !!opts.fromMandatory || anchorTotalUs != null };
  };
  const ref = makeRef(without), effT = ref.custom ? targets.map((tp) => { const u = targetUsFor(tp, ref); return u > 0 && u < ctx.baseTotalUs ? (ctx.baseTotalUs / u - 1) * 100 : null; }) : targets;
  const limT = [...new Set(effT.filter((x): x is number => x !== null))];
  const lim = analyzeLimits(model, table, { targets: limT.length ? limT : [1], groupLimits: opts.groupLimits, recordingPath: opts.recordingPath, recordingSha256: opts.recordingSha256 });
  const badFams = new Set(lim.contradictions.map((c) => `${c.device}\0${c.group}`)), badBounds = new Set(chk.contradictions.map((s) => s.split(":")[0]));
  const famCerts = Object.fromEntries(targets.map((tp, i) => [tp, effT[i] !== null ? lim.families.map((f) => f.targets[effT[i]!]?.certificate).filter((c): c is NonNullable<typeof c> => !!c) : []]));
  const res = runCore(ctx, file, targets, without, maxNodes, badFams, badBounds, famCerts, ref);
  let withoutDiff: WithoutDiff | undefined;
  if (without.size) {
    const base = runCore(ctx, file, targets, new Set(), maxNodes, badFams, badBounds, famCerts, makeRef(new Set())), byTarget: WithoutDiff["byTarget"] = {};
    for (const tp of targets) {
      const b = base.targets[tp], a = res.targets[tp], bK = new Set(b.minimalSets.map((s) => s.ids.join(","))), aK = new Set(a.minimalSets.map((s) => s.ids.join(",")));
      byTarget[tp] = { reopened: b.verdict === "excluded" && a.verdict !== "excluded", beforeVerdict: b.verdict, afterVerdict: a.verdict, addedSets: a.minimalSets.filter((s) => !bK.has(s.ids.join(","))).map((s) => s.ids), removedSets: b.minimalSets.filter((s) => !aK.has(s.ids.join(","))).map((s) => s.ids) };
    }
    withoutDiff = { dropped: [...without], byTarget };
  }
  return { project: model.project, steps: table.steps, workload: ctx.workload, workloadMismatch: [], baseStepMs: ctx.baseReplay.stepUs.mean / 1e3, baseTokensPerSec: ctx.baseReplay.tokensPerSec, ...(opts.fromMandatory ? { referenceStepMs: ref.refTotalUs / table.steps / 1e3 } : {}), ...(anchorTotalUs != null ? { anchorStepMs: opts.anchorMs } : {}), targets: res.targets, changes: res.changes, ...(withoutDiff ? { withoutDiff } : {}) };
}
