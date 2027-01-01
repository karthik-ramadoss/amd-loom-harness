// A lane session under a preset (lib/routing/lanerun.ts, lane.ts newAgentRouting, extensions/routing.ts): its start
// decided and held, its use charged while it runs and never given back, a spent budget that pauses it, what its agent is
// told and may hand off, and new agents in herdr that start on their role's route. Fake CLIs and temp folders.
//
//   node --test test/routing-lane.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
import { readPause } from "../lib/pause.ts";
import { entries, readRows } from "../lib/routing/budget.ts";
import { newAgentRouting, paneArgs } from "../lib/routing/lane.ts";
import { chargeLane, laneRefusal, startLane, transitionText } from "../lib/routing/lanerun.ts";
import { type Trusted, recordReview, reviewRefusal, trustedChanges, verdictOf } from "../lib/routing/review.ts";
import { laneState } from "../lib/routing/run.ts";
import { type SlotIo, slotRouting } from "../lib/routing/slots.ts";
import { readDecisionRows } from "../lib/routing/store.ts";
import { tmp } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const price = (input: number, output: number) => ({ input, output, cacheRead: input / 10, unit: "USD per 1M tokens", source: "test", date: "2027-01-01" });
const observed = (usd: number) => ({ assignments: 20, usdPerAssignment: usd, source: "test", date: "2027-01-01" });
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

test("a session that died stops counting as running, and its use stays charged", async () => {
  const w = world({ preset: "balanced" });
  const d = startLane(w.cfg, LANE, w.io)!;
  w.session("mine", [[0.5, 1_000_000]]);
  w.hours(1);
  await chargeLane(w.cfg, { id: d.id, session: { cli: "agy", ids: ["mine"] } }, w.io);
  w.hours(3);
  assert.deepEqual(w.spent(), [["settled", 1]]);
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

/** The extension on a fake pi, in an environment of its own. */
async function session(w: ReturnType<typeof world>, env: Record<string, string>, body: (h: { tool: any; tools: Record<string, any>; active: () => string[]; emit: (e: string) => Promise<void>; call: (tool: string) => Promise<any> }) => Promise<void>) {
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
    const emit = async (e: string) => {
      for (const f of on.get(e) ?? []) await f({}, ctx);
    };
    await emit("session_start");
    const call = async (toolName: string) => (await Promise.all((on.get("tool_call") ?? []).map((f) => f({ toolName, input: {} }, ctx)))).find(Boolean) as any;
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
  // The extension holds the trial, and only the trial.
  await session(w, { PATH: `${path.join(w.base, "bin")}:${process.env.PATH}` }, async (h) => {
    assert.match((await h.call("loom_try")).reason, /need an independent review first/);
    assert.equal(await h.call("loom_profile"), undefined);
  });
  assert.equal(verdictOf("no line"), undefined);
});
