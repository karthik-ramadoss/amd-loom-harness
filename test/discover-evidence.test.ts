// Deterministic tests for Step 2a: evidence classes, workloads, assumptions, escapes, openings,
// per-part & per-group limits, required/need/tips, certificates, CLI, and the three regression cases.
// Uses small invented models only; no GPU, no network, no external project data.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import {
  CERTIFICATE_FORMAT_VERSION,
  type Candidate,
  type Certificate,
  type ChangeCondition,
  type ChangeVariant,
  type NumberWithWorkload,
  checkConditions,
  classify,
  compareByWorkload,
  compareNumbers,
  escapes,
  fixedTextGain,
  levelToClass,
  liftScope,
  mayPrune,
  openings,
  subtractNumbers,
  workloadDiffs,
} from "../lib/discover/evidence.ts";
import {
  type GroupLimitSpec,
  analyzeLimits,
  formatLimitsReport,
} from "../lib/discover/limits.ts";
import {
  MODEL_FORMAT_VERSION,
  type ExecutionModel,
  type Quantity,
  parseTable,
} from "../lib/discover/model.ts";
import { tmp } from "./helpers.ts";

const q = (value: number | null, unit: string, level: Quantity["level"] = "measured", source = "synthetic"): Quantity => ({
  value, unit, level, source,
});

function twoDeviceModel(): ExecutionModel {
  // Serial stage `proj` on dev0 (200 us) -> parallel `fast_arm` on dev0 (100 us) || `slow_arm` on dev1 (120 us).
  // Step = 200 + max(100, 120) = 320 us.
  // - `fast_arm` zero-time saves 0 us (hidden behind slow_arm on dev1!) -> excluded for +5%.
  //   If dev1 is 25% shorter (90 us), step = 300 us, zeroing fast_arm saves 10 us (+3.4%), at 40% shorter (72 us) saves 28 us (+10.3%) -> tips!
  // - `proj` zero-time saves 200 us (+166.7%) -> open at +5, +10, +20%.
  return {
    format: MODEL_FORMAT_VERSION,
    project: "demo-2a",
    package: { name: "pkg-a", hash: "deadbeef01" },
    workload: { name: "decode-1chat", chats: 1, promptLengths: [2048], draftDepth: 3, sampling: "greedy" },
    anchor: {
      stepTime: { ...q(320, "us", "measured", "bench"), spread: 1, runs: 3 },
      tokensPerStep: { ...q(2.0, "tok/step", "measured", "bench"), spread: 0.05, runs: 3 },
    },
    attribution: {
      profiledStepTime: q(320, "us", "measured", "trace"),
      overhead: { explained: q(0, "us", "measured", "trace"), unexplained: q(0, "us", "measured", "trace") },
    },
    devices: [
      {
        id: "dev0", kind: "gpu", exclusive: true,
        capacities: { bandwidth: { theoretical: q(500, "GB/s", "proved", "spec"), bestMeasured: q(450, "GB/s", "measured", "mb") } },
      },
      {
        id: "dev1", kind: "gpu", exclusive: true,
        capacities: { bandwidth: { theoretical: q(200, "GB/s", "proved", "spec"), bestMeasured: q(180, "GB/s", "measured", "mb") } },
      },
    ],
    nodes: [
      {
        id: "L0.proj", device: "dev0", group: "proj", layer: 0,
        time: { column: "L0.proj", unit: "us", level: "measured", source: "trace" },
        floor: { ...q(null, "us", "estimated", "none"), reason: "group limit" },
        bytes: q(null, "B", "estimated", "none", ), ops: q(null, "ops", "estimated", "none"), hidden: false,
      },
      {
        id: "L1.proj", device: "dev0", group: "proj", layer: 1,
        time: { column: "L1.proj", unit: "us", level: "measured", source: "trace" },
        floor: { ...q(null, "us", "estimated", "none"), reason: "group limit" },
        bytes: q(null, "B", "estimated", "none"), ops: q(null, "ops", "estimated", "none"), hidden: false,
      },
      {
        id: "L0.fast_arm", device: "dev0", group: "fast_arm", layer: 0,
        time: { column: "L0.fast_arm", unit: "us", level: "measured", source: "trace" },
        floor: { ...q(null, "us", "estimated", "none"), reason: "none" },
        bytes: q(null, "B", "estimated", "none"), ops: q(null, "ops", "estimated", "none"), hidden: false,
      },
      {
        id: "L0.slow_arm", device: "dev1", group: "slow_arm", layer: 0,
        time: { column: "L0.slow_arm", unit: "us", level: "measured", source: "trace" },
        floor: { ...q(null, "us", "estimated", "none"), reason: "none" },
        bytes: q(null, "B", "estimated", "none"), ops: q(null, "ops", "estimated", "none"), hidden: false,
      },
    ],
    edges: [
      { from: "L0.proj", to: "L0.fast_arm", kind: "data", source: "prog" },
      { from: "L0.proj", to: "L0.slow_arm", kind: "sync", source: "prog" },
      { from: "L0.fast_arm", to: "L1.proj", kind: "order", source: "prog" },
      { from: "L0.slow_arm", to: "L1.proj", kind: "sync", source: "prog" },
    ],
    residents: [],
    assumptions: [],
  };
}

