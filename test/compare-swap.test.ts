// lib/warm.ts against test/fixtures/fake_server.py, which knows the variants API (no GPU, made-up
// numbers): real scripts/loom/variantswap.py calls, a real server process, the real staging and selecting, read from
// the server's own log.
//
//   REPO=$PWD <track>/run-tests.sh OUT.tap test/compare-swap.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { checkSwap, openWarmPair } from "../lib/warm.ts";
import { tmp } from "./helpers.ts";

const PERF = path.resolve(new URL("./fixtures/fake_compare_perf.py", import.meta.url).pathname);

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
  return { root, ws, cfg, lines, file: path.join(root, "out", "compare.json") };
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
