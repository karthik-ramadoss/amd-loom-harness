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
