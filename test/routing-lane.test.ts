// A lane session under a preset (lib/routing/lanerun.ts, lane.ts newAgentRouting, extensions/routing.ts): its start
// decided and held, its use charged while it runs and never given back, a spent budget that pauses it, what its agent is
// told and may hand off, and new agents in herdr that start on their role's route. Fake CLIs and temp folders.
//
//   node --test test/routing-lane.test.ts

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import routingExt from "../extensions/routing.ts";
import { recordAgent } from "../lib/agents.ts";
import { type LoomConfig, loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { pending } from "../lib/inbox.ts";
import { Ledger } from "../lib/ledger.ts";
import { readPause, writePause } from "../lib/pause.ts";
import { entries, readRows } from "../lib/routing/budget.ts";
import { laneRouting, newAgentRouting, paneArgs, routingFlag } from "../lib/routing/lane.ts";
import { abandonLane, chargeLane, endDead, giveOverride, laneRefusal, lastLaneRun, startLane, transitionText } from "../lib/routing/lanerun.ts";
import { admitFiles, type Trusted, recordReview, reviewRefusal, trustedChanges, verdictOf } from "../lib/routing/review.ts";
import { budgetPolicy } from "../lib/routing/decide.ts";
import { laneState } from "../lib/routing/run.ts";
import { type SlotIo, openSlot, slotRouting } from "../lib/routing/slots.ts";
import { readDecisionRows, readScopes } from "../lib/routing/store.ts";
import { tmp } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const price = (input: number, output: number) => ({ input, output, cacheRead: input / 10, unit: "USD per 1M tokens", source: "test", date: "2027-01-01" });
const observed = (usd: number) => ({ assignments: 20, usdPerAssignment: usd, usdPerSession: usd, source: "test", date: "2027-01-01" });
const bound = (id: string, tier: string, usd: number, p: unknown) => ({ name: id, provider: "example", tier, prefer: ["agy"], backends: { agy: { bin: "agy-wrap", model: id, efforts: ["xhigh"], effortFlag: false } }, pricing: p, observed: observed(usd) });
const OVERLAY = { models: { worker: bound("example-worker", "economy", 1, price(1, 5)), strategist: bound("example-strategist", "standard", 3, price(3, 15)), astra: { pricing: price(8, 40), observed: observed(8) }, opus: { observed: observed(6) } } };

function world(routing: Record<string, unknown> | undefined) {
  const base = tmp("rt-lane-");
  const ws = path.join(base, "demo", "lane-a");
  const xdg = path.join(base, "xdg");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(xdg, "loom-harness"), { recursive: true });
  fs.writeFileSync(path.join(xdg, "loom-harness", "models.json"), JSON.stringify(OVERLAY));
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", piModel: "gw/old", ...(routing ? { routing } : {}) }));
  const cfg: LoomConfig = loadConfig(ws);
  let clock = Date.parse("2027-01-01T10:00:00.000Z");
  let id = 0;
  const agyDir = path.join(base, "agy");
  const io: SlotIo = {
    env: { XDG_CONFIG_HOME: xdg },
    home: base,
    probe: { which: (b) => `/bin/${b}`, piModels: () => [], exists: () => true, codexHome: base },
    budgetDir: path.join(base, "budget"),
    piPrices: {},
    now: () => new Date(clock),
    newId: () => `l${++id}`,
    roots: { piSessionsDir: null, claudeProjectsDir: null, codexSessionsDir: null, agyDir },
  };
  /** The requests an agy session of this folder has on record: [hours after start, input tokens]. */
  const session = (sid: string, requests: Array<[number, number]>) => {
    const d = path.join(agyDir, "brain", sid, ".system_generated", "logs");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "transcript.jsonl"), requests.map(([h, n]) => JSON.stringify({ type: "PLANNER_RESPONSE", created_at: new Date(Date.parse("2027-01-01T10:00:00.000Z") + h * 3_600_000).toISOString(), model: "example-worker", input_tokens: n, output_tokens: 0 })).join("\n"));
    const f = path.join(agyDir, "conversation_summaries.json");
    const rows = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf-8")) : [];
    if (!rows.some((r: any) => r.conversation_id === sid)) fs.writeFileSync(f, JSON.stringify([...rows, { conversation_id: sid, workspace_uris: [`file://${ws}`] }]));
  };
  const spent = () => entries(readRows(io.budgetDir!), io.now!()).map((e) => [e.state, e.counts.usd]);
  return { base, ws, xdg, cfg, io, session, spent, hours: (h: number) => void (clock += h * 3_600_000), rows: () => readDecisionRows(cfg.stateDir) };
}

const LANE = { role: "kernel-implementation", model: "worker" };

test("a lane's start is decided and held; its use is charged while it runs, and its end is the outcome", async () => {
  const w = world({ preset: "balanced" });
  const d = startLane(w.cfg, LANE, w.io)!;
  assert.deepEqual([d.slot, d.model, d.project, d.lane], ["lane", "worker", "demo", "lane-a"]);
  assert.deepEqual(w.spent(), [["running", 1]]);
  // A resumed session: what it used before this start belongs to an earlier one. Another session is another run's.
  w.session("mine", [[-5, 9_000_000], [0.5, 1_000_000], [1, 1_000_000]]);
  w.session("companion", [[0.7, 5_000_000]]);
  w.hours(1);
  assert.equal((await chargeLane(w.cfg, { id: d.id, session: { cli: "agy", ids: ["mine"] } }, w.io))?.spent, undefined);
  assert.deepEqual(w.spent(), [["running", 2]], "$1 per million tokens, twice, and it still counts as running");
  // A file that is gone gives nothing back.
  await chargeLane(w.cfg, { id: d.id, session: { cli: "agy", ids: ["lost"] } }, w.io);
  assert.deepEqual(w.spent(), [["running", 2]]);
  w.hours(1);
  await chargeLane(w.cfg, { id: d.id, session: { cli: "agy", ids: ["mine"] }, final: true }, w.io);
  assert.deepEqual(w.spent(), [["settled", 2]]);
  const o = w.rows().findLast((r) => r.type === "outcome") as any;
  assert.deepEqual([o.id, o.usd, o.wallMinutes, o.result], [d.id, 2, 120, "unknown"]);
});

