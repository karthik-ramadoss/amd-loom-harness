/**
 * Concrete launch-assumption and buffer checker for Loom `.loom` check cases (R7a).
 *
 * Refuses only on concrete violations (empty grid or compiler TARGET/058 / TARGET/059
 * range contradiction). Buffer bounds are checked by the compiler itself by replacing
 * launch buffer parameters with `buffer.alloca<global>` of each tensor's byte size;
 * compiler proof gaps, `SUBRANGE/026` (`may_exceed_buffer`), and non-view buffer/view
 * uses (`low.invoke`, uninlined calls) become `unknown`, never `proven` or `refused`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { type RunOpts, type RunResult, type Runner, defaultRunner } from "../exec.ts";
import { normalizeTarget } from "./build.ts";

export const DEFAULT_LAUNCH_CHECK_MEMORY_MAX = "8G";
export const DEFAULT_LAUNCH_CHECK_TIMEOUT_MS = 120_000;
export const DEFAULT_LAUNCH_CHECK_TARGET = "amdgpu:gfx1151";

export type LaunchVerdict = "proven" | "proven_except" | "refused" | "unknown";
export type LaunchWitness =
  | { readonly kind: "empty_grid"; readonly axis: "x" | "y" | "z"; readonly count: number; readonly detail: string }
  | { readonly kind: "assumed_range_violation"; readonly code: "TARGET/058" | "TARGET/059"; readonly compilerLine: string };

export interface BufferExtentBound {
  readonly mayReachBytes: string;
  readonly storageExtentBytes: string;
}

export interface LaunchCheckResult {
  readonly verdict: LaunchVerdict;
  readonly caseName: string;
  readonly kernel: string;
  readonly launchIndex: number;
  readonly target: string;
  readonly assumptionsRemoved: number;
  readonly remainingAssumptions: readonly string[];
  readonly witnesses: readonly LaunchWitness[];
  readonly uncheckedBuffers: readonly string[];
  readonly bufferExtent?: BufferExtentBound;
  readonly unknownReason?: string;
  readonly compilerLine?: string;
  readonly durationMs: number;
}

export interface LaunchCheckRequest {
  readonly sourcePath: string;
  readonly caseName?: string;
  readonly target?: string;
  readonly memoryMax?: number | string | false;
  readonly timeoutMs?: number;
  readonly loomLinkBin?: string;
  readonly loomOptBin?: string;
  readonly loomCompileBin?: string;
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly signal?: AbortSignal;
}

export interface ParsedLaunch {
  readonly caseName: string;
  readonly kernel: string;
  readonly launchIndex: number;
  readonly hasKernelDef: boolean;
  readonly workloadArgs: readonly string[];
  readonly workloadTypes: readonly string[];
  readonly launchArgs: readonly string[];
  readonly launchTypes: readonly string[];
  readonly literals: ReadonlyMap<string, { readonly value: string; readonly type: string }>;
}

type TopBlock = { kind: "check.case" | "kernel.def"; start: number; end: number; text: string };
type KernelParts = { block: TopBlock; kernel: string; headerPrefix: string; wParamsRaw: string; cfgBody: string; lParamsRaw: string; launchBody: string };

const SSA_RE = /%[A-Za-z0-9_.$]+/g;
const ASSUME_RE = /^(\s*)(%[A-Za-z0-9_.$]+)\s*=\s*(index|scalar)\.assume\s+(%[A-Za-z0-9_.$]+)\s*\[([^\]]*)\]\s*:\s*([A-Za-z0-9_]+)\s*$/;
const LOAD_OP_RE = /^(?:view\.load|vector\.load|vector\.gather|vector\.fragment\.load|view\.atomic\.|buffer\.load|scalar\.load)\b/;
const PURE_OP_RE = /^(?:buffer\.view|index\.constant|scalar\.constant|kernel\.(?:workgroup\.(?:id|count|size)|workitem\.(?:id|dispatch\.id)|subgroup\.(?:id|lane\.id|size)))\b/;
const AXES = ["x", "y", "z"] as const;
const ELEM_BYTES: Record<string, number> = {
  i4: 0.5, u4: 0.5,
  i8: 1, u8: 1, f8: 1, f8E4M3: 1, f8E5M2: 1, f8E4M3FN: 1, f8E4M3FNUZ: 1, f8E5M2FNUZ: 1,
  f16: 2, bf16: 2, i16: 2, u16: 2, f32: 4, i32: 4, u32: 4, f64: 8, i64: 8, u64: 8,
};
const splitCsv = (s: string | undefined) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : []);
const constOp = (name: string, val: string, ty: string) =>
  ty === "index" || ty === "offset" ? `  ${name} = index.constant ${val} : ${ty}` : `  ${name} = scalar.constant ${val} : ${ty}`;
const getScoped = <T>(sc: Array<Map<string, T>>, k: string) => {
  for (let i = sc.length - 1; i >= 0; i--) if (sc[i].has(k)) return sc[i].get(k);
  return undefined;
};
const stepBraces = <T>(line: string, leadClose: boolean, stacks: Array<Array<Map<string, T>>>) => {
  const rest = (leadClose ? line.slice(line.indexOf("}") + 1) : line).replace(/\/\/.*$/, "").replace(/"[^"]*"/g, "");
  for (const ch of rest) {
    if (ch === "{") stacks.forEach((s) => s.push(new Map()));
    else if (ch === "}") stacks.forEach((s) => { if (s.length > 1) s.pop(); });
  }
};

/** Scan top-level `check.case` and `kernel.def` blocks by balanced braces. */
export function splitTopBlocks(src: string): TopBlock[] {
  const blocks: TopBlock[] = [];
  for (let i = 0, n = src.length; i < n; ) {
    if (/\s/.test(src[i])) { i++; continue; }
    if (src.startsWith("//", i)) { const nl = src.indexOf("\n", i); i = nl < 0 ? n : nl + 1; continue; }
    const m = /^(check\.case|kernel\.def)\b/.exec(src.slice(i));
    if (!m) { const nl = src.indexOf("\n", i); i = nl < 0 ? n : nl + 1; continue; }
    const kind = m[1] as TopBlock["kind"], start = i, brace = src.indexOf("{", i);
    if (brace < 0) break;
    let depth = 0, j = brace, inStr = false;
    while (j < n) {
      const ch = src[j];
      if (inStr) { j += ch === "\\" ? 2 : 1; if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (src.startsWith("//", j)) { const nl = src.indexOf("\n", j); j = nl < 0 ? n : nl + 1; continue; }
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        j++;
        const lm = kind === "kernel.def" ? /^\s*launch\s*\([^)]*\)\s*\{/.exec(src.slice(j)) : null;
        if (lm) { j += lm[0].length - 1; continue; }
        break;
      }
      j++;
    }
    blocks.push({ kind, start, end: j, text: src.slice(start, j) });
    i = j;
  }
  return blocks;
}

