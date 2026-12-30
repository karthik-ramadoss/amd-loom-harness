// lib/compare.ts: the orders of the starts, the verdict, and the run (resume, budget, the GPU lock between starts), on made-up
// numbers and an injected server, so nothing here depends on timing or a GPU. The run against the fake server (the real
// variants calls) is in compare-swap.test.ts.
//
//   REPO=$PWD <track>/run-tests.sh OUT.tap test/compare.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import type { RunResult, Runner } from "../lib/exec.ts";
import { gpuStatus, release, tryAcquire } from "../lib/gpulock.ts";
import { type Arm, type CompareDeps, type CompareFile, type Leg, MIN_STARTS, type StartRecord, compareLock, formatJudged, judge, runCompare, startOrders, wordsKey } from "../lib/compare.ts";
import { tmp } from "./helpers.ts";

/* ---------------------------------------------------------------- orders */

const IDS = (k: number) => ["D", "N", "P", "Q"].slice(0, k);
const counts = (rows: string[], ids: string[]) => ids.map((_, slot) => Object.fromEntries(ids.map((id) => [id, rows.filter((r) => r[slot] === id).length])));
const spread = (rows: string[], ids: string[]) => counts(rows, ids).map((c) => Math.max(...Object.values(c)) - Math.min(...Object.values(c)));

for (const k of [2, 3, 4]) {
  test(`orders over 6 starts of ${k} arms: every place gets every arm equally often, to within one, in staging and in running`, () => {
    const ids = IDS(k);
    const orders = [0, 1, 2, 3, 4, 5].map((i) => startOrders(ids, i));
    const stages = orders.map((o) => o.stage);
    const halves = orders.map((o) => o.run.slice(0, k));
    assert.ok(spread(stages, ids).every((x) => x <= 1), `staging places ${JSON.stringify(counts(stages, ids))}`);
    assert.ok(spread(halves, ids).every((x) => x <= 1), `running places ${JSON.stringify(counts(halves, ids))}`);
    if (k < 4) {
      assert.ok(spread(stages, ids).every((x) => x === 0), "exactly equal when the 6 starts divide evenly");
      assert.ok(spread(halves, ids).every((x) => x === 0));
    }
    for (const o of orders) {
      assert.deepEqual([...o.stage].sort(), ids, "every arm is staged once");
      assert.equal(o.run, o.run.slice(0, k) + [...o.run.slice(0, k)].reverse().join(""), "the run is a palindrome");
      assert.deepEqual([...o.run.slice(0, k)].sort(), ids, "each arm once in each half");
      assert.ok([...o.run.slice(0, k)].every((id, slot) => id !== o.stage[slot]), `nothing runs in the place it was staged in (${o.stage} ${o.run})`);
    }
  });
}

test("orders: three arms use all six staging orders, any longer run continues the same sequence, and the first four starts are balanced too", () => {
  const ids = IDS(3);
  const six = [0, 1, 2, 3, 4, 5].map((i) => startOrders(ids, i));
  assert.equal(new Set(six.map((o) => o.stage)).size, 6);
  assert.deepEqual(six.map((o) => o.stage), ["DNP", "NPD", "PDN", "DPN", "PND", "NDP"]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map((i) => startOrders(ids, i)).slice(0, 6), six);
  assert.deepEqual(startOrders(ids, 6), startOrders(ids, 0), "after every order, round again");
  assert.ok(spread(six.slice(0, 3).map((o) => o.stage), ids).every((x) => x === 0), "three starts: a Latin square");
  for (const k of [2, 3, 4]) for (let n = 1; n <= 24; n++) assert.ok(spread([...Array(n).keys()].map((i) => startOrders(IDS(k), i).stage), IDS(k)).every((x) => x <= 1), `${k} arms, ${n} starts`);
});

/* --------------------------------------------------------------- verdicts */

const arms = (k: number): Arm[] => IDS(k).map((id) => ({ id, pkg: `/pkg/${id.toLowerCase()}`, sha: id }));

/**
 * A file of made-up starts. In start i the base copy's two runs are `level + 3 i` (so the level drifts from start to
 * start, as it does between server starts) and an arm's are that plus `diffs[arm][i]`.
 */
