// Costs and budgets (lib/routing/economics.ts, budget.ts): cached and reasoning tokens, billed against estimated
// against unknown, limits by level, reservations under concurrency, the frontier reserve. Files in a temp folder only.
//
//   node --test test/routing-budget.test.ts

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { type Ask, check, entries, limitsInForce, reached, readRows, release, remaining, reserve, settle } from "../lib/routing/budget.ts";
import { SESSION_REQUESTS, costOf, estimateRun, estimateSession, pricingFor } from "../lib/routing/economics.ts";
import type { ModelEntry } from "../lib/routing/schema.ts";
import { tmp } from "./helpers.ts";

const PRICE = { input: 2, output: 10, cacheRead: 0.2, unit: "USD per 1M tokens" as const, source: "test", date: "2027-01-01" };
const model = (o: Partial<ModelEntry> = {}): ModelEntry => ({ name: "M", provider: "p", tier: "economy", prefer: ["pi"], backends: { pi: { model: "m", efforts: ["xhigh"] } }, ...o }) as ModelEntry;
const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

const T0 = "2027-01-01T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const ask = (id: string, usd: number, o: Partial<Ask> = {}): Ask => ({ id, ts: T0, owner: { assignment: id, lane: "a", campaign: "c", project: "p" }, amounts: { usd }, ...o });

test("cost: cached input at its own price, reasoning inside the output, long prompts per request", () => {
  near(costOf(PRICE, { input: 1e6, cacheRead: 1e6, output: 1e6, reasoning: 4e5 }).usd, 12.2);
  near(costOf({ ...PRICE, reasoning: "unbilled" }, { input: 0, output: 1e6, reasoning: 4e5 }).usd, 6);
  const long = { ...PRICE, longContext: [{ aboveTokens: 200_000, input: 4, output: 20 }] };
  near(costOf(long, [{ input: 1e5, output: 0 }, { input: 3e5, output: 0 }]).usd, 0.2 + 1.2);
});

test("cost: billed, estimated and unknown stay apart; a class without a price is an upper bound, no price is not zero", () => {
  assert.equal(costOf({ ...PRICE, billing: "api" }, { input: 1, output: 1 }).kind, "billed");
  for (const billing of ["gateway", "subscription", undefined] as const) assert.equal(costOf({ ...PRICE, billing }, { input: 1, output: 1 }).kind, "estimated");
  assert.deepEqual([costOf(undefined, { input: 1, output: 1 }).usd, costOf(undefined, { input: 1, output: 1 }).kind], [null, "unknown"]);
  const { cacheRead: _, ...noCache } = PRICE;
  const c = costOf(noCache, { input: 0, cacheRead: 1e6, output: 0 });
  near(c.usd, 2);
  assert.ok(c.upperBound && /cached input at the input price/.test(c.note!));
});

test("prices: the registry's, else the Claude list, else pi's table", () => {
  assert.equal(pricingFor(model({ pricing: PRICE }))?.source, "test");
  const opus = pricingFor(model({ backends: { claude: { model: "claude-opus-5-6[1m]", efforts: ["xhigh"] } } }));
  assert.ok(opus && opus.borrowed && opus.input > 0 && opus.billing === "gateway");
  assert.equal(pricingFor(model(), { "gw/m": { input: 8, output: 40, cacheRead: 0, cacheWrite: 0 } })?.cacheRead, undefined, "a zero cached price is no price");
  assert.equal(pricingFor(model()), undefined);
});

test("estimates: the 80th percentile of comparable runs, else weaker bases by name, never a guess", () => {
  const past = [1, 2, 3, 4, 10].map((usd) => ({ model: "m", role: "records", usd }));
  assert.deepEqual([estimateRun("m", "records", model(), PRICE, past).usd, estimateRun("m", "records", model(), PRICE, past).basis], [4, "role-history"]);
  assert.equal(estimateRun("m", "profiling", model(), PRICE, past).basis, "model-history");
  assert.equal(estimateRun("m", "profiling", model({ observed: { assignments: 9, usdPerAssignment: 3, source: "s", date: "2027-01-01" } }), PRICE, past.slice(0, 2)).usd, 3);
  const full = estimateRun("m", "records", model({ contextTokens: 1_000_000, maxOutputTokens: 100_000 }), PRICE, []);
  assert.equal(full.basis, "one-full-request");
  near(full.usd, 1.8 + 1);
  assert.deepEqual([estimateRun("m", "records", model(), undefined, []).usd, estimateRun("m", "records", model(), undefined, []).basis], [null, "none"]);
});