const twoDevCsv = [
  "rows,accepted,text,L0.proj,L1.proj,L0.fast_arm,L0.slow_arm",
  "1,2,t1,100,100,100,120",
  "2,2,t1,100,100,105,120",
  "3,2,t2,100,100,110,120",
  "4,2,t2,100,100,100,120",
].join("\n") + "\n";

test("1. evidence classes: weakest input wins, reasons kept, mayPrune, scope lift", () => {
  assert.equal(mayPrune("proven"), true);
  assert.equal(mayPrune("conditional"), true);
  assert.equal(mayPrune("predicted"), false);
  assert.equal(mayPrune("unknown"), false);

  const c1 = classify([
    { class: "proven", reason: "data sheet rate" },
    { class: "conditional", reason: "unchanged parts kept as recorded" },
  ]);
  assert.equal(c1.class, "conditional");
  assert.equal(c1.mayPrune, true);
  assert.match(c1.reason, /unchanged parts/);

  const c2 = classify([
    { class: "proven", reason: "graph" },
    { class: "predicted", reason: "calibrated curve" },
    { class: "conditional", reason: "trace" },
  ]);
  assert.equal(c2.class, "predicted");
  assert.equal(c2.mayPrune, false);

  const c3 = classify([
    { class: "proven", reason: "spec" },
    { class: "unknown", reason: "limit contradicts recording" },
  ]);
  assert.equal(c3.class, "unknown");
  assert.equal(c3.mayPrune, false);

  assert.equal(classify([]).class, "unknown");
  // Measured time as kept part -> conditional; measured time as future lower bound -> predicted.
  assert.equal(levelToClass("measured", "kept"), "conditional");
  assert.equal(levelToClass("measured", "bound"), "predicted");
  assert.equal(levelToClass("proved", "constraint"), "proven");
  // Lifting traces -> workload drops class to at most predicted.
  const lifted = liftScope("traces", "workload", c1);
  assert.equal(lifted.class, "predicted");
  assert.equal(lifted.mayPrune, false);
});

test("2. regression #2 (answer length): workload mismatch gives unknown, both lengths report per length", () => {
  const wLong = { answerSteps: 160, rowsPerStep: 2.8, contextLength: 2048, sampling: "temp=0.7", texts: "setA", package: "pkg-a@1" };
  const wShort = { ...wLong, answerSteps: 48 };
  const savingLong: NumberWithWorkload = { value: 1.4, unit: "ms", class: "predicted", reason: "cand-long", workload: wLong };
  const targetShort: NumberWithWorkload = { value: 2.1, unit: "ms", class: "conditional", reason: "anchor-short", workload: wShort };

  assert.ok(workloadDiffs(wLong, wShort).some((d) => d.includes("answerSteps") && d.includes("160") && d.includes("48")));
  const sub = subtractNumbers(savingLong, targetShort);
  assert.equal(sub.ok, false);
  assert.equal(sub.class, "unknown");
  assert.equal(sub.value, null);
  assert.match(sub.reason, /answerSteps/);

  const cmp = compareNumbers(savingLong, targetShort);
  assert.equal(cmp.ok, false);
  assert.equal(cmp.class, "unknown");

  // With both lengths given, report per length cleanly.
  const savingShort: NumberWithWorkload = { value: 0.5, unit: "ms", class: "predicted", reason: "cand-short", workload: wShort };
  const targetLong: NumberWithWorkload = { value: 2.1, unit: "ms", class: "conditional", reason: "anchor-long", workload: wLong };
  const paired = compareByWorkload([savingShort, savingLong], [targetShort, targetLong]);
  assert.equal(paired.length, 2);
  assert.equal(paired[0].workload.answerSteps, 48);
  assert.equal(paired[0].result.ok, true);
  assert.ok(Math.abs((paired[0].result.value ?? 0) - (0.5 - 2.1)) < 1e-9);
  assert.equal(paired[1].workload.answerSteps, 160);
  assert.equal(paired[1].result.ok, true);
  assert.ok(Math.abs((paired[1].result.value ?? 0) - (1.4 - 2.1)) < 1e-9);
});

test("2b. regression (package): mismatched, missing, or blank package gives unknown", () => {
  const baseW = { answerSteps: 40, rowsPerStep: 2.5, contextLength: 2048, sampling: "greedy", texts: "suite-x" };
  const gainA: NumberWithWorkload = { value: 1.2, unit: "ms", class: "predicted", reason: "est-on-alpha", workload: { ...baseW, package: "pkg-alpha@1111aaaa" } };
  const targetB: NumberWithWorkload = { value: 2.5, unit: "ms", class: "conditional", reason: "goal-on-beta", workload: { ...baseW, package: "pkg-beta@2222bbbb" } };

  const cmpDiff = compareNumbers(gainA, targetB);
  assert.equal(cmpDiff.ok, false);
  assert.equal(cmpDiff.class, "unknown");
  assert.equal(cmpDiff.value, null);
  assert.match(cmpDiff.reason, /package: pkg-alpha@1111aaaa vs pkg-beta@2222bbbb/);

  const noPkgA: NumberWithWorkload = { ...gainA, workload: { ...baseW } };
  const noPkgB: NumberWithWorkload = { ...targetB, workload: { ...baseW } };
  const cmpMissing = subtractNumbers(noPkgA, noPkgB);
  assert.equal(cmpMissing.ok, false);
  assert.equal(cmpMissing.class, "unknown");
  assert.match(cmpMissing.reason, /package: unknown/);

  const blankPkg = compareNumbers({ ...gainA, workload: { ...baseW, package: "" } }, { ...targetB, workload: { ...baseW, package: "" } });
  assert.equal(blankPkg.ok, false);
  assert.equal(blankPkg.class, "unknown");
  assert.match(blankPkg.reason, /package: unknown/);
});