function made(o: { diffs: Record<string, number[]>; metric?: string; level?: number; words?: Record<string, string[]>; extra?: Record<string, number>; metrics?: string[] }): CompareFile {
  const ids = ["D", ...Object.keys(o.diffs)];
  const n = Math.max(...Object.values(o.diffs).map((d) => d.length));
  const starts: StartRecord[] = [...Array(n).keys()].map((i) => {
    const { stage, run } = startOrders(ids, i);
    const base = (o.level ?? 100) + 3 * i;
    const legs: Leg[] = [...run].map((id, j) => ({
      arm: id,
      metrics: { [o.metric ?? "step_ms"]: base + (id === "D" ? 0 : o.diffs[id][i]), ...(o.extra ?? {}) },
      ...(o.words ? { words: o.words[id][i * 2 + (j < ids.length ? 0 : 1)] } : {}),
    }));
    return { index: i, stage, run, legs, usedS: 60, at: "2026-01-01T00:00:00Z" };
  });
  return { version: 1, arms: arms(ids.length).slice(0, ids.length), metrics: o.metrics ?? [o.metric ?? "step_ms"], startsTarget: 6, starts, attempts: starts.map((s) => ({ index: s.index, status: "ok" as const, waitedS: 0, usedS: s.usedS, at: s.at })) };
}
const pair = (j: ReturnType<typeof judge>, arm: string, vs: string, metric = "step_ms") => j.pairs.find((p) => p.arm === arm && p.vs === vs && p.metric === metric)!;

const FASTER = [-0.1, -0.12, -0.08, -0.11, -0.09, -0.1]; // mean -0.1, sd 0.014142, margin 2.5706 * 0.014142 / sqrt(6) = 0.014842
const SLOWER = [0.2, 0.22, 0.18, 0.21, 0.19, 0.2];
const INSIDE = [0.05, -0.04, 0.03, -0.05, 0.02, -0.01]; // mean 0

test("verdicts: faster, slower and inside the margin, each from the mean of the starts' differences and its t margin", () => {
  const j = judge(made({ diffs: { N: FASTER, P: SLOWER } }));
  assert.equal(j.starts, 6);
  assert.deepEqual(pair(j, "N", "D"), { arm: "N", vs: "D", metric: "step_ms", diff: -0.1, margin: 0.0148, percent: -0.093, perStart: FASTER, verdict: "faster" });
  assert.equal(pair(j, "P", "D").diff, 0.2);
  assert.equal(pair(j, "P", "D").verdict, "slower");
  // The two candidates against each other: P minus N per start is 0.3 +- 0.04 (margin 2.5706 * 0.028284 / sqrt(6)).
  assert.deepEqual([pair(j, "P", "N").diff, pair(j, "P", "N").margin, pair(j, "P", "N").verdict], [0.3, 0.0297, "slower"]);
  const inside = judge(made({ diffs: { N: INSIDE } }));
  assert.equal(pair(inside, "N", "D").diff, 0);
  assert.equal(pair(inside, "N", "D").verdict, "no difference");
  // A difference that is real but smaller than the margin is still no difference: 0.01 +- 0.0148.
  const small = judge(made({ diffs: { N: [0.01, 0.03, -0.01, 0.02, 0, 0.01] } }));
  assert.equal(pair(small, "N", "D").diff, 0.01);
  assert.ok(pair(small, "N", "D").margin! > 0.01);
  assert.equal(pair(small, "N", "D").verdict, "no difference");
});

test("verdicts: the better direction follows the metric (a rate is better higher), and only the primary metrics are judged", () => {
  const rate = judge(made({ diffs: { N: [-0.1, -0.12, -0.08, -0.11, -0.09, -0.1] }, metric: "dec_tps" }));
  assert.equal(pair(rate, "N", "D", "dec_tps").verdict, "slower", "fewer tokens a second is worse");
  const both = judge(made({ diffs: { N: FASTER }, extra: { code_tps: 50 }, metrics: ["step_ms"] }));
  assert.deepEqual(both.pairs.map((p) => p.metric), ["step_ms"], "code_tps is printed but not primary");
  const all = judge(made({ diffs: { N: FASTER }, extra: { code_tps: 50 }, metrics: [] }));
  assert.deepEqual(all.pairs.map((p) => p.metric).sort(), ["code_tps", "step_ms"], "no primary list: every metric all runs printed");
  assert.equal(pair(all, "N", "D", "code_tps").diff, 0);
});