test("a lane session is estimated from sessions, never from single questions, and the other way round", () => {
  const big = model({ contextTokens: 1_000_000, maxOutputTokens: 100_000, observed: { assignments: 9, usdPerAssignment: 3, source: "s", date: "2027-01-01" } });
  const runs = (usd: number[], session: boolean) => usd.map((x) => ({ model: "m", role: "records", usd: x, ...(session ? { session } : {}) }));
  const questions = runs([1, 1, 1, 1, 1], false);
  const cold = estimateSession("m", big, PRICE, questions);
  assert.deepEqual([cold.basis, cold.n], ["full-requests", 0]);
  near(cold.usd, 2.8 * SESSION_REQUESTS);
  near(cold.least!, 2.8);
  near(estimateSession("m", big, PRICE, runs([90], true)).usd, 90);
  assert.equal(estimateSession("m", model({ observed: { ...big.observed!, usdPerSession: 40 } }), PRICE, []).usd, 40);
  assert.equal(estimateSession("m", big, PRICE, runs([10, 20, 30, 40, 400], true)).usd, 40);
  assert.equal(estimateRun("m", "records", big, PRICE, runs([10, 20, 30, 40, 400], true)).usd, 3, "five sessions say nothing of a question");
  assert.equal(estimateSession("m", model({ observed: big.observed }), PRICE, []).usd, 3 * SESSION_REQUESTS, "without a context size: the registry's question");
  assert.equal(estimateSession("m", model({ contextTokens: 1_000_000 }), undefined, []).usd, null, "and no price is no guess");
});

test("while a run goes on, what it has not used of its reservation stays set aside; the day it is in holds it", () => {
  const dir = tmp("rt-budget-");
  const limits = { campaign: { usd: 100 }, day: { usd: 60 } };
  const on = (min: number) => entries(readRows(dir), new Date(at(min)));
  reserve(dir, ask("1", 40), limits);
  settle(dir, "1", at(30), { usd: 5 }, { running: true });
  assert.deepEqual(on(31).map((e) => [e.spent.usd, e.held.usd, e.counts.usd]), [[5, 35, 40]]);
  assert.deepEqual(remaining(on(31), ask("x", 0).owner, limits, new Date(at(31))).map((r) => [r.level, r.used, r.reserved, r.left]), [["campaign", 5, 35, 60], ["day", 5, 35, 20]]);
  settle(dir, "1", at(24 * 60), { usd: 15 }, { running: true });
  assert.deepEqual(remaining(on(24 * 60 + 1), ask("x", 0).owner, limits, new Date(at(24 * 60 + 1))).map((r) => [r.level, r.used, r.reserved]), [["campaign", 15, 25], ["day", 10, 25]]);
  // Use that cannot be read any more: what was known and what was set aside stay, whichever is more.
  settle(dir, "1", at(24 * 60 + 30), {}, { unknown: ["usd"], running: true });
  assert.deepEqual(on(24 * 60 + 31).map((e) => [e.spent.usd, e.held.usd]), [[15, 25]]);
  settle(dir, "1", at(24 * 60 + 40), {}, { unknown: ["usd"] });
  assert.deepEqual(on(24 * 60 + 41).map((e) => [e.state, e.counts.usd]), [["settled", 40]]);
});

test("a running run has come to its limit by what it used, not by what is set aside for it; the others' holds count in full", () => {
  const dir = tmp("rt-budget-");
  const limits = { campaign: { usd: 100 } };
  const p = { reserveFraction: 0.3 };
  const now = new Date(at(60));
  const is = (id: string, part?: number) => reached(entries(readRows(dir), now), id, limits, p, now, part);
  reserve(dir, ask("1", 40), limits, p);
  reserve(dir, ask("2", 30), limits, p);
  assert.equal(is("1"), undefined, "nothing used yet, and 70 set aside");
  settle(dir, "1", at(50), { usd: 39 }, { running: true });
  assert.deepEqual([is("1"), is("1", 0.9)?.used], [undefined, 69]);
  settle(dir, "1", at(51), { usd: 41 }, { running: true });
  assert.deepEqual(is("1"), { level: "campaign", key: "usd", limit: 70, used: 71, kept: 30 });
  assert.equal(is("2"), undefined, "the other one is not held to what this one did: 41 and its own nothing");
  reserve(dir, ask("3", 28, { frontier: true, discovery: true }), limits, p);
  assert.equal(is("3"), undefined, "frontier work has what was kept for it");
  assert.equal(reached(entries(readRows(dir), now), "nobody", limits, p, now), undefined);
});

