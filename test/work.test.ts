// What to work on next (lib/work.ts, workstate.ts, routing/findings.ts): one list over every store, scored the same way and
// said why; what specialists brought is never dropped; lanes of a project do not start the same thing; modes say where a
// lane's work comes from.
//
//   node --test test/work.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { recordNote } from "../lib/compaction.ts";
import { resolveConfig } from "../lib/config.ts";
import { Ledger } from "../lib/ledger.ts";
import { modeOf, nextGoal, pullKey } from "../lib/neverpark.ts";
import type { Evidence, EvidenceKind } from "../lib/routing/adaptive.ts";
import { appendCampaign } from "../lib/routing/campaign.ts";
import { findings, formatTrace } from "../lib/routing/findings.ts";
import { appendRow } from "../lib/routing/store.ts";
import { updateState } from "../lib/state.ts";
import { writeTechniques, type Technique } from "../lib/techniques.ts";
import { type Work, formatWork, workList } from "../lib/work.ts";
import { CLAIM_HOURS, claim, claims, dispose, readDispositions } from "../lib/workstate.ts";
import { tmp } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const T0 = Date.UTC(2027, 0, 1);

/** A lane `name` in a project folder, with a clock that moves a minute per record. */
function lane(o: { root?: string; name?: string; config?: Record<string, unknown>; champion?: boolean } = {}) {
  const ws = path.join(o.root ?? tmp("work-"), o.name ?? "lane-a");
  fs.mkdirSync(ws, { recursive: true });
  let min = 0;
  const at = () => new Date(T0 + 60_000 * min++);
  const cfg = resolveConfig({ workspace: ".", leads: { ownIdeasFirst: 0 }, ...o.config }, { cwd: ws });
  const ledger = new Ledger(cfg.ledgerPath, at);
  if (o.champion) updateState(cfg.stateDir, (s) => void (s.champion = { label: "t1", hash: "h", metrics: { dec_tps: 50 }, ts: new Date(T0).toISOString() }));
  const dir = tmp("claims-");
  const list = (x: Parameters<typeof workList>[2] = {}) => workList(cfg, ledger, { now: at(), dir, ...x });
  const ids = (x?: Parameters<typeof workList>[2]) => list(x).filter((w) => !w.held).map((w) => w.id);
  const ev = (kind: EvidenceKind, e: Partial<Evidence> = {}) => {
    const row = { id: `${kind}-${min}`, ts: at().toISOString(), kind, by: "agent", ...e, scope: "lane-a", created: new Date(T0).toISOString() };
    fs.mkdirSync(path.join(cfg.stateDir, "routing"), { recursive: true });
    fs.appendFileSync(path.join(cfg.stateDir, "routing", "evidence.jsonl"), `${JSON.stringify(row)}\n`);
    return row.id;
  };
  const move = (from: string, to: string, rule: string, evidence: string[], reason = rule) => appendRow(cfg.stateDir, { type: "transition", scope: "lane-a", ts: at().toISOString(), from, to, rule, reason, evidence, up: false } as any);
  return { ws, cfg, ledger, list, ids, ev, move, at, dir, one: (id: string) => list({}).find((w) => w.id === id) as Work };
}
const technique = (o: Partial<Technique>): Technique => ({ id: "T1", kind: "mechanism", title: "prefetch the router", mechanism: "m", source: "s", applies: "a", bound: "b", test: "a microbenchmark", rung: 1, gainPct: 20, p: 0.3, costGpuH: 1, status: "open", trials: [], added: "x", updated: "x", ...o });
const PROFILE = { kind: "profile" as const, wallMs: 1000, evidence: "jobs/p.log" };