test("3. regression #3 (fixed text): invented passage example yields +0.9%, not +3.3%", () => {
  // CERTIFICATE_FORMAT.md §6: 100 slow tokens in 50 steps of 40 ms, 60 fast ones in 10 steps of 52.6 ms,
  // one more draft with +0.86 tokens/step and +5 ms/step on the fast passage -> +0.9%, not +3.3%.
  const r = fixedTextGain([
    { name: "slow", tokens: 100, steps: 50, stepMs: 40.0 },
    { name: "fast", tokens: 60, steps: 10, stepMs: 52.6, deltaTokensPerStep: 0.86, deltaStepMs: 5.0 },
  ]);
  assert.ok(Math.abs(r.gainPercent - 0.887) < 0.05, `expected ~0.9%, got ${r.gainPercent.toFixed(3)}%`);
  assert.ok(Math.abs(r.fixedStepsGainPercent - 3.33) < 0.05, `expected wrong fixed-steps ~3.3%, got ${r.fixedStepsGainPercent.toFixed(3)}%`);
  assert.ok(r.gainPercent < 1.1 && r.fixedStepsGainPercent > 3.0);
});

test("4. regression #1 (prefetch): (a) contradiction -> unknown listed first; (b) with prefetch -> valid reads; (c) candidate escapes via reads", () => {
  const model = twoDeviceModel();
  // 6 row counts (T=1..6): at T=1 and T=2 recorded proj = 180 and 190 us, below naive 200 us limit (100 MB / 500 GB/s = 200 us).
  const csv6 = [
    "rows,accepted,text,L0.proj,L1.proj,L0.fast_arm,L0.slow_arm",
    "1,2,t1,90,90,100,120",
    "2,2,t1,95,95,100,120",
    "3,2,t1,110,110,100,120",
    "4,2,t1,115,115,100,120",
    "5,2,t1,120,120,100,120",
    "6,2,t1,125,125,100,120",
  ].join("\n") + "\n";
  const table6 = parseTable(csv6);

  // (a) Limit without knowing about prefetch: 100 MB / 500 GB/s = 200 us; T=1 (180 us) and T=2 (190 us) contradict it!
  const naiveSpec: GroupLimitSpec = {
    device: "dev0", group: "proj", bytes: 100_000_000, cacheBytes: 0, rateBytesPerSec: 500e9, rateClass: "proven", source: "weights",
  };
  const repA = analyzeLimits(model, table6, { targets: [5, 10, 20], groupLimits: [naiveSpec] });
  assert.equal(repA.contradictions.length, 1);
  assert.equal(repA.contradictions[0].stepsBelow, 2);
  assert.equal(repA.contradictions[0].totalSteps, 6);
  const projA = repA.families.find((f) => f.group === "proj")!;
  assert.equal(projA.gainAtLimit, null);
  assert.equal(projA.class, "unknown");
  assert.equal(projA.targets[10].atLimit, "unknown");
  // Contradiction must appear FIRST in formatted output.
  const txtA = formatLimitsReport(repA);
  assert.ok(txtA.indexOf("CONTRADICTION") >= 0 && txtA.indexOf("CONTRADICTION") < txtA.indexOf("dev0"));

  // (b) With prefetch modeled: 100 MB - 15 MB = 85 MB -> 170 us (saves 48.33 us on 338.33 us = +16.7% -> excludes +20%!).
  const withPrefetchSpec: GroupLimitSpec = {
    device: "dev0", group: "proj", bytes: 100_000_000,
    readElsewhereBytes: 15_000_000, readElsewhereBy: ["dev0:prefetch"],
    cacheBytes: 0, rateBytesPerSec: 500e9, rateClass: "proven", source: "weights+prefetch",
  };
  const repB = analyzeLimits(model, table6, { targets: [5, 10, 20], groupLimits: [withPrefetchSpec] });
  assert.equal(repB.contradictions.length, 0);
  const projB = repB.families.find((f) => f.group === "proj")!;
  assert.equal(projB.class, "conditional");
  assert.equal(projB.targets[20].status, "excluded");
  const certB = projB.targets[20].certificate!;
  assert.ok(certB);
  const readsAssump = certB.assumptions.find((a) => a.kind === "reads")!;
  assert.ok(readsAssump, "certificate must list reads assumption");
  assert.match(readsAssump.text ?? readsAssump.source, /prefetch|elsewhere/i);

  // (c) Even WITHOUT a contradiction (all steps >= 200 us, built without knowing about prefetch),
  // certificate lists `reads` and `complete`, and a candidate that prefetches escapes via `reads`.
  const tableNoContra = parseTable([
    "rows,accepted,text,L0.proj,L1.proj,L0.fast_arm,L0.slow_arm",
    "1,2,t1,105,105,100,120",
    "2,2,t1,110,110,100,120",
    "3,2,t1,115,115,100,120",
  ].join("\n") + "\n");
  const repC = analyzeLimits(model, tableNoContra, { targets: [10], groupLimits: [naiveSpec] });
  assert.equal(repC.contradictions.length, 0);
  const certC = repC.families.find((f) => f.group === "proj")!.targets[10].certificate!;
  assert.ok(certC.assumptions.some((a) => a.kind === "reads"));
  assert.ok(certC.assumptions.some((a) => a.kind === "complete"));

  const prefetchCand: Candidate = { id: "add-prefetch", touches: ["proj"], effects: ["reads-elsewhere"] };
  const esc = escapes(certC, prefetchCand);
  assert.equal(esc.status, "escapes");
  assert.equal(esc.applies, false);
  assert.ok(esc.broken.some((b) => b.assumption.kind === "reads"));
});

