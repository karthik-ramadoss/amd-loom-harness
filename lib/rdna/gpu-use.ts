/**
 * Complete GPU accounting across harness locks (lib/rdna/leases.ts) and append-only JSONL run logs:
 * deduplication, per-device overlap detection & single-counting in held time (flagging >90% overlaps
 * as possibly the same run), strict exact vs bounded separation, open-run preservation, UTC midnight
 * splitting, harness lock coverage share, and upper-bound GPU hours between confirmed improvements.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { rdnaMetaFor } from "./config.ts";
import { type RdnaEvent, readRdnaEvents } from "./events.ts";
import { type ParsedLeases, parseLeases } from "./leases.ts";

export interface GpuRunRecord {
  gpu: string; devices?: string[]; start: string; end?: string | null; who: string; name: string;
  exit?: number | null; origin: string; exact: boolean; project?: string; id?: string;
}
export interface ImprovementRecord {
  project: string; from: string; to: string; time: string; gains: string; source: string; gpu?: string;
}
export interface LockSource { stateDir: string; project?: string; devicesOf?: (gpu: string) => string[] | undefined; }
export interface RunSource { path: string; project?: string; }
export interface GpuUseBucket {
  exactHeldS: number; boundedHeldS: number; boundedExtraS: number;
  perDeviceExactS: Record<string, number>; perDeviceBoundedS: Record<string, number>;
  lockExactS: number; lockBoundedS: number; lockShareExact: number | null; lockShareUpper: number | null;
  runsExact: number; runsBounded: number; openCount: number; openNames: string[];
}
export interface GpuOverlap {
  gpu: string; device: string; start: string; end: string; overlapS: number; exact: boolean;
  possiblySameRun: boolean; runs: Array<{ who: string; name: string; origin: string; exact: boolean; id?: string }>;
}
export interface ImprovementCost {
  project: string; from: string; to: string; fromTime: string; toTime: string; windowS: number;
  gains: string; source: string; gpu?: string; exactHeldS: number; boundedHeldS: number;
  boundedExtraS: number; runsExact: number; runsBounded: number; openCount: number; note: string;
}
export interface GpuUseReport {
  total: GpuUseBucket; byMachine: Record<string, GpuUseBucket>; byDay: Record<string, GpuUseBucket>;
  byMachineDay: Record<string, GpuUseBucket>; byProject: Record<string, GpuUseBucket>;
  overlaps: GpuOverlap[]; improvements: ImprovementCost[]; open: GpuRunRecord[];
  duplicatesDropped: number; brokenLines: number;
}

interface InternalRun { rec: GpuRunRecord; startMs: number; endMs: number | null; devices: string[]; project: string; seenByLock: boolean; }
type Iv = [number, number];
type Seg = { run: InternalRun; s: number; e: number };

const UPPER_NOTE = "upper bound: includes work for other or later packages in this window";
const ISO_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/i;
const DAY_MS = 86_400_000;

const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => { const a = m.get(k); a ? a.push(v) : m.set(k, [v]); };
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const parseIso = (v: unknown): number | null => { const s = typeof v === "string" ? v.trim() : ""; return ISO_RE.test(s) && Number.isFinite(Date.parse(s)) ? Date.parse(s) : null; };
const parseBound = (v: string | undefined, name: string, def: number): number => {
  if (v === undefined) return def;
  const ms = parseIso(v); if (ms === null) throw new Error(`invalid ${name} timestamp: ${v}`); return ms;
};
const normDevices = (v: unknown): string[] | null =>
  v == null ? [] : Array.isArray(v) && v.every(nonEmpty) ? [...new Set(v as string[])].sort() : null;
const parseObj = (raw: string): Record<string, unknown> | null => {
  try { const o = JSON.parse(raw); return o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, unknown>) : null; }
  catch { return null; }
};
const unionMs = (ivs: Iv[]): number => {
  const valid = ivs.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let tot = 0, cs = 0, ce = 0, has = false;
  for (const [s, e] of valid) {
    if (!has) { cs = s; ce = e; has = true; }
    else if (s <= ce) ce = Math.max(ce, e);
    else { tot += ce - cs; cs = s; ce = e; }
  }
  return has ? tot + (ce - cs) : 0;
};
const splitUtcDays = (s: number, e: number): Array<[string, number, number]> => {
  if (e === s) return [[new Date(s).toISOString().slice(0, 10), s, e]];
  const out: Array<[string, number, number]> = [];
  for (let d = Math.floor(s / DAY_MS) * DAY_MS; d < e; d += DAY_MS) {
    const a = Math.max(s, d), b = Math.min(e, d + DAY_MS);
    if (b > a) out.push([new Date(d).toISOString().slice(0, 10), a, b]);
  }
  return out;
};

/** Parse interchange JSONL lines; malformed lines are skipped and counted in brokenLines. */
export function parseGpuRuns(lines: string[], opts: { defaultProject?: string } = {}): { runs: GpuRunRecord[]; brokenLines: number } {
  const runs: GpuRunRecord[] = [];
  let brokenLines = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const o = parseObj(line), startMs = o ? parseIso(o.start) : null, hasEnd = o != null && o.end != null;
    const endMs = hasEnd ? parseIso(o!.end) : null, devices = o ? normDevices(o.devices) : null;
    const exitOk = o != null && (o.exit == null || (typeof o.exit === "number" && Number.isFinite(o.exit)));
    if (!o || !nonEmpty(o.gpu) || startMs === null || (hasEnd && (endMs === null || endMs < startMs)) ||
        devices === null || typeof o.who !== "string" || typeof o.name !== "string" ||
        !nonEmpty(o.origin) || typeof o.exact !== "boolean" || !exitOk) { brokenLines++; continue; }
    runs.push({
      gpu: o.gpu, devices, start: o.start as string, end: hasEnd ? (o.end as string) : null,
      who: o.who, name: o.name, exit: o.exit == null ? null : (o.exit as number), origin: o.origin, exact: o.exact,
      project: nonEmpty(o.project) ? o.project : (opts.defaultProject ?? "unknown"), ...(nonEmpty(o.id) ? { id: o.id } : {}),
    });
  }
  return { runs, brokenLines };
}
export const readGpuRuns = (file: string, opts: { defaultProject?: string } = {}) => parseGpuRuns(fs.readFileSync(file, "utf-8").split("\n"), opts);