test(`verdicts: fewer than ${MIN_STARTS} starts give no verdict, however clear, and ${MIN_STARTS} do`, () => {
  assert.equal(pair(judge(made({ diffs: { N: FASTER.slice(0, MIN_STARTS - 1) } })), "N", "D").verdict, "no verdict");
  assert.equal(pair(judge(made({ diffs: { N: FASTER.slice(0, MIN_STARTS) } })), "N", "D").verdict, "faster");
  const one = pair(judge(made({ diffs: { N: [-5] } })), "N", "D");
  assert.deepEqual([one.diff, one.margin, one.verdict], [-5, null, "no verdict"], "one start has no spread, so no margin");
  assert.equal(judge(made({ diffs: { N: [] } })).pairs.length, 0, "no starts: nothing to say");
});

const same = (n: number) => new Array(n).fill("a");
test("verdicts: a candidate whose words differ gets no verdict, unless the option allows it; the others are unaffected", () => {
  const words = { D: same(12), N: [...same(10), "x", "x"], P: same(12) };
  const j = judge(made({ diffs: { N: FASTER, P: SLOWER }, words }));
  assert.deepEqual(j.words, { D: true, N: false, P: true });
  assert.equal(j.invalid, undefined);
  assert.equal(pair(j, "N", "D").verdict, "words differ");
  assert.equal(pair(j, "P", "N").verdict, "words differ");
  assert.equal(pair(j, "P", "D").verdict, "slower");
  assert.match(formatJudged(j), /words differ in N/);
  assert.equal(pair(judge(made({ diffs: { N: FASTER, P: SLOWER }, words }), { allowWordsDiffer: true }), "N", "D").verdict, "faster");
  assert.equal(pair(judge({ ...made({ diffs: { N: FASTER, P: SLOWER }, words }), allowWordsDiffer: true }), "N", "D").verdict, "faster", "the file can carry the option");
  assert.equal(pair(judge(made({ diffs: { N: FASTER, P: SLOWER }, words })), "N", "D").diff, -0.1, "the numbers are still shown");
});

test("verdicts: the base copies' words differing among themselves make everything invalid", () => {
  const words = { D: ["a", "a", "a", "b", ...same(8)], N: same(12), P: same(12) };
  const j = judge(made({ diffs: { N: FASTER, P: SLOWER }, words }));
  assert.match(j.invalid ?? "", /base copies/);
  assert.ok(j.pairs.every((p) => p.verdict === "no verdict"));
  assert.match(formatJudged(j), /invalid: the base copies/);
  assert.ok(judge(made({ diffs: { N: FASTER, P: SLOWER }, words }), { allowWordsDiffer: true }).pairs.every((p) => p.verdict === "no verdict"), "the option does not make an unstable base valid");
});

test("verdicts: without answers in the perf output the words are not checked, and the text says so", () => {
  const j = judge(made({ diffs: { N: FASTER } }));
  assert.equal(j.words, undefined);
  assert.equal(pair(j, "N", "D").verdict, "faster");
  assert.match(formatJudged(j), /words: not checked/);
});

test("wordsKey: strings and lists of strings, the same text the same key, nothing else", () => {
  assert.equal(wordsKey(["a", "b"]), wordsKey("a\nb"));
  assert.notEqual(wordsKey("a"), wordsKey("b"));
  assert.equal(wordsKey(undefined), undefined);
  assert.equal(wordsKey([1]), undefined);
});

test("formatJudged: one line per arm pair and metric, with the difference, margin, percent and verdict", () => {
  const text = formatJudged(judge(made({ diffs: { N: FASTER } })));
  assert.match(text, /6 of 6 starts \(4 needed for a verdict\)/);
  assert.match(text, /N vs D {2}step_ms {2}-0\.1000 ± 0\.0148 \(-0\.093%\) {2}faster/);
});

/* ------------------------------------------------------------------- runs */

/**
 * A server in the test's hands: what lib/warm.ts's pair does, without a process. A run of the perf command (the injected
 * runner) answers from `answer(arm, startIndex)` for the arm the pair has selected, and the clock moves `legS` seconds for it.
 */