test("5. escapes: applies, each assumption kind, unknownEffects never applies, non-prunable cert never applies", () => {
  const model = twoDeviceModel();
  const table = parseTable(twoDevCsv);
  const rep = analyzeLimits(model, table, { targets: [5] });
  const fastCert = rep.families.find((f) => f.group === "fast_arm")!.targets[5].certificate!;
  assert.equal(fastCert.format, CERTIFICATE_FORMAT_VERSION);
  assert.equal(fastCert.class, "conditional");

  // Candidate touching only fast_arm with time effect -> certificate APPLIES.
  const okCand: Candidate = { id: "tune-fast", touches: ["L0.fast_arm"], effects: ["time"] };
  const rOk = escapes(fastCert, okCand);
  assert.equal(rOk.status, "applies");
  assert.equal(rOk.applies, true);

  // Unknown effects -> NEVER applies!
  const unkCand: Candidate = { id: "mystery", touches: ["L0.fast_arm"], effects: ["time"], unknownEffects: ["may alter clock"] };
  const rUnk = escapes(fastCert, unkCand);
  assert.equal(rUnk.status, "unknown");
  assert.equal(rUnk.applies, false);

  // Breaking time-kept (touches unchanged part), order-kept, placement-kept, tokens-kept, overlap-free.
  assert.ok(escapes(fastCert, { touches: ["L0.slow_arm"], effects: ["time"] }).broken.some((b) => b.assumption.kind === "time-kept"));
  assert.ok(escapes(fastCert, { touches: ["L0.fast_arm"], effects: ["order"] }).broken.some((b) => b.assumption.kind === "order-kept"));
  assert.ok(escapes(fastCert, { touches: ["L0.fast_arm"], effects: ["placement"] }).broken.some((b) => b.assumption.kind === "placement-kept"));
  assert.ok(escapes(fastCert, { touches: ["L0.fast_arm"], effects: ["tokens"] }).broken.some((b) => b.assumption.kind === "tokens-kept"));
  assert.ok(escapes(fastCert, { touches: ["L0.fast_arm"], effects: ["neighbors"], beside: ["L0.slow_arm"] }).broken.some((b) => b.assumption.kind === "overlap-free"));
  // Neighbors without naming what it runs beside -> unknown (never applies).
  assert.equal(escapes(fastCert, { touches: ["L0.fast_arm"], effects: ["neighbors"] }).status, "unknown");

  // Predicted certificate cannot prune -> never applies.
  const predCert: Certificate = { ...fastCert, class: "predicted" };
  assert.equal(escapes(predCert, okCand).applies, false);
});

test("6. openings: minimal hitting sets across certificates and truncation bounds (max 5 certs, size 3)", () => {
  const mk = (assumptions: Certificate["assumptions"]): Pick<Certificate, "class" | "assumptions"> => ({
    class: "conditional", assumptions,
  });
  const a = (id: string, kind: Certificate["assumptions"][number]["kind"], on: string[]) => ({
    id, kind, on, class: "conditional" as const, source: "test",
  });
  // Shared assumption `tokens-kept:*` hits both (size 1); disjoint pair `{reads:p1, placement-kept:p2}` is also minimal (size 2).
  const c1 = mk([a("t1", "tokens-kept", ["*"]), a("r1", "reads", ["p1"]), a("k1", "complete", ["*"])]);
  const c2 = mk([a("t2", "tokens-kept", ["*"]), a("pl2", "placement-kept", ["p2"]), a("k2", "recording", ["*"])]);
  const op = openings([c1, c2]);
  assert.equal(op.truncated, false);
  assert.equal(op.sets[0].size, 1);
  assert.equal(op.sets[0].assumptions[0].kind, "tokens-kept");
  assert.ok(op.sets.some((s) => s.size === 2 && s.assumptions.some((x) => x.kind === "reads") && s.assumptions.some((x) => x.kind === "placement-kept")));
  // No non-minimal superset containing tokens-kept.
  assert.ok(!op.sets.some((s) => s.size > 1 && s.assumptions.some((x) => x.kind === "tokens-kept")));

  // 4 completely disjoint singleton certs require size 4 > maxSize 3 -> truncated!
  const disjoint4 = [1, 2, 3, 4].map((i) => mk([a(`r${i}`, "reads", [`p${i}`])]));
  const opSize = openings(disjoint4);
  assert.equal(opSize.sets.length, 0);
  assert.equal(opSize.truncated, true);
  assert.match(opSize.truncatedReason ?? "", /size 3/);

  // 6 certificates > maxCerts 5 -> truncated!
  const six = [1, 2, 3, 4, 5, 6].map((i) => mk([a(`t${i}`, "tokens-kept", ["*"])]));
  const opCount = openings(six);
  assert.equal(opCount.truncated, true);
  assert.equal(opCount.certificatesUsed, 5);
  assert.match(opCount.truncatedReason ?? "", /5/);
});