/** Parse confirmed-improvements JSONL lines; malformed lines are skipped and counted. */
export function parseImprovements(lines: string[]): { improvements: ImprovementRecord[]; brokenLines: number } {
  const improvements: ImprovementRecord[] = [];
  let brokenLines = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const o = parseObj(line);
    if (!o || !nonEmpty(o.project) || !nonEmpty(o.from) || !nonEmpty(o.to) || parseIso(o.time) === null ||
        typeof o.gains !== "string" || !nonEmpty(o.source)) { brokenLines++; continue; }
    improvements.push({ project: o.project, from: o.from, to: o.to, time: o.time as string, gains: o.gains, source: o.source, ...(nonEmpty(o.gpu) ? { gpu: o.gpu } : {}) });
  }
  return { improvements, brokenLines };
}
export const readImprovements = (file: string) => parseImprovements(fs.readFileSync(file, "utf-8").split("\n"));

/** Adapt parsed harness leases (leases.ts) into interchange GpuRunRecords with origin "lock". */
export function leasesToGpuRuns(parsed: ParsedLeases, opts: { project?: string; projectById?: Map<string, string> } = {}): { runs: GpuRunRecord[]; brokenLines: number } {
  const runs: GpuRunRecord[] = [];
  let brokenLines = parsed.tornLines;
  for (const l of parsed.leases) {
    const isOpen = l.ended === "open" || (l.ended === "cancelled" && !!l.remoteMayRun);
    const refEndMs = parseIso(l.endedAt);
    const start = l.acquiredAt ?? (refEndMs !== null && l.heldS !== undefined ? new Date(refEndMs - l.heldS * 1000).toISOString() : undefined);
    const startMs = parseIso(start);
    if (startMs === null) { brokenLines++; continue; }
    const end = isOpen ? null : (l.endedAt ?? (l.heldS !== undefined ? new Date(startMs + l.heldS * 1000).toISOString() : null));
    const endMs = end !== null ? parseIso(end) : null;
    if (end !== null && (endMs === null || endMs < startMs)) { brokenLines++; continue; }
    runs.push({
      id: l.id, gpu: l.gpu, devices: l.devices ?? [], start: start!, end, who: l.who, name: l.purpose,
      exit: null, origin: "lock", exact: l.exact, project: opts.projectById?.get(l.id) ?? opts.project ?? "unknown",
    });
  }
  return { runs, brokenLines };
}

