// Concrete launch-assumption checker (lib/rdna/launch.ts).
// Deterministic unit tests using synthetic fixtures and a fake Runner; never touches real compiler or GPU.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import {
  checkLaunchBuffers,
  findEmptyGridWitnesses,
  findLoadDerivedSsa,
  parseCheckCaseLaunches,
  specializeKernelIr,
  stripNonLoadAssumes,
} from "../lib/rdna/launch.ts";

const CASES_PATH = new URL("./fixtures/rdna/launch/cases.loom", import.meta.url).pathname;
const CASES_SRC = fs.readFileSync(CASES_PATH, "utf-8");

test("parses check.case launches, literals, tensor types, and kernel.def availability", () => {
  const launches = parseCheckCaseLaunches(CASES_SRC);
  assert.equal(launches.length, 16);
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

test("specializes workload/scalar args and flags empty_grid when a grid axis is zero", () => {
  const byCase = new Map(parseCheckCaseLaunches(CASES_SRC).map((l) => [l.caseName, l]));
  const emptySpec = specializeKernelIr(CASES_SRC, byCase.get("bad_empty_grid")!);
  assert.equal(emptySpec.ok, true);
  if (!emptySpec.ok) return;
  const w = findEmptyGridWitnesses(emptySpec.ir, "copy64");
  assert.equal(w.length, 1);
  assert.equal(w[0].kind, "empty_grid");
  if (w[0].kind === "empty_grid") {
    assert.equal(w[0].axis, "x");
    assert.equal(w[0].count, 0);
  }

  const okSpec = specializeKernelIr(CASES_SRC, byCase.get("ok_copy64")!);
  assert.equal(okSpec.ok, true);
  if (okSpec.ok) assert.deepEqual(findEmptyGridWitnesses(okSpec.ir, "copy64"), []);
});

test("keeps only load-derived assumes (including scf.for/scf.if propagation) and strips sibling-block assumes with lexical scope", () => {
  const gather = stripNonLoadAssumes(CASES_SRC, "gather64");
  assert.equal(gather.removed, 0);
  assert.equal(gather.kept.length, 2, "both scalar.assume and index.assume on loaded value are kept");

  const copy = stripNonLoadAssumes(CASES_SRC, "copy64");
  assert.equal(copy.removed, 1);
  assert.deepEqual(copy.kept, []);

  // Sibling scf.if SSA reuse + scf.for iter_args / scf.if result load taint
  const ir = `kernel.def export("t") @t() {
  %c1 = index.constant 1 : index
  kernel.launch.config workgroups(%c1, %c1, %c1) workgroup_size(%c1, %c1, %c1) : index
} launch(%a: buffer) {
  %c0 = index.constant 0 : index
  %c4 = index.constant 4 : index
  %o0 = index.constant 0 : offset
  %v = buffer.view %a[%o0] : buffer -> view<4xi32>
  %gid = kernel.workitem.dispatch.id<x> : index
  %cond = index.cmp slt, %gid, %c4 : index
  scf.if %cond {
    %x = index.assume %gid [range(%gid, 0, 3)] : index
    %u = index.add %x, %c4 : index
    scf.yield
  }
  scf.if %cond {
    %x = index.constant 0 : index
    %w = index.add %x, %c4 : index
    scf.yield
  }
  %res = scf.for %i = [%c0 to %c4 step %c1] iter_args(%acc = %c0) -> index {
    %ld = view.load %v[%i] : view<4xi32> -> i32
    %idx = index.cast %ld : i32 to index
    scf.yield %idx : index
  }
  %ra = index.assume %res [range(%res, 0, 3)] : index
  kernel.return
}`;
  const tainted = findLoadDerivedSsa(ir);
  assert.ok(tainted.has("%res"), "scf.for yielded load result propagates to loop result");
  const stripped = stripNonLoadAssumes(ir, "t");
  assert.equal(stripped.removed, 1);
  assert.equal(stripped.kept.length, 1);
  assert.ok(stripped.ir.includes("%u = index.add %gid, %c4 : index"));
  assert.ok(stripped.ir.includes("%w = index.add %x, %c4 : index"));
});

test("checks static buffer extents in bytes, notes element-type diffs without refusing, and marks dynamic offsets unchecked", () => {
  const byCase = new Map(parseCheckCaseLaunches(CASES_SRC).map((l) => [l.caseName, l]));
  const check = (name: string) => {
    const l = byCase.get(name)!;
    const sp = specializeKernelIr(CASES_SRC, l);
    assert.equal(sp.ok, true);
    if (!sp.ok) throw new Error("unreachable");
    return checkLaunchBuffers(sp.ir, sp.bufferTensors, l.kernel);
  };

  assert.deepEqual(check("ok_table"), { witnesses: [], notes: [], unchecked: [] });

  const rowShort = check("bad_row_short");
  assert.equal(rowShort.witnesses.length, 1);
  assert.equal(rowShort.witnesses[0].kind, "buffer_size");
  if (rowShort.witnesses[0].kind === "buffer_size") {
    assert.equal(rowShort.witnesses[0].viewBytes, 768);
    assert.equal(rowShort.witnesses[0].tensorBytes, 756);
  }

  const twoCols = check("bad_two_cols_for_three");
  assert.equal(twoCols.witnesses[0]?.kind, "buffer_size");

  // Element type diff alone never refuses when bytes fit; recorded in notes
  const diffElemOk = check("ok_same_bytes_diff_elem");
  assert.deepEqual(diffElemOk.witnesses, []);
  assert.equal(diffElemOk.notes.length, 1);
  assert.match(diffElemOk.notes[0], /i32.*f32/);

  // Smaller element type that fails bytes check IS refused
  const diffElemSmall = check("bad_smaller_elem_bytes");
  assert.equal(diffElemSmall.witnesses[0]?.kind, "buffer_size");
  assert.equal(diffElemSmall.notes.length, 1);

  // Dynamic workgroup offset -> unchecked buffer (never proven)
  const dyn = check("unknown_dynamic_buffer_offset");
  assert.deepEqual(dyn.witnesses, []);
  assert.equal(dyn.unchecked.length, 1);
});

import type { RunOpts, Runner } from "../lib/exec.ts";
import {
  DEFAULT_LAUNCH_CHECK_MEMORY_MAX,
  DEFAULT_LAUNCH_CHECK_TIMEOUT_MS,
  checkFileLaunches,
  exitCodeForResults,
} from "../lib/rdna/launch.ts";

const argVal = (args: string[], p: string) => args.find((a) => a.startsWith(p))?.slice(p.length);

// Saved verbatim compiler diagnostics from hrx-loom 0.3.0 (never runs real compiler in unit tests).
const DIAG_TARGET_058 =
  "case.loom:10:3: error [TARGET/058]: target '__loom_target_context_0_0' export 'copy_wg' rejected 'index.assume' in '@copy_wg': workgroup.id x has selected topology range [0, 2] but the range assume requires [0, 1]";
const DIAG_TARGET_059 =
  "case.loom:8:3: error [TARGET/059]: target '__loom_target_context_0_0' export 'pick64' rejected 'index.assume' in '@pick64': predicate 'range' on 'pick_arg' requires range [0, 63] but known facts prove range [64, 64]";
const DIAG_SUBRANGE_024 =
  "case.loom:11:3: error [SUBRANGE/024] in export 'copy64': view.load footprint upper bound is not proven on view axis 0";

function makeSimRunner(opts?: { onCall?: (cmd: string, args: string[], runOpts?: RunOpts) => void }): Runner {
  return async (cmd, args, runOpts) => {
    opts?.onCall?.(cmd, args, runOpts);
    const outPath = argVal(args, "--output=");
    if (cmd === "loom-link") {
      fs.writeFileSync(outPath!, fs.readFileSync(args[0], "utf-8"));
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    }
    if (cmd === "loom-opt") {
      fs.writeFileSync(outPath!, fs.readFileSync(args[0], "utf-8"));
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    }
    if (cmd === "loom-compile") {
      const ir = fs.readFileSync(args[0], "utf-8");
      const root = argVal(args, "--root=")?.slice(1);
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

test("checkFileLaunches classifies all 16 synthetic cases and enforces 1-worker, memcap, timeout, and GPU-hiding env", async () => {
  let active = 0, maxActive = 0;
  const seenOpts: RunOpts[] = [];
  const baseRun = makeSimRunner({ onCall: (_c, _a, o) => { if (o) seenOpts.push(o); } });
  const run: Runner = async (cmd, args, o) => {
    active++;
    maxActive = Math.max(maxActive, active);
    try { return await baseRun(cmd, args, o); } finally { active--; }
  };

  const results = await checkFileLaunches(
    { sourcePath: CASES_PATH, env: { ROCR_VISIBLE_DEVICES: "0", HIP_VISIBLE_DEVICES: "0" } },
    run,
  );
  assert.equal(maxActive, 1, "strictly one worker");
  assert.equal(seenOpts[0].memoryMax, DEFAULT_LAUNCH_CHECK_MEMORY_MAX);
  assert.equal(seenOpts[0].timeoutMs, DEFAULT_LAUNCH_CHECK_TIMEOUT_MS);
  assert.equal(seenOpts[0].env?.ROCR_VISIBLE_DEVICES, "", "GPU hiding overrides caller env");
  assert.equal(seenOpts[0].env?.HIP_VISIBLE_DEVICES, "", "GPU hiding overrides caller env");

  const byCase = new Map(results.map((r) => [r.caseName, r]));
  assert.equal(byCase.get("ok_copy64")!.verdict, "proven");
  assert.equal(byCase.get("ok_copy_wg")!.verdict, "proven");
  assert.equal(byCase.get("ok_table")!.verdict, "proven");
  assert.equal(byCase.get("ok_pick64")!.verdict, "proven");
  assert.equal(byCase.get("ok_same_bytes_diff_elem")!.verdict, "proven");
  assert.equal(byCase.get("ok_same_bytes_diff_elem")!.notes.length, 1);

  const gather = byCase.get("ok_gather_buffer_assume")!;
  assert.equal(gather.verdict, "proven_except");
  assert.equal(gather.remainingAssumptions.length, 2);

  // Refusals: concrete violations only
  assert.equal(byCase.get("bad_one_group_too_many_wg")!.verdict, "refused");
  assert.equal(byCase.get("bad_one_group_too_many_wg")!.witnesses[0].kind, "assumed_range_violation");
  assert.equal(byCase.get("bad_empty_grid")!.verdict, "refused");
  assert.equal(byCase.get("bad_empty_grid")!.witnesses[0].kind, "empty_grid");
  assert.equal(byCase.get("bad_pick_above_range")!.verdict, "refused");
  assert.equal(byCase.get("bad_pick_above_range")!.witnesses[0].kind, "assumed_range_violation");
  assert.equal(byCase.get("bad_row_short")!.verdict, "refused");
  assert.equal(byCase.get("bad_two_cols_for_three")!.verdict, "refused");
  assert.equal(byCase.get("bad_smaller_elem_bytes")!.verdict, "refused");

  // Unknowns: non-provable SUBRANGE, dynamic buffer, external decl, param choice
  const dispatchBad = byCase.get("bad_one_group_too_many")!;
  assert.equal(dispatchBad.verdict, "unknown");
  assert.equal(dispatchBad.unknownReason, "not_provable");
  assert.match(dispatchBad.compilerLine ?? "", /SUBRANGE\/024/);
  assert.equal(byCase.get("unknown_dynamic_buffer_offset")!.verdict, "unknown");
  assert.equal(byCase.get("unknown_dynamic_buffer_offset")!.unknownReason, "unchecked_buffer");
  assert.equal(byCase.get("unknown_external_decl")!.verdict, "unknown");
  assert.equal(byCase.get("unknown_external_decl")!.unknownReason, "external_kernel");
  assert.equal(byCase.get("unknown_param_choice")!.verdict, "unknown");
  assert.equal(byCase.get("unknown_param_choice")!.unknownReason, "non_literal_arg");

  // Exit codes and --case filtering
  assert.equal(exitCodeForResults(results), 1);
  assert.equal(exitCodeForResults([byCase.get("ok_copy64")!, gather]), 0);
  assert.equal(exitCodeForResults([byCase.get("ok_copy64")!, dispatchBad]), 3);
  const onlyOne = await checkFileLaunches({ sourcePath: CASES_PATH, caseName: "ok_pick64" }, run);
  assert.equal(onlyOne.length, 1);
  assert.equal(onlyOne[0].verdict, "proven");
});

test("timeouts return unknown and authored target() omits --target flag", async () => {
  const seenArgs: string[][] = [];
  const timeoutRun: Runner = async (cmd, args) => {
    seenArgs.push([cmd, ...args]);
    const outPath = argVal(args, "--output=");
    if (cmd === "loom-link" || cmd === "loom-opt") {
      const ir = fs.readFileSync(args[0], "utf-8").replace('export("copy64")', 'target(@gfx) export("copy64")');
      fs.writeFileSync(outPath!, ir);
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    }
    return { code: null, stdout: "", stderr: "", timedOut: true };
  };
  const res = await checkFileLaunches({ sourcePath: CASES_PATH, caseName: "ok_copy64", timeoutMs: 50 }, timeoutRun);
  assert.equal(res[0].verdict, "unknown");
  assert.equal(res[0].unknownReason, "timed_out");
  const compileCall = seenArgs.find((c) => c[0] === "loom-compile")!;
  assert.ok(!compileCall.some((a) => a.startsWith("--target=")), "authored target() omits --target");
});

import * as path from "node:path";
import { tmp } from "./helpers.ts";

test("each refusal disappears and becomes proven when that one number is fixed", async () => {
  const dir = tmp("rdna-launch-fix-");
  const run = makeSimRunner();
  const fixes: Array<[string, string, string]> = [
    ["bad_one_group_too_many_wg", "value(3)", "value(2)"],
    ["bad_empty_grid", "value(0)", "value(2)"],
    ["bad_pick_above_range", "value(64)", "value(63)"],
    ["bad_row_short", "tensor<63x3xf32>", "tensor<64x3xf32>"],
    ["bad_two_cols_for_three", "tensor<64x2xf32>", "tensor<64x3xf32>"],
    ["bad_smaller_elem_bytes", "tensor<64xf16>", "tensor<128xf16>"],
  ];
  for (const [caseName, from, to] of fixes) {
    const start = CASES_SRC.indexOf(`check.case public @${caseName}`);
    const end = CASES_SRC.indexOf("check.return\n}", start) + "check.return\n}".length;
    const fixedCase = CASES_SRC.slice(start, end).replaceAll(from, to);
    const fixedFile = path.join(dir, `${caseName}.loom`);
    fs.writeFileSync(fixedFile, CASES_SRC.slice(0, start) + fixedCase + CASES_SRC.slice(end));
    const [before] = await checkFileLaunches({ sourcePath: CASES_PATH, caseName }, run);
    const [after] = await checkFileLaunches({ sourcePath: fixedFile, caseName }, run);
    assert.equal(before.verdict, "refused", `${caseName} must start refused`);
    assert.equal(after.verdict, "proven", `${caseName} must become proven after changing ${from} -> ${to}`);
  }
});

import { runLaunchCheckCli } from "../tools/rdna-launch-check.mjs";

test("rdna-launch-check CLI returns exit codes 0, 1, 2, 3 and supports --case and --json", async () => {
  const run = makeSimRunner();
  const usage = await runLaunchCheckCli([], run);
  assert.equal(usage.exitCode, 2);

  const ok = await runLaunchCheckCli([CASES_PATH, "--case", "ok_copy64", "--json"], run);
  assert.equal(ok.exitCode, 0);
  assert.equal(JSON.parse(ok.stdout)[0].verdict, "proven");

  const except = await runLaunchCheckCli([CASES_PATH, "--case", "ok_gather_buffer_assume"], run);
  assert.equal(except.exitCode, 0);
  assert.match(except.stdout, /PROVEN_EXCEPT/);

  const ref = await runLaunchCheckCli([CASES_PATH, "--case", "bad_row_short"], run);
  assert.equal(ref.exitCode, 1);
  assert.match(ref.stdout, /REFUSED.*buffer_size/);

  const unk = await runLaunchCheckCli([CASES_PATH, "--case", "unknown_dynamic_buffer_offset"], run);
  assert.equal(unk.exitCode, 3);
  assert.match(unk.stdout, /UNKNOWN.*unchecked_buffer/);
});

test("checkFileLaunches strips check.case blocks before loom-link so an unrelated broken check.case does not fail linking", async () => {
  const dir = tmp("rdna-launch-strip-");
  const badFile = path.join(dir, "mixed.loom");
  fs.writeFileSync(
    badFile,
    CASES_SRC + `\ncheck.case @unrelated_broken {\n  %x = check.generate.fill value(0) : tensor<1xi32>\n  check.expect.exact actual(%x) expected(%x) : tensor<1xi32>\n  check.return\n}\n`,
  );
  const baseRun = makeSimRunner();
  const run: Runner = async (cmd, args, opts) => {
    if (cmd === "loom-link" && fs.readFileSync(args[0], "utf-8").includes("check.expect.exact")) {
      return { code: 1, stdout: "", stderr: "error [PARSE/006]: unknown op 'check.expect.exact'", timedOut: false };
    }
    return baseRun(cmd, args, opts);
  };
  const [res] = await checkFileLaunches({ sourcePath: badFile, caseName: "ok_copy64" }, run);
  assert.equal(res.verdict, "proven");
});