test("the sessions of one run are added up, whoever charges next knows only its own", async () => {
  const w = world({ preset: "premium", roles: { "kernel-implementation": { model: "astra", backend: "codex" } } });
  const d = startLane(w.cfg, { ...LANE, model: "astra" }, w.io)!;
  const counts = () => entries(readRows(w.io.budgetDir!), w.io.now!())[0].counts;
  w.session("one", [[0.1, 1_000_000]]);
  w.session("two", [[0.3, 2_000_000]]);
  w.hours(1);
  const charge = (ids: string[], final = false) => chargeLane(w.cfg, { id: d.id, session: { cli: "agy", ids }, final }, w.io);
  await charge(["one"]);
  assert.deepEqual([counts().usd, counts().specialists], [8, 1], "and it still counts as a frontier run");
  await charge(["two"]);
  assert.equal(counts().usd, 24);
  await charge(["two"], true);
  assert.deepEqual([counts().usd, counts().specialists], [24, 1]);
});

test("a move of the lane's state that somebody else's look brought in is told at the lane's next one", async () => {
  const w = world({ preset: "adaptive" });
  const d = startLane(w.cfg, LANE, w.io)!;
  const first = (await chargeLane(w.cfg, { id: d.id }, w.io))!;
  const s = slotRouting(w.cfg, w.io)!;
  laneState(s.d, s.lane, undefined, [{ id: "scoped", ts: w.io.now!().toISOString(), kind: "scoped", by: "user", established: true, criteria: true, bounded: true }]);
  const next = (await chargeLane(w.cfg, { id: d.id, seen: first.seen }, w.io))!;
  assert.deepEqual(next.transitions.map((t) => [t.from, t.to]), [["triage", "exploit"]]);
  assert.deepEqual((await chargeLane(w.cfg, { id: d.id, seen: next.seen }, w.io))!.transitions, [], "once");
});

test("a lane whose CLI ended before its first request holds nothing; one that asked anything keeps what was held", async () => {
  const w = world({ preset: "balanced" });
  const d = startLane(w.cfg, LANE, w.io)!;
  assert.equal(await abandonLane(w.cfg, d.id, "agy", w.io), true);
  assert.deepEqual(w.spent(), []);
  const e = startLane(w.cfg, LANE, w.io)!;
  w.session("mine", [[0.1, 1000]]);
  assert.equal(await abandonLane(w.cfg, e.id, "agy", w.io), false);
  assert.deepEqual(w.spent(), [["running", 1]]);
});

test("a lane with a review role starts in whatever state the lane is in, on the model its decision names", () => {
  for (const role of ["scientific-review", "assumption-review", "strategic-review"])
    for (const preference of ["economy", "balanced", "performance"]) {
      const w = world({ preset: "adaptive", preference });
      const route = laneRouting({ root: ROOT, rawCfg: { routing: w.cfg.routing }, flags: { role }, stateDir: w.cfg.stateDir, lane: slotRouting(w.cfg, w.io)!.lane, env: { PATH: "/bin", XDG_CONFIG_HOME: w.xdg }, home: w.base, exists: (f) => f.startsWith("/bin/") || fs.existsSync(f), read: (f) => fs.readFileSync(f, "utf-8") })!.route;
      assert.equal(startLane(w.cfg, { role, model: route.model }, w.io)!.model, route.model, `${role}, ${preference}`);
    }
});

test("a session that died stops counting as running, and its use stays charged; the next start ends it with what its CLI recorded", async () => {
  const w = world({ preset: "balanced" });
  const d = startLane(w.cfg, LANE, w.io)!;
  w.session("mine", [[0.5, 1_000_000]]);
  w.hours(1);
  const charge = () => chargeLane(w.cfg, { id: d.id, session: { cli: "agy", ids: ["mine"] } }, w.io);
  await charge();
  const entry = () => entries(readRows(w.io.budgetDir!), w.io.now!())[0];
  assert.deepEqual([w.spent(), entry().held], [[["running", 1]], {}]);
  assert.deepEqual(await endDead(w.cfg, w.io, () => true), [], "its process is alive");
  w.hours(3);
  assert.deepEqual(w.spent(), [["lapsed", 1]]);
  // It had asked more before it was killed.
  w.session("mine", [[0.5, 1_000_000], [1.5, 2_000_000]]);
  assert.deepEqual([await endDead(w.cfg, w.io, () => false), await endDead(w.cfg, w.io, () => false)], [[d.id], []]);
  assert.deepEqual(w.spent(), [["settled", 3]]);

  // Killed before its first request: what it held is free again. One that is only starting is left alone.
  const e = startLane(w.cfg, LANE, w.io)!;
  fs.rmSync(path.join(w.base, "agy"), { recursive: true });
  assert.deepEqual(await endDead(w.cfg, w.io, () => false), []);
  w.hours(1);
  assert.deepEqual(await endDead(w.cfg, w.io, () => false), [e.id]);
  assert.deepEqual(w.spent(), [["settled", 3]]);
});

