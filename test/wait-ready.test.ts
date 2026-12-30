// loom-pi wait-ready & scripts/loom/loomserve.py: fail fast on registration failure, bypass proxy for localhost,
// parse JSON registration state (never raw text), detect exited/zombie PID, reject empty /v1/models, handle unknown states.
// Deterministic: fake_server.py + injected clock, no real waiting.
//
//   node --test test/wait-ready.test.ts

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { test } from "node:test";
import { tmp } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "bin", "loom-pi");
const FIX = path.join(ROOT, "test", "fixtures");
const FAKE = path.join(FIX, "fake_server.py");
const LOOM_SCRIPTS = path.join(ROOT, "scripts", "loom");

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => res(typeof a === "object" && a ? a.port : 0));
    });
    s.on("error", rej);
  });
}

async function waitListening(port: number) {
  for (let i = 0; i < 200; i++) {
    const ok = await new Promise<boolean>((res) => {
      const s = net.connect(port, "127.0.0.1");
      s.once("connect", () => { s.destroy(); res(true); });
      s.once("error", () => res(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`fake_server did not bind 127.0.0.1:${port}`);
}

async function withFakeServer(env: Record<string, string>, fn: (ctx: { url: string; pid: number; log: string }) => Promise<void> | void) {
  const port = await freePort();
  const dir = tmp("wait-ready-");
  const log = path.join(dir, "srv.log");
  const fd = fs.openSync(log, "w");
  const child = spawn("python3", ["-B", FAKE, `--listen=127.0.0.1:${port}`], {
    stdio: ["ignore", fd, fd],
    env: { ...process.env, ...env },
  });
  fs.closeSync(fd);
  try {
    await waitListening(port);
    await fn({ url: `http://127.0.0.1:${port}`, pid: child.pid!, log });
  } finally {
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
  }
}

function waitCli(args: string[], env: Record<string, string> = {}) {
  return spawnSync(BIN, ["wait-ready", ...args], {
    encoding: "utf-8",
    timeout: 30_000,
    env: { ...process.env, LOOM_WAIT_FAKE_CLOCK: "1", ...env },
  });
}

test("wait-ready: healthy but slow server becomes ready after several polls (exit 0)", async () => {
  await withFakeServer({ FAKE_SERVE_MODE: "slow-ready", FAKE_SERVE_AFTER: "3" }, ({ url, pid, log }) => {
    const r = waitCli([url, "--pid", String(pid), "--timeout", "10", "--log", log]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /ready in 3\.00s/);
  });
});

test("wait-ready: loading failed after 1 s exits 3 immediately with code, message, and log tail", async () => {
  await withFakeServer({ FAKE_SERVE_MODE: "fail-after", FAKE_SERVE_AFTER: "1" }, ({ url, pid, log }) => {
    const r = waitCli([url, "--pid", String(pid), "--timeout", "60", "--log", log]);
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stderr, /code=12/);
    assert.match(r.stderr, /view\.load failed/);
    assert.match(r.stderr, /compile error: out of registers/);
  });
});

test("wait-ready: process gone exits 4 with log tail (including unreaped zombie child)", async () => {
  const port = await freePort();
  const dir = tmp("wait-ready-gone-");
  const log = path.join(dir, "srv.log");
  const fd = fs.openSync(log, "w");
  const child = spawn("python3", ["-B", FAKE, `--listen=127.0.0.1:${port}`], {
    stdio: ["ignore", fd, fd],
    env: { ...process.env, FAKE_SERVE_MODE: "exit-immediately" },
  });
  fs.closeSync(fd);
  await new Promise((r) => child.once("exit", r));
  const r = waitCli([`http://127.0.0.1:${port}`, "--pid", String(child.pid!), "--timeout", "30", "--log", log]);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stderr, /fatal: device init aborted/);
  // Also prove an unreaped zombie child (os.kill(pid, 0) == 0, /proc/pid/stat == Z) exits 4 immediately:
  const z = spawnSync("python3", ["-c", `
import os, subprocess, sys, time
lf = open(${JSON.stringify(log)}, "w")
p = subprocess.Popen(["python3", "-B", ${JSON.stringify(FAKE)}, "--listen=127.0.0.1:${port}"], stdout=lf, stderr=subprocess.STDOUT, env={**os.environ, "FAKE_SERVE_MODE": "exit-immediately"})
for _ in range(200):
    try:
        if open(f"/proc/{p.pid}/stat").read().rsplit(")", 1)[1].split()[0] == "Z": break
    except OSError: break
    time.sleep(0.01)
r = subprocess.run([${JSON.stringify(BIN)}, "wait-ready", "http://127.0.0.1:${port}", "--pid", str(p.pid), "--timeout", "30", "--log", ${JSON.stringify(log)}], capture_output=True, text=True, env={**os.environ, "LOOM_WAIT_FAKE_CLOCK": "1"})
p.wait(); lf.close()
print(r.returncode, r.stderr.strip())
`], { encoding: "utf-8" });
  assert.equal(z.status, 0, z.stderr);
  assert.match(z.stdout, /^4 server process \d+ is gone/);
});

test("wait-ready: listed in loom-pi --help", () => {
  const r = spawnSync(BIN, ["--help"], { encoding: "utf-8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /loom-pi wait-ready URL \[--pid PID\] \[--timeout S\] \[--log FILE\]/);
});

test("wait-ready: empty /v1/models is never treated as ready (exit 5 on timeout)", async () => {
  await withFakeServer({ FAKE_SERVE_MODE: "empty-models" }, ({ url, pid, log }) => {
    const r = waitCli([url, "--pid", String(pid), "--timeout", "3", "--log", log]);
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.match(r.stderr, /empty \/v1\/models/);
  });
  await withFakeServer({ FAKE_SERVE_MODE: "empty-models", FAKE_SERVE_EMPTY_STATUS: "1" }, ({ url, pid, log }) => {
    const r = waitCli([url, "--pid", String(pid), "--timeout", "3", "--log", log]);
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.match(r.stderr, /empty model list/);
  });
});

test("wait-ready and loomserve.Server bypass http_proxy for local 127.0.0.1 requests", async () => {
  let proxyHits = 0;
  const proxy = http.createServer((_, res) => {
    proxyHits++;
    res.writeHead(502);
    res.end("proxy blocked");
  });
  const proxyPort = await new Promise<number>((res) => proxy.listen(0, "127.0.0.1", () => res((proxy.address() as net.AddressInfo).port)));
  const proxyEnv = { http_proxy: `http://127.0.0.1:${proxyPort}`, HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, no_proxy: "", NO_PROXY: "" };
  try {
    await withFakeServer({ FAKE_SERVE_MODE: "ok" }, ({ url, pid }) => {
      const r = waitCli([url, "--pid", String(pid), "--timeout", "5"], proxyEnv);
      assert.equal(r.status, 0, r.stdout + r.stderr);
    });
    const dir = tmp("wait-ready-srv-");
    const py = spawnSync("python3", ["-c", `
import sys; sys.path.insert(0, ${JSON.stringify(LOOM_SCRIPTS)})
from loomserve import Server
with Server(${JSON.stringify(path.join(FIX, "fake-pkg"))}, ${JSON.stringify(path.join(dir, "s.log"))}, ready_timeout=10) as s:
    print("OK", s.url)
`], {
      encoding: "utf-8",
      env: { ...process.env, ...proxyEnv, FAKE_SERVE_MODE: "counter-failed", LOOM_SERVE_BIN: FAKE },
    });
    assert.equal(py.status, 0, py.stdout + py.stderr);
    assert.match(py.stdout, /^OK http:\/\/127\.0\.0\.1:\d+/);
    assert.equal(proxyHits, 0, "local requests must not touch http_proxy");
  } finally {
    proxy.close();
  }
});

test("wait-ready: a counter named 'failed' in /v1/status JSON must not look like a failure", async () => {
  await withFakeServer({ FAKE_SERVE_MODE: "counter-failed" }, ({ url, pid }) => {
    const r = waitCli([url, "--pid", String(pid), "--timeout", "5"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
});

test("wait-ready: a server that names no registration states is ready when it says so", async () => {
  await withFakeServer({ FAKE_SERVE_MODE: "no-states" }, ({ url, pid }) => {
    const r = waitCli([url, "--pid", String(pid), "--timeout", "10"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
});

test("wait-ready: unknown registration states keep waiting and are reported at the end", async () => {
  await withFakeServer({ FAKE_SERVE_MODE: "unknown-state", FAKE_SERVE_AFTER: "0" }, ({ url, pid }) => {
    const r = waitCli([url, "--pid", String(pid), "--timeout", "3"]);
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.match(r.stderr, /unknown registration state\(s\) seen: warming/);
  });
  await withFakeServer({ FAKE_SERVE_MODE: "unknown-state", FAKE_SERVE_AFTER: "2" }, ({ url, pid }) => {
    const r = waitCli([url, "--pid", String(pid), "--timeout", "5"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /unknown registration state\(s\) seen: warming/);
  });
});

test("wait-ready: an answer that breaks off in the middle is not a failure", async () => {
  await withFakeServer({ FAKE_SERVE_MODE: "cut-answer" }, ({ url, pid }) => {
    const r = waitCli([url, "--pid", String(pid), "--timeout", "10"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^ready in 1\.00s\n$/);
  });
});

test("loomserve.wait_ready Python API: injected clock/sleep works with zero real waiting", async () => {
  await withFakeServer({ FAKE_SERVE_MODE: "slow-ready", FAKE_SERVE_AFTER: "2" }, ({ url, pid }) => {
    const py = spawnSync("python3", ["-c", `
import sys; sys.path.insert(0, ${JSON.stringify(LOOM_SCRIPTS)})
from loomserve import wait_ready
t = [0.0]; sleeps = []
code, msg = wait_ready(${JSON.stringify(url)}, pid=${pid}, timeout=10, poll_s=1.0, clock=lambda: t[0], sleep=lambda d: (sleeps.append(d), t.__setitem__(0, t[0] + d)))
print(code, sleeps, msg)
`], { encoding: "utf-8" });
    assert.equal(py.status, 0, py.stdout + py.stderr);
    assert.match(py.stdout, /^0 \[1\.0, 1\.0\] ready in 2\.00s/);
  });
});
