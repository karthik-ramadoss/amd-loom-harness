// Offline multi-target Loom build runner (lib/rdna/build.ts).
// Uses an injectable fake Runner and saved fixtures; never touches real compiler or GPU.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import type { RunOpts, Runner } from "../lib/exec.ts";
import {
  DEFAULT_OFFLINE_BUILD_MEMORY_MAX,
  DEFAULT_OFFLINE_BUILD_TIMEOUT_MS,
  buildOffline,
} from "../lib/rdna/build.ts";
import { fakeRunner, tmp } from "./helpers.ts";

const FIX1151 = fs.readFileSync(new URL("./fixtures/rdna/gfx1151-dyn-lds.report.json", import.meta.url), "utf-8");
const FIX1201 = fs.readFileSync(new URL("./fixtures/rdna/gfx1201-dyn-lds.report.json", import.meta.url), "utf-8");
const PROBE = new URL("./fixtures/rdna/probe.loom", import.meta.url).pathname;

const argVal = (args: string[], prefix: string) => args.find((a) => a.startsWith(prefix))?.slice(prefix.length);

test("builds one source for gfx1151 and gfx1201 sequentially with memory cap, timeout, hidden GPU env, and flags", async () => {
  const outDir = tmp("rdna-build-");
  let active = 0;
  let maxActive = 0;
  const calls: Array<{ cmd: string; args: string[]; opts?: RunOpts }> = [];
  const run: Runner = async (cmd, args, opts) => {
    active++;
    maxActive = Math.max(maxActive, active);
    calls.push({ cmd, args, opts });
    await Promise.resolve();
    const target = argVal(args, "--target=");
    const out = argVal(args, "--output=")!;
    const rep = argVal(args, "--compile-report-output=")!;
    const bytes = Buffer.from(`fake-hsaco-${target}`);
    fs.writeFileSync(out, bytes);
    fs.writeFileSync(rep, target === "amdgpu:gfx1151" ? FIX1151 : FIX1201);
    active--;
    return { code: 0, stdout: "", stderr: "", timedOut: false };
  };

  const flags = ["--config=tile=64", "--pipeline=default"];
  const res = await buildOffline(
    { sourcePath: PROBE, root: "probe_lds_dyn", targets: ["gfx1151", "amdgpu:gfx1201"], outDir, flags, toolchainVersion: "0.3.0" },
    run,
  );
  assert.equal(res.ok, true);
  assert.equal(maxActive, 1, "strictly one worker (never runs two compiles concurrently)");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].opts?.memoryMax, DEFAULT_OFFLINE_BUILD_MEMORY_MAX);
  assert.equal(calls[0].opts?.timeoutMs, DEFAULT_OFFLINE_BUILD_TIMEOUT_MS);
  assert.equal(calls[0].opts?.env?.ROCR_VISIBLE_DEVICES, "");
  assert.equal(calls[0].opts?.env?.HIP_VISIBLE_DEVICES, "");
  assert.ok(calls[0].args.includes("--root=@probe_lds_dyn"));
  assert.ok(calls[0].args.includes("--format=amdgpu-hsaco"));
  assert.ok(calls[0].args.includes("--compile-report=details"));
  assert.ok(calls[0].args.includes("--config=tile=64"));
  assert.ok(calls[0].args.includes("--pipeline=default"));

  assert.equal(res.results.length, 2);
  assert.equal(res.results[0].ok, true);
  assert.equal(res.results[1].ok, true);
  if (!res.results[0].ok || !res.results[1].ok) return;
  assert.equal(res.results[0].target, "gfx1151");
  assert.equal(res.results[1].target, "gfx1201");
  assert.deepEqual(res.results[0].flags, flags);
  assert.equal(res.results[0].artifactSha256, createHash("sha256").update("fake-hsaco-amdgpu:gfx1151").digest("hex"));
  assert.equal(res.results[0].evidence.ok, true);
  assert.equal(res.results[1].evidence.ok, true);
});

test("compile error returns the compiler's own message verbatim without dropping a sibling target", async () => {
  const outDir = tmp("rdna-build-err-");
  const diag = "probe.loom:29:3: error [AMDGPU/023]: fragment_memory.payload_layout is not satisfied\n  = help: Legalize before lowering";
  const fake = fakeRunner([
    [/--target=amdgpu:gfx1151/, (args) => {
      fs.writeFileSync(argVal(args, "--output=")!, "ok-bytes");
      fs.writeFileSync(argVal(args, "--compile-report-output=")!, FIX1151);
      return { code: 0 };
    }],
    [/--target=amdgpu:gfx1201/, () => ({ code: 1, stderr: diag })],
  ]);

  const res = await buildOffline(
    { sourcePath: PROBE, root: "@probe_lds_dyn", targets: ["gfx1151", "gfx1201"], outDir, memoryMax: "4G", timeoutMs: 5000 },
    fake.run,
  );
  assert.equal(res.ok, false);
  assert.equal(res.results[0].ok, true);
  assert.equal(res.results[1].ok, false);
  if (res.results[1].ok) return;
  assert.equal(res.results[1].status, "compile_error");
  assert.equal(res.results[1].exitCode, 1);
  assert.equal(res.results[1].compilerMessage, diag);
  assert.equal(fake.calls[0].opts?.memoryMax, "4G");
  assert.equal(fake.calls[0].opts?.timeoutMs, 5000);
});