test("7. limits: required, need, tips, whole-ns certificate, sound hidden-node fallback, and CLI", () => {
  const model = twoDeviceModel();
  const table = parseTable(twoDevCsv);
  const projLim: GroupLimitSpec = {
    device: "dev0", group: "proj", bytes: 95_000_000, cacheBytes: 5_000_000, rateBytesPerSec: 500e9, rateClass: "proven", source: "spec",
  }; // net 90 MB / 500 GB/s = 180 us; today 200 us -> saves 20 us on 320 us = +6.67% -> open at +5%, excluded at +10%!
  const rep = analyzeLimits(model, table, { targets: [5, 10, 20], groupLimits: [projLim] });

  const proj = rep.families.find((f) => f.group === "proj")!;
  assert.equal(proj.targets[5].status, "open");
  assert.equal(proj.targets[10].status, "excluded");
  // Required for +5%: step 320 us needs 320 - 320/1.05 = 15.238 us saved -> proj maxUs = 200 - 15.238 = 184.762 us.
  const req5 = proj.targets[5].required;
  assert.equal(req5.feasibleAtZero, true);
  assert.ok(Math.abs((req5.maxUs ?? 0) - (200 - (320 - 320 / 1.05))) < 0.05);
  assert.ok(Math.abs((req5.shareOfToday ?? 0) - (req5.maxUs! / 200)) < 1e-3);
  assert.ok(Math.abs((req5.shareOfLimit ?? 0) - (req5.maxUs! / 180)) < 1e-3);
  assert.ok((req5.shareOfLimit ?? 0) > 1.0, "+5% allowed by limit (> 100% of limit)");
  assert.ok((proj.targets[10].required.shareOfLimit ?? 1) < 1.0, "+10% below limit (< 100% of limit)");

  // `fast_arm` excluded at +5%: has finite `tips` for dev1 error (when dev1 shrinks enough, fast_arm becomes critical!).
  const fast = rep.families.find((f) => f.group === "fast_arm")!;
  assert.equal(fast.targets[5].status, "excluded");
  assert.ok(fast.targets[5].tips && fast.targets[5].tips.value > 0.2 && fast.targets[5].tips.value < 0.45,
    `expected fast_arm tips in (20%, 45%), got ${JSON.stringify(fast.targets[5].tips)}`);
  // Certificate uses whole nanoseconds and computes positive `need`.
  const cert = fast.targets[5].certificate!;
  assert.equal(Number.isInteger(cert.claim.boundNs), true);
  assert.equal(Number.isInteger(cert.claim.todayNs), true);
  assert.equal(Number.isInteger(cert.need.totalNs), true);
  assert.ok(cert.need.totalNs > 0);
  assert.ok(cert.need.fromParts.length > 0);

  // CLI: `loom-pi discover limits MODEL TABLE --target 5,10,20 --json`
  const dir = tmp("disc2a-");
  const mf = path.join(dir, "model.json");
  const tf = path.join(dir, "steps.csv");
  const lf = path.join(dir, "limits.json");
  fs.writeFileSync(mf, JSON.stringify(model));
  fs.writeFileSync(tf, twoDevCsv);
  fs.writeFileSync(lf, JSON.stringify({ groupLimits: [projLim] }));
  const bin = path.resolve(import.meta.dirname, "..", "scripts", "launch.mjs");
  const jsonOut = execFileSync(process.execPath, [
    "--disable-warning=ExperimentalWarning", bin, "discover", "limits", mf, tf, "--target", "5,10,20", "--limits", lf, "--json",
  ], { encoding: "utf8" });
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.families.find((f: any) => f.group === "proj").targets["10"].status, "excluded");
  assert.equal(parsed.families.find((f: any) => f.group === "proj").targets["5"].status, "open");
});

