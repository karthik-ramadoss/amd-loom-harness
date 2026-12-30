/** Verify `discover limits` exclusions with the proved Lean `check_cert` (v2 format). */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { OrderKind } from "./evidence.ts";
import { type GroupLimitSpec, type LimitsOptions, type LimitsReport, analyzeLimits } from "./limits.ts";
import { type ExecutionModel, type ModelEdge, type Quantity, type StepTable, isColumnRef, unitScale } from "./model.ts";
import { type GraphData, analyzeGraph, checkExclusiveOrder, overlapEdges } from "./replay.ts";

export type VerifyStatus = "proved" | "refused" | "outside Lean" | "not checked";
export interface VerifyOptions extends LimitsOptions { checker?: string; env?: NodeJS.ProcessEnv; report?: LimitsReport; keepDir?: string; }
export interface VerifyEntry {
  targetPct: number; device: string; group: string; downTo: "zero" | "limit"; order: OrderKind; status: VerifyStatus; reason?: string;
  ours?: { chainNs: number; todayNs: number };
  checker?: { chainNs: number; todayNs: number; totalChainNs: string; totalTodayNs: string };
  hiddenOverlap?: { overlapNs: number; chainNs: number; todayNs: number };
  filePath?: string;
}
export interface VerifyReport {
  project: string; steps: number; targets: number[]; checker: string | null; exitCode: 0 | 1 | 3; wallMs: number;
  counts: { total: number; proved: number; refused: number; outsideLean: number; notChecked: number }; exclusions: VerifyEntry[];
}
export interface CertV2Build { text: string; headerPrefix: string; body: string; totNs: bigint; baseNs: bigint; clampSumNs: number; ovGapNs: bigint; outsideReason?: string; }
interface BuiltOrder { name: OrderKind; edges: Array<[number, number]>; topo: number[]; pos: Int32Array; preds: number[][]; succs: number[][]; }
interface Prepared { orders: BuiltOrder[]; ovOrder: BuiltOrder | null; overlapCount: number; baseDurs: Float64Array[]; }

const DEFAULT_CHECKER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../proofs/discover/.lake/build/bin/check_cert");
const snap = (x: number) => { const r = Math.round(x); return Math.abs(x - r) <= Math.max(1e-11, Math.abs(x) * 1e-13) ? r : x; };
const floorNs = (us: number) => Math.max(0, Math.floor(snap(us * 1000)));
const ceilNs = (us: number) => Math.max(0, Math.ceil(snap(us * 1000)));
const isExecFile = (p: string) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } };

export function resolveChecker(explicit?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (explicit !== undefined && explicit !== "") { const p = path.resolve(explicit); return isExecFile(p) ? p : null; }
  if (env.LOOM_LEAN_CHECKER) { const p = path.resolve(env.LOOM_LEAN_CHECKER); return isExecFile(p) ? p : null; }
  return isExecFile(DEFAULT_CHECKER) ? DEFAULT_CHECKER : null;
}

function lookupBytes(spec: GroupLimitSpec, T: number): number {
  if (!spec.bytesByRows) return spec.bytes ?? 0;
  if (spec.bytesByRows[String(T)] !== undefined) return spec.bytesByRows[String(T)];
  const ks = Object.keys(spec.bytesByRows).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!ks.length) return spec.bytes ?? 0;
  const c = Math.min(Math.max(T, ks[0]), ks[ks.length - 1]); let best = ks[0]; for (const k of ks) if (k <= c) best = k; return spec.bytesByRows[String(best)];
}
function makeOrder(name: OrderKind, g: GraphData, rawEdges: ModelEdge[]): BuiltOrder {
  const N = g.order!.length, topo = g.order!, pos = new Int32Array(N), seen = new Set<number>(), edges: Array<[number, number]> = [];
  for (let i = 0; i < N; i++) pos[topo[i]] = i;
  for (const e of rawEdges) { const u = g.idx.get(e.from)!, v = g.idx.get(e.to)!, k = u * N + v; if (!seen.has(k)) { seen.add(k); edges.push([u, v]); } }
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const preds: number[][] = Array.from({ length: N }, () => []), succs: number[][] = Array.from({ length: N }, () => []);
  for (const [u, v] of edges) { preds[v].push(u); succs[u].push(v); }
  return { name, edges, topo, pos, preds, succs };
}

