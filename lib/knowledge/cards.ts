/** Computed mechanism cards (coherent <=12 obs unless same kernel), whole-part cards, and per-GPU six states. */

import { stemsMatch } from "../levernotes.ts";
import type { Observation } from "./ingest.ts";

export type CardState = "unmeasured" | "version_lost" | "contradictory" | "lost_here" | "at_limit" | "won_here";
export const CARD_STATES: readonly CardState[] = ["unmeasured", "version_lost", "contradictory", "lost_here", "at_limit", "won_here"];
export interface GpuState { state: CardState; isOpen: boolean; obsCount: number; distinctServerRejects: number; roofPct?: number; headroomPct?: number; roofSource?: string; }
export interface Card {
  id: string; kernelKind: string; changes: string[]; allChanges: string[]; stems: string[];
  gpus: string[]; formats: string[]; rungs: string[]; state: CardState; isOpen: boolean; byGpu: Record<string, GpuState>;
  partScope?: boolean; partKind?: "closed" | "lesson" | "ceiling"; partTags: string[];
  distinctServerRejects: number; differsBy: string[]; conditions: string[]; caveats: string[]; reopenIf: string[];
  roofPct?: number; headroomPct?: number; roofSource?: string;
  latestTs: string; observations: Observation[]; tokens: Set<string>;
}

const ALGO = new Set(["fusion", "spec_decode", "batching", "sparsity", "comm_sync", "concurrent", "persistent", "kv_cache", "wmma_mfma", "layout", "gating", "math_approx", "launch_host"]);
const GENERIC = new Set("moe gemv gemm attn attention norm rope router comm lds lut wmma mfma fuse fused fusion draft spec speculative mtp cache tile tiling batch batched prefill decode verify kernel layer weight weights died closed rejected kept parked valid regressed measured paper gpu run runs pair clean exact pass fail round cold warm asan ulp bit tok gfx1201 gfx1151 r9700 igpu option plan phase step steps extra small large fast slow short long mid high low".split(" "));
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9_]+/g, "-").replace(/^-|-$/g, "").slice(0, 36) || "card";
const normVer = (o: Observation) => `${o.lever.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}|${(o.mechanism ?? "").toLowerCase().slice(0, 40)}`;
const anchorStem = (o: Observation) => o.features.stems.find((s) => s.length >= 4);
const scopeKey = (o: Observation) => `${o.features.gpu ?? `ws:${o.workspace}`}|${o.features.formats[0] ?? ""}|${anchorStem(o) ?? ""}`;
const uniq = (xs: Iterable<string>) => [...new Set([...xs].filter(Boolean))].sort();
const distToks = (o: Observation) => o.features.tokens.filter((t) => !GENERIC.has(t) && !/^\d+pair/.test(t));

function findDifferences(kept: Observation[], rej: Observation[], diverged: boolean): string[] {
  const d: string[] = [], diff = (a: string[], b: string[]) => a.length > 0 && b.length > 0 && a.some((x) => !b.includes(x));
  if (diff(uniq(kept.map((o) => o.features.gpu ?? "")), uniq(rej.map((o) => o.features.gpu ?? "")))) d.push("gpu");
  if (diverged || diff(uniq(kept.map((o) => o.features.rung)), uniq(rej.map((o) => o.features.rung)))) d.push("rung(bench vs server)");
  if (diff(uniq(kept.flatMap((o) => o.features.formats)), uniq(rej.flatMap((o) => o.features.formats)))) d.push("format");
  if (diff(uniq(kept.map((o) => o.workspace)), uniq(rej.map((o) => o.workspace)))) d.push("workspace/regime");
  return d.length ? d : ["conditions/regime"];
}

