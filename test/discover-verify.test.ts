// Deterministic tests for `discover verify` (lib/discover/verify.ts) and `proofs/build.sh`.
// Suite stays green without Lean: real-checker tests skip cleanly when check_cert isn't built.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeLimits, type GroupLimitSpec } from "../lib/discover/limits.ts";
import { MODEL_FORMAT_VERSION, type ExecutionModel, type Quantity, parseTable } from "../lib/discover/model.ts";
import { buildCertV2, formatVerifyReport, resolveChecker, verifyLimits } from "../lib/discover/verify.ts";
import { tmp } from "./helpers.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCH = path.join(REPO, "scripts/launch.mjs");
const BUILD_SH = path.join(REPO, "proofs/build.sh");
const REAL_CHECKER = resolveChecker();

const q = (value: number | null, unit: string, level: Quantity["level"] = "measured", source = "s"): Quantity => ({ value, unit, level, source });
const mkNode = (id: string, device: string, group: string, extra: Partial<ExecutionModel["nodes"][number]> = {}): ExecutionModel["nodes"][number] => ({
  id, device, group, layer: 0,
  time: { column: id, unit: "us", level: "measured", source: "t" },
  floor: { ...q(null, "us", "estimated"), reason: "none" },
  bytes: q(null, "B", "estimated"), ops: q(null, "ops", "estimated"), hidden: false,
  ...extra,
});
const mkModel = (nodes: ExecutionModel["nodes"], edges: ExecutionModel["edges"], devices?: ExecutionModel["devices"]): ExecutionModel => ({
  format: MODEL_FORMAT_VERSION, project: "verify-test", package: { name: "pkg", hash: "0000" },
  workload: { name: "w", chats: 1, promptLengths: [64], draftDepth: 1, sampling: "greedy" },
  anchor: { stepTime: { ...q(100, "us"), runs: 1 }, tokensPerStep: { ...q(1, "tok/step"), runs: 1 } },
  attribution: { profiledStepTime: q(100, "us"), overhead: { explained: q(0, "us"), unexplained: q(0, "us") } },
  devices: devices ?? [...new Set(nodes.map((n) => n.device))].map((id) => ({ id, kind: "gpu" as const, exclusive: true, capacities: {} })),
  nodes, edges, residents: [], assumptions: [],
});

function makeFakeChecker(dir: string, mode: "accept" | "refuse" | "mismatch"): string {
  const fp = path.join(dir, `fake_${mode}.mjs`);
  const body = `#!/usr/bin/env node
import fs from "node:fs";
const toks = fs.readFileSync(process.argv[2], "utf-8").trim().split(/\\s+/);
if (toks[0] !== "v2") { console.error("parse error"); process.exit(2); }
let i = 1; const next = () => BigInt(toks[i++]);
const N = Number(next()), E = Number(next()), C = Number(next()), S = Number(next()), P = next();
const preds = Array.from({ length: N }, () => []);
for (let e = 0; e < E; e++) { const a = Number(next()), b = Number(next()); preds[b].push(a); }
const ord = Array.from({ length: N }, () => Number(next()));
const ch = new Set(Array.from({ length: C }, () => Number(next())));
let tot = 0n, base = 0n;
for (let s = 0; s < S; s++) {
  const ns = Array.from({ length: N }, () => next());
  const lim = next(), lam = next(), k = Number(next());
  let wt = 0n, wk = 0n;
  for (let j = 0; j < k; j++) {
    const w = next(), len = Number(next()); wt += w;
    let ks = 0n; for (let t = 0; t < len; t++) { const u = Number(next()); if (!ch.has(u)) ks += ns[u]; }
    wk += w * ks;
  }
  tot += (wk + lam * lim) / wt;
  const end = new Array(N).fill(0n); let ms = 0n;
  for (const u of ord) { let st = 0n; for (const p of preds[u]) if (end[p] > st) st = end[p]; end[u] = st + ns[u]; if (end[u] > ms) ms = end[u]; }
  base += ms;
}
const mode = ${JSON.stringify(mode)};
if (mode === "refuse") { console.log(\`check=false nodes=\${N} changed=\${C} steps=\${S}/\${S} percent=\${P} chain_ns=\${tot} today_ns=\${base}\`); process.exit(1); }
const ok = mode === "accept" ? base * 100n < tot * (100n + P) : true;
const outTot = mode === "mismatch" ? tot + 999999n : tot;
console.log(\`check=\${ok} nodes=\${N} changed=\${C} steps=\${S}/\${S} percent=\${P} chain_ns=\${outTot} today_ns=\${base}\`);
if (!ok) process.exit(1);
`;
  fs.writeFileSync(fp, body, { mode: 0o755 });
  return fp;
}