function world(o: { legS?: number; answer?: (arm: string, stage: string) => Record<string, unknown>; openFails?: (opened: number) => boolean; openS?: number } = {}) {
  let clock = 0;
  let selected = "A";
  let stage = "";
  let opened = 0;
  const opens: string[] = [];
  const events: string[] = [];
  const run: Runner = async (_cmd, _args, ro) => {
    assert.ok(ro?.env?.LOOM_PERF_URL, "every run measures the server in place");
    clock += (o.legS ?? 10) * 1000;
    const out = { step_ms: selected === "D" ? 10 : selected === "A" ? 10 : 9, ...(o.answer?.(selected, stage) ?? {}) };
    return { code: 0, stdout: `${JSON.stringify(out)}\n`, stderr: "", timedOut: false } satisfies RunResult;
  };
  const w: NonNullable<CompareDeps["warm"]> = {
    checkSwap: async () => ({ ok: true }),
    openWarmPair: async (op) => {
      const n = opened++;
      clock += (o.openS ?? 0) * 1000;
      stage = (op.swap?.stage ?? []).map((s) => s.arm).join("");
      opens.push(stage);
      events.push("open");
      if (o.openFails?.(n)) return { ok: false, detail: "swap fallback: the server died" };
      selected = "A";
      const wl = await op.swap!.warmLeg("http://fake");
      if (!wl.ok) return { ok: false, detail: wl.detail };
      return {
        ok: true,
        pair: {
          urls: { champ: "http://fake", trial: "http://fake" },
          select: async (arm: string) => ((selected = arm), { ok: true as const }),
          close: async () => void events.push("close"),
        },
      };
    },
  };
  return { run, warm: w, opens, events, now: () => clock, advance: (s: number) => void (clock += s * 1000) };
}

function setup(extra: Record<string, unknown> = {}) {
  const root = tmp("compare-");
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws);
  const pkgs = ["base", "n", "p", "q"].map((n) => {
    const d = path.join(root, n);
    fs.mkdirSync(path.join(d, "program"), { recursive: true });
    fs.writeFileSync(path.join(d, "model.json"), "{}");
    fs.writeFileSync(path.join(d, "program/k.loom"), n);
    return d;
  });
  const cfg = resolveConfig({ workspace: ws, stateDir: path.join(root, "state"), commands: { perf: "perf {pkg}" }, measure: { primary: ["step_ms"] }, ...extra }, { cwd: ws });
  return { root, cfg, pkgs, file: path.join(root, "out", "compare.json") };
}
const deps = (s: ReturnType<typeof setup>, w: ReturnType<typeof world>, more: Partial<CompareDeps> = {}): CompareDeps => ({ cfg: s.cfg, run: w.run, warm: w.warm, probe: { tempC: () => 40 }, sleep: async () => {}, now: w.now, ...more });
const orders = (k: number, n: number) => [...Array(n).keys()].map((i) => startOrders(IDS(k), i).stage);

test("a run measures each start's palindrome after one warm-up on the server's own start, and writes the file", async () => {
  const s = setup();
  const w = world();
  const r = await runCompare(deps(s, w), { base: s.pkgs[0], candidates: [s.pkgs[1], s.pkgs[2]], file: s.file, starts: 2 });
  assert.equal(r.stopped, "done");
  assert.equal(r.file.starts.length, 2);
  assert.deepEqual(r.file.starts.map((x) => [x.stage, x.run]), [0, 1].map((i) => Object.values(startOrders(IDS(3), i))));
  for (const st of r.file.starts) {
    assert.equal(st.legs.length, 6);
    assert.equal(st.warmup?.arm, "A", "the warm-up is on the startup version");
    assert.deepEqual(st.legs.map((l) => l.arm).join(""), st.run);
    assert.deepEqual(st.legs.map((l) => l.metrics.step_ms), [...st.run].map((id) => (id === "D" ? 10 : 9)), "each leg is the arm that was selected");
  }
  assert.deepEqual(w.opens, orders(3, 2), "every arm is staged, in the staging order of its start");
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file, "utf-8")), JSON.parse(JSON.stringify(r.file)), "the file holds what the run returned");
  assert.deepEqual(r.file.arms.map((a) => a.id), ["D", "N", "P"]);
  assert.equal(r.file.metrics.join(), "step_ms");
});