test("lanes on one budget: each needs room for all it is expected to use, and the rest goes to one that is alone", async () => {
  const w = world({ preset: "balanced", budgets: { campaign: { usd: 100 } }, campaign: "c" });
  const big = JSON.parse(JSON.stringify(OVERLAY));
  Object.assign(big.models.worker, { contextTokens: 1_000_000 });
  big.models.worker.observed.usdPerSession = 40;
  fs.writeFileSync(path.join(w.xdg, "loom-harness", "models.json"), JSON.stringify(big));
  const lane = (n: string): LoomConfig => {
    const ws = path.join(w.base, "demo", n);
    fs.mkdirSync(ws, { recursive: true });
    fs.copyFileSync(path.join(w.ws, "loom-distro.json"), path.join(ws, "loom-distro.json"));
    return loadConfig(ws);
  };
  const lanes = ["l1", "l2", "l3", "l4", "l5", "l6"].map(lane);
  const started = lanes.map((cfg) => {
    try {
      return startLane(cfg, LANE, w.io)!;
    } catch (e) {
      return (e as Error).message;
    }
  });
  assert.deepEqual(started.map((x) => typeof x), ["object", "object", "string", "string", "string", "string"], "two of six at $40 on $100");
  assert.match(started[2] as string, /80 used or reserved of 100, 40 asked for.*give each lane its own part \(budgets\.lane\.usd\)/s);
  // A part of it is charged: the rest stays set aside.
  const [a, b] = started as Array<{ id: string }>;
  w.session("sa", [[0.1, 5_000_000]]);
  w.hours(1);
  const roots = (cfg: LoomConfig, sid: string) => {
    const f = path.join(w.base, "agy", "conversation_summaries.json");
    fs.writeFileSync(f, JSON.stringify([...JSON.parse(fs.readFileSync(f, "utf-8")).filter((r: any) => r.conversation_id !== sid), { conversation_id: sid, workspace_uris: [`file://${cfg.workspace}`] }]));
  };
  roots(lanes[0], "sa");
  const charge = (cfg: LoomConfig, id: string, sid: string, final = false) => chargeLane(cfg, { id, session: { cli: "agy", ids: [sid] }, final }, w.io);
  assert.equal((await charge(lanes[0], a.id, "sa"))!.spent, undefined);
  assert.deepEqual(w.spent(), [["running", 40], ["running", 40]]);
  assert.match(laneRefusal(lanes[2], LANE, w.io)!, /80 used or reserved/);
  // Past its own estimate it goes on, up to what the other still holds.
  w.session("sa", [[0.1, 59_000_000]]);
  roots(lanes[0], "sa");
  const near = (await charge(lanes[0], a.id, "sa"))!;
  assert.deepEqual([near.spent, near.nearly], [undefined, "campaign usd: 99 of 100 used"]);
  w.session("sa", [[0.1, 60_000_000]]);
  roots(lanes[0], "sa");
  assert.match((await charge(lanes[0], a.id, "sa"))!.spent!, /^campaign usd: 100 of 100 used$/);
  await charge(lanes[0], a.id, "sa", true);
  // The other ends early; the third lane is alone with the 20 that are left, and pauses there.
  w.session("sb", [[0.1, 20_000_000]]);
  roots(lanes[1], "sb");
  await charge(lanes[1], b.id, "sb", true);
  const c = startLane(lanes[2], LANE, w.io)!;
  assert.ok(c.reasons.some((r) => /^\$20\.00 is what its budget leaves of the \$40\.00/.test(r)), c.reasons.join("\n"));
  assert.match(laneRefusal(lanes[3], LANE, w.io)!, /100 used or reserved of 100/);
  // With a part of its own, a lane sets aside no more than that, whatever it is expected to use.
  const own = lanes.map((cfg) => ({ ...cfg, routing: { ...cfg.routing, campaign: "d", budgets: { campaign: { usd: 100 }, lane: { usd: 16 } } } }));
  assert.deepEqual(own.slice(3).map((cfg) => startLane(cfg, LANE, w.io)!.action), ["run", "run", "run"]);
  assert.equal(laneRefusal(own[2], LANE, w.io) === undefined, false, "and this one has used its part already");
});

test("a running lane leaves what is kept for frontier work and discovery, and what it starts may use what it set aside", async () => {
  const w = world({ preset: "adaptive", budgets: { campaign: { usd: 20 } } });
  const big = JSON.parse(JSON.stringify(OVERLAY));
  big.models.worker.contextTokens = 1_000_000;
  big.models.worker.observed.usdPerSession = 40;
  fs.writeFileSync(path.join(w.xdg, "loom-harness", "models.json"), JSON.stringify(big));
  const s = slotRouting(w.cfg, w.io)!;
  laneState(s.d, s.lane, undefined, [{ id: "scoped", ts: w.io.now!().toISOString(), kind: "scoped", by: "user", established: true, criteria: true, bounded: true }]);
  const { reserveFraction = 0, discoveryFraction = 0 } = budgetPolicy(s.d.ctx).policy;
  const share = 20 * (1 - reserveFraction - discoveryFraction);
  const d = startLane(w.cfg, LANE, w.io)!;
  assert.deepEqual(w.spent(), [["running", share]], "alone, it has all of its share");
  const child = openSlot(w.cfg, { slot: "companion:implementer", task: "a bounded step" }, { ...w.io, env: { ...w.io.env, LOOM_ROUTING_RUN: d.id } })!;
  assert.equal(child.decision.action, "run");
  w.session("mine", [[0.1, (share - 1) * 1_000_000]]);
  w.hours(1);
  const c = (await chargeLane(w.cfg, { id: d.id, session: { cli: "agy", ids: ["mine"] } }, w.io))!;
  assert.match(c.spent!, new RegExp(`^campaign usd: ${share} of ${share} used; ${20 - share} more is kept for frontier work and discovery$`));
  assert.deepEqual([c.transitions, readScopes(w.cfg.stateDir)[0].state], [[], "exploit"], "the session pauses, the search does not");
  assert.match(laneRefusal(w.cfg, LANE, w.io)!, new RegExp(`campaign usd: ${share + 1} used or reserved of 20`), "with the 1 its session had not used yet");
});