/** Parse every `kernel.launch` inside `check.case` blocks of a `.loom` source file. */
export function parseCheckCaseLaunches(source: string): ParsedLaunch[] {
  const blocks = splitTopBlocks(source);
  const defined = new Set(blocks.filter((b) => b.kind === "kernel.def").map((b) => /@([A-Za-z0-9_.$]+)\s*\(/.exec(b.text)?.[1]).filter(Boolean));
  const out: ParsedLaunch[] = [];
  for (const b of blocks) {
    if (b.kind !== "check.case") continue;
    const caseName = /check\.case(?:\s+\w+)*\s+@([A-Za-z0-9_.$]+)/.exec(b.text)?.[1] ?? "<unnamed>";
    const literals = new Map<string, { value: string; type: string }>();
    for (const m of b.text.matchAll(/(%[A-Za-z0-9_.$]+)\s*=\s*check\.literal\s+value\(([^)]+)\)\s*:\s*([A-Za-z0-9_]+)/g)) {
      literals.set(m[1], { value: m[2].trim(), type: m[3].trim() });
    }
    for (const m of b.text.matchAll(/(%[A-Za-z0-9_.$]+)\s*=\s*(?:index|scalar)\.constant\s+([^\s:]+)\s*:\s*([A-Za-z0-9_]+)/g)) {
      literals.set(m[1], { value: m[2].trim(), type: m[3].trim() });
    }
    let idx = 0;
    const re = /kernel\.launch\s+@([A-Za-z0-9_.$]+)\s*(?:\[([^\]]*)\])?\s*\(([^)]*)\)\s*:\s*(?:\[([^\]]*)\])?\s*\(([^)]*)\)/g;
    for (const m of b.text.replace(/\/\/[^\n]*/g, "").matchAll(re)) {
      out.push({
        caseName, kernel: m[1], launchIndex: idx++, hasKernelDef: defined.has(m[1]),
        workloadArgs: splitCsv(m[2]), workloadTypes: splitCsv(m[4]),
        launchArgs: splitCsv(m[3]), launchTypes: splitCsv(m[5]), literals,
      });
    }
  }
  return out;
}

