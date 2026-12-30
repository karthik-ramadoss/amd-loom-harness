/**
 * `loom-pi compare`: a standard comparison of package folders inside one running server. For a small gain one server
 * start is not enough: between starts the same kernels differ by more than the gain, and a kernel that is faster alone
 * can be slower in the server. So:
 *
 *   - Arms: the base and one to three candidates. The base runs as a copy loaded the same way as the candidates (all of
 *     them staged through the server's variants API, lib/warm.ts), because the version loaded at startup is loaded
 *     differently: that one only warms up and is never counted.
 *   - Several starts (default 6, at least 4 for a verdict). Per start: the arms are staged in a rotating order (all
 *     orders in turn), then one palindrome run (D N P P N D) whose order is the staging order moved by one place.
 *   - One number per start and arm pair: the mean difference. The verdict comes from the starts, not the single
 *     runs: the mean of the per-start differences with its 95% margin (Student's t).
 *   - Invalid if the base copies' answers differ among themselves; a candidate whose answers differ is "words differ"
 *     and gets no verdict (unless allowed).
 *   - A crash may be repeated, a bad number never. Every attempt is in the file, which is written after every attempt;
 *     a second call with the same file goes on where it stopped. A budget in seconds covers everything.
 *
 * The packages must be swappable inside one server (scripts/loom/variantswap.py check); if not, it stops and says why.
 * The benchmark is the project's perf command (commands.perf, or commands.perfFocus[focus]): it must accept --serve
 * and LOOM_PERF_URL (scripts/loom/perf_decode.py does). Its last JSON line gives the metrics (the primary ones decide)
 * and, if it has them, `answers`: the texts it got, as a string or a list of strings (kept as a fingerprint).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type LoomConfig, fillTemplate } from "./config.ts";
import { type Runner, lastJson, tailText } from "./exec.ts";
import { type Probe, RUN_MARKER, waitCool } from "./gpu.ts";
import { stageTimeoutMs } from "./gpuhang.ts";
import { QueueFullError, acquire } from "./gpulock.ts";
import { workspaceTag } from "./lockroot.ts";
import { focusMeasureCfg } from "./measure.ts";
import { localEnv, shell } from "./platform.ts";
import { higherIsBetter, tQuantile } from "./stats.ts";
import { focusError } from "./trial.ts";
import * as warm from "./warm.ts";

export const DEFAULT_STARTS = 6;
/** Fewer complete starts than this give no verdict. */
export const MIN_STARTS = 4;
export const MAX_CANDIDATES = 3;
/** The base copy is D; the candidates are N, P and Q in the order given. */
const ARM_IDS = ["D", "N", "P", "Q"];

export interface Arm {
  id: string;
  pkg: string;
  /** model.json and program/ (not the weights), so a file is not continued with packages that changed. */
  sha: string;
}

export interface Leg {
  arm: string;
  metrics: Record<string, number>;
  /** A fingerprint of the answers, when the perf command prints them. */
  words?: string;
  tempC?: number;
}

export interface StartRecord {
  index: number;
  /** The order the arms were staged in, and the palindrome they ran in. */
  stage: string;
  run: string;
  /** The run on the server's own start, which only warms up. */
  warmup?: Leg;
  legs: Leg[];
  tempStartC?: number;
  /** Candidates for which the server compiled no kernel anew: they run the base's kernels. */
  reusedAll?: string[];
  /** Seconds from the cool start to the server stopping, with the GPU held. */
  usedS: number;
  at: string;
}

export interface Attempt {
  index: number;
  status: "ok" | "crash" | "bad";
  error?: string;
  /** The runs a failed attempt finished, for the record: a bad number is kept here, never measured again. */
  legs?: Leg[];
  waitedS: number;
  usedS: number;
  at: string;
}

export interface CompareFile {
  version: 1;
  arms: Arm[];
  focus?: string;
  /** The metrics that decide; none: every metric all runs printed. */
  metrics: string[];
  allowWordsDiffer?: boolean;
  startsTarget: number;
  starts: StartRecord[];
  attempts: Attempt[];
}

/* ------------------------------------------------------------------------------------------ */
/* Orders                                                                                      */
/* ------------------------------------------------------------------------------------------ */

const permutations = <T>(xs: T[]): T[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));

