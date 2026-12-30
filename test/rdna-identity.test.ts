// Content-based artifact, workload, and execution identity (lib/rdna/identity.ts).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { buildOffline } from "../lib/rdna/build.ts";
import { readCompileReport } from "../lib/rdna/evidence.ts";
import {
  NOT_APPLICABLE,
  UNKNOWN,
  buildExecutionKey,
  buildWorkloadKey,
  hashArtifactFile,
  hashBytes,
  keysMatch,
  launchFromEvidence,
  unknownPart,
  type ExecutionKeyInput,
  type WorkloadKeyInput,
} from "../lib/rdna/identity.ts";
import { fakeRunner, tmp } from "./helpers.ts";

const loadFix = (rel: string) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), "utf-8"));

function baseWorkload(): WorkloadKeyInput {
  return {
    model: "demo-7b",
    quant: "q4_k_m",
    root: "@probe_wmma_gfx1151",
    shape: [4, 16, 16],
    batch: 1,
    context: 4096,
    prefillChunk: 512,
    draftDepth: 0,
    acceptedTokenPolicy: "greedy",
    routeDigest: hashBytes("route-v1"),
    seedSet: [1234, 5678],
    cacheRegime: "cold",
    concurrentWorkload: "none",
    topology: "single-gpu",
    placement: "local",
    deviceIds: ["amdgpu:0"],
    powerState: "default",
    driver: "amdgpu-6.12",
    sdk: "0.3.0",
  };
}

function baseExec(overrides: Partial<ExecutionKeyInput> = {}): ExecutionKeyInput {
  return {
    artifacts: [{ target: "gfx1151", format: "amdgpu-hsaco", sha256: hashBytes("hsaco-v1") }],
    entryPoints: ["probe_wmma_gfx1151"],
    launch: { workgroupSize: [32, 1, 1], grid: [4, 1, 1], waveSize: 32 },
    bindings: [
      { name: "a", kind: "buffer", dtype: "f16", shape: [32, 8], alignmentBytes: 16, byteOffset: 0, byteLength: 512 },
      { name: "out", kind: "buffer", dtype: "f32", shape: [32], alignmentBytes: 16, byteOffset: 0, byteLength: 128 },
    ],
    toolchain: { sdkVersion: "0.3.0", target: "amdgpu:gfx1151", format: "amdgpu-hsaco", flags: ["--compile-report=details"] },
    workloadKey: NOT_APPLICABLE,
    hostProgramSha256: NOT_APPLICABLE,
    syncGraphDigest: NOT_APPLICABLE,
    resourceAllocation: NOT_APPLICABLE,
    alignmentClass: "16B",
    timingMethod: "hal-dispatch",
    harnessVersion: "0.1.0",
    ...overrides,
  };
}

test("byte-identical artifact under identical launch produces identical key", () => {
  const a = buildExecutionKey(baseExec());
  const b = buildExecutionKey(baseExec({
    bindings: [
      { byteLength: 512, byteOffset: 0, alignmentBytes: 16, shape: [32, 8], dtype: "f16", kind: "buffer", name: "a" },
      { byteLength: 128, byteOffset: 0, alignmentBytes: 16, shape: [32], dtype: "f32", kind: "buffer", name: "out" },
    ],
  }));
  assert.equal(a.status, "complete");
  assert.equal(b.status, "complete");
  assert.ok(a.key && a.key.length === 64);
  assert.equal(a.key, b.key);
  assert.equal(keysMatch(a, b), true);
  assert.deepEqual(a.unknownParts, []);
});