function dedupRuns(raw: GpuRunRecord[]): { items: InternalRun[]; duplicatesDropped: number; brokenLines: number } {
  const items: InternalRun[] = [], byId = new Map<string, InternalRun>(), bySig = new Map<string, InternalRun[]>();
  let duplicatesDropped = 0, brokenLines = 0;
  for (const r of raw) {
    const startMs = parseIso(r.start), endMs = r.end == null ? null : parseIso(r.end), devices = normDevices(r.devices);
    if (startMs === null || (r.end != null && (endMs === null || endMs < startMs)) || devices === null) { brokenLines++; continue; }
    const project = r.project || "unknown";
    const inc: InternalRun = { rec: { ...r, devices, end: endMs === null ? null : r.end!, project }, startMs, endMs, devices, project, seenByLock: r.origin === "lock" };
    const idKey = r.id ? `${r.gpu}\0${r.id}` : null, sigKey = `${r.gpu}\0${devices.join(",")}\0${startMs}\0${r.who}\0${r.name}`;
    const hit = (idKey ? byId.get(idKey) : undefined) ?? (bySig.get(sigKey) ?? []).find((c) => !(r.id && c.rec.id && r.id !== c.rec.id) && (c.endMs === inc.endMs || c.endMs === null || inc.endMs === null));
    if (hit) {
      duplicatesDropped++;
      const up = (hit.endMs === null && inc.endMs !== null) || (hit.endMs !== null && inc.endMs !== null && !hit.rec.exact && inc.rec.exact);
      if (up) { hit.startMs = inc.startMs; hit.endMs = inc.endMs; if (inc.devices.length) hit.devices = inc.devices; if (inc.project !== "unknown") hit.project = inc.project; }
      else { if (!hit.devices.length && inc.devices.length) hit.devices = inc.devices; if (hit.project === "unknown" && inc.project !== "unknown") hit.project = inc.project; }
      hit.rec = up ? { ...hit.rec, ...inc.rec, devices: hit.devices, project: hit.project, id: inc.rec.id ?? hit.rec.id, exit: inc.rec.exit ?? hit.rec.exit } : { ...hit.rec, devices: hit.devices, project: hit.project, id: hit.rec.id ?? inc.rec.id, exit: hit.rec.exit ?? inc.rec.exit };
      hit.seenByLock ||= inc.seenByLock;
      if (idKey && !byId.has(idKey)) byId.set(idKey, hit);
    } else { items.push(inc); if (idKey) byId.set(idKey, inc); push(bySig, sigKey, inc); }
  }
  return { items, duplicatesDropped, brokenLines };
}

