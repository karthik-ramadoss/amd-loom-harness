/** Per-part & per-group family limits, required budgets, tipping points, and certificates (`Step 2a`). */
import { CERTIFICATE_FORMAT_VERSION, type AnswerSteps, type CertAssumption, type Certificate, type EvidenceClass, type EvidenceScope, type OrderKind, type TippingPoint, type Workload, classify, levelToClass } from "./evidence.ts";
import { type ExecutionModel, type ModelEdge, type Quantity, type StepTable, isColumnRef, unitScale } from "./model.ts";
import { type GraphData, analyzeGraph, checkExclusiveOrder, overlapEdges } from "./replay.ts";

export interface GroupLimitSpec {
  device: string; group: string; bytes?: number; bytesByRows?: Record<string, number>;
  readElsewhereBytes?: number; readElsewhereBy?: string[]; cacheBytes?: number;
  rateBytesPerSec: number; rateClass: EvidenceClass; source: string;
}
export interface LimitsOptions { targets?: number[]; groupLimits?: GroupLimitSpec[]; recordingPath?: string; recordingSha256?: string; }
export interface Contradiction {
  device: string; group: string; stepsBelow: number; totalSteps: number; runSteps: number; notRunSteps: number;
  maxRatio: number; worstStep: number; recordedUs: number; limitUs: number; source: string; message: string;
}
export interface RequiredBudget { feasibleAtZero: boolean; maxUs: number | null; shareOfToday: number | null; shareOfLimit: number | null; }
export interface TargetOutcome {
  targetPct: number; status: "excluded" | "open" | "unknown"; atZero: "excluded" | "open"; atLimit: "excluded" | "open" | "unknown" | null;
  result: string; worth: string; required: RequiredBudget; need: { totalNs: number; fromParts: string[]; note: string } | null;
  tips: TippingPoint | null; certificate: Certificate | null;
}
export interface FamilyLimitRow {
  device: string; group: string; parts: string[]; busyMs: number; gainAtZero: number; gainAtLimit: number | null; limitMeanUs: number | null;
  notRunSteps: number; class: EvidenceClass; scope: EvidenceScope; reason: string; targets: Record<number, TargetOutcome>;
}
export interface LimitsReport {
  project: string; steps: number; workload: Workload; baseStepMs: { program: number; profiler: number };
  targets: number[]; contradictions: Contradiction[]; families: FamilyLimitRow[];
}

interface OrderG { name: OrderKind; g: GraphData; pos: Int32Array; baseUs: number; }
interface EvalRes { gain: number; baseUs: number; newUs: number; order: OrderKind; crit: Float64Array | null; }
const VALID_CLASSES = new Set<EvidenceClass>(["proven", "conditional", "predicted", "unknown"]);

function evalOrder(g: GraphData, durs: Float64Array[], S: number, trackCrit = false) {
  const N = durs.length, order = g.order!, preds = g.preds, end = new Float64Array(N), bp = new Int32Array(N), crit = trackCrit ? new Float64Array(N) : null;
  let total = 0;
  for (let s = 0; s < S; s++) {
    let mx = 0, sink = -1;
    for (let oi = 0; oi < N; oi++) {
      const u = order[oi], ps = preds[u]; let st = 0, pb = -1;
      for (let j = 0; j < ps.length; j++) { const p = ps[j], ep = end[p]; if (ep > st) { st = ep; pb = p; } }
      const eu = st + durs[u][s]; end[u] = eu; bp[u] = pb; if (eu > mx || sink < 0) { mx = eu; sink = u; }
    }
    total += mx; if (crit) for (let u = sink; u >= 0; u = bp[u]) crit[u] += durs[u][s];
  }
  return { meanUs: S ? total / S : 0, crit };
}

