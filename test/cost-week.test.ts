// tools/cost-week.py on a synthetic session: repricing from models.json, the causes of uncached input, what an idle
// gap waited on, and the implementer's spend beside the main agent's. No network.
//
//   node --test test/cost-week.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { tmp } from "./helpers.ts";

const SCRIPT = new URL("../tools/cost-week.py", import.meta.url).pathname;

function session(file: string, cwd: string, turns: Array<{ at: number; input: number; cacheRead: number; output: number; before?: any[]; calls?: string[] }>) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const t0 = Date.parse("2026-12-03T00:00:00Z");
  const iso = (s: number) => new Date(t0 + s * 1000).toISOString();
  const lines = [{ type: "session", id: "s", timestamp: iso(0), cwd }, { type: "model_change", timestamp: iso(0) }];
  turns.forEach((t, i) => {
    lines.push(...(t.before ?? []));
    lines.push({ type: "message", timestamp: iso(t.at), message: { role: "assistant", provider: "gw", model: "neon", responseId: `${file}-${i}`, durationMs: 10_000, content: (t.calls ?? []).map((n, k) => ({ type: "toolCall", id: `c${i}-${k}`, name: n, arguments: {} })), usage: { input: t.input, cacheRead: t.cacheRead, cacheWrite: 0, output: t.output, cost: { total: 0 } } } } as any);
  });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n" + " ".repeat(2000));
}