test("a spent budget is said once to the lane's state and refuses the next start, until the operator gives more", async () => {
  const w = world({ preset: "adaptive", budgets: { lane: { usd: 2 } } });
  const s = slotRouting(w.cfg, w.io)!;
  laneState(s.d, s.lane, undefined, [{ id: "scoped", ts: w.io.now!().toISOString(), kind: "scoped", by: "user", established: true, criteria: true, bounded: true }]);
  const d = startLane(w.cfg, LANE, w.io)!;
  w.session("mine", [[0.1, 2_500_000]]);
  w.hours(1);
  const c = (await chargeLane(w.cfg, { id: d.id, session: { cli: "agy", ids: ["mine"] } }, w.io))!;
  assert.match(c.spent!, /^lane usd: 2\.5 of 2 used$/);
  assert.deepEqual(c.transitions.map((t) => [t.from, t.to]), [["exploit", "paused"]]);
  assert.equal(transitionText(c), undefined, "the pause tells the agent, not the routing");
  assert.deepEqual((await chargeLane(w.cfg, { id: d.id, session: { cli: "agy", ids: ["mine"] } }, w.io))!.transitions, []);
  assert.match(laneRefusal(w.cfg, LANE, w.io)!, /paused \(budget\)/);
  const before = w.rows().length;
  assert.throws(() => startLane(w.cfg, LANE, w.io), /not started \(routing, adaptive, paused\)/);
  assert.equal(w.rows().length, before + 1, "the refusal is on record, the question before it was not");
  // More budget from the operator: it goes on where it was.
  const richer = { ...w.cfg, routing: { preset: "adaptive", budgets: { lane: { usd: 10 } } } };
  assert.equal(laneRefusal(richer, LANE, w.io), undefined);
  assert.equal(startLane(richer, LANE, w.io)!.state, "exploit");
});

test("the operator's override: one run and what it starts go past a spent budget, and their use still counts for the others", async () => {
  const w = world({ preset: "balanced", budgets: { lane: { usd: 2 } } });
  const ask = (run: string, slot: string, task: string) => openSlot(w.cfg, { slot: `companion:${slot}`, task }, { ...w.io, env: { ...w.io.env, LOOM_ROUTING_RUN: run } })!;
  const review = (run: string) => ask(run, "reviewer", "is it right?");
  const d = startLane(w.cfg, LANE, w.io)!;
  w.session("mine", [[0.1, 2_500_000]]);
  w.hours(1);
  const charge = () => chargeLane(w.cfg, { id: d.id, session: { cli: "agy", ids: ["mine"] } }, w.io);
  assert.match((await charge())!.spent!, /^lane usd: 2\.5 of 2 used$/);
  assert.match(laneRefusal(w.cfg, LANE, w.io)!, /lane usd/);
  assert.throws(() => review(d.id), /lane usd: 2\.5 used or reserved of 2, 6 asked for/);

  // Given to the run that is going on: it is not paused again, and its reviewer starts.
  assert.equal(lastLaneRun(w.rows())!.id, d.id);
  giveOverride(w.cfg, { id: d.id, reason: "the release" }, w.io);
  assert.equal((await charge())!.spent, undefined);
  const r = review(d.id).decision;
  assert.deepEqual([r.action, r.request.override], ["run", { run: d.id, reason: "the release" }]);
  assert.ok(r.reasons.concat(r.budget?.notes ?? []).some((x) => /the operator overrides the budgets for l\d+ \(the release\)/.test(x)), JSON.stringify(r));
  assert.equal(ask(r.id, "implementer", "apply the fix").decision.action, "run", "and what the reviewer starts");
  assert.throws(() => ask(d.id, "reviewer", "is the proof right?"), /1 runs of opus at a time, the most allowed/, "what protects the provider stays");
  assert.deepEqual(w.spent().map((e) => e[1]), [2.5, 6, 1], "all of it is counted");

  // Another run has no part in it, and taken back it holds again.
  assert.match(laneRefusal(w.cfg, LANE, w.io)!, /lane usd: 9\.5 used or reserved of 2/);
  giveOverride(w.cfg, { id: d.id, off: true }, w.io);
  assert.throws(() => review(d.id), /lane usd/);
  assert.match((await charge())!.spent!, /^lane usd/);
});

test("a deadline holds under any preset: no start after it, and a running session pauses at it unless the operator overrides", async () => {
  const w = world({ preset: "balanced", deadline: "90m" });
  const d = startLane(w.cfg, LANE, w.io)!;
  const charge = () => chargeLane(w.cfg, { id: d.id, session: { cli: "agy", ids: [] } }, w.io);
  w.hours(1);
  assert.equal((await charge())!.spent, undefined);
  w.hours(1);
  assert.equal((await charge())!.spent, "the deadline 2027-01-01T11:30:00.000Z has passed", "from the lane's first run");
  assert.match(laneRefusal(w.cfg, LANE, w.io)!, /^the deadline 2027-01-01T11:30:00\.000Z has passed$/);
  giveOverride(w.cfg, { id: d.id }, w.io);
  assert.equal((await charge())!.spent, undefined);

  const a = world({ preset: "adaptive", deadline: "90m" });
  const s = slotRouting(a.cfg, a.io)!;
  laneState(s.d, s.lane, undefined, [{ id: "scoped", ts: a.io.now!().toISOString(), kind: "scoped", by: "user", established: true, criteria: true, bounded: true }]);
  const e = startLane(a.cfg, LANE, a.io)!;
  a.hours(2);
  assert.deepEqual((await chargeLane(a.cfg, { id: e.id, session: { cli: "agy", ids: [] } }, a.io))!.transitions.map((t) => [t.from, t.to]), [["exploit", "paused"]]);

  // On the command line a duration counts from the command, so that a relaunch does not start it again.
  const before = Date.now();
  const r: { deadline?: string } = {};
  assert.ok(routingFlag("--deadline", () => "8h", r));
  const at = Date.parse(r.deadline!) - 8 * 3_600_000;
  assert.ok(at >= before && at <= Date.now(), r.deadline);
  assert.throws(() => routingFlag("--deadline", () => "soon", {}), /an ISO time, or a duration/);
});

test("an override at the start: past the money and the deadline, never past how many runs go at once", () => {
  const w = world({ preset: "balanced", deadline: "2027-01-01T09:00:00Z", budgets: { lane: { usd: 0.5, concurrent: 1 } } });
  const over = { ...LANE, override: { reason: "one more" } };
  assert.match(laneRefusal(w.cfg, LANE, w.io)!, /the deadline .* has passed/);
  assert.match(laneRefusal({ ...w.cfg, routing: { preset: "balanced", budgets: { lane: { usd: 0.5 } } } }, LANE, w.io)!, /lane usd/);
  assert.equal(laneRefusal(w.cfg, over, w.io), undefined);
  assert.deepEqual([w.rows(), w.spent()], [[], []], "the question leaves nothing behind");
  const d = startLane(w.cfg, over, w.io)!;
  assert.deepEqual([d.request.override, w.spent()], [{ run: d.id, reason: "one more" }, [["running", 1]]]);
  assert.match(laneRefusal(w.cfg, over, w.io)!, /lane concurrent: 1 used or reserved of 1/);
});