function prepareModel(model: ExecutionModel, table: StepTable): Prepared {
  const N = model.nodes.length, S = table.steps;
  const allE = model.edges ?? [], realE = allE.filter((e) => !e.profilerOnly), gAll = analyzeGraph(model.nodes, allE, true);
  if (!gAll.order) throw new Error("cannot verify limits: graph contains a cycle");
  const gReal = allE.length === realE.length ? gAll : analyzeGraph(model.nodes, realE, true);
  const ex = gReal !== gAll ? checkExclusiveOrder(model.devices, model.nodes, gReal, gAll) : { errors: [], overlaps: [] };
  const ovE = gReal !== gAll && ex.overlaps.length ? overlapEdges(model.devices, model.nodes, realE, allE, ex.overlaps) : realE;
  const gOv = ovE === realE ? gReal : ovE.length === allE.length ? gAll : analyzeGraph(model.nodes, ovE, true);
  const orders: BuiltOrder[] = [makeOrder("program", gReal, realE)];
  if (gOv !== gReal && gOv !== gAll) orders.push(makeOrder("overlap", gOv, ovE));
  if (gAll !== gReal) orders.push(makeOrder("profiler", gAll, allE));
  const ovOrder = ex.overlaps.length ? (orders.find((o) => o.name === "overlap") ?? orders.find((o) => o.name === "profiler") ?? null) : null;
  const baseDurs = Array.from({ length: N }, (_, i) => {
    const n = model.nodes[i], sc = unitScale("time", n.time.unit)!, col = isColumnRef(n.time) ? table.columns[n.time.column] : null;
    const val = isColumnRef(n.time) ? 0 : (n.time as Quantity).value! * sc, arr = new Float64Array(S);
    for (let s = 0; s < S; s++) arr[s] = col ? col[s] * sc : val; return arr;
  });
  return { orders, ovOrder, overlapCount: ex.overlaps.length, baseDurs };
}

