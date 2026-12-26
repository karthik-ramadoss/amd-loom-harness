/**
 * Concrete launch-assumption and buffer checker for Loom `.loom` check cases (R7a).
 *
 * Refuses only on concrete violations (empty grid, compiler TARGET/058 or TARGET/059
 * range contradiction, or static buffer view exceeding tensor bytes). Compiler proof
 * gaps and non-static buffers become `unknown`, never `refused`.
 */

export const DEFAULT_LAUNCH_CHECK_MEMORY_MAX = "8G";
export const DEFAULT_LAUNCH_CHECK_TIMEOUT_MS = 120_000;
export const DEFAULT_LAUNCH_CHECK_TARGET = "amdgpu:gfx1151";

export type LaunchVerdict = "proven" | "proven_except" | "refused" | "unknown";
export type LaunchWitness =
  | { readonly kind: "empty_grid"; readonly axis: "x" | "y" | "z"; readonly count: number; readonly detail: string }
  | { readonly kind: "assumed_range_violation"; readonly code: "TARGET/058" | "TARGET/059"; readonly compilerLine: string }
  | { readonly kind: "buffer_size"; readonly param: string; readonly offsetBytes: number; readonly viewBytes: number; readonly tensorBytes: number; readonly viewType: string; readonly tensorType: string };

export interface LaunchCheckResult {
  readonly verdict: LaunchVerdict;
  readonly caseName: string;
  readonly kernel: string;
  readonly launchIndex: number;
  readonly target: string;
  readonly assumptionsRemoved: number;
  readonly remainingAssumptions: readonly string[];
  readonly witnesses: readonly LaunchWitness[];
  readonly notes: readonly string[];
  readonly uncheckedBuffers: readonly string[];
  readonly unknownReason?: string;
  readonly compilerLine?: string;
  readonly durationMs: number;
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
  i8: 1, u8: 1, f8: 1, f8E4M3: 1, f8E5M2: 1, f8E4M3FN: 1, f8E4M3FNUZ: 1, f8E5M2FNUZ: 1,
  f16: 2, bf16: 2, i16: 2, u16: 2, f32: 4, i32: 4, u32: 4, f64: 8, i64: 8, u64: 8,
};
const splitCsv = (s: string | undefined) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : []);
const constOp = (name: string, val: string, ty: string) =>
  ty === "index" || ty === "offset" ? `  ${name} = index.constant ${val} : ${ty}` : `  ${name} = scalar.constant ${val} : ${ty}`;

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
    if (b.kind !== "kernel.def" && b.kind === "check.case") {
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
  }
  return out;
}

