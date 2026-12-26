// Concrete launch-assumption and buffer checker (lib/rdna/launch.ts).
// Deterministic unit tests using synthetic fixtures and a fake Runner; never touches real compiler or GPU.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import type { RunOpts, Runner } from "../lib/exec.ts";
import {
  DEFAULT_LAUNCH_CHECK_MEMORY_MAX,
  DEFAULT_LAUNCH_CHECK_TIMEOUT_MS,
  checkFileLaunches,
  classifyAllocaCompile,
  exitCodeForResults,
  findEmptyGridWitnesses,
  findUncheckedBufferUses,
  parseCheckCaseLaunches,
  replaceBuffersWithAlloca,
  specializeKernelIr,
  stripNonLoadAssumes,
} from "../lib/rdna/launch.ts";
import { runLaunchCheckCli } from "../tools/rdna-launch-check.mjs";
import { tmp } from "./helpers.ts";

const CASES_PATH = new URL("./fixtures/rdna/launch/cases.loom", import.meta.url).pathname;
const CASES_SRC = fs.readFileSync(CASES_PATH, "utf-8");
const argVal = (args: string[], p: string) => args.find((a) => a.startsWith(p))?.slice(p.length);

// Saved verbatim compiler diagnostics from hrx-loom 0.3.0 (never runs real compiler in unit tests).
const DIAG_TARGET_001 =
  "case.loom:6:3: error [TARGET/001]: target '__loom_target_context_0_0' export 'k' config '__loom_target_context_0_0' has no target-low contract for 'buffer.alloca' in '@k'";
const DIAG_TARGET_058 =
  "case.loom:10:3: error [TARGET/058]: target '__loom_target_context_0_0' export 'copy_wg' rejected 'index.assume' in '@copy_wg': workgroup.id x has selected topology range [0, 2] but the range assume requires [0, 1]";
const DIAG_TARGET_059 =
  "case.loom:8:3: error [TARGET/059]: target '__loom_target_context_0_0' export 'pick64' rejected 'index.assume' in '@pick64': predicate 'range' on 'pick_arg' requires range [0, 63] but known facts prove range [64, 64]";
const DIAG_SUBRANGE_024 =
  "case.loom:11:3: error [SUBRANGE/024] in export 'copy64': view.load footprint upper bound is not proven on view axis 0";
const diagSub26 = (exp: string, reach: number, extent: number) =>
  `case.loom:11:3: error [SUBRANGE/026] in export '${exp}': view.load access byte end may reach ${reach}, exceeding storage root byte extent ${extent}`;

function makeSimRunner(opts?: { onCall?: (cmd: string, args: string[], runOpts?: RunOpts) => void }): Runner {
  return async (cmd, args, runOpts) => {
    opts?.onCall?.(cmd, args, runOpts);
    const outPath = argVal(args, "--output=");
    if (cmd === "loom-link" || cmd === "loom-opt") {
      fs.writeFileSync(outPath!, fs.readFileSync(args[0], "utf-8"));
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    }
    if (cmd === "loom-compile") {
      const ir = fs.readFileSync(args[0], "utf-8");
      const root = argVal(args, "--root=")?.slice(1) ?? "";
      if (ir.includes("buffer.alloca<global>")) {
        const sz0 = Number(/%__loom_sz_0 = index\.constant (\d+)/.exec(ir)?.[1] ?? 0);
        if (root === "scale_tbl" && sz0 < 768) return { code: 1, stdout: "", stderr: diagSub26(root, 768, sz0), timedOut: false };
        if (root === "copy64" && sz0 < 256) return { code: 1, stdout: "", stderr: diagSub26(root, 256, sz0), timedOut: false };
        if (root === "dyn_view" && sz0 < 256) return { code: 1, stdout: "", stderr: diagSub26(root, 256, sz0), timedOut: false };
        if (root === "row0_from_8row") {
          const row = Number(/%row = index\.constant (\d+)/.exec(ir)?.[1] ?? 0);
          const reach = (row + 1) * 256;
          if (sz0 < reach) return { code: 1, stdout: "", stderr: diagSub26(root, reach, sz0), timedOut: false };
        }
        return { code: 1, stdout: "", stderr: DIAG_TARGET_001, timedOut: false };
      }
      if (root === "copy_wg" && ir.includes("%groups = index.constant 3 : index") && ir.includes("index.assume")) {
        return { code: 1, stdout: "", stderr: DIAG_TARGET_058, timedOut: false };
      }
      if (root === "pick64" && ir.includes("%pick_arg = index.constant 64 : index") && ir.includes("index.assume")) {
        return { code: 1, stdout: "", stderr: DIAG_TARGET_059, timedOut: false };
      }
      if (root === "copy64" && ir.includes("%groups = index.constant 3 : index") && !ir.includes("index.assume %gid_raw")) {
        return { code: 1, stdout: "", stderr: DIAG_SUBRANGE_024, timedOut: false };
      }
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    }
    throw new Error(`unexpected command: ${cmd}`);
  };
}

