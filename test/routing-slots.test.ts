// The harness's own model runs under a preset (lib/routing/slots.ts and the slots that use it): which model each gets,
// its budget held and settled with what it used, a refusal instead of a silent fallback, a review by another model than
// the author's, and no change at all without a preset. Fake CLIs, a fixed clock and temp folders.
//
//   node --test test/routing-slots.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { type Companion, execute, prepareRun, resolveCompanions, routedCompanion } from "../lib/companion.ts";
import { type LoomConfig, resolveConfig } from "../lib/config.ts";
import type { Runner } from "../lib/exec.ts";
import { plainSummaries } from "../lib/hfmessage.ts";
import { Ledger } from "../lib/ledger.ts";
import { wakeOnce } from "../lib/orchestrator.ts";
import { roundOnce } from "../lib/researchround.ts";
import { entries, readRows } from "../lib/routing/budget.ts";
import type { Decision } from "../lib/routing/decide.ts";
import { type SlotIo, SlotRefused, claudeResult, openSlot, slotModel } from "../lib/routing/slots.ts";
import { appendRow, readDecisionRows } from "../lib/routing/store.ts";
import { ask } from "../lib/scout.ts";
import { sessionTurns } from "../lib/session-usage.ts";
import { updateState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

const price = (input: number, output: number) => ({ input, output, cacheRead: input / 10, unit: "USD per 1M tokens", source: "test", date: "2027-01-01" });
const observed = (usd: number) => ({ assignments: 20, usdPerAssignment: usd, source: "test", date: "2027-01-01" });
const bound = (id: string, tier: string, usd: number, p: unknown) => ({ name: id, provider: "example", tier, prefer: ["agy"], backends: { agy: { model: id, efforts: ["xhigh"], effortFlag: false }, pi: { model: id, provider: "gw", efforts: ["high", "xhigh"] } }, pricing: p, observed: observed(usd) });
const OVERLAY = { models: { worker: bound("example-worker", "economy", 1, price(1, 5)), strategist: bound("example-strategist", "standard", 3, price(3, 15)), astra: { pricing: price(8, 40), observed: observed(8) }, opus: { observed: observed(6) } } };

/** A workspace whose slots run under `routing`, and the fakes its runs use. */
function world(routing: Record<string, unknown> | undefined, more: Record<string, unknown> = {}) {
  const base = tmp("rt-slots-");
  const ws = path.join(base, "demo", "lane-a");
  const xdg = path.join(base, "xdg");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(xdg, "loom-harness"), { recursive: true });
  fs.writeFileSync(path.join(xdg, "loom-harness", "models.json"), JSON.stringify(OVERLAY));
  const cfg = resolveConfig({ workspace: ws, piModel: "gw/old-model", ...(routing ? { routing } : {}), ...more }, { cwd: ws });
  let clock = Date.parse("2027-01-01T10:00:00.000Z");
  let id = 0;
  const io: SlotIo = {
    env: { XDG_CONFIG_HOME: xdg },
    home: base,
    probe: { which: (b) => `/bin/${b}`, piModels: () => ["example-worker", "example-strategist"].map((m) => ({ provider: "gw", id: m })), exists: () => true, codexHome: base },
    budgetDir: path.join(base, "budget"),
    piPrices: {},
    now: () => new Date((clock += 1000)),
    newId: () => `s${++id}`,
    roots: { piSessionsDir: null, claudeProjectsDir: null, agyDir: null, codexSessionsDir: path.join(base, "codex") },
  };
  const rows = () => readDecisionRows(cfg.stateDir);
  const outcomes = () => rows().flatMap((r) => (r.type === "outcome" ? [r] : []));
  const spent = () => entries(readRows(io.budgetDir!), io.now!());
  const companion = (name: string): Companion => resolveCompanions(cfg)[name];
  return { base, cfg, io, rows, outcomes, spent, companion };
}

const answer = (text: string): Runner => async () => ({ code: 0, stdout: text, stderr: "", timedOut: false });
const claudeJson = (text: string, usd: number) => JSON.stringify({ type: "result", result: text, total_cost_usd: usd, usage: { input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 50 } });

