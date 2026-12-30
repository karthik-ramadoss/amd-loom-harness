/** Execution model format (`loom.discover.model.v1`), CSV loader, and model checker. */
import * as fs from "node:fs";
import { analyzeGraph, checkExclusiveOrder, overlapEdges, replayCore } from "./replay.ts";

export const MODEL_FORMAT_VERSION = "loom.discover.model.v1" as const;
export type EvidenceLevel = "measured" | "calibrated" | "estimated" | "assumed" | "proved";
export type DeviceKind = "gpu" | "link" | "host" | "disk";
export type EdgeKind = "data" | "sync" | "order";
export type UnitDim = "time" | "bytes" | "bandwidth" | "power" | "ops" | "tokens";
interface Meta { unit: string; level: EvidenceLevel; source: string; lo?: number | null; hi?: number | null; reason?: string; }
export interface Quantity extends Meta { value: number | null; }
export interface AnchorMetric extends Quantity { spread?: number | null; runs: number; }
export interface TableColumnRef extends Meta { column: string; }
export type TimeSpec = TableColumnRef | Quantity;
export type FloorSpec = (TableColumnRef | Quantity) & { reason: string };
export interface Device { id: string; kind: DeviceKind; exclusive: boolean; capacities: { memory?: { total: Quantity; used: Quantity; reserve: Quantity }; bandwidth?: { theoretical: Quantity; bestMeasured: Quantity }; power?: Quantity }; }
export interface ModelNode { id: string; device: string; group: string; layer: number | null; time: TimeSpec; floor: FloorSpec; bytes: Quantity; ops: Quantity; hidden: boolean; launches?: string[]; assumptions?: string[]; }
export interface ModelEdge { id?: string; from: string; to: string; kind: EdgeKind; source: string; profilerOnly?: boolean; }
export interface Resident { id: string; device: string; bytes: Quantity; lifetime: string; protected: boolean; }
export interface Assumption { id: string; text: string; level: EvidenceLevel; source: string; reopen: string; }
export interface ExecutionModel {
  format: typeof MODEL_FORMAT_VERSION; project: string; package: { name: string; hash: string };
  workload: { name: string; chats: number; promptLengths: number[] | string; draftDepth: number; sampling: string | Record<string, unknown> };
  anchor: { stepTime: AnchorMetric; tokensPerStep: AnchorMetric };
  attribution: { profiledStepTime: Quantity; unprofiledStepTime?: Quantity; resolutionUs?: number; overhead: { explained: Quantity; unexplained: Quantity } };
  devices: Device[]; nodes: ModelNode[]; edges: ModelEdge[]; residents: Resident[]; assumptions: Assumption[];
}
export interface StepTable { steps: number; rows: Float64Array; accepted: Float64Array; text: string[]; columns: Record<string, Float64Array>; leftOut?: number; }
export interface CheckIssue { rule: string; message: string; path?: string; }
export interface CheckResult { ok: boolean; errors: CheckIssue[]; warnings: CheckIssue[]; stepUs?: { realMean: number; profiledMean: number }; overlapGap?: { us: number; share: number; pairs: number }; crossDeviceProfiler?: { us: number; share: number }; unexplainedShare?: { node: number; overhead: number }; }
const LEVELS = new Set(["measured", "calibrated", "estimated", "assumed", "proved"]), DEV_KINDS = new Set(["gpu", "link", "host", "disk"]), EDGE_KINDS = new Set(["data", "sync", "order"]);
const BYTES: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };
const UNITS: Record<UnitDim, Record<string, number>> = {
  time: { ns: 1e-3, us: 1, ms: 1e3, s: 1e6 }, bytes: BYTES,
  bandwidth: Object.fromEntries(Object.entries(BYTES).map(([k, v]) => [`${k}/s`, v])),
  power: { mW: 1e-3, W: 1, kW: 1e3 },
  ops: { ops: 1, FLOP: 1, FLOPs: 1, KFLOP: 1e3, KFLOPs: 1e3, MFLOP: 1e6, MFLOPs: 1e6, GFLOP: 1e9, GFLOPs: 1e9, TFLOP: 1e12, TFLOPs: 1e12 },
  tokens: { tok: 1, tokens: 1, "tok/step": 1, "tokens/step": 1 },
};
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
export const isColumnRef = (v: unknown): v is TableColumnRef => !!v && typeof v === "object" && "column" in v;
export const unitScale = (dim: UnitDim, unit: string): number | undefined => Object.hasOwn(UNITS[dim], unit) ? UNITS[dim][unit] : undefined;
export const toUnit = (q: Quantity, dim: UnitDim): number => (q.value as number) * (unitScale(dim, q.unit) ?? NaN);
export function loadModel(file: string): ExecutionModel {
  const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`model file must be a JSON object: ${file}`);
  return raw as ExecutionModel;
}
function splitCsv(line: string): string[] {
  if (!line.includes('"')) return line.split(",");
  const out: string[] = []; let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch;
  }
  return out.push(cur), out;
}
export function parseTable(csv: string, opts?: { leftOut?: number }): StepTable {
  if (opts?.leftOut !== undefined && (!Number.isInteger(opts.leftOut) || opts.leftOut < 0)) throw new Error(`invalid leftOut: ${opts.leftOut}`);
  const lines = csv.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim().length > 0);
  if (!lines.length) throw new Error("step table CSV is empty");
  const hdr = splitCsv(lines[0]).map((h) => h.trim()), seenHdr = new Set<string>();
  for (const h of hdr) { if (!h || seenHdr.has(h)) throw new Error(`invalid or duplicate CSV column: "${h}"`); seenHdr.add(h); }
  const [iR, iA, iT] = ["rows", "accepted", "text"].map((k) => hdr.indexOf(k));
  if (iR < 0 || iA < 0 || iT < 0) throw new Error("step table CSV requires columns: rows, accepted, text");
  const steps = lines.length - 1, rows = new Float64Array(steps), accepted = new Float64Array(steps), text: string[] = [];
  const cols: Array<[number, Float64Array]> = [], columns: Record<string, Float64Array> = Object.create(null);
  for (let c = 0; c < hdr.length; c++) if (c !== iR && c !== iA && c !== iT) cols.push([c, (columns[hdr[c]] = new Float64Array(steps))]);
  const num = (s: string, ctx: string) => { const v = s.trim() ? Number(s) : NaN; if (!Number.isFinite(v) || v < 0) throw new Error(`${ctx}: invalid number "${s}"`); return v; };
  for (let s = 0; s < steps; s++) {
    const f = splitCsv(lines[s + 1]);
    if (f.length !== hdr.length) throw new Error(`CSV row ${s + 1}: expected ${hdr.length} columns, got ${f.length}`);
    rows[s] = num(f[iR], `CSV row ${s + 1} rows`); accepted[s] = num(f[iA], `CSV row ${s + 1} accepted`); text.push(f[iT]);
    for (const [c, arr] of cols) arr[s] = num(f[c], `CSV row ${s + 1} column "${hdr[c]}"`);
  }
  return opts?.leftOut !== undefined ? { steps, rows, accepted, text, columns, leftOut: opts.leftOut } : { steps, rows, accepted, text, columns };
}
export const loadTable = (file: string, opts?: { leftOut?: number }): StepTable => parseTable(fs.readFileSync(file, "utf-8"), opts);