function isTotallyOrdered(ord: BuiltOrder, ch: number[]): boolean {
  const tag = new Int32Array(ord.topo.length);
  for (let k = 0; k < ch.length - 1; k++) {
    tag[ch[k]] = k + 1;
    for (let oi = ord.pos[ch[k]] + 1; oi <= ord.pos[ch[k + 1]]; oi++) { const u = ord.topo[oi]; for (const p of ord.preds[u]) if (tag[p] === k + 1) { tag[u] = k + 1; break; } }
    if (tag[ch[k + 1]] !== k + 1) return false;
  }
  return ch.length > 0;
}
function longestChain(ord: BuiltOrder, d: number[], hi = ord.topo.length - 1, target?: number): { sum: number; chain: number[] } {
  const N = ord.topo.length, best = new Float64Array(N), prev = new Int32Array(N).fill(-1); let mx = -1, sink = ord.topo[0];
  for (let oi = 0; oi <= hi; oi++) {
    const u = ord.topo[oi], ps = ord.preds[u]; let st = 0, pb = -1;
    for (let j = 0; j < ps.length; j++) { const p = ps[j]; if (best[p] > st) { st = best[p]; pb = p; } }
    best[u] = st + d[u]; prev[u] = pb; if (best[u] > mx) { mx = best[u]; sink = u; }
  }
  const end = target ?? sink, chain: number[] = []; for (let x = end; x >= 0; x = prev[x]) chain.push(x); chain.reverse();
  return { sum: best[end], chain };
}
function coveringChain(ord: BuiltOrder, ch: number[], d: number[]): { sum: number; chain: number[] } {
  const N = ord.topo.length, pre = longestChain(ord, d, ord.pos[ch[0]], ch[0]), chain = pre.chain, dp = new Float64Array(N), pv = new Int32Array(N); let sum = pre.sum;
  const runFrom = (s: number, hi: number, dst?: number) => {
    dp.fill(-1); pv.fill(-1); dp[s] = 0; let endU = s, bestV = 0;
    for (let oi = ord.pos[s] + 1; oi <= hi; oi++) {
      const u = ord.topo[oi], ps = ord.preds[u]; let bv = -1, bp = -1;
      for (let j = 0; j < ps.length; j++) { const p = ps[j]; if (dp[p] > bv) { bv = dp[p]; bp = p; } }
      if (bp >= 0) { dp[u] = bv + d[u]; pv[u] = bp; if (dp[u] > bestV) { bestV = dp[u]; endU = u; } }
    }
    const stop = dst ?? endU, seg: number[] = []; sum += dp[stop];
    for (let x = stop; x !== s; x = pv[x]) seg.push(x); for (let i = seg.length - 1; i >= 0; i--) chain.push(seg[i]);
  };
  for (let k = 0; k < ch.length - 1; k++) runFrom(ch[k], ord.pos[ch[k + 1]], ch[k + 1]);
  runFrom(ch[ch.length - 1], N - 1); return { sum, chain };
}
function makespanNs(ord: BuiltOrder, ns: number[]): number {
  const end = new Float64Array(ord.topo.length); let mx = 0;
  for (let oi = 0; oi < ord.topo.length; oi++) { const u = ord.topo[oi]; let st = 0; for (const p of ord.preds[u]) if (end[p] > st) st = end[p]; const eu = st + ns[u]; end[u] = eu; if (eu > mx) mx = eu; }
  return mx;
}

function inflateForToday(ord: BuiltOrder, ns: number[], uStar: number, targetMs: number): number {
  const N = ord.topo.length, pre = new Float64Array(N), suf = new Float64Array(N);
  for (let oi = 0; oi < N; oi++) { const u = ord.topo[oi]; let st = 0; for (const p of ord.preds[u]) { const ep = pre[p] + ns[p]; if (ep > st) st = ep; } pre[u] = st; }
  for (let oi = N - 1; oi >= 0; oi--) { const u = ord.topo[oi]; let sf = 0; for (const v of ord.succs[u]) { const ev = ns[v] + suf[v]; if (ev > sf) sf = ev; } suf[u] = sf; }
  const need = targetMs - pre[uStar] - suf[uStar]; if (need > ns[uStar]) ns[uStar] = need;
  return makespanNs(ord, ns);
}

