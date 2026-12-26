// Integration tests for R9 single-server kernel swap (lib/warm.ts + lib/trial.ts + scripts/loom/variantswap.py).
// Run via: REPO=$PWD/loom-harness ../../run-tests.sh OUT.tap test/warm-swap.test.ts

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
import { swapEnabledForPerf } from "../lib/warm.ts";

const REPO = path.resolve(new URL("..", import.meta.url).pathname);

function writeFixture(dir: string): string {
  const script = path.join(dir, "swap-perf.mjs");
  fs.writeFileSync(
    script,
    `import * as fs from "node:fs";
import * as http from "node:http";
const [pkg, log, ...rest] = process.argv.slice(2);
const note = (s) => fs.appendFileSync(log, s + "\\n");
const mode = process.env.FAKE_MODE || "ok";
if (rest.includes("--serve")) {
  let selected = 1, n = 1, leg = 0, sels = 0;
  const variantPkg = { 1: pkg };
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.method === "GET" && req.url === "/v1/models") return send(200, { data: [{ id: "m0" }] });
      if (req.method === "GET" && req.url === "/v1/models/variants") {
        if (mode === "404") return send(404, { error: { message: "not found" } });
        return send(200, { selected, variants: [] });
      }
      if (req.method === "POST" && req.url === "/v1/models/variants") {
        const b = JSON.parse(raw || "{}");
        if (mode === "422") return send(422, { variant: { id: 9, phase: "failed", error: { message: "stage rejected" } } });
        note("stage " + (b.sources || []).join(","));
        variantPkg[++n] = b.base_directory;
        return send(200, { variant: { id: n, phase: "ready" } });
      }
      if (req.method === "POST" && req.url === "/v1/models/variants/select") {
        const b = JSON.parse(raw || "{}");
        note("select " + b.expected + "->" + b.variant);
        const dieAt = mode === "die_select" ? 1 : mode === "die_confirm_select" ? 4 : 0;
        if (dieAt && ++sels >= dieAt) { res.destroy(); srv.close(() => process.exit(1)); return; }
        selected = b.variant;
        return send(200, { selected });
      }
      if (req.method === "GET" && req.url === "/measure") {
        leg += 1;
        const m = JSON.parse(fs.readFileSync(variantPkg[selected] + "/m.txt", "utf-8"));
        if (leg === 1 && process.env.COLD_LEG0 === "1") m.dec_tps = Number((m.dec_tps * 0.5).toFixed(2));
        return send(200, { selected, leg, metrics: m });
      }
      send(404, {});
    });
  });
  srv.listen(0, "127.0.0.1", () => {
    note("serve " + pkg);
    console.log(JSON.stringify({ url: "http://127.0.0.1:" + srv.address().port, ready_s: 0 }));
  });
  process.stdin.resume();
  process.stdin.on("end", () => { note("stop " + pkg); srv.close(() => process.exit(0)); });
} else if (process.env.LOOM_PERF_URL) {
  const r = JSON.parse(await (await fetch(process.env.LOOM_PERF_URL + "/measure")).text());
  note("warm v=" + r.selected + " leg=" + r.leg);
  process.stdout.write(JSON.stringify(r.metrics));
} else {
  note("cold " + pkg);
  process.stdout.write(fs.readFileSync(pkg + "/m.txt", "utf-8"));
}
`,
  );
  return script;
}

