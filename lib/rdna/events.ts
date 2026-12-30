/**
 * Versioned shadow event stream for RDNA admission (R1): STATE/rdna-admission/v1/events.jsonl.
 * One append per event; append errors are swallowed with at most one degraded mark per process; reader skips and
 * counts broken lines and unknown versions. Unknown plan fields are listed once in `unknown: [...]` per event.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isRdnaShadow, rdnaMetaFor } from "./config.ts";

export { isRdnaShadow } from "./config.ts";

export const RDNA_EVENT_VERSION = 1 as const;
export type RdnaRoute = "safeRun" | "boxJob" | "localGpu" | "ssh" | "local";
export type ClearKind = "holder-died" | "detached-expired" | "unknown";

export interface RdnaEventBase {
  version: typeof RDNA_EVENT_VERSION;
  eventId: string;
  runId?: string;
  threadId?: string;
  ts: string;
  project: string;
  unknown?: string[];
}

export type RdnaProposedEvent = RdnaEventBase & {
  runId: string; type: "proposed"; route: RdnaRoute; source: "job_start" | "runBoxStep";
  jobName?: string; tag?: string; who?: string; track?: string; box?: string; targetSet?: string[];
  leaseExpected: boolean; stage?: string; lever?: string; priority?: string; timeoutS?: number; roofPctBefore?: number;
  pkg?: string; parts?: string[]; workload?: string;
};
export type RdnaDecidedEvent = RdnaEventBase & {
  runId: string; type: "decided"; decision: string;
  fired: Array<{ rule: string; reasons: string[]; evidenceIds: string[] }>;
  reasons: string[]; evidenceIds: string[]; assumptions: string[]; reopenWhen: string[];
  timeoutS: number; commandKey?: string;
};
export type RdnaLeasedEvent = RdnaEventBase & {
  runId: string; type: "leased"; leaseId: string; gpu: string; devices?: string[];
  who: string; priority?: string; timing?: boolean; waitedS?: number;
};
export type RdnaReleasedEvent = RdnaEventBase & {
  runId: string; type: "released"; leaseId: string; gpu: string; devices?: string[];
  ended: "release" | "clear"; exact: boolean; clearKind?: ClearKind;
  heldS: number; perDeviceS: Record<string, number>; why?: string;
};
export type RdnaMeasuredEvent = RdnaEventBase & {
  runId: string; type: "measured"; route: RdnaRoute; jobName?: string; tag?: string; box?: string;
  devices?: string[]; stage?: string; lever?: string; exitCode: number; verdict?: string;
  ran?: boolean; waitS?: number; gpuS?: number;
};
export type RdnaCancelledEvent = RdnaEventBase & {
  runId: string; type: "cancelled"; jobName: string; tag?: string; box?: string;
  remoteMayRun: boolean; why: "job_stop";
};
export type RdnaConcludedEvent = RdnaEventBase & {
  type: "concluded"; noteId: string; lever: string; outcome: string; gainPct?: number;
  stage?: string; workload?: string; withParts?: string[]; runs: Array<{ runId: string; how: "lever" | "named" }>;
};
export type RdnaDegradedEvent = RdnaEventBase & { type: "degraded"; reason: string };
export type RdnaEvent = RdnaProposedEvent | RdnaDecidedEvent | RdnaLeasedEvent | RdnaReleasedEvent | RdnaMeasuredEvent | RdnaCancelledEvent | RdnaConcludedEvent | RdnaDegradedEvent;

const id = (p: string) => `${p}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
export const newRunId = (): string => id("r");
export const rdnaEventsFile = (stateDir: string): string => path.join(stateDir, "rdna-admission", `v${RDNA_EVENT_VERSION}`, "events.jsonl");

const WRAPPERS = new Set(["timeout", "env", "nohup", "nice", "setsid", "exec", "command", "time"]);
/** True when a shell command invokes `ssh` directly (outside box: / safeRun). */
export function isRawSshCommand(cmd: string): boolean {
  for (const clause of cmd.split(/&&|\|\||[;|\n]/)) {
    const toks = clause.trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < toks.length; ) {
      if (/^[A-Za-z_]\w*=/.test(toks[i])) { i++; continue; }
      const base = path.basename(toks[i]);
      if (base === "ssh") return true;
      if (!WRAPPERS.has(base)) break;
      i++;
      while (i < toks.length && toks[i].startsWith("-")) i++;
      if (base === "timeout" && i < toks.length && /^\d/.test(toks[i])) i++;
    }
  }
  return false;
}