function buildStepBody(
  model: ExecutionModel, table: StepTable, baseDurs: Float64Array[], ord: BuiltOrder,
  idxs: number[], downTo: "zero" | "limit", spec: GroupLimitSpec | undefined, ovOrd?: BuiltOrder,
): Omit<CertV2Build, "text"> {
  const N = model.nodes.length, S = table.steps, ch = idxs.slice().sort((a, b) => ord.pos[a] - ord.pos[b]);
  const chSet = new Set(ch), hasFull = downTo === "limit" && isTotallyOrdered(ord, ch);
  if (downTo === "limit" && !spec && ch.length > 1 && !hasFull) {
    return { headerPrefix: "", body: "", totNs: 0n, baseNs: 0n, clampSumNs: 0, ovGapNs: 0n, outsideReason: `per-node floors across ${ch.length} parallel parts in ${ord.name} order. To cover it: extend Cert and check_sound with per-node floor bounds on changed parts instead of one group sum.` };
  }
  const flScales = !spec && downTo === "limit" ? ch.map((i) => ({ i, fl: model.nodes[i].floor, sc: unitScale("time", model.nodes[i].floor.unit)! })) : null;
  const lines = [...ord.edges.map(([u, v]) => `${u} ${v}`), ord.topo.join(" "), ch.join(" ")];
  const dFloor = new Array<number>(N), ns = new Array<number>(N), nsCeil = new Array<number>(N), inChain = new Uint8Array(N);
  let totNs = 0n, baseNs = 0n, ovGapNs = 0n, clampSumNs = 0;

  for (let s = 0; s < S; s++) {
    for (let u = 0; u < N; u++) { dFloor[u] = chSet.has(u) ? 0 : floorNs(baseDurs[u][s]); nsCeil[u] = ceilNs(baseDurs[u][s]); }
    const cz = longestChain(ord, dFloor);
    let recUs = 0, chSumCeil = 0;
    for (const u of ch) { recUs += baseDurs[u][s]; chSumCeil += nsCeil[u]; }
    let limNs = 0;
    if (downTo === "limit" && recUs > 0) {
      if (spec) {
        const net = BigInt(Math.floor(snap(lookupBytes(spec, Math.round(table.rows[s]))))) - BigInt(Math.ceil(snap(spec.readElsewhereBytes ?? 0))) - BigInt(Math.ceil(snap(spec.cacheBytes ?? 0)));
        const rate = BigInt(Math.ceil(snap(spec.rateBytesPerSec)));
        limNs = net > 0n && rate > 0n ? Number((net * 1_000_000_000n) / rate) : 0;
      } else if (flScales) {
        for (const { i, fl, sc } of flScales) if (baseDurs[i][s] > 0) limNs += floorNs((isColumnRef(fl) ? table.columns[fl.column][s] : (fl as Quantity).value!) * sc);
      }
      if (limNs > chSumCeil) { clampSumNs += limNs - chSumCeil; limNs = chSumCeil; }
    }
    let chain = cz.chain, lam = 0, lim = 0, bound = cz.sum;
    if (downTo === "limit" && limNs > 0 && hasFull) {
      const cg = coveringChain(ord, ch, dFloor);
      if (cg.sum + limNs > cz.sum) { chain = cg.chain; lam = 1; lim = limNs; bound = cg.sum + limNs; }
    }
    inChain.fill(0); for (const u of chain) inChain[u] = 1;
    for (let u = 0; u < N; u++) ns[u] = !chSet.has(u) && inChain[u] ? dFloor[u] : nsCeil[u];
    let ms = makespanNs(ord, ns);
    if (ovOrd && ch.length > 0) { const ovMs = Math.max(ms, makespanNs(ovOrd, nsCeil)); ovGapNs += BigInt(ovMs - ms); ms = inflateForToday(ord, ns, ch[0], ovMs); }
    if (ms <= 0) return { headerPrefix: "", body: "", totNs: 0n, baseNs: 0n, clampSumNs: 0, ovGapNs: 0n, outsideReason: `zero-duration step ${s}. To cover it: relax check_sound from positive per-step makespan (0 < ms) to positive total makespan across the run.` };
    totNs += BigInt(bound); baseNs += BigInt(ms);
    lines.push(ns.join(" "), `${lim} ${lam} 1`, `1 ${chain.length} ${chain.join(" ")}`);
  }
  return { headerPrefix: `${N} ${ord.edges.length} ${ch.length} ${S}`, body: `${lines.join("\n")}\n`, totNs, baseNs, clampSumNs, ovGapNs };
}

export function buildCertV2(
  model: ExecutionModel, table: StepTable, device: string, group: string, percent: number,
  opts: { order?: OrderKind; downTo?: "zero" | "limit"; groupLimit?: GroupLimitSpec } = {},
): CertV2Build {
  const prep = prepareModel(model, table), want = opts.order ?? "program";
  const ord = prep.orders.find((o) => o.name === want) ?? prep.orders[0];
  const idxs = model.nodes.map((n, i) => (n.device === device && n.group === group ? i : -1)).filter((i) => i >= 0);
  const b = buildStepBody(model, table, prep.baseDurs, ord, idxs, opts.downTo ?? "zero", opts.groupLimit);
  return { ...b, text: b.outsideReason ? "" : `v2\n${b.headerPrefix} ${percent}\n${b.body}` };
}