/** Sound per-step group-limit lower bound: `max(zeroBound, fullGroupChainKept + limArr[s])`. */
function evalGroupBound(o: OrderG, zeroDurs: Float64Array[], idxs: number[], limArr: Float64Array, S: number, trackCrit = false) {
  const N = zeroDurs.length, order = o.g.order!, preds = o.g.preds, fOrd = idxs.slice().sort((a, b) => o.pos[a] - o.pos[b]), m = fOrd.length;
  const fPos = fOrd.map((u) => o.pos[u]), tag = new Int32Array(N);
  let hasFull = m > 0;
  for (let k = 0; k < m - 1 && hasFull; k++) {
    tag[fOrd[k]] = k + 1;
    for (let oi = fPos[k] + 1; oi <= fPos[k + 1]; oi++) for (const p of preds[order[oi]]) if (tag[p] === k + 1) { tag[order[oi]] = k + 1; break; }
    if (tag[fOrd[k + 1]] !== k + 1) hasFull = false;
  }
  if (!hasFull) return evalOrder(o.g, zeroDurs, S, trackCrit);

  const endZ = new Float64Array(N), bpZ = new Int32Array(N), endG = new Float64Array(N), bpG = new Int32Array(N), crit = trackCrit ? new Float64Array(N) : null;
  let total = 0;
  for (let s = 0; s < S; s++) {
    let mxZ = 0, sinkZ = -1;
    for (let oi = 0; oi < N; oi++) {
      const u = order[oi], ps = preds[u]; let st = 0, pb = -1;
      for (let j = 0; j < ps.length; j++) { const p = ps[j], ep = endZ[p]; if (ep > st) { st = ep; pb = p; } }
      const eu = st + zeroDurs[u][s]; endZ[u] = eu; bpZ[u] = pb; if (eu > mxZ || sinkZ < 0) { mxZ = eu; sinkZ = u; }
    }
    const w = limArr[s];
    if (w <= 0) { total += mxZ; if (crit) for (let u = sinkZ; u >= 0; u = bpZ[u]) crit[u] += zeroDurs[u][s]; continue; }
    tag.fill(0);
    for (let oi = 0; oi <= fPos[0]; oi++) {
      const u = order[oi], ps = preds[u]; let st = 0, pb = -1;
      for (let j = 0; j < ps.length; j++) { const p = ps[j], ep = endG[p]; if (ep > st) { st = ep; pb = p; } }
      endG[u] = st + zeroDurs[u][s]; bpG[u] = pb;
    }
    let mxG = endG[fOrd[0]], sinkG = fOrd[0];
    for (let k = 0; k < m; k++) {
      const hi = k < m - 1 ? fPos[k + 1] : N - 1;
      tag[fOrd[k]] = k + 1;
      if (k === m - 1) { mxG = endG[fOrd[k]]; sinkG = fOrd[k]; }
      for (let oi = fPos[k] + 1; oi <= hi; oi++) {
        const u = order[oi], ps = preds[u]; let st = -1, pb = -1;
        for (let j = 0; j < ps.length; j++) { const p = ps[j]; if (tag[p] === k + 1 && endG[p] > st) { st = endG[p]; pb = p; } }
        if (st >= 0) { tag[u] = k + 1; const eu = st + zeroDurs[u][s]; endG[u] = eu; bpG[u] = pb; if (k === m - 1 && eu > mxG) { mxG = eu; sinkG = u; } }
      }
    }
    const winG = mxG + w > mxZ, bp = winG ? bpG : bpZ;
    total += winG ? mxG + w : mxZ;
    if (crit) for (let u = winG ? sinkG : sinkZ; u >= 0; u = bp[u]) crit[u] += zeroDurs[u][s];
  }
  return { meanUs: S ? total / S : 0, crit };
}