test("8. CERTIFICATE_FORMAT §4b: excluded carries result + worth: not examined, never reject/closed, target named", () => {
  const model = twoDeviceModel();
  const table = parseTable(twoDevCsv);
  const rep = analyzeLimits(model, table, { targets: [1, 5, 10] });
  const fast = rep.families.find((f) => f.group === "fast_arm")!;
  assert.equal(fast.targets[5].status, "excluded");
  assert.match(fast.targets[5].result, /\+5%/);
  assert.equal(fast.targets[5].worth, "not examined");
  assert.equal(fast.targets[5].certificate!.claim.worth, "not examined");
  const text = formatLimitsReport(rep);
  assert.ok(!/\breject(?:ed)?\b|\bclosed\b/i.test(text), `forbidden word in report:\n${text}`);
  for (const line of text.split("\n")) {
    if (line.includes("excluded")) assert.match(line, /worth:\s*not examined/);
  }
  assert.equal(rep.families.length, 3, "excluded families must remain in the list");
  assert.match(text, /required \+5% dev0 proj:/);
  assert.match(text, /excluded \+1% dev0 fast_arm: need .*tips .*worth: not examined/);

  // Per-part proved node.floor certificate also lists `reads` and escapes prefetch; bytesByRows emits whole-integer limitBytes.
  const mFloor = twoDeviceModel();
  mFloor.nodes[0].floor = { ...q(90, "us", "proved", "spec"), reason: "proved weight floor" };
  mFloor.nodes[1].floor = { ...q(90, "us", "proved", "spec"), reason: "proved weight floor" };
  const repFl = analyzeLimits(mFloor, table, { targets: [10] });
  const flCert = repFl.families.find((f) => f.group === "proj")!.targets[10].certificate!;
  assert.equal(flCert.family.downTo, "limit");
  assert.ok(escapes(flCert, { touches: ["proj"], effects: ["reads-elsewhere"] }).broken.some((b) => b.assumption.kind === "reads"));

  const byRowsSpec: GroupLimitSpec = {
    device: "dev0", group: "proj", bytesByRows: { "1": 90_000_000, "2": 92_000_000, "3": 94_000_000, "4": 96_000_000 },
    rateBytesPerSec: 500e9, rateClass: "proven", source: "byRows",
  };
  const repRows = analyzeLimits(model, table, { targets: [10], groupLimits: [byRowsSpec] });
  const rowsCert = repRows.families.find((f) => f.group === "proj")!.targets[10].certificate!;
  assert.equal(Number.isInteger(rowsCert.family.limitBytes), true);
  assert.equal(rowsCert.family.limitBytes, 93_000_000);
  assert.equal(rowsCert.order, "program");
});

