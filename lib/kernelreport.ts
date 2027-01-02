/**
 * loom-pi kernel (docs/kernel.md): what the compiler says of kernels, without a trial and without a script of one's own.
 * It compiles each kernel of a file offline, or reads reports that are there, and gives one table: registers, occupancy and
 * what limits it, local memory, spills, instruction counts, waits, and the change against another version. What a kernel
 * only declares is linked in from the files beside it, where exactly one defines it. What does not
 * compile comes back as its diagnostics with the class of each (lib/loomdiag.ts). Numbers are the compile report's
 * (lib/rdna/evidence.ts); one that it does not have is "?" and null, never 0.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Runner, defaultRunner } from "./exec.ts";
import { type Diagnostic, formatDiagnostics, parseDiagnostics } from "./loomdiag.ts";
import { type OfflineBuildRequest, buildOffline } from "./rdna/build.ts";
import { type CompileReportEvidence, type EvidenceField, readCompileReport } from "./rdna/evidence.ts";

export interface KernelRequest {
  /** FILE.loom, FILE.loombc or a REPORT.json, each with @kernel for one kernel of it. */
  inputs: string[];
  /** The version to compare with, in the same form. */
  vs?: string[];
  kernels?: string[];
  targets?: string[];
  libraries?: string[];
  flags?: string[];
  /** Where the artifacts and reports stay; otherwise they are removed. */
  keep?: string;
  build?: Pick<OfflineBuildRequest, "loomCompileBin" | "memoryMax" | "timeoutMs"> & { loomLinkBin?: string };
}

/** The numbers of a row, in the order they are shown. */
const COLUMNS = {
  vgpr: "VGPR",
  sgpr: "SGPR",
  occupancyPct: "occ%",
  ldsBytes: "LDS B",
  scratchBytes: "scratch B",
  spills: "spills",
  instructions: "instr",
  valu: "VALU",
  salu: "SALU",
  wmma: "WMMA",
  dot: "dot",
  globalLoads: "gload",
  globalStores: "gstore",
  ldsOps: "LDS ops",
  drains: "drains",
  codeBytes: "code B",
} as const;
type Column = keyof typeof COLUMNS;

export interface KernelRow {
  file: string;
  kernel: string;
  target: string | null;
  status: string;
  numbers?: Record<Column, number | null>;
  limit?: string | null;
  /** VGPRs: the most that keeps this occupancy, and the most that gives the next. */
  vgprSteps?: { keeps: number; next?: number };
  diagnostics: Diagnostic[];
  /** The files its declarations were linked from. */
  linked?: string[];
  /** Declared, and defined in no file here or in several: `name (why)`. */
  missing?: string[];
  /** What was printed when it holds no diagnostic. */
  message?: string;
  report?: string;
}

const val = <T>(f: EvidenceField<T>): T | null => (f.status === "present" ? f.value : null);

/** The kernels a source defines, in its order. */
export const kernelsIn = (source: string): string[] => [...source.matchAll(/^\s*kernel\.def\b[^@\n]*@([\w.$-]+)/gm)].map((m) => m[1]);