function chain4Model() {
  const nodes = [mkNode("p0", "dev0", "fixed"), mkNode("g1", "dev0", "target"), mkNode("g2", "dev0", "target"), mkNode("p1", "dev0", "fixed")];
  const edges: ExecutionModel["edges"] = [
    { from: "p0", to: "g1", kind: "data", source: "s" },
    { from: "g1", to: "g2", kind: "data", source: "s" },
    { from: "g2", to: "p1", kind: "data", source: "s" },
  ];
  const table = parseTable("rows,accepted,text,p0,g1,g2,p1\n1,1,t0,40,20,20,40\n1,1,t1,50,30,30,50\n");
  const spec: GroupLimitSpec = { device: "dev0", group: "target", bytes: 36_000_000, rateBytesPerSec: 1e12, rateClass: "proven", source: "spec" };
  return { model: mkModel(nodes, edges), table, spec };
}

test("1. numbers file of a small made-up model matches fixed expected file byte-for-byte + weakening rounding", () => {
  const { model, table, spec } = chain4Model();
  const built = buildCertV2(model, table, "dev0", "target", 20, { downTo: "limit", groupLimit: spec });
  const expected = [
    "v2",
    "4 3 2 2 20",
    "0 1",
    "1 2",
    "2 3",
    "0 1 2 3",
    "1 2",
    "40000 20000 20000 40000",
    "36000 1 1",
    "1 4 0 1 2 3",
    "50000 30000 30000 50000",
    "36000 1 1",
    "1 4 0 1 2 3",
    "",
  ].join("\n");
  assert.equal(built.text, expected);
  assert.equal(built.totNs, 252000n);
  assert.equal(built.baseNs, 280000n);

  // Fractional-ns durations: on-chain kept node floors (10000), changed & off-chain nodes ceil (5001, 8001).
  const fracNodes = [mkNode("kept", "dev0", "k"), mkNode("chg", "dev0", "c"), mkNode("side", "dev1", "s")];
  const fracEdges: ExecutionModel["edges"] = [{ from: "kept", to: "chg", kind: "data", source: "s" }];
  const fracTable = parseTable("rows,accepted,text,kept,chg,side\n1,1,t0,10.0004,5.0004,8.0004\n");
  const fb = buildCertV2(mkModel(fracNodes, fracEdges), fracTable, "dev0", "c", 100);
  const lines = fb.text.trim().split("\n");
  assert.equal(lines[5], "10000 5001 8001", "on-chain kept node must floor, changed & off-chain must ceil");
  assert.equal(fb.totNs, 10000n);
  assert.equal(fb.baseNs, 15001n);
  // True ratio 10000.4 / 15000.8 = 0.666657778..., rounded ratio 10000 / 15001 = 0.666622225... (strictly weaker).
  assert.ok(Number(fb.totNs) / Number(fb.baseNs) <= 10000.4 / 15000.8);
});