test("timeout and format-check failure return explicit statuses and compiler messages", async () => {
  const outDir = tmp("rdna-build-to-");
  const timed = fakeRunner([[/loom-compile/, () => ({ code: null, timedOut: true, stderr: "killed after limit" })]]);
  const r1 = await buildOffline({ sourcePath: PROBE, root: "@probe_lds_dyn", targets: ["gfx1151"], outDir }, timed.run);
  assert.equal(r1.ok, false);
  assert.equal(r1.results[0].ok, false);
  if (!r1.results[0].ok) {
    assert.equal(r1.results[0].status, "timed_out");
    assert.match(r1.results[0].compilerMessage, /killed after limit/);
  }

  const badFmt = fakeRunner([[/loom-format/, () => ({ code: 1, stderr: "probe.loom:1:1: not canonical" })]]);
  const r2 = await buildOffline({ sourcePath: PROBE, root: "@probe_lds_dyn", targets: ["gfx1151"], outDir, checkFormat: true }, badFmt.run);
  assert.equal(r2.ok, false);
  assert.equal(badFmt.calls.length, 1, "must not run loom-compile after format failure");
  assert.equal(r2.formatCheck?.ok, false);
  assert.match(r2.formatCheck?.compilerMessage ?? "", /not canonical/);
  assert.equal(r2.results[0].ok, false);
  if (!r2.results[0].ok) assert.equal(r2.results[0].status, "format_error");
});

test("exit 0 with missing artifact, missing report, or unreadable schema version fails explicitly", async () => {
  const outDir = tmp("rdna-build-miss-");
  const noArt = fakeRunner([[/loom-compile/, (args) => {
    fs.writeFileSync(argVal(args, "--compile-report-output=")!, FIX1151);
    return { code: 0 };
  }]]);
  const r1 = await buildOffline({ sourcePath: PROBE, root: "@probe_lds_dyn", targets: ["gfx1151"], outDir: path.join(outDir, "a") }, noArt.run);
  assert.equal(r1.ok, false);
  if (!r1.results[0].ok) assert.equal(r1.results[0].status, "missing_artifact");

  const badVer = fakeRunner([[/loom-compile/, (args) => {
    fs.writeFileSync(argVal(args, "--output=")!, "bytes");
    fs.writeFileSync(argVal(args, "--compile-report-output=")!, JSON.stringify({ kind: "loom.compile_report", schema_version: 99 }));
    return { code: 0 };
  }]]);
  const r2 = await buildOffline({ sourcePath: PROBE, root: "@probe_lds_dyn", targets: ["gfx1151"], outDir: path.join(outDir, "b") }, badVer.run);
  assert.equal(r2.ok, false);
  assert.equal(r2.results[0].ok, true);
  if (r2.results[0].ok) {
    assert.equal(r2.results[0].evidence.ok, false);
    if (!r2.results[0].evidence.ok) assert.equal(r2.results[0].evidence.status, "cannot_read");
  }

  const noRep = fakeRunner([[/loom-compile/, (args) => (fs.writeFileSync(argVal(args, "--output=")!, "bytes"), { code: 0 })]]);
  const r3 = await buildOffline({ sourcePath: PROBE, root: "@probe_lds_dyn", targets: ["gfx1151"], outDir: path.join(outDir, "c") }, noRep.run);
  assert.equal(r3.ok, false);
  if (!r3.results[0].ok) assert.equal(r3.results[0].status, "missing_report");

  const badJson = fakeRunner([[/loom-compile/, (args) => {
    fs.writeFileSync(argVal(args, "--output=")!, "bytes");
    fs.writeFileSync(argVal(args, "--compile-report-output=")!, "{truncated");
    return { code: 0 };
  }]]);
  const r4 = await buildOffline({ sourcePath: PROBE, root: "@probe_lds_dyn", targets: ["gfx1151"], outDir: path.join(outDir, "d") }, badJson.run);
  assert.equal(r4.ok, false);
  if (!r4.results[0].ok) assert.equal(r4.results[0].status, "invalid_report_json");

  await assert.rejects(() => buildOffline({ sourcePath: PROBE, root: "@probe_lds_dyn", targets: [], outDir }), /at least one target/);
  await assert.rejects(() => buildOffline({ sourcePath: PROBE, root: "@probe_lds_dyn", targets: ["../escape"], outDir }), /invalid RDNA target/);
});