function findKernelParts(ir: string, kernel?: string): KernelParts | undefined {
  for (const b of splitTopBlocks(ir)) {
    if (b.kind !== "kernel.def") continue;
    const mh = /^(kernel\.def\b[^{]*@([A-Za-z0-9_.$]+)\s*)\(([^)]*)\)\s*\{/.exec(b.text);
    if (!mh || (kernel && mh[2] !== kernel)) continue;
    const cfgOpen = mh[0].length - 1;
    let depth = 0, j = cfgOpen;
    while (j < b.text.length) {
      if (b.text[j] === "{") depth++;
      else if (b.text[j] === "}" && --depth === 0) break;
      j++;
    }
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
  const parseParams = (raw: string) => {
    const out: Array<{ name: string; type: string }> = [];
    for (const p of splitCsv(raw)) {
      const m = /^(%[A-Za-z0-9_.$]+)\s*:\s*(.+)$/.exec(p);
      if (!m) return undefined;
      out.push({ name: m[1], type: m[2].trim() });
    }
    return out;
  };
  const wParams = parseParams(kp.wParamsRaw), lParams = parseParams(kp.lParamsRaw);
  if (!wParams || !lParams || wParams.length !== launch.workloadArgs.length || lParams.length !== launch.launchArgs.length) {
    return { ok: false, reason: "specialize_failed", detail: "kernel parameter parse or arity mismatch" };
  }
  const cfgInject: string[] = [], keptParams: string[] = [], bodyInject: string[] = [], bufferTensors = new Map<string, string>();
  for (let i = 0; i < wParams.length; i++) {
    const lit = launch.literals.get(launch.workloadArgs[i]);
    if (!lit) return { ok: false, reason: "non_literal_arg", detail: `non-literal workload arg ${launch.workloadArgs[i]}` };
    cfgInject.push(constOp(wParams[i].name, lit.value, wParams[i].type));
  }
  for (let i = 0; i < lParams.length; i++) {
    const p = lParams[i], lty = launch.launchTypes[i] ?? "";
    if (p.type === "buffer" || lty.startsWith("tensor<")) {
      keptParams.push(`${p.name}: ${p.type}`);
      if (lty) bufferTensors.set(p.name, lty);
    } else {
      const lit = launch.literals.get(launch.launchArgs[i]);
      if (!lit) return { ok: false, reason: "non_literal_arg", detail: `non-literal launch arg ${launch.launchArgs[i]}` };
      bodyInject.push(constOp(p.name, lit.value, p.type));
    }
  }
  const newBlock = `${kp.headerPrefix}() {${cfgInject.length ? `\n${cfgInject.join("\n")}` : ""}${kp.cfgBody}} launch(${keptParams.join(", ")}) {${bodyInject.length ? `\n${bodyInject.join("\n")}` : ""}${kp.launchBody}}`;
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
      const m = re.exec(s);
      if (!m) continue;
      splitCsv(m[1]).slice(0, 3).forEach((tok, idx) => {
        const n = consts.get(tok);
        if (n !== undefined && n <= 0) witnesses.push({ kind: "empty_grid", axis: AXES[idx], count: n, detail: `${label}.${AXES[idx]} = ${n} <= 0` });
      });
    }
  }
  return witnesses;
}

/** Mark SSA values originating from memory loads, propagating through arithmetic, `scf.for` iter_args, and `scf.if` results. */
export function findLoadDerivedSsa(body: string): Set<string> {
  const tainted = new Set<string>(), edges: Array<{ defs: string[]; uses: string[] }> = [];
  const stack: Array<{ results: string[]; iterArgs: string[] }> = [];
  for (const line of body.split("\n")) {
    const s = line.trim();
    if (!s || s.startsWith("//")) continue;
    const isElse = /^\}\s*else\b/.test(s);
    if (s.startsWith("}") && !isElse && stack.length) stack.pop();
    const lhsM = /^((?:%[A-Za-z0-9_.$]+(?:\s*,\s*%[A-Za-z0-9_.$]+)*))\s*=\s*(.+)$/.exec(s);
    const defs = lhsM ? (lhsM[1].match(SSA_RE) ?? []) : [], rhs = lhsM ? lhsM[2] : s;
    const forM = /^scf\.for\s+(%[A-Za-z0-9_.$]+)\s*=\s*\[([^\]]+)\](.*)/.exec(rhs);
    if (forM) {
      edges.push({ defs: [forM[1]], uses: forM[2].match(SSA_RE) ?? [] });
      const iterArgs: string[] = [];
      for (const ia of forM[3].matchAll(/(%[A-Za-z0-9_.$]+)\s*=\s*(%[A-Za-z0-9_.$]+)/g)) {
        iterArgs.push(ia[1]);
        edges.push({ defs: [ia[1]], uses: [ia[2]] });
      }
      if (s.includes("{")) stack.push({ results: defs, iterArgs });
      continue;
    }
    const ifM = /^scf\.if\s+(%[A-Za-z0-9_.$]+)/.exec(rhs);
    if (ifM) {
      if (defs.length) edges.push({ defs, uses: [ifM[1]] });
      if (s.includes("{")) stack.push({ results: defs, iterArgs: [] });
      continue;
    }
    const yM = /^scf\.yield\b(.*)$/.exec(s);
    if (yM && stack.length) {
      const top = stack[stack.length - 1];
      (yM[1].match(SSA_RE) ?? []).forEach((u, i) => {
        if (top.results[i]) edges.push({ defs: [top.results[i]], uses: [u] });
        if (top.iterArgs[i]) edges.push({ defs: [top.iterArgs[i]], uses: [u] });
      });
      continue;
    }
    if (defs.length) {
      if (LOAD_OP_RE.test(rhs)) defs.forEach((d) => tainted.add(d));
      else if (!PURE_OP_RE.test(rhs)) edges.push({ defs, uses: rhs.match(SSA_RE) ?? [] });
    }
    if (!isElse && s.includes("{") && !s.includes("}")) stack.push({ results: [], iterArgs: [] });
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const e of edges) {
      if (e.uses.some((u) => tainted.has(u))) for (const d of e.defs) if (!tainted.has(d)) { tainted.add(d); changed = true; }
    }
  }
  return tainted;
}