function lookupBytes(spec: GroupLimitSpec, T: number): number {
  if (!spec.bytesByRows) return spec.bytes ?? 0;
  if (spec.bytesByRows[String(T)] !== undefined) return spec.bytesByRows[String(T)];
  const ks = Object.keys(spec.bytesByRows).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!ks.length) return spec.bytes ?? 0;
  const c = Math.min(Math.max(T, ks[0]), ks[ks.length - 1]); let best = ks[0]; for (const k of ks) if (k <= c) best = k; return spec.bytesByRows[String(best)];
}
function answerStepsFromTable(table: StepTable): AnswerSteps {
  if (!table.text || table.text.length !== table.steps) return null;
  const counts = new Map<string, number>();
  for (let s = 0; s < table.steps; s++) { const l = table.text[s]?.trim(); if (!l) return null; counts.set(l, (counts.get(l) ?? 0) + 1); }
  return counts.size ? [...counts.values()].sort((a, b) => a - b) : null;
}

export function analyzeLimits(model: ExecutionModel, table: StepTable, opts: LimitsOptions = {}): LimitsReport {
  const targets = (opts.targets?.length ? opts.targets : [5, 10, 20]).slice().sort((a, b) => a - b);
  const N = model.nodes.length, S = table.steps, resUs = model.attribution.resolutionUs ?? 0;
  for (const sp of opts.groupLimits ?? []) if (!sp.rateClass || !VALID_CLASSES.has(sp.rateClass)) throw new Error(`groupLimit ${sp.device} ${sp.group}: rateClass is required`);
  const allE: ModelEdge[] = model.edges ?? [], realE = allE.filter((e) => !e.profilerOnly), gAll = analyzeGraph(model.nodes, allE, true);
  if (!gAll.order) throw new Error("cannot compute limits: graph contains a cycle");
  const gReal = allE.length === realE.length ? gAll : analyzeGraph(model.nodes, realE, true);
  const ex = gReal !== gAll ? checkExclusiveOrder(model.devices, model.nodes, gReal, gAll) : { errors: [], overlaps: [] };
  const ovE = gReal !== gAll && ex.overlaps.length ? overlapEdges(model.devices, model.nodes, realE, allE, ex.overlaps) : realE;
  const gOv = ovE === realE ? gReal : ovE.length === allE.length ? gAll : analyzeGraph(model.nodes, ovE, true);

  const baseDurs: Float64Array[] = new Array(N), nodeMean = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const n = model.nodes[i], sc = unitScale("time", n.time.unit)!, col = isColumnRef(n.time) ? table.columns[n.time.column] : null;
    const val = isColumnRef(n.time) ? 0 : (n.time as Quantity).value! * sc, arr = new Float64Array(S);
    let sum = 0; for (let s = 0; s < S; s++) { arr[s] = col ? col[s] * sc : val; sum += arr[s]; }
    baseDurs[i] = arr; nodeMean[i] = S ? sum / S : 0;
  }
  const mkOrd = (name: OrderKind, g: GraphData): OrderG => { const pos = new Int32Array(N); for (let oi = 0; oi < N; oi++) pos[g.order![oi]] = oi; return { name, g, pos, baseUs: evalOrder(g, baseDurs, S).meanUs }; };
  const orders: OrderG[] = [mkOrd("program", gReal)];
  if (gOv !== gReal && gOv !== gAll) orders.push(mkOrd("overlap", gOv));
  const profOrd = gAll === gReal ? orders[0] : mkOrd("profiler", gAll); if (gAll !== gReal) orders.push(profOrd);

  const specByKey = new Map((opts.groupLimits ?? []).map((sp) => [`${sp.device}\0${sp.group}`, sp]));
  const famMap = new Map<string, { device: string; group: string; idxs: number[] }>();
  for (let i = 0; i < N; i++) { const n = model.nodes[i], k = `${n.device}\0${n.group}`; (famMap.get(k) ?? famMap.set(k, { device: n.device, group: n.group, idxs: [] }).get(k)!).idxs.push(i); }
  const w = model.workload, workload: Workload = {
    name: w.name, chats: w.chats, answerSteps: answerStepsFromTable(table), package: `${model.package.name}@${model.package.hash}`,
    contextLength: Array.isArray(w.promptLengths) ? w.promptLengths.join(",") : String(w.promptLengths), sampling: typeof w.sampling === "string" ? w.sampling : JSON.stringify(w.sampling),
  };
  const contradictions: Contradiction[] = [], families: FamilyLimitRow[] = [];
  const workDurs = baseDurs.slice(), zeroArr = new Float64Array(S), scratch = Array.from({ length: N }, () => new Float64Array(S));
  const bestEval = (fn: (o: OrderG) => { meanUs: number; crit: Float64Array | null }): EvalRes => {
    let best: EvalRes = { gain: -Infinity, baseUs: orders[0].baseUs, newUs: orders[0].baseUs, order: orders[0].name, crit: null };
    for (const o of orders) { const r = fn(o), gain = r.meanUs > 0 ? o.baseUs / r.meanUs - 1 : Infinity; if (gain > best.gain) best = { gain, baseUs: o.baseUs, newUs: r.meanUs, order: o.name, crit: r.crit }; }
    return best;
  };

  for (const fam of famMap.values()) {
    const idxs = fam.idxs, idxSet = new Set(idxs), parts = idxs.map((i) => model.nodes[i].id), todayUs = idxs.reduce((a, i) => a + nodeMean[i], 0);
    for (const i of idxs) workDurs[i] = zeroArr;
    const zBest = bestEval((o) => evalOrder(o.g, workDurs, S, true));
    for (const i of idxs) workDurs[i] = baseDurs[i];

    const spec = specByKey.get(`${fam.device}\0${fam.group}`);
    let limBest: EvalRes | null = null, limMeanUs: number | null = null, limBytesMean: number | null = null, limDurs: Float64Array[] | null = null, limArr: Float64Array | null = null;
    let contradicted = false, limCls: EvidenceClass | null = null, limReason = "", notRunSteps = 0;
    const hasNodeFl = !spec && idxs.every((i) => isColumnRef(model.nodes[i].floor) || model.nodes[i].floor.value !== null);

    if (spec || hasNodeFl) {
      const flDurs = hasNodeFl ? idxs.map(() => new Float64Array(S)) : null, grpLim = spec ? new Float64Array(S) : null;
      let stepsBelow = 0, runSteps = 0, maxR = 0, worstS = 0, wRec = 0, wLim = 0, sumLim = 0, sumB = 0;
      for (let s = 0; s < S; s++) {
        let rec = 0, fl = 0; for (const i of idxs) rec += baseDurs[i][s];
        if (rec <= 0) { notRunSteps++; continue; }
        runSteps++;
        if (spec) { const b = lookupBytes(spec, Math.round(table.rows[s])); sumB += b; fl = (Math.max(0, b - (spec.readElsewhereBytes ?? 0) - (spec.cacheBytes ?? 0)) / spec.rateBytesPerSec) * 1e6; grpLim![s] = fl; }
        else for (let k = 0; k < idxs.length; k++) { const n = model.nodes[idxs[k]], v = baseDurs[idxs[k]][s] <= 0 ? 0 : (isColumnRef(n.floor) ? table.columns[n.floor.column][s] : (n.floor as Quantity).value!) * unitScale("time", n.floor.unit)!; flDurs![k][s] = v; fl += v; }
        sumLim += fl;
        if (fl > rec * 1.0001 + resUs) { stepsBelow++; const r = fl / rec; if (r > maxR) { maxR = r; worstS = s; wRec = rec; wLim = fl; } }
      }
      if (stepsBelow > 0) {
        contradicted = true;
        contradictions.push({ device: fam.device, group: fam.group, stepsBelow, totalSteps: S, runSteps, notRunSteps, maxRatio: maxR, worstStep: worstS, recordedUs: wRec, limitUs: wLim, source: spec ? spec.source : "node.floor", message: `CONTRADICTION: ${fam.device} ${fam.group} faster than limit in ${stepsBelow}/${runSteps} run steps${notRunSteps ? ` (${notRunSteps} not run)` : ""} (worst step ${worstS}: ${wRec.toFixed(1)} us < ${wLim.toFixed(1)} us)` });
      } else if (runSteps > 0) {
        limMeanUs = S ? sumLim / S : 0; limBytesMean = spec ? Math.round(sumB / runSteps) : null; limDurs = flDurs; limArr = grpLim;
        const fc = spec ? { class: spec.rateClass, reason: `group limit from ${spec.source}` } : classify(idxs.map((i) => ({ class: levelToClass(model.nodes[i].floor.level, "bound"), reason: model.nodes[i].floor.reason })));
        limCls = fc.class; limReason = fc.reason;
        if (spec) { for (const i of idxs) workDurs[i] = zeroArr; limBest = bestEval((o) => evalGroupBound(o, workDurs, idxs, grpLim!, S, true)); }
        else { for (let k = 0; k < idxs.length; k++) workDurs[idxs[k]] = flDurs![k]; limBest = bestEval((o) => evalOrder(o.g, workDurs, S, true)); }
        for (const i of idxs) workDurs[i] = baseDurs[i];
      }
    }

    const famCls = contradicted ? classify([{ class: "unknown", reason: "limit contradicts recording" }]) : classify([{ class: "conditional", reason: "unchanged parts kept as recorded" }, ...(limCls ? [{ class: limCls, reason: limReason }] : [])]);
    const otherIdxs = model.nodes.map((n, i) => (n.device !== fam.device ? i : -1)).filter((i) => i >= 0), keptParts = model.nodes.filter((_, i) => !idxSet.has(i)).map((n) => n.id);
    const gainWithErr = (e: number, useLim: boolean): number => {
      const f = 1 - e;
      for (const i of otherIdxs) { const b = baseDurs[i], dst = scratch[i]; for (let s = 0; s < S; s++) dst[s] = b[s] * f; workDurs[i] = dst; }
      const bAtE = orders.map((o) => evalOrder(o.g, workDurs, S).meanUs);
      for (let k = 0; k < idxs.length; k++) workDurs[idxs[k]] = useLim && limDurs ? limDurs[k] : zeroArr;
      let bg = -Infinity;
      for (let oi = 0; oi < orders.length; oi++) { const nm = useLim && limArr ? evalGroupBound(orders[oi], workDurs, idxs, limArr, S).meanUs : evalOrder(orders[oi].g, workDurs, S).meanUs; bg = Math.max(bg, nm > 0 ? bAtE[oi] / nm - 1 : Infinity); }
      for (const i of idxs) workDurs[i] = baseDurs[i]; for (const i of otherIdxs) workDurs[i] = baseDurs[i];
      return bg;
    };
    const fullErrCache: { z?: number; l?: number } = {}, fullErr = (u: boolean) => (u ? (fullErrCache.l ??= gainWithErr(1, true)) : (fullErrCache.z ??= gainWithErr(1, false)));

    const targetMap: Record<number, TargetOutcome> = {};
    for (const p of targets) {
      const frac = p / 100, atZero: "excluded" | "open" = zBest.baseUs * 100 < zBest.newUs * (100 + p) ? "excluded" : "open";
      const atLimit: TargetOutcome["atLimit"] = contradicted ? "unknown" : !limBest ? null : (limBest.baseUs * 100 < limBest.newUs * (100 + p) && famCls.mayPrune ? "excluded" : "open");
      const status: TargetOutcome["status"] = atZero === "excluded" ? "excluded" : contradicted ? "unknown" : atLimit === "excluded" ? "excluded" : "open";
      let required: RequiredBudget = { feasibleAtZero: false, maxUs: null, shareOfToday: null, shareOfLimit: null };
      if (atZero === "open" && todayUs > 0) {
        let lo = 0, hi = 1;
        for (let it = 0; it < 22; it++) { const mid = (lo + hi) / 2; for (const i of idxs) { const b = baseDurs[i], dst = scratch[i]; for (let s = 0; s < S; s++) dst[s] = b[s] * mid; workDurs[i] = dst; } if (bestEval((o) => evalOrder(o.g, workDurs, S)).gain >= frac) lo = mid; else hi = mid; }
        for (const i of idxs) workDurs[i] = baseDurs[i];
        const maxUs = lo * todayUs;
        required = { feasibleAtZero: true, maxUs, shareOfToday: lo, shareOfLimit: limMeanUs && limMeanUs > 0 ? maxUs / limMeanUs : null };
      }

      const useLim = atZero === "open" && atLimit === "excluded" && !!limBest, chosen = useLim ? limBest! : zBest, certCls: EvidenceClass = useLim ? famCls.class : "conditional", maxGainPct = chosen.gain * 100;
      const resultText = status === "excluded" ? `can't reach +${p}% alone, at most +${maxGainPct.toFixed(1)}% (${certCls}, traces, ${chosen.order})`
        : status === "unknown" ? `unknown for +${p}% alone (limit contradicts recording)` : `open for +${p}% alone (up to +${(zBest.gain * 100).toFixed(1)}% at zero${limBest ? `, +${(limBest.gain * 100).toFixed(1)}% at limit` : ""})`;
      let cert: Certificate | null = null, need: TargetOutcome["need"] = null, tips: TippingPoint | null = null;
      if (status === "excluded") {
        const todayNs = Math.round(chosen.baseUs * 1000), boundNs = Math.floor(chosen.newUs * 1000), targetNs = Math.floor((todayNs * 100) / (100 + p)), totalNs = Math.max(0, boundNs - targetNs);
        const fromParts = chosen.crit ? model.nodes.map((n, i) => ({ id: n.id, c: idxSet.has(i) ? 0 : chosen.crit![i] })).filter((x) => x.c > 0).sort((a, b) => b.c - a.c).map((x) => x.id) : keptParts;
        need = { totalNs, fromParts, note: `remove at least ${(totalNs / 1e6).toFixed(3)} ms/step from unchanged critical parts or break another assumption` };
        if (otherIdxs.length && (!useLim || limDurs || limArr) && fullErr(useLim) >= frac) {
          let lo = 0, hi = 1; for (let it = 0; it < 16; it++) { const mid = (lo + hi) / 2; if (gainWithErr(mid, useLim) >= frac) hi = mid; else lo = mid; }
          tips = { value: Math.round(hi * 1e4) / 1e4, unit: "fraction", description: `tips if other-device times are ${(hi * 100).toFixed(1)}% shorter` };
        }
        const aC = (id: string, kind: CertAssumption["kind"], on: string[], source: string, extra?: Partial<CertAssumption>): CertAssumption => ({ id, kind, on, class: "conditional", source, ...extra });
        const assumptions: CertAssumption[] = [
          aC("time-kept", "time-kept", keptParts, "recording"), aC("order-kept", "order-kept", ["*"], chosen.order),
          aC("placement-kept", "placement-kept", [fam.group, ...parts], "model"), aC("tokens-kept", "tokens-kept", ["*"], "recording"),
          aC("overlap-free", "overlap-free", [fam.device, fam.group, ...parts], "model"),
          aC("recording", "recording", ["*"], opts.recordingPath ?? "recording", { tips }), aC("complete", "complete", ["*"], "model"),
        ];
        if (useLim) {
          const src = spec ? spec.source : "node.floor", el = spec?.readElsewhereBytes ? `, read elsewhere=${Math.round(spec.readElsewhereBytes)}B by ${(spec.readElsewhereBy ?? ["elsewhere"]).join(",")}` : "";
          assumptions.push(aC("reads", "reads", [fam.group, ...parts], src, { text: spec ? `bytes=${Math.round(spec.bytes ?? limBytesMean ?? 0)}B${el}, cache=${Math.round(spec.cacheBytes ?? 0)}B` : limReason }), { id: "rate", kind: "rate", on: [fam.device], class: spec?.rateClass ?? limCls ?? "proven", source: src });
        }
        cert = {
          format: CERTIFICATE_FORMAT_VERSION, class: certCls, scope: "traces", order: chosen.order, workload, assumptions, need,
          claim: { targetPct: p, status: "excluded", result: resultText, worth: "not examined", maxGainPct: Math.round(maxGainPct * 100) / 100, todayNs, boundNs, targetNs },
          family: { device: fam.device, group: fam.group, parts, downTo: useLim ? "limit" : "zero", ...(useLim && spec ? { limitBytes: Math.round(spec.bytes ?? limBytesMean ?? 0), readElsewhereBytes: Math.round(spec.readElsewhereBytes ?? 0), cacheBytes: Math.round(spec.cacheBytes ?? 0), rateBytesPerSec: Math.round(spec.rateBytesPerSec) } : {}) },
          recording: { path: opts.recordingPath, sha256: opts.recordingSha256, steps: S, order: chosen.order },
        };
      }
      targetMap[p] = { targetPct: p, status, atZero, atLimit, result: resultText, worth: "not examined", required, need, tips, certificate: cert };
    }
    families.push({ device: fam.device, group: fam.group, parts, busyMs: todayUs / 1e3, gainAtZero: zBest.gain, gainAtLimit: limBest ? limBest.gain : null, limitMeanUs: limMeanUs, notRunSteps, class: famCls.class, scope: "traces", reason: famCls.reason, targets: targetMap });
  }
  families.sort((a, b) => b.gainAtZero - a.gainAtZero || b.busyMs - a.busyMs || a.group.localeCompare(b.group));
  return { project: model.project, steps: S, workload, targets, contradictions, families, baseStepMs: { program: orders[0].baseUs / 1e3, profiler: profOrd.baseUs / 1e3 } };
}

