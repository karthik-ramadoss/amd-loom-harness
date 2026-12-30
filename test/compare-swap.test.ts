// lib/compare.ts and lib/warm.ts against test/fixtures/fake_server.py, which knows the variants API (no GPU, made-up
// numbers): real scripts/loom/variantswap.py calls, a real server process, the real staging and selecting. What each
// start must do is read from the server's own log.
//
//   REPO=$PWD <track>/run-tests.sh OUT.tap test/compare-swap.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { formatJudged, judge, runCompare, startOrders } from "../lib/compare.ts";
import { checkSwap, openWarmPair } from "../lib/warm.ts";
import { tmp } from "./helpers.ts";

const PERF = path.resolve(new URL("./fixtures/fake_compare_perf.py", import.meta.url).pathname);
const LAUNCH = path.resolve(new URL("../scripts/launch.mjs", import.meta.url).pathname);

/** A package the variants check accepts: kernels may differ between packages, nothing else. `step` is its made-up step time. */
function pkg(root: string, name: string, o: { kernel?: number; step?: number; salt?: string; card?: object } = {}): string {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, "program"), { recursive: true });
  fs.writeFileSync(path.join(dir, "program/kernel.loom"), `kernel.def @k() {\n  %0 = arith.constant ${o.kernel ?? 1} : i32\n  return\n}\n`);
  const card = { schema_version: 1, model: { id: "m0" }, services: { chat: { kind: "text" } }, variants: { v0: {} }, presets: { p0: { variant: "v0", programs: "main" } }, programs: { main: { directory: "program", config: { tile: 16 }, libraries: ["program/kernel.loom"] } }, ...o.card };
  fs.writeFileSync(path.join(dir, "model.json"), JSON.stringify(card));
  fs.writeFileSync(path.join(dir, "m.txt"), JSON.stringify({ step_ms: o.step ?? 10 }));
  if (o.salt) fs.writeFileSync(path.join(dir, "salt.txt"), o.salt);
  return dir;
}

function setup(extra: Record<string, unknown> = {}) {
  const root = tmp("compare-swap-");
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws);
  const log = path.join(root, "server.log");
  process.env.FAKE_SERVE_LOG = log;
  const cfg = resolveConfig({ workspace: ws, stateDir: path.join(root, "state"), commands: { perf: `python3 ${PERF} {pkg}` }, measure: { primary: ["step_ms"] }, thermal: { maxStartC: 1000, timeoutS: 1 }, ...extra }, { cwd: ws });
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").trim().split("\n") : []);
  return { root, ws, cfg, lines, file: path.join(root, "out", "compare.json"), deps: { cfg, run: defaultRunner, probe: { tempC: () => 40 }, sleep: async () => {} } };
}

test("openWarmPair stages several packages in the order given and selects them by name, from one state", async () => {
  const s = setup();
  const [base, n, p] = [pkg(s.root, "base"), pkg(s.root, "n", { kernel: 2, step: 9 }), pkg(s.root, "p", { kernel: 3, step: 11 })];
  const warmLegs: string[] = [];
  const o = await openWarmPair({
    serveCmd: () => `python3 ${PERF} ${base} --serve`,
    cwd: s.ws,
    env: {},
    memAvailable: async () => undefined,
    headroomGiB: 0,
    allowDual: false,
    swap: {
      champPkg: base, trialPkg: base, tmpRoot: path.join(s.root, "tmp"),
      stage: [{ arm: "P", pkg: p }, { arm: "D", pkg: base }, { arm: "N", pkg: n }],
      warmLeg: async (url) => (warmLegs.push(url), { ok: true, metrics: {} }),
    },
  });
  assert.ok(o.ok, o.ok ? "" : o.detail);
  const pair = o.pair;
  try {
    assert.equal(warmLegs.length, 1, "one warm-up, on the server's own start");
    assert.deepEqual(s.lines(), [`stage ${p}`, `stage ${base}`, `stage ${n}`], "staged in the order given");
    // Every switch names the variant it expects to leave: a state that forgot one switch would be refused (409).
    for (const arm of ["N", "D", "P", "P", "D", "N", "N", "P"]) assert.deepEqual(await pair.select!(arm), { ok: true }, arm);
    assert.deepEqual(s.lines().slice(3), [n, base, p, base, n, p].map((d) => `select ${d}`), "a repeated arm is not switched again");
    const bad = await pair.select!("Z");
    assert.equal(bad.ok, false);
  } finally {
    await pair.close();
  }
});

test("checkSwap: the reason a package cannot be swapped, without starting a server", async () => {
  const s = setup();
  const [base, same, other] = [pkg(s.root, "base"), pkg(s.root, "same", { kernel: 2 }), pkg(s.root, "other", { card: { variants: { v0: { x: 1 } } } })];
  const spec = (stage: Array<{ arm: string; pkg: string }>) => ({ champPkg: base, trialPkg: base, tmpRoot: path.join(s.root, "tmp"), stage, warmLeg: async () => ({ ok: true as const, metrics: {} }) });
  const o = { serveCmd: () => `python3 ${PERF} ${base} --serve`, cwd: s.ws, env: {} };
  assert.deepEqual(await checkSwap(o, spec([{ arm: "D", pkg: base }, { arm: "N", pkg: same }])), { ok: true });
  const no = await checkSwap(o, spec([{ arm: "N", pkg: same }, { arm: "P", pkg: other }]));
  assert.deepEqual(no, { ok: false, detail: "model.json differs outside program .loom libraries" });
  assert.deepEqual(s.lines(), [], "no server was started");
});