export function checkModel(model: ExecutionModel, table: StepTable): CheckResult {
  const errors: CheckIssue[] = [], warnings: CheckIssue[] = [];
  if (!model || typeof model !== "object") return { ok: false, errors: [{ rule: "schema", message: "model must be an object" }], warnings };
  const err = (rule: string, message: string, path?: string) => (errors.push({ rule, message, path }), false);
  const hasCol = (c: string) => !!table?.columns && Object.hasOwn(table.columns, c);
  const chk = (q: any, dim: UnitDim, p: string, o: { col?: boolean; nonNull?: boolean; nonNeg?: boolean; reason?: boolean } = {}) => {
    if (!q || typeof q !== "object") return err("schema", `missing quantity at ${p}`, p);
    let ok = true;
    if (!nonEmpty(q.source)) ok = err("source", `missing source at ${p}`, p);
    if (!LEVELS.has(q.level)) ok = err("level", `invalid level "${q.level}" at ${p}`, p);
    if (typeof q.unit !== "string" || unitScale(dim, q.unit) === undefined) ok = err("unit", `unit "${q.unit}" does not fit ${dim} at ${p}`, p);
    if (o.reason && !nonEmpty(q.reason)) ok = err("reason", `missing reason at ${p}`, p);
    if (q.lo != null && q.hi != null && q.lo > q.hi) ok = err("range", `lo > hi at ${p}`, p);
    if (o.col && isColumnRef(q)) { if (!hasCol(q.column)) ok = err("unknown-name", `unknown table column "${q.column}" at ${p}`, p); }
    else if (q.value === null) { if (o.nonNull) ok = err("value", `null value not allowed at ${p}`, p); else if (!nonEmpty(q.reason)) ok = err("reason", `null value requires reason at ${p}`, p); }
    else if (typeof q.value !== "number" || !Number.isFinite(q.value) || (o.nonNeg !== false && q.value < 0)) ok = err("value", `invalid numeric value at ${p}`, p);
    return ok;
  };
  const uniq = <T>(m: Map<string, T>, id: unknown, v: T, rule: string) => !nonEmpty(id) || m.has(id) ? err(rule, `invalid or duplicate ${rule} id "${String(id)}"`) : (m.set(id, v), true);

  if (model.format !== MODEL_FORMAT_VERSION) err("format", `expected "${MODEL_FORMAT_VERSION}", got "${(model as any).format}"`);
  if (!nonEmpty(model.project) || !nonEmpty(model.package?.name) || !nonEmpty(model.package?.hash) || !nonEmpty(model.workload?.name)) err("schema", "project, package.{name,hash}, and workload.name are required");
  if (!table || table.steps < 1) err("table", "step table must contain at least one step");
  const lo = table?.leftOut;
  if (lo !== undefined) if (!Number.isInteger(lo) || lo < 0) err("left-out", `invalid table.leftOut: ${lo}`); else if (lo > 0) {
    const tot = (table.steps ?? 0) + lo, msg = `${lo} of ${tot} recorded steps (${(lo / tot * 100).toFixed(2)}%) left out`;
    if (lo * 10 > tot) err("left-out", `${msg} (> 10%)`); else warnings.push({ rule: "left-out", message: msg });
  }
  for (const [k, dim] of [["stepTime", "time"], ["tokensPerStep", "tokens"]] as const) {
    chk(model.anchor?.[k], dim, `anchor.${k}`, { nonNull: true });
    if (!Number.isInteger(model.anchor?.[k]?.runs) || (model.anchor?.[k]?.runs ?? 0) < 1) err("schema", `anchor.${k}.runs must be >= 1`);
  }
  const attr = model.attribution, resUs = attr?.resolutionUs ?? 0, profOk = chk(attr?.profiledStepTime, "time", "attribution.profiledStepTime", { nonNull: true });
  if (attr?.unprofiledStepTime !== undefined) chk(attr.unprofiledStepTime, "time", "attribution.unprofiledStepTime", { nonNull: true });
  const expOk = chk(attr?.overhead?.explained, "time", "attribution.overhead.explained", { nonNull: true, nonNeg: false }), unexpOk = chk(attr?.overhead?.unexplained, "time", "attribution.overhead.unexplained", { nonNull: true, nonNeg: false });
  if (typeof resUs !== "number" || !Number.isFinite(resUs) || resUs < 0) err("schema", "attribution.resolutionUs must be >= 0");
  const devs = new Map<string, Device>(), assumps = new Map<string, Assumption>(), resMap = new Map<string, Resident>();
  const devArr = Array.isArray(model.devices) ? model.devices : (err("schema", "devices must be an array"), []);
  for (const d of devArr) {
    uniq(devs, d.id, d, "device");
    if (!DEV_KINDS.has(d.kind) || typeof d.exclusive !== "boolean") err("device", `invalid kind or exclusive flag on "${d.id}"`);
    const { memory: m, bandwidth: bw, power } = d.capacities ?? {};
    if (m) {
      const tOk = chk(m.total, "bytes", `devices.${d.id}.memory.total`, { nonNull: true }), rOk = chk(m.reserve, "bytes", `devices.${d.id}.memory.reserve`, { nonNull: true });
      chk(m.used, "bytes", `devices.${d.id}.memory.used`);
      if (tOk && rOk && toUnit(m.reserve, "bytes") > toUnit(m.total, "bytes")) err("memory", `reserve exceeds total on "${d.id}"`);
    }
    if (bw) { chk(bw.theoretical, "bandwidth", `devices.${d.id}.bandwidth.theoretical`); chk(bw.bestMeasured, "bandwidth", `devices.${d.id}.bandwidth.bestMeasured`); }
    if (power) chk(power, "power", `devices.${d.id}.power`);
  }
  for (const a of model.assumptions ?? []) { uniq(assumps, a.id, a, "assumption"); if (!nonEmpty(a.text) || !nonEmpty(a.source) || !nonEmpty(a.reopen) || !LEVELS.has(a.level)) err("assumption", `assumption "${a.id}" incomplete`); }
  for (const r of model.residents ?? []) {
    uniq(resMap, r.id, r, "resident"); const dev = devs.get(r.device);
    if (!dev) err("unknown-name", `resident "${r.id}" references unknown device "${r.device}"`); else if (!dev.capacities?.memory) err("memory", `resident "${r.id}" device "${r.device}" has no memory capacity`);
    chk(r.bytes, "bytes", `residents.${r.id}.bytes`, { nonNull: true });
    if (!nonEmpty(r.lifetime) || typeof r.protected !== "boolean") err("resident", `resident "${r.id}" missing lifetime or boolean protected`);
  }
  const nodeMap = new Map<string, ModelNode>(), launchOwner = new Map<string, string>(), colOwner = new Map<string, string>();
  let timeOkAll = true;
  const nodeArr = Array.isArray(model.nodes) ? model.nodes : (err("schema", "nodes must be an array"), []);
  for (const n of nodeArr) {
    uniq(nodeMap, n.id, n, "node");
    if (!nonEmpty(n.device)) err("missing-device", `node "${n.id}" has no device`); else if (!devs.has(n.device)) err("unknown-name", `node "${n.id}" references unknown device "${n.device}"`);
    if (!nonEmpty(n.group) || typeof n.hidden !== "boolean") err("node", `node "${n.id}" missing group or boolean hidden`);
    const tOk = chk(n.time, "time", `nodes.${n.id}.time`, { col: true, nonNull: true }), fOk = chk(n.floor, "time", `nodes.${n.id}.floor`, { col: true, reason: true });
    if (isColumnRef(n.time) && hasCol(n.time.column)) { if (colOwner.has(n.time.column)) err("duplicate-launch", `table column "${n.time.column}" counted twice by "${colOwner.get(n.time.column)}" and "${n.id}"`); else colOwner.set(n.time.column, n.id); }
    if (!tOk) timeOkAll = false;
    if (tOk && fOk && table?.steps > 0 && (isColumnRef(n.floor) || n.floor.value !== null)) {
      const ts = unitScale("time", n.time.unit)!, fsScale = unitScale("time", n.floor.unit)!;
      const tCol = isColumnRef(n.time) ? table.columns[n.time.column] : null, fCol = isColumnRef(n.floor) ? table.columns[n.floor.column] : null;
      for (let s = 0; s < table.steps; s++) {
        const tv = (tCol ? tCol[s] : (n.time as Quantity).value!) * ts, fv = (fCol ? fCol[s] : (n.floor as Quantity).value!) * fsScale;
        if (fv > tv + resUs + 1e-9) { err("floor", `node "${n.id}" floor (${fv.toFixed(2)} us) exceeds measured time (${tv.toFixed(2)} us) at step ${s}`); break; }
      }
    }
    chk(n.bytes, "bytes", `nodes.${n.id}.bytes`); chk(n.ops, "ops", `nodes.${n.id}.ops`);
    for (const lid of n.launches ?? []) if (!nonEmpty(lid)) err("launch", `empty launch id on node "${n.id}"`); else if (launchOwner.has(lid)) err("duplicate-launch", `launch "${lid}" counted twice by "${launchOwner.get(lid)}" and "${n.id}"`); else launchOwner.set(lid, n.id);
    for (const aid of n.assumptions ?? []) if (!assumps.has(aid)) err("unknown-name", `node "${n.id}" references unknown assumption "${aid}"`);
  }
  let edgesOk = true; const edgeIds = new Map<string, ModelEdge>();
  for (const e of model.edges ?? []) {
    if (e.id !== undefined) uniq(edgeIds, e.id, e, "edge");
    if (!nodeMap.has(e.from)) edgesOk = err("unknown-name", `edge references unknown node "${e.from}"`);
    if (!nodeMap.has(e.to)) edgesOk = err("unknown-name", `edge references unknown node "${e.to}"`);
    if (!EDGE_KINDS.has(e.kind)) edgesOk = err("edge", `invalid edge kind "${e.kind}" on ${e.from}->${e.to}`);
    if (!nonEmpty(e.source)) err("source", `edge ${e.from}->${e.to} missing source`);
    if (e.profilerOnly !== undefined && typeof e.profilerOnly !== "boolean") err("edge", `edge ${e.from}->${e.to} profilerOnly must be boolean`);
    else if (e.profilerOnly && e.kind !== "order") err("profilerOnly", `profilerOnly on ${e.from}->${e.to} is only allowed on order edges`);
  }
  let stepUs: CheckResult["stepUs"], overlapGap: CheckResult["overlapGap"], crossDeviceProfiler: CheckResult["crossDeviceProfiler"], unexplainedShare: CheckResult["unexplainedShare"];
  if (edgesOk && Array.isArray(model.nodes) && Array.isArray(model.devices) && nodeMap.size === model.nodes.length) {
    const allEdges = model.edges ?? [], realEdges = allEdges.filter((e) => !e.profilerOnly), gAll = analyzeGraph(model.nodes, allEdges);
    if (!gAll.order) err("cycle", "graph contains a cycle");
    else {
      const gReal = allEdges.length === realEdges.length ? gAll : analyzeGraph(model.nodes, realEdges), ex = checkExclusiveOrder(model.devices, model.nodes, gReal, gAll);
      for (const u of ex.errors) err("exclusive-order", `exclusive device "${u.device}" has unordered nodes "${u.a}" and "${u.b}"`);
      if (timeOkAll && table?.steps > 0 && profOk) {
        const profUs = toUnit(attr.profiledStepTime, "time"), profRun = replayCore(model, table, allEdges, undefined, undefined, gAll);
        const realRun = allEdges.length === realEdges.length ? profRun : replayCore(model, table, realEdges, undefined, undefined, gReal);
        const ovEdges = overlapEdges(model.devices, model.nodes, realEdges, allEdges, ex.overlaps);
        const ovRun = ovEdges.length === realEdges.length ? realRun : ovEdges.length === allEdges.length ? profRun : replayCore(model, table, ovEdges);
        stepUs = { realMean: realRun.stepUs.mean, profiledMean: profRun.stepUs.mean };
        if (ex.overlaps.length) { const us = Math.max(0, ovRun.stepUs.mean - realRun.stepUs.mean), share = ovRun.stepUs.mean > 0 ? us / ovRun.stepUs.mean : 0; overlapGap = { us, share, pairs: ex.overlaps.length }; warnings.push({ rule: "exclusive-overlap", message: `exclusive-device hidden overlap (${ex.overlaps.length} pair(s)): ${us.toFixed(2)} us/step (${(share * 100).toFixed(2)}%) unknown cost; step in [${realRun.stepUs.mean.toFixed(2)}, ${ovRun.stepUs.mean.toFixed(2)}] us` }); }
        const crossUs = Math.max(0, profRun.stepUs.mean - ovRun.stepUs.mean);
        if (crossUs > 1e-9) { const share = profRun.stepUs.mean > 0 ? crossUs / profRun.stepUs.mean : 0; crossDeviceProfiler = { us: crossUs, share }; warnings.push({ rule: "cross-device-profiler", message: `cross-device profilerOnly edges add ${crossUs.toFixed(2)} us/step (${(share * 100).toFixed(2)}%)` }); }
        const diffPct = profUs > 0 ? Math.abs(profRun.stepUs.mean - profUs) / profUs : (profRun.stepUs.mean === 0 ? 0 : 1);
        if (diffPct > 0.01) err("sum-mismatch", `profiled replay mean (${profRun.stepUs.mean.toFixed(2)} us) differs from profiledStepTime (${profUs.toFixed(2)} us) by ${(diffPct * 100).toFixed(2)}% (> 1%)`);
        const baseRef = attr.unprofiledStepTime ?? model.anchor?.stepTime;
        if (baseRef?.value != null && unitScale("time", baseRef.unit) && expOk && unexpOk && profUs >= 0) {
          const sumUs = toUnit(baseRef, "time") + toUnit(attr.overhead.explained, "time") + toUnit(attr.overhead.unexplained, "time");
          if ((profUs > 0 ? Math.abs(sumUs - profUs) / profUs : (Math.abs(sumUs) <= 1e-9 ? 0 : 1)) > 0.01) err("attribution-sum", `unprofiled + explained + unexplained (${sumUs.toFixed(2)} us) differs from profiledStepTime (${profUs.toFixed(2)} us) by > 1%`);
        }
        for (const n of model.nodes) if (realRun.nodes[n.id].criticalSteps > 0 || profRun.nodes[n.id].criticalSteps > 0) { const bad = [...(["time", "floor", "bytes", "ops"] as const).filter((k) => n[k]?.level === "assumed"), ...(n.assumptions ?? []).filter((id) => assumps.get(id)?.level === "assumed")]; if (bad.length) warnings.push({ rule: "assumed-critical", message: `critical-path node "${n.id}" uses assumed ${bad.join(", ")}` }); }
        const unexpUs = model.nodes.filter((n) => n.id === "unexplained" || n.group === "unexplained").reduce((a, n) => a + profRun.nodes[n.id].meanTimeUs, 0);
        const nodeShare = profRun.stepUs.mean > 0 ? unexpUs / profRun.stepUs.mean : 0, ovShare = profUs > 0 && unexpOk ? toUnit(attr.overhead.unexplained, "time") / profUs : 0;
        unexplainedShare = { node: nodeShare, overhead: ovShare }; warnings.push({ rule: "unexplained-share", message: `unexplained share: node ${(nodeShare * 100).toFixed(2)}%, overhead ${(ovShare * 100).toFixed(2)}%` });
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings, stepUs, overlapGap, crossDeviceProfiler, unexplainedShare };
}