function runChecker(checker: string, filePath: string): { ok: boolean; chainNs?: bigint; todayNs?: bigint; detail: string } {
  let out = "", err = "", status = 0;
  try { out = execFileSync(checker, [filePath], { encoding: "utf-8", maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }); }
  catch (e: any) { status = typeof e?.status === "number" ? e.status : 1; out = String(e?.stdout ?? ""); err = String(e?.stderr ?? ""); }
  const m = out.match(/check=(true|false)\b[^\n]*\bchain_ns=(\d+)\s+today_ns=(\d+)/);
  if (status === 0 && m && m[1] === "true") return { ok: true, chainNs: BigInt(m[2]), todayNs: BigInt(m[3]), detail: out.trim() };
  return { ok: false, chainNs: m ? BigInt(m[2]) : undefined, todayNs: m ? BigInt(m[3]) : undefined, detail: (out.trim() || err.trim() || `exit ${status}`).split("\n")[0] };
}

export function verifyLimits(model: ExecutionModel, table: StepTable, opts: VerifyOptions = {}): VerifyReport {
  const t0 = performance.now(), S = table.steps, N = model.nodes.length;
  const rep = opts.report ?? analyzeLimits(model, table, opts);
  const checker = resolveChecker(opts.checker, opts.env), prep = prepareModel(model, table);
  const specByKey = new Map((opts.groupLimits ?? []).map((sp) => [`${sp.device}\0${sp.group}`, sp]));
  const famIdxs = new Map<string, number[]>();
  for (let i = 0; i < N; i++) { const k = `${model.nodes[i].device}\0${model.nodes[i].group}`; (famIdxs.get(k) ?? famIdxs.set(k, []).get(k)!).push(i); }
  const bodyCache = new Map<string, Omit<CertV2Build, "text">>();
  const getBody = (k: string, idxs: number[], downTo: "zero" | "limit", spec: GroupLimitSpec | undefined, ord: BuiltOrder, ovOrd?: BuiltOrder) => {
    const ck = `${k}\0${downTo}\0${ord.name}\0${ovOrd?.name ?? ""}`;
    return bodyCache.get(ck) ?? bodyCache.set(ck, buildStepBody(model, table, prep.baseDurs, ord, idxs, downTo, spec, ovOrd)).get(ck)!;
  };
  let scratchDir: string | null = null, keptAny = false;
  const ensureDir = () => (scratchDir ??= opts.keepDir ? (fs.mkdirSync(opts.keepDir, { recursive: true }), opts.keepDir) : fs.mkdtempSync(path.join(os.tmpdir(), "loom-verify-")));
  const exclusions: VerifyEntry[] = [], counts = { total: 0, proved: 0, refused: 0, outsideLean: 0, notChecked: 0 };
  const push = (e: VerifyEntry) => {
    exclusions.push(e);
    counts[e.status === "proved" ? "proved" : e.status === "refused" ? "refused" : e.status === "outside Lean" ? "outsideLean" : "notChecked"]++;
  };

  for (const fam of rep.families) {
    const fKey = `${fam.device}\0${fam.group}`, idxs = famIdxs.get(fKey) ?? [], spec = specByKey.get(fKey);
    for (const p of rep.targets) {
      const out = fam.targets[p]; if (!out || out.status !== "excluded" || !out.certificate) continue;
      counts.total++;
      const cert = out.certificate, downTo = cert.family.downTo, ordName = cert.order ?? "program";
      const ours = { chainNs: cert.claim.boundNs, todayNs: cert.claim.todayNs };
      const baseEntry = { targetPct: p, device: fam.device, group: fam.group, downTo, order: ordName, ours };
      let outside: string | undefined;
      if (!Number.isInteger(p) || p <= 0) outside = `non-integer target +${p}%. To cover it: extend Cert and check_sound to take a rational target ratio instead of Nat percent.`;
      else if (S <= 0) outside = "empty step table. To cover it: restrict to runs with at least one recorded step or relax check_sound's recordedSteps > 0 guard.";
      else if (downTo === "limit") {
        if (spec && spec.rateClass !== "proven") outside = `limit rate is ${spec.rateClass}, not proven. To cover it: prove a sound hardware upper bound on this rate, or extend Cert with a rate-uncertainty margin carried into the target bound.`;
        else if (!spec) { const bad = idxs.map((i) => model.nodes[i].floor.level).find((l) => l !== "proved"); if (bad) outside = `node.floor level is ${bad}, not proved. To cover it: prove each part's floor from hardware limits, or extend Cert with a floor-uncertainty margin carried into the target bound.`; }
      }
      if (outside) { push({ ...baseEntry, status: "outside Lean", reason: outside }); continue; }

      const byOrd = new Map<OrderKind, Omit<CertV2Build, "text">>();
      for (const ord of prep.orders) { const b = getBody(fKey, idxs, downTo, spec, ord); if (b.outsideReason) { outside = b.outsideReason; break; } byOrd.set(ord.name, b); }
      if (!outside && downTo === "limit" && !spec && idxs.length > 1) {
        const chB = byOrd.get(ordName)!, tol = N + 2 + Math.ceil(chB.clampSumNs / S);
        if (chB.baseNs * 100n >= chB.totNs * BigInt(100 + p) || Math.abs(Number(chB.totNs) / S - ours.chainNs) > tol) {
          outside = `per-node floors across ${idxs.length} parts do not reduce to one group sum. To cover it: extend Cert and check_sound with per-node floor bounds on changed parts instead of one group sum.`;
        }
      }
      if (outside) { push({ ...baseEntry, status: "outside Lean", reason: outside }); continue; }
      if (!checker) { push({ ...baseEntry, status: "not checked", reason: "no checker found" }); continue; }

      let failReason: string | undefined, failFile: string | undefined, shown: VerifyEntry["checker"], hidOv: VerifyEntry["hiddenOverlap"], ovOutside: string | undefined;
      for (const ord of prep.orders) {
        const b = byOrd.get(ord.name)!, fp = path.join(ensureDir(), `${`${fam.device}_${fam.group}_p${p}_${ord.name}`.replace(/[^a-zA-Z0-9._-]+/g, "_")}.v2.txt`);
        fs.writeFileSync(fp, `v2\n${b.headerPrefix} ${p}\n${b.body}`);
        const res = runChecker(checker, fp);
        if (!res.ok || res.chainNs === undefined || res.todayNs === undefined) { failReason = `${ord.name}: ${res.detail}`; failFile = fp; keptAny = true; break; }
        if (res.chainNs !== b.totNs || res.todayNs !== b.baseNs) { failReason = `${ord.name}: checker totals (${res.chainNs}/${res.todayNs}) != built (${b.totNs}/${b.baseNs})`; failFile = fp; keptAny = true; break; }
        if (ord.name === ordName) {
          const chS = Number(res.chainNs) / S, tdS = Number(res.todayNs) / S, tdTol = N + 2, chTol = N + 2 + Math.ceil(b.clampSumNs / S);
          if (Math.abs(tdS - ours.todayNs) > tdTol || Math.abs(chS - ours.chainNs) > chTol) { failReason = `${ord.name}: checker (${chS.toFixed(0)}/${tdS.toFixed(0)} ns) != ours (${ours.chainNs}/${ours.todayNs} ns)`; failFile = fp; keptAny = true; break; }
          shown = { chainNs: Math.round(chS), todayNs: Math.round(tdS), totalChainNs: String(res.chainNs), totalTodayNs: String(res.todayNs) };
        }
        fs.unlinkSync(fp);
      }
      if (!failReason && prep.ovOrder) {
        const bOv = getBody(fKey, idxs, downTo, spec, prep.orders[0], prep.ovOrder);
        if (bOv.outsideReason) ovOutside = bOv.outsideReason;
        else if (bOv.ovGapNs > 0n) {
          const fp = path.join(ensureDir(), `${`${fam.device}_${fam.group}_p${p}_hidden_overlap`.replace(/[^a-zA-Z0-9._-]+/g, "_")}.v2.txt`);
          fs.writeFileSync(fp, `v2\n${bOv.headerPrefix} ${p}\n${bOv.body}`);
          const res = runChecker(checker, fp);
          if (res.ok && res.chainNs === bOv.totNs && res.todayNs === bOv.baseNs) {
            fs.unlinkSync(fp);
            hidOv = { overlapNs: Math.round(Number(bOv.ovGapNs) / S), chainNs: Math.round(Number(res.chainNs) / S), todayNs: Math.round(Number(res.todayNs) / S) };
          } else if (!res.ok && res.chainNs === bOv.totNs && res.todayNs === bOv.baseNs && res.todayNs * 100n >= res.chainNs * BigInt(100 + p)) {
            fs.unlinkSync(fp);
            const missNs = Math.ceil(Number((res.todayNs * 100n) / BigInt(100 + p) + 1n - res.chainNs) / S);
            ovOutside = `hidden overlap on exclusive device (${prep.overlapCount} overlap pair(s), ${fmtNs(Math.round(Number(bOv.ovGapNs) / S))}/step; missing ${fmtNs(missNs)}/step when all overlap counts). To cover it: extend Cert and check_sound with selective device serialization (deviceSerial) across the [program, overlap] order range.`;
          } else { failReason = `hidden_overlap: ${res.detail}`; failFile = fp; keptAny = true; }
        }
      }
      if (failReason) push({ ...baseEntry, status: "refused", reason: failReason, filePath: failFile });
      else if (ovOutside) push({ ...baseEntry, status: "outside Lean", reason: ovOutside });
      else push({ ...baseEntry, status: "proved", checker: shown, ...(hidOv ? { hiddenOverlap: hidOv } : {}) });
    }
  }
  if (scratchDir && !keptAny && !opts.keepDir) { try { fs.rmdirSync(scratchDir); } catch { /* ignore */ } }
  return { project: rep.project, steps: S, targets: rep.targets, checker, exitCode: !checker ? 3 : counts.refused > 0 ? 1 : 0, wallMs: Math.round(performance.now() - t0), counts, exclusions };
}

