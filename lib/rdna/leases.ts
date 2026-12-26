/**
 * Lease accounting from gpu-locks.log (plus optional shadow RDNA events): one lease per lock id, per-device billing,
 * deduplicated across release/clear/duplicates, torn lines skipped and counted, and strict separation between exact
 * releases, cancelled leases (remoteMayRun: lock seconds exact, GPU seconds unknown), clear upper bounds, and open.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { rdnaMetaFor } from "./config.ts";
import { type ClearKind, type RdnaEvent, readRdnaEvents } from "./events.ts";

export type { ClearKind } from "./events.ts";
export type LeaseEnd = "release" | "cancelled" | "clear" | "open";

export interface Lease {
  id: string; runId?: string; gpu: string; devices?: string[];
  who: string; purpose: string; priority?: string; timing?: boolean;
  acquiredAt?: string; endedAt?: string; ended: LeaseEnd; exact: boolean;
  remoteMayRun?: boolean; clearKind?: ClearKind; clearWhy?: string;
  waitedS?: number; heldS?: number; perDeviceS: Record<string, number>;
}
export interface ParsedLeases { leases: Lease[]; tornLines: number; }
export interface LeaseBucket { count: number; wallS: number; totalDeviceS: number; perDeviceS: Record<string, number>; }
export interface LeaseSummary {
  exact: LeaseBucket;
  cancelled: LeaseBucket & { remoteMayRunCount: number };
  upperBound: LeaseBucket & { byReason: Record<ClearKind, number> };
  open: { count: number; ids: string[] };
  tornLines: number;
}
export interface ParseLeasesOpts { devicesOf?: (gpu: string) => string[] | undefined; events?: RdnaEvent[]; }

const classifyClear = (why?: string): ClearKind =>
  !why ? "unknown" : /detached lock expired/i.test(why) ? "detached-expired" : /holder pid \d+ died/i.test(why) ? "holder-died" : "unknown";

const diffS = (a?: string, b?: string): number | undefined => {
  if (!a || !b) return undefined;
  const dt = Date.parse(b) - Date.parse(a);
  return Number.isFinite(dt) ? Math.max(0, Math.round(dt / 1000)) : undefined;
};

const uniqSort = (d?: unknown): string[] | undefined => {
  if (!Array.isArray(d)) return undefined;
  const out = [...new Set(d.filter((x): x is string => typeof x === "string" && x.length > 0))].sort();
  return out.length ? out : undefined;
};

/** Parse raw gpu-locks.log lines (and optional shadow events) into one deduplicated lease per lock id. */
export function parseLeases(lines: string[], opts: ParseLeasesOpts = {}): ParsedLeases {
  const leaseRun = new Map<string, { runId: string; gpu?: string; devices?: string[] }>();
  const runCanc = new Map<string, { ts: string; remoteMayRun: boolean }>();
  for (const e of opts.events ?? []) {
    if (e.type === "leased" && !leaseRun.has(e.leaseId)) leaseRun.set(e.leaseId, { runId: e.runId, gpu: e.gpu, devices: uniqSort(e.devices) });
    if (e.type === "cancelled" && !runCanc.has(e.runId)) runCanc.set(e.runId, { ts: e.ts, remoteMayRun: !!e.remoteMayRun });
  }

  type Row = Record<string, any>;
  const byId = new Map<string, { acq?: Row; rel?: Row; clr?: Row }>();
  let tornLines = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let o: Row;
    try { o = JSON.parse(line); } catch { tornLines++; continue; }
    if (!o || typeof o !== "object" || Array.isArray(o) || typeof o.id !== "string" || typeof o.gpu !== "string" || typeof o.event !== "string") {
      tornLines++; continue;
    }
    const slot = byId.get(o.id) ?? {};
    if (!byId.has(o.id)) byId.set(o.id, slot);
    if (o.event === "acquire" && !slot.acq) slot.acq = o;
    else if (o.event === "release" && !slot.rel) slot.rel = o;
    else if (o.event === "clear" && !slot.clr) slot.clr = o;
  }

  const leases: Lease[] = [];
  for (const [id, { acq, rel, clr }] of byId) {
    const ev = leaseRun.get(id);
    const runId = ev?.runId;
    const canc = runId ? runCanc.get(runId) : undefined;
    const base = acq ?? rel ?? clr!;
    const gpu = String(base.gpu);
    const devices = uniqSort(acq?.devices) ?? uniqSort(rel?.devices) ?? ev?.devices ?? uniqSort(clr?.devices);
    const billDevs = devices ?? uniqSort(opts.devicesOf?.(gpu));
    const acquiredAt = typeof acq?.ts === "string" ? acq.ts : undefined;

    let ended: LeaseEnd = "open", exact = false;
    let remoteMayRun: boolean | undefined, endedAt: string | undefined, heldS: number | undefined;
    let clearKind: ClearKind | undefined, clearWhy: string | undefined;

    if (rel) {
      ended = "release"; exact = true; endedAt = typeof rel.ts === "string" ? rel.ts : undefined;
      heldS = typeof rel.heldS === "number" ? Math.max(0, rel.heldS) : diffS(acquiredAt, endedAt);
    } else if (canc) {
      ended = "cancelled"; remoteMayRun = canc.remoteMayRun; endedAt = canc.ts;
      heldS = diffS(acquiredAt, canc.ts) ?? 0;
    } else if (clr) {
      ended = "clear"; endedAt = typeof clr.ts === "string" ? clr.ts : undefined;
      clearWhy = typeof clr.why === "string" ? clr.why : undefined; clearKind = classifyClear(clearWhy);
      heldS = typeof clr.heldS === "number" ? Math.max(0, clr.heldS) : diffS(acquiredAt, endedAt);
    }

    const perDeviceS: Record<string, number> = {};
    if (heldS !== undefined) {
      if (billDevs?.length) for (const d of billDevs) perDeviceS[`${gpu}:${d}`] = heldS;
      else perDeviceS[gpu] = heldS;
    }
    leases.push({
      id, ...(runId ? { runId } : {}), gpu, ...(devices ? { devices } : {}),
      who: String(base.who ?? ""), purpose: String(base.purpose ?? ""),
      ...(base.priority !== undefined ? { priority: String(base.priority) } : {}),
      ...(typeof base.timing === "boolean" ? { timing: base.timing } : {}),
      ...(acquiredAt ? { acquiredAt } : {}), ...(endedAt ? { endedAt } : {}),
      ended, exact, ...(remoteMayRun !== undefined ? { remoteMayRun } : {}),
      ...(clearKind ? { clearKind } : {}), ...(clearWhy ? { clearWhy } : {}),
      ...(typeof acq?.waitedS === "number" ? { waitedS: acq.waitedS } : {}),
      ...(heldS !== undefined ? { heldS } : {}), perDeviceS,
    });
  }
  return { leases, tornLines };
}

