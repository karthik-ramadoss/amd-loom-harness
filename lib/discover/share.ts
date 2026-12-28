/** Shared resources for Step 2b: T = max(A, B) + k * min(A, B), capacity/displacement, and sound k = 0 bounds. */
import { type EvidenceClass, mayPrune } from "./evidence.ts";
import { unitScale } from "./model.ts";

export type ResourceKind = "bus" | "cache" | "registers" | "other";
export interface SharedResource {
  id: string; kind: ResourceKind; device?: string; rate?: number; rateClass?: EvidenceClass; capacity?: number; capacityUnit?: string; capacityClass?: EvidenceClass;
  cachedUs?: Record<string, number>; cachedUsClass?: EvidenceClass; baseUse?: Record<string, number>; baseUseClass?: EvidenceClass;
  k?: { lo?: number; mid: number; hi?: number; source: string; condition?: string };
  overCapacity?: { mode: "infeasible" | "displace"; usPerUnit?: number; targetNode?: string; class?: EvidenceClass; source?: string }; source: string;
}
export interface ResourceUse { resource: string; node: string; amount: number; unit: string; fromNode?: string; toNode?: string; cachedUs?: number; cachedUsClass?: EvidenceClass; condition?: string; }
export interface ResourceDeficit { resource: string; node: string; needed: number; capacity: number; missing: number; }
export interface BusNodeSpec { A: number | null; B: number; k: number; }
export interface BusFloorSpec { A: number | null; useBaseA: boolean; aCls: EvidenceClass | null; B: number; bCls: EvidenceClass | null; forced: boolean; }
export interface SharedEvalResult { feasible: boolean; deficits: ResourceDeficit[]; busNodes: Record<string, BusNodeSpec>; dispAddUs: Record<string, number>; usesPredictedK: boolean; conditions: string[]; }
export interface SharedBoundResult { infeasible: boolean; infeasibleClass?: EvidenceClass; infeasibleReason?: string; deficits: ResourceDeficit[]; busFloors: Record<string, BusFloorSpec>; dispFloorUs: Record<string, number>; dispFloorClass: Record<string, EvidenceClass>; }

export const toResUnits = (amount: number, unit: string): number => amount * (unitScale("bytes", unit) ?? unitScale("time", unit) ?? 1);
const defUnit = (r: SharedResource) => r.capacityUnit ?? (r.kind === "bus" || r.kind === "cache" ? "B" : "count");
const weak = (a: EvidenceClass, b: EvidenceClass): EvidenceClass => (a === "conditional" || b === "conditional" ? "conditional" : "proven");
const prunable = (c?: EvidenceClass): c is "proven" | "conditional" => Boolean(c && mayPrune(c));
const kAt = (k: SharedResource["k"], q: "lo" | "mid" | "hi"): number => !k ? 0 : q === "mid" ? k.mid : q === "lo" ? Math.max(k.lo ?? k.mid, k.hi ?? k.mid) : Math.min(k.lo ?? k.mid, k.hi ?? k.mid);
const spanNodes = (u: ResourceUse, order: string[], pos: Map<string, number>): string[] => {
  const a = u.fromNode ? pos.get(u.fromNode) : undefined, b = u.toNode ? pos.get(u.toNode) : undefined;
  return a !== undefined && b !== undefined ? order.slice(Math.min(a, b), Math.max(a, b) + 1) : [u.node];
};
function peakOver(r: SharedResource, posUses: ResourceUse[], negUses: ResourceUse[], order: string[], pos: Map<string, number>, useBase: boolean) {
  const cap = toResUnits(r.capacity!, defUnit(r)), load = new Map<string, number>(), touched = new Set<string>();
  const add = (list: ResourceUse[], sign: 1 | -1 | 0) => { for (const u of list) { const a = toResUnits(u.amount, u.unit); if ((sign === 1 && a <= 0) || (sign === -1 && a >= 0)) continue; for (const nid of spanNodes(u, order, pos)) { touched.add(nid); load.set(nid, (load.get(nid) ?? 0) + a); } } };
  if (posUses === negUses) add(posUses, 0); else { add(posUses, 1); add(negUses, -1); }
  let over = 0, node = "", usedBase = false;
  for (const nid of touched) { const b = useBase ? Math.max(0, r.baseUse?.[nid] ?? 0) : 0, o = b + (load.get(nid) ?? 0) - cap; if (o > over) { over = o; node = nid; usedBase = b > 0; } }
  return { cap, over, node, usedBase };
}