test("parses check.case launches, literals, tensor types, and kernel.def availability", () => {
  const launches = parseCheckCaseLaunches(CASES_SRC);
  assert.equal(launches.length, 19);
  const byCase = new Map(launches.map((l) => [l.caseName, l]));
  const ok = byCase.get("ok_copy64")!;
  assert.equal(ok.kernel, "copy64");
  assert.equal(ok.hasKernelDef, true);
  assert.deepEqual(ok.workloadArgs, ["%g"]);
  assert.deepEqual(ok.launchTypes, ["tensor<64xf32>", "tensor<64xf32>"]);
  assert.deepEqual(ok.literals.get("%g"), { value: "2", type: "index" });
  assert.equal(byCase.get("unknown_external_decl")!.hasKernelDef, false);
  assert.equal(byCase.get("unknown_param_choice")!.literals.has("%g"), false);
});

test("specializes args and flags empty_grid when a grid axis is zero", () => {
  const byCase = new Map(parseCheckCaseLaunches(CASES_SRC).map((l) => [l.caseName, l]));
  const emptySpec = specializeKernelIr(CASES_SRC, byCase.get("bad_empty_grid")!);
  assert.equal(emptySpec.ok, true);
  if (emptySpec.ok) {
    const w = findEmptyGridWitnesses(emptySpec.ir, "copy64");
    assert.equal(w.length, 1);
    assert.equal(w[0].kind, "empty_grid");
  }
  const okSpec = specializeKernelIr(CASES_SRC, byCase.get("ok_copy64")!);
  assert.equal(okSpec.ok, true);
  if (okSpec.ok) assert.deepEqual(findEmptyGridWitnesses(okSpec.ir, "copy64"), []);
});

test("stripNonLoadAssumes preserves lexical SSA scopes, scf.for iv bindings, and isolates shadowed load taint", () => {
  const gather = stripNonLoadAssumes(CASES_SRC, "gather64");
  assert.equal(gather.removed, 0);
  assert.equal(gather.kept.length, 2);

  const ir = `kernel.def export("t") @t() {
  %c1 = index.constant 1 : index
  kernel.launch.config workgroups(%c1, %c1, %c1) workgroup_size(%c1, %c1, %c1) : index
} launch(%a: buffer) {
  %c0 = index.constant 0 : index
  %c4 = index.constant 4 : index
  %o0 = index.constant 0 : offset
  %v = buffer.view %a[%o0] : buffer -> view<4xi32>
  %gid = kernel.workitem.dispatch.id<x> : index
  %h = index.assume %gid [range(%gid, 0, 3)] : index
  %cond = index.cmp slt, %h, %c4 : index
  scf.if %cond {
    %h = view.load %v[%c0] : view<4xi32> -> i32
    %ha = scalar.assume %h [range(%h, 0, 3)] : i32
    scf.yield
  }
  %res = scf.for %i = [%c0 to %c4 step %c1] iter_args(%acc = %c0) -> index {
    %ld = view.load %v[%i] : view<4xi32> -> i32
    %idx = index.cast %ld : i32 to index
    scf.yield %idx : index
  }
  %ra = index.assume %res [range(%res, 0, 3)] : index
  %k = index.assume %gid [range(%gid, 0, 3)] : index
  scf.for %k = [%c0 to %k step %c1] {
    %u2 = index.add %k, %c4 : index
    scf.yield
  }
  kernel.return
}`;
  const stripped = stripNonLoadAssumes(ir, "t");
  assert.equal(stripped.removed, 2, "outer %h and %k assumes are dropped even though inner scf.if shadows %h with a load");
  assert.equal(stripped.kept.length, 2, "inner load-derived %h and scf.for yielded %res assumes are kept");
  assert.ok(stripped.ir.includes("scf.for %k = [%c0 to %gid step %c1]"));
  assert.ok(stripped.ir.includes("%u2 = index.add %k, %c4 : index"));
});