test("cost-week reprices requests and says why input was uncached and what an idle gap waited on", () => {
  const root = tmp("cw-");
  const ws = path.join(root, "ws");
  fs.mkdirSync(path.join(ws, ".loom-distro"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".loom-distro", "experiments.jsonl"), JSON.stringify({ kind: "lever", outcome: "kept", ts: "2026-12-03T01:00:00Z" }) + "\n");
  const models = path.join(root, "models.json");
  fs.writeFileSync(models, JSON.stringify({ providers: { gw: { models: [{ id: "neon", cost: { input: 3, cacheRead: 0.15, cacheWrite: 0, output: 15 } }] } } }));
  const bashResult = (id: string) => ({ type: "message", timestamp: "2026-12-03T00:00:00Z", message: { role: "toolResult", toolCallId: id } });
  session(path.join(root, "sessions", "main.jsonl"), ws, [
    { at: 20, input: 100_000, cacheRead: 0, output: 1000, calls: ["bash"] },
    { at: 40, input: 2000, cacheRead: 100_000, output: 1000, before: [bashResult("c0-0")], calls: ["bash"] },
    // a 10-minute sleep in bash: the next request re-sends everything
    { at: 650, input: 104_000, cacheRead: 0, output: 1000, before: [bashResult("c1-0")], calls: ["loom_implement"] },
    // no idle gap, yet a full miss: the provider's
    { at: 670, input: 106_000, cacheRead: 0, output: 1000 },
  ]);
  session(path.join(ws, ".loom-distro", "companion", "sessions", "abc", "impl.jsonl"), ws, [{ at: 700, input: 20_000, cacheRead: 0, output: 2000 }]);
  const r = spawnSync("python3", ["-I", SCRIPT, "--since", "2026-12-02", "--until", "2026-12-04", "--root", root, "--models", models, "--claude-root", path.join(root, "claude")], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  assert.match(out, /5 requests in 2 session files/);
  assert.match(out, /Re-sends after an idle gap[^\n]*\n +a blocking bash call +1 req/);
  assert.match(out, /Implementer \(loom_implement\) by workspace[^\n]*\n +\S*ws +main \$ +1 +implementer \$ +0 +calls +1 +kept 1/);
  const j = JSON.parse(spawnSync("python3", ["-I", SCRIPT, "--since", "2026-12-02", "--until", "2026-12-04", "--root", root, "--models", models, "--claude-root", path.join(root, "claude"), "--json"], { encoding: "utf-8" }).stdout);
  assert.deepEqual(Object.fromEntries(Object.entries(j.cause).map(([k, v]: any) => [k, v.requests])), { "first request": 2, "new content": 1, "re-send after idle > 2 min": 1, "provider-side miss, hot cache": 1 });
  const main = (100_000 + 2000 + 104_000 + 106_000) * 3e-6 + 100_000 * 0.15e-6 + 4000 * 15e-6;
  assert.ok(Math.abs(j.population["plain pi"].c - main) < 1e-9, "repriced from models.json");
  assert.ok(Math.abs(j.population.implementer.c - (20_000 * 3e-6 + 2000 * 15e-6)) < 1e-9);
  assert.equal(j.implementer[Object.keys(j.implementer)[0]]["kept trials"], 1);
});

test("cost-week counts a track's implementer toward its main, and estimates Claude Code apart, once per message id", () => {
  const root = tmp("cw-");
  const main = path.join(root, "main");
  const lane = path.join(root, "lanes", "kernels");
  fs.mkdirSync(lane, { recursive: true });
  fs.mkdirSync(main, { recursive: true });
  fs.writeFileSync(path.join(main, "loom-distro.json"), JSON.stringify({ workspace: ".", tracks: { kernels: "../lanes/kernels" } }));
  const models = path.join(root, "models.json");
  fs.writeFileSync(models, JSON.stringify({ providers: { gw: { models: [{ id: "neon", cost: { input: 3, cacheRead: 0.15, cacheWrite: 0, output: 15 } }] } } }));
  session(path.join(root, "sessions", "main.jsonl"), main, [{ at: 20, input: 1000, cacheRead: 0, output: 100, calls: ["loom_implement"] }]);
  session(path.join(lane, ".loom-distro", "companion", "sessions", "abc", "impl.jsonl"), lane, [{ at: 700, input: 20_000, cacheRead: 0, output: 2000 }]);
  const claude = path.join(root, "claude", "-proj");
  fs.mkdirSync(claude, { recursive: true });
  const msg = (output: number) => JSON.stringify({ type: "assistant", timestamp: "2026-12-03T01:00:00Z", cwd: "/w/ds41dual", message: { id: "msg_1", model: "claude-opus-5-5", usage: { input_tokens: 10, cache_read_input_tokens: 500_000, cache_creation_input_tokens: 1000, output_tokens: output } } });
  fs.writeFileSync(path.join(claude, "s.jsonl"), [msg(5), msg(200)].join("\n") + "\n");
  const j = JSON.parse(spawnSync("python3", ["-I", SCRIPT, "--since", "2026-12-02", "--until", "2026-12-04", "--root", path.join(root, "sessions"), "--root", lane, "--models", models, "--claude-root", path.join(root, "claude"), "--json"], { encoding: "utf-8" }).stdout);
  const w = Object.keys(j.implementer);
  assert.equal(w.length, 1, JSON.stringify(j.implementer));
  assert.ok(w[0].endsWith("/main"));
  assert.equal(j.implementer[w[0]]["loom_implement calls"], 1);
  assert.ok(j.implementer[w[0]]["implementer $"] > 0);
  assert.equal(j.claude["model claude-opus-5-5"].requests, 1, "streamed lines of one message are one request");
  assert.ok(Math.abs(j.claude["dir /w/ds41dual"].c - (10 * 4 + 500_000 * 0.2 + 1000 * 5 + 200 * 20) / 1e6) < 1e-9);
});

test("cost-week reads config/claude-prices.json: 1h cache writes, exact match, haiku-5-5 100k tier, unpriced models named", () => {
  const root = tmp("cw-");
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const models = path.join(root, "models.json");
  fs.writeFileSync(models, JSON.stringify({ providers: { gw: { models: [{ id: "neon", cost: { input: 3, cacheRead: 0.15, cacheWrite: 0, output: 15 } }] } } }));
  session(path.join(root, "sessions", "main.jsonl"), ws, [{ at: 20, input: 1000, cacheRead: 0, output: 100 }]);
  const claude = path.join(root, "claude", "-proj");
  fs.mkdirSync(claude, { recursive: true });
  const row = (id: string, model: string, usage: Record<string, unknown>) =>
    JSON.stringify({ type: "assistant", timestamp: "2026-12-03T01:00:00Z", cwd: "/w/demo", message: { id, model, usage } });
  fs.writeFileSync(
    path.join(claude, "s.jsonl"),
    [
      // 1h + 5m cache writes on opus-5-6
      row("m1", "claude-opus-5-6", {
        input_tokens: 1000,
        cache_read_input_tokens: 100_000,
        cache_creation_input_tokens: 12_000,
        cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 10_000 },
        output_tokens: 500,
      }),
      // Exact match: opus-4-6 ($5/25) must NOT match opus-4 ($15/75)
      row("m2", "claude-opus-4-6-20260201", { input_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }),
      row("m3", "claude-opus-4-20250514", { input_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }),
      // haiku-5-5 <= 100k prompt (reads+writes count; output does not) vs > 100k prompt
      row("m4", "claude-haiku-5-5", { input_tokens: 10_000, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 10_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10_000 }, output_tokens: 50_000 }),
      row("m5", "claude-haiku-5-5", { input_tokens: 10_001, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 10_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10_000 }, output_tokens: 1_000 }),
      // Unlisted model stays unpriced and is named with token count
      row("m6", "claude-opus-4-9", { input_tokens: 5_000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 0, output_tokens: 500 }),
    ].join("\n") + "\n",
  );
  const run = (extra: string[]) =>
    spawnSync("python3", ["-I", SCRIPT, "--since", "2026-12-02", "--until", "2026-12-04", "--root", path.join(root, "sessions"), "--models", models, "--claude-root", path.join(root, "claude"), ...extra], { encoding: "utf-8" });
  const rText = run([]);
  assert.equal(rText.status, 0, rText.stderr);
  assert.match(rText.stdout, /unpriced Claude models.*claude-opus-4-9/);
  const j = JSON.parse(run(["--json"]).stdout);
  assert.equal(j.claude_price_date, "2026-12-30");
  const expOpus56 = (1000 * 4 + 100_000 * 0.2 + 2_000 * 5 + 10_000 * 8 + 500 * 20) / 1e6;
  assert.ok(Math.abs(j.claude["model claude-opus-5-6"].c - expOpus56) < 1e-9);
  assert.ok(Math.abs(j.claude["model claude-opus-4-6-20260201"].c - 5.0) < 1e-9, "opus-4-6 must be $5/M, not opus-4's $15/M");
  assert.ok(Math.abs(j.claude["model claude-opus-4-20250514"].c - 15.0) < 1e-9);
  const expHaikuLo = (10_000 * 0.1 + 80_000 * 0.01 + 10_000 * 0.2 + 50_000 * 0.5) / 1e6;
  const expHaikuHi = (10_001 * 0.5 + 80_000 * 0.05 + 10_000 * 1.0 + 1_000 * 2.5) / 1e6;
  assert.ok(Math.abs(j.claude["model claude-haiku-5-5"].c - (expHaikuLo + expHaikuHi)) < 1e-9);
  assert.equal(j.claude["model claude-opus-4-9"].c, 0);
  assert.deepEqual(j.claude_unpriced, { "claude-opus-4-9": 15_500 });
});