test("changing artifact, launch, entry point, binding, toolchain version, flags, host program, or workload changes the key", () => {
  const base = buildExecutionKey(baseExec());
  const variants: Array<[string, ExecutionKeyInput]> = [
    ["artifact bytes", baseExec({ artifacts: [{ target: "gfx1151", format: "amdgpu-hsaco", sha256: hashBytes("hsaco-v2") }] })],
    ["target", baseExec({ artifacts: [{ target: "gfx1201", format: "amdgpu-hsaco", sha256: hashBytes("hsaco-v1") }] })],
    ["entry point", baseExec({ entryPoints: ["probe_other"] })],
    ["workgroup size", baseExec({ launch: { workgroupSize: [64, 1, 1], grid: [4, 1, 1], waveSize: 32 } })],
    ["launch grid", baseExec({ launch: { workgroupSize: [32, 1, 1], grid: [8, 1, 1], waveSize: 32 } })],
    ["wave size", baseExec({ launch: { workgroupSize: [32, 1, 1], grid: [4, 1, 1], waveSize: 64 } })],
    ["binding alignment", baseExec({ bindings: [
      { name: "a", kind: "buffer", dtype: "f16", shape: [32, 8], alignmentBytes: 32, byteOffset: 0, byteLength: 512 },
      { name: "out", kind: "buffer", dtype: "f32", shape: [32], alignmentBytes: 16, byteOffset: 0, byteLength: 128 },
    ] })],
    ["binding scalar", baseExec({ bindings: [
      { name: "a", kind: "buffer", dtype: "f16", shape: [32, 8], alignmentBytes: 16, byteOffset: 0, byteLength: 512 },
      { name: "out", kind: "buffer", dtype: "f32", shape: [32], alignmentBytes: 16, byteOffset: 0, byteLength: 128 },
      { name: "n", kind: "scalar", scalarValue: 4 },
    ] })],
    ["toolchain version", baseExec({ toolchain: { sdkVersion: "0.3.1", target: "amdgpu:gfx1151", format: "amdgpu-hsaco", flags: ["--compile-report=details"] } })],
    ["compiler flags", baseExec({ toolchain: { sdkVersion: "0.3.0", target: "amdgpu:gfx1151", format: "amdgpu-hsaco", flags: ["--compile-report=details", "--config=tile=64"] } })],
    ["host program", baseExec({ hostProgramSha256: hashBytes("host-v2") })],
    ["workload key", baseExec({ workloadKey: buildWorkloadKey(baseWorkload()) })],
  ];

  const seen = new Set<string>([base.key!]);
  for (const [label, inp] of variants) {
    const k = buildExecutionKey(inp);
    assert.equal(k.status, "complete", `${label} should be complete`);
    assert.equal(keysMatch(base, k), false, `${label} must not match base`);
    assert.ok(!seen.has(k.key!), `${label} collided with another variant`);
    seen.add(k.key!);
  }
});

test("any unknown part marks the key incomplete, names the missing part, and never matches across runs", () => {
  const k1 = buildExecutionKey(baseExec({ launch: { workgroupSize: [32, 1, 1], grid: unknownPart("dynamic_grid"), waveSize: 32 } }));
  const k2 = buildExecutionKey(baseExec({ launch: { workgroupSize: [32, 1, 1], grid: unknownPart("dynamic_grid"), waveSize: 32 } }));
  assert.equal(k1.status, "incomplete");
  assert.equal(k1.key, null);
  assert.deepEqual(k1.unknownParts, ["launch.grid"]);
  assert.equal(keysMatch(k1, k2), false, "two incomplete keys must never match");
  assert.equal(keysMatch(k1, k1), false, "an incomplete key must never even match itself");

  const noSdk = buildExecutionKey(baseExec({ toolchain: { sdkVersion: UNKNOWN, target: "amdgpu:gfx1151", format: "amdgpu-hsaco", flags: [] } }));
  assert.equal(noSdk.status, "incomplete");
  assert.deepEqual(noSdk.unknownParts, ["toolchain.sdkVersion"]);

  const badWl = buildWorkloadKey({ ...baseWorkload(), powerState: undefined, driver: UNKNOWN });
  assert.equal(badWl.status, "incomplete");
  assert.equal(badWl.key, null);
  assert.deepEqual(badWl.unknownParts, ["driver", "powerState"]);
  assert.equal(keysMatch(badWl, badWl), false);

  const execWithBadWl = buildExecutionKey(baseExec({ workloadKey: badWl }));
  assert.equal(execWithBadWl.status, "incomplete");
  assert.equal(execWithBadWl.key, null);
  assert.deepEqual(execWithBadWl.unknownParts, ["workloadKey.driver", "workloadKey.powerState"]);
});