test("limits: the project's over a preset's, the command line only narrows, null grants nothing", () => {
  const { limits, notes } = limitsInForce({ day: { escalations: 20 }, campaign: { usd: null } }, { day: { escalations: 30 }, campaign: { usd: 50 } }, { campaign: { usd: 100, gpuMinutes: 60 }, day: { escalations: null } });
  assert.deepEqual(limits, { campaign: { usd: 50, gpuMinutes: 60 }, day: { escalations: 30 } });
  assert.match(notes[0], /campaign usd: 100 asked for, the limit stays 50/);
  assert.deepEqual(limitsInForce({ campaign: { usd: 50 } }, { campaign: { usd: null } }, undefined).limits, { campaign: { usd: 50 } });
  assert.equal(limitsInForce(undefined, undefined, { campaign: { usd: 25 } }).limits.campaign?.usd, 25);
});

test("every level with a limit applies, and only to what belongs to it", () => {
  const dir = tmp("rt-budget-");
  const limits = { lane: { usd: 5 }, campaign: { usd: 8 } };
  assert.deepEqual(reserve(dir, ask("1", 4), limits), []);
  assert.match(reserve(dir, ask("2", 2), limits)[0].why, /lane usd: 4 used or reserved of 5, 2 asked for/);
  const laneB = { assignment: "3", lane: "b", campaign: "c", project: "p" };
  assert.deepEqual(reserve(dir, ask("3", 4, { owner: laneB }), limits), []);
  assert.equal(reserve(dir, ask("4", 1, { owner: { ...laneB, assignment: "4" } }), limits)[0].level, "campaign");
  assert.deepEqual(reserve(dir, ask("5", 4, { owner: { assignment: "5", lane: "x", campaign: "other" } }), limits), []);
  const day = { day: { escalations: 1 } };
  assert.deepEqual(reserve(dir, ask("6", 0, { amounts: { escalations: 1 } }), day), []);
  assert.equal(reserve(dir, ask("7", 0, { amounts: { escalations: 1 } }), day)[0].level, "day");
  assert.deepEqual(reserve(dir, ask("8", 0, { amounts: { escalations: 1 }, ts: at(24 * 60) }), day), [], "a new day");
});

test("a campaign limit holds a lane that names no campaign: all its runs are one", () => {
  const dir = tmp("rt-budget-");
  const limits = { campaign: { usd: 10 } };
  const owner = (id: string, lane = "a") => ({ assignment: id, lane, project: "p" });
  assert.deepEqual(reserve(dir, ask("1", 6, { owner: owner("1") }), limits), []);
  assert.match(reserve(dir, ask("2", 6, { owner: owner("2") }), limits)[0].why, /campaign usd: 6 used or reserved of 10, 6 asked for/);
  assert.deepEqual(reserve(dir, ask("3", 6, { owner: owner("3", "b") }), limits), [], "another lane is another campaign");
  assert.deepEqual(reserve(dir, ask("4", 6, { owner: { ...owner("4"), campaign: "a" } }), limits), [], "and so is a named one");
});

test("tokens, minutes and experiments that are used up let no further model run start, and a tool that needs none of them may", () => {
  const dir = tmp("rt-budget-");
  reserve(dir, ask("1", 1), {});
  settle(dir, "1", at(1), { usd: 1, inputTokens: 500, gpuMinutes: 30, wallMinutes: 90, experiments: 4 });
  const es = entries(readRows(dir), new Date(at(2)));
  const run = ask("2", 1, { model: "worker" });
  for (const [key, used] of [["inputTokens", 500], ["gpuMinutes", 30], ["wallMinutes", 90], ["experiments", 4]] as const) {
    assert.match(check(es, run, { lane: { [key]: used } })[0].why, new RegExp(`lane ${key}: ${used} used of ${used}, nothing is left`));
    assert.deepEqual(check(es, run, { lane: { [key]: used + 1 } }), []);
  }
  assert.deepEqual(check(es, ask("3", 0, { amounts: {} }), { lane: { usd: 1, inputTokens: 500 } }), []);
});

test("the day's limit counts what was charged that day, also by a run that started on an earlier one", () => {
  const dir = tmp("rt-budget-");
  const limits = { day: { usd: 10, specialists: 1 } };
  const on = (min: number) => remaining(entries(readRows(dir), new Date(at(min))), ask("x", 0).owner, limits, new Date(at(min))).map((r) => [r.key, r.used + r.reserved]);
  reserve(dir, ask("1", 4), limits);
  assert.deepEqual(on(1), [["usd", 4], ["specialists", 0]]);
  settle(dir, "1", at(60), { usd: 3, specialists: 1 }, { running: true });
  settle(dir, "1", at(24 * 60), { usd: 12, specialists: 1 }, { running: true });
  assert.deepEqual(on(24 * 60 + 1), [["usd", 9], ["specialists", 0]], "the second day's share, not all 12");
  assert.match(check(entries(readRows(dir), new Date(at(24 * 60 + 1))), ask("2", 2, { ts: at(24 * 60 + 1) }), limits)[0].why, /day usd: 9 used or reserved of 10/);
  settle(dir, "1", at(24 * 60 + 5), { usd: 11, specialists: 1 });
  assert.deepEqual(on(24 * 60 + 6), [["usd", 8], ["specialists", 0]], "a final count that is lower takes back from its day");
});