function buildBucket(segs: Seg[], open: InternalRun[], devsOf: (r: InternalRun) => string[], singleMachine: boolean): GpuUseBucket {
  const byGpu = new Map<string, { ex: Iv[]; bo: Iv[] }>(), byDev = new Map<string, { ex: Iv[]; bo: Iv[]; lex: Iv[]; lbo: Iv[] }>();
  const seenEx = new Set<InternalRun>(), seenBo = new Set<InternalRun>();
  for (const { run, s, e } of segs) {
    if (e < s) continue;
    let g = byGpu.get(run.rec.gpu);
    if (!g) { g = { ex: [], bo: [] }; byGpu.set(run.rec.gpu, g); }
    if (run.rec.exact) { seenEx.add(run); g.ex.push([s, e]); } else { seenBo.add(run); g.bo.push([s, e]); }
    for (const d of devsOf(run)) {
      const dk = singleMachine ? d : `${run.rec.gpu}:${d}`;
      let dv = byDev.get(dk);
      if (!dv) { dv = { ex: [], bo: [], lex: [], lbo: [] }; byDev.set(dk, dv); }
      if (run.rec.exact) { dv.ex.push([s, e]); if (run.seenByLock) dv.lex.push([s, e]); }
      else { dv.bo.push([s, e]); if (run.seenByLock) dv.lbo.push([s, e]); }
    }
  }
  let exMs = 0, boMs = 0, dExMs = 0, dAllMs = 0, dLExMs = 0, dLBoMs = 0, dLAllMs = 0;
  for (const g of byGpu.values()) { exMs += unionMs(g.ex); boMs += unionMs(g.bo); }
  const perDeviceExactS: Record<string, number> = {}, perDeviceBoundedS: Record<string, number> = {};
  for (const [k, dv] of [...byDev.entries()].sort()) {
    const ex = unionMs(dv.ex), bo = unionMs(dv.bo), all = unionMs([...dv.ex, ...dv.bo]);
    if (dv.ex.length) perDeviceExactS[k] = ex / 1000;
    if (dv.bo.length) perDeviceBoundedS[k] = bo / 1000;
    dExMs += ex; dAllMs += all; dLExMs += unionMs(dv.lex); dLBoMs += unionMs(dv.lbo); dLAllMs += unionMs([...dv.lex, ...dv.lbo]);
  }
  return {
    exactHeldS: exMs / 1000, boundedHeldS: boMs / 1000, boundedExtraS: (dAllMs - dExMs) / 1000,
    perDeviceExactS, perDeviceBoundedS, lockExactS: dLExMs / 1000, lockBoundedS: dLBoMs / 1000,
    lockShareExact: dExMs > 0 ? dLExMs / dExMs : null, lockShareUpper: dAllMs > 0 ? dLAllMs / dAllMs : null,
    runsExact: seenEx.size, runsBounded: seenBo.size, openCount: open.length, openNames: open.map((r) => r.rec.name),
  };
}

function findOverlaps(segs: Seg[], devsOf: (r: InternalRun) => string[]): GpuOverlap[] {
  const byDev = new Map<string, Array<{ t: number; d: number; seg: Seg }>>();
  for (const seg of segs) {
    if (seg.e <= seg.s) continue;
    for (const dev of devsOf(seg.run)) { const k = `${seg.run.rec.gpu}\0${dev}`; push(byDev, k, { t: seg.s, d: 1, seg }); push(byDev, k, { t: seg.e, d: -1, seg }); }
  }
  const out: GpuOverlap[] = [];
  for (const [k, evs] of [...byDev.entries()].sort()) {
    const [gpu, device] = k.split("\0"), active = new Set<Seg>();
    evs.sort((a, b) => a.t - b.t || a.d - b.d);
    let prevT = 0;
    for (const ev of evs) {
      if (active.size >= 2 && ev.t > prevT) {
        const list = [...active];
        const possiblySameRun = list.some((a, i) => list.slice(i + 1).some((b) => {
          const mx = Math.max(a.e - a.s, b.e - b.s);
          return mx > 0 && (Math.min(a.e, b.e) - Math.max(a.s, b.s)) / mx > 0.9;
        }));
        out.push({
          gpu, device, start: new Date(prevT).toISOString(), end: new Date(ev.t).toISOString(),
          overlapS: (ev.t - prevT) / 1000, exact: list.every((x) => x.run.rec.exact), possiblySameRun,
          runs: list.map(({ run: r }) => ({ who: r.rec.who, name: r.rec.name, origin: r.rec.origin, exact: r.rec.exact, ...(r.rec.id ? { id: r.rec.id } : {}) })),
        });
      }
      if (ev.d > 0) active.add(ev.seg); else active.delete(ev.seg);
      prevT = ev.t;
    }
  }
  return out;
}