const degradedMarks = new Map<string, string>();
export const rdnaDegradedCount = (stateDir: string): number => (degradedMarks.has(path.resolve(stateDir)) ? 1 : 0);
export const rdnaDegradedReason = (stateDir: string): string | undefined => degradedMarks.get(path.resolve(stateDir));
export function markRdnaDegraded(stateDir: string, err: unknown): void {
  const key = path.resolve(stateDir);
  if (!degradedMarks.has(key)) degradedMarks.set(key, String((err as Error)?.message ?? err));
}
export function guardRdna<T>(stateDir: string, fn: () => T): T | undefined {
  try { return fn(); } catch (e) { markRdnaDegraded(stateDir, e); return undefined; }
}

const clean = <T extends Record<string, unknown>>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Append one event in shadow mode; errors are swallowed with at most one degraded mark per process. */
export function emitRdnaEvent<T extends RdnaEvent>(stateDir: string, ev: Omit<T, "version" | "eventId" | "ts" | "project">, force = false): boolean | undefined {
  return guardRdna(stateDir, () => {
    if (!force && !isRdnaShadow(stateDir)) return false;
    const full = clean({ version: RDNA_EVENT_VERSION, eventId: id("e"), ts: new Date().toISOString(), project: rdnaMetaFor(stateDir).project, ...ev });
    const file = rdnaEventsFile(stateDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(full)}\n`);
    return true;
  });
}

export interface ReadRdnaResult {
  events: RdnaEvent[];
  brokenLines: number;
  unknownVersions: number[];
  unknownVersionLines: number;
  degraded?: string;
}

export function readRdnaEvents(stateDir: string): ReadRdnaResult {
  let text = "";
  try { text = fs.readFileSync(rdnaEventsFile(stateDir), "utf-8"); } catch { return { events: [], brokenLines: 0, unknownVersions: [], unknownVersionLines: 0 }; }
  const events: RdnaEvent[] = [];
  const unk = new Set<number>();
  let brokenLines = 0, unknownVersionLines = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { brokenLines++; continue; }
    if (!o || typeof o !== "object" || Array.isArray(o)) { brokenLines++; continue; }
    if (o.version !== RDNA_EVENT_VERSION) { unknownVersionLines++; if (typeof o.version === "number") unk.add(o.version); continue; }
    events.push(o as RdnaEvent);
  }
  const unknownVersions = [...unk].sort((a, b) => a - b);
  const bits = [brokenLines ? `${brokenLines} broken line(s)` : "", unknownVersionLines ? `${unknownVersionLines} unknown-version line(s) (${unknownVersions.join(",") || "none"})` : ""].filter(Boolean);
  return { events, brokenLines, unknownVersions, unknownVersionLines, ...(bits.length ? { degraded: `skipped ${bits.join(", ")}` } : {}) };
}

const perDeviceS = (stateDir: string, gpu: string, devices: string[] | undefined, heldS: number): Record<string, number> => {
  const devs = devices?.length ? [...new Set(devices)].sort() : rdnaMetaFor(stateDir).boxDevices[gpu];
  return devs?.length ? Object.fromEntries(devs.map((d) => [`${gpu}:${d}`, heldS])) : { [gpu]: heldS };
};

export function emitProposed(stateDir: string, p: Omit<RdnaProposedEvent, "version" | "eventId" | "ts" | "project" | "type" | "unknown">): boolean | undefined {
  return guardRdna(stateDir, () => {
    const unknown = ["proposalId", "mechanism", "workload", "predictedCostS", ...(!p.targetSet?.length ? ["targetSet"] : []), ...(!p.lever ? ["lever"] : []), ...(!p.stage ? ["stage"] : []), ...(p.roofPctBefore === undefined ? ["roofPctBefore"] : [])];
    return emitRdnaEvent<RdnaProposedEvent>(stateDir, { ...p, type: "proposed", unknown }) ?? false;
  });
}

export function emitDecided(stateDir: string, d: Omit<RdnaDecidedEvent, "version" | "eventId" | "ts" | "project" | "type">): boolean | undefined {
  return guardRdna(stateDir, () => emitRdnaEvent<RdnaDecidedEvent>(stateDir, { ...d, type: "decided" }) ?? false);
}

export function emitMeasured(stateDir: string, m: Omit<RdnaMeasuredEvent, "version" | "eventId" | "ts" | "project" | "type" | "unknown">): boolean | undefined {
  return guardRdna(stateDir, () => {
    const unknown = ["abOrder", "seeds", "metrics", ...(!m.lever ? ["lever"] : []), ...(!m.stage ? ["stage"] : [])];
    return emitRdnaEvent<RdnaMeasuredEvent>(stateDir, { ...m, type: "measured", unknown }) ?? false;
  });
}

type HolderLike = { id: string; who: string; priority?: string; timing?: boolean; devices?: string[]; billDevices?: string[]; since: string; pid: number; host: string; runId?: string; monoMs?: number; ownerStateDir?: string };

/** Transient shadow fields written onto a lock holder file (including resolved box devices for cross-process clear). */
export function rdnaHolderFields(stateDir: string, gpu: string, reqRunId?: string, devices?: string[]): { runId: string; monoMs: number; ownerStateDir: string; billDevices?: string[] } | undefined {
  return guardRdna(stateDir, () => {
    if (!isRdnaShadow(stateDir)) return undefined;
    const billDevices = devices?.length ? [...new Set(devices)].sort() : rdnaMetaFor(stateDir).boxDevices[gpu];
    return { runId: reqRunId ?? process.env.LOOM_RDNA_RUN_ID ?? newRunId(), monoMs: Math.round(performance.now()), ownerStateDir: stateDir, ...(billDevices?.length ? { billDevices } : {}) };
  });
}

export function rdnaOnAcquire(stateDir: string, gpu: string, h: HolderLike, waitedS: number): void {
  guardRdna(stateDir, () => {
    const devs = h.devices ?? h.billDevices;
    emitRdnaEvent<RdnaLeasedEvent>(stateDir, { type: "leased", runId: h.runId ?? newRunId(), leaseId: h.id, gpu, devices: devs, who: h.who, priority: h.priority, timing: h.timing, waitedS, unknown: ["physicalDeviceIds"] });
  });
}

export function rdnaOnRelease(stateDir: string, gpu: string, h: HolderLike): void {
  guardRdna(stateDir, () => {
    const force = !!h.ownerStateDir;
    if (!force && !isRdnaShadow(stateDir)) return;
    const devs = h.devices ?? h.billDevices;
    const ms = h.monoMs !== undefined && h.pid === process.pid && h.host === os.hostname() ? performance.now() - h.monoMs : Date.now() - Date.parse(h.since);
    const heldS = Math.max(0, Math.round(ms / 1000));
    emitRdnaEvent<RdnaReleasedEvent>(stateDir, { type: "released", runId: h.runId ?? newRunId(), leaseId: h.id, gpu, devices: devs, ended: "release", exact: true, heldS, perDeviceS: perDeviceS(stateDir, gpu, devs, heldS) }, force);
  });
}

export function rdnaOnClear(stateDir: string, gpu: string, h: HolderLike, heldS: number, why: string, clearKind: ClearKind): void {
  guardRdna(stateDir, () => {
    const force = !!h.ownerStateDir;
    if (!force && !isRdnaShadow(stateDir)) return;
    const devs = h.devices ?? h.billDevices;
    const s = Math.max(0, heldS);
    emitRdnaEvent<RdnaReleasedEvent>(stateDir, { type: "released", runId: h.runId ?? newRunId(), leaseId: h.id, gpu, devices: devs, ended: "clear", exact: false, clearKind, heldS: s, perDeviceS: perDeviceS(stateDir, gpu, devs, s), why }, force);
  });
}

const normId = (s: string) => s.toLowerCase().replace(/_/g, "-");
const isSpecific = (s: string) => s.length >= 5 && /[\d-]/.test(s);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function runNames(e: RdnaProposedEvent, wsTag: string): string[] {
  const out = new Set<string>();
  const add = (s?: string) => { if (!s) return; const n = normId(s); if (isSpecific(n)) out.add(n); };
  add(e.jobName);
  add(e.tag);
  if (e.tag) {
    let c = normId(e.tag).replace(/-m[a-z0-9]{7}$/, "");
    const prefixes = [e.who, ...(e.who?.split("/") ?? []), wsTag].filter((x): x is string => !!x).map(normId);
    for (const w of prefixes) while (c.startsWith(`${w}-`)) c = c.slice(w.length + 1);
    add(c);
  }
  return [...out];
}

const mentionsAny = (hayNorm: string, names: string[]) =>
  names.some((n) => new RegExp(`(?<![a-z0-9-])${esc(n)}(?![a-z0-9-])`).test(hayNorm));

/** Record a concluded lever outcome, tied only by exact lever name or specific named job/tag in the note's text. */
export function emitConcluded(stateDir: string, n: { noteId: string; lever: string; outcome: string; gainPct?: number; stage?: string; workload?: string; withParts?: string[]; text: string; extraStateDirs?: string[]; track?: string; threadId?: string }): boolean | undefined {
  return guardRdna(stateDir, () => {
    if (!isRdnaShadow(stateDir)) return false;
    const norm = n.lever.trim().toLowerCase();
    const hayNorm = normId(n.text);
    const dirs = [...new Set([stateDir, ...(n.extraStateDirs ?? [])].map((d) => path.resolve(d)))];
    const seen = new Set<string>();
    const runs: Array<{ runId: string; how: "lever" | "named" }> = [];
    for (const dir of dirs) {
      const wsTag = path.basename(path.dirname(dir));
      for (const e of readRdnaEvents(dir).events) {
        if (e.type !== "proposed" || seen.has(e.runId)) continue;
        if (n.track && e.track && e.track !== n.track) continue;
        seen.add(e.runId);
        if (norm && e.lever && e.lever.trim().toLowerCase() === norm) runs.push({ runId: e.runId, how: "lever" });
        else if (mentionsAny(hayNorm, runNames(e, wsTag))) runs.push({ runId: e.runId, how: "named" });
      }
    }
    return emitRdnaEvent<RdnaConcludedEvent>(stateDir, { type: "concluded", noteId: n.noteId, lever: n.lever, outcome: n.outcome, gainPct: typeof n.gainPct === "number" ? n.gainPct : undefined, stage: n.stage, workload: n.workload, withParts: n.withParts, runs, ...(n.threadId ? { threadId: n.threadId } : {}) }) ?? false;
  });
}

/** Step tracker for runBoxStep (pre-lock propose when direct, plus measured in done). */
export function rdnaStep(stateDir: string, box: string, req: { tag: string; who?: string; stage?: string; lever?: string; priority?: string; timeoutS?: number; threadId?: string }, devices?: string[]) {
  const runId = guardRdna(stateDir, () => (isRdnaShadow(stateDir) ? (process.env.LOOM_RDNA_RUN_ID || newRunId()) : undefined));
  const threadId = req.threadId ?? (process.env.LOOM_THREAD_ID?.trim() || undefined);
  let proposed = !!process.env.LOOM_RDNA_RUN_ID;
  const propose = () => guardRdna(stateDir, () => {
    if (!runId || proposed) return false;
    proposed = true;
    emitProposed(stateDir, { runId, ...(threadId ? { threadId } : {}), route: "safeRun", source: "runBoxStep", tag: req.tag, who: req.who, box, targetSet: devices ? devices.map((d) => `${box}:${d}`) : [box], leaseExpected: true, stage: req.stage, lever: req.lever, priority: req.priority, timeoutS: req.timeoutS });
    return true;
  });
  const measure = (exitCode: number, verdict: string, ran: boolean, waitS: number, gpuS: number) => guardRdna(stateDir, () => {
    if (!runId) return;
    propose();
    emitMeasured(stateDir, { runId, ...(threadId ? { threadId } : {}), route: "safeRun", tag: req.tag, box, devices, stage: req.stage, lever: req.lever, exitCode, verdict, ran, waitS, gpuS });
  });
  return { runId, propose, measure };
}

interface TrackedJob { runId: string; route: RdnaRoute; tag?: string; box?: string; lever?: string; stage?: string }
const activeJobs = new Map<string, TrackedJob>();
const jobKey = (stateDir: string, name: string) => `${path.resolve(stateDir)}\0${name}`;

export const resolveTargetSet = (stateDir: string, box?: string, device?: string, locked?: boolean): string[] | undefined => {
  if (!box) return locked ? ["local"] : undefined;
  const devs = rdnaMetaFor(stateDir).boxDevices[box];
  if (!devs?.length) return [box];
  if (!device || device === "both" || device === "all") return devs.map((d) => `${box}:${d}`);
  const want = [...new Set(device.split(/[+,]/).filter(Boolean))].sort();
  return want.every((d) => devs.includes(d)) ? want.map((d) => `${box}:${d}`) : [box];
};

export function rdnaOnJobStart(stateDir: string, p: { name: string; cmd: string; box?: string; device?: string; safeRun?: boolean; locked?: boolean; tag?: string; track?: string; stage?: string; lever?: string; priority?: string; timeoutS?: number; roofPctBefore?: number; pkg?: string; parts?: string[]; workload?: string; threadId?: string }): string | undefined {
  return guardRdna(stateDir, () => {
    if (!isRdnaShadow(stateDir)) return undefined;
    const runId = newRunId();
    const route: RdnaRoute = p.box ? (p.safeRun ? "safeRun" : "boxJob") : p.locked ? "localGpu" : isRawSshCommand(p.cmd) ? "ssh" : "local";
    const targetSet = resolveTargetSet(stateDir, p.box, p.device, p.locked);
    emitProposed(stateDir, { runId, ...(p.threadId ? { threadId: p.threadId } : {}), route, source: "job_start", jobName: p.name, tag: p.tag, track: p.track, box: p.box, targetSet, leaseExpected: route !== "ssh" && route !== "local", stage: p.stage, lever: p.lever, priority: p.priority, timeoutS: p.timeoutS, roofPctBefore: p.roofPctBefore, pkg: p.pkg, parts: p.parts, workload: p.workload });
    activeJobs.set(jobKey(stateDir, p.name), { runId, route, tag: p.tag, box: p.box, lever: p.lever, stage: p.stage });
    return runId;
  });
}

export function rdnaOnJobFinished(stateDir: string, s: { name: string; state: string; exitCode?: number }): void {
  guardRdna(stateDir, () => {
    if (!isRdnaShadow(stateDir)) return;
    const j = activeJobs.get(jobKey(stateDir, s.name));
    activeJobs.delete(jobKey(stateDir, s.name));
    if (!j || j.route === "safeRun") return;
    emitMeasured(stateDir, { runId: j.runId, route: j.route, jobName: s.name, tag: j.tag, box: j.box, stage: j.stage, lever: j.lever, exitCode: s.exitCode ?? (s.state === "done" ? 0 : 1), verdict: s.state });
  });
}

export function rdnaOnJobStop(stateDir: string, name: string): boolean | undefined {
  return guardRdna(stateDir, () => {
    if (!isRdnaShadow(stateDir)) return false;
    let j = activeJobs.get(jobKey(stateDir, name));
    activeJobs.delete(jobKey(stateDir, name));
    if (!j) {
      const p = [...readRdnaEvents(stateDir).events].reverse().find((e): e is RdnaProposedEvent => e.type === "proposed" && e.jobName === name);
      if (p) j = { runId: p.runId, route: p.route, tag: p.tag, box: p.box };
    }
    if (!j) return false;
    return emitRdnaEvent<RdnaCancelledEvent>(stateDir, { type: "cancelled", runId: j.runId, jobName: name, tag: j.tag, box: j.box, remoteMayRun: Boolean(j.box || j.route === "ssh"), why: "job_stop" }) ?? false;
  });
}