/**
 * The orders of start `index` for arms `ids` (the base first). Staging: every order in turn, as the rotations of one
 * order that begins with the base, then of the next, so that any run of starts is as balanced as it can be (each arm
 * staged in each place equally often, to within one). Running: the staging order moved by one place (nothing runs in
 * the place it was staged in), then mirrored, so each arm is measured twice, at opposite ends of the start's time.
 * The same for any count: more starts continue the sequence.
 */
export function startOrders(ids: string[], index: number): { stage: string; run: string } {
  const k = ids.length;
  const classes = permutations(ids.slice(1));
  const first = [ids[0], ...classes[Math.floor(index / k) % classes.length]];
  const stage = [...first.slice(index % k), ...first.slice(0, index % k)];
  const half = [...stage.slice(1), stage[0]];
  return { stage: stage.join(""), run: half.join("") + [...half].reverse().join("") };
}

/* ------------------------------------------------------------------------------------------ */
/* The verdict                                                                                 */
/* ------------------------------------------------------------------------------------------ */

export type PairVerdict = "faster" | "slower" | "no difference" | "no verdict" | "words differ";

export interface PairResult {
  /** `arm` against `vs`: diff is arm minus vs, in the metric's own unit; the verdict is about arm. */
  arm: string;
  vs: string;
  metric: string;
  diff: number;
  margin: number | null;
  /** diff as a percent of the base copy's mean. */
  percent: number | null;
  perStart: number[];
  verdict: PairVerdict;
}

