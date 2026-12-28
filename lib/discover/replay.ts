/** Per-step DAG replay for execution models (`loom.discover.model.v1`). */
import { type Device, type EdgeKind, type ExecutionModel, type ModelEdge, type ModelNode, type Quantity, type StepTable, isColumnRef, toUnit, unitScale } from "./model.ts";

export interface EdgeRef { from: string; to: string; kind?: EdgeKind; }
export type NodeTimeOverride = number | number[] | { scale?: number; setUs?: number; addUs?: number };
export interface ReplayOverrides { nodeTimes?: Record<string, NodeTimeOverride>; dropEdges?: Array<string | EdgeRef>; allowOverlap?: boolean; }
export interface Quantiles { mean: number; min: number; p10: number; p50: number; p90: number; p95: number; p99: number; max: number; }
export interface NodeReplayStats { id: string; device: string; group: string; layer: number | null; meanTimeUs: number; criticalShare: number; meanCriticalUs: number; criticalSteps: number; slackUs: { min: number; mean: number; p50: number }; }
export interface GapNode { id: string; device: string; group: string; layer: number | null; hidden: boolean; meanDeltaUs: number; steps: number; }
export interface DeviceMemoryCheck { device: string; totalBytes: number; reserveBytes: number; availableBytes: number; residentBytes: number; protectedBytes: number; freeBytes: number; missingBytes: number; feasible: boolean; }
export interface ReplayResult {
  steps: number; optimistic: boolean; stepUs: Quantiles; profiledStepUs: Quantiles; stepRangeUs: { lo: number; hi: number; gapUs: number; share: number }; gapNodes: GapNode[];
  perStepUs: number[]; tokensPerSec: number; meanAccepted: number; nodes: Record<string, NodeReplayStats>;
  criticalPath: Array<Pick<NodeReplayStats, "id" | "device" | "group" | "layer" | "meanCriticalUs" | "criticalSteps"> & { share: number }>;
  memory: { feasible: boolean; status: "ok" | "not possible"; byDevice: Record<string, DeviceMemoryCheck> };
}
export interface GraphData { idx: Map<string, number>; succs: number[][]; preds: number[][]; order: number[] | null; }
interface GapCtx { realTimes: Float64Array; realCrit: Uint8Array; profKeys: Set<number>; outDelta: Float64Array; outSteps: Int32Array; }
export function analyzeGraph(nodes: ModelNode[], edges: ModelEdge[], strict = false): GraphData {
  const n = nodes.length, idx = new Map(nodes.map((nd, i) => [nd.id, i]));
  const succs: number[][] = Array.from({ length: n }, () => []), preds: number[][] = Array.from({ length: n }, () => []), indeg = new Int32Array(n);
  for (const e of edges) {
    const u = idx.get(e.from), v = idx.get(e.to);
    if (u === undefined || v === undefined) { if (strict) throw new Error(`edge references unknown node: ${e.from}->${e.to}`); continue; }
    succs[u].push(v); preds[v].push(u); indeg[v]++;
  }
  const q = new Int32Array(n), order: number[] = []; let head = 0, tail = 0;
  for (let i = 0; i < n; i++) if (indeg[i] === 0) q[tail++] = i;
  while (head < tail) { const u = q[head++]; order.push(u); for (const v of succs[u]) if (--indeg[v] === 0) q[tail++] = v; }
  return { idx, succs, preds, order: order.length === n ? order : null };
}
export function checkExclusiveOrder(devices: Device[], nodes: ModelNode[], gReal: GraphData, gAll: GraphData) {
  const order = gAll.order!, n = nodes.length, pos = new Int32Array(n), seen = new Int32Array(n); let stamp = 0;
  const byDev = new Map<string, number[]>(devices.filter((d) => d.exclusive).map((d) => [d.id, []]));
  for (let i = 0; i < n; i++) { pos[order[i]] = i; byDev.get(nodes[order[i]].device)?.push(order[i]); }
  const reaches = (g: GraphData, src: number, dst: number): boolean => {
    if (g.succs[src].includes(dst)) return true;
    const dstPos = pos[dst], stack = [src]; seen[src] = ++stamp;
    while (stack.length) for (const w of g.succs[stack.pop()!]) { if (w === dst) return true; if (pos[w] < dstPos && seen[w] !== stamp) { seen[w] = stamp; stack.push(w); } }
    return false;
  };
  const errors: Array<{ device: string; a: string; b: string }> = [], overlaps: Array<{ device: string; a: string; b: string }> = [];
  for (const [dev, list] of byDev) {
    let allOk = true;
    for (let i = 0; i + 1 < list.length; i++) if (!reaches(gAll, list[i], list[i + 1])) { errors.push({ device: dev, a: nodes[list[i]].id, b: nodes[list[i + 1]].id }); allOk = false; }
    const nh = list.filter((u) => !nodes[u].hidden);
    for (let i = 0; i + 1 < nh.length; i++) if (!reaches(gReal, nh[i], nh[i + 1])) errors.push({ device: dev, a: nodes[nh[i]].id, b: nodes[nh[i + 1]].id });
    if (allOk && gReal !== gAll) for (let i = 0; i + 1 < list.length; i++) if (!reaches(gReal, list[i], list[i + 1])) overlaps.push({ device: dev, a: nodes[list[i]].id, b: nodes[list[i + 1]].id });
  }
  return { errors, overlaps };
}
const pct = (s: Float64Array, p: number) => { if (!s.length) return 0; const k = (s.length - 1) * p, lo = Math.floor(k), hi = Math.ceil(k); return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (k - lo); };
const quantiles = (arr: Float64Array): Quantiles => {
  const s = Float64Array.from(arr).sort(); let sum = 0; for (let i = 0; i < arr.length; i++) sum += arr[i];
  return { mean: arr.length ? sum / arr.length : 0, min: s[0] ?? 0, p10: pct(s, 0.1), p50: pct(s, 0.5), p90: pct(s, 0.9), p95: pct(s, 0.95), p99: pct(s, 0.99), max: s[s.length - 1] ?? 0 };
};
function checkMemory(model: ExecutionModel): ReplayResult["memory"] {
  const byDevice: Record<string, DeviceMemoryCheck> = {}; let feasible = true;
  for (const d of model.devices ?? []) {
    const mem = d.capacities?.memory; if (!mem) continue;
    const totalBytes = toUnit(mem.total, "bytes"), reserveBytes = toUnit(mem.reserve, "bytes"), availableBytes = totalBytes - reserveBytes;
    let residentBytes = 0, protectedBytes = 0;
    for (const r of model.residents ?? []) if (r.device === d.id) { const b = toUnit(r.bytes, "bytes"); residentBytes += b; if (r.protected) protectedBytes += b; }
    const missingBytes = Math.max(0, residentBytes - availableBytes), devOk = missingBytes === 0;
    if (!devOk) feasible = false;
    byDevice[d.id] = { device: d.id, totalBytes, reserveBytes, availableBytes, residentBytes, protectedBytes, freeBytes: availableBytes - residentBytes, missingBytes, feasible: devOk };
  }
  return { feasible, status: feasible ? "ok" : "not possible", byDevice };
}
export function replayCore(model: ExecutionModel, table: StepTable, edges: ModelEdge[], overrides: ReplayOverrides | undefined, optimistic: boolean, pre?: GraphData, critMask?: Uint8Array, gapCtx?: GapCtx): ReplayResult {
  const N = model.nodes.length, S = table.steps, g = pre ?? analyzeGraph(model.nodes, edges, true);
  if (!g.order) throw new Error("cannot replay: graph contains a cycle");
  const { idx, succs, preds, order } = g;
  for (const k of Object.keys(overrides?.nodeTimes ?? {})) if (!idx.has(k)) throw new Error(`unknown node in override: "${k}"`);
  const durs: Float64Array[] = new Array(N), meanDur = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const n = model.nodes[i], scale = unitScale("time", n.time.unit) ?? 1, col = isColumnRef(n.time) ? table.columns[n.time.column] : null;
    if (isColumnRef(n.time) && !col) throw new Error(`unknown table column "${n.time.column}" for node "${n.id}"`);
    const scalar = isColumnRef(n.time) ? 0 : (n.time as Quantity).value! * scale, ov = overrides?.nodeTimes?.[n.id];
    if (Array.isArray(ov) && ov.length !== S) throw new Error(`override array length for "${n.id}" (${ov.length}) != steps (${S})`);
    const arr = new Float64Array(S); let sum = 0;
    for (let s = 0; s < S; s++) {
      let v = typeof ov === "number" ? ov : Array.isArray(ov) ? ov[s] : (col ? col[s] * scale : scalar);
      if (ov && typeof ov === "object" && !Array.isArray(ov)) { if (ov.setUs !== undefined) v = ov.setUs; if (ov.scale !== undefined) v *= ov.scale; if (ov.addUs !== undefined) v += ov.addUs; }
      if (!Number.isFinite(v) || v < 0) throw new Error(`invalid node time override for "${n.id}" at step ${s}: ${v}`);
      arr[s] = v; sum += v;
    }
    durs[i] = arr; meanDur[i] = S ? sum / S : 0;
  }
  const exclIdx = new Map((optimistic ? model.devices.filter((d) => d.exclusive) : []).map((d, i) => [d.id, i]));
  const nodeExcl = new Int32Array(N).fill(-1), exclNodes: number[][] = Array.from({ length: exclIdx.size }, () => []);
  if (optimistic) for (let i = 0; i < N; i++) { const d = exclIdx.get(model.nodes[i].device); if (d !== undefined) { nodeExcl[i] = d; exclNodes[d].push(i); } }
  const end = new Float64Array(N), bestPred = new Int32Array(N), latestEnd = new Float64Array(N), devWork = new Float64Array(exclIdx.size);
  const stepTimes = new Float64Array(S), critTime = new Float64Array(N), critSteps = new Int32Array(N);
  const slackSum = new Float64Array(N), slackMin = new Float64Array(N).fill(Infinity), slackAll = Array.from({ length: N }, () => new Float64Array(S));
  let totalTimeUs = 0, totalAccepted = 0;
  for (let s = 0; s < S; s++) {
    totalAccepted += table.accepted[s];
    if (optimistic) devWork.fill(0);
    let dagMax = 0, sink = -1, maxDev = 0, bDev = -1;
    for (let oi = 0; oi < N; oi++) {
      const u = order[oi], d = durs[u][s]; let st = 0, bp = -1;
      for (const p of preds[u]) if (end[p] > st) { st = end[p]; bp = p; }
      end[u] = st + d; bestPred[u] = bp;
      if (optimistic && nodeExcl[u] >= 0) devWork[nodeExcl[u]] += d;
      if (end[u] > dagMax || sink < 0) { dagMax = end[u]; sink = u; }
    }
    if (optimistic) for (let d = 0; d < devWork.length; d++) if (devWork[d] > maxDev) { maxDev = devWork[d]; bDev = d; }
    const T = optimistic && maxDev > dagMax ? maxDev : dagMax;
    stepTimes[s] = T; totalTimeUs += T;
    for (let oi = N - 1; oi >= 0; oi--) {
      const u = order[oi]; let le = T;
      for (const v of succs[u]) { const ls = latestEnd[v] - durs[v][s]; if (ls < le) le = ls; }
      latestEnd[u] = le; let sl = le - end[u];
      if (optimistic && nodeExcl[u] >= 0 && T - devWork[nodeExcl[u]] < sl) sl = T - devWork[nodeExcl[u]];
      if (sl < 1e-9) sl = 0;
      slackAll[u][s] = sl; slackSum[u] += sl; if (sl < slackMin[u]) slackMin[u] = sl;
      if (sl === 0) { critSteps[u]++; if (critMask) critMask[s * N + u] = 1; }
    }
    if (optimistic && maxDev > dagMax + 1e-9 && bDev >= 0) for (const u of exclNodes[bDev]) critTime[u] += durs[u][s];
    else {
      const gapS = gapCtx ? T - gapCtx.realTimes[s] : 0, culprits = gapS > 1e-9 ? new Set<number>() : null;
      for (let u = sink; u >= 0; u = bestPred[u]) {
        critTime[u] += durs[u][s];
        if (!culprits) continue;
        if (model.nodes[u].hidden && !gapCtx!.realCrit[s * N + u]) culprits.add(u);
        const p = bestPred[u];
        if (p >= 0 && gapCtx!.profKeys.has(p * N + u)) {
          const ph = model.nodes[p].hidden, uh = model.nodes[u].hidden;
          if (uh && !ph) culprits.add(u); else if (ph && !uh) culprits.add(p); else if (ph && uh) { culprits.add(p); culprits.add(u); } else culprits.add(durs[p][s] < durs[u][s] ? p : u);
        }
      }
      if (culprits?.size) {
        let sumW = 0; for (const c of culprits) sumW += durs[c][s];
        for (const c of culprits) { gapCtx!.outDelta[c] += sumW > 0 ? gapS * (durs[c][s] / sumW) : gapS / culprits.size; gapCtx!.outSteps[c]++; }
      }
    }
  }
  const nodesOut: Record<string, NodeReplayStats> = {}, criticalPath: ReplayResult["criticalPath"] = [];
  for (let i = 0; i < N; i++) {
    const n = model.nodes[i], share = totalTimeUs > 0 ? critTime[i] / totalTimeUs : 0, meanCriticalUs = S ? critTime[i] / S : 0;
    const base = { id: n.id, device: n.device, group: n.group, layer: n.layer, meanCriticalUs, criticalSteps: critSteps[i] };
    nodesOut[n.id] = { ...base, meanTimeUs: meanDur[i], criticalShare: share, slackUs: { min: S ? slackMin[i] : 0, mean: S ? slackSum[i] / S : 0, p50: pct(slackAll[i].sort(), 0.5) } };
    if (share > 0 || critSteps[i] > 0) criticalPath.push({ ...base, share });
  }
  criticalPath.sort((a, b) => b.share - a.share || b.criticalSteps - a.criticalSteps);
  const stepUs = quantiles(stepTimes);
  return { steps: S, optimistic, stepUs, profiledStepUs: stepUs, stepRangeUs: { lo: stepUs.mean, hi: stepUs.mean, gapUs: 0, share: 0 }, gapNodes: [], perStepUs: Array.from(stepTimes), tokensPerSec: totalTimeUs > 0 ? totalAccepted / (totalTimeUs / 1e6) : 0, meanAccepted: S ? totalAccepted / S : 0, criticalPath, nodes: nodesOut, memory: checkMemory(model) };
}
export function replay(model: ExecutionModel, table: StepTable, overrides?: ReplayOverrides): ReplayResult {
  const allEdges = model.edges ?? [], realEdges = allEdges.filter((e) => !e.profilerOnly), dropped = new Set<ModelEdge>();
  let activeEdges = realEdges, activeAll = allEdges, optimistic = false, preReal: GraphData | undefined, preAll: GraphData | undefined;
  if (overrides?.dropEdges?.length) {
    for (const ref of overrides.dropEdges) {
      const hits = realEdges.filter((e) => typeof ref === "string" ? (e.id === ref || `${e.from}->${e.to}` === ref) : (e.from === ref.from && e.to === ref.to && (!ref.kind || e.kind === ref.kind)));
      if (!hits.length) throw new Error(`unknown edge in dropEdges override: ${typeof ref === "string" ? ref : `${ref.from}->${ref.to}`}`);
      for (const e of hits) { if (e.kind !== "order") throw new Error(`cannot drop ${e.kind} edge ${e.from}->${e.to}; only order edges may be dropped`); dropped.add(e); }
    }
    activeEdges = realEdges.filter((e) => !dropped.has(e)); activeAll = allEdges.filter((e) => !dropped.has(e));
    preAll = analyzeGraph(model.nodes, activeAll, true);
    if (!preAll.order) throw new Error("cannot replay: graph contains a cycle");
    preReal = activeAll.length === activeEdges.length ? preAll : analyzeGraph(model.nodes, activeEdges, true);
    const { errors } = checkExclusiveOrder(model.devices, model.nodes, preReal, preAll);
    if (errors.length) {
      if (!overrides.allowOverlap) throw new Error(`dropping order edge leaves exclusive device "${errors[0].device}" unordered (${errors[0].a}, ${errors[0].b}); pass allowOverlap: true for an optimistic bound`);
      optimistic = true;
    }
  }
  const hasProf = activeAll.length !== activeEdges.length, N = model.nodes.length, S = table.steps;
  const realCrit = hasProf ? new Uint8Array(N * S) : undefined;
  const res = replayCore(model, table, activeEdges, overrides, optimistic, preReal, realCrit);
  if (hasProf) {
    const gA = preAll ?? analyzeGraph(model.nodes, activeAll, true);
    const realKeys = new Set(activeEdges.map((e) => gA.idx.get(e.from)! * N + gA.idx.get(e.to)!)), profKeys = new Set<number>();
    for (const e of activeAll) if (e.profilerOnly) { const k = gA.idx.get(e.from)! * N + gA.idx.get(e.to)!; if (!realKeys.has(k)) profKeys.add(k); }
    const outDelta = new Float64Array(N), outSteps = new Int32Array(N);
    const profRes = replayCore(model, table, activeAll, overrides ? { nodeTimes: overrides.nodeTimes } : undefined, optimistic, gA, undefined, { realTimes: Float64Array.from(res.perStepUs), realCrit: realCrit!, profKeys, outDelta, outSteps });
    res.profiledStepUs = profRes.stepUs;
    const gapUs = Math.max(0, profRes.stepUs.mean - res.stepUs.mean);
    res.stepRangeUs = { lo: res.stepUs.mean, hi: profRes.stepUs.mean, gapUs, share: profRes.stepUs.mean > 0 ? gapUs / profRes.stepUs.mean : 0 };
    res.gapNodes = model.nodes.map((n, i) => ({ id: n.id, device: n.device, group: n.group, layer: n.layer, hidden: n.hidden, meanDeltaUs: S ? outDelta[i] / S : 0, steps: outSteps[i] })).filter((g) => g.steps > 0).sort((a, b) => b.meanDeltaUs - a.meanDeltaUs);
  }
  return res;
}