test("launchFromEvidence bridges static and dynamic-grid fixtures into complete vs incomplete keys", () => {
  const stat = readCompileReport(loadFix("./fixtures/rdna/gfx1151-wmma.report.json"));
  const dyn = readCompileReport(loadFix("./fixtures/rdna/gfx1151-dyn-lds.report.json"));
  assert.equal(stat.ok, true);
  assert.equal(dyn.ok, true);
  if (!stat.ok || !dyn.ok) return;

  const kStat = buildExecutionKey(baseExec({ launch: launchFromEvidence(stat.report) }));
  assert.equal(kStat.status, "complete");

  const kDyn = buildExecutionKey(baseExec({ launch: launchFromEvidence(dyn.report) }));
  assert.equal(kDyn.status, "incomplete");
  assert.deepEqual(kDyn.unknownParts, ["launch.grid"]);
  assert.equal(keysMatch(kDyn, kDyn), false);

  const kDynResolved = buildExecutionKey(baseExec({ launch: { ...launchFromEvidence(dyn.report), grid: [16, 1, 1] } }));
  assert.equal(kDynResolved.status, "complete");
  assert.equal(keysMatch(kStat, kDynResolved), false);

  // Dim3 from launchFromEvidence and 3-tuple launch geometry hash identically.
  const kTuple = buildExecutionKey(baseExec({ launch: { workgroupSize: [32, 1, 1], grid: [4, 1, 1], waveSize: 32 } }));
  assert.equal(keysMatch(kStat, kTuple), true);

  // Passing an execution key where a workload key is expected cannot silently complete.
  const wrongKind = buildExecutionKey(baseExec({ workloadKey: kStat }));
  assert.equal(wrongKind.status, "incomplete");
  assert.deepEqual(wrongKind.unknownParts, ["workloadKey"]);
  assert.equal(keysMatch(wrongKind, wrongKind), false);
});