export interface Judged {
  starts: number;
  startsTarget: number;
  attempts: number;
  failed: Attempt[];
  /** Seconds the starts took, with the GPU held. */
  usedS: number;
  arms: Arm[];
  /** Per arm: its answers equal the base's in every run. Absent: the perf command printed none. */
  words?: Record<string, boolean>;
  invalid?: string;
  /** Candidates that ran the base's kernels in some start (nothing compiled anew). */
  reusedAll?: string[];
  pairs: PairResult[];
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const stdev = (xs: number[]) => {
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
};
// + 0: a small negative number rounds to 0, not -0.
const round = (x: number, digits: number) => Math.round(x * 10 ** digits) / 10 ** digits + 0;

/** The answers as a short fingerprint, or undefined when there are none. */
export function wordsKey(answers: unknown): string | undefined {
  const text = typeof answers === "string" ? answers : Array.isArray(answers) && answers.every((a) => typeof a === "string") ? answers.join("\n") : undefined;
  return text === undefined ? undefined : crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * What the starts say. The mean of an arm's runs in a start, less the other arm's, is that start's number; the
 * verdict is the mean of those numbers against its 95% margin (t, n-1 degrees): `faster` when the arm is better by
 * more than the margin (which direction is better: lib/stats.ts higherIsBetter), `slower` when worse by more,
 * else `no difference`. Under MIN_STARTS complete starts: `no verdict`. Printed numbers are rounded; the verdict is not.
 */
export function judge(file: CompareFile, o: { allowWordsDiffer?: boolean } = {}): Judged {
  const allow = o.allowWordsDiffer || file.allowWordsDiffer;
  const ids = file.arms.map((a) => a.id);
  const legsOf = (s: StartRecord, id: string) => s.legs.filter((l) => l.arm === id);
  const starts = file.starts.filter((s) => ids.every((id) => legsOf(s, id).length > 0));
  const n = starts.length;
  const all = starts.flatMap((s) => s.legs);
  const out: Judged = {
    starts: n,
    startsTarget: file.startsTarget,
    attempts: file.attempts.length,
    failed: file.attempts.filter((a) => a.status !== "ok"),
    usedS: round(file.starts.reduce((t, s) => t + s.usedS, 0), 1),
    arms: file.arms,
    pairs: [],
  };
  const reused = [...new Set(starts.flatMap((s) => s.reusedAll ?? []))].sort();
  if (reused.length) out.reusedAll = reused;
  const ref = all.find((l) => l.arm === ids[0])?.words;
  let same: Record<string, boolean> | undefined;
  if (n > 0 && all.every((l) => l.words !== undefined)) {
    same = Object.fromEntries(ids.map((id) => [id, all.filter((l) => l.arm === id).every((l) => l.words === ref)]));
    out.words = same;
    if (!same[ids[0]]) out.invalid = "the base copies gave different answers among themselves";
  }
  const metrics = file.metrics.length ? file.metrics : Object.keys(all[0]?.metrics ?? {});
  for (const metric of metrics.filter((m) => all.length && all.every((l) => typeof l.metrics[m] === "number"))) {
    const baseMean = mean(all.filter((l) => l.arm === ids[0]).map((l) => l.metrics[metric]));
    for (let i = 1; i < ids.length; i++) {
      for (let j = 0; j < i; j++) {
        const [arm, vs] = [ids[i], ids[j]];
        const perStart = starts.map((s) => mean(legsOf(s, arm).map((l) => l.metrics[metric])) - mean(legsOf(s, vs).map((l) => l.metrics[metric])));
        const diff = mean(perStart);
        const margin = n > 1 ? (tQuantile(0.975, n - 1) * stdev(perStart)) / Math.sqrt(n) : null;
        const better = higherIsBetter(metric) ? diff : -diff;
        let verdict: PairVerdict;
        if (out.invalid) verdict = "no verdict";
        else if (same && !allow && !(same[arm] && same[vs])) verdict = "words differ";
        else if (n < MIN_STARTS || margin === null) verdict = "no verdict";
        else verdict = better > margin ? "faster" : better < -margin ? "slower" : "no difference";
        out.pairs.push({ arm, vs, metric, diff: round(diff, 4), margin: margin === null ? null : round(margin, 4), percent: baseMean ? round((diff / baseMean) * 100, 3) : null, perStart: perStart.map((x) => round(x, 4)), verdict });
      }
    }
  }
  return out;
}

const signed = (x: number, digits = 4) => `${x >= 0 ? "+" : ""}${x.toFixed(digits)}`;

/** The judgement as text: the arms, the words, then one line per arm pair and metric. */
export function formatJudged(j: Judged): string {
  const lines = [`${j.starts} of ${j.startsTarget} starts (${MIN_STARTS} needed for a verdict), ${j.attempts} attempts${j.failed.length ? `, ${j.failed.length} failed` : ""}, ${j.usedS} s`];
  for (const a of j.arms) lines.push(`  ${a.id}  ${a.id === j.arms[0].id ? "base copy " : "candidate "} ${a.pkg}`);
  if (!j.words) lines.push("words: not checked (the perf command prints no `answers`)");
  else if (j.invalid) lines.push(`invalid: ${j.invalid}`);
  else {
    const differ = j.arms.filter((a) => !j.words![a.id]).map((a) => a.id);
    lines.push(differ.length ? `words differ in ${differ.join(", ")}` : "words: the same in every arm");
  }
  for (const id of j.reusedAll ?? []) lines.push(`${id}: the server compiled no kernel anew. That is right when only command.def bodies differ; otherwise this compared the base with itself`);
  for (const p of j.pairs) {
    const pct = p.percent === null ? "" : ` (${signed(p.percent, 3)}%)`;
    lines.push(`${p.arm} vs ${p.vs}  ${p.metric}  ${signed(p.diff)} ± ${p.margin === null ? "n/a" : p.margin.toFixed(4)}${pct}  ${p.verdict}`);
  }
  if (!j.pairs.length) lines.push("no metric all runs printed");
  for (const a of j.failed) lines.push(`attempt ${a.index + 1} ${a.status}: ${a.error ?? ""}`.trim());
  return lines.join("\n");
}

/* ------------------------------------------------------------------------------------------ */
/* Running                                                                                     */
/* ------------------------------------------------------------------------------------------ */

export interface CompareSpec {
  base: string;
  candidates: string[];
  /** The result file: continued when it exists. */
  file: string;
  starts?: number;
  /** Seconds for everything, repeats and waiting for the GPU included. */
  budgetS?: number;
  focus?: string;
  allowWordsDiffer?: boolean;
  /** How many times a crashed start is repeated (default 1). */
  retries?: number;
}

export interface CompareDeps {
  cfg: LoomConfig;
  run: Runner;
  probe: Pick<Probe, "tempC">;
  sleep: (ms: number) => Promise<void>;
  /** Holds the GPU for one start (lib/gpulock.ts, see compareLock); none: no lock (gpuLocks off, tests). */
  gpu?: (purpose: string, o: { timeoutMs?: number }) => Promise<() => void>;
  /** lib/warm.ts, for tests. */
  warm?: Pick<typeof warm, "checkSwap" | "openWarmPair">;
  now?: () => number;
  log?: (line: string) => void;
}

export type Stopped = "done" | "budget" | "crash" | "bad";

/** The GPU lock for one start at a time (the same lock the trial runner and the gates take); none when gpuLocks is off. */
export function compareLock(cfg: LoomConfig, o: { gpu?: string; log?: (line: string) => void } = {}): CompareDeps["gpu"] {
  if (!cfg.gpuLocks.enabled) return undefined;
  const gpu = o.gpu ?? "local";
  return async (purpose, { timeoutMs }) => {
    const held = await acquire(
      cfg.stateDir,
      gpu,
      { who: "compare", purpose, priority: "quality", timing: true, pid: process.pid, ws: workspaceTag(cfg.workspace) },
      { share: cfg.gpuLocks.share, maxWaitMin: cfg.gpuLocks.maxWaitMin, pollMs: process.env.LOOM_DISTRO_TEST ? 50 : 5000, timeoutMs, onWait: (why) => o.log?.(`waiting for ${gpu}: ${why}`) },
    );
    return () => void held.release();
  };
}

/** The package's model.json and program/ (not its weights): what a swap changes. */
export function packageDigest(dir: string): string {
  const h = crypto.createHash("sha256");
  const add = (rel: string, file: string) => h.update(`${rel}\0`).update(fs.readFileSync(file)).update("\0");
  add("model.json", path.join(dir, "model.json"));
  const walk = (d: string, rel: string) => {
    for (const name of fs.readdirSync(d).sort()) {
      if (/\.(gguf|safetensors|bin|irpa|hset)$/i.test(name)) continue;
      const p = path.join(d, name);
      if (fs.statSync(p).isDirectory()) walk(p, `${rel}/${name}`);
      else add(`${rel}/${name}`, p);
    }
  };
  if (fs.existsSync(path.join(dir, "program"))) walk(path.join(dir, "program"), "program");
  return h.digest("hex").slice(0, 16);
}

const writeFile = (file: string, doc: CompareFile) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 1)}\n`);
  fs.renameSync(tmp, file);
};

class Crash extends Error {
  legs: Leg[] = [];
}
/** A number that cannot be used: it ends the comparison and is never measured again. */
class Bad extends Crash {}

/**
 * Run the starts that are missing from the file, one GPU lock per start. Returns why it stopped: all starts done, the
 * budget (no further start would fit), or a start that crashed twice or printed a bad number. Throws, before anything
 * starts, when the arguments are wrong, the file belongs to other packages, or the packages cannot be swapped.
 */
export async function runCompare(d: CompareDeps, spec: CompareSpec): Promise<{ file: CompareFile; stopped: Stopped; detail?: string }> {
  const { cfg } = d;
  const now = d.now ?? Date.now;
  const log = d.log ?? (() => {});
  const w = d.warm ?? warm;
  const t0 = now();
  if (spec.candidates.length < 1 || spec.candidates.length > MAX_CANDIDATES) throw new Error(`compare takes the base and one to ${MAX_CANDIDATES} candidates`);
  const bad = focusError(cfg, { lever: "compare", focus: spec.focus });
  if (bad) throw new Error(bad);
  const perfCmd = (spec.focus && cfg.commands.perfFocus?.[spec.focus]) || cfg.commands.perf;
  if (!perfCmd) throw new Error("commands.perf is not set: the comparison runs the project's perf command");
  const arms: Arm[] = [spec.base, ...spec.candidates].map((p, i) => {
    const pkg = path.resolve(p);
    if (!fs.existsSync(path.join(pkg, "model.json"))) throw new Error(`${pkg} is not a package folder (no model.json)`);
    return { id: ARM_IDS[i], pkg, sha: packageDigest(pkg) };
  });
  const ids = arms.map((a) => a.id);
  const pkgOf = (id: string) => arms[ids.indexOf(id)].pkg;
  const target = spec.starts ?? DEFAULT_STARTS;
  if (!Number.isInteger(target) || target < 1) throw new Error("--starts is a whole number, 1 or more");
  if (spec.budgetS !== undefined && !(spec.budgetS > 0)) throw new Error("--budget-s is a number of seconds, more than 0");

  let file: CompareFile = { version: 1, arms, ...(spec.focus ? { focus: spec.focus } : {}), metrics: [...focusMeasureCfg(cfg, spec.focus).measure.primary], ...(spec.allowWordsDiffer ? { allowWordsDiffer: true } : {}), startsTarget: target, starts: [], attempts: [] };
  if (fs.existsSync(spec.file)) {
    const old = JSON.parse(fs.readFileSync(spec.file, "utf-8")) as CompareFile;
    if (old.version !== 1 || !Array.isArray(old.starts)) throw new Error(`${spec.file} is not a compare result file`);
    if (JSON.stringify(old.arms) !== JSON.stringify(arms) || (old.focus ?? "") !== (spec.focus ?? "")) throw new Error(`${spec.file} belongs to other packages or another focus: not mixing starts into it`);
    file = { ...old, startsTarget: Math.max(old.startsTarget, target), ...(spec.allowWordsDiffer ? { allowWordsDiffer: true } : {}) };
  }

  const metrics = file.metrics; // a continued file keeps its own

  // The packages must swap inside one server: say why not, before taking the lock or starting anything.
  const vars = { label: "compare", pkg: arms[0].pkg, workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir };
  const serveCmd = () => `${fillTemplate(perfCmd, vars)} --serve`;
  const warmBase = { serveCmd, cwd: cfg.workspace, env: { ...localEnv(cfg), [RUN_MARKER]: `${workspaceTag(cfg.workspace)}:compare-${process.pid}` } };
  const swapSpec = (stage: Array<{ arm: string; pkg: string }>, warmLeg: warm.SwapSpec["warmLeg"]): warm.SwapSpec => ({
    champPkg: arms[0].pkg, trialPkg: arms[0].pkg, stage, focus: spec.focus, metrics, python: cfg.python, venv: cfg.venv, tmpRoot: path.join(cfg.stateDir, "tmp"), warmLeg,
  });
  const swappable = await w.checkSwap(warmBase, swapSpec(arms.map((a) => ({ arm: a.id, pkg: a.pkg })), async () => ({ ok: false, detail: "unused" })));
  if (!swappable.ok) throw new Error(`these packages cannot be swapped inside one server, and the comparison does not fall back to separate servers: ${swappable.detail}`);

  // One run of the perf command on the server at `url`: its metrics and answers.
  const perfAt = async (url: string, pkg: string, arm: string): Promise<Leg> => {
    const r = await d.run(...shell(fillTemplate(perfCmd, { ...vars, pkg })), { cwd: cfg.workspace, env: { ...warmBase.env, LOOM_PERF_URL: url }, timeoutMs: stageTimeoutMs(cfg, "perf"), reapOnExit: true, memoryMax: cfg.jobs?.memoryMaxGB });
    const j = lastJson(r.stdout);
    if (r.code !== 0 || !j) throw new Crash(`perf produced no metrics: ${tailText(r.stderr || r.stdout, 300)}`);
    const printed = Object.fromEntries(Object.entries(j).filter(([k, v]) => typeof v === "number" && Number.isFinite(v) && !cfg.measure.ignore.includes(k))) as Record<string, number>;
    const missing = metrics.length ? metrics.filter((m) => !(m in printed)) : Object.keys(printed).length ? [] : ["any numeric metric"];
    if (missing.length) throw new Bad(`perf printed no ${missing.join(", ")}`);
    const words = wordsKey(j.answers);
    const tempC = d.probe.tempC();
    return { arm, metrics: printed, ...(words ? { words } : {}), ...(tempC !== undefined ? { tempC } : {}) };
  };

  // One start: a cool GPU, one server, every arm staged in `stage` order, one warm-up on the server's own start, then the palindrome.
  const measure = async (index: number, stage: string, runOrder: string): Promise<StartRecord> => {
    const cool = await waitCool(d.probe, { maxC: cfg.thermal.maxStartC, timeoutS: cfg.thermal.timeoutS }, d.sleep);
    if (!cool.ok) throw new Crash(`the GPU stayed at ${cool.tempC}C after ${cool.waitedS}s: not starting on a hot GPU`);
    const t = now();
    const tempStartC = d.probe.tempC();
    let warmup: Leg | undefined;
    let warmErr: Crash | undefined;
    const o = await w.openWarmPair({
      ...warmBase,
      memAvailable: async () => undefined,
      headroomGiB: 0,
      allowDual: false,
      swap: swapSpec([...stage].map((id) => ({ arm: id, pkg: pkgOf(id) })), async (url) => {
        try {
          warmup = await perfAt(url, arms[0].pkg, "A");
          return { ok: true, metrics: warmup.metrics };
        } catch (e) {
          warmErr = e as Crash;
          return { ok: false, detail: warmErr.message };
        }
      }),
    });
    if (!o.ok) throw warmErr ?? new Crash(o.detail.replace(/^swap fallback: /, ""));
    const legs: Leg[] = [];
    const reusedAll = o.pair.reusedAll?.filter((id) => id !== ids[0]);
    try {
      for (const id of runOrder) {
        const s = await o.pair.select?.(id);
        if (!s?.ok) throw new Crash(`select ${id}: ${s?.detail ?? "the server has no variants"}`);
        legs.push(await perfAt(o.pair.urls.champ, pkgOf(id), id));
      }
    } catch (e) {
      (e as Crash).legs = legs;
      throw e;
    } finally {
      await o.pair.close();
    }
    return { index, stage, run: runOrder, ...(warmup ? { warmup } : {}), legs, ...(tempStartC !== undefined ? { tempStartC } : {}), ...(reusedAll?.length ? { reusedAll } : {}), usedS: round((now() - t) / 1000, 1), at: new Date(now()).toISOString() };
  };

  const deadline = spec.budgetS === undefined ? Infinity : t0 + spec.budgetS * 1000;
  // What one start takes: the longest of the finished ones (none yet: unknown, it is tried).
  const estimateMs = () => Math.max(0, ...file.starts.map((s) => s.usedS * 1000));
  const retries = spec.retries ?? 1;
  const finish = (stopped: Stopped, detail?: string) => ({ file, stopped, ...(detail ? { detail } : {}) });
  writeFile(spec.file, file);
  for (let index = file.starts.length; index < file.startsTarget; index++) {
    const { stage, run: runOrder } = startOrders(ids, index);
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (now() + estimateMs() > deadline) return finish("budget", `the next start (about ${Math.round(estimateMs() / 1000)} s) does not fit in the budget of ${spec.budgetS} s`);
      const waitFrom = now();
      let release: (() => void) | undefined;
      try {
        release = await d.gpu?.(`compare ${path.basename(arms[0].pkg)} against ${ids.length - 1} candidate(s), start ${index + 1} of ${file.startsTarget}`, { timeoutMs: Number.isFinite(deadline) ? Math.max(0, deadline - estimateMs() - now()) : undefined });
      } catch (e) {
        // The only other way acquire gives up is a queue that is full: that is not the budget.
        if (!Number.isFinite(deadline) || e instanceof QueueFullError) throw e;
        return finish("budget", (e as Error).message);
      }
      const waitedS = round((now() - waitFrom) / 1000, 1);
      if (now() + estimateMs() > deadline) {
        release?.();
        return finish("budget", `waited ${waitedS} s for the GPU and the next start no longer fits in the budget of ${spec.budgetS} s`);
      }
      log(`start ${index + 1}/${file.startsTarget}: staged ${stage}, run ${runOrder}${attempt ? ` (repeat ${attempt})` : ""}`);
      const tStart = now();
      try {
        const rec = await measure(index, stage, runOrder);
        file.starts.push(rec);
        file.attempts.push({ index, status: "ok", waitedS, usedS: rec.usedS, at: rec.at });
        writeFile(spec.file, file);
        log(`start ${index + 1}/${file.startsTarget}: ${rec.usedS} s`);
        break;
      } catch (e) {
        const err = e as Crash;
        file.attempts.push({ index, status: err instanceof Bad ? "bad" : "crash", error: err.message, ...(err.legs?.length ? { legs: err.legs } : {}), waitedS, usedS: round((now() - tStart) / 1000, 1), at: new Date(now()).toISOString() });
        writeFile(spec.file, file);
        log(`start ${index + 1}/${file.startsTarget}: ${err instanceof Bad ? "bad number" : "crash"}: ${err.message}`);
        if (err instanceof Bad) return finish("bad", err.message);
        if (attempt === retries) return finish("crash", err.message);
      } finally {
        release?.();
      }
    }
  }
  return finish("done");
}