/** Deduplicate, split across UTC midnight, detect per-device overlaps, and summarize GPU usage + improvement costs. */
export function summarizeGpuUse(
  runs: GpuRunRecord[],
  opts: { improvements?: ImprovementRecord[]; brokenLines?: number; since?: string; until?: string; devicesOf?: (gpu: string) => string[] | undefined } = {},
): GpuUseReport {
  const dedup = dedupRuns(runs), sinceMs = parseBound(opts.since, "since", -Infinity), untilMs = parseBound(opts.until, "until", Infinity);
  const knownDevs = new Map<string, Set<string>>();
  for (const r of dedup.items) {
    const s = knownDevs.get(r.rec.gpu) ?? new Set<string>(opts.devicesOf?.(r.rec.gpu) ?? []);
    for (const d of r.devices) s.add(d);
    knownDevs.set(r.rec.gpu, s);
  }
  const devsOf = (r: InternalRun): string[] => r.devices.length ? r.devices : (knownDevs.get(r.rec.gpu)?.size ? [...knownDevs.get(r.rec.gpu)!].sort() : ["*"]);
  const closedSegs: Seg[] = [], openRuns: InternalRun[] = [];
  for (const r of dedup.items) {
    if (r.endMs === null) { if (r.startMs <= untilMs) openRuns.push(r); }
    else { const s = Math.max(r.startMs, sinceMs), e = Math.min(r.endMs, untilMs); if (e > s || (r.startMs === r.endMs && r.startMs >= sinceMs && r.endMs <= untilMs)) closedSegs.push({ run: r, s, e }); }
  }
  const groupSegs = (entries: Array<[string, Seg]>, openEntries: Array<[string, InternalRun]>, singleMachine: boolean) => {
    const sm = new Map<string, Seg[]>(), om = new Map<string, InternalRun[]>(), out: Record<string, GpuUseBucket> = {};
    for (const [k, v] of entries) push(sm, k, v);
    for (const [k, v] of openEntries) push(om, k, v);
    for (const k of [...new Set([...sm.keys(), ...om.keys()])].sort()) out[k] = buildBucket(sm.get(k) ?? [], om.get(k) ?? [], devsOf, singleMachine);
    return out;
  };
  const dayEntries: Array<[string, Seg]> = [], mdEntries: Array<[string, Seg]> = [];
  for (const seg of closedSegs) {
    for (const [d, a, b] of splitUtcDays(seg.s, seg.e)) { const sub = { run: seg.run, s: a, e: b }; dayEntries.push([d, sub]); mdEntries.push([`${seg.run.rec.gpu} ${d}`, sub]); }
  }
  const impGroups = new Map<string, Array<{ rec: ImprovementRecord; ms: number }>>(), improvements: ImprovementCost[] = [];
  for (const imp of opts.improvements ?? []) { const ms = parseIso(imp.time); if (ms !== null) push(impGroups, `${imp.project}\0${imp.gpu ?? ""}`, { rec: imp, ms }); }
  for (const list of impGroups.values()) {
    list.sort((a, b) => a.ms - b.ms);
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1], curr = list[i], wSegs: Seg[] = [], wOpen: InternalRun[] = [];
      for (const r of dedup.items) {
        if (r.project !== curr.rec.project || (curr.rec.gpu && r.rec.gpu !== curr.rec.gpu)) continue;
        if (r.endMs === null) { if (r.startMs <= curr.ms) wOpen.push(r); }
        else { const a = Math.max(r.startMs, prev.ms), b = Math.min(r.endMs, curr.ms); if (b > a) wSegs.push({ run: r, s: a, e: b }); }
      }
      const b = buildBucket(wSegs, wOpen, devsOf, !!curr.rec.gpu);
      improvements.push({
        project: curr.rec.project, from: curr.rec.from, to: curr.rec.to, fromTime: prev.rec.time, toTime: curr.rec.time,
        windowS: Math.max(0, (curr.ms - prev.ms) / 1000), gains: curr.rec.gains, source: curr.rec.source,
        ...(curr.rec.gpu ? { gpu: curr.rec.gpu } : {}), exactHeldS: b.exactHeldS, boundedHeldS: b.boundedHeldS,
        boundedExtraS: b.boundedExtraS, runsExact: b.runsExact, runsBounded: b.runsBounded, openCount: b.openCount, note: UPPER_NOTE,
      });
    }
  }
  improvements.sort((a, b) => a.fromTime.localeCompare(b.fromTime) || a.project.localeCompare(b.project));
  const openDay: Array<[string, InternalRun]> = [], openMd: Array<[string, InternalRun]> = [], allDays = new Set(dayEntries.map(([d]) => d)), mdByGpu = new Map<string, Set<string>>();
  for (const [k] of mdEntries) { const i = k.lastIndexOf(" "); const g = k.slice(0, i); (mdByGpu.get(g) ?? mdByGpu.set(g, new Set()).get(g)!).add(k.slice(i + 1)); }
  for (const r of openRuns) {
    const d0 = new Date(Math.max(r.startMs, Number.isFinite(sinceMs) ? sinceMs : r.startMs)).toISOString().slice(0, 10);
    for (const d of new Set([d0, ...[...allDays].filter((x) => x >= d0)])) openDay.push([d, r]);
    for (const d of new Set([d0, ...[...(mdByGpu.get(r.rec.gpu) ?? [])].filter((x) => x >= d0)])) openMd.push([`${r.rec.gpu} ${d}`, r]);
  }
  return {
    total: buildBucket(closedSegs, openRuns, devsOf, false),
    byMachine: groupSegs(closedSegs.map((x) => [x.run.rec.gpu, x]), openRuns.map((r) => [r.rec.gpu, r]), true),
    byDay: groupSegs(dayEntries, openDay, false),
    byMachineDay: groupSegs(mdEntries, openMd, true),
    byProject: groupSegs(closedSegs.map((x) => [x.run.project, x]), openRuns.map((r) => [r.project, r]), false),
    overlaps: findOverlaps(closedSegs, devsOf), improvements, open: openRuns.map((r) => r.rec),
    duplicatesDropped: dedup.duplicatesDropped, brokenLines: (opts.brokenLines ?? 0) + dedup.brokenLines,
  };
}

