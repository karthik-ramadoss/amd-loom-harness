// loom-pi kernel (lib/kernelreport.ts, lib/loomdiag.ts): one table from compile reports, the change against another version,
// what a kernel declares linked from the files beside it, and what does not compile as diagnostics with who has to act.
//
//   node --test test/kernelreport.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import type { Runner } from "../lib/exec.ts";
import { formatKernels, kernelReport, kernelsIn, librariesFor } from "../lib/kernelreport.ts";
import { classOfCode, formatDiagnostics, parseDiagnostics } from "../lib/loomdiag.ts";
import { tmp } from "./helpers.ts";

const WMMA = path.join(import.meta.dirname, "fixtures/rdna/gfx1201-wmma.report.json");

/** loom-compile as it behaves: `reports` by kernel, or what it prints when it refuses. */
const compiler = (reports: Record<string, object | string>): Runner => async (cmd, args) => {
  const opt = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
  const done = (code: number, stderr = "") => ({ code, stdout: "", stderr, timedOut: false }) as Awaited<ReturnType<Runner>>;
  if (cmd === "loom-link") fs.writeFileSync(opt("output")!, "linked");
  else {
    const r = reports[opt("root")!.slice(1)];
    if (typeof r === "string") return done(1, r);
    fs.writeFileSync(opt("output")!, "elf");
    fs.writeFileSync(opt("compile-report-output")!, JSON.stringify(r));
  }
  return done(0);
};

/** The probe's report with other numbers, as another version of the kernel would give. */
function report(kernel: string, o: { vgpr?: number; tier?: number; spills?: number | null; limit?: string } = {}) {
  const r = JSON.parse(fs.readFileSync(WMMA, "utf-8").replaceAll("probe_wmma_gfx1201", kernel));
  const row = r.entries.rows[0], v = r.residency_constraints.rows.find((x: any) => x.name === "amdgpu.vgpr");
  if (o.vgpr !== undefined) row.target_resources.vector.final.register_count = v.units = o.vgpr;
  if (o.tier !== undefined) {
    v.independent_tier = o.tier;
    row.target_resources.occupancy_percent = Math.floor((o.tier / 16) * 100);
  }
  if (o.limit) row.target_resources.limiting_resource = o.limit;
  if (o.spills === null) {
    delete row.allocation_spill_count;
    delete r.allocation;
  } else if (o.spills !== undefined) row.allocation_spill_count = o.spills;
  return r;
}

const kernel = (name: string, more = "") => `${more}kernel.def export("${name}") @${name}(%n: index) {\n}\n`;
function sources(files: Record<string, string>): (f: string) => string {
  const dir = tmp("kernel-");
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  return (f) => path.join(dir, f);
}

test("a report that is there is read as it is, without a compiler", async () => {
  const never: Runner = async () => assert.fail("nothing is to be run");
  const r = await kernelReport({ inputs: [WMMA] }, never);
  assert.deepEqual(r.rows.map((x) => [x.kernel, x.target, x.numbers!.vgpr, x.numbers!.instructions, x.numbers!.wmma, x.numbers!.ldsBytes, x.numbers!.spills]), [["probe_wmma_gfx1201", "gfx1201", 24, 23, 1, 512, 0]]);
  await assert.rejects(kernelReport({ inputs: [`${WMMA}@other`] }, never), /has no other; it has probe_wmma_gfx1201/);
});

test("every kernel of a file is compiled, and the change against the other version is in the table", async () => {
  const at = sources({ "new.loom": kernel("a") + kernel("b"), "old.loom": kernel("a") });
  const run: Runner = (cmd, args, o) => compiler(args[0] === at("new.loom") ? { a: report("a", { vgpr: 136, tier: 10, limit: "amdgpu.vgpr" }), b: report("b") } : { a: report("a", { vgpr: 120, tier: 12, spills: 2 }) })(cmd, args, o);
  const r = await kernelReport({ inputs: [at("new.loom")], vs: [at("old.loom")], targets: ["gfx1201"] }, run);
  const text = formatKernels(r, true);
  assert.match(text, /^a +gfx1201 +136 \(\+16\) .* 62 \(-13\) .* 0 \(-2\) /m);
  assert.match(text, /a: up to 144 VGPRs keep this occupancy, 120 or fewer give the next/);
  assert.match(text, /only here: b \(gfx1201\)/);
});