const DECLARED = /^\s*(?:func|template|global(?:\.\w+)?)\.decl\b(?![^@\n]*\bimport\()[^@\n]*@([\w.$-]+)/gm;
const DEFINED = /^\s*(?:func|template|global(?:\.\w+)?)\.def\b[^@\n]*\bpublic\b[^@\n]*@([\w.$-]+)/gm;
const names = (rx: RegExp, text: string) => [...text.matchAll(rx)].map((m) => m[1]);

/** What the files around a source define for others: its program folder, or the folder it is in. */
function definitions(file: string): Map<string, string[]> {
  let root = path.dirname(path.resolve(file));
  for (let d = root; path.dirname(d) !== d; d = path.dirname(d)) if (path.basename(d) === "program") root = d;
  const out = new Map<string, string[]>();
  for (const f of fs.readdirSync(root, { recursive: true, encoding: "utf-8" }).filter((x) => x.endsWith(".loom")).sort()) {
    const full = path.join(root, f);
    for (const n of names(DEFINED, fs.readFileSync(full, "utf-8"))) out.set(n, [...(out.get(n) ?? []), full]);
  }
  return out;
}

/** The files that define what a source declares, and what those declare in turn. `given` are taken before any other. */
export function librariesFor(file: string, given: string[] = []): { files: string[]; missing: string[] } {
  const files = given.map((g) => path.resolve(g)), missing = new Map<string, string>();
  const text = (f: string) => (f.endsWith(".loom") ? fs.readFileSync(f, "utf-8") : "");
  const todo = [path.resolve(file), ...files], seen = new Set(todo);
  let around: Map<string, string[]> | undefined;
  for (let f = todo.shift(); f; f = todo.shift()) {
    for (const n of names(DECLARED, text(f))) {
      if (missing.has(n) || files.some((x) => names(DEFINED, text(x)).includes(n))) continue;
      const by = (around ??= definitions(file)).get(n)?.filter((x) => x !== path.resolve(file)) ?? [];
      if (by.length !== 1) missing.set(n, by.length ? `defined in ${by.map((x) => path.basename(x)).join(" and ")}` : "defined in no file here");
      else if (!seen.has(by[0])) {
        seen.add(by[0]);
        files.push(by[0]);
        todo.push(by[0]);
      }
    }
  }
  return { files, missing: [...missing].map(([n, why]) => `@${n} (${why})`) };
}

/** Occupancy goes in steps: n waves fit when each takes at most the pool / n, in whole allocation steps. */
function vgprSteps(e: CompileReportEvidence): KernelRow["vgprSteps"] {
  const c = e.residencyConstraints.find((x) => x.name.endsWith(".vgpr"));
  const pool = c && val(c.poolUnits), step = c && val(c.granularity), tier = c && val(c.independentTier);
  const most = Math.max(0, ...e.residencyConstraints.flatMap((x) => (x.kind === "fixed_limit" ? [val(x.independentTier) ?? 0] : [])));
  if (!pool || !step || !tier) return undefined;
  const fits = (waves: number) => Math.floor(pool / waves / step) * step;
  return { keeps: fits(tier), ...(most > tier && fits(tier + 1) > 0 ? { next: fits(tier + 1) } : {}) };
}

function rowOf(file: string, e: CompileReportEvidence, report?: string): KernelRow {
  const matrix = [e.staticCounts.wmma, e.staticCounts.swmmac].map(val);
  const steps = vgprSteps(e);
  return {
    file,
    kernel: e.entryName,
    target: val(e.targetKey),
    status: "compiled",
    numbers: {
      vgpr: val(e.finalVgpr),
      sgpr: val(e.finalSgpr),
      occupancyPct: val(e.occupancyPct),
      ldsBytes: val(e.allocatedLdsBytes),
      scratchBytes: val(e.scratchBytes),
      spills: val(e.spills.spillCount),
      instructions: val(e.staticCounts.instructions),
      valu: val(e.staticCounts.valu),
      salu: val(e.staticCounts.salu),
      wmma: matrix.every((x) => x === null) ? null : matrix.reduce<number>((a, x) => a + (x ?? 0), 0),
      dot: val(e.staticCounts.dot),
      globalLoads: val(e.staticCounts.globalLoads),
      globalStores: val(e.staticCounts.globalStores),
      ldsOps: val(e.staticCounts.localMemoryOps),
      drains: val(e.waits.fullDrains),
      codeBytes: val(e.codeSize.codeBytes),
    },
    limit: val(e.limitingResource),
    ...(steps ? { vgprSteps: steps } : {}),
    diagnostics: [],
    ...(report ? { report } : {}),
  };
}

const INPUT = /^(.*\.(?:loom|loombc|json))(?:@([\w.$-]+))?$/;

/** One row per kernel and target of the inputs. One that fails does not stop the others. */
export async function kernelRows(req: KernelRequest, inputs: string[], outDir: string, run: Runner = defaultRunner): Promise<KernelRow[]> {
  const rows: KernelRow[] = [];
  const failed = (file: string, kernel: string, target: string | null, status: string, text: string, more: Partial<KernelRow>) => {
    const diagnostics = parseDiagnostics(text);
    rows.push({ file, kernel, target, status, diagnostics, ...(diagnostics.length ? {} : { message: text.trim().slice(-600) }), ...more });
  };
  for (const [i, input] of inputs.entries()) {
    const m = INPUT.exec(input);
    if (!m) throw new Error(`${input}: a .loom, .loombc or compile report .json, with @kernel for one kernel of it`);
    const file = m[1];
    if (!fs.existsSync(file)) throw new Error(`${file} does not exist`);
    const wanted = m[2] ? [m[2]] : (req.kernels ?? []).map((k) => k.replace(/^@/, ""));
    if (file.endsWith(".json")) {
      let raw: unknown;
      try {
        raw = JSON.parse(fs.readFileSync(file, "utf-8"));
      } catch (e) {
        throw new Error(`${file} is not JSON (${(e as Error).message}): a report is written with --compile-report=details --compile-report-output=FILE`);
      }
      const r = readCompileReport(raw);
      if (!r.ok && r.code !== "entry_required") throw new Error(`${file}: ${r.reason}`);
      const entries = r.ok ? r.entries : ((raw as any).entries?.rows ?? (raw as any).compile_report.entries.rows).map((x: any) => readCompileReport(raw, { entry: x.function ?? x.source_function })).flatMap((x: ReturnType<typeof readCompileReport>) => (x.ok ? [x.report] : []));
      const own = entries.filter((e: CompileReportEvidence) => !wanted.length || wanted.includes(e.entryName));
      if (!own.length) throw new Error(`${file} has no ${wanted.join(", ")}; it has ${entries.map((e: CompileReportEvidence) => e.entryName).join(", ")}`);
      rows.push(...own.map((e: CompileReportEvidence) => rowOf(file, e, file)));
      continue;
    }
    if (!req.targets?.length) throw new Error("name the target: --target gfx1201");
    const kernels = wanted.length ? wanted : file.endsWith(".loom") ? kernelsIn(fs.readFileSync(file, "utf-8")) : [];
    if (!kernels.length) throw new Error(`${file}: ${file.endsWith(".loom") ? "it defines no kernel" : "name a kernel of it"} (${file}@NAME)`);
    const libs = librariesFor(file, req.libraries);
    const link = { ...(libs.files.length ? { linked: libs.files } : {}), ...(libs.missing.length ? { missing: libs.missing } : {}) };
    for (const k of kernels) {
      const dir = path.join(outDir, String(i), k);
      fs.mkdirSync(dir, { recursive: true });
      let source = file;
      if (libs.files.length) {
        source = path.join(dir, "linked.loombc");
        const l = await run(req.build?.loomLinkBin ?? "loom-link", [file, "--mode=link", `--root=@${k}`, ...libs.files.map((x) => `--library=${x}`), "--to=bc", `--output=${source}`], { timeoutMs: 120_000, env: { ROCR_VISIBLE_DEVICES: "", HIP_VISIBLE_DEVICES: "" } });
        if (l.code !== 0) {
          for (const t of req.targets) failed(file, k, t.replace(/^amdgpu:/, ""), "link_error", l.stderr || l.stdout, link);
          continue;
        }
      }
      const b = await buildOffline({ ...req.build, sourcePath: source, root: k, targets: req.targets, outDir: dir, flags: req.flags }, run);
      for (const r of b.results) {
        if (!r.ok) failed(file, k, r.target, r.status, r.compilerMessage, link);
        else if (!r.evidence.ok) failed(file, k, r.target, "cannot_read", r.evidence.reason, link);
        else rows.push({ ...rowOf(file, r.evidence.report, req.keep ? r.reportPath : undefined), kernel: k, target: r.target, ...link });
      }
    }
  }
  return rows;
}

export interface KernelResult {
  rows: Array<KernelRow & { base?: Pick<KernelRow, "file" | "kernel" | "status" | "numbers" | "linked"> }>;
  /** Kernels of the other version that have no counterpart here. */
  gone: string[];
}

/** The rows with their counterpart in the other version: by name and target in the order given, or the only one on each side. */
export function pair(rows: KernelRow[], base: KernelRow[]): KernelResult {
  const used = new Set<KernelRow>();
  const out = rows.map((r) => {
    const there = base.filter((b) => b.target === r.target), here = rows.filter((x) => x.target === r.target);
    const b = there.find((x) => x.kernel === r.kernel && !used.has(x)) ?? (there.length === 1 && here.length === 1 ? there[0] : undefined);
    if (!b) return r;
    used.add(b);
    return { ...r, base: { file: b.file, kernel: b.kernel, status: b.status, ...(b.numbers ? { numbers: b.numbers } : {}), ...(b.linked ? { linked: b.linked } : {}) } };
  });
  return { rows: out, gone: base.filter((b) => !used.has(b)).map((b) => `${b.kernel} (${b.target ?? "?"})`) };
}

export async function kernelReport(req: KernelRequest, run: Runner = defaultRunner): Promise<KernelResult> {
  const dir = req.keep ? path.resolve(req.keep) : fs.mkdtempSync(path.join(os.tmpdir(), "loom-kernel-"));
  try {
    const rows = await kernelRows(req, req.inputs, path.join(dir, "new"), run);
    return pair(rows, req.vs?.length ? await kernelRows(req, req.vs, path.join(dir, "base"), run) : []);
  } finally {
    if (!req.keep) fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function formatKernels(r: KernelResult, compared: boolean): string {
  const ok = r.rows.filter((x) => x.numbers), bad = r.rows.filter((x) => !x.numbers);
  const out: string[] = [];
  if (ok.length) {
    // A count that is zero in every row says nothing, and the table stays readable.
    const cols = (Object.keys(COLUMNS) as Column[]).filter((c) => ok.some((x) => x.numbers![c] !== 0 || (x.base?.numbers && x.base.numbers[c] !== 0)) || c === "spills");
    const cell = (x: KernelResult["rows"][number], c: Column) => {
      const a = x.base?.numbers?.[c], b = x.numbers![c];
      if (b === null || a === null) return `${b ?? "?"}${a !== undefined && a !== b ? ` (was ${a ?? "?"})` : ""}`;
      return `${b}${a !== undefined && a !== b ? ` (${b > a ? "+" : ""}${b - a})` : ""}`;
    };
    const table = [["kernel", "target", ...cols.map((c) => COLUMNS[c]), "limited by"], ...ok.map((x) => [x.kernel, x.target ?? "?", ...cols.map((c) => cell(x, c)), (x.limit ?? "?").replace(/^amdgpu\./, "")])];
    const w = table[0].map((_, i) => Math.max(...table.map((t) => t[i].length)));
    out.push(...table.map((t) => t.map((s, i) => (i < 2 || i === t.length - 1 ? s.padEnd(w[i]) : s.padStart(w[i]))).join("  ").trimEnd()));
    for (const x of ok) {
      const n = x.numbers!, notes = [
        n.spills ? `${n.spills} spills` : "",
        n.scratchBytes ? `${n.scratchBytes} B of scratch memory` : "",
        n.occupancyPct !== null && n.occupancyPct < 100 && x.vgprSteps && /vgpr/.test(x.limit ?? "") ? `up to ${x.vgprSteps.keeps} VGPRs keep this occupancy${x.vgprSteps.next ? `, ${x.vgprSteps.next} or fewer give the next` : ""}` : "",
      ].filter(Boolean);
      if (notes.length) out.push(`${x.kernel}: ${notes.join("; ")}`);
    }
    out.push("Counts are of the code, not of what runs; ? is not in the report." + (compared ? " In brackets: the change." : ""));
  }
  // Kernels that fail alike are told once.
  const alike = new Map<string, string[]>();
  for (const x of bad) {
    const why = [
      x.status.replaceAll("_", " "),
      ...(x.diagnostics.length ? formatDiagnostics(x.diagnostics) : [x.message || "the compiler said nothing"]),
    ].join("\n  ");
    alike.set(why, [...(alike.get(why) ?? []), `${x.kernel}${x.target ? ` on ${x.target}` : ""}${x.base?.status === "compiled" ? " (the other version compiles)" : ""}`]);
  }
  for (const [why, who] of alike) out.push(`${who.slice(0, 8).join(", ")}${who.length > 8 ? ` and ${who.length - 8} more` : ""}: ${why}`);
  // With the folder: the same name beside two versions may be two files.
  const from = (files: string[]) => [...Map.groupBy(new Set(files), (f) => path.dirname(f))].map(([d, fs]) => `${fs.map((f) => path.basename(f)).join(", ")} in ${path.relative(process.cwd(), d) || "."}`).join("; ");
  const linked = r.rows.flatMap((x) => x.linked ?? []), theirs = r.rows.flatMap((x) => x.base?.linked ?? []);
  if (linked.length) out.push(`linked with ${from(linked)}`);
  if (theirs.length) out.push(`the other version is linked with ${from(theirs)}`);
  const missing = [...new Set(bad.flatMap((x) => x.missing ?? []))];
  if (missing.length) out.push(`declared and not linked: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ` and ${missing.length - 8} more` : ""}; where a kernel needs one, name its file with --library`);
  const broken = r.rows.filter((x) => x.numbers && x.base && !x.base.numbers).map((x) => `${x.base!.kernel} (${x.target ?? "?"}): ${x.base!.status.replaceAll("_", " ")}`);
  if (broken.length) out.push(`no change shown, the other version does not compile: ${broken.join(", ")}`);
  const alone = compared ? r.rows.filter((x) => !x.base).map((x) => `${x.kernel} (${x.target ?? "?"})`) : [];
  if (alone.length) out.push(`only here: ${alone.join(", ")}`);
  if (r.gone.length) out.push(`only in the other version: ${r.gone.join(", ")}`);
  return out.join("\n");
}