test("an adaptive lane that rests on its budget works on under an override, in the state it rested from", async () => {
  const w = world({ preset: "adaptive", budgets: { lane: { usd: 2 } } });
  const s = slotRouting(w.cfg, w.io)!;
  laneState(s.d, s.lane, undefined, [{ id: "scoped", ts: w.io.now!().toISOString(), kind: "scoped", by: "user", established: true, criteria: true, bounded: true }]);
  const d = startLane(w.cfg, LANE, w.io)!;
  w.session("mine", [[0.1, 2_500_000]]);
  w.hours(1);
  await chargeLane(w.cfg, { id: d.id, session: { cli: "agy", ids: ["mine"] } }, w.io);
  assert.match(laneRefusal(w.cfg, LANE, w.io)!, /paused \(budget\)/);
  const next = startLane(w.cfg, { ...LANE, override: {} }, w.io)!;
  assert.deepEqual([next.state, next.model], ["exploit", "worker"]);
  // The operator's own stop is not a budget: nothing overrides it.
  laneState(s.d, s.lane, undefined, [{ id: "stop", ts: w.io.now!().toISOString(), kind: "paused", by: "user", cause: "stop" }]);
  assert.match(laneRefusal(w.cfg, { ...LANE, override: {} }, w.io)!, /paused/);
});

test("a lane whose route moved while it started is not run on the old one, and holds nothing", () => {
  const w = world({ preset: "balanced" });
  assert.throws(() => startLane(w.cfg, { ...LANE, model: "astra" }, w.io), /changed while it was starting \(astra, now worker\)/);
  assert.deepEqual(w.spent(), []);
});

test("new agents: a lane carries its role and no state; who starts it does not pass on its own role; an overseer is a plain pane", () => {
  const w = world(undefined);
  const ask = (o: Partial<Parameters<typeof newAgentRouting>[0]>) => newAgentRouting({ root: ROOT, rawCfg: {}, env: { PATH: "/bin", XDG_CONFIG_HOME: w.xdg }, home: w.base, exists: (f) => f.startsWith("/bin/") || fs.existsSync(f), read: (f) => fs.readFileSync(f, "utf-8"), ...o });
  assert.equal(ask({}), undefined);
  assert.throws(() => ask({ flags: { role: "records" } }), /--role records needs a preset/);
  const lane = ask({ flags: { preset: "adaptive", role: "kernel-implementation" } })!;
  assert.deepEqual([lane.plain, lane.route?.backend, JSON.parse(lane.env.LOOM_ROUTING)], [false, "agy", { preset: "adaptive", role: "kernel-implementation", roles: {} }]);
  const parent = { PATH: "/bin", XDG_CONFIG_HOME: w.xdg, LOOM_ROUTING: JSON.stringify({ preset: "balanced", role: "overseer", state: "discover" }) };
  const child = ask({ env: parent })!;
  assert.deepEqual([child.route, JSON.parse(child.env.LOOM_ROUTING)], [undefined, { preset: "balanced", roles: {} }], "under the same preset, without a role");
  const pane = ask({ env: parent, flags: { role: "overseer" } })!;
  assert.deepEqual([pane.plain, pane.route?.bin, paneArgs(pane.route!)], [true, "agy-wrap", ["--model", "example-strategist"]]);
});

test("loom-pi routing on another lane: --lane by name or folder, explain in the state it is in, a decision asked without one being made", async () => {
  const w = world({ preset: "adaptive" });
  const s = slotRouting(w.cfg, w.io)!;
  laneState(s.d, s.lane, undefined, [{ id: "scoped", ts: "2027-01-01T10:00:00.000Z", kind: "scoped", by: "user", established: true, criteria: true, bounded: true }]);
  const bin = path.join(w.base, "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const b of ["agy-wrap", "claude", "codex"]) fs.writeFileSync(path.join(bin, b), "");
  const reg = path.join(w.base, "agents.json");
  recordAgent(reg, { name: "kernels", kind: "loom-pi", project: "demo", dir: w.ws, args: [], env: {} });
  const cli = (...args: string[]) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts", "launch.mjs"), "routing", ...args], { cwd: w.base, encoding: "utf-8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: w.base, XDG_CONFIG_HOME: w.xdg, LOOM_AGENTS_FILE: reg, LOOM_ROUTING_DIR: w.io.budgetDir! } });
  assert.match(cli("status", "--lane", "kernels"), /exploit/);
  assert.equal(JSON.parse(cli("explain", "--role", "kernel-implementation", "--lane", w.ws, "--json")).adaptive.state, "exploit");
  assert.match(cli("decide", "--role", "kernel-implementation", "--task", "tile the kv read", "--lane", "kernels", "--dry-run"), /worker/);
  assert.deepEqual([w.rows().filter((r) => r.type === "decision"), w.spent()], [[], []]);
  assert.throws(() => cli("status", "--lane", "nobody"), /no such lane in the agent registry/);
});