test("what the report does not say is unknown, in the table and as data, and never zero", async () => {
  const at = sources({ "k.loom": kernel("a") });
  const r = await kernelReport({ inputs: [at("k.loom")], targets: ["gfx1201"] }, compiler({ a: report("a", { spills: null }) }));
  assert.equal(r.rows[0].numbers!.spills, null);
  assert.match(formatKernels(r, false), /^a +gfx1201 .* \? +23 /m);
});

test("a change from an unknown number is unknown, and kernels of one name are compared in the order they were given", async () => {
  const at = sources({ "a/new.loom": kernel("k"), "b/new.loom": kernel("k"), "a/old.loom": kernel("k"), "b/old.loom": kernel("k") });
  const vgpr: Record<string, number> = { [at("a/new.loom")]: 48, [at("b/new.loom")]: 200, [at("a/old.loom")]: 24, [at("b/old.loom")]: 200 };
  const run: Runner = (cmd, args, o) => compiler({ k: report("k", { vgpr: vgpr[args[0]], spills: args[0].includes("old") ? null : 7 }) })(cmd, args, o);
  const text = formatKernels(await kernelReport({ inputs: [at("a/new.loom"), at("b/new.loom")], vs: [at("a/old.loom"), at("b/old.loom")], targets: ["gfx1201"] }, run), true);
  assert.match(text, /^k +gfx1201 +48 \(\+24\) .*7 \(was \?\).*\nk +gfx1201 +200 .*7 \(was \?\)/m);
  assert.doesNotMatch(text, /only (here|in the other)/);
});

test("both versions say which files they were linked with, and one that does not link is still the same kernel", async () => {
  const lib = "func.def public @helper(%x: f32) {\n}\n", decl = "func.decl @helper(%x: f32)\n";
  const at = sources({ "new/k.loom": kernel("a", decl), "new/lib.loom": lib, "old/k.loom": kernel("a", decl), "old/lib.loom": lib });
  const ask = (run: Runner) => kernelReport({ inputs: [at("new/k.loom")], vs: [at("old/k.loom")], targets: ["gfx1201"] }, run);
  const r = await ask(compiler({ a: report("a") }));
  assert.deepEqual([r.rows[0].linked, r.rows[0].base!.linked], [[at("new/lib.loom")], [at("old/lib.loom")]]);
  assert.match(formatKernels(r, true), /linked with lib\.loom in .*new\nthe other version is linked with lib\.loom in .*old/);
  const broken = await ask(async (cmd, args, o) => (cmd === "loom-link" && args[0].includes("/new/") ? { code: 1, stdout: "", stderr: "link failed", timedOut: false } as Awaited<ReturnType<Runner>> : compiler({ a: report("a") })(cmd, args, o)));
  assert.match(formatKernels(broken, true), /^a on gfx1201 \(the other version compiles\): link error\n  link failed/m);
  assert.doesNotMatch(formatKernels(broken, true), /only (here|in the other)/);
});