test("a lane with an idea, a technique and a proposal on record is offered all of them, each with its terms, best first", () => {
  const l = lane();
  assert.deepEqual(l.ids(), [], "an empty lane has nothing to do, and is not sent to measure for its own sake");
  recordNote(l.ledger, { kind: "idea", text: "fuse the copy", target: "moe", expectedGainPct: 15 });
  writeTechniques(l.cfg.stateDir, [technique({}), technique({ id: "T2", title: "closed one", status: "closed", closedReason: "measured worse", closedOn: { sdk: undefined } })]);
  appendCampaign(l.cfg.stateDir, { type: "opportunity", id: "o1", ts: "2027-01-01T00:00:00.000Z", level: 3, text: "overlap the page walk", gainPct: 8 });
  const ids = l.ids();
  assert.deepEqual([...ids].sort(), ["measure:profile", "opportunity:o1", "technique:T1", ...ids.filter((x) => x.startsWith("idea:"))].sort());
  assert.deepEqual(l.list().map((w) => w.score), [...l.list().map((w) => w.score)].sort((a, b) => b - a));
  const t = l.one("technique:T1");
  assert.deepEqual([t.worth, t.hours, t.score], [6, 1, 4]);
  assert.match(t.why, /^20% if it works, chance 0\.30; 1 h$/);
  assert.match(t.how, /Cheapest test: a microbenchmark\. Name T1 in the trial/);
  // One after the other until none is left, then nothing: never the same twice.
  const pulled: string[] = [];
  for (let g; (g = nextGoal(l.cfg, l.ledger, { names: ["x"], pulled, now: l.at(), dir: l.dir })); ) pulled.push(g.key);
  assert.deepEqual(pulled, ids.map((x) => pullKey(x)));
});

test("what runs hidden is not offered as a hot spot; what is not known is measured before it is worked on", () => {
  const l = lane();
  recordNote(l.ledger, { ...PROFILE, parts: [{ name: "copy", timeMs: 800, exposedMs: 0 }, { name: "moe", timeMs: 500, exposedMs: 500, ceilingPct: 60 }, { name: "attn", timeMs: 300 }] });
  const ids = l.ids();
  assert.ok(!ids.some((x) => x.includes("copy")), ids.join(" "));
  assert.ok(ids.indexOf("measure:exposure:attn") < ids.indexOf("hotspot:attn"));
  assert.match(l.one("measure:exposure:attn").how, /a part hidden behind a longer one gives nothing/);
  assert.ok(l.one("hotspot:attn").score < l.one("hotspot:moe").score);
  assert.ok(ids.includes("measure:ceiling:attn") && !ids.includes("measure:ceiling:moe"));
  recordNote(l.ledger, { kind: "lever", lever: "unroll @moe", outcome: "kept", text: "+2% dec_tps over 8 pairs" });
  assert.match(l.one("measure:time:moe").how, /is old \(unroll @moe changed it since\)/, "and what changed since is measured again");
});

test("an idea whose part was concluded since counts for half, and one a conclusion names is done", () => {
  const l = lane();
  const a = recordNote(l.ledger, { kind: "idea", text: "wider rows", target: "q_moe_dn", expectedGainPct: 10 });
  const b = recordNote(l.ledger, { kind: "idea", text: "another", target: "q_attn_qk", expectedGainPct: 10 });
  const before = l.one(`idea:${a.id}`).score;
  recordNote(l.ledger, { kind: "lever", lever: "rows of @q_moe_dn_le8", outcome: "rejected", text: "-1% dec_tps in 6 pairs" });
  assert.equal(l.one(`idea:${a.id}`).score, before / 2);
  assert.match(l.one(`idea:${a.id}`).how, /First see whether what was concluded on that part since was this/);
  recordNote(l.ledger, { kind: "lever", lever: "split qk", outcome: "rejected", text: `tried ${b.id}: no change in 6 pairs` });
  assert.ok(!l.ids().includes(`idea:${b.id}`));
});