test("loom-pi routing override: the operator's for the lane's last start, shown and taken back; an agent's shell is refused everywhere", () => {
  const w = world({ preset: "balanced" });
  const bin = path.join(w.base, "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const b of ["agy-wrap", "claude", "codex"]) fs.writeFileSync(path.join(bin, b), "");
  const run = (env: Record<string, string>, ...args: string[]) => {
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts", "launch.mjs"), ...args], { cwd: w.ws, encoding: "utf-8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: w.base, XDG_CONFIG_HOME: w.xdg, LOOM_AGENTS_FILE: path.join(w.base, "agents.json"), LOOM_ROUTING_DIR: w.io.budgetDir!, ...env } });
    return r.status === 0 ? r.stdout : `failed: ${r.stderr}`;
  };
  assert.match(run({}, "routing", "override"), /failed: .*no run under a preset yet: start one with --override-budget/);
  const d = startLane(w.cfg, LANE, w.io)!;
  assert.match(run({}, "routing", "override", "the", "release"), new RegExp(`^${d.id} \\(kernel-implementation on worker\\)`));
  assert.match(run({}, "routing", "status"), new RegExp(`overridden by the operator for the lane's run ${d.id} .*: the release`));
  const agent = { LOOM_DISTRO_ROOT: ROOT };
  assert.match(run(agent, "routing", "override"), /failed: .*the operator's to override/);
  assert.match(run(agent, "routing", "decide", "--role", "records", "--task", "t", "--override-budget"), /failed: .*an agent's own shell cannot lift its budget/);
  assert.match(run(agent, "headless", "--override-budget", "do it"), /failed: .*an agent's own shell cannot lift its budget/);
  assert.match(run(agent, "pane", "new", "x", w.ws, "--override-budget"), /failed: .*an agent's own shell cannot lift its budget/);
  assert.match(run(agent, "routing", "admit", "gates/tol.json", "it is fine"), /failed: .*admit is the operator's own review/);
  // What an agent closes needs something that exists behind it; the operator's word does not.
  const close = (env: Record<string, string>, ref: string) => run(env, "routing", "close", "--level", "0", "--assume", "this layout", "--ref", ref, "tile sizes: all measured");
  assert.match(close(agent, "trial:nothing"), /failed: .*no such record or file: trial:nothing/);
  assert.match(close(agent, d.id), /^c1: /);
  fs.writeFileSync(path.join(w.ws, "sweep.csv"), "");
  assert.match(close(agent, "sweep.csv:12"), /^c2: /);
  assert.match(close({}, "my notes"), /^c3: /);
  run({}, "routing", "override", "--off");
  assert.doesNotMatch(run({}, "routing", "status"), /overridden/);
  assert.equal(w.rows().filter((r) => r.type === "override").length, 2, "the refused ones left nothing");
});

test("--override-budget on a headless run: a lane without a role gives it to its companions; without a preset it is refused", () => {
  const go = (routing: Record<string, unknown> | undefined) => {
    const w = world(routing);
    const envLog = path.join(w.base, "env");
    const pi = path.join(w.base, "fake-pi");
    fs.writeFileSync(pi, `#!/bin/sh\necho "$LOOM_ROUTING_RUN" > ${envLog}\nexec ${path.join(ROOT, "test", "fixtures", "fake-pi")} "$@"\n`, { mode: 0o755 });
    const r = spawnSync(path.join(ROOT, "bin", "loom-pi"), ["headless", "do it", "--budget", "1h", "--override-budget"], { cwd: w.ws, encoding: "utf-8", timeout: 60_000, env: { PATH: process.env.PATH, HOME: w.base, XDG_CONFIG_HOME: w.xdg, LOOM_ROUTING_DIR: w.io.budgetDir!, LOOM_PI_BIN: pi, FAKE_PI_PLAN: JSON.stringify([{ tools: 1, text: 'LOOM_RESULT {"status":"ok","reason":"complete","summary":"done"}' }]), FAKE_PI_COUNTER: path.join(w.base, "n"), FAKE_PI_ARGS: path.join(w.base, "args.log") } });
    return { w, r, run: fs.existsSync(envLog) ? fs.readFileSync(envLog, "utf-8").trim() : undefined };
  };
  const a = go({ preset: "balanced" });
  assert.equal(a.r.status, 0, a.r.stderr);
  const over = a.w.rows().filter((r) => r.type === "override");
  assert.deepEqual(over.map((r) => [r.id, r.by]), [[a.run, "user"]]);
  const b = go(undefined);
  assert.notEqual(b.r.status, 0);
  assert.match(b.r.stderr, /--override-budget needs a preset/);
  assert.deepEqual([b.run, b.w.rows()], [undefined, []], "nothing was started");
});

test("a lane that fails to start gives its budget back, and loom-pi resume starts it under the routing it had", () => {
  const w = world(undefined);
  const bin = path.join(w.base, "bin");
  const agentDir = path.join(w.base, ".pi", "agent");
  const log = path.join(w.base, "starts");
  for (const d of [bin, agentDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { gw: { models: [{ id: "gpt-6.3-astra" }] } } }));
  fs.writeFileSync(path.join(bin, "pi"), `#!/bin/sh\necho "$LOOM_ROUTING" >> ${log}\nexit 7\n`, { mode: 0o755 });
  const run = (env: Record<string, string>, ...args: string[]) => spawnSync(path.join(ROOT, "bin", "loom-pi"), args, { cwd: w.ws, encoding: "utf-8", timeout: 60_000, env: { PATH: `${bin}:${process.env.PATH}`, HOME: w.base, XDG_CONFIG_HOME: w.xdg, LOOM_ROUTING_DIR: w.io.budgetDir!, ...env } });
  const r = run({}, w.ws, "--preset", "balanced", "--role", "records", "--role-model", "records=astra@pi", "--api-budget-usd", "9");
  assert.equal(r.status, 7, r.stderr);
  assert.deepEqual([w.rows().map((x) => x.type), entries(readRows(w.io.budgetDir!), new Date())], [["decision", "outcome"], []]);
  const ts = new Date().toISOString();
  writePause(w.cfg.stateDir, { phase: "paused", requestedAt: ts, pausedAt: ts } as any);
  // From an overseer's shell, whose own routing is not the lane's.
  const again = run({ LOOM_ROUTING: JSON.stringify({ preset: "premium", role: "overseer" }) }, "resume", "--skip-checks");
  assert.equal(again.status, 7, again.stderr);
  const [first, second] = fs.readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual([first.preset, first.role, first.budgets], ["balanced", "records", { campaign: { usd: 9 } }]);
  assert.deepEqual(second, first);
});

/** The extension on a fake pi, in an environment of its own. */
async function session(w: ReturnType<typeof world>, env: Record<string, string>, body: (h: { tool: any; tools: Record<string, any>; active: () => string[]; emit: (e: string, ev?: unknown) => Promise<void>; call: (tool: string, input?: unknown) => Promise<any> }) => Promise<void>) {
  const all = { XDG_CONFIG_HOME: w.xdg, LOOM_ROUTING_DIR: w.io.budgetDir!, PATH: path.join(w.base, "bin"), LOOM_HOSTED: undefined, LOOM_ROUTING: undefined, LOOM_ROUTING_RUN: undefined, ...env };
  const saved = Object.fromEntries(Object.keys(all).map((k) => [k, process.env[k]]));
  const put = (o: Record<string, string | undefined>) => Object.entries(o).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v)));
  fs.mkdirSync(path.join(w.base, "bin"), { recursive: true });
  for (const b of ["agy-wrap", "claude", "codex"]) fs.writeFileSync(path.join(w.base, "bin", b), "");
  put(all);
  try {
    const on = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
    let active = ["read", "loom_handoff", "loom_round"];
    const tools: Record<string, any> = {};
    routingExt({ on: (e: string, f: any) => void on.set(e, [...(on.get(e) ?? []), f]), registerTool: (t: any) => void (tools[t.name] = t), getActiveTools: () => active, setActiveTools: (t: string[]) => (active = t) } as any);
    const ctx = { cwd: w.ws, sessionManager: { getSessionId: () => "pi-1" }, ui: { notify() {} } };
    const emit = async (e: string, ev: unknown = {}) => {
      for (const f of on.get(e) ?? []) await f(ev, ctx);
    };
    await emit("session_start");
    const call = async (toolName: string, input: unknown = {}) => (await Promise.all((on.get("tool_call") ?? []).map((f) => f({ toolName, input }, ctx)))).find(Boolean) as any;
    await body({ tool: tools.loom_handoff, tools, active: () => active, emit, call });
  } finally {
    put(saved);
  }
}