/** Read harness lock logs (joined across all stateDirs via leases.ts), external run JSONLs, and improvements. */
export function readGpuUse(opts: {
  locks?: Array<string | LockSource>; runFiles?: Array<string | RunSource>; improvementsFile?: string;
  since?: string; until?: string; devicesOf?: (gpu: string) => string[] | undefined;
}): GpuUseReport {
  const runs: GpuRunRecord[] = [], lockSrcs: LockSource[] = (opts.locks ?? []).map((x) => (typeof x === "string" ? { stateDir: x } : x));
  const devFn = (g: string) => opts.devicesOf?.(g) ?? lockSrcs.map((s) => s.devicesOf?.(g) ?? rdnaMetaFor(s.stateDir).boxDevices[g]).find((d) => d?.length);
  let brokenLines = 0;
  if (lockSrcs.length) {
    const allLines: string[] = [], allEvents: RdnaEvent[] = [], projById = new Map<string, string>();
    for (const src of lockSrcs) {
      const proj = src.project ?? rdnaMetaFor(src.stateDir).project;
      let lines: string[] = [];
      try { lines = fs.readFileSync(path.join(src.stateDir, "gpu-locks.log"), "utf-8").split("\n"); } catch { /* absent */ }
      for (const raw of lines) { allLines.push(raw); const o = parseObj(raw); if (o && nonEmpty(o.id) && (o.event === "acquire" || !projById.has(o.id))) projById.set(o.id, proj); }
      const evs = readRdnaEvents(src.stateDir); allEvents.push(...evs.events); brokenLines += evs.brokenLines;
    }
    const adapted = leasesToGpuRuns(parseLeases(allLines, { devicesOf: devFn, events: allEvents }), { projectById: projById });
    runs.push(...adapted.runs); brokenLines += adapted.brokenLines;
  }
  for (const rf of opts.runFiles ?? []) {
    const src = typeof rf === "string" ? { path: rf } : rf, p = readGpuRuns(src.path, { defaultProject: src.project });
    runs.push(...p.runs); brokenLines += p.brokenLines;
  }
  const imp = opts.improvementsFile ? readImprovements(opts.improvementsFile) : { improvements: [], brokenLines: 0 };
  return summarizeGpuUse(runs, { improvements: imp.improvements, brokenLines: brokenLines + imp.brokenLines, since: opts.since, until: opts.until, devicesOf: devFn });
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 60);
const fmtH = (s: number) => `${(s / 3600).toFixed(2)}h`;
const fmtPct = (v: number | null) => (v === null ? "-" : `${(v * 100).toFixed(0)}%`);
const fmtBucket = (label: string, b: GpuUseBucket) =>
  `  ${label.padEnd(24)} machine-held=${fmtH(b.exactHeldS)} (${b.runsExact})  bounded-held=${fmtH(b.boundedHeldS)} (+${fmtH(b.boundedExtraS)} dev-s extra, ${b.runsBounded})  open=${b.openCount}  lock-dev=${fmtPct(b.lockShareExact)}`;