async function setupWs(opts: { swap?: boolean; twoPrograms?: boolean; extraPerfArgs?: string; env?: Record<string, string> } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-r9b-"));
  const ws = path.join(tmp, "ws"), sd = path.join(tmp, "state"), log = path.join(tmp, "perf.log");
  fs.mkdirSync(ws, { recursive: true });
  const script = writeFixture(tmp);
  const fakeLink = path.join(tmp, "loom-link");
  fs.writeFileSync(fakeLink, `#!/usr/bin/env python3
import sys
pos = [a for a in sys.argv[1:] if not a.startswith("-")]
sys.stdout.buffer.write(b"BC:" + b"".join(open(f, "rb").read() for f in pos))
`, { mode: 0o755 });
  const builder = path.join(tmp, "build.mjs");
  fs.writeFileSync(path.join(ws, "kernel.loom"), "kernel.def @k() {\n  %0 = arith.constant 1 : i32\n  return\n}\n");
  fs.writeFileSync(path.join(ws, "cfg.json"), JSON.stringify({ tile: 16 }));
  execFileSync("git", ["init", "-q"], { cwd: ws });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: ws });
  execFileSync("git", ["config", "user.name", "t"], { cwd: ws });
  execFileSync("git", ["add", "."], { cwd: ws });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: ws });
  fs.writeFileSync(
    builder,
    `import * as fs from "node:fs"; import * as path from "node:path";
const [ws, pkg] = process.argv.slice(2);
fs.mkdirSync(path.join(pkg, "program"), { recursive: true });
fs.copyFileSync(path.join(ws, "kernel.loom"), path.join(pkg, "program/kernel.loom"));
fs.writeFileSync(path.join(pkg, "program/prep.loom"), "func.def public @text_prepare_v1() {\\n  return\\n}\\n");
const cfg = JSON.parse(fs.readFileSync(path.join(ws, "cfg.json"), "utf-8"));
const presets = { p0: { variant: "v0", programs: "main" } };
const programs = { main: { directory: "program", config: cfg, inputs: ["program/prep.loom"], libraries: ["program/kernel.loom"] } };
if (${JSON.stringify(Boolean(opts.twoPrograms))}) {
  fs.writeFileSync(path.join(pkg, "program/kernel.loom"), "kernel.def @m() {\\n  return\\n}\\n");
  fs.copyFileSync(path.join(ws, "kernel.loom"), path.join(pkg, "program/alt.loom"));
  presets.p1 = { variant: "v0", programs: "alt" };
  programs.alt = { directory: "program", config: cfg, inputs: ["program/prep.loom"], libraries: ["program/alt.loom"] };
}
const card = { schema_version: 1, model: { id: "m0" }, services: { chat: { kind: "text" } }, variants: { v0: {} }, presets, programs };
fs.writeFileSync(path.join(pkg, "model.json"), JSON.stringify(card));
const m = { dec_tps: Number(process.env.TPS || "50") };
if (process.env.PF_TPS) m.pf2k_tps = Number(process.env.PF_TPS);
if (process.env.EXTRA_PF) m[process.env.EXTRA_PF] = 500;
fs.writeFileSync(path.join(pkg, "m.txt"), JSON.stringify(m));
`,
  );
  const baseEnv = { ...(opts.swap ? { LOOM_LINK: fakeLink } : {}), ...(opts.env ?? {}) };
  const cfg = resolveConfig(
    {
      workspace: ws, stateDir: sd, noiseFloorPct: 0.5,
      measure: { looks: [3], perfMaxPairs: 3, warm: false, ...(opts.swap !== undefined ? { swap: opts.swap } : {}) },
      commands: {
        build: `node ${builder} {workspace} {pkg}`,
        perf: `node ${script} {pkg} ${log}${opts.extraPerfArgs ? " " + opts.extraPerfArgs : ""}`,
      },
    },
    { cwd: ws },
  );
  const git = new Git(defaultRunner, ws);
  await git.excludeLocally(".loom-distro");
  const run: typeof defaultRunner = (p, a, ro) => defaultRunner(p, a, { ...ro, env: { ...baseEnv, ...(ro?.env ?? {}) } });
  const deps = {
    cfg, run, git, ledger: new Ledger(cfg.ledgerPath), trace: new Trace(cfg.traceDir, { session: "t" }),
    probe: { procs: async () => [], busy: () => [0], tempC: () => 50, exists: () => false, memAvailableBytes: () => 128 * 2 ** 30 },
    sleep: async () => {},
  };
  const tryWith = (lever: string, extraEnv: Record<string, string>) => loomTry(deps, { lever, env: { ...baseEnv, ...extraEnv } });
  const editKernel = (v: number) => fs.writeFileSync(path.join(ws, "kernel.loom"), `kernel.def @k() {\n  %0 = arith.constant ${v} : i32\n  return\n}\n`);
  const editConfig = (tile: number) => fs.writeFileSync(path.join(ws, "cfg.json"), JSON.stringify({ tile }));
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").trim().split("\n").filter(Boolean) : []);
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
  return { tmp, ws, cfg, deps, tryWith, editKernel, editConfig, lines, cleanup };
}

test("python unit tests: scripts/loom/variantswap.py", () => {
  execFileSync("python3", ["-W", "default", "-m", "unittest", "test/variantswap_test.py"], { cwd: REPO, stdio: "pipe" });
});