test("2. all four verdicts (proved, refused, outside Lean, not checked), exit codes 0/1/3, CLI, and build.sh", () => {
  const dir = tmp("disc-verify-");
  const acceptChk = makeFakeChecker(dir, "accept");
  const refuseChk = makeFakeChecker(dir, "refuse");
  const mismatchChk = makeFakeChecker(dir, "mismatch");
  const { model, table, spec } = chain4Model();

  // (a) proved -> exit 0, chain & today match ours.
  const rOk = verifyLimits(model, table, { targets: [20], groupLimits: [spec], checker: acceptChk });
  assert.equal(rOk.exitCode, 0);
  assert.equal(rOk.counts.proved, 1);
  assert.equal(rOk.exclusions[0].status, "proved");
  assert.equal(rOk.exclusions[0].checker?.chainNs, 126000);
  assert.equal(rOk.exclusions[0].checker?.todayNs, 140000);
  const txtOk = formatVerifyReport(rOk);
  assert.match(txtOk, /proved/);
  assert.match(txtOk, /ours 126\.000 us/);

  // (b) refused (checker says false) -> exit 1, file kept on disk and printed.
  const keepDir = path.join(dir, "kept");
  const rBad = verifyLimits(model, table, { targets: [20], groupLimits: [spec], checker: refuseChk, keepDir });
  assert.equal(rBad.exitCode, 1);
  assert.equal(rBad.counts.refused, 1);
  const keptFile = rBad.exclusions[0].filePath!;
  assert.ok(keptFile && fs.existsSync(keptFile), "refused numbers file must be kept on disk");
  assert.ok(fs.readFileSync(keptFile, "utf-8").startsWith("v2\n"));
  assert.ok(formatVerifyReport(rBad).includes(keptFile));

  // (b2) refused when checker returns check=true with numbers disagreeing beyond rounding.
  const rMis = verifyLimits(model, table, { targets: [20], groupLimits: [spec], checker: mismatchChk, keepDir });
  assert.equal(rMis.exitCode, 1);
  assert.equal(rMis.exclusions[0].status, "refused");
  assert.ok(rMis.exclusions[0].filePath && fs.existsSync(rMis.exclusions[0].filePath));

  // (c) outside Lean: calibrated/conditional rate, hidden overlap, parallel per-node floors, non-integer target.
  const calSpec: GroupLimitSpec = { ...spec, rateClass: "conditional", source: "calibrated-bench" };
  const rCal = verifyLimits(model, table, { targets: [20], groupLimits: [calSpec], checker: acceptChk });
  assert.equal(rCal.exitCode, 0);
  assert.equal(rCal.counts.proved, 0);
  assert.equal(rCal.counts.outsideLean, 1);
  assert.equal(rCal.exclusions[0].status, "outside Lean");
  assert.match(rCal.exclusions[0].reason ?? "", /conditional.*not proven\. To cover it: .+\./);

  // Hidden overlap on exclusive device: overlap goes into today's numbers and the checker decides
  // for EVERY family in the model (including non-hidden families like `tail`).
  // prog = 100->98 (+2.04%), prof = 106->102 (+3.92%), overlap-inflated = 106->98 (+8.16%):
  // at +5%, checker rejects -> outside Lean with missing amount; at +10%, checker accepts -> proved with overlap note.
  const ovNodes = [
    mkNode("main", "gpu0", "other"),
    mkNode("h_other", "gpu0", "other", { hidden: true }),
    mkNode("hid", "gpu0", "fam", { hidden: true }),
    mkNode("vis", "gpu0", "fam"),
    mkNode("tail", "gpu0", "clean"),
  ];
  const ovEdges: ExecutionModel["edges"] = [
    { from: "main", to: "vis", kind: "order", source: "prog" },
    { from: "vis", to: "tail", kind: "order", source: "prog" },
    { from: "main", to: "h_other", kind: "order", source: "prof", profilerOnly: true },
    { from: "h_other", to: "hid", kind: "order", source: "prof", profilerOnly: true },
    { from: "hid", to: "vis", kind: "order", source: "prof", profilerOnly: true },
  ];
  const ovTable = parseTable("rows,accepted,text,main,h_other,hid,vis,tail\n1,1,t0,96,4,2,2,2\n");
  const rOv = verifyLimits(mkModel(ovNodes, ovEdges), ovTable, { targets: [5, 10], checker: acceptChk });
  const ov5 = rOv.exclusions.find((e) => e.group === "fam" && e.targetPct === 5)!;
  const ov10 = rOv.exclusions.find((e) => e.group === "fam" && e.targetPct === 10)!;
  const cl5 = rOv.exclusions.find((e) => e.group === "clean" && e.targetPct === 5)!;
  const cl10 = rOv.exclusions.find((e) => e.group === "clean" && e.targetPct === 10)!;
  assert.equal(ov5.status, "outside Lean");
  assert.match(ov5.reason ?? "", /hidden overlap.*missing .*To cover it: .+\./);
  assert.equal(ov10.status, "proved");
  assert.equal(ov10.hiddenOverlap?.overlapNs, 6000);
  assert.equal(cl5.status, "outside Lean");
  assert.equal(cl10.status, "proved");
  assert.equal(cl10.hiddenOverlap?.overlapNs, 6000);
  assert.match(formatVerifyReport(rOv), /holds even if all 6\.000 us of hidden overlap count/);

  // Multi-part per-node floor on parallel nodes (same device+group): a || b, both proved floors 45 us on 50 us (+11.1% < +20%).
  const parNodes = [
    mkNode("a", "d0", "g", { floor: { ...q(45, "us", "proved"), reason: "bw" } }),
    mkNode("b", "d0", "g", { floor: { ...q(45, "us", "proved"), reason: "bw" } }),
  ];
  const parDevs: ExecutionModel["devices"] = [{ id: "d0", kind: "gpu", exclusive: false, capacities: {} }];
  const parTable = parseTable("rows,accepted,text,a,b\n1,1,t0,50,50\n");
  const rPar = verifyLimits(mkModel(parNodes, [], parDevs), parTable, { targets: [20], checker: acceptChk });
  assert.equal(rPar.exclusions[0].status, "outside Lean");
  assert.match(rPar.exclusions[0].reason ?? "", /per-node floors.*parallel.*To cover it: .+\./);

  // Non-integer target.
  const rFrac = verifyLimits(model, table, { targets: [20.5], groupLimits: [spec], checker: acceptChk });
  assert.equal(rFrac.exclusions[0].status, "outside Lean");
  assert.match(rFrac.exclusions[0].reason ?? "", /non-integer.*To cover it: .+\./);

  // (d) not checked -> exit 3, and lookup priority (--checker > LOOM_LEAN_CHECKER > default).
  const missing = path.join(dir, "does_not_exist");
  assert.equal(resolveChecker(missing, { LOOM_LEAN_CHECKER: acceptChk }), null);
  assert.equal(resolveChecker(undefined, { LOOM_LEAN_CHECKER: acceptChk }), acceptChk);
  const rNo = verifyLimits(model, table, { targets: [20], groupLimits: [spec], checker: missing });
  assert.equal(rNo.exitCode, 3);
  assert.equal(rNo.counts.notChecked, 1);
  assert.equal(rNo.exclusions[0].status, "not checked");

  // (e) CLI wiring: exit 0 / 1 / 3 via `scripts/launch.mjs discover verify`.
  const mf = path.join(dir, "m.json"), tf = path.join(dir, "t.csv"), lf = path.join(dir, "l.json");
  fs.writeFileSync(mf, JSON.stringify(model));
  fs.writeFileSync(tf, "rows,accepted,text,p0,g1,g2,p1\n1,1,t0,40,20,20,40\n1,1,t1,50,30,30,50\n");
  fs.writeFileSync(lf, JSON.stringify([spec]));
  const cli = (chk: string, extra: string[] = []) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", LAUNCH, "discover", "verify", mf, tf, "--target", "20", "--limits", lf, "--checker", chk, ...extra], { encoding: "utf-8" });
  const c0 = cli(acceptChk, ["--json"]);
  assert.equal(c0.status, 0, c0.stderr);
  assert.equal(JSON.parse(c0.stdout).counts.proved, 1);
  const c1 = cli(refuseChk);
  assert.equal(c1.status, 1);
  assert.match(c1.stdout, /refused.*file:/);
  const c3 = cli(missing);
  assert.equal(c3.status, 3);
  assert.match(c3.stdout, /not checked/);

  // (f) proofs/build.sh reports clearly when lake/lean is missing without downloading anything.
  const bMiss = spawnSync("bash", [BUILD_SH], { encoding: "utf-8", env: { PATH: "/bin", LOOM_LEAN_SH: "" } });
  assert.notEqual(bMiss.status, 0);
  assert.match(bMiss.stderr, /missing Lean toolchain/i);
});