function findKernelParts(ir: string, kernel?: string): KernelParts | undefined {
  for (const b of splitTopBlocks(ir)) {
    const mh = b.kind === "kernel.def" ? /^(kernel\.def\b[^{]*@([A-Za-z0-9_.$]+)\s*)\(([^)]*)\)\s*\{/.exec(b.text) : null;
    if (!mh || (kernel && mh[2] !== kernel)) continue;
    const cfgOpen = mh[0].length - 1;
    let depth = 0, j = cfgOpen;
    for (; j < b.text.length; j++) { if (b.text[j] === "{") depth++; else if (b.text[j] === "}" && --depth === 0) break; }
    const ml = /^\s*launch\s*\(([^)]*)\)\s*\{/.exec(b.text.slice(j + 1));
    if (!ml) continue;
    return {
      block: b, kernel: mh[2], headerPrefix: mh[1], wParamsRaw: mh[3],
      cfgBody: b.text.slice(cfgOpen + 1, j), lParamsRaw: ml[1],
      launchBody: b.text.slice(j + 1 + ml[0].length, b.text.lastIndexOf("}")),
    };
  }
  return undefined;
}

export type SpecializeResult =
  | { readonly ok: true; readonly kernel: string; readonly ir: string; readonly hasAuthoredTarget: boolean; readonly bufferTensors: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

/** Step 1: substitute workload and scalar launch args as constants into `@K` and drop them from its signature. */
export function specializeKernelIr(linkedIr: string, launch: ParsedLaunch): SpecializeResult {
  const kp = findKernelParts(linkedIr, launch.kernel);
  if (!kp) return { ok: false, reason: "specialize_failed", detail: `kernel.def @${launch.kernel} not found` };
  const parseP = (raw: string) => splitCsv(raw).map((p) => /^(%[A-Za-z0-9_.$]+)\s*:\s*(.+)$/.exec(p));
  const wP = parseP(kp.wParamsRaw), lP = parseP(kp.lParamsRaw);
  if (wP.some((x) => !x) || lP.some((x) => !x) || wP.length !== launch.workloadArgs.length || lP.length !== launch.launchArgs.length) {
    return { ok: false, reason: "specialize_failed", detail: "kernel parameter parse or arity mismatch" };
  }
  const cfgIn: string[] = [], keptP: string[] = [], bodyIn: string[] = [], bufferTensors = new Map<string, string>();
  for (let i = 0; i < wP.length; i++) {
    const lit = launch.literals.get(launch.workloadArgs[i]);
    if (!lit) return { ok: false, reason: "non_literal_arg", detail: `non-literal workload arg ${launch.workloadArgs[i]}` };
    cfgIn.push(constOp(wP[i]![1], lit.value, wP[i]![2].trim()));
  }
  for (let i = 0; i < lP.length; i++) {
    const name = lP[i]![1], pty = lP[i]![2].trim(), lty = launch.launchTypes[i] ?? "";
    if (pty === "buffer" || lty.startsWith("tensor<")) {
      keptP.push(`${name}: ${pty}`);
      if (lty) bufferTensors.set(name, lty);
    } else {
      const lit = launch.literals.get(launch.launchArgs[i]);
      if (!lit) return { ok: false, reason: "non_literal_arg", detail: `non-literal launch arg ${launch.launchArgs[i]}` };
      bodyIn.push(constOp(name, lit.value, pty));
    }
  }
  const newBlock = `${kp.headerPrefix}() {${cfgIn.length ? `\n${cfgIn.join("\n")}` : ""}${kp.cfgBody}} launch(${keptP.join(", ")}) {${bodyIn.length ? `\n${bodyIn.join("\n")}` : ""}${kp.launchBody}}`;
  return {
    ok: true, kernel: kp.kernel, ir: linkedIr.slice(0, kp.block.start) + newBlock + linkedIr.slice(kp.block.end),
    hasAuthoredTarget: /\btarget\s*\(/.test(kp.headerPrefix), bufferTensors,
  };
}

/** Step 2: check canonicalized `kernel.launch.config` for any zero/negative grid or workgroup axis. */
export function findEmptyGridWitnesses(ir: string, kernel?: string): LaunchWitness[] {
  const kp = findKernelParts(ir, kernel);
  if (!kp) return [];
  const consts = new Map<string, number>(), witnesses: LaunchWitness[] = [];
  for (const line of kp.cfgBody.split("\n")) {
    const s = line.trim();
    const cm = /^(%[A-Za-z0-9_.$]+)\s*=\s*index\.constant\s+(-?\d+)\b/.exec(s);
    if (cm) { consts.set(cm[1], Number(cm[2])); continue; }
    if (!s.startsWith("kernel.launch.config")) continue;
    for (const [label, re] of [["workgroups", /workgroups\s*\(([^)]+)\)/], ["workgroup_size", /workgroup_size\s*\(([^)]+)\)/]] as const) {
      splitCsv(re.exec(s)?.[1]).slice(0, 3).forEach((tok, idx) => {
        const n = consts.get(tok);
        if (n !== undefined && n <= 0) witnesses.push({ kind: "empty_grid", axis: AXES[idx], count: n, detail: `${label}.${AXES[idx]} = ${n} <= 0` });
      });
    }
  }
  return witnesses;
}

/** Return 0-based line indices of `assume` ops whose operand lexically originates from a memory load. */
export function findLoadDerivedAssumeLines(body: string): Set<number> {
  const tainted = new Set<number>(), edges: Array<{ defs: number[]; uses: number[] }> = [];
  const scopes: Array<Map<string, number>> = [new Map()], scfStack: Array<{ results: number[]; iterArgs: number[] }> = [];
  const assumeSrc = new Map<number, number>();
  let nextId = 1;
  const def = (name: string) => { const id = nextId++; scopes[scopes.length - 1].set(name, id); return id; };
  const usesOf = (txt: string) => (txt.match(SSA_RE) ?? []).map((u) => getScoped(scopes, u)).filter((x): x is number => x !== undefined);
  const lines = body.split("\n");
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li], s = line.trim();
    if (!s || s.startsWith("//")) continue;
    const leadClose = /^\s*\}/.test(line), isElse = /^\}\s*else\b/.test(s);
    if (leadClose && scopes.length > 1) scopes.pop();
    if (leadClose && !isElse && scfStack.length) scfStack.pop();
    const lhsM = /^((?:%[A-Za-z0-9_.$]+(?:\s*,\s*%[A-Za-z0-9_.$]+)*))\s*=\s*(.+)$/.exec(s);
    const defNames = lhsM ? (lhsM[1].match(SSA_RE) ?? []) : [], rhs = lhsM ? lhsM[2] : s;
    const forM = /^scf\.for\s+(%[A-Za-z0-9_.$]+)\s*=\s*\[([^\]]+)\](.*)/.exec(rhs);
    if (forM) {
      const bUses = usesOf(forM[2]);
      const inits = [...forM[3].matchAll(/(%[A-Za-z0-9_.$]+)\s*=\s*(%[A-Za-z0-9_.$]+)/g)].map((m) => [m[1], getScoped(scopes, m[2])] as const);
      const resIds = defNames.map(def);
      stepBraces(line, leadClose, [scopes]);
      const ivId = def(forM[1]);
      edges.push({ defs: [ivId], uses: bUses });
      const iterArgs = inits.map(([ia, initId]) => { const id = def(ia); if (initId !== undefined) edges.push({ defs: [id], uses: [initId] }); return id; });
      if (s.includes("{")) scfStack.push({ results: resIds, iterArgs });
      continue;
    }
    const ifM = /^scf\.if\s+(%[A-Za-z0-9_.$]+)/.exec(rhs);
    if (ifM) {
      const condId = getScoped(scopes, ifM[1]), resIds = defNames.map(def);
      if (resIds.length && condId !== undefined) edges.push({ defs: resIds, uses: [condId] });
      stepBraces(line, leadClose, [scopes]);
      if (s.includes("{")) scfStack.push({ results: resIds, iterArgs: [] });
      continue;
    }
    const yM = /^scf\.yield\b(.*)$/.exec(s);
    if (yM && scfStack.length) {
      const top = scfStack[scfStack.length - 1];
      (yM[1].match(SSA_RE) ?? []).forEach((u, i) => {
        const uid = getScoped(scopes, u);
        if (uid === undefined) return;
        if (top.results[i]) edges.push({ defs: [top.results[i]], uses: [uid] });
        if (top.iterArgs[i]) edges.push({ defs: [top.iterArgs[i]], uses: [uid] });
      });
      stepBraces(line, leadClose, [scopes]);
      continue;
    }
    const am = ASSUME_RE.exec(line);
    if (am) { const sid = getScoped(scopes, am[4]); if (sid !== undefined) assumeSrc.set(li, sid); }
    const uIds = usesOf(rhs), dIds = defNames.map(def);
    if (dIds.length) {
      if (LOAD_OP_RE.test(rhs)) dIds.forEach((d) => tainted.add(d));
      else if (!PURE_OP_RE.test(rhs)) edges.push({ defs: dIds, uses: uIds });
    }
    stepBraces(line, leadClose, [scopes]);
    if (!isElse && s.includes("{") && !s.includes("}")) scfStack.push({ results: [], iterArgs: [] });
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const e of edges) if (e.uses.some((u) => tainted.has(u))) for (const d of e.defs) if (!tainted.has(d)) { tainted.add(d); changed = true; }
  }
  return new Set([...assumeSrc.entries()].filter(([, sid]) => tainted.has(sid)).map(([li]) => li));
}