/** Read and join gpu-locks.log and shadow events across one or more workspace stateDirs. */
export function readLeases(stateDirs: string | string[], opts: { devicesOf?: (gpu: string) => string[] | undefined } = {}): ParsedLeases {
  const dirs = Array.isArray(stateDirs) ? stateDirs : [stateDirs];
  const lines: string[] = [];
  const events: RdnaEvent[] = [];
  for (const sd of dirs) {
    try { lines.push(...fs.readFileSync(path.join(sd, "gpu-locks.log"), "utf-8").split("\n")); } catch { /* absent */ }
    events.push(...readRdnaEvents(sd).events);
  }
  const devicesOf = opts.devicesOf ?? ((gpu: string) => dirs.map((sd) => rdnaMetaFor(sd).boxDevices[gpu]).find((d) => d?.length));
  return parseLeases(lines, { devicesOf, events });
}

const emptyBucket = (): LeaseBucket => ({ count: 0, wallS: 0, totalDeviceS: 0, perDeviceS: {} });
const addTo = (b: LeaseBucket, l: Lease) => {
  b.count++; b.wallS += l.heldS ?? 0;
  for (const [k, v] of Object.entries(l.perDeviceS)) { b.totalDeviceS += v; b.perDeviceS[k] = (b.perDeviceS[k] ?? 0) + v; }
};

/** Summarize leases keeping exact releases, cancelled leases, clear upper bounds and open leases strictly separate. */
export function summarizeLeases(parsed: ParsedLeases): LeaseSummary {
  const exact = emptyBucket();
  const cancelled = { ...emptyBucket(), remoteMayRunCount: 0 };
  const upperBound = { ...emptyBucket(), byReason: { "holder-died": 0, "detached-expired": 0, unknown: 0 } as Record<ClearKind, number> };
  const openIds: string[] = [];
  for (const l of parsed.leases) {
    if (l.ended === "release") addTo(exact, l);
    else if (l.ended === "cancelled") { addTo(cancelled, l); if (l.remoteMayRun) cancelled.remoteMayRunCount++; }
    else if (l.ended === "clear") { addTo(upperBound, l); upperBound.byReason[l.clearKind ?? "unknown"]++; }
    else openIds.push(l.id);
  }
  return { exact, cancelled, upperBound, open: { count: openIds.length, ids: openIds }, tornLines: parsed.tornLines };
}
