/** Row of reviewed jobs (`loom-pi row`): starts the next eligible job via lib/transport.ts & lib/gpulock.ts. */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { boxHeld, findBox } from "./box.ts";
import { describeExit, runTag, sq, sshArgv, waitScript } from "./boxrun.ts";
import { readBoxRuns } from "./boxruns.ts";
import { sshDropped } from "./boxretry.ts";
import { type LoomConfig, lockDevices } from "./config.ts";
import { emitEvent } from "./events.ts";
import { type DStateGpuProc, findDStateGpuProcs, readFaultLatch } from "./gpuhang.ts";
import { gpuStatus } from "./gpulock.ts";
import { workspaceTag } from "./lockroot.ts";
import { mailRoot as defaultMailRoot, send as sendMail } from "./mail.ts";
import { shell } from "./platform.ts";
import { readState, withLock } from "./state.ts";
import { type SpawnFn, type StepRequest, getTransport, loadTransports, spawnCollect, tailOf } from "./transport.ts";

export type RowStatus = "queued" | "running" | "passed" | "failed" | "no_verdict" | "aside" | "faulted";
export interface RowJobSpec {
  name: string; command: string; folder: string; machine: string; timeLimitS: number;
  files: Record<string, string>; rule: string; ruleSha?: string; reviewedBy: string; owner: string;
  after?: string[]; judge?: string; device?: string;
}
export interface RowJob extends RowJobSpec {
  status: RowStatus; addedAt: string; startedAt?: string; endedAt?: string; reason?: string;
  pid?: number; host?: string; tag?: string; ruleCopy?: string; logFile?: string; exit?: number; judgeExit?: number;
}
export interface RowState { jobs: RowJob[]; paused: boolean; pauseReason?: string; pauseFault: boolean; }
export interface RowRunOpts {
  once?: boolean; now?: () => number; sleep?: (ms: number) => Promise<void>; spawn?: SpawnFn;
  out?: (s: string) => void; mailRoot?: string; from?: string; pollMs?: number; maxBusyTicks?: number;
  pidAlive?: (pid: number) => boolean; checkDState?: () => DStateGpuProc[]; readKernelLog?: () => string | Promise<string>;
}
export interface StepOutcome { action: "ran" | "reconciled" | "paused" | "faulted" | "busy" | "idle"; job?: string; status?: RowStatus; reason?: string; }

type LogRow =
  | { op: "add"; ts: string; job: RowJobSpec; at?: number }
  | { op: "move"; ts: string; name: string; at: number } | { op: "drop"; ts: string; name: string }
  | { op: "pause"; ts: string; reason?: string; fault?: boolean } | { op: "resume"; ts: string }
  | ({ op: "state"; ts: string; name: string; status: RowStatus } & Partial<Pick<RowJob, "reason" | "pid" | "host" | "tag" | "ruleCopy" | "ruleSha" | "logFile" | "exit" | "judgeExit">>);

const BOX_CHANGED_EXIT = 94;
const FAULT_CODES = new Set([99, 98, 97, 96, 124, 255]);
const FAULT_RE = /\b(?:device[\s_-]?lost|gpu[\s_-]?hang|hipError(?:DeviceLost|IllegalAddress|Unknown)|amdgpu[^\n]*(?:page fault|gpu reset|ring[^\n]*timeout|hang)|kfd[^\n]*(?:fault|hang)|HALTED the box)\b/i;
const rowFile = (stateDir: string) => path.join(stateDir, "row.jsonl");
const safe = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "_");
const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const iso = (now: () => number) => new Date(now()).toISOString();
const readTail = (f?: string) => { try { return f ? tailOf(fs.readFileSync(f, "utf-8")) : ""; } catch { return ""; } };
const append = (stateDir: string, r: LogRow) => { fs.mkdirSync(stateDir, { recursive: true }); fs.appendFileSync(rowFile(stateDir), JSON.stringify(r) + "\n"); };
const needStr = (v: unknown, f: string) => { if (typeof v !== "string" || !v.trim()) throw new Error(`job file missing ${f}`); return v.trim(); };