function computeState(measured: Observation[], k: string, ch: string[], partKind?: Card["partKind"]) {
  const silicon = measured.filter((o) => o.features.rung === "server" || o.features.rung === "bench");
  const kept = silicon.filter((o) => o.outcome === "kept"), rej = silicon.filter((o) => o.outcome === "rejected"), diverged = measured.some((o) => o.features.benchDiverged);
  let roofPct: number | undefined, roofSource: string | undefined;
  for (const o of measured) if (o.roofPct !== undefined) { roofPct = o.roofPct; roofSource = o.roofSource ?? o.source; }
  const headroomPct = roofPct !== undefined ? Math.max(0, Math.round((100 - roofPct) * 10) / 10) : undefined;
  const byScope = new Map<string, Set<string>>();
  for (const o of rej) if (o.features.rung === "server" && !o.features.implDefect && o.heldFixed && (o.disproof || o.summary.length >= 16)) {
    const sk = scopeKey(o); let set = byScope.get(sk); if (!set) { set = new Set(); byScope.set(sk, set); } set.add(normVer(o));
  }
  const distinctServerRejects = Math.max(0, ...[...byScope.values()].map((s) => s.size));
  const cleanSrv = silicon.filter((o) => o.features.rung === "server" && !o.features.implDefect), isAlgo = ch.some((c) => ALGO.has(c));
  const specific = Boolean(partKind) || (k !== "other" && ch.length > 0 && !(ch.length === 1 && ch[0] === k));
  const atLimit = specific && !isAlgo && cleanSrv.some((o) => o.roofPct !== undefined && o.roofPct >= 95) && !cleanSrv.some((o) => o.roofPct !== undefined && o.roofPct < 90);

  let state: CardState, differsBy: string[] = [];
  if (partKind === "lesson") state = silicon.length ? "won_here" : "unmeasured";
  else if (partKind === "closed") state = measured.some((o) => o.outcome === "inconclusive") ? "contradictory" : "lost_here";
  else if (partKind === "ceiling") state = roofPct !== undefined && roofPct >= 95 ? "at_limit" : "version_lost";
  else if (!silicon.length) state = "unmeasured";
  else if ((kept.length > 0 && rej.length > 0) || diverged) { state = "contradictory"; differsBy = findDifferences(kept, rej, diverged); }
  else if (kept.length > 0) state = "won_here";
  else if (atLimit) state = "at_limit";
  else if (specific && distinctServerRejects >= 3) state = "lost_here";
  else state = "version_lost";

  const isOpen = partKind === "lesson" ? true : state !== "lost_here" && state !== "at_limit";
  return { state, isOpen, distinctServerRejects, differsBy, roofPct, headroomPct, roofSource };
}