test("3. real check_cert accepts valid v2 cert and refuses all 5 tampered copies", { skip: !REAL_CHECKER && "check_cert not built" }, () => {
  const dir = tmp("disc-tamper-");
  const { model, table, spec } = chain4Model();
  const base = buildCertV2(model, table, "dev0", "target", 20, { downTo: "limit", groupLimit: spec }).text;
  const run = (name: string, text: string) => {
    const fp = path.join(dir, `${name}.txt`);
    fs.writeFileSync(fp, text);
    return spawnSync(REAL_CHECKER!, [fp], { encoding: "utf-8" });
  };

  const ok = run("valid", base);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /check=true\b.*\bchain_ns=252000\s+today_ns=280000/);

  const ls = base.trimEnd().split("\n");
  // 1) edge removed (drop `1 2` and decrement E 3->2).
  const tEdge = [...ls]; tEdge[1] = "4 2 2 2 20"; tEdge.splice(3, 1);
  // 2) step missing (drop step 1's 3 lines while header still says S=2).
  const tStep = ls.slice(0, ls.length - 3);
  // 3) time changed (raise changed node g1 from 20000 to 90000 -> today becomes 350000, +38.9% > +20%).
  const tTime = [...ls]; tTime[7] = "40000 90000 20000 40000";
  // 4) changed list extended (add node 0 to changed, |ch| 2->3).
  const tChg = [...ls]; tChg[1] = "4 3 3 2 20"; tChg[6] = "0 1 2";
  // 5) limit raised (step 0 groupLimit 36000 -> 40001, above sum(changed)=40000).
  const tLim = [...ls]; tLim[8] = "40001 1 1";

  for (const [name, text] of [
    ["edge_removed", `${tEdge.join("\n")}\n`],
    ["step_missing", `${tStep.join("\n")}\n`],
    ["time_changed", `${tTime.join("\n")}\n`],
    ["changed_extended", `${tChg.join("\n")}\n`],
    ["limit_raised", `${tLim.join("\n")}\n`],
  ] as const) {
    const r = run(name, text);
    assert.notEqual(r.status, 0, `expected tamper '${name}' to be refused, got: ${r.stdout}`);
    assert.match(r.stdout, /check=false/, `tamper '${name}' stdout: ${r.stdout}`);
  }

  // Real check_cert also decides hidden-overlap-inflated certs directly (+5% outside Lean, +10% proved).
  const ovNodes = [mkNode("main", "gpu0", "other"), mkNode("h_other", "gpu0", "other", { hidden: true }), mkNode("hid", "gpu0", "fam", { hidden: true }), mkNode("vis", "gpu0", "fam")];
  const ovEdges: ExecutionModel["edges"] = [
    { from: "main", to: "vis", kind: "order", source: "prog" },
    { from: "main", to: "h_other", kind: "order", source: "prof", profilerOnly: true },
    { from: "h_other", to: "hid", kind: "order", source: "prof", profilerOnly: true },
    { from: "hid", to: "vis", kind: "order", source: "prof", profilerOnly: true },
  ];
  const ovRes = verifyLimits(mkModel(ovNodes, ovEdges), parseTable("rows,accepted,text,main,h_other,hid,vis\n1,1,t0,98,4,2,2\n"), { targets: [5, 10], checker: REAL_CHECKER! });
  assert.equal(ovRes.counts.refused, 0);
  assert.equal(ovRes.exclusions.find((e) => e.group === "fam" && e.targetPct === 5)?.status, "outside Lean");
  const ov10 = ovRes.exclusions.find((e) => e.group === "fam" && e.targetPct === 10)!;
  assert.equal(ov10.status, "proved");
  assert.equal(ov10.hiddenOverlap?.overlapNs, 6000);
});