function stripRegion(region: string, tainted: Set<string>): { text: string; removed: number; kept: string[] } {
  const scopes: Array<Map<string, string>> = [new Map()];
  const lookup = (name: string): string => {
    let cur = name;
    for (const seen = new Set<string>(); !seen.has(cur); ) {
      seen.add(cur);
      let next: string | undefined;
      for (let i = scopes.length - 1; i >= 0; i--) { const v = scopes[i].get(cur); if (v !== undefined) { next = v; break; } }
      if (!next || next === cur) break;
      cur = next;
    }
    return cur;
  };
  const rewrite = (s: string) => s.replace(SSA_RE, lookup);
  let removed = 0;
  const kept: string[] = [], out: string[] = [];
  for (const line of region.split("\n")) {
    if (line.trim().startsWith("//")) { out.push(line); continue; }
    const leadClose = /^\s*\}/.test(line);
    if (leadClose && scopes.length > 1) scopes.pop();
    const am = ASSUME_RE.exec(line);
    if (am) {
      const [, indent, dst, kind, srcVal, preds] = am, resolved = lookup(srcVal);
      if (tainted.has(srcVal) || tainted.has(resolved)) { kept.push(`${kind}.assume ${srcVal} [${preds.trim()}]`); out.push(rewrite(line)); }
      else { removed++; scopes[scopes.length - 1].set(dst, resolved); out.push(`${indent}// dropped ${kind}.assume ${dst} -> ${resolved}`); }
    } else {
      const eq = /^(\s*(?:%[A-Za-z0-9_.$]+(?:\s*,\s*%[A-Za-z0-9_.$]+)*)\s*=\s*)(.*)$/.exec(line);
      if (eq) { out.push(eq[1] + rewrite(eq[2])); for (const d of eq[1].match(SSA_RE) ?? []) scopes[scopes.length - 1].set(d, d); }
      else out.push(rewrite(line));
    }
    const rest = (leadClose ? line.slice(line.indexOf("}") + 1) : line).replace(/\/\/.*$/, "").replace(/"[^"]*"/g, "");
    for (const ch of rest) { if (ch === "{") scopes.push(new Map()); else if (ch === "}" && scopes.length > 1) scopes.pop(); }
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
  const c = stripRegion(kp.cfgBody, new Set()), b = stripRegion(kp.launchBody, findLoadDerivedSsa(kp.launchBody));
  const newBlock = `${kp.headerPrefix}(${kp.wParamsRaw}) {${c.text}} launch(${kp.lParamsRaw}) {${b.text}}`;
  return { ir: ir.slice(0, kp.block.start) + newBlock + ir.slice(kp.block.end), removed: c.removed + b.removed, kept: [...c.kept, ...b.kept] };
}

function parseStaticShape(spec: string): { bytes: number; elem: string } | undefined {
  const m = /^((?:\d+x)*)([A-Za-z][A-Za-z0-9_]*)$/.exec(spec.trim());
  const eb = m ? ELEM_BYTES[m[2]] : undefined;
  if (!m || !eb) return undefined;
  let elems = 1;
  if (m[1]) for (const d of m[1].slice(0, -1).split("x")) elems *= Number(d);
  return Number.isSafeInteger(elems * eb) ? { bytes: elems * eb, elem: m[2] } : undefined;
}