test("9. review fixes: group slack, unknown names, any effect on kept part, missing rateClass, not-run steps, openings per part, answerSteps, conditions & variants", () => {
  const mkNode = (id: string, device: string, group: string) => ({
    id, device, group, layer: 0,
    time: { column: id, unit: "us", level: "measured" as const, source: "t" },
    floor: { ...q(null, "us", "estimated", "n"), reason: "n" },
    bytes: q(null, "B", "estimated", "n"), ops: q(null, "ops", "estimated", "n"), hidden: false,
  });
  // Probe case 1: g1 critical (100 us), g2 hidden behind long on d1 (100 us vs 300 us); group limit 100 us.
  // All 100 us can sit in g2 -> step 300 instead of 400 = +33.3%, so +25% MUST stay open (not excluded)!
  const slackModel: ExecutionModel = {
    ...twoDeviceModel(),
    devices: [
      { id: "d0", kind: "gpu", exclusive: true, capacities: {} },
      { id: "d1", kind: "gpu", exclusive: true, capacities: {} },
    ],
    nodes: [mkNode("g1", "d0", "g"), mkNode("g2", "d0", "g"), mkNode("long", "d1", "x")],
    edges: [
      { from: "g1", to: "g2", kind: "data", source: "p" },
      { from: "g1", to: "long", kind: "data", source: "p" },
    ],
  };
  const slackTable = parseTable("rows,accepted,text,g1,g2,long\n1,1,a,100,100,300\n1,1,b,100,100,300\n");

  // Missing rateClass is refused (error, never defaults to proven).
  assert.throws(() => analyzeLimits(slackModel, slackTable, {
    targets: [25],
    groupLimits: [{ device: "d0", group: "g", bytes: 100, rateBytesPerSec: 1e6, source: "s" } as unknown as GroupLimitSpec],
  }), /rateClass/);

  const repSlack = analyzeLimits(slackModel, slackTable, {
    targets: [25, 50],
    groupLimits: [{ device: "d0", group: "g", bytes: 100, rateBytesPerSec: 1e6, rateClass: "proven", source: "s" }],
  });
  const gFam = repSlack.families.find((x) => x.group === "g")!;
  assert.ok(Math.abs(gFam.gainAtLimit! * 100 - 33.333) < 0.2, `expected +33.3%, got +${(gFam.gainAtLimit! * 100).toFixed(1)}%`);
  assert.equal(gFam.targets[25].status, "open");
  assert.equal(gFam.targets[50].status, "excluded");
  // Probe case 4: answerSteps is per-answer length from `text` column ([1, 1]), NOT total steps (2).
  assert.deepEqual(repSlack.workload.answerSteps, [1, 1]);
  // Missing/blank text -> answerSteps: null -> comparisons are unknown.
  const blankTable = parseTable("rows,accepted,text,g1,g2,long\n1,1,,100,100,300\n1,1,,100,100,300\n");
  const repBlank = analyzeLimits(slackModel, blankTable, { targets: [50] });
  assert.equal(repBlank.workload.answerSteps, null);
  const cmpNull = subtractNumbers(
    { value: 1, unit: "ms", class: "conditional", reason: "a", workload: repBlank.workload },
    { value: 2, unit: "ms", class: "conditional", reason: "b", workload: repBlank.workload },
  );
  assert.equal(cmpNull.ok, false);
  assert.equal(cmpNull.class, "unknown");

  // Probe cases 2 & 3: unknown names & new loader part give `unknown` naming the part.
  const cert50 = gFam.targets[50].certificate!;
  const typo = escapes(cert50, { touches: ["drafer_typo"], effects: ["time"] });
  assert.equal(typo.status, "unknown");
  assert.match(typo.reason, /drafer_typo/);
  const newLoader = escapes(cert50, { touches: ["new_prefetch"], effects: ["reads-elsewhere"] });
  assert.equal(newLoader.status, "unknown");
  assert.match(newLoader.reason, /new_prefetch/);

  // Probe case 5: openings compares per part -> shared `z` gives size-1 opening [["z"]].
  const mkC = (id: string, on: string[]) => ({
    class: "conditional" as const,
    assumptions: [{ id, kind: "time-kept" as const, on, class: "conditional" as const, source: "s" }],
  });
  const op = openings([mkC("a", ["y", "z"]), mkC("b", ["x", "z"])]);
  assert.equal(op.sets[0].size, 1);
  assert.deepEqual(op.sets[0].assumptions[0].on, ["z"]);

  // Kept-part probe + load-ahead escaping BOTH fast_arm and proj certificates.
  const m2 = twoDeviceModel();
  const t2 = parseTable(twoDevCsv);
  const rep2 = analyzeLimits(m2, t2, {
    targets: [5, 10],
    groupLimits: [{ device: "dev0", group: "proj", bytes: 95_000_000, cacheBytes: 5_000_000, rateBytesPerSec: 500e9, rateClass: "proven", source: "spec" }],
  });
  const fastCert = rep2.families.find((f) => f.group === "fast_arm")!.targets[5].certificate!;
  const projCert = rep2.families.find((f) => f.group === "proj")!.targets[10].certificate!;
  const loadAhead: Candidate = { id: "load-ahead", touches: ["L0.proj"], effects: ["reads-elsewhere", "order"] };
  // Escapes fast_arm cert (which holds L0.proj fixed!) via time-kept & order-kept.
  const escFast = escapes(fastCert, loadAhead);
  assert.equal(escFast.status, "escapes");
  assert.ok(escFast.broken.some((b) => b.assumption.kind === "time-kept"));
  // Escapes proj limit cert via reads & order-kept.
  const escProj = escapes(projCert, loadAhead);
  assert.equal(escProj.status, "escapes");
  assert.ok(escProj.broken.some((b) => b.assumption.kind === "reads"));
  // Any single effect on a kept part breaks time-kept.
  const keptCert = { class: "conditional" as const, family: { parts: ["arm_b"] }, assumptions: [{ id: "k", kind: "time-kept" as const, on: ["stage_a", "tail"], class: "conditional" as const, source: "s" }] };
  for (const eff of [["time"], ["reads-elsewhere"], ["order"], ["neighbors"], ["reads-elsewhere", "order"]] as Candidate["effects"][]) {
    const res = escapes(keptCert, { touches: ["stage_a"], effects: eff });
    assert.equal(res.status, "escapes", `${eff.join("+")} must escape time-kept`);
  }

  // Steps where a part didn't run (0.0 us) are "not run", NOT a contradiction.
  const notRunCsv = [
    "rows,accepted,text,L0.proj,L1.proj,L0.fast_arm,L0.slow_arm",
    "1,2,t1,100,100,100,120",
    "1,2,t1,0,0,100,120", // proj did not run on last step!
  ].join("\n") + "\n";
  const repNR = analyzeLimits(m2, parseTable(notRunCsv), {
    targets: [10],
    groupLimits: [{ device: "dev0", group: "proj", bytes: 90_000_000, rateBytesPerSec: 500e9, rateClass: "proven", source: "spec" }],
  });
  assert.equal(repNR.contradictions.length, 0);
  assert.equal(repNR.families.find((f) => f.group === "proj")!.notRunSteps, 1);

  // Order recorded in certificate: program vs profiler.
  assert.equal(fastCert.order, "program");
  const mProf: ExecutionModel = { ...twoDeviceModel(), edges: [...twoDeviceModel().edges, { from: "L0.fast_arm", to: "L0.slow_arm", kind: "order", source: "prof", profilerOnly: true }] };
  const repProf = analyzeLimits(mProf, t2, { targets: [40] });
  assert.equal(repProf.families.find((f) => f.group === "fast_arm")!.targets[40].certificate!.order, "profiler");

  // New types (9 & 10): conditions & variants per shape/format with "as-is".
  const conds: ChangeCondition[] = [{ text: "loader <= 0.5 MiB in flight", class: "conditional", source: "exp", holdsFor: ["dev0:k_b"] }];
  assert.equal(checkConditions(conds, "dev0:k_b").class, "conditional");
  assert.equal(checkConditions(conds, "dev1:k_b").class, "unknown");
  assert.equal(escapes(fastCert, { touches: ["L0.fast_arm"], effects: ["time"], conditions: conds }, "dev1:k_b").status, "unknown");
  const variants: ChangeVariant[] = [
    { where: { format: "fmt-a", rows: [1, 2, 3, 4] }, choice: "all-windows", saves: { value: 0.65, spread: 0.04, class: "predicted", source: "study-1" } },
    { where: { format: "fmt-b", rows: [1, 2, 3, 4] }, choice: "window-1", saves: { value: 0.25, spread: 0.03, class: "predicted", source: "study-1" } },
    { where: { format: "fmt-b", rows: [5, 6] }, choice: "as-is", saves: { value: 0, class: "proven", source: "identity" } },
  ];
  assert.ok(variants.some((v) => v.choice === "as-is"));
});