test("point 1: buffer or view passed to low.invoke or uninlined call is unchecked_buffer, never proven", async () => {
  const dir = tmp("rdna-launch-p1-");
  const file = path.join(dir, "raw.loom");
  const src = `kernel.def export("raw_rd") @raw_rd() {
  %c1 = index.constant 1 : index
  kernel.launch.config workgroups(%c1, %c1, %c1) workgroup_size(%c1, %c1, %c1) : index
} launch(%w_arg: buffer, %x_arg: buffer) {
  %w, %x = buffer.assume.noalias %w_arg, %x_arg : buffer, buffer
  %o0 = index.constant 0 : offset
  %xv = buffer.view %x[%o0] : buffer -> view<4xf32>
  %raw = low.invoke @raw_gld(%w) : (buffer) -> (i32)
  %ext = func.call @helper_view(%xv) : (view<4xf32>) -> (f32)
  kernel.return
}
check.case public @raw_case {
  %w = check.generate.fill value(0) : tensor<16xi8>
  %x = check.generate.fill value(0.0) : tensor<4xf32>
  kernel.launch @raw_rd(%w, %x) : (tensor<16xi8>, tensor<4xf32>)
  check.return
}`;
  fs.writeFileSync(file, src);
  const unchecked = findUncheckedBufferUses(src, ["%w_arg", "%x_arg"], "raw_rd");
  assert.equal(unchecked.length, 2);
  assert.match(unchecked[0], /%w_arg.*low\.invoke @raw_gld/);
  assert.match(unchecked[1], /%x_arg.*view %xv.*func\.call @helper_view/);

  const [res] = await checkFileLaunches({ sourcePath: file }, makeSimRunner());
  assert.equal(res.verdict, "unknown");
  assert.equal(res.unknownReason, "unchecked_buffer");
  assert.equal(res.uncheckedBuffers.length, 2);
});

test("allowlist rejects views routed through scf.select, scf.yield, or any unlisted op", async () => {
  const dir = tmp("rdna-launch-allow-");
  const cases: Array<[string, string, RegExp]> = [
    [
      "view_select",
      `  %va = buffer.view %a[%o0] : buffer -> view<128xf32>
  %vb = buffer.view %b[%o0] : buffer -> view<128xf32>
  %v = scf.select %p, %va, %vb : view<128xf32>
  %x = view.load %v[%i] : view<128xf32> -> f32`,
      /%a: view %va used by scf\.select/,
    ],
    [
      "view_yield",
      `  %va = buffer.view %a[%o0] : buffer -> view<128xf32>
  %vb = buffer.view %b[%o0] : buffer -> view<128xf32>
  %v = scf.if %p -> view<128xf32> {
    scf.yield %va : view<128xf32>
  } else {
    scf.yield %vb : view<128xf32>
  }
  %x = view.load %v[%i] : view<128xf32> -> f32`,
      /%a: view %va used by scf\.yield/,
    ],
    [
      "view_unlisted_op",
      `  %va = buffer.view %a[%o0] : buffer -> view<128xf32>
  %x = view.prefetch %va[%i] : view<128xf32> -> f32`,
      /%a: view %va used by view\.prefetch/,
    ],
  ];
  for (const [name, snippet, expectedRe] of cases) {
    const file = path.join(dir, `${name}.loom`);
    fs.writeFileSync(file, `kernel.def export("${name}") @${name}() {
  %c1 = index.constant 1 : index
  %c128 = index.constant 128 : index
  kernel.launch.config workgroups(%c1, %c1, %c1) workgroup_size(%c128, %c1, %c1) : index
} launch(%a: buffer, %b: buffer, %out: buffer) {
  %o0 = index.constant 0 : offset
  %c2 = index.constant 2 : index
  %i = kernel.workitem.id<x> : index
  %p = index.cmp ult, %i, %c2 : index
${snippet}
  %ov = buffer.view %out[%o0] : buffer -> view<128xf32>
  view.store %x, %ov[%i] : f32, view<128xf32>
  kernel.return
}
check.case public @c_${name} {
  %a = check.generate.fill value(1.0) : tensor<128xf32>
  %b = check.generate.fill value(1.0) : tensor<1xf32>
  %o = check.generate.fill value(0.0) : tensor<128xf32>
  kernel.launch @${name}(%a, %b, %o) : (tensor<128xf32>, tensor<1xf32>, tensor<128xf32>)
  check.return
}`);
    const [r] = await checkFileLaunches({ sourcePath: file }, makeSimRunner());
    assert.equal(r.verdict, "unknown", name);
    assert.equal(r.unknownReason, "unchecked_buffer", name);
    assert.ok(r.uncheckedBuffers.some((u) => expectedRe.test(u)), `${name}: ${r.uncheckedBuffers.join("; ")}`);
  }
});