/** Step 5: check static `buffer.view` byte extents and constant offsets against launch tensor bytes. */
export function checkLaunchBuffers(
  ir: string,
  bufferTensors: ReadonlyMap<string, string>,
  kernel?: string,
): { witnesses: LaunchWitness[]; notes: string[]; unchecked: string[] } {
  const witnesses: LaunchWitness[] = [], notes: string[] = [], unchecked: string[] = [], seenNotes = new Set<string>();
  const kp = findKernelParts(ir, kernel);
  if (!kp) return { witnesses, notes, unchecked };
  const constScopes: Array<Map<string, number>> = [new Map()];
  const originScopes: Array<Map<string, string | null>> = [new Map([...bufferTensors.keys()].map((p) => [p, p]))];
  const getS = <T>(sc: Array<Map<string, T>>, k: string) => { for (let i = sc.length - 1; i >= 0; i--) if (sc[i].has(k)) return sc[i].get(k); return undefined; };
  for (const line of kp.launchBody.split("\n")) {
    const s = line.trim();
    if (!s || s.startsWith("//")) continue;
    const leadClose = /^\s*\}/.test(line);
    if (leadClose && constScopes.length > 1) { constScopes.pop(); originScopes.pop(); }
    const cm = /^(%[A-Za-z0-9_.$]+)\s*=\s*index\.constant\s+(-?\d+)\b/.exec(s);
    if (cm) constScopes[constScopes.length - 1].set(cm[1], Number(cm[2]));
    const am = /^(%[A-Za-z0-9_.$]+)\s*=\s*buffer\.alloca\b/.exec(s);
    if (am) originScopes[originScopes.length - 1].set(am[1], null);
    const na = /^((?:%[A-Za-z0-9_.$]+(?:\s*,\s*%[A-Za-z0-9_.$]+)*))\s*=\s*buffer\.assume\.noalias\s+([^:]+):/.exec(s);
    if (na) {
      const ds = na[1].match(SSA_RE) ?? [], ss = na[2].match(SSA_RE) ?? [];
      ds.forEach((d, i) => { const o = ss[i] ? getS(originScopes, ss[i]) : undefined; if (o !== undefined) originScopes[originScopes.length - 1].set(d, o); });
    }
    const al = /^(%[A-Za-z0-9_.$]+)\s*=\s*buffer\.assume\.(?:alignment|memory_space)(?:<[^>]*>)?\s+(%[A-Za-z0-9_.$]+)/.exec(s);
    if (al) { const o = getS(originScopes, al[2]); if (o !== undefined) originScopes[originScopes.length - 1].set(al[1], o); }
    const vm = /buffer\.view\s+(%[A-Za-z0-9_.$]+)\s*\[\s*(%[A-Za-z0-9_.$]+)\s*\][^>]*->\s*view<([^>]+)>/.exec(s);
    if (vm) {
      const origin = getS(originScopes, vm[1]);
      if (origin === undefined) unchecked.push(`untraceable buffer ${vm[1]}`);
      else if (origin !== null) {
        const tType = bufferTensors.get(origin) ?? "", tm = /^tensor<([^>]+)>$/.exec(tType);
        const tInfo = tm ? parseStaticShape(tm[1]) : undefined, vInfo = parseStaticShape(vm[3]), off = getS(constScopes, vm[2]);
        if (!tInfo || !vInfo || off === undefined) unchecked.push(`${origin}: non-static ${!vInfo ? `view<${vm[3]}>` : !tInfo ? tType : `offset ${vm[2]}`}`);
        else {
          if (vInfo.elem !== tInfo.elem) {
            const note = `${origin}: element type differs (tensor ${tInfo.elem} vs view ${vInfo.elem})`;
            if (!seenNotes.has(note)) { seenNotes.add(note); notes.push(note); }
          }
          if (off < 0 || off + vInfo.bytes > tInfo.bytes) {
            witnesses.push({ kind: "buffer_size", param: origin, offsetBytes: off, viewBytes: vInfo.bytes, tensorBytes: tInfo.bytes, viewType: `view<${vm[3]}>`, tensorType: tType });
          }
        }
      }
    }
    const rest = (leadClose ? line.slice(line.indexOf("}") + 1) : line).replace(/\/\/.*$/, "").replace(/"[^"]*"/g, "");
    for (const ch of rest) {
      if (ch === "{") { constScopes.push(new Map()); originScopes.push(new Map()); }
      else if (ch === "}" && constScopes.length > 1) { constScopes.pop(); originScopes.pop(); }
    }
  }
  return { witnesses, notes, unchecked };
}