/** Render a concise plain-text accounting report. */
export function formatGpuUseReport(r: GpuUseReport): string {
  const out = [
    `GPU usage (machine-held wall time; +extra & lock-dev in device-s; dups=${r.duplicatesDropped}, broken=${r.brokenLines}, overlaps=${r.overlaps.length}):`,
    fmtBucket("TOTAL", r.total),
    "By machine:", ...Object.entries(r.byMachine).map(([k, b]) => fmtBucket(k, b)),
    "By machine & day:", ...Object.entries(r.byMachineDay).map(([k, b]) => fmtBucket(k, b)),
    "By project:", ...Object.entries(r.byProject).map(([k, b]) => fmtBucket(k, b)),
  ];
  if (r.overlaps.length) out.push("Overlaps:", ...r.overlaps.map((o) =>
    `  ${o.gpu}:${o.device} ${o.start}..${o.end} (${o.overlapS.toFixed(0)}s${o.possiblySameRun ? ", possibly the same run" : ""}: ${o.runs.map((x) => `${x.who}/${clean(x.name)}`).join(" vs ")})`));
  if (r.open.length) out.push("Open runs:", ...r.open.map((x) => `  ${x.gpu} ${x.start} ${x.who}/${clean(x.name)} (${x.origin})`));
  if (r.improvements.length) out.push(`Improvements (${UPPER_NOTE}):`, ...r.improvements.map((ic) =>
    `  ${ic.project} ${ic.from} -> ${ic.to}: machine-held=${fmtH(ic.exactHeldS)}, +bounded-dev=${fmtH(ic.boundedExtraS)} (${ic.fromTime}..${ic.toTime}; ${ic.gains}) [${ic.note}]`));
  return out.join("\n");
}