function stripRegion(region: string, keepLines: Set<number>): { text: string; removed: number; kept: string[] } {
  const scopes: Array<Map<string, string>> = [new Map()];
  const lookup = (name: string): string => {
    let cur = name;
    for (const seen = new Set<string>(); !seen.has(cur); ) {
      seen.add(cur);
      const next = getScoped(scopes, cur);
      if (!next || next === cur) break;
      cur = next;
    }
    return cur;
  };
  let removed = 0;
  const kept: string[] = [], out: string[] = [], lines = region.split("\n");
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (line.trim().startsWith("//")) { out.push(line); continue; }
    const leadClose = /^\s*\}/.test(line);
    if (leadClose && scopes.length > 1) scopes.pop();
    const am = ASSUME_RE.exec(line);
    if (am) {
      const [, indent, dst, kind, srcVal, preds] = am, resolved = lookup(srcVal);
      if (keepLines.has(li)) { kept.push(`${kind}.assume ${srcVal} [${preds.trim()}]`); out.push(line.replace(SSA_RE, lookup)); }
      else { removed++; scopes[scopes.length - 1].set(dst, resolved); out.push(`${indent}// dropped ${kind}.assume ${dst} -> ${resolved}`); }
    } else {
      const eq = /^(\s*(?:%[A-Za-z0-9_.$]+(?:\s*,\s*%[A-Za-z0-9_.$]+)*)\s*=\s*)(.*)$/.exec(line);
      const rw = (rhs: string) => {
        const fm = /^(.*?\bscf\.for\s+%[A-Za-z0-9_.$]+\s*=\s*)(\[[^\]]*\])(.*)$/.exec(rhs);
        return fm ? fm[1] + fm[2].replace(SSA_RE, lookup) + fm[3].replace(/(=\s*)(%[A-Za-z0-9_.$]+)/g, (_, e, u) => e + lookup(u)) : rhs.replace(SSA_RE, lookup);
      };
      if (eq) { out.push(eq[1] + rw(eq[2])); for (const d of eq[1].match(SSA_RE) ?? []) scopes[scopes.length - 1].set(d, d); }
      else out.push(rw(line));
    }
    stepBraces(line, leadClose, [scopes]);
    const forM = /\bscf\.for\s+(%[A-Za-z0-9_.$]+)\s*=/.exec(line);
    if (forM) {
      scopes[scopes.length - 1].set(forM[1], forM[1]);
      for (const ia of line.matchAll(/(%[A-Za-z0-9_.$]+)\s*=\s*%[A-Za-z0-9_.$]+/g)) scopes[scopes.length - 1].set(ia[1], ia[1]);
    }
  }
  return { text: out.join("\n"), removed, kept };
}