test("a crash is repeated once and the crashed attempt stays in the file; a second crash stops the run", async () => {
  const s = setup();
  const w = world({ openFails: (n) => n === 1 });
  const r = await runCompare(deps(s, w), { base: s.pkgs[0], candidates: [s.pkgs[1]], file: s.file, starts: 3 });
  assert.equal(r.stopped, "done");
  assert.deepEqual(r.file.attempts.map((a) => [a.index, a.status]), [[0, "ok"], [1, "crash"], [1, "ok"], [2, "ok"]]);
  assert.match(r.file.attempts[1].error ?? "", /^the server died$/, "the words of the fallback are not in the way");
  assert.equal(r.file.starts.length, 3);
  const again = world({ openFails: () => true });
  const stopped = await runCompare(deps(setup(), again), { base: s.pkgs[0], candidates: [s.pkgs[1]], file: path.join(s.root, "other.json"), starts: 3 });
  assert.equal(stopped.stopped, "crash");
  assert.deepEqual(stopped.file.attempts.map((a) => a.status), ["crash", "crash"]);
  assert.equal(again.opens.length, 2, "once and once more, no further");
});

test("a bad number ends the run at once and is never measured again", async () => {
  const s = setup();
  const w = world({ answer: (arm) => (arm === "D" ? { step_ms: undefined } : {}) });
  const r = await runCompare(deps(s, w), { base: s.pkgs[0], candidates: [s.pkgs[1]], file: s.file, starts: 3 });
  assert.equal(r.stopped, "bad");
  assert.equal(w.opens.length, 1, "no repeat");
  assert.deepEqual(r.file.attempts.map((a) => a.status), ["bad"]);
  assert.match(r.file.attempts[0].error ?? "", /printed no step_ms/);
  assert.ok((r.file.attempts[0].legs ?? []).length >= 1, "the runs before it are kept");
  assert.equal(r.file.starts.length, 0);
});