export function evalShared(resources: SharedResource[], uses: ResourceUse[], nodeOrder: string[], q: "lo" | "mid" | "hi"): SharedEvalResult {
  const pos = new Map(nodeOrder.map((id, i) => [id, i])), deficits: ResourceDeficit[] = [], conditions: string[] = [];
  const busNodes: Record<string, BusNodeSpec> = {}, dispAddUs: Record<string, number> = {};
  let feasible = true, usesPredictedK = false;
  for (const r of resources) {
    const ru = uses.filter((u) => u.resource === r.id); if (!ru.length) continue;
    for (const u of ru) if (u.condition && !conditions.includes(u.condition)) conditions.push(u.condition);
    if (r.capacity !== undefined) {
      const { cap, over, node } = peakOver(r, ru, ru, nodeOrder, pos, true);
      if (over > 1e-9) {
        if (r.overCapacity?.mode === "displace" && r.overCapacity.usPerUnit != null) { const t = r.overCapacity.targetNode ?? node; dispAddUs[t] = (dispAddUs[t] ?? 0) + over * r.overCapacity.usPerUnit; }
        else { feasible = false; deficits.push({ resource: r.id, node, needed: cap + over, capacity: cap, missing: over }); }
      }
    }
    if (r.kind === "bus" && r.rate && r.rate > 0) {
      const byN = new Map<string, ResourceUse[]>(), kv = Math.max(0, kAt(r.k, q));
      for (const u of ru) (byN.get(u.node) ?? byN.set(u.node, []).get(u.node)!).push(u);
      if (kv > 0) { usesPredictedK = true; if (r.k?.condition && !conditions.includes(r.k.condition)) conditions.push(r.k.condition); }
      for (const [nid, list] of byN) {
        const bytes = Math.max(0, (r.baseUse?.[nid] ?? 0) + list.reduce((s, u) => s + toResUnits(u.amount, u.unit), 0));
        busNodes[nid] = { A: list.find((u) => u.cachedUs !== undefined)?.cachedUs ?? r.cachedUs?.[nid] ?? null, B: (bytes / r.rate) * 1e6, k: kv };
      }
    }
  }
  return { feasible, deficits, busNodes, dispAddUs, usesPredictedK, conditions };
}