test("point 2: view larger than buffer when extra rows are unread is proven, reading past them is may_exceed_buffer", async () => {
  const run = makeSimRunner();
  const [ok] = await checkFileLaunches({ sourcePath: CASES_PATH, caseName: "ok_oversized_view_row0" }, run);
  assert.equal(ok.verdict, "proven");

  const [bad] = await checkFileLaunches({ sourcePath: CASES_PATH, caseName: "bad_oversized_view_row1" }, run);
  assert.equal(bad.verdict, "unknown");
  assert.equal(bad.unknownReason, "may_exceed_buffer");
  assert.deepEqual(bad.bufferExtent, { mayReachBytes: "512", storageExtentBytes: "256" });
});

test("point 3: replaceBuffersWithAlloca and classifyAllocaCompile distinguish TARGET/001 inside vs SUBRANGE/026 may_exceed_buffer", () => {
  const byCase = new Map(parseCheckCaseLaunches(CASES_SRC).map((l) => [l.caseName, l]));
  const sp = specializeKernelIr(CASES_SRC, byCase.get("bad_dynamic_buffer_short")!);
  assert.equal(sp.ok, true);
  if (!sp.ok) return;
  const al = replaceBuffersWithAlloca(sp.ir, sp.bufferTensors, "dyn_view");
  assert.equal(al.ok, true);
  if (al.ok) {
    assert.equal(al.replaced, 2);
    assert.ok(al.ir.includes("%__loom_sz_0 = index.constant 252 : offset"));
    assert.ok(al.ir.includes("%src = buffer.alloca<global> align(64) %__loom_sz_0 : buffer"));
    assert.ok(al.ir.includes("launch() {"));
  }
  const badTensor = replaceBuffersWithAlloca(sp.ir, new Map([["%src", "tensor<?xf32>"], ["%out", "tensor<64xf32>"]]), "dyn_view");
  assert.equal(badTensor.ok, false);

  assert.equal(classifyAllocaCompile({ code: 1, stdout: "", stderr: DIAG_TARGET_001, timedOut: false }).kind, "inside");
  const sub = classifyAllocaCompile({ code: 1, stdout: "", stderr: diagSub26("dyn_view", 256, 252), timedOut: false });
  assert.equal(sub.kind, "may_exceed_buffer");
  if (sub.kind === "may_exceed_buffer") assert.deepEqual(sub.bufferExtent, { mayReachBytes: "256", storageExtentBytes: "252" });
  const mixed = classifyAllocaCompile({ code: 1, stdout: "", stderr: `${DIAG_TARGET_001}\ncase.loom:1:1: error [VERIFY/001]: bad`, timedOut: false });
  assert.equal(mixed.kind, "other_error");
});