/** Cluster records inside one (kernelKind, changes) bucket into coherent cards (<=12 obs unless same kernel stem). */
function subCluster(list: Observation[], k: string, ch: string[]): Array<{ subKey: string; list: Observation[] }> {
  const genericBucket = k === "other" || !ch.length || (ch.length === 1 && ch[0] === k);
  if (!genericBucket && list.length <= 12) return [{ subKey: "", list }];
  const clusters: Array<{ anchor?: string; coreToks: Set<string>; list: Observation[] }> = [];
  for (const o of list) {
    const dt = distToks(o), st = anchorStem(o);
    let best = -1, bestScore = 0;
    for (let i = 0; i < clusters.length; i++) {
      const cl = clusters[i];
      if (st && cl.anchor && stemsMatch(st, cl.anchor)) { best = i; bestScore = 10; break; }
      if (cl.list.length >= 12) continue;
      let sh = 0; for (const t of dt) if (cl.coreToks.has(t)) sh++;
      const jac = sh / Math.max(1, dt.length + cl.coreToks.size - sh);
      const ok = genericBucket ? (jac >= 0.25 || (sh >= 3 && jac >= 0.16)) : (jac >= 0.15 || (sh >= 2 && jac >= 0.1));
      if (ok && jac + sh * 0.05 > bestScore) { bestScore = jac + sh * 0.05; best = i; }
    }
    if (best >= 0) clusters[best].list.push(o);
    else clusters.push({ anchor: st, coreToks: new Set(dt), list: [o] });
  }
  if (!genericBucket && clusters.length > 1) {
    const packed: typeof clusters = [];
    const big = clusters.filter((cl) => cl.list.length >= 3), small = clusters.filter((cl) => cl.list.length < 3);
    packed.push(...big);
    for (const sm of small) {
      const sPhase = sm.list[0].features.phase, sCh = sm.list[0].features.changes;
      let bi = -1, bs = -1;
      for (let i = 0; i < packed.length; i++) {
        const p = packed[i];
        if (p.list.length + sm.list.length > 10) continue;
        const pPhase = p.list[0].features.phase;
        if (sPhase && pPhase && sPhase !== pPhase) continue;
        let sc = (sPhase && sPhase === pPhase ? 2 : 0) + (sm.list[0].features.gpu && sm.list[0].features.gpu === p.list[0].features.gpu ? 1 : 0);
        for (const c of sCh) if (p.list[0].features.changes.includes(c)) sc += 0.5;
        for (const t of sm.coreToks) if (p.coreToks.has(t)) sc += 2;
        if (sc > bs) { bs = sc; bi = i; }
      }
      if (bi >= 0) packed[bi].list.push(...sm.list);
      else packed.push(sm);
    }
    clusters.length = 0; clusters.push(...packed);
  }
  return clusters.map((cl) => {
    if (clusters.length === 1 && !genericBucket) return { subKey: "", list: cl.list };
    const freq = new Map<string, number>();
    for (const o of cl.list) for (const t of distToks(o)) if (t.length >= 4) freq.set(t, (freq.get(t) ?? 0) + 1);
    const topTok = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
    return { subKey: cl.anchor ? `@${cl.anchor}` : topTok ?? slug(cl.list[0].lever).slice(0, 18), list: cl.list };
  });
}