test("4. real check_cert agrees with analyzeLimits on 300 random small models (fixed seed)", { skip: !REAL_CHECKER && "check_cert not built" }, () => {
  const dir = tmp("disc-rand300-");
  const certFile = path.join(dir, "cand.v2.txt");
  let seed = 20261230;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));

  let modelsChecked = 0, excludedProved = 0, openRefused = 0, limitExcluded = 0, mismatches = 0;
  for (let mIdx = 0; mIdx < 300; mIdx++) {
    const N = int(3, 7), S = int(1, 3);
    const ids = Array.from({ length: N }, (_, i) => `n${i}`);
    const gIdx = new Set<number>([int(0, N - 1)]);
    const gTarget = int(1, Math.min(3, N - 1));
    while (gIdx.size < gTarget) gIdx.add(int(0, N - 1));
    const nodes = ids.map((id, i) => mkNode(id, gIdx.has(i) ? "d0" : "d1", gIdx.has(i) ? "g" : "other"));
    const edges: ExecutionModel["edges"] = [];
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) if (rnd() < 0.45) edges.push({ from: ids[i], to: ids[j], kind: "data", source: "p" });
    const steps = Array.from({ length: S }, () => ids.map(() => int(5, 100)));
    const minG = Math.min(...steps.map((st) => [...gIdx].reduce((a, i) => a + st[i], 0)));
    const useLim = rnd() < 0.6 && minG >= 2;
    const limUs = useLim ? int(1, minG) : 0;
    const groupLimits: GroupLimitSpec[] | undefined = useLim
      ? [{ device: "d0", group: "g", bytes: limUs * 1000, rateBytesPerSec: 1e9, rateClass: "proven", source: "spec" }]
      : undefined;
    const csv = [`rows,accepted,text,${ids.join(",")}`, ...steps.map((st, s) => `1,1,t${s},${st.join(",")}`)].join("\n") + "\n";
    const model = mkModel(nodes, edges), table = parseTable(csv);
    const targets = [5, 10, 20];
    const rep = analyzeLimits(model, table, { targets, groupLimits });
    const vRep = verifyLimits(model, table, { targets, groupLimits, checker: REAL_CHECKER!, report: rep });
    assert.equal(vRep.counts.refused, 0, `model ${mIdx} had refused exclusion: ${formatVerifyReport(vRep)}`);
    assert.equal(vRep.counts.outsideLean, 0, `model ${mIdx} unexpected outside Lean`);

    const fam = rep.families.find((f) => f.device === "d0" && f.group === "g")!;
    for (const p of targets) {
      const out = fam.targets[p];
      if (out.status === "excluded") {
        const ve = vRep.exclusions.find((e) => e.device === "d0" && e.group === "g" && e.targetPct === p)!;
        assert.equal(ve.status, "proved");
        excludedProved++;
        if (ve.downTo === "limit") limitExcluded++;
      } else if (out.status === "open") {
        const built = buildCertV2(model, table, "d0", "g", p, { downTo: useLim ? "limit" : "zero", groupLimit: groupLimits?.[0] });
        fs.writeFileSync(certFile, built.text);
        const r = spawnSync(REAL_CHECKER!, [certFile], { encoding: "utf-8" });
        if (r.status === 0 || !/check=false/.test(r.stdout)) mismatches++;
        else openRefused++;
      }
    }
    modelsChecked++;
  }
  assert.equal(modelsChecked, 300);
  assert.equal(mismatches, 0, `${mismatches} open targets were falsely accepted by check_cert`);
  assert.ok(excludedProved >= 100, `expected >= 100 excluded-proved checks, got ${excludedProved}`);
  assert.ok(openRefused >= 100, `expected >= 100 open-refused checks, got ${openRefused}`);
  assert.ok(limitExcluded >= 15, `expected >= 15 group-limit exclusions, got ${limitExcluded}`);

  // Also test 30 fractional-ns random models: rounding can only weaken (never falsely accept an open target).
  let fracOpenFalseAccept = 0;
  for (let k = 0; k < 30; k++) {
    const N = 4, ids = ["n0", "n1", "n2", "n3"];
    const nodes = [mkNode("n0", "d0", "x0"), mkNode("n1", "d0", "g"), mkNode("n2", "d0", "g"), mkNode("n3", "d0", "x3")];
    const edges: ExecutionModel["edges"] = [{ from: "n0", to: "n1", kind: "data", source: "p" }, { from: "n1", to: "n2", kind: "data", source: "p" }, { from: "n2", to: "n3", kind: "data", source: "p" }];
    const row = ids.map(() => (int(10, 80) + int(1, 9999) / 10000).toFixed(4));
    const table = parseTable(`rows,accepted,text,${ids.join(",")}\n1,1,t0,${row.join(",")}\n`);
    const model = mkModel(nodes, edges);
    const rep = analyzeLimits(model, table, { targets: [10] });
    const out = rep.families.find((f) => f.group === "g")!.targets[10];
    if (out.status === "open") {
      const built = buildCertV2(model, table, "d0", "g", 10);
      fs.writeFileSync(certFile, built.text);
      const r = spawnSync(REAL_CHECKER!, [certFile], { encoding: "utf-8" });
      if (r.status === 0) fracOpenFalseAccept++;
    }
  }
  assert.equal(fracOpenFalseAccept, 0, "weakening rounding must never falsely exclude an open target");
});
