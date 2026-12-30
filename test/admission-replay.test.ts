import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import test from "node:test";
import { formatReport, loadCases, rulesPolicy, scorePolicy, scoreRuleSuite } from "../scripts/admission-replay.mjs";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/admission-cases.jsonl");

test("loadCases reads JSONL fixture and preserves nulls", () => {
  const cases = loadCases(FIXTURE);
  assert.equal(cases.length, 7);
  assert.equal(cases.filter((c) => c.trap).length, 2);
  assert.equal(cases.find((c) => c.id === "ALPHA_BAD_R4").shipped_where, null);
});

test("scorePolicy computes FNR, lost names, and gross/net/retry GPU hours across slices", () => {
  const cases = loadCases(FIXTURE);
  const suite = scoreRuleSuite(cases, ["R1", "R2", "R3", "R4", "R5"]);

  // R1 loses 1/2 in P1 (ALPHA_K1) and 1/3 in P2 (BETA_TRAP_SMALL), 0 h saved in P2
  assert.equal(suite.perRule.R1.p1.lostGood, 1);
  assert.equal(suite.perRule.R1.p1.good, 2);
  assert.deepEqual(suite.perRule.R1.p1.lostNames, ["ALPHA_K1"]);
  assert.equal(suite.perRule.R1.p2.lostGood, 1);
  assert.equal(suite.perRule.R1.p2.good, 3);
  assert.deepEqual(suite.perRule.R1.p2.lostNames, ["BETA_TRAP_SMALL"]);
  assert.equal(suite.perRule.R1.p2.gpuSavedNetH, 0);

  // R4 loses 0 good changes, saves 0.5 h in P1 and 0.5 h accepted config retries in P2
  assert.equal(suite.perRule.R4.overall.lostGood, 0);
  assert.equal(suite.perRule.R4.p1.gpuSavedNetH, 0.5);
  assert.equal(suite.perRule.R4.p2.gpuSavedNetH, 0);
  assert.equal(suite.perRule.R4.p2.retrySavedH, 0.5);

  // R5 loses 1/3 in P2 (BETA_TRAP_VRAM, no speed gain), saves 2.0 h gross / 1.5 h net
  assert.equal(suite.perRule.R5.p2.lostGood, 1);
  assert.deepEqual(suite.perRule.R5.p2.lostNames, ["BETA_TRAP_VRAM"]);
  assert.equal(suite.perRule.R5.p2.gpuSavedH, 2);
  assert.equal(suite.perRule.R5.p2.gpuSavedNetH, 1.5);
  assert.equal(suite.perRule.R5.p2WithoutMeasuredGain.lostGood, 1);
  assert.equal(suite.perRule.R5.p2WithoutMeasuredGain.good, 1);
  assert.equal(suite.perRule.R5.p2WithMeasuredGain.lostGood, 0);
  assert.equal(suite.perRule.R5.p2WithMeasuredGain.good, 2);

  // Union across all 5 rules
  assert.equal(suite.union.p1.lostGood, 1);
  assert.equal(suite.union.p2.lostGood, 2);
  assert.equal(suite.union.p2.trapsLost, 2);
  assert.equal(suite.union.p2Shipped.lostGood, 2);
  assert.equal(suite.union.p2Shipped.good, 2);
  assert.deepEqual(suite.union.p2.lostNames, ["BETA_TRAP_SMALL", "BETA_TRAP_VRAM"]);
  assert.equal(suite.union.p2.gpuSavedNetH, 1.5);
  assert.equal(suite.union.p2.totalSavedNetH, 2);
});

test("scorePolicy accepts an arbitrary custom boolean policy function", () => {
  const cases = loadCases(FIXTURE);
  const res = scorePolicy(cases, (c) => c.kind === "kernel");
  assert.equal(res.overall.lostGood, 2);
  assert.deepEqual(res.overall.lostNames, ["ALPHA_K1", "BETA_TRAP_SMALL"]);
  assert.equal(res.p2.lostGood, 1);
  assert.equal(res.p2.good, 3);
});

test("CLI and formatReport print FNR fractions, GPU hours saved, and lost names", () => {
  const cases = loadCases(FIXTURE);
  const text = formatReport(cases);
  assert.match(text, /R1.*1\/2.*1\/3/);
  assert.match(text, /BETA_TRAP_SMALL/);
  assert.match(text, /BETA_TRAP_VRAM/);

  const script = path.resolve(import.meta.dirname, "../scripts/admission-replay.mjs");
  const out = execFileSync(process.execPath, [script, FIXTURE, "--json"], { encoding: "utf-8" });
  const parsed = JSON.parse(out);
  assert.equal(parsed.union.p2.lostGood, 2);
  assert.equal(parsed.union.p2.gpuSavedNetH, 1.5);
});
