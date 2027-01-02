// Contract test for `./lite-api` (`lib/lite-api.ts`):
// verifies runtime exports load cleanly and NEVER transitively import trial.ts / stack.ts / submit.ts /
// scout.ts / leads.ts / ranker.ts / autorelease.ts / spread.ts / supervise.ts / orchestrator.ts.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/lite-api.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import * as lite from "../lib/lite-api.ts";

const LIB_DIR = new URL("../lib", import.meta.url).pathname;

const FORBIDDEN = new Set([
  "trial.ts",
  "stack.ts",
  "submit.ts",
  "scout.ts",
  "leads.ts",
  "ranker.ts",
  "autorelease.ts",
  "spread.ts",
  "supervise.ts",
  "orchestrator.ts",
  "researchround.ts",
  "overseer.ts",
  "companion.ts",
  "keepwarm.ts",
  "memshare.ts",
  "mail.ts",
  "numericgate.ts",
]);

/** Every file that importing lite-api loads. A list instead of a number: a new one has to be added here on purpose. */
const CLOSURE = [
  "admission.ts", "autofeed.ts", "boundaryshapes.ts", "box.ts", "boxasync.ts", "boxhealth.ts", "buildenv.ts",
  "calibrate.ts", "canary.ts", "closeddoors.ts", "conclint.ts", "conditions.ts", "config.ts", "determinism.ts",
  "dialogs.ts", "envmerge.ts", "escapedbugs.ts", "events.ts", "exec.ts", "fleetrunner.ts", "git.ts", "gpu.ts",
  "gpuhang.ts", "gpulock.ts", "gpumetrics.ts", "guards.ts", "host/agentscfg.ts", "jobs.ts", "kernels.ts",
  "kernelscope.ts", "laneisolation.ts", "ledger.ts", "lint.ts", "lite-api.ts", "lockroot.ts", "measure.ts",
  "memcap.ts", "microdiag.ts", "pause.ts", "platform.ts", "polling.ts", "precheck.ts", "proctag.ts", "profile.ts",
  "promotion.ts", "protect.ts", "queue.ts", "rdna/config.ts", "rdna/events.ts", "recipe.ts", "rocprofgui.ts",
  "runnerfair.ts", "siblings.ts", "stackread.ts", "stages.ts", "state.ts", "stats.ts", "warm.ts", "workqueue.ts",
];

test("lite-api exports expected core symbols and scripts", () => {
  assert.equal(lite.LITE_API_VERSION, 1);
  assert.ok(fs.existsSync(lite.BOX_WORKER_SCRIPT), "box-worker.py exists");
  assert.ok(fs.existsSync(lite.GPU_RUNNER_SCRIPT), "gpu-runner.mjs exists");
  for (const name of [
    "comparePaired", "decide", "confirmCheck", "focusMeasureCfg",
    "runGuards", "precheckCandidate", "runServeCheck", "hashDir",
    "selectTrialGuards", "promotionBatchDue", "bisectProvisionalBatch", "releaseGateError",
    "acquire", "tryAcquire", "release", "gpuStatus",
    "pickNextAcrossWorkspaces", "queueDepthPerGpu", "pickAutoFeed",
    "stageBatch", "launchBatch", "pollBatch", "ingestBatch", "cancelBatch",
    "Ledger", "recordTrialClosedDoor", "readState", "enqueue", "emitEvent",
    "siblingKeepsSince", "algorithmicChecklist", "PollWatch",
    "wrapMemoryCap", "defaultRunner", "Git", "JobStore", "resolveConfig",
  ]) {
    assert.ok(name in lite, `lite-api must export ${name}`);
  }
});

test("lite-api has ZERO transitive runtime imports of trial.ts, stack.ts, submit.ts or orchestration/role modules", () => {
  const visited = new Set<string>();
  const hits: string[] = [];

  function walk(file: string, chain: string[]) {
    if (visited.has(file)) return;
    visited.add(file);
    const full = path.join(LIB_DIR, file);
    if (!fs.existsSync(full)) return;
    const text = fs.readFileSync(full, "utf-8");
    // Match runtime `import ... from "./x.ts"` and `export ... from "./x.ts"` (excluding `import type` / `export type`).
    const re = /^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+["']\.\/([^"']+)["']/gm;
    for (const m of text.matchAll(re)) {
      const target = m[1];
      if (FORBIDDEN.has(target)) hits.push([...chain, target].join(" -> "));
      walk(target, [...chain, target]);
    }
  }

  walk("lite-api.ts", ["lite-api.ts"]);
  assert.deepEqual(hits, [], `forbidden runtime imports reachable from lite-api.ts:\n${hits.join("\n")}`);
  assert.deepEqual([...visited].sort(), CLOSURE, "what lite-api loads has changed: every file here is loaded by all its users, so add one only on purpose");
});

test("package.json exposes ./lite-api pointing to ./lib/lite-api.ts", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
  assert.equal(pkg.exports["./lite-api"], "./lib/lite-api.ts");
});