test("a second call with the same file goes on where it stopped and does not repeat a finished start", async () => {
  const s = setup();
  const w1 = world({ openFails: (n) => n >= 3 });
  const first = await runCompare(deps(s, w1), { base: s.pkgs[0], candidates: [s.pkgs[1], s.pkgs[2]], file: s.file, starts: 6 });
  assert.equal(first.stopped, "crash");
  assert.equal(JSON.parse(fs.readFileSync(s.file, "utf-8")).starts.length, 3, "the file has what was finished");
  const w2 = world();
  const second = await runCompare(deps(s, w2), { base: s.pkgs[0], candidates: [s.pkgs[1], s.pkgs[2]], file: s.file, starts: 6 });
  assert.equal(second.stopped, "done");
  assert.deepEqual(second.file.starts.map((x) => x.index), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(second.file.starts.map((x) => x.stage), orders(3, 6), "all six orders, each once");
  assert.deepEqual(w2.opens, orders(3, 6).slice(3), "the second call staged only the three that were missing");
  assert.deepEqual(second.file.attempts.map((a) => a.status), ["ok", "ok", "ok", "crash", "crash", "ok", "ok", "ok"]);
  const third = world();
  const nothing = await runCompare(deps(s, third), { base: s.pkgs[0], candidates: [s.pkgs[1], s.pkgs[2]], file: s.file, starts: 6 });
  assert.equal(nothing.stopped, "done");
  assert.equal(third.opens.length, 0, "a finished file measures nothing");
  const more = await runCompare(deps(s, third), { base: s.pkgs[0], candidates: [s.pkgs[1], s.pkgs[2]], file: s.file, starts: 8 });
  assert.deepEqual(third.opens, orders(3, 8).slice(6), "more starts continue the sequence");
  assert.equal(more.file.starts.length, 8);
});

test("a file of other packages, or of another focus, is not continued", async () => {
  const s = setup({ commands: { perf: "perf {pkg}", perfFocus: { long: "perf-long {pkg}" } } });
  await runCompare(deps(s, world()), { base: s.pkgs[0], candidates: [s.pkgs[1]], file: s.file, starts: 1 });
  await assert.rejects(runCompare(deps(s, world()), { base: s.pkgs[0], candidates: [s.pkgs[2]], file: s.file, starts: 2 }), /other packages/);
  await assert.rejects(runCompare(deps(s, world()), { base: s.pkgs[0], candidates: [s.pkgs[1]], file: s.file, starts: 2, focus: "long" }), /other packages or another focus/);
  fs.writeFileSync(path.join(s.pkgs[1], "program/k.loom"), "changed");
  await assert.rejects(runCompare(deps(s, world()), { base: s.pkgs[0], candidates: [s.pkgs[1]], file: s.file, starts: 2 }), /other packages/, "the same folder with other files");
});

test("the budget stops before a start that would not fit, and everything counts, repeats included", async () => {
  // Every start is 7 runs of 10 s (the warm-up and six): 70 s.
  for (const [budget, starts] of [[200, 2], [210, 3], [1000, 6]] as const) {
    const s = setup();
    const w = world();
    const r = await runCompare(deps(s, w), { base: s.pkgs[0], candidates: [s.pkgs[1], s.pkgs[2]], file: s.file, starts: 6, budgetS: budget });
    assert.equal(r.file.starts.length, starts, `budget ${budget} s`);
    assert.ok(w.now() <= budget * 1000, `${w.now() / 1000} s used of ${budget}`);
    assert.equal(r.stopped, starts === 6 ? "done" : "budget");
  }
  // The first start of a file has no estimate to go by and is tried; then there is no room for a second.
  const small = setup();
  const w1 = world();
  const one = await runCompare(deps(small, w1), { base: small.pkgs[0], candidates: [small.pkgs[1], small.pkgs[2]], file: small.file, starts: 6, budgetS: 69 });
  assert.deepEqual([one.file.starts.length, one.stopped], [1, "budget"]);
  // A repeat is paid for: 30 s for the crashed attempt, 80 for the one that worked (30 to open, 5 runs of 10 s), and no room for another start.
  const s = setup();
  const w = world({ openFails: (n) => n === 0, openS: 30 });
  const r = await runCompare(deps(s, w), { base: s.pkgs[0], candidates: [s.pkgs[1]], file: s.file, starts: 6, budgetS: 175 });
  assert.deepEqual(r.file.attempts.map((a) => a.status), ["crash", "ok"]);
  assert.equal(r.stopped, "budget");
  assert.ok(w.now() <= 175_000);
  // The next call, with a new budget, goes on.
  const next = await runCompare(deps(s, world()), { base: s.pkgs[0], candidates: [s.pkgs[1]], file: s.file, starts: 6, budgetS: 10_000 });
  assert.equal(next.file.starts.length, 6);
});

test("the budget covers the wait for the GPU: a start that no longer fits once the lock is taken is not run", async () => {
  const s = setup();
  const w = world();
  let released = 0;
  const gpu: CompareDeps["gpu"] = async (_p, o) => {
    if (released === 0) w.advance(120); // the first start waits 120 s for its turn
    return () => void released++;
  };
  const r = await runCompare(deps(s, w, { gpu }), { base: s.pkgs[0], candidates: [s.pkgs[1]], file: s.file, starts: 3, budgetS: 150 });
  assert.equal(r.file.starts.length, 1, "the first start is the one estimate-less try");
  assert.equal(r.stopped, "budget");
  assert.ok(w.now() <= 190_000);
  const tight = setup();
  const w2 = world();
  const none = await runCompare(deps(tight, w2, { gpu: async () => (w2.advance(200), () => {}) }), { base: tight.pkgs[0], candidates: [tight.pkgs[1]], file: tight.file, starts: 3, budgetS: 150 });
  assert.equal(none.file.starts.length, 0, "the lock came too late for anything");
  assert.equal(w2.opens.length, 0);
  assert.equal(none.stopped, "budget");
});

test("the GPU lock is held for one start at a time and is free in between", async () => {
  const s = setup({ gpuLocks: { enabled: true } });
  const w = world();
  const trace: string[] = [];
  const real = compareLock(s.cfg)!;
  const who = { who: "someone else", purpose: "a trial", priority: "trial" as const, timing: true };
  const holders = () => gpuStatus(s.cfg.stateDir, "local").holders.map((h) => h.who);
  const gpu: CompareDeps["gpu"] = async (purpose, o) => {
    assert.match(purpose, /start \d of 3/);
    const free = holders().length === 0;
    const rel = await real(purpose, o);
    trace.push(`taken (was free: ${free})`);
    return () => {
      trace.push(`holders while running: ${holders().join()}`);
      rel();
      // Between the starts someone else can take it at once.
      const other = tryAcquire(s.cfg.stateDir, "local", who);
      trace.push(`free after release: ${other.ok}`);
      if (other.ok) release(s.cfg.stateDir, "local", other.id);
    };
  };
  const r = await runCompare(deps(s, w, { gpu }), { base: s.pkgs[0], candidates: [s.pkgs[1]], file: s.file, starts: 3 });
  assert.equal(r.stopped, "done");
  assert.deepEqual(trace, ["taken (was free: true)", "holders while running: compare", "free after release: true"].concat(...[1, 2].map(() => ["taken (was free: true)", "holders while running: compare", "free after release: true"])));
  assert.deepEqual(holders(), [], "nothing held at the end");
  assert.equal(w.events.filter((e) => e === "open").length, 3);
});

test("the GPU lock is not taken when gpuLocks is off, and a crash does not keep it", async () => {
  const s = setup();
  assert.equal(compareLock(s.cfg), undefined);
  const on = setup({ gpuLocks: { enabled: true } });
  const r = await runCompare(deps(on, world({ openFails: () => true }), { gpu: compareLock(on.cfg) }), { base: on.pkgs[0], candidates: [on.pkgs[1]], file: on.file, starts: 2 });
  assert.equal(r.stopped, "crash");
  assert.deepEqual(gpuStatus(on.cfg.stateDir, "local").holders, [], "released after each failed attempt");
});

test("a package that cannot be swapped stops the run before any lock or server, with the reason", async () => {
  const s = setup();
  const w = world();
  const swap = { checkSwap: async () => ({ ok: false as const, detail: "model.json differs outside program .loom libraries" }), openWarmPair: w.warm.openWarmPair };
  let locked = 0;
  await assert.rejects(
    runCompare(deps(s, w, { warm: swap, gpu: async () => (locked++, () => {}) }), { base: s.pkgs[0], candidates: [s.pkgs[1]], file: s.file, starts: 3 }),
    /cannot be swapped inside one server.*separate servers: model\.json differs outside program \.loom libraries/,
  );
  assert.equal(locked, 0);
  assert.equal(w.opens.length, 0);
  assert.equal(fs.existsSync(s.file), false, "no file for a comparison that cannot be made");
});

test("the arguments are checked first: one to three candidates, a package folder, a known focus, a perf command, whole starts", async () => {
  const s = setup();
  const w = world();
  const run = (spec: Partial<Parameters<typeof runCompare>[1]>, d = deps(s, w)) => runCompare(d, { base: s.pkgs[0], candidates: [s.pkgs[1]], file: s.file, ...spec });
  await assert.rejects(run({ candidates: [] }), /one to 3 candidates/);
  await assert.rejects(run({ candidates: [s.pkgs[1], s.pkgs[2], s.pkgs[3], s.pkgs[1]] }), /one to 3 candidates/);
  await assert.rejects(run({ candidates: [s.root] }), /not a package folder/);
  await assert.rejects(run({ focus: "nothing" }), /Unknown focus nothing/);
  await assert.rejects(run({ starts: 0 }), /whole number/);
  await assert.rejects(run({ starts: 2.5 }), /whole number/);
  await assert.rejects(run({ budgetS: 0 }), /more than 0/);
  const noPerf = setup({ commands: {} });
  await assert.rejects(run({}, deps(noPerf, w)), /commands\.perf is not set/);
  assert.equal(w.opens.length, 0);
  // Three candidates are allowed: the arms are D N P Q.
  const four = await run({ candidates: [s.pkgs[1], s.pkgs[2], s.pkgs[3]], starts: 1 });
  assert.deepEqual(four.file.arms.map((a) => a.id), ["D", "N", "P", "Q"]);
  assert.equal(four.file.starts[0].legs.length, 8);
});

test("the focus names the perf command and its primary metrics", async () => {
  const s = setup({ commands: { perf: "perf {pkg}", perfFocus: { long: "perf-long {pkg}" } }, measure: { primary: ["step_ms"], focusPrimary: { long: ["long_ms"] } } });
  const seen: string[] = [];
  const w = world({ answer: () => ({ long_ms: 5 }) });
  const run: Runner = async (cmd, args, ro) => (seen.push(args.join(" ")), w.run(cmd, args, ro));
  const r = await runCompare(deps(s, w, { run }), { base: s.pkgs[0], candidates: [s.pkgs[1]], file: s.file, starts: 1, focus: "long" });
  assert.ok(seen.length && seen.every((c) => /perf-long /.test(c)), seen[0]);
  assert.deepEqual(r.file.metrics, ["long_ms"]);
  assert.equal(r.file.focus, "long");
});