/** Step 4a: drop every `index.assume` and `scalar.assume` except those on load-derived values, preserving lexical SSA scopes. */
export function stripNonLoadAssumes(ir: string, kernel?: string): { ir: string; removed: number; kept: string[] } {
  const kp = findKernelParts(ir, kernel);
  if (!kp) return { ir, removed: 0, kept: [] };
  const c = stripRegion(kp.cfgBody, new Set()), b = stripRegion(kp.launchBody, findLoadDerivedAssumeLines(kp.launchBody));
  const newBlock = `${kp.headerPrefix}(${kp.wParamsRaw}) {${c.text}} launch(${kp.lParamsRaw}) {${b.text}}`;
  return { ir: ir.slice(0, kp.block.start) + newBlock + ir.slice(kp.block.end), removed: c.removed + b.removed, kept: [...c.kept, ...b.kept] };
}

/** Detect buffer params used outside `buffer.view`/`buffer.assume.*`, or views passed to `low.invoke`/uninlined calls. */
export function findUncheckedBufferUses(ir: string, bufferParams: Iterable<string>, kernel?: string): string[] {
  const kp = findKernelParts(ir, kernel);
  if (!kp) return [];
  const bufO: Array<Map<string, string | null>> = [new Map([...bufferParams].map((p) => [p, p]))];
  const viewO: Array<Map<string, string | null>> = [new Map()];
  const out: string[] = [], seen = new Set<string>();
  const add = (msg: string) => { if (!seen.has(msg)) { seen.add(msg); out.push(msg); } };
  for (const line of kp.launchBody.split("\n")) {
    const s = line.trim();
    if (!s || s.startsWith("//")) continue;
    const leadClose = /^\s*\}/.test(line);
    if (leadClose && bufO.length > 1) { bufO.pop(); viewO.pop(); }
    const lhsM = /^((?:%[A-Za-z0-9_.$]+(?:\s*,\s*%[A-Za-z0-9_.$]+)*))\s*=\s*(.+)$/.exec(s);
    const defs = lhsM ? (lhsM[1].match(SSA_RE) ?? []) : [], rhs = lhsM ? lhsM[2] : s;
    const op = /^([a-z][a-z0-9_.]*)\b/.exec(rhs)?.[1] ?? "";
    const callee = /\s(@[A-Za-z0-9_.$]+)/.exec(rhs)?.[1] ?? "";
    const opLabel = callee ? `${op} ${callee}` : op || "op";
    const fm = /^scf\.for\s+%[A-Za-z0-9_.$]+\s*=\s*(\[[^\]]*\])(.*)$/.exec(rhs);
    const uses = fm
      ? [...(fm[1].match(SSA_RE) ?? []), ...[...fm[2].matchAll(/=\s*(%[A-Za-z0-9_.$]+)/g)].map((m) => m[1])]
      : (rhs.match(SSA_RE) ?? []);
    if (op.startsWith("buffer.assume.")) {
      if (op === "buffer.assume.noalias") {
        defs.forEach((d, i) => bufO[bufO.length - 1].set(d, (uses[i] ? getScoped(bufO, uses[i]) : null) ?? null));
      } else if (defs[0]) {
        const src = uses.map((u) => getScoped(bufO, u)).find((v) => v != null) ?? null;
        bufO[bufO.length - 1].set(defs[0], src);
      }
    } else if (op === "buffer.view") {
      if (defs[0]) {
        const src = uses[0] ? (getScoped(bufO, uses[0]) ?? null) : null;
        viewO[viewO.length - 1].set(defs[0], src);
        bufO[bufO.length - 1].set(defs[0], null);
      }
    } else {
      const isCall = op === "low.invoke" || op === "func.call" || op.endsWith(".call");
      for (const u of uses) {
        const bo = getScoped(bufO, u);
        if (bo) add(`${bo}: used by ${opLabel}`);
        const vo = isCall ? getScoped(viewO, u) : null;
        if (vo) add(`${vo}: view ${u} used by ${opLabel}`);
      }
      const viewPass = !isCall && op.startsWith("view.") && !/^view\.(?:load|store|atomic\.)/.test(op) && defs[0];
      const vSrc = viewPass ? (uses.map((u) => getScoped(viewO, u)).find((v) => v != null) ?? null) : null;
      for (const d of defs) { bufO[bufO.length - 1].set(d, null); viewO[viewO.length - 1].set(d, viewPass && d === defs[0] ? vSrc : null); }
    }
    stepBraces(line, leadClose, [bufO, viewO]);
  }
  return out;
}