test("what a specialist found, objected or answered is work until somebody says what came of it, in any state of the lane", () => {
  const l = lane({ champion: true });
  appendRow(l.cfg.stateDir, { type: "decision", id: "r1", ts: l.at().toISOString(), lane: "lane-a", scope: "lane-a", action: "run", reasons: [], role: "mechanism-discovery", task: "q", taskKey: "k", model: "astra", alternatives: [], remaining: [], config: "c", request: {} } as any);
  l.ledger.append({ kind: "consult", label: "mechanism-discovery:astra", text: "what limits decode?", evidence: "/state/companion/abc.md", run: "r1", verdict: "started" });
  assert.deepEqual(l.ids(), [], "it is still running");
  appendRow(l.cfg.stateDir, { type: "outcome", id: "r1", ts: l.at().toISOString(), result: "unknown", usd: 8 });
  assert.equal(l.ids()[0], "answer:r1");
  assert.match(l.one("answer:r1").how, /astra answered as mechanism-discovery \(\/state\/companion\/abc\.md\) and nobody has said what came of it/);
  const e = l.ev("finding", { text: "interleave the KV pages", model: "astra", refs: ["abc.md"] });
  assert.ok(!l.ids().includes("answer:r1"), "the finding names its answer");
  const [f] = findings(l.cfg.stateDir, l.ledger.read());
  assert.deepEqual([f.run, f.disposition, f.why], ["r1", "requires-verification", "nobody has looked at it yet"]);
  assert.ok(l.ids().includes(`finding:${f.id}`));
  const now = () => findings(l.cfg.stateDir, l.ledger.read())[0];
  l.move("exploit", "validate", "finding", [e]);
  assert.equal(now().why, "waits for an independent review");
  l.move("validate", "exploit", "review-unavailable", ["x"], "the finding waits on record, not admitted");
  assert.deepEqual([now().disposition, l.ids().includes(`finding:${f.id}`)], ["deferred", true], "and it is offered again");
  l.move("exploit", "validate", "finding", [e]);
  // The last way it went counts only through its own evidence: the first one is the record here.
  dispose(l.cfg.stateDir, { ts: l.at().toISOString(), id: `finding:${f.id}`, disposition: "accepted", why: "holds on both probes", by: "user" });
  assert.match(l.one(`finding:${f.id}`).how, /nothing has been built or measured since: take the first step/);
  recordNote(l.ledger, { kind: "lever", lever: "interleaved pages", outcome: "kept", text: `${f.id}: +6.1% dec_tps, CI 5.2 to 7.0` });
  assert.ok(!l.ids().includes(`finding:${f.id}`));
  const t = formatTrace(l.cfg.stateDir);
  assert.match(t, new RegExp(`^r1 {2}mechanism-discovery on astra, \\$8\\.00: what limits decode\\?\\n {4}${f.id} finding by astra: interleave the KV pages\\n {6}accepted: holds on both probes\\n {6}measured: interleaved pages: kept: ${f.id}: \\+6\\.1%`));

  const o = l.ev("objection", { text: "the tolerance hides a wrong token", refs: ["z"] });
  const obj = findings(l.cfg.stateDir, l.ledger.read()).find((x) => x.evidence === o)!;
  assert.equal(l.ids()[0], `objection:${obj.id}`);
});

test("decisions: each with what it needs, and held until what it rests on changes", () => {
  const l = lane();
  recordNote(l.ledger, { kind: "idea", text: "x", target: "moe", expectedGainPct: 10 });
  const id = l.ids().find((x) => x.startsWith("idea:"))!;
  const say = (o: object) => dispose(l.cfg.stateDir, { ts: l.at().toISOString(), id, why: "w", by: "agent", ...o } as any);
  assert.throws(() => say({ disposition: "no" }), /say one of accepted, queued, requires-verification, rejected, superseded, deferred/);
  assert.throws(() => say({ disposition: "rejected" }), /give --ref, the evidence; otherwise it is deferred/);
  assert.throws(() => say({ disposition: "deferred" }), /give --until/);
  say({ disposition: "deferred", until: "2027-01-02T00:00:00Z" });
  assert.match(l.one(id).held!, /^deferred until 2027-01-02/);
  assert.equal(l.list({ now: new Date("2027-01-02T01:00:00Z") }).find((w) => w.id === id)!.held, undefined, "its time has come");
  say({ disposition: "rejected", refs: ["t9"] });
  assert.match(l.one(id).held!, /^rejected: w/);
  assert.match(formatWork(l.list(), { all: true }), new RegExp(`not offered now: 1\\n +${id} .*rejected: w`));
  assert.equal(readDispositions(l.cfg.stateDir).get(id)!.disposition, "rejected");
});

test("lanes beside each other: what one has taken the other is not offered, until it gives it up; unless it looks on purpose", () => {
  const root = tmp("proj-");
  const [a, b] = ["lane-a", "lane-b"].map((name) => lane({ root, name }));
  for (const l of [a, b]) recordNote(l.ledger, { ...PROFILE, parts: [{ name: "q_moe_dn_le8", timeMs: 500, exposedMs: 500, ceilingPct: 50 }, { name: "q_attn_qk", timeMs: 300, exposedMs: 300, ceilingPct: 50 }] });
  const take = (l: typeof a, now: Date, pulled: string[] = []) => nextGoal(l.cfg, l.ledger, { names: ["x"], pulled, now, dir: a.dir });
  const now = new Date(T0 + 3_600_000);
  assert.equal(take(a, now)!.key, "hotspot:none:q_moe_dn_le8");
  assert.equal(take(b, now)!.key, "hotspot:none:q_attn_qk");
  const held = (l: typeof a, o = {}) => workList(l.cfg, l.ledger, { now, dir: a.dir, ...o }).find((w) => w.id === "hotspot:q_moe_dn_le8")!.held;
  assert.match(held(b)!, /^lane-a has it until 05:00 UTC$/);
  assert.equal(held(b, { independent: true }), undefined);
  assert.equal(held(a), undefined, "its own");
  // It goes on to another part: the first is free again.
  assert.equal(claim(a.ws, { topic: "part:other" }, now, a.dir), true);
  assert.equal(held(b), undefined);
  assert.equal(claims(a.ws, new Date(now.getTime() + CLAIM_HOURS * 3_600_000 + 1), a.dir).length, 0, "and a claim runs out by itself");
  const other = lane({ name: "lane-a" });
  assert.equal(claim(other.ws, { topic: "part:other" }, now, a.dir), true, "another project is another matter");
});

