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
  steps: number; optimistic: boolean; stepUs: Quantiles; profiledStepUs: Quantiles; stepRangeUs: { lo: number; hi: number; gapUs: number; share: number }; crossDeviceProfilerUs: number; gapNodes: GapNode[];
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
export function overlapEdges(devices: Device[], nodes: ModelNode[], realEdges: ModelEdge[], allEdges: ModelEdge[], overlaps: Array<{ a: string; b: string }>): ModelEdge[] {
  const excl = new Set(devices.filter((d) => d.exclusive).map((d) => d.id)), devOf = new Map(nodes.map((n) => [n.id, n.device]));
  const extra: ModelEdge[] = [], seen = new Set(realEdges.map((e) => `${e.from}\0${e.to}`));
  for (const e of allEdges) if (e.profilerOnly) { const d = devOf.get(e.from); if (d && d === devOf.get(e.to) && excl.has(d) && !seen.has(`${e.from}\0${e.to}`)) { seen.add(`${e.from}\0${e.to}`); extra.push(e); } }
  for (const o of overlaps) if (!seen.has(`${o.a}\0${o.b}`)) { seen.add(`${o.a}\0${o.b}`); extra.push({ from: o.a, to: o.b, kind: "order", source: "overlap", profilerOnly: true }); }
  return extra.length ? [...realEdges, ...extra] : realEdges;
}
function droppedExclusivePairs(devices: Device[], nodes: ModelNode[], dropped: Set<ModelEdge>, gBefore: GraphData, gAfter: GraphData) {
  const excl = new Set(devices.filter((d) => d.exclusive).map((d) => d.id)), N = nodes.length, broken: Array<{ device: string; a: string; b: string }> = [];
  const bfs = (adj: number[][], s: number) => { const vis = new Uint8Array(N), st = [s]; vis[s] = 1; while (st.length) for (const w of adj[st.pop()!]) if (!vis[w]) { vis[w] = 1; st.push(w); } return vis; };
  for (const e of dropped) {
    const u = gBefore.idx.get(e.from)!, v = gBefore.idx.get(e.to)!, du = nodes[u].device;
    if (bfs(gAfter.succs, u)[v]) continue;
    if (du === nodes[v].device && excl.has(du)) { broken.push({ device: du, a: e.from, b: e.to }); continue; }
    const anc = bfs(gBefore.preds, u), desc = bfs(gBefore.succs, v), aByD = new Map<string, number[]>(), dByD = new Map<string, number[]>();
    for (let i = 0; i < N; i++) { const d = nodes[i].device; if (excl.has(d)) { if (anc[i]) (aByD.get(d) ?? aByD.set(d, []).get(d)!).push(i); if (desc[i]) (dByD.get(d) ?? dByD.set(d, []).get(d)!).push(i); } }
    for (const [d, as] of aByD) { const bs = dByD.get(d); if (bs) outer: for (const a of as) { const ra = bfs(gAfter.succs, a); for (const b of bs) if (a !== b && !ra[b]) { broken.push({ device: d, a: nodes[a].id, b: nodes[b].id }); break outer; } } }
  }
  return broken;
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
export function replayCore(model: ExecutionModel, table: StepTable, edges: ModelEdge[], overrides?: ReplayOverrides, overlapDevs?: Set<string>, pre?: GraphData, critMask?: Uint8Array, gapCtx?: GapCtx): ReplayResult {
  const N = model.nodes.length, S = table.steps, optimistic = !!overlapDevs?.size, g = pre ?? analyzeGraph(model.nodes, edges, true);
  if (!g.order) throw new Error("cannot replay: graph contains a cycle");
  const { idx, succs, preds, order } = g;
  if (overrides !== undefined) {
    if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) throw new Error("invalid overrides object");
    for (const k of Object.keys(overrides)) if (k !== "nodeTimes" && k !== "dropEdges" && k !== "allowOverlap") throw new Error(`unknown override key: "${k}"`);
    if ((overrides.allowOverlap !== undefined && typeof overrides.allowOverlap !== "boolean") || (overrides.dropEdges !== undefined && !Array.isArray(overrides.dropEdges)) || (overrides.nodeTimes !== undefined && (!overrides.nodeTimes || typeof overrides.nodeTimes !== "object" || Array.isArray(overrides.nodeTimes)))) throw new Error("invalid override field type");
    for (const k of Object.keys(overrides.nodeTimes ?? {})) if (!idx.has(k)) throw new Error(`unknown node in override: "${k}"`);
  }
  const durs: Float64Array[] = new Array(N), meanDur = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const n = model.nodes[i], scale = unitScale("time", n.time.unit), col = isColumnRef(n.time) && table?.columns && Object.hasOwn(table.columns, n.time.column) ? table.columns[n.time.column] : null;
    if (scale === undefined) throw new Error(`invalid time unit "${n.time.unit}" for node "${n.id}"`);
    if (isColumnRef(n.time) && !col) throw new Error(`unknown table column "${n.time.column}" for node "${n.id}"`);
    const scalar = isColumnRef(n.time) ? 0 : (n.time as Quantity).value! * scale, ov = overrides?.nodeTimes?.[n.id];
    if (ov !== undefined && typeof ov !== "number" && !Array.isArray(ov)) { if (!ov || typeof ov !== "object") throw new Error(`invalid nodeTimes override for "${n.id}"`); for (const [k, val] of Object.entries(ov)) if ((k !== "setUs" && k !== "scale" && k !== "addUs") || typeof val !== "number" || !Number.isFinite(val)) throw new Error(`invalid nodeTimes override "${k}" for "${n.id}"`); }
    if (Array.isArray(ov) && ov.length !== S) throw new Error(`override array length for "${n.id}" (${ov.length}) != steps (${S})`);
    const arr = new Float64Array(S); let sum = 0;
    for (let s = 0; s < S; s++) {
      let v = typeof ov === "number" ? ov : Array.isArray(ov) ? (typeof ov[s] === "number" ? ov[s] : NaN) : (col ? col[s] * scale : scalar);
      if (ov && typeof ov === "object" && !Array.isArray(ov)) { if (ov.setUs !== undefined) v = ov.setUs; if (ov.scale !== undefined) v *= ov.scale; if (ov.addUs !== undefined) v += ov.addUs; }
      if (!Number.isFinite(v) || v < 0) throw new Error(`invalid node time override for "${n.id}" at step ${s}: ${v}`);
      arr[s] = v; sum += v;
    }
    durs[i] = arr; meanDur[i] = S ? sum / S : 0;
  }
  const exclIdx = new Map((optimistic ? model.devices.filter((d) => d.exclusive && overlapDevs!.has(d.id)) : []).map((d, i) => [d.id, i]));
  const nodeExcl = new Int32Array(N).fill(-1), exclNodes: number[][] = Array.from({ length: exclIdx.size }, () => []);
  if (optimistic) for (let i = 0; i < N; i++) if (!model.nodes[i].hidden) { const d = exclIdx.get(model.nodes[i].device); if (d !== undefined) { nodeExcl[i] = d; exclNodes[d].push(i); } }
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
  return { steps: S, optimistic, stepUs, profiledStepUs: stepUs, stepRangeUs: { lo: stepUs.mean, hi: stepUs.mean, gapUs: 0, share: 0 }, crossDeviceProfilerUs: 0, gapNodes: [], perStepUs: Array.from(stepTimes), tokensPerSec: totalTimeUs > 0 ? totalAccepted / (totalTimeUs / 1e6) : 0, meanAccepted: S ? totalAccepted / S : 0, criticalPath, nodes: nodesOut, memory: checkMemory(model) };
}
export function replay(model: ExecutionModel, table: StepTable, overrides?: ReplayOverrides): ReplayResult {
  const allEdges = model.edges ?? [], realEdges = allEdges.filter((e) => !e.profilerOnly), dropped = new Set<ModelEdge>(), overlapDevs = new Set<string>();
  let activeEdges = realEdges, activeAll = allEdges, preReal: GraphData | undefined, preAll: GraphData | undefined;
  if (overrides?.dropEdges?.length) {
    if (!Array.isArray(overrides.dropEdges)) throw new Error("invalid dropEdges override");
    const gBefore = analyzeGraph(model.nodes, realEdges, true);
    for (const ref of overrides.dropEdges) {
      const hits = realEdges.filter((e) => typeof ref === "string" ? (e.id === ref || `${e.from}->${e.to}` === ref) : (e.from === ref.from && e.to === ref.to && (!ref.kind || e.kind === ref.kind)));
      if (!hits.length) throw new Error(`unknown edge in dropEdges override: ${typeof ref === "string" ? ref : `${ref.from}->${ref.to}`}`);
      // A sync edge goes only when the reference says that it is one: that is a change declaring it removes the synchronization.
      for (const e of hits) { if (e.kind !== "order" && !(e.kind === "sync" && typeof ref !== "string" && ref.kind === "sync")) throw new Error(`cannot drop ${e.kind} edge ${e.from}->${e.to}; only order edges may be dropped${e.kind === "sync" ? ` (or a sync edge referenced with kind "sync")` : ""}`); dropped.add(e); }
    }
    activeEdges = realEdges.filter((e) => !dropped.has(e)); activeAll = allEdges.filter((e) => !dropped.has(e));
    preAll = analyzeGraph(model.nodes, activeAll, true); if (!preAll.order) throw new Error("cannot replay: graph contains a cycle");
    preReal = activeAll.length === activeEdges.length ? preAll : analyzeGraph(model.nodes, activeEdges, true);
    const broken = [...checkExclusiveOrder(model.devices, model.nodes, preReal, preAll).errors, ...droppedExclusivePairs(model.devices, model.nodes, dropped, gBefore, preReal)];
    if (broken.length) { if (overrides.allowOverlap !== true) throw new Error(`dropping order edge leaves exclusive device "${broken[0].device}" unordered (${broken[0].a}, ${broken[0].b}); pass allowOverlap: true for an optimistic bound`); for (const b of broken) overlapDevs.add(b.device); }
  }
  const hasProf = activeAll.length !== activeEdges.length, N = model.nodes.length, S = table.steps, gA = hasProf ? (preAll ?? analyzeGraph(model.nodes, activeAll, true)) : undefined, gR = hasProf ? (preReal ?? analyzeGraph(model.nodes, activeEdges, true)) : preReal;
  const exAfter = hasProf && gA?.order && gR?.order ? checkExclusiveOrder(model.devices, model.nodes, gR, gA) : { errors: [], overlaps: [] };
  const ovEdges = hasProf ? overlapEdges(model.devices, model.nodes, activeEdges, activeAll, exAfter.overlaps) : activeEdges;
  const hasOv = ovEdges.length !== activeEdges.length, realCrit = hasOv ? new Uint8Array(N * S) : undefined, ovArg = overlapDevs.size ? overlapDevs : undefined, timeOv = overrides ? { nodeTimes: overrides.nodeTimes } : undefined;
  const res = replayCore(model, table, activeEdges, overrides, ovArg, gR, realCrit);
  let ovRes: ReplayResult | undefined;
  if (hasOv) {
    const gOv = ovEdges.length === activeAll.length ? gA! : analyzeGraph(model.nodes, ovEdges, true);
    const realKeys = new Set(activeEdges.map((e) => gOv.idx.get(e.from)! * N + gOv.idx.get(e.to)!)), profKeys = new Set<number>(), outDelta = new Float64Array(N), outSteps = new Int32Array(N);
    for (const e of ovEdges) { const k = gOv.idx.get(e.from)! * N + gOv.idx.get(e.to)!; if (!realKeys.has(k)) profKeys.add(k); }
    ovRes = replayCore(model, table, ovEdges, timeOv, ovArg, gOv, undefined, { realTimes: Float64Array.from(res.perStepUs), realCrit: realCrit!, profKeys, outDelta, outSteps });
    const gapUs = Math.max(0, ovRes.stepUs.mean - res.stepUs.mean);
    res.stepRangeUs = { lo: res.stepUs.mean, hi: ovRes.stepUs.mean, gapUs, share: ovRes.stepUs.mean > 0 ? gapUs / ovRes.stepUs.mean : 0 };
    res.gapNodes = model.nodes.map((n, i) => ({ id: n.id, device: n.device, group: n.group, layer: n.layer, hidden: n.hidden, meanDeltaUs: S ? outDelta[i] / S : 0, steps: outSteps[i] })).filter((g) => g.steps > 0).sort((a, b) => b.meanDeltaUs - a.meanDeltaUs);
  }
  if (hasProf) { const profRes = ovEdges.length === activeAll.length && ovRes ? ovRes : replayCore(model, table, activeAll, timeOv, ovArg, gA); res.profiledStepUs = profRes.stepUs; res.crossDeviceProfilerUs = Math.max(0, profRes.stepUs.mean - (ovRes ? ovRes.stepUs.mean : res.stepUs.mean)); }
  return res;
}