test("what a kernel declares is linked from the one file that defines it, and two definitions are not chosen between", () => {
  const decl = "global.rodata.decl @grid\nfunc.decl @helper(%x: f32)\nfunc.decl import(\"m\", \"f\") @outside(%x: f32)\n";
  const at = sources({
    "program/kernel/k.loom": kernel("a", decl),
    "program/kernel/tables.loom": "global.rodata.def public @grid = align(16) bytes(\"00\")\n",
    "program/shared/math.loom": "func.decl @deep(%x: f32)\nfunc.def public inline @helper(%x: f32) {\n}\n",
    "program/shared/one.loom": "func.def public @deep(%x: f32) {\n}\n",
    "program/shared/two.loom": "func.def public @deep(%x: f32) {\n}\nfunc.def @grid(%x: f32) {\n}\n",
  });
  const l = librariesFor(at("program/kernel/k.loom"));
  assert.deepEqual(l.files.map((f) => path.basename(f)), ["tables.loom", "math.loom"]);
  assert.deepEqual(l.missing, ["@deep (defined in one.loom and two.loom)"]);
  const given = librariesFor(at("program/kernel/k.loom"), [at("program/shared/two.loom")]);
  assert.deepEqual([given.files.map((f) => path.basename(f)), given.missing], [["two.loom", "tables.loom", "math.loom"], []]);
});

test("a kernel that does not compile does not stop the others, and says who has to act", async () => {
  const at = sources({ "k.loom": kernel("a") + kernel("b") + kernel("c") });
  const refuse = "k.loom:51:3: error [AMDGPU/023]: rejected 'vector.fragment.load': constraint 'fragment_memory.payload_layout' is not satisfied\n 51 |   %lv = vector.fragment.load<lhs> %sa[%c0]\n    |   ^^^\n    = help: Legalize, refine, or decompose the operation\n";
  const r = await kernelReport({ inputs: [at("k.loom")], targets: ["gfx1201"] }, compiler({ a: report("a"), b: refuse, c: refuse }));
  const text = formatKernels(r, false);
  assert.match(text, /^a +gfx1201 +24 /m);
  assert.match(text, /b on gfx1201, c on gfx1201: compile error\n  line 51: \[AMDGPU\/023\]/, "what fails alike is told once");
  assert.match(text, /unsupported: .*nothing about what the hardware can do \(to change: the form of the kernel, or the compiler\)/);
});

test("the compiler's diagnostics by class; an unknown domain stays unresolved", () => {
  assert.deepEqual(["PARSE/001", "SUBRANGE/026", "AMDGPU/023", "EXPECT/001", "COMPILE/REQUEST", "SYMBOL/002", "SYMBOL/007", "BACKEND/057", "TARGET/051", "TARGET/003", "XDNA/001"].map(classOfCode), ["invalid", "unproven", "unsupported", "mismatch", "request", "invalid", "request", "request", "limit", "unsupported", "unresolved"]);
  const ds = parseDiagnostics("error [COMPILE/REQUEST]: format 'hsaco' is not available in this binary\n\x1b[31msmall.loom:24:3: error [SUBRANGE/026] in export 'p': vector.store access byte end may reach 512, exceeding storage root byte extent 64\x1b[0m\nno diagnostic\n");
  assert.deepEqual(ds.map((d) => [d.code, d.cls, d.line, d.kernel]), [["COMPILE/REQUEST", "request", undefined, undefined], ["SUBRANGE/026", "unproven", 24, "p"]]);
});

test("a value that is missing because its own line is wrong is no error of its own", () => {
  const ds = parseDiagnostics("syn.loom:27:25: error [PARSE/003]: unexpected token '%v', expected ','\n 27 |   %sum = vector.addf %s %v : vector<4xf32>\n    |                         ^^\nsyn.loom:28:16: error [PARSE/001]: undefined SSA value '%sum'\n 28 |   vector.store %sum, %ov[%lane, %c0] : vector<4xf32>, view<32x4xf32>\n    |                ^^^^\nsyn.loom:30:3: error [PARSE/001]: undefined SSA value '%su'\n 30 |   %x = vector.negf %su : vector<4xf32>\n");
  assert.deepEqual(ds.map((d) => d.follows), [undefined, 27, undefined]);
  assert.match(formatDiagnostics(ds).join("\n"), /1 more only follow from these/);
});

test("the kernels of a source, exported or not, and not those it only declares or launches", () => {
  assert.deepEqual(kernelsIn(`${kernel("a")}  kernel.def @b.c() {\nkernel.decl @d\n  kernel.launch @e\n// kernel.def @f\n`), ["a", "b.c"]);
});