test("without a preset nothing changes: the companion, its command and its records are its own setting's", async () => {
  const w = world(undefined);
  const c = w.companion("reviewer");
  assert.deepEqual(routedCompanion(w.cfg, c, {}, w.io), c);
  assert.equal(openSlot(w.cfg, { slot: "companion:reviewer", task: "x" }, w.io), undefined);
  const p = await prepareRun(answer(""), w.cfg, c, { name: "reviewer", question: "is it right?" }, {}, w.io);
  const calls: string[][] = [];
  const r = await execute(async (cmd, args) => (calls.push([cmd, ...args]), { code: 0, stdout: "yes", stderr: "", timedOut: false }), w.cfg, p);
  assert.equal(r.answer, "yes");
  assert.deepEqual([calls[0][0], calls[0].includes("gw/old-model")], ["pi", true]);
  assert.ok(!fs.existsSync(path.join(w.cfg.stateDir, "routing")), "no routing records");
});

test("a companion runs on its role's model, and its budget is settled with what Claude Code says it used", async () => {
  const w = world({ preset: "balanced" });
  const c = w.companion("reviewer");
  const p = await prepareRun(answer(""), w.cfg, c, { name: "reviewer", question: "is the barrier needed?" }, {}, w.io);
  assert.deepEqual([p.companion.kind, p.companion.bin, p.companion.run?.decision.role], ["claude", "claude", "scientific-review"]);
  assert.deepEqual(w.spent().map((e) => [e.state, e.counts.usd]), [["running", 6]], "held before it starts");
  let args: string[] = [];
  const r = await execute(async (_cmd, a) => ((args = a), { code: 0, stdout: claudeJson("it is needed", 1.25), stderr: "", timedOut: false }), w.cfg, p, () => 0, { routing: w.io });
  assert.equal(r.answer, "it is needed", "the text, not the JSON around it");
  assert.equal(args[args.indexOf("--output-format") + 1], "json");
  assert.deepEqual(w.spent().map((e) => [e.state, e.counts.usd]), [["settled", 1.25]]);
  const [o] = w.outcomes();
  assert.deepEqual([o.result, o.usd, o.costKind, o.tokens?.output], ["unknown", 1.25, "estimated", 50], "an answer is not yet a useful one");
  // The same question again is answered from disk and decides nothing.
  const again = await prepareRun(answer(""), w.cfg, c, { name: "reviewer", question: "is the barrier needed?" }, {}, w.io);
  assert.equal(again.cached, "it is needed");
  assert.equal(w.rows().length, 2);
});

test("a run that fails is settled too, and its use stays unknown instead of zero", async () => {
  const w = world({ preset: "balanced" });
  const p = await prepareRun(answer(""), w.cfg, w.companion("reviewer"), { name: "reviewer", question: "q" }, {}, w.io);
  await assert.rejects(execute(async () => ({ code: 1, stdout: "", stderr: "no credit", timedOut: false }), w.cfg, p, () => 0, { routing: w.io }), /no credit/);
  assert.deepEqual([w.outcomes()[0].result, w.outcomes()[0].usd], ["failed", null]);
  assert.equal(w.spent()[0].counts.usd, 6, "the budget keeps what was set aside");
});

test("a spent budget refuses the run, says why, and the slot does not fall back to its old model", async () => {
  const w = world({ preset: "balanced", budgets: { lane: { usd: 5 } } });
  await assert.rejects(prepareRun(answer(""), w.cfg, w.companion("reviewer"), { name: "reviewer", question: "q" }, {}, w.io), (e: Error) => e instanceof SlotRefused && /not started \(routing, balanced\): .*lane usd: 0 used or reserved of 5, 6 asked for.*loom-pi routing show s1/.test(e.message));
  assert.deepEqual(w.spent(), []);
});

test("the author's model does not review its own work", async () => {
  const w = world({ preset: "balanced" });
  const lane = openSlot(w.cfg, { slot: "companion:implementer", task: "edit the kernel" }, w.io)!;
  // As if the implementer had run on the reviewer's model.
  appendRow(w.cfg.stateDir, { type: "decision", ...lane.decision, id: "x", model: "opus" } as { type: "decision" } & Decision);
  const review = openSlot(w.cfg, { slot: "companion:reviewer", task: "review it" }, w.io)!;
  assert.notEqual(review.decision.model, "opus");
  assert.deepEqual(review.decision.route?.excluded, ["worker", "opus"], "both wrote some of it");
});