test("checkFileLaunches classifies all 19 synthetic cases, enforces 1-worker/memcap/timeout/GPU-hiding, and clears failures on 1-number fix", async () => {
  let active = 0, maxActive = 0;
  const seenOpts: RunOpts[] = [];
  const baseRun = makeSimRunner({ onCall: (_c, _a, o) => { if (o) seenOpts.push(o); } });
  const run: Runner = async (cmd, args, o) => {
    active++; maxActive = Math.max(maxActive, active);
    try { return await baseRun(cmd, args, o); } finally { active--; }
  };

  const results = await checkFileLaunches({ sourcePath: CASES_PATH, env: { ROCR_VISIBLE_DEVICES: "0", HIP_VISIBLE_DEVICES: "0" } }, run);
  assert.equal(maxActive, 1);
  assert.equal(seenOpts[0].memoryMax, DEFAULT_LAUNCH_CHECK_MEMORY_MAX);
  assert.equal(seenOpts[0].timeoutMs, DEFAULT_LAUNCH_CHECK_TIMEOUT_MS);
  assert.equal(seenOpts[0].env?.ROCR_VISIBLE_DEVICES, "");
  assert.equal(seenOpts[0].env?.HIP_VISIBLE_DEVICES, "");

  const byCase = new Map(results.map((r) => [r.caseName, r]));
  for (const name of ["ok_copy64", "ok_copy_wg", "ok_table", "ok_pick64", "ok_same_bytes_diff_elem", "ok_dynamic_buffer_offset", "ok_oversized_view_row0"]) {
    assert.equal(byCase.get(name)!.verdict, "proven", name);
  }
  assert.equal(byCase.get("ok_gather_buffer_assume")!.verdict, "proven_except");
  for (const name of ["bad_one_group_too_many_wg", "bad_empty_grid", "bad_pick_above_range"]) {
    assert.equal(byCase.get(name)!.verdict, "refused", name);
  }
  for (const name of ["bad_row_short", "bad_two_cols_for_three", "bad_smaller_elem_bytes", "bad_dynamic_buffer_short", "bad_oversized_view_row1"]) {
    assert.equal(byCase.get(name)!.verdict, "unknown", name);
    assert.equal(byCase.get(name)!.unknownReason, "may_exceed_buffer", name);
  }
  assert.equal(byCase.get("bad_one_group_too_many")!.unknownReason, "not_provable");
  assert.equal(byCase.get("unknown_external_decl")!.unknownReason, "external_kernel");
  assert.equal(byCase.get("unknown_param_choice")!.unknownReason, "non_literal_arg");

  // Single-number fixes turn refusals and buffer overruns into proven
  const dir = tmp("rdna-launch-fix-");
  const fixes: Array<[string, string, string]> = [
    ["bad_one_group_too_many_wg", "value(3)", "value(2)"],
    ["bad_empty_grid", "value(0)", "value(2)"],
    ["bad_pick_above_range", "value(64)", "value(63)"],
    ["bad_row_short", "tensor<63x3xf32>", "tensor<64x3xf32>"],
    ["bad_two_cols_for_three", "tensor<64x2xf32>", "tensor<64x3xf32>"],
    ["bad_smaller_elem_bytes", "tensor<64xf16>", "tensor<128xf16>"],
    ["bad_dynamic_buffer_short", "tensor<63xf32>", "tensor<64xf32>"],
    ["bad_oversized_view_row1", "tensor<1x64xf32>", "tensor<2x64xf32>"],
  ];
  for (const [caseName, from, to] of fixes) {
    const start = CASES_SRC.indexOf(`check.case public @${caseName}`);
    const end = CASES_SRC.indexOf("check.return\n}", start) + "check.return\n}".length;
    const fixedFile = path.join(dir, `${caseName}.loom`);
    fs.writeFileSync(fixedFile, CASES_SRC.slice(0, start) + CASES_SRC.slice(start, end).replaceAll(from, to) + CASES_SRC.slice(end));
    const [after] = await checkFileLaunches({ sourcePath: fixedFile, caseName }, run);
    assert.equal(after.verdict, "proven", `${caseName}: ${from} -> ${to}`);
  }
});

test("timeouts return unknown, authored target() omits --target, CLI returns exit codes 0/1/2/3, and link failures return unknown", async () => {
  const seenArgs: string[][] = [];
  const timeoutRun: Runner = async (cmd, args) => {
    seenArgs.push([cmd, ...args]);
    const outPath = argVal(args, "--output=");
    if (cmd === "loom-link" || cmd === "loom-opt") {
      fs.writeFileSync(outPath!, fs.readFileSync(args[0], "utf-8").replace('export("copy64")', 'target(@gfx) export("copy64")'));
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    }
    return { code: null, stdout: "", stderr: "", timedOut: true };
  };
  const [res] = await checkFileLaunches({ sourcePath: CASES_PATH, caseName: "ok_copy64", timeoutMs: 50 }, timeoutRun);
  assert.equal(res.verdict, "unknown");
  assert.equal(res.unknownReason, "timed_out");
  assert.ok(!seenArgs.find((c) => c[0] === "loom-compile")!.some((a) => a.startsWith("--target=")));

  const run = makeSimRunner();
  assert.equal((await runLaunchCheckCli([], run)).exitCode, 2);
  assert.equal((await runLaunchCheckCli([CASES_PATH, "--case", "ok_copy64", "--json"], run)).exitCode, 0);
  assert.equal((await runLaunchCheckCli([CASES_PATH, "--case", "bad_empty_grid"], run)).exitCode, 1);
  const unk = await runLaunchCheckCli([CASES_PATH, "--case", "bad_row_short"], run);
  assert.equal(unk.exitCode, 3);
  assert.match(unk.stdout, /may_reach=768B>extent=756B/);
  assert.equal(exitCodeForResults([res]), 3);

  const dir = tmp("rdna-launch-linkerr-");
  const badFile = path.join(dir, "unlinked.loom");
  fs.writeFileSync(badFile, CASES_SRC);
  const linkErrRun: Runner = async (cmd, args, opts) =>
    cmd === "loom-link"
      ? { code: 1, stdout: "", stderr: "error [PARSE/006]: unknown op", timedOut: false }
      : run(cmd, args, opts);
  const [linkErr] = await checkFileLaunches({ sourcePath: badFile, caseName: "ok_copy64" }, linkErrRun);
  assert.equal(linkErr.verdict, "unknown");
  assert.equal(linkErr.unknownReason, "link_failed");
});