test("a comparison on the fake server: staged in the starts' orders, one warm-up, the palindrome, the numbers of the arms that ran", async () => {
  const s = setup();
  const [base, n, p] = [pkg(s.root, "base", { step: 10 }), pkg(s.root, "n", { kernel: 2, step: 9 }), pkg(s.root, "p", { kernel: 3, step: 11, salt: "other words" })];
  const dir: Record<string, string> = { D: base, N: n, P: p };
  const r = await runCompare(s.deps, { base, candidates: [n, p], file: s.file, starts: 4, retries: 0 });
  assert.equal(r.stopped, "done");
  // The server's own account of each start: stage, stage, stage, the warm-up on its start, then a select on each change of arm.
  const expected: string[] = [];
  for (let i = 0; i < 4; i++) {
    const { stage, run } = startOrders(["D", "N", "P"], i);
    expected.push(...[...stage].map((id) => `stage ${dir[id]}`), `measure ${base}`);
    let current = "A";
    for (const id of run) {
      if (id !== current) expected.push(`select ${dir[id]}`);
      expected.push(`measure ${dir[id]}`);
      current = id;
    }
  }
  assert.deepEqual(s.lines(), expected);
  for (const st of r.file.starts) {
    assert.deepEqual(st.legs.map((l) => l.metrics.step_ms), [...st.run].map((id) => ({ D: 10, N: 9, P: 11 })[id]!));
    assert.equal(st.warmup?.metrics.step_ms, 10);
  }
  const j = judge(JSON.parse(fs.readFileSync(s.file, "utf-8")));
  assert.deepEqual(j.words, { D: true, N: true, P: false }, "P answers in other words");
  const v = (arm: string, vs: string) => j.pairs.find((x) => x.arm === arm && x.vs === vs)!;
  assert.deepEqual([v("N", "D").diff, v("N", "D").margin, v("N", "D").verdict], [-1, 0, "faster"]);
  assert.deepEqual([v("P", "D").diff, v("P", "D").verdict], [1, "words differ"]);
  assert.equal(v("P", "N").verdict, "words differ");
  assert.equal(j.reusedAll, undefined, "both candidates' kernels were compiled");
});

test("a candidate for which the server compiled nothing anew is named: it may be the base compared with itself", async () => {
  const s = setup();
  const [base, n, p] = [pkg(s.root, "base", { step: 10 }), pkg(s.root, "n", { step: 10 }), pkg(s.root, "p", { kernel: 3, step: 9 })];
  const r = await runCompare(s.deps, { base, candidates: [n, p], file: s.file, starts: 1, retries: 0 });
  assert.deepEqual(r.file.starts[0].reusedAll, ["N"], "not the base copy, which always reuses them");
  assert.match(formatJudged(judge(r.file)), /^N: the server compiled no kernel anew\. That is right when only command\.def bodies differ/m);
});

test("packages that cannot be swapped: stopped with the reason, nothing started, no file", async () => {
  const s = setup();
  const [base, other] = [pkg(s.root, "base"), pkg(s.root, "other", { card: { variants: { v0: { x: 1 } } } })];
  await assert.rejects(runCompare(s.deps, { base, candidates: [other], file: s.file }), /cannot be swapped inside one server.*separate servers: model\.json differs outside program \.loom libraries/);
  assert.deepEqual(s.lines(), []);
  assert.equal(fs.existsSync(s.file), false);
});

test("loom-pi compare: a run from the command line, then judge on its file", () => {
  const s = setup();
  fs.writeFileSync(path.join(s.ws, "loom-distro.json"), JSON.stringify({ workspace: ".", stateDir: "state", commands: { perf: `python3 ${PERF} {pkg}` }, measure: { primary: ["step_ms"] }, thermal: { maxStartC: 1000, timeoutS: 1 } }));
  const [base, n] = [pkg(s.root, "base"), pkg(s.root, "n", { kernel: 2, step: 9 })];
  const cli = (...a: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", LAUNCH, "compare", ...a], { cwd: s.ws, encoding: "utf-8", env: { ...process.env, FAKE_SERVE_LOG: path.join(s.root, "server.log") } });
  const run = cli(base, n, "--starts", "1", "--out", s.file);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /1 of 1 starts \(4 needed for a verdict\)/);
  assert.match(run.stdout, /N vs D {2}step_ms {2}-1\.0000 ± n\/a \(-10\.000%\) {2}no verdict/);
  assert.match(run.stdout, new RegExp(`result file: ${s.file}`));
  assert.match(run.stderr, /start 1\/1: staged DN, run NDDN/);
  const judged = cli("judge", s.file, "--json");
  assert.equal(judged.status, 0, judged.stderr);
  assert.equal(JSON.parse(judged.stdout).pairs[0].diff, -1);
  const usage = cli(base);
  assert.notEqual(usage.status, 0);
  assert.match(usage.stderr, /usage: loom-pi compare BASE CAND/);
  const nope = cli(base, pkg(s.root, "other", { card: { variants: { v0: { x: 1 } } } }), "--out", path.join(s.root, "none.json"));
  assert.notEqual(nope.status, 0);
  assert.match(nope.stderr, /cannot be swapped inside one server/);
});