test("10. random-graph brute-force check: group limit never understates possible gain", () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
  const q = (value: number | null, unit: string, level: "measured" | "estimated" = "measured") =>
    ({ value, unit, level, source: "s" });
  const mkNode = (id: string, device: string, group: string) => ({
    id, device, group, layer: 0,
    time: { column: id, unit: "us", level: "measured" as const, source: "t" },
    floor: { ...q(null, "us", "estimated"), reason: "n" },
    bytes: q(null, "B", "estimated"),
    ops: q(null, "ops", "estimated"),
    hidden: false,
  });

  let tested = 0;
  let bad = 0;
  let usedLimit = 0;
  for (let k = 0; k < 250; k++) {
    const N = int(3, 7);
    const ids = Array.from({ length: N }, (_, i) => "n" + i);
    const g = new Set(ids.filter(() => rnd() < 0.45));
    if (g.size < 1 || g.size > 3) continue;
    const nodes = ids.map((id) => mkNode(id, g.has(id) ? "d0" : rnd() < 0.4 ? "d0" : "d1", g.has(id) ? "g" : "x" + id));
    const edges: ExecutionModel["edges"] = [];
    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        if (rnd() < 0.45) edges.push({ from: ids[i], to: ids[j], kind: "data", source: "p" });
      }
    }
    const steps = Array.from({ length: int(1, 3) }, () => Object.fromEntries(ids.map((id) => [id, int(5, 100)])));
    const T0 = steps.map((s) => ids.filter((i) => g.has(i)).reduce((a, i) => a + s[i], 0));
    const L = Math.max(1, Math.floor(Math.min(...T0) * (0.2 + 0.7 * rnd())));
    const m: ExecutionModel = {
      format: "loom.discover.model.v1", project: "p", package: { name: "a", hash: "b" },
      workload: { name: "w", chats: 1, promptLengths: [10], draftDepth: 1, sampling: "g" },
      anchor: { stepTime: { ...q(1, "us"), runs: 1 }, tokensPerStep: { ...q(1, "tok/step"), runs: 1 } },
      attribution: { profiledStepTime: q(1, "us"), overhead: { explained: q(0, "us"), unexplained: q(0, "us") } },
      devices: [...new Set(nodes.map((n) => n.device))].map((id) => ({ id, kind: "gpu" as const, exclusive: true, capacities: {} })),
      nodes, edges, residents: [], assumptions: [],
    };
    const csv = ["rows,accepted,text," + ids.join(","), ...steps.map((s, i) => `1,1,t${i},` + ids.map((x) => s[x]).join(","))].join("\n") + "\n";
    let rep;
    try {
      rep = analyzeLimits(m, parseTable(csv), {
        targets: [5],
        groupLimits: [{ device: "d0", group: "g", bytes: L, rateBytesPerSec: 1e6, rateClass: "proven", source: "s" }],
      });
    } catch (e) {
      if (!/refus|invalid|order/i.test((e as Error).message)) throw e;
      continue;
    }
    const fam = rep.families.find((x) => x.group === "g");
    if (!fam || fam.gainAtLimit == null) continue;
    tested++;
    const path = (t: Record<string, number>) => {
      const end: Record<string, number> = {};
      let ms = 0;
      for (const id of ids) {
        const st = Math.max(0, ...edges.filter((x) => x.to === id).map((x) => end[x.from]));
        end[id] = st + t[id];
        ms = Math.max(ms, end[id]);
      }
      return ms;
    };
    let now = 0;
    let best = 0;
    const G = ids.filter((i) => g.has(i));
    const M = 24;
    for (const s of steps) {
      now += path(s);
      let b = Infinity;
      const go = (i: number, left: number, t: Record<string, number>) => {
        if (i === G.length - 1) {
          b = Math.min(b, path({ ...t, [G[i]]: (left / M) * L }));
          return;
        }
        for (let x = 0; x <= left; x++) go(i + 1, left - x, { ...t, [G[i]]: (x / M) * L });
      };
      go(0, M, { ...s });
      best += b;
    }
    const possible = now / best - 1;
    if (fam.gainAtLimit < possible - 1e-6) bad++;
    if (fam.gainAtLimit < fam.gainAtZero! - 1e-9) usedLimit++;
  }
  assert.ok(tested >= 120, `expected >= 120 tested random models, got ${tested}`);
  assert.equal(bad, 0, `tool understated possible gain on ${bad}/${tested} random graphs`);
  assert.ok(usedLimit > 0, "expected group limit to tighten at least one random model");
});