test("the authors: a lane's own model without a role, every model since the champion was kept, and an implementer set by hand", () => {
  const excluded = (w: ReturnType<typeof world>) => openSlot(w.cfg, { slot: "companion:reviewer", task: "review it" }, w.io)!.decision.route?.excluded ?? [];
  const free = world({ preset: "balanced" }, { agents: { cli: "claude", claude: { model: "claude-opus-5-6[1m]" } } });
  assert.deepEqual(excluded(free), ["opus"]);
  updateState(free.cfg.stateDir, (s) => void (s.launch = { dir: "", launcherArgs: [], model: "someone-else" }));
  assert.deepEqual(excluded(free), [], "started on another model, which the registry does not know");

  const w = world({ preset: "balanced" });
  const ran = (id: string, model: string, hour: number) => appendRow(w.cfg.stateDir, { type: "decision", id, ts: `2027-01-01T0${hour}:00:00.000Z`, action: "run", slot: "lane", model } as any);
  ran("1", "astra", 1);
  ran("2", "opus", 2);
  ran("3", "worker", 4);
  ran("4", "strategist", 5);
  appendRow(w.cfg.stateDir, { type: "outcome", id: "4", ts: "2027-01-01T05:00:01.000Z", result: "unknown", usd: 0, text: "did not start: pi ended before its first request" });
  updateState(w.cfg.stateDir, (s) => void (s.champion = { label: "t1", hash: "h", metrics: {}, ts: "2027-01-01T03:00:00.000Z" }));
  assert.deepEqual(excluded(w), ["opus", "worker"], "opus was still at work when the champion was kept; astra was not, and strategist never ran");
  const byHand = world({ preset: "balanced" });
  fs.mkdirSync(byHand.cfg.stateDir, { recursive: true });
  fs.writeFileSync(path.join(byHand.cfg.stateDir, "companions.json"), JSON.stringify({ implementer: { kind: "pi", model: "gw/gpt-6.3-astra" } }));
  assert.deepEqual(excluded(byHand), ["astra"]);
});

test("a companion set by hand, one with a command, and one of the workspace's own keep their setting", async () => {
  const w = world({ preset: "balanced" }, { companions: { lawyer: { kind: "claude", model: "opus" }, designer: { kind: "command", command: ["ask-me"] } } });
  const keep = { reviewer: { model: "gw/mine" } };
  assert.equal(routedCompanion(w.cfg, { ...w.companion("reviewer"), model: "gw/mine" }, keep, w.io).model, "gw/mine");
  for (const [name, ov] of [["reviewer", keep], ["lawyer", {}], ["designer", {}]] as const) {
    const p = await prepareRun(answer(""), w.cfg, w.companion(name), { name, question: "q" }, { overrides: ov }, w.io);
    assert.equal(p.companion.run, undefined, name);
  }
  assert.deepEqual(w.rows(), []);
});

test("an implementer on agy gets its own host; its use is its own session's, or unknown when two began at once", async () => {
  const w = world({ preset: "balanced" });
  const hosts: string[] = [];
  const run = async (sessions: number) => {
    const p = await prepareRun(answer(""), w.cfg, w.companion("implementer"), { name: "implementer", question: `edit ${sessions}` }, {}, w.io);
    assert.deepEqual([p.companion.kind, p.companion.model, p.companion.effort], ["agy", "example-worker", undefined]);
    const agy = path.join(w.base, `agy${sessions}`);
    const r = await execute(
      async () => {
        const ids = Array.from({ length: sessions }, (_, i) => `c${i}`);
        fs.mkdirSync(agy, { recursive: true });
        fs.writeFileSync(path.join(agy, "conversation_summaries.json"), JSON.stringify(ids.map((conversation_id) => ({ conversation_id, workspace_uris: [`file://${w.cfg.workspace}`] }))));
        for (const id of ids) {
          const d = path.join(agy, "brain", id, ".system_generated", "logs");
          fs.mkdirSync(d, { recursive: true });
          fs.writeFileSync(path.join(d, "transcript.jsonl"), `${JSON.stringify({ type: "PLANNER_RESPONSE", created_at: new Date(1000).toISOString(), model: "example-worker", input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 100_000 })}\n`);
        }
        return { code: 0, stdout: "changed k.py", stderr: "", timedOut: false };
      },
      w.cfg,
      p,
      () => 0,
      { startHost: async (o) => (hosts.push(o.cli), { socket: "/tmp/none", stop: async () => {} }), agySettings: {}, routing: { ...w.io, roots: { ...w.io.roots, agyDir: agy } } },
    );
    assert.equal(r.answer, "changed k.py");
    return w.outcomes().at(-1)!;
  };
  const one = await run(1);
  assert.deepEqual([one.usd, one.tokens?.input], [1.5, 1_000_000]);
  assert.equal((await run(2)).usd, null);
  assert.deepEqual(hosts, ["agy", "agy"]);
});