/** Sound pruning bound for shared resources. NEVER uses k > 0 or unprunable/missing classes (only k = 0: max(A_min, B_min)). */
export function boundShared(resources: SharedResource[], usedUses: ResourceUse[], openUses: ResourceUse[], nodeOrder: string[], benTimeNodes: Set<string>, dropped: Set<string>): SharedBoundResult {
  const pos = new Map(nodeOrder.map((id, i) => [id, i])), deficits: ResourceDeficit[] = [];
  const busFloors: Record<string, BusFloorSpec> = {}, dispFloorUs: Record<string, number> = {}, dispFloorClass: Record<string, EvidenceClass> = {};
  let infeasible = false, infeasibleClass: EvidenceClass | undefined, infeasibleReason: string | undefined;
  for (const r of resources) {
    const uu = usedUses.filter((u) => u.resource === r.id), ou = openUses.filter((u) => u.resource === r.id), all = [...uu, ...ou];
    if (!all.length) continue;
    const dropR = dropped.has(r.id), baseOk = !dropR && !dropped.has("reads") && prunable(r.baseUseClass);
    if (r.capacity !== undefined && prunable(r.capacityClass) && !dropR) {
      const { cap, over, node, usedBase } = peakOver(r, uu, all, nodeOrder, pos, baseOk);
      if (over > 1e-9) {
        const cCls = usedBase ? weak(r.capacityClass, r.baseUseClass!) : r.capacityClass;
        if (r.overCapacity?.mode === "displace" && r.overCapacity.usPerUnit != null) { if (prunable(r.overCapacity.class)) { const t = r.overCapacity.targetNode ?? node, wc = weak(cCls, r.overCapacity.class); dispFloorUs[t] = (dispFloorUs[t] ?? 0) + over * r.overCapacity.usPerUnit; dispFloorClass[t] = dispFloorClass[t] ? weak(dispFloorClass[t], wc) : wc; } }
        else if (r.overCapacity?.class === undefined || prunable(r.overCapacity.class)) { const ic = r.overCapacity?.class ? weak(cCls, r.overCapacity.class) : cCls; infeasible = true; infeasibleClass = infeasibleClass === "proven" ? "proven" : ic; infeasibleReason = `resource ${r.id} over capacity on ${node} by ${over.toFixed(1)}`; deficits.push({ resource: r.id, node, needed: cap + over, capacity: cap, missing: over }); }
      }
    }
    if (r.kind === "bus" && r.rate && r.rate > 0) {
      const rateOk = !dropR && !dropped.has("rate") && prunable(r.rateClass), forcedNodes = new Set(uu.map((u) => u.node));
      for (const nid of new Set(all.map((u) => u.node))) {
        const uuN = uu.filter((u) => u.node === nid), allN = all.filter((u) => u.node === nid), posU = uuN.reduce((s, u) => s + Math.max(0, toResUnits(u.amount, u.unit)), 0), negAll = allN.reduce((s, u) => s + Math.min(0, toResUnits(u.amount, u.unit)), 0);
        const baseB = baseOk ? Math.max(0, r.baseUse?.[nid] ?? 0) : 0, B = rateOk ? (Math.max(0, baseB + posU + negAll) / r.rate) * 1e6 : 0, bCls: EvidenceClass | null = rateOk && B > 0 ? (baseB > 0 ? weak(r.rateClass!, r.baseUseClass!) : r.rateClass!) : null;
        const cands = [...(r.cachedUs?.[nid] !== undefined ? [{ v: r.cachedUs[nid], cls: r.cachedUsClass }] : []), ...allN.filter((u) => u.cachedUs !== undefined).map((u) => ({ v: u.cachedUs!, cls: u.cachedUsClass }))];
        const hasBen = benTimeNodes.has(nid), hasGuarA = r.cachedUs?.[nid] !== undefined || uuN.some((u) => u.cachedUs !== undefined), baseAOk = !hasBen && !dropR && negAll >= 0 && !dropped.has("time-kept");
        let A: number | null = null, useBaseA = false, aCls: EvidenceClass | null = null;
        if (!hasBen && !dropR && !cands.length) { useBaseA = baseAOk; aCls = useBaseA ? "conditional" : null; }
        else if (!hasBen && !dropR && cands.every((x) => prunable(x.cls))) { const cCls: EvidenceClass = cands.some((x) => x.cls === "conditional") ? "conditional" : "proven"; if (hasGuarA) { A = Math.min(...cands.map((x) => x.v)); aCls = cCls; } else if (baseAOk) { A = Math.min(...cands.map((x) => x.v)); useBaseA = true; aCls = "conditional"; } }
        const prev = busFloors[nid], f = forcedNodes.has(nid);
        busFloors[nid] = !prev ? { A, useBaseA, aCls, B, bCls, forced: f } : { A: prev.A !== null && A !== null ? Math.min(prev.A, A) : null, useBaseA: prev.useBaseA && useBaseA, aCls: prev.aCls && aCls ? weak(prev.aCls, aCls) : null, B: Math.min(prev.B, B), bCls: prev.bCls && bCls ? weak(prev.bCls, bCls) : null, forced: prev.forced || f };
      }
    }
  }
  return { infeasible, infeasibleClass, infeasibleReason, deficits, busFloors, dispFloorUs, dispFloorClass };
}