test("cost-week falls back to config/claude-prices.json for pi Claude models with zero cache price in models.json", () => {
  const root = tmp("cw-");
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const models = path.join(root, "models.json");
  fs.writeFileSync(
    models,
    JSON.stringify({
      providers: {
        "gw-anth": {
          models: [
            { id: "Claude-Opus-5.6", cost: { input: 4, cacheRead: 0, cacheWrite: 0, output: 20 } },
            { id: "Claude-Opus-9.9", cost: { input: 4, cacheRead: 0, cacheWrite: 0, output: 20 } },
          ],
        },
      },
    }),
  );
  const file = path.join(root, "sessions", "pi-claude.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [
    { type: "session", id: "s1", timestamp: "2026-12-03T00:00:00Z", cwd: ws },
    {
      type: "message",
      timestamp: "2026-12-03T00:01:00Z",
      message: {
        role: "assistant",
        provider: "gw-anth",
        model: "Claude-Opus-5.6",
        responseId: "r1",
        durationMs: 1000,
        content: [],
        usage: { input: 100, cacheRead: 1_000_000, cacheWrite: 10_000, cacheWrite1h: 0, output: 1000, cost: { total: 0.02 } },
      },
    },
    {
      type: "message",
      timestamp: "2026-12-03T00:02:00Z",
      message: {
        role: "assistant",
        provider: "gw-anth",
        model: "Claude-Opus-9.9",
        responseId: "r2",
        durationMs: 1000,
        content: [],
        usage: { input: 100, cacheRead: 500_000, cacheWrite: 0, output: 500, cost: { total: 0.01 } },
      },
    },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n" + " ".repeat(2000));
  const run = (extra: string[]) =>
    spawnSync("python3", ["-I", SCRIPT, "--since", "2026-12-02", "--until", "2026-12-04", "--root", path.join(root, "sessions"), "--models", models, "--claude-root", path.join(root, "claude"), ...extra], { encoding: "utf-8" });
  const rText = run([]);
  assert.equal(rText.status, 0, rText.stderr);
  assert.match(rText.stdout, /priced from config\/claude-prices\.json.*gw-anth\/Claude-Opus-5\.6/);
  assert.match(rText.stdout, /no price for.*gw-anth\/Claude-Opus-9\.9/);
  const j = JSON.parse(run(["--json"]).stdout);
  const expOpus56 = (100 * 4 + 1_000_000 * 0.2 + 10_000 * 5 + 1000 * 20) / 1e6;
  assert.ok(Math.abs(j.model["gw-anth/Claude-Opus-5.6"].c - expOpus56) < 1e-9);
  assert.equal(j.model["gw-anth/Claude-Opus-9.9"].c, 0, "unlisted Claude model with zero cache price stays unpriced");
  assert.deepEqual(j.claude_priced_pi, { "gw-anth/Claude-Opus-5.6": 1 });
  assert.deepEqual(j.unpriced, { "gw-anth/Claude-Opus-9.9": 1 });
});