export function formatLimitsReport(rep: LimitsReport): string {
  const lines = rep.contradictions.map((c) => c.message);
  lines.push(`step (${rep.steps} steps): ${rep.baseStepMs.program.toFixed(2)} ms (program) to ${rep.baseStepMs.profiler.toFixed(2)} ms (profiler); targets: ${rep.targets.map((t) => `+${t}%`).join(", ")}`);
  lines.push(`family (device group)       busy ms | zero-time   | limit       | ${rep.targets.map((t) => `+${t}%`).join(" / ")} | class (scope) | worth`);
  for (const f of rep.families) {
    const z = `+${(f.gainAtZero * 100).toFixed(1)}%`.padStart(7), l = f.gainAtLimit === null ? (f.class === "unknown" ? "unknown" : "   -   ") : `+${(f.gainAtLimit * 100).toFixed(1)}%`.padStart(7);
    const st = rep.targets.map((t) => f.targets[t].status.padEnd(8)).join(" "), ex = rep.targets.some((t) => f.targets[t].status === "excluded");
    lines.push(`${f.device.padEnd(7)} ${f.group.padEnd(18)} ${f.busyMs.toFixed(2).padStart(7)} | ${z}     | ${l}     | ${st} | ${f.class} (${f.scope})${ex ? " | worth: not examined" : ""}`);
  }
  for (const f of rep.families) for (const t of rep.targets) {
    const o = f.targets[t];
    if (o.status === "open" && o.required.maxUs !== null) lines.push(`  required +${t}% ${f.device} ${f.group}: <= ${(o.required.maxUs / 1e3).toFixed(2)} ms (${(o.required.shareOfToday! * 100).toFixed(1)}% of today${o.required.shareOfLimit !== null ? `, ${(o.required.shareOfLimit * 100).toFixed(1)}% of limit` : ""})`);
    else if (o.status === "excluded" && o.need && (t === rep.targets[0] || f.targets[rep.targets[rep.targets.indexOf(t) - 1]]?.status !== "excluded")) lines.push(`  excluded +${t}% ${f.device} ${f.group}: need ${(o.need.totalNs / 1e6).toFixed(3)} ms/step${o.tips ? ` (tips ${(o.tips.value * 100).toFixed(1)}%)` : ""}; worth: ${o.worth}`);
  }
  return lines.join("\n");
}
