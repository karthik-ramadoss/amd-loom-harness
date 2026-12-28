/** Shared resources for Step 2b: T = max(A, B) + k * min(A, B), capacity/displacement, and sound k = 0 bounds. */
import { type EvidenceClass, mayPrune } from "./evidence.ts";
import { unitScale } from "./model.ts";

export type ResourceKind = "bus" | "cache" | "registers" | "other";
export interface SharedResource {
  id: string; kind: ResourceKind; device?: string; rate?: number; rateClass?: EvidenceClass;
  capacity?: number; capacityUnit?: string; capacityClass?: EvidenceClass;
  cachedUs?: Record<string, number>; cachedUsClass?: EvidenceClass; baseUse?: Record<string, number>;
  k?: { lo?: number; mid: number; hi?: number; source: string; condition?: string };
  overCapacity?: { mode: "infeasible" | "displace"; usPerUnit?: number; targetNode?: string; class?: EvidenceClass; source?: string };
  source: string;
}
export interface ResourceUse { resource: string; node: string; amount: number; unit: string; fromNode?: string; toNode?: string; cachedUs?: number; condition?: string; }
export interface ResourceDeficit { resource: string; node: string; needed: number; capacity: number; missing: number; }
export interface BusNodeSpec { A: number | null; B: number; k: number; }
export interface BusFloorSpec { A: number | null; useBaseA: boolean; B: number; cls: EvidenceClass; forced: boolean; }
export interface SharedEvalResult { feasible: boolean; deficits: ResourceDeficit[]; busNodes: Record<string, BusNodeSpec>; dispAddUs: Record<string, number>; usesPredictedK: boolean; conditions: string[]; }
export interface SharedBoundResult { infeasible: boolean; infeasibleClass?: EvidenceClass; infeasibleReason?: string; deficits: ResourceDeficit[]; busFloors: Record<string, BusFloorSpec>; dispFloorUs: Record<string, number>; dispFloorClass: Record<string, EvidenceClass>; }

export const toResUnits = (amount: number, unit: string): number => amount * (unitScale("bytes", unit) ?? unitScale("time", unit) ?? 1);
const defUnit = (r: SharedResource) => r.capacityUnit ?? (r.kind === "bus" || r.kind === "cache" ? "B" : "count");
const kAt = (k: SharedResource["k"], q: "lo" | "mid" | "hi"): number => !k ? 0 : q === "mid" ? k.mid : q === "lo" ? Math.max(k.lo ?? k.mid, k.hi ?? k.mid) : Math.min(k.lo ?? k.mid, k.hi ?? k.mid);
const spanNodes = (u: ResourceUse, order: string[], pos: Map<string, number>): string[] => {
  const a = u.fromNode ? pos.get(u.fromNode) : undefined, b = u.toNode ? pos.get(u.toNode) : undefined;
  return a !== undefined && b !== undefined ? order.slice(Math.min(a, b), Math.max(a, b) + 1) : [u.node];
};
function peakOver(r: SharedResource, posUses: ResourceUse[], negUses: ResourceUse[], order: string[], pos: Map<string, number>) {
  const cap = toResUnits(r.capacity!, defUnit(r)), load = new Map<string, number>(), touched = new Set<string>();
  const add = (list: ResourceUse[], sign: 1 | -1 | 0) => {
    for (const u of list) { const a = toResUnits(u.amount, u.unit); if ((sign === 1 && a <= 0) || (sign === -1 && a >= 0)) continue; for (const nid of spanNodes(u, order, pos)) { touched.add(nid); load.set(nid, (load.get(nid) ?? 0) + a); } }
  };
  if (posUses === negUses) add(posUses, 0); else { add(posUses, 1); add(negUses, -1); }
  let over = 0, node = "";
  for (const nid of touched) { const o = (r.baseUse?.[nid] ?? 0) + (load.get(nid) ?? 0) - cap; if (o > over) { over = o; node = nid; } }
  return { cap, over, node };
}