const needSha = (v: unknown, f: string) => { const h = needStr(v, f).toLowerCase(); if (!/^[0-9a-f]{64}$/.test(h)) throw new Error(`invalid sha256 for ${f}`); return h; };
const defaultPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; }
};
export function loadJobFile(file: string): RowJobSpec {
  const abs = path.resolve(file), raw = JSON.parse(fs.readFileSync(abs, "utf-8")) as Record<string, unknown>;
  const name = needStr(raw.name, "name"), timeLimitS = Number(raw.timeLimitS ?? raw.timeoutS ?? raw.time_limit_s);
  if (/\s/.test(name)) throw new Error(`job name cannot contain whitespace: ${name}`);
  if (!Number.isFinite(timeLimitS) || timeLimitS <= 0) throw new Error("job file needs positive timeLimitS");
  if (!raw.files || typeof raw.files !== "object") throw new Error("job file missing files");
  const reviewedBy = needStr(raw.reviewedBy ?? raw.reviewed_by, "reviewedBy");
  const pairs: Array<[string, string]> = Array.isArray(raw.files)
    ? raw.files.map((x: any) => [needStr(x?.path, "files[].path"), needSha(x?.sha256, "files[].sha256")])
    : Object.entries(raw.files as Record<string, unknown>).map(([k, v]) => [k, needSha(v, k)]);
  const files = Object.fromEntries(pairs);
  const rawFolder = needStr(raw.folder, "folder"), folder = rawFolder.startsWith("~/") ? rawFolder : path.resolve(path.dirname(abs), rawFolder);
  const machine = needStr(raw.machine, "machine"), rawRule = needStr(raw.rule, "rule");
  const rule = !path.isAbsolute(rawRule) && !fs.existsSync(path.resolve(folder, rawRule)) && machine !== "local" && fs.existsSync(path.resolve(path.dirname(abs), rawRule)) ? path.resolve(path.dirname(abs), rawRule) : rawRule;
  const ruleSha = raw.ruleSha === undefined ? undefined : needSha(raw.ruleSha, "ruleSha");
  const after = raw.after === undefined ? undefined : Array.isArray(raw.after) ? raw.after.map((x) => needStr(x, "after[]")) : (() => { throw new Error("after must be an array"); })();
  return {
    name, command: needStr(raw.command, "command"), folder, machine, timeLimitS, files, rule, ...(ruleSha ? { ruleSha } : {}), reviewedBy,
    owner: raw.owner !== undefined ? needStr(raw.owner, "owner") : reviewedBy,
    ...(after?.length ? { after } : {}), ...(raw.judge !== undefined ? { judge: needStr(raw.judge, "judge") } : {}), ...(raw.device !== undefined ? { device: needStr(raw.device, "device") } : {}),
  };
}
export function readRow(stateDir: string): RowState {
  let raw = "";
  try { raw = fs.readFileSync(rowFile(stateDir), "utf-8"); } catch { return { jobs: [], paused: false, pauseFault: false }; }
  let jobs: RowJob[] = [], paused = false, pauseFault = false, pauseReason: string | undefined;
  for (const line of raw.split("\n")) {
    let r: LogRow;
    try { if (!line.trim()) continue; r = JSON.parse(line) as LogRow; } catch { continue; }
    if (r.op === "pause") { paused = true; pauseReason = r.reason; pauseFault = !!r.fault; }
    else if (r.op === "resume") { paused = false; pauseReason = undefined; pauseFault = false; }
    else if (r.op === "add") jobs.splice(r.at === undefined ? jobs.length : Math.max(0, Math.min(r.at, jobs.length)), 0, { ...r.job, status: "queued", addedAt: r.ts });
    else {
      const i = jobs.findIndex((x) => x.name === r.name);
      if (i < 0) continue;
      if (r.op === "move") jobs.splice(Math.max(0, Math.min(r.at, jobs.length - 1)), 0, jobs.splice(i, 1)[0]);
      else if (r.op === "drop") jobs = jobs.filter((x) => x.name !== r.name);
      else if (r.op === "state") { const { op: _, ts, name: _n, ...rest } = r; jobs[i] = { ...jobs[i], ...rest, ...(r.status === "running" ? { startedAt: ts } : { endedAt: ts }) }; }
    }
  }
  return { jobs, paused, pauseReason, pauseFault };
}