export function buildCards(observations: Observation[]): Card[] {
  const buckets = new Map<string, { k: string; ch: string[]; list: Observation[] }>(), gotchas: Observation[] = [], partObs: Observation[] = [];
  for (const o of observations) {
    if (o.outcome === "gotcha") { gotchas.push(o); continue; }
    if (o.partScope) { partObs.push(o); continue; }
    const f = o.features, k = f.kernelKind, ch = [...f.primaryChanges.slice(0, 2)].sort(), chKey = ch.join("+") || "misc", st = anchorStem(o);
    const bKey = k !== "other" && ch.length ? `${k}:${chKey}` : st ? `${k}:@${st}:${chKey}` : `${k}:${chKey}`;
    let b = buckets.get(bKey); if (!b) { b = { k, ch, list: [] }; buckets.set(bKey, b); }
    b.list.push(o);
  }

  const rawCards: Array<{ key: string; k: string; ch: string[]; list: Observation[]; partScope?: boolean; partKind?: Card["partKind"] }> = [];
  for (const { k, ch, list } of buckets.values()) {
    for (const sub of subCluster(list, k, ch)) {
      const key = ch.length ? `${k}:${ch.join("+")}${sub.subKey ? `:${sub.subKey}` : ""}` : `${k}:${sub.subKey || "misc"}`;
      rawCards.push({ key, k, ch, list: sub.list });
    }
  }
  const partMap = new Map<string, Observation[]>();
  for (const o of partObs) {
    const pk = o.origin === "lessons" ? (o.id.split("#").pop() ?? o.id) : `${o.partKind}:${anchorStem(o) ?? slug(o.lever).slice(0, 22)}`;
    let a = partMap.get(pk); if (!a) { a = []; partMap.set(pk, a); } a.push(o);
  }
  for (const [pk, list] of partMap) rawCards.push({ key: pk, k: list[0].features.kernelKind, ch: list[0].features.primaryChanges.slice(0, 2), list, partScope: true, partKind: list[0].partKind });

  // Attach gotchas strictly by exact kernel stem match as caveats (never inflating observation counts).
  const stemToCards = new Map<string, number[]>();
  for (let i = 0; i < rawCards.length; i++) if (!rawCards[i].partScope) for (const o of rawCards[i].list) for (const s of o.features.stems) {
    let a = stemToCards.get(s); if (!a) { a = []; stemToCards.set(s, a); } if (!a.includes(i)) a.push(i);
  }
  const extraCaveats = new Map<number, string[]>();
  for (const g of gotchas) for (const s of g.features.stems) for (const idx of stemToCards.get(s) ?? []) {
    let a = extraCaveats.get(idx); if (!a) { a = []; extraCaveats.set(idx, a); }
    if (a.length < 4) a.push(`${g.summary} [${g.source}]`);
  }

  const usedIds = new Map<string, number>(), cards: Card[] = [];
  for (let idx = 0; idx < rawCards.length; idx++) {
    const { key, k, ch, list: unsorted, partScope, partKind } = rawCards[idx];
    const list = [...unsorted].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    const st = computeState(list, k, ch, partKind);
    const gpus = uniq(list.map((o) => o.features.gpu ?? "")), formats = uniq(list.flatMap((o) => o.features.formats));
    const stems = uniq(list.flatMap((o) => o.features.stems)), allChanges = uniq(list.flatMap((o) => o.features.changes));
    const byGpu: Record<string, GpuState> = {};
    for (const gpu of gpus) {
      const sub = list.filter((o) => o.features.gpu === gpu), gs = computeState(sub, k, ch, partKind);
      byGpu[gpu] = { state: gs.state, isOpen: gs.isOpen, obsCount: sub.length, distinctServerRejects: gs.distinctServerRejects, roofPct: gs.roofPct, headroomPct: gs.headroomPct, roofSource: gs.roofSource };
    }
    const hints = uniq(list.flatMap((o) => o.reopenHints ?? []));
    const reopenIf = st.state === "at_limit" ? ["algorithmic lever lowering bytes/FLOPs", "different GPU/format or new SDK roof"]
      : st.state === "lost_here" ? [...(hints.length ? [`reopened by: ${hints.join(", ")}`] : []), ...(gpus.length ? [`GPU != ${gpus.join("/")}`] : []), ...(formats.length ? [`format != ${formats.slice(0, 3).join("/")}`] : []), "new SDK, champion/package, or workload"]
      : st.state === "won_here" ? (partKind === "lesson" ? ["general lesson — check holds-if on this GPU/workload"] : ["re-verify on different GPU, format, SDK or workload"])
      : st.state === "contradictory" ? [`open — split by ${st.differsBy.join(", ") || "conditions"}`]
      : st.state === "version_lost" ? ["open (<3 clean server versions)"]
      : ["open — needs timed silicon run"];
    const baseId = slug(key), n = (usedIds.get(baseId) ?? 0) + 1; usedIds.set(baseId, n);
    const tokens = new Set<string>(); for (const o of list) for (const t of o.features.tokens) tokens.add(t);
    const partTags = uniq(list.flatMap((o) => [...(o.partTags ?? []), o.features.kernelKind !== "other" ? o.features.kernelKind : "", ...o.features.concerns]));
    cards.push({
      id: n === 1 ? baseId : `${baseId}-${n}`, kernelKind: k, changes: ch.length ? ch : allChanges.slice(0, 2), allChanges, stems, gpus, formats,
      rungs: uniq(list.map((o) => o.features.rung)), state: st.state, isOpen: st.isOpen, byGpu, partScope, partKind, partTags,
      distinctServerRejects: st.distinctServerRejects, differsBy: st.differsBy, conditions: uniq(list.map((o) => o.heldFixed ?? "")).slice(0, 3),
      caveats: uniq([...(extraCaveats.get(idx) ?? []), ...list.filter((o) => o.outcome === "rejected" && o.features.implDefect).map((o) => `impl defect: ${o.summary} [${o.source}]`)]).slice(0, 4),
      reopenIf, roofPct: st.roofPct, headroomPct: st.headroomPct, roofSource: st.roofSource, latestTs: list[list.length - 1]?.ts ?? "", observations: list, tokens,
    });
  }
  return cards;
}