export function evalShared(resources: SharedResource[], uses: ResourceUse[], nodeOrder: string[], q: "lo" | "mid" | "hi"): SharedEvalResult {
  const pos = new Map(nodeOrder.map((id, i) => [id, i])), deficits: ResourceDeficit[] = [], conditions: string[] = [];
  const busNodes: Record<string, BusNodeSpec> = {}, dispAddUs: Record<string, number> = {};
  let feasible = true, usesPredictedK = false;
  for (const r of resources) {
    const ru = uses.filter((u) => u.resource === r.id); if (!ru.length) continue;
    for (const u of ru) if (u.condition && !conditions.includes(u.condition)) conditions.push(u.condition);
    if (r.capacity !== undefined) {
      const { cap, over, node } = peakOver(r, ru, ru, nodeOrder, pos);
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

/** Sound pruning bound for shared resources. NEVER uses k > 0 (only k = 0: max(A_min, B_min)). */
export function boundShared(resources: SharedResource[], usedUses: ResourceUse[], openUses: ResourceUse[], nodeOrder: string[], benTimeNodes: Set<string>, dropped: Set<string>): SharedBoundResult {
  const pos = new Map(nodeOrder.map((id, i) => [id, i])), deficits: ResourceDeficit[] = [];
  const busFloors: Record<string, BusFloorSpec> = {}, dispFloorUs: Record<string, number> = {}, dispFloorClass: Record<string, EvidenceClass> = {};
  let infeasible = false, infeasibleClass: EvidenceClass | undefined, infeasibleReason: string | undefined;
  for (const r of resources) {
    const uu = usedUses.filter((u) => u.resource === r.id), ou = openUses.filter((u) => u.resource === r.id), all = [...uu, ...ou];
    if (!all.length) continue;
    if (r.capacity !== undefined && r.capacityClass && mayPrune(r.capacityClass) && !dropped.has(r.id)) {
      const { cap, over, node } = peakOver(r, uu, all, nodeOrder, pos);
      if (over > 1e-9) {
        if (r.overCapacity?.mode === "displace" && r.overCapacity.usPerUnit != null) { const dc = r.overCapacity.class ?? r.capacityClass; if (mayPrune(dc)) { const t = r.overCapacity.targetNode ?? node; dispFloorUs[t] = (dispFloorUs[t] ?? 0) + over * r.overCapacity.usPerUnit; dispFloorClass[t] = dc; } }
        else { infeasible = true; infeasibleClass = r.capacityClass; infeasibleReason = `resource ${r.id} over capacity on ${node} by ${over.toFixed(1)}`; deficits.push({ resource: r.id, node, needed: cap + over, capacity: cap, missing: over }); }
      }
    }
    if (r.kind === "bus" && r.rate && r.rate > 0 && r.rateClass && mayPrune(r.rateClass) && !dropped.has("rate") && !dropped.has(r.id)) {
      const forcedNodes = new Set(uu.map((u) => u.node));
      for (const nid of new Set(all.map((u) => u.node))) {
        const posU = uu.filter((u) => u.node === nid).reduce((s, u) => s + Math.max(0, toResUnits(u.amount, u.unit)), 0);
        const negAll = all.filter((u) => u.node === nid).reduce((s, u) => s + Math.min(0, toResUnits(u.amount, u.unit)), 0);
        const B = (Math.max(0, (r.baseUse?.[nid] ?? 0) + posU + negAll) / r.rate) * 1e6;
        const cands = [r.cachedUs?.[nid], ...all.filter((u) => u.node === nid).map((u) => u.cachedUs)].filter((x): x is number => x !== undefined);
        const rawA = cands.length ? Math.min(...cands) : null, hasBen = benTimeNodes.has(nid), A = hasBen ? null : rawA;
        const useBaseA = !hasBen && negAll >= 0 && rawA === null && !dropped.has("time-kept");
        const cls: EvidenceClass = (A !== null || useBaseA) && (r.cachedUsClass === "conditional" || r.rateClass === "conditional" || useBaseA) ? "conditional" : r.rateClass;
        if (!busFloors[nid] || B > busFloors[nid].B) busFloors[nid] = { A, useBaseA, B, cls, forced: forcedNodes.has(nid) };
      }
    }
  }
  return { infeasible, infeasibleClass, infeasibleReason, deficits, busFloors, dispFloorUs, dispFloorClass };
}