export function addRowJob(stateDir: string, job: RowJobSpec, opts: { at?: number; now?: () => number } = {}): RowJob {
  if (readRow(stateDir).jobs.some((j) => j.name === job.name)) throw new Error(`job ${job.name} already exists in row`);
  let ruleSha = job.ruleSha;
  if (!ruleSha) try { const rp = path.resolve(job.folder, job.rule), b = fs.statSync(rp).isFile() ? fs.readFileSync(rp) : undefined; if (b?.toString("utf-8").trim()) ruleSha = sha256(b); } catch {}
  const stored: RowJobSpec = ruleSha ? { ...job, ruleSha } : job, ts = iso(opts.now ?? Date.now);
  append(stateDir, { op: "add", ts, job: stored, ...(opts.at !== undefined ? { at: opts.at } : {}) });
  return { ...stored, status: "queued", addedAt: ts };
}
export function moveRowJob(stateDir: string, name: string, at: number, now: () => number = Date.now): void {
  if (!readRow(stateDir).jobs.some((j) => j.name === name)) throw new Error(`unknown row job ${name}`);
  append(stateDir, { op: "move", ts: iso(now), name, at: Math.max(0, at) });
}
export function dropRowJob(stateDir: string, name: string, now: () => number = Date.now, pidAlive = defaultPidAlive): void {
  const j = readRow(stateDir).jobs.find((x) => x.name === name);
  if (!j) throw new Error(`unknown row job ${name}`);
  if (j.status === "running" && (!j.host || j.host === os.hostname()) && j.pid && pidAlive(j.pid)) throw new Error(`cannot drop running job ${name}`);
  append(stateDir, { op: "drop", ts: iso(now), name });
}
export const pauseRow = (stateDir: string, reason?: string, opts: { fault?: boolean; now?: () => number } = {}) =>
  append(stateDir, { op: "pause", ts: iso(opts.now ?? Date.now), ...(reason ? { reason } : {}), ...(opts.fault ? { fault: true } : {}) });
export const resumeRow = (stateDir: string, now: () => number = Date.now) => append(stateDir, { op: "resume", ts: iso(now) });
export function depState(job: RowJob, jobs: RowJob[]): { kind: "ready" | "waiting" | "blocked"; reason?: string } {
  let wait: string | undefined;
  for (const dep of job.after ?? []) {
    const d = jobs.find((x) => x.name === dep);
    if (!d) return { kind: "blocked", reason: `after ${dep} (missing)` };
    if (d.status === "passed") continue;
    if (d.status === "queued" || d.status === "running") wait ??= `waiting on ${dep} (${d.status})`;
    else return { kind: "blocked", reason: `blocked: ${dep} ${d.status}` };
  }
  return wait ? { kind: "waiting", reason: wait } : { kind: "ready" };
}
export function formatRow(st: RowState): string[] {
  const lines = st.paused ? [`PAUSED${st.pauseFault ? " (fault)" : ""}${st.pauseReason ? `: ${st.pauseReason}` : ""}`] : [];
  return lines.concat(st.jobs.map((j, i) => {
    const note = j.reason ?? (j.status === "queued" ? depState(j, st.jobs).reason : undefined);
    return `${i + 1}. [${j.status}] ${j.name} (${j.machine}${j.device ? `:${j.device}` : ""})${note ? ` — ${note}` : ""}`;
  }));
}
function notify(cfg: LoomConfig, owner: string, type: "row-start" | "row-end" | "incident", text: string, data: Record<string, unknown>, opts: RowRunOpts, urgent = false): void {
  const d = new Date((opts.now ?? Date.now)());
  emitEvent(cfg, type, text, data, () => d);
  try { sendMail({ from: opts.from ?? "row", to: owner, text, urgent }, opts.mailRoot ?? defaultMailRoot(), d); } catch {}
}
function haltRow(cfg: LoomConfig, job: RowJob, reason: string, opts: RowRunOpts): StepOutcome {
  pauseRow(cfg.stateDir, reason, { fault: true, now: opts.now });
  notify(cfg, job.owner, "incident", `row paused: ${reason}`, { job: job.name, machine: job.machine }, opts, true);
  return { action: "paused", job: job.name, reason };
}