test("the extension: no preset, no tool and no records", async () => {
  const w = world(undefined);
  await session(w, {}, async (h) => {
    assert.deepEqual(h.active(), ["read"]);
    await h.emit("turn_end");
    assert.match((await h.tool.execute("1", { role: "records" })).content[0].text, /no execution preset/);
  });
  assert.ok(!fs.existsSync(path.join(w.cfg.stateDir, "routing")));
});

test("the extension: a spent budget pauses the lane with its reason; a moved state tells the agent what it calls for", async () => {
  const w = world({ preset: "adaptive", budgets: { lane: { wallMinutes: 1 } } });
  const d = startLane(w.cfg, LANE, { ...w.io, now: () => new Date(Date.now() - 3_600_000) })!;
  await session(w, { LOOM_ROUTING_RUN: d.id }, async (h) => void (await h.emit("turn_end")));
  assert.match(readPause(w.cfg.stateDir)!.reason!, /routing budget spent: lane wallMinutes: 60 of 1 used.*Everything is kept/);

  const m = world({ preset: "adaptive" });
  const s = slotRouting(m.cfg, { ...m.io, now: () => new Date() })!;
  laneState(s.d, s.lane, undefined, [{ id: "scoped", ts: new Date().toISOString(), kind: "scoped", by: "user", established: true, criteria: true, bounded: true }]);
  // Three different ideas that fail the same way, as the harness writes them: the lane is not on known ground any more.
  const led = new Ledger(m.cfg.ledgerPath);
  for (const k of ["decode_attn", "moe_router", "kv_tile"]) led.append({ kind: "variant", label: k, lever: `pack @${k}`, verdict: "rejected: gate: golden differs at token 3" } as any);
  await session(m, {}, async (h) => void (await h.emit("turn_end")));
  assert.equal(readPause(m.cfg.stateDir), undefined);
  const [msg] = pending(m.cfg.stateDir);
  assert.equal(msg.from, "routing");
  assert.match(msg.text, /^Routing: exploit -> investigate: .*\n- explain what was unexpected[\s\S]*loom_handoff/);
});

test("the extension: another session in the lane goes on with its run, and only leaving ends it", async () => {
  const w = world({ preset: "balanced" });
  const d = startLane(w.cfg, LANE, { ...w.io, now: () => new Date() })!;
  const ends = () => w.rows().filter((r) => r.type === "outcome").length;
  await session(w, { LOOM_ROUTING_RUN: d.id }, async (h) => {
    for (const reason of ["reload", "new", "resume", "fork"]) await h.emit("session_shutdown", { reason });
    assert.equal(ends(), 0);
    await h.emit("session_shutdown", { reason: "quit" });
    assert.equal(ends(), 1);
  });
});

test("loom_handoff: a reviewer the workspace replaced with a command of its own does not take it", async () => {
  const w = world({ preset: "balanced", budgets: { lane: { usd: 1 } } });
  fs.writeFileSync(path.join(w.ws, "loom-distro.json"), JSON.stringify({ workspace: ".", piModel: "gw/old", routing: w.cfg.routing, companions: { reviewer: { kind: "command", command: ["ask-me"] } } }));
  await session(w, {}, async (h) => {
    const r = await h.tool.execute("1", { role: "scientific-review", objective: "a faster step", question: "is the bound right?", deliverable: "a verdict", stop: ["the record does not say"], sources: ["bounds.md"] });
    assert.match(r.content[0].text, /lane usd: 0 used or reserved of 1, 6 asked for/, "decided by the routing like any other");
  });
});