test("modes: a lane whose work is handed out is offered nothing of its own; the old switches mean what they meant", () => {
  const np = (o: object) => ({ config: { supervise: { neverPark: o } } });
  const mode = (o: object) => modeOf(lane(np(o)).cfg);
  assert.deepEqual(mode({}), { mode: "hybrid", backlog: true, registry: true });
  assert.deepEqual(mode({ hotspot: false, backlog: false }), { mode: "overseer", backlog: false, registry: false });
  assert.deepEqual(mode({ hotspot: false }), { mode: "overseer", backlog: true, registry: false });
  assert.deepEqual(mode({ backlog: false }), { mode: "autonomous", backlog: false, registry: true });
  assert.deepEqual(mode({ mode: "overseer" }), { mode: "overseer", backlog: true, registry: false });
  assert.deepEqual(mode({ mode: "autonomous" }), { mode: "autonomous", backlog: false, registry: true });
  assert.throws(() => mode({ mode: "overser" }), /mode is overseer, autonomous or hybrid, not "overser"/);
  const goal = (m: string) => {
    const l = lane(np({ mode: m }));
    recordNote(l.ledger, { kind: "idea", text: "x", target: "moe", expectedGainPct: 10 });
    fs.writeFileSync(path.join(l.ws, "BACKLOG.md"), "- re-run gate 55\n");
    const first = nextGoal(l.cfg, l.ledger, { names: ["x"], pulled: [], now: l.at(), dir: l.dir })?.source;
    return [first, nextGoal(l.cfg, l.ledger, { names: ["x"], pulled: [], now: l.at(), dir: l.dir })?.source];
  };
  assert.deepEqual(goal("overseer"), ["backlog", undefined]);
  assert.deepEqual(goal("autonomous"), ["measure", "measure"]);
  assert.deepEqual(goal("hybrid"), ["backlog", "measure"]);
});

test("what another item waits for is worth a part of it", () => {
  const l = lane();
  writeTechniques(l.cfg.stateDir, [technique({ gainPct: undefined }), technique({ id: "T2", title: "fused step", mechanism: "needs T1 first", gainPct: 40, costGpuH: 4 })]);
  const t = l.one("technique:T1");
  assert.match(t.why, /opens technique:T2 \(\+3\.6\)$/);
  assert.ok(t.score > l.one("technique:T2").score);
});

test("loom-pi work: the list with its terms, a decision, and a lane that takes an item", () => {
  const l = lane();
  fs.writeFileSync(path.join(l.ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  recordNote(l.ledger, { kind: "idea", text: "fuse the copy", target: "moe", expectedGainPct: 15 });
  const id = l.ids().find((x) => x.startsWith("idea:"))!;
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts", "launch.mjs"), "work", ...args], { cwd: l.ws, encoding: "utf-8", env: { PATH: process.env.PATH, HOME: l.dir, LOOM_WORK_DIR: l.dir } });
    return `${r.stdout}${r.stderr}`;
  };
  assert.match(run(), new RegExp(`^mode hybrid: .*\\n[\\s\\S]*${id} {2}fuse the copy\\n +6\\.0% expected; 2 h; expected 15% on dec_tps end to end, P 0\\.40`));
  assert.match(run("say", id, "rejected", "no"), /give --ref, the evidence/);
  assert.match(run("say", "idea:nope", "accepted", "yes"), /no such item/);
  assert.match(run("say", id, "deferred", "--until", "the new SDK", "needs its atomics"), /deferred/);
  assert.match(run("--all"), /not offered now: 1/);
  assert.match(run("take", "measure:profile"), /There is no profile on record/);
});