test("settling replaces the reservation, a part it could not read keeps it, a lapsed run still counts", () => {
  const dir = tmp("rt-budget-");
  const limits = { campaign: { usd: 10, gpuMinutes: 60 } };
  reserve(dir, ask("1", 6, { amounts: { usd: 6, gpuMinutes: 30 } }), limits);
  settle(dir, "1", at(5), { usd: 1.5 }, { unknown: ["gpuMinutes"] });
  reserve(dir, ask("2", 2, { ttlMin: 10 }), limits);
  reserve(dir, ask("3", 3), limits);
  release(dir, "3", at(1), "the CLI did not start");
  const es = entries(readRows(dir), new Date(at(60)));
  assert.deepEqual(es.map((e) => [e.id, e.state, e.counts.usd]), [["1", "settled", 1.5], ["2", "lapsed", 2]]);
  assert.deepEqual(remaining(es, ask("x", 0).owner, limits, new Date(at(60))).map((r) => [r.key, r.used, r.reserved, r.left]), [["usd", 1.5, 2, 6.5], ["gpuMinutes", 30, 0, 30]]);
  fs.appendFileSync(path.join(dir, "budget.jsonl"), '{"type":"reserve","id":"torn');
  assert.equal(entries(readRows(dir), new Date(at(60))).length, 2);
});

test("an unknown cost is refused where a limit could not be held, and passes where there is none", () => {
  const a = ask("1", 0, { amounts: {}, unknown: ["usd"] });
  assert.match(check([], a, { campaign: { usd: 50 } })[0].why, /not known, so the limit could not be held/);
  assert.deepEqual(check([], a, { campaign: { gpuMinutes: 50 } }), []);
});

test("the frontier reserve is left alone by other work, open to frontier work, and never raises the limit", () => {
  const dir = tmp("rt-budget-");
  const limits = { campaign: { usd: 10 } };
  const p = { reserveFraction: 0.2, explorationFraction: 0.05 };
  assert.deepEqual(reserve(dir, ask("1", 7), limits, p), []);
  assert.match(reserve(dir, ask("2", 2), limits, p)[0].why, /2 of 10 is kept for frontier work, and the rest has 1 left/);
  assert.deepEqual(reserve(dir, ask("3", 2, { frontier: true, model: "astra" }), limits, p), []);
  assert.equal(reserve(dir, ask("4", 2, { frontier: true, model: "astra" }), limits, p)[0].level, "campaign");
  assert.match(check([], ask("5", 1, { exploration: true }), limits, p)[0].why, /exploration may use 0.5/);
});

test("concurrency by model and in all counts only what is running", () => {
  const dir = tmp("rt-budget-");
  const p = { perModel: { astra: 1 }, workers: 2 };
  assert.deepEqual(reserve(dir, ask("1", 1, { model: "astra" }), {}, p), []);
  assert.match(reserve(dir, ask("2", 1, { model: "astra" }), {}, p)[0].why, /1 runs of astra at a time/);
  assert.deepEqual(reserve(dir, ask("3", 1, { model: "worker" }), {}, p), []);
  assert.equal(reserve(dir, ask("4", 1, { model: "worker" }), {}, p)[0].level, "workers");
  settle(dir, "1", at(1), { usd: 1 });
  assert.deepEqual(reserve(dir, ask("5", 1, { model: "astra" }), {}, p), []);
});

test("eight processes reserving at once take exactly what the budget has", async () => {
  const dir = tmp("rt-budget-");
  const lib = path.resolve(import.meta.dirname, "..", "lib", "routing", "budget.ts");
  const code = `import(${JSON.stringify(lib)}).then((b) => { const no = b.reserve(process.argv[1], { id: process.argv[2], ts: ${JSON.stringify(T0)}, owner: { assignment: process.argv[2], lane: "a", campaign: "c" }, amounts: { usd: 2 } }, { campaign: { usd: 10 } }); process.exit(no.length ? 3 : 0); })`;
  const codes = await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise<number | null>((done) => spawn(process.execPath, ["-e", code, dir, `w${i}`], { stdio: "ignore" }).on("exit", done))));
  assert.deepEqual([codes.filter((c) => c === 0).length, codes.filter((c) => c === 3).length], [5, 3]);
  assert.equal(readRows(dir).length, 5);
});
