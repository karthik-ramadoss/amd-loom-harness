// Pure unit tests for R4 lib/rdna/decide.ts: repeat (R3 executionKey), repeat_command fallback,
// pre-run roof/opportunity bounds, 6-key reopening (champion, sdk, split, cacheRegime,
// acceptancePolicy, target), closed doors, family_review, multi-rule fired[], and missing -> unknown.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/rdna-decide.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClosedDoor } from "../lib/closeddoors.ts";
import type { Opportunity } from "../lib/opportunity.ts";
import {
  NOT_APPLICABLE,
  UNKNOWN,
  buildExecutionKey,
  buildWorkloadKey,
  hashBytes,
  type ExecutionKeyInput,
  type WorkloadKeyInput,
} from "../lib/rdna/identity.ts";
import {
  commandRepeatKey,
  decide,
  type DecideKnown,
  type DecideProposal,
  type MeasureConditions,
} from "../lib/rdna/decide.ts";

const NOW = Date.parse("2026-12-26T12:00:00.000Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

const BASE_CONDS: MeasureConditions = {
  champion: "champ-1",
  sdk: "0.3.0",
  split: "igpu:16+dgpu:16",
  cacheRegime: "cold",
  acceptancePolicy: "token-wise",
  target: "dualbox:igpu+dgpu",
};

function makeWorkload(over: Partial<WorkloadKeyInput> = {}) {
  return buildWorkloadKey({
    model: "m-test",
    quant: "q4_k",
    root: "@k_moe_down",
    shape: [1, 4096],
    batch: 1,
    context: 8192,
    prefillChunk: 512,
    draftDepth: 4,
    acceptedTokenPolicy: "token-wise",
    routeDigest: "route-abc",
    seedSet: [42],
    cacheRegime: "cold",
    concurrentWorkload: "none",
    topology: "dual",
    placement: "igpu:16+dgpu:16",
    deviceIds: ["igpu", "dgpu"],
    powerState: "default",
    driver: "amdgpu-6.12",
    sdk: "0.3.0",
    ...over,
  });
}

function makeExecKey(over: Partial<ExecutionKeyInput> = {}) {
  return buildExecutionKey({
    artifacts: [{ target: "gfx1201", sha256: hashBytes("hsaco-bytes-v1"), format: "hsaco" }],
    entryPoints: ["@k_moe_down"],
    launch: { workgroupSize: [256, 1, 1], grid: [128, 1, 1], waveSize: 32 },
    bindings: [
      { name: "out", kind: "buffer", dtype: "f16", shape: [1, 4096], alignmentBytes: 16, byteOffset: 0 },
      { name: "scale", kind: "scalar", scalarValue: 1 },
    ],
    toolchain: { sdkVersion: "0.3.0", target: "gfx1201", format: "hsaco", flags: ["-O2"] },
    workloadKey: makeWorkload(),
    hostProgramSha256: hashBytes("host-v1"),
    syncGraphDigest: hashBytes("sync-v1"),
    resourceAllocation: NOT_APPLICABLE,
    alignmentClass: "16B",
    timingMethod: "hal-ts",
    harnessVersion: "1.0.0",
    ...over,
  });
}

function clearKnown(over: Partial<DecideKnown> = {}): DecideKnown {
  return {
    priorRuns: [],
    bound: { id: "ceil-1", roofPctBefore: 65, roofFrom: "ceiling note ceil-1", conditions: { ...BASE_CONDS } },
    bars: { roofHeadroomPct: 15, e2eBoundPct: 1, familyRejects: 3, familyWindowH: 24 },
    concludedLevers: [],
    doors: [],
    workspace: "ws-a",
    ...over,
  };
}

function clearProposal(over: Partial<DecideProposal> = {}): DecideProposal {
  return {
    runId: "r-new",
    cmd: "bash bench.sh",
    executionKey: makeExecKey(),
    lever: "@k_moe_down tile-v2",
    leverClass: "kernel",
    target: "moe_down",
    text: "adjust prefetch on @k_moe_down",
    kernels: ["k_moe_down"],
    targetSet: ["dualbox:igpu", "dualbox:dgpu"],
    conditions: { ...BASE_CONDS },
    ...over,
  };
}

test("repeat: byte-identical complete execution key matches running or succeeded, not failed/cancelled", () => {
  const key = makeExecKey();
  const running = decide(
    clearProposal({ executionKey: key }),
    clearKnown({ priorRuns: [{ runId: "r-prev-run", status: "running", executionKey: key }] }),
    NOW,
  );
  assert.equal(running.decision, "repeat");
  assert.deepEqual(running.fired.map((f) => f.rule), ["repeat"]);
  assert.deepEqual(running.evidenceIds, ["r-prev-run"]);

  const succeeded = decide(
    clearProposal({ executionKey: key }),
    clearKnown({ priorRuns: [{ runId: "r-prev-ok", status: "succeeded", executionKey: key }] }),
    NOW,
  );
  assert.equal(succeeded.decision, "repeat");
  assert.deepEqual(succeeded.evidenceIds, ["r-prev-ok"]);

  const failed = decide(
    clearProposal({ executionKey: key }),
    clearKnown({
      priorRuns: [
        { runId: "r-fail", status: "failed", executionKey: key },
        { runId: "r-canc", status: "cancelled", executionKey: key },
      ],
    }),
    NOW,
  );
  assert.equal(failed.decision, "allow");
  assert.deepEqual(failed.fired, []);
});

test("repeat: same artifact under another launch, binding, toolchain, or workload is NOT a repeat", () => {
  const baseKey = makeExecKey();
  const known = clearKnown({ priorRuns: [{ runId: "r-base", status: "succeeded", executionKey: baseKey }] });

  const diffLaunch = makeExecKey({ launch: { workgroupSize: [128, 1, 1], grid: [256, 1, 1], waveSize: 32 } });
  assert.equal(decide(clearProposal({ executionKey: diffLaunch }), known, NOW).decision, "allow");

  const diffBinding = makeExecKey({
    bindings: [
      { name: "out", kind: "buffer", dtype: "bf16", shape: [1, 4096], alignmentBytes: 16, byteOffset: 0 },
      { name: "scale", kind: "scalar", scalarValue: 1 },
    ],
  });
  assert.equal(decide(clearProposal({ executionKey: diffBinding }), known, NOW).decision, "allow");

  const diffToolchain = makeExecKey({
    toolchain: { sdkVersion: "0.3.1", target: "gfx1201", format: "hsaco", flags: ["-O2"] },
  });
  assert.equal(decide(clearProposal({ executionKey: diffToolchain }), known, NOW).decision, "allow");

  const diffWorkload = makeExecKey({ workloadKey: makeWorkload({ batch: 4 }) });
  assert.equal(decide(clearProposal({ executionKey: diffWorkload }), known, NOW).decision, "allow");
});

test("repeat: incomplete executionKey never matches and never falls back to repeat_command", () => {
  const inc = makeExecKey({ launch: { workgroupSize: [256, 1, 1], grid: UNKNOWN, waveSize: 32 } });
  assert.equal(inc.status, "incomplete");
  const ck = commandRepeatKey("bash bench.sh", { "bench.sh": hashBytes("echo hi") }, ["dualbox:igpu"]);
  const res = decide(
    clearProposal({ executionKey: inc, commandKey: ck }),
    clearKnown({ priorRuns: [{ runId: "r-inc", status: "succeeded", executionKey: inc, commandKey: ck }] }),
    NOW,
  );
  assert.equal(res.decision, "unknown");
  assert.deepEqual(res.fired, []);
  assert.ok(res.reasons.some((r) => r.includes("launch.grid")), `expected missing launch.grid, got: ${res.reasons}`);
});

test("repeat_command: same command + script bytes + targetSet matches; edited script, other target, or unreadable script does not", () => {
  const h1 = hashBytes("echo v1\n");
  const h2 = hashBytes("echo v2\n");
  const k1 = commandRepeatKey("bash   bench.sh --fast", { "bench.sh": h1 }, ["dualbox:igpu"]);
  const kSame = commandRepeatKey("bash bench.sh --fast", { "bench.sh": h1 }, ["dualbox:igpu"]);
  const kEdited = commandRepeatKey("bash bench.sh --fast", { "bench.sh": h2 }, ["dualbox:igpu"]);
  const kOtherDev = commandRepeatKey("bash bench.sh --fast", { "bench.sh": h1 }, ["dualbox:dgpu"]);
  const kMissing = commandRepeatKey("bash bench.sh --fast", { "bench.sh": null }, ["dualbox:igpu"]);

  assert.ok(k1);
  assert.equal(k1, kSame);
  assert.notEqual(k1, kEdited);
  assert.notEqual(k1, kOtherDev);
  assert.equal(kMissing, null);

  const known = clearKnown({ priorRuns: [{ runId: "r-cmd-1", status: "succeeded", commandKey: k1 }] });

  const hit = decide(clearProposal({ executionKey: undefined, commandKey: kSame }), known, NOW);
  assert.equal(hit.decision, "repeat_command");
  assert.deepEqual(hit.evidenceIds, ["r-cmd-1"]);

  const edited = decide(clearProposal({ executionKey: undefined, commandKey: kEdited }), known, NOW);
  assert.equal(edited.decision, "allow");

  const otherDev = decide(clearProposal({ executionKey: undefined, commandKey: kOtherDev }), known, NOW);
  assert.equal(otherDev.decision, "allow");

  const unreadable = decide(
    clearProposal({ executionKey: undefined, commandKey: kMissing, unreadableScripts: ["bench.sh"] }),
    known,
    NOW,
  );
  assert.equal(unreadable.decision, "unknown");
  assert.ok(unreadable.reasons.some((r) => r.includes("bench.sh")));
});

test("bound: fires on pre-run roof headroom < bar and on opportunity boundFor < bar when all 6 conditions hold", () => {
  const roofHit = decide(
    clearProposal(),
    clearKnown({ bound: { id: "ceil-92", roofPctBefore: 92, roofFrom: "ceiling note ceil-92", conditions: { ...BASE_CONDS } } }),
    NOW,
  );
  assert.equal(roofHit.decision, "bound");
  assert.deepEqual(roofHit.evidenceIds, ["ceil-92"]);
  assert.ok(roofHit.assumptions.some((a) => a.includes("split=")));
  assert.ok(roofHit.reopenWhen.some((w) => w.includes("cacheRegime")));

  const opps: Opportunity[] = [{ lever: "kernel", target: "moe_down", metric: "dec_tps", boundPct: 0.6, why: "small share" }];
  const oppHit = decide(
    clearProposal({ leverClass: "kernel", target: "moe_down" }),
    clearKnown({ bound: { id: "prof-1", opportunities: opps, conditions: { ...BASE_CONDS } } }),
    NOW,
  );
  assert.equal(oppHit.decision, "bound");
  assert.deepEqual(oppHit.evidenceIds, ["prof-1"]);
});

test("bound reopening: dropped when split changes", () => {
  const res = decide(
    clearProposal({ conditions: { ...BASE_CONDS, split: "igpu:12+dgpu:20" } }),
    clearKnown({ bound: { id: "ceil-95", roofPctBefore: 95, conditions: { ...BASE_CONDS } } }),
    NOW,
  );
  assert.equal(res.decision, "unknown");
  assert.deepEqual(res.fired, []);
  assert.ok(res.reasons.some((r) => r.includes("split") && r.includes("igpu:16+dgpu:16") && r.includes("igpu:12+dgpu:20")), String(res.reasons));
});

test("bound reopening: dropped when cacheRegime changes", () => {
  const res = decide(
    clearProposal({ conditions: { ...BASE_CONDS, cacheRegime: "resident" } }),
    clearKnown({ bound: { id: "ceil-95", roofPctBefore: 95, conditions: { ...BASE_CONDS } } }),
    NOW,
  );
  assert.equal(res.decision, "unknown");
  assert.deepEqual(res.fired, []);
  assert.ok(res.reasons.some((r) => r.includes("cacheRegime") && r.includes("cold") && r.includes("resident")), String(res.reasons));
});

test("bound reopening: dropped when acceptancePolicy changes", () => {
  const res = decide(
    clearProposal({ conditions: { ...BASE_CONDS, acceptancePolicy: "block-verify" } }),
    clearKnown({ bound: { id: "ceil-95", roofPctBefore: 95, conditions: { ...BASE_CONDS } } }),
    NOW,
  );
  assert.equal(res.decision, "unknown");
  assert.deepEqual(res.fired, []);
  assert.ok(res.reasons.some((r) => r.includes("acceptancePolicy") && r.includes("token-wise") && r.includes("block-verify")), String(res.reasons));
});

test("bound reopening: dropped when champion, sdk, or target changes, or when any condition key is missing (naming every missing key)", () => {
  for (const [k, v] of [["champion", "champ-2"], ["sdk", "0.4.0"], ["target", "gfx1201"]] as const) {
    const res = decide(
      clearProposal({ conditions: { ...BASE_CONDS, [k]: v } }),
      clearKnown({ bound: { id: "ceil-95", roofPctBefore: 95, conditions: { ...BASE_CONDS } } }),
      NOW,
    );
    assert.equal(res.decision, "unknown");
    assert.ok(res.reasons.some((r) => r.includes(k)), `expected ${k} in ${res.reasons}`);
  }

  const missingKeys = decide(
    clearProposal({ conditions: { champion: "champ-1", sdk: "0.3.0", target: "dualbox:igpu+dgpu" } }),
    clearKnown({ bound: { id: "ceil-95", roofPctBefore: 95, conditions: { champion: "champ-1", target: "dualbox:igpu+dgpu" } } }),
    NOW,
  );
  assert.equal(missingKeys.decision, "unknown");
  for (const k of ["sdk", "split", "cacheRegime", "acceptancePolicy"]) {
    assert.ok(missingKeys.reasons.some((r) => r.includes(k)), `expected missing key ${k} named in ${missingKeys.reasons}`);
  }
});

test("closed_door: active matching door fires; reopened by reopenReason or 6-key condition change is dropped", () => {
  const door: ClosedDoor = {
    ts: hoursAgo(10),
    workspace: "ws-a",
    trial: "t12",
    lever: "k_moe_down split_k tile_m16",
    knobs: { MOE_TILE: "16" },
    kernels: ["k_moe_down"],
    newKernels: [],
    families: ["moe-experts"],
    outcome: "rejected",
    result: "-1.8% dec_tps",
    held: { sdk: "0.3.0", env: { MOE_TILE: "32" } },
  };
  const prop = clearProposal({ knobs: { MOE_TILE: "16" }, kernels: ["k_moe_down"], lever: "@k_moe_down split_k tile_m16" });

  const active = decide(
    prop,
    clearKnown({ doors: [{ door, conditions: { ...BASE_CONDS } }], heldNow: { sdk: "0.3.0", env: { MOE_TILE: "32" } } }),
    NOW,
  );
  assert.equal(active.decision, "closed_door");
  assert.deepEqual(active.evidenceIds, ["t12"]);

  const reopenedKnob = decide(
    prop,
    clearKnown({ doors: [{ door, conditions: { ...BASE_CONDS } }], heldNow: { sdk: "0.3.0", env: { MOE_TILE: "64" } } }),
    NOW,
  );
  assert.equal(reopenedKnob.decision, "allow");
  assert.ok(reopenedKnob.reasons.some((r) => r.includes("MOE_TILE")));

  const reopenedCache = decide(
    clearProposal({ ...prop, conditions: { ...BASE_CONDS, cacheRegime: "resident" } }),
    clearKnown({
      bound: { id: "ceil-ok", roofPctBefore: 60, conditions: { ...BASE_CONDS, cacheRegime: "resident" } },
      doors: [{ door, conditions: { ...BASE_CONDS } }],
      heldNow: { sdk: "0.3.0", env: { MOE_TILE: "32" } },
    }),
    NOW,
  );
  assert.equal(reopenedCache.decision, "allow");
  assert.ok(reopenedCache.reasons.some((r) => r.includes("cacheRegime")));
});

test("family_review: 3 rejects in 24h without intervening keep fires; keep resets; >24h and future entries ignored", () => {
  const mk = (id: string, h: number, outcome: "kept" | "rejected") => ({
    id,
    ts: hoursAgo(h),
    lever: `@k_moe_down variant ${id}`,
    outcome,
  });

  const hit = decide(
    clearProposal(),
    clearKnown({ concludedLevers: [mk("e1", 20, "rejected"), mk("e2", 10, "rejected"), mk("e3", 2, "rejected")] }),
    NOW,
  );
  assert.equal(hit.decision, "family_review");
  assert.deepEqual(hit.evidenceIds, ["e3", "e2", "e1"]);

  const resetByKeep = decide(
    clearProposal(),
    clearKnown({
      concludedLevers: [mk("e1", 20, "rejected"), mk("e2", 12, "kept"), mk("e3", 6, "rejected"), mk("e4", 2, "rejected")],
    }),
    NOW,
  );
  assert.equal(resetByKeep.decision, "allow");

  const staleAndFuture = decide(
    clearProposal(),
    clearKnown({
      concludedLevers: [
        mk("e-old", 30, "rejected"),
        mk("e2", 6, "rejected"),
        mk("e3", 2, "rejected"),
        mk("e-future", -2, "rejected"),
      ],
    }),
    NOW,
  );
  assert.equal(staleAndFuture.decision, "allow");

  // job_start carries only a plain lever name (no @kernel text), while concluded notes stored [@kernel, lever:prefix].
  const plainJobStart = decide(
    clearProposal({ lever: "dspark5-optb-v4-gate", text: undefined }),
    clearKnown({
      concludedLevers: [
        { id: "n1", ts: hoursAgo(12), lever: "dspark5-optb-v1", family: ["@k_draft_scan", "lever:dspark5_optb"], outcome: "rejected" },
        { id: "n2", ts: hoursAgo(8), lever: "dspark5-optb-v2", family: ["@k_draft_scan", "lever:dspark5_optb"], outcome: "rejected" },
        { id: "n3", ts: hoursAgo(2), lever: "dspark5-optb-v3", family: ["@k_draft_scan", "lever:dspark5_optb"], outcome: "rejected" },
      ],
    }),
    NOW,
  );
  assert.equal(plainJobStart.decision, "family_review");
  assert.deepEqual(plainJobStart.evidenceIds, ["n3", "n2", "n1"]);
});

test("fired[] records every rule that fires, while decision keeps the first in priority order", () => {
  const ck = commandRepeatKey("bash bench.sh", { "bench.sh": hashBytes("echo 1") }, ["dualbox:igpu", "dualbox:dgpu"]);
  const door: ClosedDoor = {
    ts: hoursAgo(3),
    workspace: "ws-a",
    trial: "t99",
    lever: "k_moe_down tile_m16",
    knobs: { MOE_TILE: "16" },
    kernels: ["k_moe_down"],
    newKernels: [],
    families: ["moe-experts"],
    outcome: "rejected",
    result: "-2% dec_tps",
  };
  const res = decide(
    clearProposal({ executionKey: undefined, commandKey: ck, knobs: { MOE_TILE: "16" } }),
    clearKnown({
      priorRuns: [{ runId: "r-prior", status: "succeeded", commandKey: ck }],
      bound: { id: "ceil-96", roofPctBefore: 96, conditions: { ...BASE_CONDS } },
      doors: [{ door, conditions: { ...BASE_CONDS } }],
      concludedLevers: [
        { id: "e1", ts: hoursAgo(12), lever: "@k_moe_down a", outcome: "rejected" },
        { id: "e2", ts: hoursAgo(6), lever: "@k_moe_down b", outcome: "rejected" },
        { id: "e3", ts: hoursAgo(1), lever: "@k_moe_down c", outcome: "rejected" },
      ],
    }),
    NOW,
  );
  assert.equal(res.decision, "repeat_command");
  assert.deepEqual(
    res.fired.map((f) => f.rule),
    ["repeat_command", "bound", "closed_door", "family_review"],
  );
  assert.deepEqual(res.fired[0].evidenceIds, ["r-prior"]);
  assert.deepEqual(res.fired[1].evidenceIds, ["ceil-96"]);
  assert.deepEqual(res.fired[2].evidenceIds, ["t99"]);
  assert.deepEqual(res.fired[3].evidenceIds, ["e3", "e2", "e1"]);
});

test("missing figures give unknown, not allow or a false decision", () => {
  const noBound = decide(clearProposal(), clearKnown({ bound: undefined }), NOW);
  assert.equal(noBound.decision, "unknown");
  assert.ok(noBound.reasons.some((r) => r.includes("roofPctBefore")));

  const noLever = decide(clearProposal({ lever: undefined, text: undefined }), clearKnown(), NOW);
  assert.equal(noLever.decision, "unknown");
  assert.ok(noLever.reasons.some((r) => r.includes("lever")));

  const noHistory = decide(clearProposal(), clearKnown({ concludedLevers: undefined, ruleState: undefined }), NOW);
  assert.equal(noHistory.decision, "unknown");
  assert.ok(noHistory.reasons.some((r) => r.includes("concludedLevers")));

  // Fallback to ruleState.hot when concludedLevers is omitted
  const viaRuleState = decide(
    clearProposal(),
    clearKnown({ concludedLevers: undefined, ruleState: { streak: { count: 0, classes: [], keys: [], levers: [] }, hot: [{ key: "@k_moe_down", count: 3, levers: ["l1", "l2", "l3"] }] } }),
    NOW,
  );
  assert.equal(viaRuleState.decision, "family_review");
  assert.deepEqual(viaRuleState.evidenceIds, ["l1", "l2", "l3"]);

  // Matching door with missing condition keys is dropped and names each missing key
  const doorMissingCond = decide(
    clearProposal({ knobs: { MOE_TILE: "16" } }),
    clearKnown({
      doors: [{
        door: { ts: hoursAgo(2), workspace: "ws-a", trial: "t-mc", lever: "k_moe_down", knobs: { MOE_TILE: "16" }, kernels: ["k_moe_down"], newKernels: [], families: [], outcome: "rejected", result: "-1%" },
        conditions: { champion: "champ-1", target: "dualbox:igpu+dgpu" },
      }],
    }),
    NOW,
  );
  assert.equal(doorMissingCond.decision, "unknown");
  for (const k of ["sdk", "split", "cacheRegime", "acceptancePolicy"]) {
    assert.ok(doorMissingCond.reasons.some((r) => r.includes(k)), `expected ${k} in ${doorMissingCond.reasons}`);
  }
});