function markAside(cfg: LoomConfig, job: RowJob, reason: string, opts: RowRunOpts, exit?: number): StepOutcome {
  append(cfg.stateDir, { op: "state", ts: iso(opts.now ?? Date.now), name: job.name, status: "aside", reason, ...(exit !== undefined ? { exit } : {}) });
  notify(cfg, job.owner, "row-end", `row job ${job.name} set aside: ${reason}`, { job: job.name, machine: job.machine, status: "aside", ...(exit !== undefined ? { exit } : {}), reason }, opts);
  return { action: "ran", job: job.name, status: "aside", reason };
}
function checkInputs(job: RowJob): { ok: true; ruleBytes: Buffer; ruleSha: string } | { ok: false; reason: string } {
  let ruleBytes: Buffer;
  try {
    const rp = path.resolve(job.folder, job.rule);
    if (!fs.statSync(rp).isFile()) return { ok: false, reason: `missing rule: ${job.rule}` };
    ruleBytes = fs.readFileSync(rp);
  } catch { return { ok: false, reason: `missing rule: ${job.rule}` }; }
  if (!ruleBytes.toString("utf-8").trim()) return { ok: false, reason: `empty rule: ${job.rule}` };
  const ruleSha = sha256(ruleBytes);
  if (job.ruleSha && ruleSha !== job.ruleSha) return { ok: false, reason: `changed rule ${job.rule}: expected ${job.ruleSha.slice(0, 12)}, got ${ruleSha.slice(0, 12)}` };
  if (job.machine === "local") for (const [rel, want] of Object.entries(job.files)) {
    let got: string;
    try { got = sha256(fs.readFileSync(path.resolve(job.folder, rel))); } catch { return { ok: false, reason: `missing file: ${rel}` }; }
    if (got !== want) return { ok: false, reason: `changed file ${rel}: expected ${want.slice(0, 12)}, got ${got.slice(0, 12)}` };
  }
  return { ok: true, ruleBytes, ruleSha };
}
async function detectFault(cfg: LoomConfig, machine: string, rc: number, tail: string, opts: RowRunOpts): Promise<string | undefined> {
  const latch = readFaultLatch(cfg.stateDir, machine);
  if (latch) return `fault latch on ${machine}: ${latch.reason}`;
  const d = machine === "local" ? (opts.checkDState ?? findDStateGpuProcs)() : [];
  if (d.length) return `D-state GPU hang (${d.map((p) => `${p.comm}:${p.pid}`).join(", ")})`;
  if (FAULT_CODES.has(rc)) return `machine fault on ${machine}: ${rc === 124 ? "time limit reached without an end" : rc === 255 ? "lost connection" : describeExit(rc, false)}`;
  if (rc === 0) return undefined;
  if (sshDropped(tail)) return `lost connection to ${machine}`;
  const m = FAULT_RE.exec(tail);
  if (m) return `machine fault sign in log (${m[0]})`;
  if (rc === 137) {
    const klog = opts.readKernelLog ? await opts.readKernelLog() : (machine === "local" && !process.env.LOOM_DISTRO_TEST ? (await (opts.spawn ?? spawnCollect)("journalctl", ["-k", "--since", "-5m", "--no-pager"], { timeoutMs: 2000 })).stdout : "");
    const km = FAULT_RE.exec(klog);
    if (km) return `exit 137 with kernel fault (${km[0]})`;
  }
  return undefined;
}
async function finishJob(cfg: LoomConfig, job: RowJob, rc: number, tail: string, opts: RowRunOpts): Promise<StepOutcome> {
  const now = opts.now ?? Date.now;
  if (job.machine !== "local" && Object.keys(job.files).length > 0 && rc === BOX_CHANGED_EXIT) {
    const names = [...tail.matchAll(/^(.+?): FAILED(?: open or read)?$/gm)].map((m) => m[1]);
    // Without a named file it is the command's own exit code.
    if (names.length) return markAside(cfg, job, `changed on ${job.machine}: ${names.join(", ")}`, opts, rc);
  }
  const fault = await detectFault(cfg, job.machine, rc, tail, opts);
  if (fault) {
    append(cfg.stateDir, { op: "state", ts: iso(now), name: job.name, status: "faulted", reason: fault, exit: rc });
    haltRow(cfg, job, `${job.name}: ${fault}`, opts);
    emitEvent(cfg, "row-end", `row faulted on ${job.name} (${job.machine}): ${fault}`, { job: job.name, machine: job.machine, status: "faulted", exit: rc, reason: fault }, () => new Date(now()));
    return { action: "faulted", job: job.name, status: "faulted", reason: fault };
  }
  let status: RowStatus = rc === 0 ? "passed" : "failed", reason = rc === 0 ? undefined : `exit ${rc}`, judgeExit: number | undefined;
  if (rc === 0 && job.judge) {
    const ruleCopy = job.ruleCopy ?? path.resolve(job.folder, job.rule), logFile = job.logFile ?? "";
    const jr = await (opts.spawn ?? spawnCollect)(...shell(job.judge.replace(/\{rule\}/g, ruleCopy).replace(/\{log\}/g, logFile)), {
      cwd: fs.existsSync(job.folder) ? job.folder : cfg.workspace, timeoutMs: 60_000,
      env: { ...process.env, LOOM_ROW_RULE: ruleCopy, LOOM_ROW_LOG: logFile, LOOM_ROW_JOB: job.name, LOOM_ROW_EXIT: String(rc) },
    });
    judgeExit = jr.code;
    [status, reason] = jr.code === 0 ? ["passed", undefined] : jr.code === 1 ? ["failed", "judge failed (exit 1)"] : ["no_verdict", `judge exited ${jr.code}`];
  }
  append(cfg.stateDir, { op: "state", ts: iso(now), name: job.name, status, ...(reason ? { reason } : {}), exit: rc, ...(judgeExit !== undefined ? { judgeExit } : {}) });
  notify(cfg, job.owner, "row-end", `row job ${job.name} (${job.machine}): ${status}${reason ? ` (${reason})` : ""}`, { job: job.name, machine: job.machine, status, exit: rc, ...(judgeExit !== undefined ? { judgeExit } : {}), ...(reason ? { reason } : {}) }, opts);
  return { action: "ran", job: job.name, status, reason };
}