test("off-mode parity: swap absent and false match today's cold path exactly", async () => {
  const a = await setupWs({}), b = await setupWs({ swap: false });
  try {
    assert.equal(a.cfg.measure.swap, false);
    assert.equal(swapEnabledForPerf(a.cfg, a.cfg.commands.perf!), false);
    for (const s of [a, b]) {
      await s.tryWith("base", { TPS: "50" });
      s.editKernel(2);
      assert.equal((await s.tryWith("cand", { TPS: "53" })).status, "kept");
    }
    const norm = (s: Awaited<ReturnType<typeof setupWs>>) => s.lines().map((l) => l.replaceAll(s.tmp, "<TMP>"));
    assert.deepEqual(norm(a), norm(b));
    assert.equal(norm(a).length, 7);
    assert.ok(norm(a).every((l) => l.startsWith("cold ")));
  } finally {
    a.cleanup(); b.cleanup();
  }
});

test("swap: 1 server, leg 0 discarded, ABBA skips redundant selects, clean shutdown", async () => {
  const s = await setupWs({ swap: true, env: { COLD_LEG0: "1" } });
  try {
    await s.tryWith("base", { TPS: "50" });
    s.editKernel(2);
    const r = await s.tryWith("no-diff", { TPS: "50" });
    assert.equal(r.status, "rejected");
    const ls = s.lines();
    assert.equal(ls.filter((l) => l.startsWith("serve ")).length, 1);
    assert.equal(ls.filter((l) => l.startsWith("stop ")).length, 1);
    assert.deepEqual(ls.filter((l) => l.startsWith("warm ")), [
      "warm v=1 leg=1", "warm v=1 leg=2", "warm v=2 leg=3", "warm v=2 leg=4",
      "warm v=1 leg=5", "warm v=1 leg=6", "warm v=2 leg=7",
    ]);
    assert.deepEqual(ls.filter((l) => l.startsWith("select ")), ["select 1->2", "select 2->1", "select 1->2"]);
    const row = s.deps.ledger.query({ label: r.trial })[0]!;
    for (const rd of row.rounds!) { assert.equal(rd.c.dec_tps, 50); assert.equal(rd.t.dec_tps, 50); }

    // Large win (>10% ceiling) triggers confirm stage reusing the same single server + select.
    s.editKernel(3);
    const r2 = await s.tryWith("big-win", { TPS: "60" });
    assert.equal(r2.status, "kept");
    assert.ok(r2.stages.find((x) => x.name === "confirm")?.ok, "confirm stage should run and pass under swap");
    assert.equal(s.lines().filter((l) => l.startsWith("serve ")).length, 2);
    assert.equal(s.lines().filter((l) => l.startsWith("stop ")).length, 2);
    const tmpSub = path.join(s.cfg.stateDir, "tmp");
    assert.deepEqual(fs.existsSync(tmpSub) ? fs.readdirSync(tmpSub).filter((f) => f.startsWith("swap-")) : [], []);
  } finally {
    s.cleanup();
  }
});

