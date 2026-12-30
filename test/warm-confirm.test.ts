// Regression test for confirm stage under measure.warm:
// WarmPair exposes `urls: { champ, trial }`, not `url(arm)`, and passes LOOM_PERF_URL via env.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/warm-confirm.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { Trace } from "../lib/trace.ts";
import { loomTry } from "../lib/trial.ts";

const WARM_PERF = path.resolve(new URL("./fixtures/warm-perf.mjs", import.meta.url).pathname);

test("confirm stage reuses warm servers via warm.urls and LOOM_PERF_URL instead of crashing on warm.url(arm)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-warm-confirm-"));
  const ws = path.join(tmp, "ws");
  const sd = path.join(tmp, "state");
  const log = path.join(tmp, "perf.log");
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "k.loom"), "v1\n");
  execFileSync("git", ["init", "-q"], { cwd: ws });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: ws });
  execFileSync("git", ["config", "user.name", "t"], { cwd: ws });
  execFileSync("git", ["add", "."], { cwd: ws });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: ws });

  const cfg = resolveConfig(
    {
      workspace: ws,
      stateDir: sd,
      noiseFloorPct: 0.5,
      measure: {
        warm: true,
        looks: [3],
        perfMaxPairs: 3,
        confirm: { ceilingPct: 10, rounds: 3, agreePct: 25 },
      },
      commands: {
        build: `node -e 'const fs=require("fs"); fs.mkdirSync(process.argv[1],{recursive:true}); fs.writeFileSync(process.argv[1]+"/m.json", JSON.stringify({dec_tps:Number(process.env.TPS||50)}));' {pkg}`,
        perf: `node ${WARM_PERF} {pkg} ${log}`,
      },
    },
    { cwd: ws },
  );

  const git = new Git(defaultRunner, ws);
  await git.excludeLocally(".loom-distro");
  const deps = {
    cfg,
    run: defaultRunner,
    git,
    ledger: new Ledger(cfg.ledgerPath),
    trace: new Trace(cfg.traceDir, { session: "t" }),
    probe: { procs: async () => [], busy: () => [0], tempC: () => 50, exists: () => false, memAvailableBytes: () => 128 * 2 ** 30 },
    sleep: async () => {},
  };

  try {
    const base = await loomTry(deps, { lever: "base", env: { TPS: "50" } });
    assert.equal(base.status, "baseline", base.summary);

    // +20% gain exceeds confirm.ceilingPct (10%), entering the confirm stage with `warm` still open.
    fs.writeFileSync(path.join(ws, "k.loom"), "v2\n");
    const win = await loomTry(deps, { lever: "big-win", env: { TPS: "60" } });
    assert.equal(win.status, "kept", win.summary);
    const confirmStage = win.stages.find((s) => s.name === "confirm");
    assert.ok(confirmStage, "confirm stage must run for a +20% gain");
    assert.equal(confirmStage.ok, true, confirmStage.detail);
    assert.match(confirmStage.detail ?? "", /confirmed/i);

    const lines = fs.readFileSync(log, "utf-8").trim().split("\n");
    assert.equal(lines.filter((l) => l.startsWith("serve ")).length, 2, "two warm servers started once and reused across perf + confirm");
    assert.equal(lines.filter((l) => l.startsWith("stop ")).length, 2, "both warm servers stopped cleanly");
    // 3 perf pairs (6 warm calls) + 3 confirm pairs (6 warm calls) = 12 warm calls; only baseline (1 call) was cold.
    assert.equal(lines.filter((l) => l.startsWith("warm ")).length, 12, `expected 12 warm runs (6 perf + 6 confirm), got:\n${lines.join("\n")}`);
    assert.equal(lines.filter((l) => l.startsWith("cold ")).length, 1, "only baseline runs cold; confirm must reuse LOOM_PERF_URL");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