async function lookupEnded(cfg: LoomConfig, j: RowJob, opts: RowRunOpts): Promise<"running" | { rc: number; tail: string } | undefined> {
  if (!j.tag) return undefined;
  try {
    const rf = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "box-run", `${j.tag}.result.json`), "utf-8")) as { rc?: number; verdict?: string; out?: string };
    if (typeof rf.rc === "number" && rf.verdict !== "unknown") return { rc: rf.rc, tail: rf.out ? tailOf(rf.out) : readTail(j.logFile) };
  } catch {}
  const row = readBoxRuns(cfg.stateDir).findLast((r) => r.tag === j.tag);
  if (row && typeof row.exit === "number") return { rc: row.exit, tail: readTail(j.logFile) };
  if (j.machine === "local") return undefined;
  try {
    const box = findBox(cfg, j.machine);
    if (!box.safeRun) return undefined;
    const w = await (opts.spawn ?? spawnCollect)(...sshArgv(box, waitScript(box.safeRun, j.tag, 1)), { timeoutMs: 30_000 });
    if (w.code === 124 && !/\bEND rc=\d+/.test(w.stdout)) return "running";
    if (w.code === 255 || w.timedOut) return undefined;
    const out = w.stdout + w.stderr;
    if (j.logFile && !fs.existsSync(j.logFile)) { fs.mkdirSync(path.dirname(j.logFile), { recursive: true }); fs.writeFileSync(j.logFile, out); }
    return { rc: w.code, tail: tailOf(out) };
  } catch { return undefined; }
}
async function reconcileRunning(cfg: LoomConfig, jobs: RowJob[], opts: RowRunOpts): Promise<{ outcome?: StepOutcome; activeMachines: Set<string>; reconciled: boolean }> {
  const alive = opts.pidAlive ?? defaultPidAlive, host = os.hostname(), activeMachines = new Set<string>();
  let reconciled = false;
  for (const j of jobs.filter((x) => x.status === "running")) {
    if ((!j.host || j.host === host) && j.pid && alive(j.pid)) { activeMachines.add(j.machine); continue; }
    const found = await lookupEnded(cfg, j, opts);
    if (found === "running") { activeMachines.add(j.machine); continue; }
    if (found) {
      const end = await finishJob(cfg, j, found.rc, found.tail, opts);
      if (end.action === "faulted") return { outcome: end, activeMachines, reconciled: true };
      reconciled = true;
      continue;
    }
    return { outcome: haltRow(cfg, j, `running job ${j.name} lost its runner (pid ${j.pid ?? "?"}) and its outcome is unknown`, opts), activeMachines, reconciled };
  }
  return { activeMachines, reconciled };
}
function machineBusy(cfg: LoomConfig, job: RowJob, activeMachines: Set<string>, nowMs: number): "free" | "busy" | { aside: string } | { fault: string } {
  const latch = readFaultLatch(cfg.stateDir, job.machine);
  if (latch) return { fault: `fault latch on ${job.machine}: ${latch.reason}` };
  if (activeMachines.has(job.machine)) return "busy";
  if (job.machine === "local") return gpuStatus(cfg.stateDir, job.device ? `local:${job.device}` : "local", cfg.gpuLocks.maxWaitMin, nowMs).holders.length ? "busy" : "free";
  try {
    findBox(cfg, job.machine);
    const devs = job.device ? lockDevices(cfg, job.machine, job.device) : undefined, lock = devs ? `${job.machine}:${devs.join("+")}` : job.machine;
    return gpuStatus(cfg.stateDir, lock, cfg.gpuLocks.maxWaitMin, nowMs).holders.length || boxHeld(cfg.stateDir, job.machine) || readState(cfg.stateDir).boxes?.[job.machine]?.trial ? "busy" : "free";
  } catch (e) { return { aside: (e as Error).message }; }
}
export async function stepRow(cfg: LoomConfig, opts: RowRunOpts = {}): Promise<StepOutcome> {
  const now = opts.now ?? Date.now, st0 = readRow(cfg.stateDir);
  if (st0.paused) return { action: "paused", reason: st0.pauseReason };
  const rec = await reconcileRunning(cfg, st0.jobs, opts);
  if (rec.outcome) return rec.outcome;
  if (rec.reconciled) return { action: "reconciled" };
  let claimed: { job: RowJob; tag: string; localDir: string } | undefined, busy = false, faultOut: StepOutcome | undefined;
  withLock(cfg.stateDir, () => {
    const st = readRow(cfg.stateDir);
    if (st.paused) return;
    for (const job of st.jobs) {
      if (job.status !== "queued" || depState(job, st.jobs).kind !== "ready") continue;
      const inp = checkInputs(job);
      if (!inp.ok) { markAside(cfg, job, inp.reason, opts); continue; }
      const m = machineBusy(cfg, job, rec.activeMachines, now());
      if (m === "busy") { busy = true; continue; }
      if (typeof m === "object" && "aside" in m) { markAside(cfg, job, m.aside, opts); continue; }
      if (typeof m === "object" && "fault" in m) { faultOut = haltRow(cfg, job, `${job.name}: ${m.fault}`, opts); return; }
      const tag = runTag(workspaceTag(cfg.workspace), `row-${job.name}`, String(now()).slice(-6));
      const localDir = path.join(cfg.stateDir, "row", "runs", tag), rulesDir = path.join(cfg.stateDir, "row", "rules");
      fs.mkdirSync(rulesDir, { recursive: true });
      const ruleCopy = path.join(rulesDir, `${safe(job.name)}.rule`), logFile = path.join(localDir, "step.log");
      fs.writeFileSync(ruleCopy, inp.ruleBytes);
      append(cfg.stateDir, { op: "state", ts: iso(now), name: job.name, status: "running", pid: process.pid, host: os.hostname(), tag, ruleCopy, ruleSha: inp.ruleSha, logFile });
      claimed = { job: { ...job, status: "running", tag, ruleCopy, ruleSha: inp.ruleSha, logFile }, tag, localDir };
      return;
    }
  });
  if (faultOut) return faultOut;
  if (!claimed) { const st = readRow(cfg.stateDir); return st.paused ? { action: "paused", reason: st.pauseReason } : busy || rec.activeMachines.size ? { action: "busy" } : { action: "idle" }; }
  const { job, tag, localDir } = claimed, isLocal = job.machine === "local";
  notify(cfg, job.owner, "row-start", `row job ${job.name} started on ${job.machine}`, { job: job.name, machine: job.machine, tag, ruleCopy: job.ruleCopy, ruleSha: job.ruleSha }, opts);
  await loadTransports();
  const tr = getTransport(isLocal ? "local" : findBox(cfg, job.machine).safeRun ? "safeRun" : "boxjob");
  const files = Object.entries(job.files), dir = job.folder.startsWith("~/") ? `~/${sq(job.folder.slice(2))}` : sq(job.folder);
  const check = files.length ? `(printf '%s\\n' ${files.map(([f, h]) => sq(`${h}  ${f}`)).join(" ")} | sha256sum -c || exit ${BOX_CHANGED_EXIT}) || exit $?; ` : "";
  const cmd = isLocal ? job.command : `cd ${dir} || exit $?; ${check}${job.command}`;
  const req: StepRequest = { box: job.machine, device: job.device, cmd, tag, stage: "bench", who: job.owner, timing: true, timeoutS: job.timeLimitS, localDir };
  const res = await tr.run(isLocal ? { ...cfg, workspace: job.folder } : cfg, req, { spawn: opts.spawn, now, sleep: opts.sleep, out: opts.out });
  return finishJob(cfg, job, res.rc, res.tail, opts);
}
export async function runRow(cfg: LoomConfig, opts: RowRunOpts = {}): Promise<{ steps: StepOutcome[]; last: StepOutcome }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))), steps: StepOutcome[] = [];
  for (let busyTicks = 0; ;) {
    const r = await stepRow(cfg, opts);
    steps.push(r);
    if (r.action === "paused" || r.action === "faulted" || r.action === "idle") return { steps, last: r };
    if (r.action === "reconciled") continue;
    if (r.action === "ran") { if (opts.once) return { steps, last: r }; busyTicks = 0; continue; }
    if (opts.once || (opts.maxBusyTicks !== undefined && ++busyTicks >= opts.maxBusyTicks)) return { steps, last: r };
    await sleep(opts.pollMs ?? 5000);
  }
}