const fmtNs = (ns: number) => (ns >= 1e6 ? `${(ns / 1e6).toFixed(3)} ms` : ns >= 1e3 ? `${(ns / 1e3).toFixed(3)} us` : `${Math.round(ns)} ns`);
export function formatVerifyReport(rep: VerifyReport): string {
  const lines = rep.exclusions.map((e) => {
    const h = `+${String(e.targetPct).padEnd(2)}% ${e.device.padEnd(9)} ${e.group.padEnd(22)} ${e.status.padEnd(12)}`;
    if (e.status === "proved" && e.checker && e.ours) {
      const ovNote = e.hiddenOverlap ? `; holds even if all ${fmtNs(e.hiddenOverlap.overlapNs)} of hidden overlap count` : "";
      return `${h} | chain ${fmtNs(e.checker.chainNs)} (ours ${fmtNs(e.ours.chainNs)}) | today ${fmtNs(e.checker.todayNs)} (ours ${fmtNs(e.ours.todayNs)}) [${e.order}, ${e.downTo}${ovNote}]`;
    }
    return e.status === "refused" ? `${h} | ${e.reason ?? "checker rejected"} | file: ${e.filePath ?? ""}` : `${h} | ${e.reason ?? ""}`;
  });
  const c = rep.counts;
  lines.push(`summary: ${c.total} exclusions (${c.proved} proved, ${c.refused} refused, ${c.outsideLean} outside Lean, ${c.notChecked} not checked); checker: ${rep.checker ?? "none"}; wall: ${(rep.wallMs / 1000).toFixed(2)}s`);
  return lines.join("\n");
}