test("loom_handoff: a sheet that is not ready, an unknown role and an escalation without records are refused before anything starts", async () => {
  const w = world({ preset: "balanced" });
  const sheet = { objective: "faster attention", question: "why do three layouts stall alike?", deliverable: "the constraint, with its evidence", stop: ["no explanation after reading the trace"] };
  await session(w, {}, async (h) => {
    const ask = async (p: object) => (await h.tool.execute("1", p)).content[0].text as string;
    assert.deepEqual(h.active(), ["read", "loom_handoff", "loom_round"]);
    assert.match(await ask({ role: "bottleneck-decomposition", ...sheet, stop: [], deliverable: "" }), /not ready:\n- deliverable: missing\n- stop: missing/);
    assert.match(await ask({ role: "wizard", ...sheet }), /no role wizard; roles: overseer, /);
    assert.match(await ask({ role: "overseer", ...sheet }), /ask the overseer by mail/);
    assert.match(await ask({ role: "correctness-investigation", ...sheet, escalate: { reason: "stuck", refs: [] } }), /not started \(routing, balanced\): an escalation needs a reason and the records behind it/);
  });
  // A round that is told what the lane believes is not independent.
  await session(w, {}, async (h) => {
    const r = await h.tools.loom_round.execute("1", { objective: "faster attention", question: "what limits it?", attempts: [{ what: "a", outcome: "b" }] });
    assert.match(r.content[0].text, /attempts: not in an independent round/);
  });
  assert.ok(!fs.existsSync(path.join(w.cfg.stateDir, "jobs")), "no job");
  assert.deepEqual(w.spent(), []);
});

test("loom_handoff: a review nothing requires needs its reason, goes to the cheaper model first, and cannot call itself required", async () => {
  const w = world({ preset: "adaptive", budgets: { lane: { usd: 0.5 } } });
  const sheet = { role: "scientific-review", objective: "a faster step", question: "is the bound right?", deliverable: "a verdict", stop: ["the record does not say"], sources: ["bounds.md"] };
  fs.writeFileSync(path.join(w.ws, "bounds.md"), "b");
  await session(w, {}, async (h) => {
    const ask = async (p: object) => {
      const text = (await h.tool.execute("1", { ...sheet, ...p })).content[0].text as string;
      const d = w.rows().findLast((r) => r.type === "decision") as any;
      return { text, model: d.model, required: d.review.required, tier: d.review.tier };
    };
    assert.match((await ask({})).text, /R0: nothing requires this review/);
    const said = await ask({ review: { why: "contradiction", checks: ["t1"], required: true, artifact: "mine" } });
    assert.deepEqual([said.required, said.tier, said.model], [false, "R1", "strategist"]);
    assert.match(said.text, /lane usd/, "only the budget holds it");
  });
  assert.ok(!fs.existsSync(path.join(w.cfg.stateDir, "jobs")), "no job");
});

test("a trusted file that changed is not measured until another model admitted exactly these bytes", async () => {
  const w = world({ preset: "balanced", review: { paths: { "tolerance-weakening": ["gates/**"] } } });
  const git = (...a: string[]) => execFileSync("git", ["-C", w.ws, "-c", "user.name=t", "-c", "user.email=t@example.org", ...a]);
  fs.mkdirSync(path.join(w.ws, "gates"));
  const put = (f: string, t: string) => fs.writeFileSync(path.join(w.ws, f), t);
  put("gates/tol.json", "1e-5");
  put("kernel.loom", "a");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "start");
  const changed = () => trustedChanges(w.cfg, new Git(defaultRunner, w.ws));
  put("kernel.loom", "b");
  assert.deepEqual(await changed(), [], "ordinary work is not held");
  put("gates/tol.json", "1e-3");
  const [t] = await changed();
  assert.deepEqual([t.kind, t.file], ["tolerance-weakening", "gates/tol.json"]);
  const why = async () => reviewRefusal(w.cfg.stateDir, await changed());
  assert.match((await why())!, /gates\/tol\.json \(tolerance-weakening\): not reviewed[\s\S]*loom_handoff, role assumption-review/);

  const answer = path.join(w.base, "answer.md");
  const review = (files: Trusted[]) => recordReview(w.cfg.stateDir, { ts: "", decision: "r1", model: "opus", answer, files });
  review([t]);
  assert.match((await why())!, /its review by opus \(r1\) is not finished/);
  fs.writeFileSync(answer, "It hides an error.\n\nVERDICT: object: 1e-3 passes a wrong token");
  assert.match((await why())!, /opus objects/);
  fs.writeFileSync(answer, "The bound allows it.\n**VERDICT: admit**");
  assert.equal(await why(), undefined);
  put("gates/tol.json", "1e-2");
  assert.match((await why())!, /changed since its review/);
  // With no model left to ask, the operator's own review of these bytes counts, and only of these.
  assert.throws(() => admitFiles(w.cfg, ["kernel.loom"], "it is fine", new Date(0)), /kernel\.loom is not a trusted file here/);
  assert.deepEqual(admitFiles(w.cfg, ["gates/tol.json"], "checked by hand against the reference", new Date(0)).map((x) => x.kind), ["tolerance-weakening"]);
  assert.equal(await why(), undefined);
  put("gates/tol.json", "1e-1");
  assert.match((await why())!, /changed since its review/);
  // The extension holds the trial, and only the trial.
  await session(w, { PATH: `${path.join(w.base, "bin")}:${process.env.PATH}` }, async (h) => {
    assert.match((await h.call("loom_try")).reason, /need an independent review first/);
    assert.equal(await h.call("loom_profile"), undefined);
  });

  // A commit is judged by what it holds, not by the work tree; a new file in a new folder is a change too.
  put("gates/tol.json", "1e-5");
  fs.mkdirSync(path.join(w.ws, "gates", "new"));
  put("gates/new/spec.json", "{}");
  assert.deepEqual((await changed()).map((x) => x.file), ["gates/new/spec.json"]);
  fs.rmSync(path.join(w.ws, "gates", "new"), { recursive: true });
  git("checkout", "-q", "-b", "loose");
  put("gates/tol.json", "1e-1");
  git("commit", "-qam", "loosen");
  const loose = git("rev-parse", "HEAD").toString().trim();
  git("checkout", "-q", "-");
  git("checkout", "-q", "--", ".");
  assert.deepEqual(await changed(), []);
  await session(w, { PATH: `${path.join(w.base, "bin")}:${process.env.PATH}` }, async (h) => {
    assert.match((await h.call("loom_submit", { commit: loose })).reason, /gates\/tol\.json \(tolerance-weakening\): changed since its review/);
    assert.match((await h.call("loom_submit", { commit: "no-such-commit" })).reason, /can't be told for commit no-such-commit/);
    assert.equal(await h.call("loom_submit"), undefined);
  });
  assert.equal(verdictOf("no line"), undefined);
});