test("every failure before first counted leg falls back to restart with reason; failing select ends unmeasured with no closed door", async () => {
  for (const [name, opts, edit, re] of [
    ["prefill_flag", { swap: true, extraPerfArgs: "--part prefill" }, (s: any) => s.editKernel(2), /prefill/i],
    ["prefill_warm_metric", { swap: true, env: { PF_TPS: "500" } }, (s: any) => s.editKernel(2), /prefill.*pf2k_tps/i],
    ["prefill_ttft", { swap: true, env: { EXTRA_PF: "ttft_ms" } }, (s: any) => s.editKernel(2), /prefill.*ttft_ms/i],
    ["prefill_pp512", { swap: true, env: { EXTRA_PF: "pp512_tps" } }, (s: any) => s.editKernel(2), /prefill.*pp512_tps/i],
    ["prefill_prompt_tps", { swap: true, env: { EXTRA_PF: "prompt_tps" } }, (s: any) => s.editKernel(2), /prefill.*prompt_tps/i],
    ["config_diff", { swap: true }, (s: any) => s.editConfig(32), /model\.json/i],
    ["http_404", { swap: true, env: { FAKE_MODE: "404" } }, (s: any) => s.editKernel(2), /404/],
    ["http_422", { swap: true, env: { FAKE_MODE: "422" } }, (s: any) => s.editKernel(2), /stage rejected/i],
  ] as const) {
    const s = await setupWs(opts as any);
    try {
      await s.tryWith("base", { TPS: "50" });
      edit(s);
      const r = await s.tryWith(name, { TPS: "53" });
      assert.equal(r.status, "kept", `${name}: ${r.summary}`);
      assert.match(r.stages.find((x) => x.name === "perf")!.detail!, re, name);
      assert.equal(s.lines().filter((l) => l.startsWith("serve ")).length, s.lines().filter((l) => l.startsWith("stop ")).length);
    } finally {
      s.cleanup();
    }
  }

  // Failing select in perf OR confirm gives status "unmeasured", never "rejected"/"failed", and writes no closed door.
  for (const [label, mode, tps, stageName] of [
    ["die-perf", "die_select", "53", "perf"],
    ["die-confirm", "die_confirm_select", "60", "confirm"],
  ] as const) {
    const sDie = await setupWs({ swap: true, env: { FAKE_MODE: mode } });
    try {
      sDie.cfg.closedDoors.enabled = true;
      await sDie.tryWith("base", { TPS: "50" });
      sDie.editKernel(2);
      const r = await sDie.tryWith(label, { TPS: tps });
      assert.equal(r.status, "unmeasured", `${label}: ${r.summary}`);
      assert.match(r.stages.find((x) => x.name === stageName)!.detail!, /select/i, label);
      const levers = sDie.deps.ledger.query({ kind: "lever" }).filter((x) => x.lever === label);
      assert.equal(levers.length, 0, `${label} must not record a rejected lever`);
      const cdPath = path.join(sDie.cfg.stateDir, "closed-doors.jsonl");
      assert.equal(fs.existsSync(cdPath) ? fs.readFileSync(cdPath, "utf-8").includes(label) : false, false, `${label} must not write a closed door`);
    } finally {
      sDie.cleanup();
    }
  }
});

test("swap reads --preset from LOOM_SERVE_ARGS (and perfCmd overrides it) on multi-program cards", async () => {
  const prev = process.env.LOOM_SERVE_ARGS;
  try {
    // 1. Preset only in o.env.LOOM_SERVE_ARGS (overrides process.env.LOOM_SERVE_ARGS), two programs, no default_preset.
    process.env.LOOM_SERVE_ARGS = "--preset=p0";
    const s1 = await setupWs({ swap: true, twoPrograms: true, env: { LOOM_SERVE_ARGS: "--pool_backing=fixed --preset=p1" } });
    try {
      await s1.tryWith("base", { TPS: "50" });
      s1.editKernel(2);
      const r = await s1.tryWith("env-preset", { TPS: "53" });
      assert.equal(r.status, "kept", r.summary);
      assert.match(r.stages.find((x) => x.name === "perf")!.detail!, /warm-swap:/);
      assert.equal(s1.lines().filter((l) => l.startsWith("serve ")).length, 1);
      assert.deepEqual(s1.lines().filter((l) => l.startsWith("stage ")), ["stage program/alt.loom"]);
    } finally {
      s1.cleanup();
    }

    // 2. Preset only in process.env.LOOM_SERVE_ARGS (as inherited by the server).
    process.env.LOOM_SERVE_ARGS = "--preset p1";
    const s2 = await setupWs({ swap: true, twoPrograms: true });
    try {
      await s2.tryWith("base", { TPS: "50" });
      s2.editKernel(2);
      const r = await s2.tryWith("proc-preset", { TPS: "53" });
      assert.equal(r.status, "kept", r.summary);
      assert.deepEqual(s2.lines().filter((l) => l.startsWith("stage ")), ["stage program/alt.loom"]);
    } finally {
      s2.cleanup();
    }

    // 3. Both LOOM_SERVE_ARGS and perfCmd name a preset: perfCmd (extra_args / inline override) wins as the server sees it.
    const s3 = await setupWs({ swap: true, twoPrograms: true, extraPerfArgs: "--preset=p1", env: { LOOM_SERVE_ARGS: "--preset=p0" } });
    try {
      await s3.tryWith("base", { TPS: "50" });
      s3.editKernel(2);
      const r = await s3.tryWith("both-preset", { TPS: "53" });
      assert.equal(r.status, "kept", r.summary);
      assert.deepEqual(s3.lines().filter((l) => l.startsWith("stage ")), ["stage program/alt.loom"]);
    } finally {
      s3.cleanup();
    }
  } finally {
    if (prev === undefined) delete process.env.LOOM_SERVE_ARGS;
    else process.env.LOOM_SERVE_ARGS = prev;
  }
});