test("distinct sources yielding byte-identical HSACOs compose through buildOffline to the same execution key", async () => {
  const dir = tmp("rdna-id-");
  try {
    const srcA = path.join(dir, "a.loom");
    const srcB = path.join(dir, "b.loom");
    fs.writeFileSync(srcA, "// comment A\nkernel.def @probe_wmma_gfx1151 {}\n");
    fs.writeFileSync(srcB, "// comment B\nkernel.def @probe_wmma_gfx1151 {}\n");
    const wmmaReport = fs.readFileSync(new URL("./fixtures/rdna/gfx1151-wmma.report.json", import.meta.url), "utf-8");
    const hsacoBytes = Buffer.from("identical-hsaco-payload-v1");

    const mkRun = () =>
      fakeRunner([
        [
          /^loom-compile\b/,
          (args) => {
            const out = args.find((a) => a.startsWith("--output="))!.slice("--output=".length);
            const rep = args.find((a) => a.startsWith("--compile-report-output="))!.slice("--compile-report-output=".length);
            fs.writeFileSync(out, hsacoBytes);
            fs.writeFileSync(rep, wmmaReport);
            return { code: 0, stdout: "", stderr: "" };
          },
        ],
      ]).run;

    const [resA, resB, resFlag] = await Promise.all([
      buildOffline({ sourcePath: srcA, root: "@probe_wmma_gfx1151", targets: ["gfx1151"], outDir: path.join(dir, "outA"), toolchainVersion: "0.3.0" }, mkRun()),
      buildOffline({ sourcePath: srcB, root: "@probe_wmma_gfx1151", targets: ["gfx1151"], outDir: path.join(dir, "outB"), toolchainVersion: "0.3.0" }, mkRun()),
      buildOffline({ sourcePath: srcA, root: "@probe_wmma_gfx1151", targets: ["gfx1151"], outDir: path.join(dir, "outC"), flags: ["--opt=1"], toolchainVersion: "0.3.0" }, mkRun()),
    ]);
    assert.notEqual(resA.sourceSha256, resB.sourceSha256);

    const keyOf = (res: typeof resA) => {
      const t = res.results[0];
      assert.equal(t.ok, true);
      if (!t.ok || !t.evidence.ok) throw new Error("expected build + report success");
      assert.equal(hashArtifactFile(t.artifactPath), t.artifactSha256);
      return buildExecutionKey(baseExec({
        artifacts: [{ target: t.target, format: "amdgpu-hsaco", sha256: t.artifactSha256 }],
        entryPoints: [t.root],
        launch: launchFromEvidence(t.evidence.report),
        toolchain: { sdkVersion: t.toolchainVersion, target: t.targetFlag, format: "amdgpu-hsaco", flags: t.flags },
      }));
    };

    const kA = keyOf(resA);
    const kB = keyOf(resB);
    const kFlag = keyOf(resFlag);
    assert.equal(keysMatch(kA, kB), true, "distinct sources with identical HSACO + launch + flags must share execution key");
    assert.equal(keysMatch(kA, kFlag), false, "different compiler flags must yield a distinct execution key even for identical HSACO");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("omitted execution-key parts yield incomplete keys while explicit not_applicable completes; comparisonProtocol stays optional", () => {
  const full = (): ExecutionKeyInput => ({
    ...baseExec(),
    workloadKey: buildWorkloadKey(baseWorkload()),
    hostProgramSha256: hashBytes("host-v1"),
    syncGraphDigest: hashBytes("sync-v1"),
    resourceAllocation: { ringBytes: 4096 },
    alignmentClass: "16B",
    timingMethod: "hal-dispatch",
    harnessVersion: "0.1.0",
  });

  const complete = buildExecutionKey(full());
  assert.equal(complete.status, "complete");

  const requiredFields = [
    "workloadKey",
    "hostProgramSha256",
    "syncGraphDigest",
    "resourceAllocation",
    "alignmentClass",
    "timingMethod",
    "harnessVersion",
  ] as const;
  for (const field of requiredFields) {
    const omitted = full();
    delete (omitted as Record<string, unknown>)[field];
    const k1 = buildExecutionKey(omitted);
    const k2 = buildExecutionKey(omitted);
    assert.equal(k1.status, "incomplete", `omitting ${field} must mark key incomplete`);
    assert.equal(k1.key, null);
    assert.ok(k1.unknownParts.includes(field), `unknownParts should name ${field}, got ${k1.unknownParts}`);
    assert.equal(keysMatch(k1, k2), false, `two runs omitting ${field} must never match`);
  }

  // Explicit NOT_APPLICABLE completes and hashes differently from a real value.
  const naHost = buildExecutionKey({ ...full(), hostProgramSha256: NOT_APPLICABLE });
  assert.equal(naHost.status, "complete");
  assert.equal(keysMatch(complete, naHost), false);
  const naWlAndRes = buildExecutionKey({ ...full(), workloadKey: NOT_APPLICABLE, resourceAllocation: NOT_APPLICABLE });
  assert.equal(naWlAndRes.status, "complete");
  assert.equal(keysMatch(complete, naWlAndRes), false);

  // comparisonProtocol may stay omitted, but if explicitly supplied with an unknown part it fails.
  const withProto = buildExecutionKey({ ...full(), comparisonProtocol: { pairs: 4 } });
  assert.equal(withProto.status, "complete");
  assert.equal(keysMatch(complete, withProto), false);
  const badProto = buildExecutionKey({ ...full(), comparisonProtocol: { pairs: UNKNOWN } });
  assert.equal(badProto.status, "incomplete");
  assert.deepEqual(badProto.unknownParts, ["comparisonProtocol.pairs"]);
});

test("nested unknowns, nulls, and undefined array entries are caught by path and never match", () => {
  const w1 = buildWorkloadKey({ ...baseWorkload(), shape: { seq: UNKNOWN as unknown as number } });
  const w2 = buildWorkloadKey({ ...baseWorkload(), shape: { seq: UNKNOWN as unknown as number } });
  assert.equal(w1.status, "incomplete");
  assert.deepEqual(w1.unknownParts, ["shape.seq"]);
  assert.equal(keysMatch(w1, w2), false);

  const wArr = buildWorkloadKey({ ...baseWorkload(), seedSet: [1234, undefined as unknown as number] });
  assert.equal(wArr.status, "incomplete");
  assert.deepEqual(wArr.unknownParts, ["seedSet[1]"]);

  const full: ExecutionKeyInput = {
    ...baseExec(),
    workloadKey: buildWorkloadKey(baseWorkload()),
    hostProgramSha256: hashBytes("host-v1"),
    syncGraphDigest: hashBytes("sync-v1"),
    resourceAllocation: { ring: UNKNOWN, slots: [1, undefined, null] },
    alignmentClass: "16B",
    timingMethod: "hal-dispatch",
    harnessVersion: "0.1.0",
  };
  const e1 = buildExecutionKey(full);
  const e2 = buildExecutionKey(full);
  assert.equal(e1.status, "incomplete");
  assert.deepEqual(e1.unknownParts, [
    "resourceAllocation.ring",
    "resourceAllocation.slots[1]",
    "resourceAllocation.slots[2]",
  ]);
  assert.equal(keysMatch(e1, e2), false);
});

test("buffer and scalar bindings require their semantic fields to be known", () => {
  const baseFull = (bindings: ExecutionKeyInput["bindings"]): ExecutionKeyInput => ({
    ...baseExec({ bindings }),
    workloadKey: buildWorkloadKey(baseWorkload()),
    hostProgramSha256: hashBytes("host-v1"),
    syncGraphDigest: hashBytes("sync-v1"),
    resourceAllocation: { ringBytes: 4096 },
    alignmentClass: "16B",
    timingMethod: "hal-dispatch",
    harnessVersion: "0.1.0",
  });

  const bufCases: Array<[string, Record<string, unknown>, string]> = [
    ["missing dtype", { kind: "buffer", shape: [32], alignmentBytes: 16, byteOffset: 0 }, "bindings[0].dtype"],
    ["missing shape", { kind: "buffer", dtype: "f16", alignmentBytes: 16, byteOffset: 0 }, "bindings[0].shape"],
    ["missing alignmentBytes", { kind: "buffer", dtype: "f16", shape: [32], byteOffset: 0 }, "bindings[0].alignmentBytes"],
    ["missing byteOffset", { kind: "buffer", dtype: "f16", shape: [32], alignmentBytes: 16 }, "bindings[0].byteOffset"],
    ["unknown in shape", { kind: "buffer", dtype: "f16", shape: [32, UNKNOWN], alignmentBytes: 16, byteOffset: 0 }, "bindings[0].shape[1]"],
  ];
  for (const [label, b, expectedPath] of bufCases) {
    const k = buildExecutionKey(baseFull([b as never]));
    assert.equal(k.status, "incomplete", `${label} must be incomplete`);
    assert.ok(k.unknownParts.includes(expectedPath), `${label}: expected ${expectedPath} in ${k.unknownParts}`);
  }

  const badScalar = buildExecutionKey(baseFull([{ kind: "scalar", name: "n" }]));
  assert.equal(badScalar.status, "incomplete");
  assert.deepEqual(badScalar.unknownParts, ["bindings[0].scalarValue"]);

  // Zero and false are valid known scalar values (never confused with missing).
  const okScalars = buildExecutionKey(baseFull([
    { kind: "scalar", name: "n", scalarValue: 0 },
    { kind: "scalar", name: "flag", scalarValue: false },
  ]));
  assert.equal(okScalars.status, "complete");

  // Unknown binding kind (neither buffer nor scalar) cannot yield a complete key.
  const unknownKind1 = buildExecutionKey(baseFull([{ kind: "texture", name: "t" }]));
  const unknownKind2 = buildExecutionKey(baseFull([{ kind: "texture", name: "t" }]));
  assert.equal(unknownKind1.status, "incomplete");
  assert.equal(unknownKind1.key, null);
  assert.deepEqual(unknownKind1.unknownParts, ["bindings[0].kind"]);
  assert.equal(keysMatch(unknownKind1, unknownKind2), false);
});