function parseStaticTensorBytes(tType: string): number | undefined {
  const m = /^tensor<((?:\d+x)*)([A-Za-z][A-Za-z0-9_]*)>$/.exec(tType.trim());
  const eb = m ? ELEM_BYTES[m[2]] : undefined;
  if (!m || !eb) return undefined;
  let elems = 1;
  if (m[1]) for (const d of m[1].slice(0, -1).split("x")) elems *= Number(d);
  const bytes = elems * eb;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

/** Step 5: replace launch `buffer` params with `buffer.alloca<global>` of each tensor's byte size. */
export function replaceBuffersWithAlloca(ir: string, bufferTensors: ReadonlyMap<string, string>, kernel?: string):
  | { readonly ok: true; readonly ir: string; readonly replaced: number }
  | { readonly ok: false; readonly unchecked: readonly string[] } {
  const kp = findKernelParts(ir, kernel);
  if (!kp) return { ok: false, unchecked: [`kernel.def @${kernel ?? "?"} not found`] };
  const keptP: string[] = [], allocs: string[] = [], bad: string[] = [];
  let n = 0;
  for (const raw of splitCsv(kp.lParamsRaw)) {
    const pm = /^(%[A-Za-z0-9_.$]+)\s*:\s*(.+)$/.exec(raw);
    if (!pm || pm[2].trim() !== "buffer") { keptP.push(raw); continue; }
    const name = pm[1], tType = bufferTensors.get(name) ?? "", bytes = parseStaticTensorBytes(tType);
    if (bytes === undefined) { bad.push(`${name}: non-static tensor ${tType || "<missing>"}`); continue; }
    const sz = `%__loom_sz_${n++}`;
    allocs.push(`  ${sz} = index.constant ${bytes} : offset`, `  ${name} = buffer.alloca<global> align(64) ${sz} : buffer`);
  }
  if (bad.length) return { ok: false, unchecked: bad };
  const newBlock = `${kp.headerPrefix}(${kp.wParamsRaw}) {${kp.cfgBody}} launch(${keptP.join(", ")}) {${allocs.length ? `\n${allocs.join("\n")}` : ""}${kp.launchBody}}`;
  return { ok: true, ir: ir.slice(0, kp.block.start) + newBlock + ir.slice(kp.block.end), replaced: n };
}

/** Interpret `loom-compile` diagnostics from the Step 5 `buffer.alloca<global>` compile. */
export function classifyAllocaCompile(res: RunResult):
  | { readonly kind: "inside" }
  | { readonly kind: "may_exceed_buffer"; readonly compilerLine: string; readonly bufferExtent?: BufferExtentBound }
  | { readonly kind: "other_error"; readonly compilerLine: string } {
  const lines = `${res.stderr}\n${res.stdout}`.split("\n").map((l) => l.trim()).filter(Boolean);
  const errs = lines.filter((l) => /error \[[A-Z]+\/\d+\]/.test(l));
  const sub26 = errs.find((l) => /error \[SUBRANGE\/026\]/.test(l));
  if (sub26) {
    const m = /may reach\s+(\d+),\s*exceeding storage root byte extent\s+(\d+)/.exec(sub26);
    return { kind: "may_exceed_buffer", compilerLine: sub26, bufferExtent: m ? { mayReachBytes: m[1], storageExtentBytes: m[2] } : undefined };
  }
  if (res.code === 0) return { kind: "inside" };
  if (errs.length > 0 && errs.every((l) => /error \[TARGET\/001\].*no target-low contract for 'buffer\.alloca'/.test(l))) return { kind: "inside" };
  return { kind: "other_error", compilerLine: errs[0] ?? lines[0] ?? "" };
}

function firstErrLine(r: RunResult): string {
  const lines = `${r.stderr}\n${r.stdout}`.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /error \[TARGET\/05[89]\]/.test(l)) ?? lines.find((l) => /error \[/.test(l)) ?? lines[0] ?? "";
}

/** Exit code for CLI: 0 all proven/proven_except, 1 any refused, 3 any unknown (or empty). */
export function exitCodeForResults(results: readonly LaunchCheckResult[]): 0 | 1 | 3 {
  if (results.some((r) => r.verdict === "refused")) return 1;
  if (!results.length || results.some((r) => r.verdict === "unknown")) return 3;
  return 0;
}

/** Run the 5-step launch check sequentially (1 worker, capped memory/time, GPU hidden) over all matching `check.case` launches. */
export async function checkFileLaunches(req: LaunchCheckRequest, run: Runner = defaultRunner): Promise<LaunchCheckResult[]> {
  const target = normalizeTarget(req.target ?? DEFAULT_LAUNCH_CHECK_TARGET);
  const linkBin = req.loomLinkBin ?? "loom-link", optBin = req.loomOptBin ?? "loom-opt", compileBin = req.loomCompileBin ?? "loom-compile";
  const runOpts: RunOpts = {
    cwd: req.cwd, env: { ...req.env, ROCR_VISIBLE_DEVICES: "", HIP_VISIBLE_DEVICES: "" },
    timeoutMs: req.timeoutMs ?? DEFAULT_LAUNCH_CHECK_TIMEOUT_MS,
    memoryMax: req.memoryMax !== undefined ? req.memoryMax : DEFAULT_LAUNCH_CHECK_MEMORY_MAX,
    reapOnExit: true, signal: req.signal,
  };
  const source = fs.readFileSync(req.sourcePath, "utf-8");
  const all = parseCheckCaseLaunches(source);
  const launches = req.caseName ? all.filter((l) => l.caseName === req.caseName) : all;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-launch-"));
  const noCheckPath = path.join(tmpDir, "source_no_check.loom");
  let strippedSrc = "", pos = 0;
  for (const b of splitTopBlocks(source).filter((x) => x.kind === "check.case")) { strippedSrc += source.slice(pos, b.start); pos = b.end; }
  fs.writeFileSync(noCheckPath, strippedSrc + source.slice(pos));

  const linkedCache = new Map<string, { ok: true; ir: string } | { ok: false; reason: string; line: string }>();
  const results: LaunchCheckResult[] = [];
  const canon = (inP: string, outP: string) => run(optBin, [inP, "--pass=canonicalize", "--pass=cse", "--pass=dce", `--output=${outP}`], runOpts);
  const compile = (inP: string, k: string, authored: boolean) =>
    run(compileBin, [inP, `--root=@${k}`, "--format=amdgpu-hsaco", "--output=/dev/null", ...(authored ? [] : [`--target=${target.flag}`])], runOpts);
  try {
    for (let idx = 0; idx < launches.length; idx++) {
      const l = launches[idx], t0 = performance.now();
      const mk = (verdict: LaunchVerdict, extra: Partial<LaunchCheckResult> = {}): LaunchCheckResult => ({
        verdict, caseName: l.caseName, kernel: l.kernel, launchIndex: l.launchIndex, target: target.selector,
        assumptionsRemoved: 0, remainingAssumptions: [], witnesses: [], uncheckedBuffers: [],
        ...extra, durationMs: Math.round(performance.now() - t0),
      });
      if (!l.hasKernelDef) { results.push(mk("unknown", { unknownReason: "external_kernel" })); continue; }
      let base = linkedCache.get(l.kernel);
      if (!base) {
        const lp = path.join(tmpDir, `k_${linkedCache.size}_link.loom`), ip = path.join(tmpDir, `k_${linkedCache.size}_inl.loom`);
        const rl = await run(linkBin, [noCheckPath, "--strip-check", `--root=@${l.kernel}`, "--to=text", `--output=${lp}`], runOpts);
        if (rl.timedOut) base = { ok: false, reason: "timed_out", line: "" };
        else if (rl.code !== 0 || !fs.existsSync(lp)) base = { ok: false, reason: "link_failed", line: firstErrLine(rl) };
        else {
          const ri = await run(optBin, [lp, "--pass=inline-callables", `--output=${ip}`], runOpts);
          base = ri.timedOut ? { ok: false, reason: "timed_out", line: "" } : { ok: true, ir: fs.readFileSync(ri.code === 0 && fs.existsSync(ip) ? ip : lp, "utf-8") };
        }
        linkedCache.set(l.kernel, base);
      }
      if (!base.ok) { results.push(mk("unknown", { unknownReason: base.reason, compilerLine: base.line || undefined })); continue; }

      const spec = specializeKernelIr(base.ir, l);
      if (!spec.ok) { results.push(mk("unknown", { unknownReason: spec.reason, compilerLine: spec.detail })); continue; }
      const p1 = path.join(tmpDir, `l${idx}_spec.loom`), c1p = path.join(tmpDir, `l${idx}_c1.loom`);
      fs.writeFileSync(p1, spec.ir);
      const rc1 = await canon(p1, c1p);
      if (rc1.timedOut) { results.push(mk("unknown", { unknownReason: "timed_out" })); continue; }
      if (rc1.code !== 0 || !fs.existsSync(c1p)) { results.push(mk("unknown", { unknownReason: "opt_failed", compilerLine: firstErrLine(rc1) })); continue; }
      const canon1 = fs.readFileSync(c1p, "utf-8");

      const gridW = findEmptyGridWitnesses(canon1, l.kernel);
      if (gridW.length) { results.push(mk("refused", { witnesses: gridW })); continue; }

      const cmp1 = await compile(c1p, l.kernel, spec.hasAuthoredTarget);
      if (cmp1.timedOut) { results.push(mk("unknown", { unknownReason: "timed_out" })); continue; }
      if (cmp1.code !== 0) {
        const line = firstErrLine(cmp1), tm = /error \[(TARGET\/05[89])\]/.exec(`${cmp1.stderr}\n${cmp1.stdout}`);
        results.push(tm
          ? mk("refused", { witnesses: [{ kind: "assumed_range_violation", code: tm[1] as "TARGET/058" | "TARGET/059", compilerLine: line }], compilerLine: line })
          : mk("unknown", { unknownReason: "compile_error", compilerLine: line }));
        continue;
      }

      const stripped = stripNonLoadAssumes(canon1, l.kernel);
      const sp2 = path.join(tmpDir, `l${idx}_drop.loom`), c2p = path.join(tmpDir, `l${idx}_c2.loom`);
      fs.writeFileSync(sp2, stripped.ir);
      const rc2 = await canon(sp2, c2p);
      const meta = { assumptionsRemoved: stripped.removed, remainingAssumptions: stripped.kept };
      if (rc2.timedOut) { results.push(mk("unknown", { ...meta, unknownReason: "timed_out" })); continue; }
      if (rc2.code !== 0 || !fs.existsSync(c2p)) { results.push(mk("unknown", { ...meta, unknownReason: "opt_failed", compilerLine: firstErrLine(rc2) })); continue; }
      const canon2 = fs.readFileSync(c2p, "utf-8");

      const cmp2 = await compile(c2p, l.kernel, spec.hasAuthoredTarget);
      if (cmp2.timedOut) { results.push(mk("unknown", { ...meta, unknownReason: "timed_out" })); continue; }
      if (cmp2.code !== 0) { results.push(mk("unknown", { ...meta, unknownReason: "not_provable", compilerLine: firstErrLine(cmp2) })); continue; }

      const unchecked = findUncheckedBufferUses(canon2, spec.bufferTensors.keys(), l.kernel);
      const alloca = replaceBuffersWithAlloca(canon2, spec.bufferTensors, l.kernel);
      if (!alloca.ok) { results.push(mk("unknown", { ...meta, uncheckedBuffers: [...unchecked, ...alloca.unchecked], unknownReason: "unchecked_buffer" })); continue; }
      if (alloca.replaced > 0) {
        const c3p = path.join(tmpDir, `l${idx}_alloca.loom`);
        fs.writeFileSync(c3p, alloca.ir);
        const cmp3 = await compile(c3p, l.kernel, spec.hasAuthoredTarget);
        if (cmp3.timedOut) { results.push(mk("unknown", { ...meta, uncheckedBuffers: unchecked, unknownReason: "timed_out" })); continue; }
        const verdict3 = classifyAllocaCompile(cmp3);
        if (verdict3.kind === "may_exceed_buffer") {
          results.push(mk("unknown", { ...meta, uncheckedBuffers: unchecked, unknownReason: "may_exceed_buffer", bufferExtent: verdict3.bufferExtent, compilerLine: verdict3.compilerLine }));
          continue;
        }
        if (verdict3.kind === "other_error") {
          results.push(mk("unknown", { ...meta, uncheckedBuffers: unchecked, unknownReason: "compile_error", compilerLine: verdict3.compilerLine }));
          continue;
        }
      }
      if (unchecked.length) results.push(mk("unknown", { ...meta, uncheckedBuffers: unchecked, unknownReason: "unchecked_buffer" }));
      else if (stripped.kept.length) results.push(mk("proven_except", meta));
      else results.push(mk("proven", meta));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return results;
}