test("sessionTurns: one session by its id, or those that began after a time", async () => {
  const w = world(undefined);
  const day = path.join(w.base, "codex", "2027", "01", "01");
  fs.mkdirSync(day, { recursive: true });
  const write = (id: string, ts: string[]) => fs.writeFileSync(path.join(day, `rollout-${id}.jsonl`), [{ type: "session_meta", payload: { session_id: id, cwd: w.cfg.workspace } }, ...ts.map((t, i) => ({ type: "token_usage_record", timestamp: t, payload: { response_id: `${id}-${i}`, usage: { input_tokens: 10, output_tokens: 1 } } }))].map((x) => JSON.stringify(x)).join("\n"));
  write("lane", ["2027-01-01T09:00:00.000Z", "2027-01-01T11:00:00.000Z"]);
  write("once", ["2027-01-01T10:30:00.000Z"]);
  const read = async (f: object) => (await sessionTurns(w.cfg.workspace, { cli: "codex", ...f }, w.io.roots)).map((t) => t.session);
  assert.deepEqual(await read({ session: "lane" }), ["lane", "lane"]);
  assert.deepEqual(await read({ sinceMs: Date.parse("2027-01-01T10:00:00.000Z") }), ["once"], "the lane's later requests are not a new session");
});

test("research rounds, the orchestrator, a scout's question and the release notes run on their roles' models", async () => {
  const w = world({ preset: "balanced" }, { researchRounds: { enabled: true }, orchestrator: { enabled: true, auditEveryH: 1 }, hfMessage: { rewrite: "on" } });
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const claudeOrText: Runner = async (cmd, args) => (calls.push({ cmd, args }), { code: 0, stdout: cmd === "claude" ? claudeJson("done", 0.5) : "done", stderr: "", timedOut: false });
  const model = (i: number) => calls[i].args[calls[i].args.indexOf("--model") + 1];

  const r = await roundOnce({ cfg: w.cfg, run: claudeOrText, now: w.io.now, routing: w.io });
  assert.deepEqual([r.ran, r.why], [true, "done"]);
  await wakeOnce({ cfg: w.cfg, run: claudeOrText, status: () => "ok", now: () => new Date("2027-01-01T10:00:00.000Z"), routing: w.io });
  await wakeOnce({ cfg: w.cfg, run: claudeOrText, status: () => "ok", now: () => new Date("2027-01-01T12:00:00.000Z"), routing: w.io });
  assert.equal(await ask({ cfg: w.cfg, run: claudeOrText, routing: w.io }, "which terms?"), "done");
  const ledger = new Ledger(w.cfg.ledgerPath);
  ledger.append({ kind: "variant", label: "t1", verdict: "better", mechanism: "fuse two dispatches", metrics: {} } as never);
  await plainSummaries(claudeOrText, w.cfg, ledger, ["t1"], w.io);
  const ran = w.rows().flatMap((x) => (x.type === "decision" ? [x as Decision] : []));
  assert.deepEqual(ran.map((x) => [x.slot, x.action]), [["research-rounds", "run"], ["orchestrator", "run"], ["scout", "run"], ["release-notes", "run"]]);
  ran.forEach((x, i) => assert.equal(model(i), x.route!.cliModel, x.slot));
  assert.ok(calls.every((c) => !c.args.includes("gw/old-model")));
  assert.ok(w.spent().every((e) => e.state === "settled"));
});

test("a refused research round and a refused wake-up do not count as run, and their work stays pending", async () => {
  const w = world({ preset: "balanced", budgets: { lane: { usd: 0 } } }, { researchRounds: { enabled: true }, orchestrator: { enabled: true, auditEveryH: 1 } });
  const never: Runner = async () => assert.fail("nothing may run");
  const r = await roundOnce({ cfg: w.cfg, run: never, now: w.io.now, routing: w.io });
  assert.deepEqual([r.ran, /^not started \(routing/.test(r.why)], [false, true]);
  await wakeOnce({ cfg: w.cfg, run: never, status: () => "ok", now: () => new Date("2027-01-01T10:00:00.000Z"), routing: w.io });
  const o = await wakeOnce({ cfg: w.cfg, run: never, status: () => "ok", now: () => new Date("2027-01-01T12:00:00.000Z"), routing: w.io });
  assert.deepEqual([o.ran, /^not started \(routing/.test(o.why)], [false, true]);
});

test("slotModel says what would run without deciding; claudeResult reads both of Claude Code's JSON forms", () => {
  const w = world({ preset: "adaptive" });
  assert.ok(slotModel(w.cfg, "companion:designer", w.io)?.model);
  assert.deepEqual(w.rows(), []);
  assert.equal(slotModel(w.cfg, "companion:lawyer", w.io), undefined);
  assert.equal(claudeResult(`[${claudeJson("a", 1)}]`)?.text, "a");
  assert.equal(claudeResult("plain text"), undefined);
});
