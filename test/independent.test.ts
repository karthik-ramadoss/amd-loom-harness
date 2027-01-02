// Independent looks (lib/independent.ts) and what lanes beside this one tried (lib/nextdoor.ts): a lane that keeps finding
// small gains is sent back to first principles now and then, and hears what the same idea came to next door.
//
//   node --test test/independent.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { recordNote } from "../lib/compaction.ts";
import { resolveConfig } from "../lib/config.ts";
import { nextLook } from "../lib/independent.ts";
import { Ledger, type LedgerEntry } from "../lib/ledger.ts";
import { lookDue, nextGoal, pullKey } from "../lib/neverpark.ts";
import { doorsBeside, likeIt } from "../lib/nextdoor.ts";
import { workList } from "../lib/work.ts";
import { dispose, readDispositions } from "../lib/workstate.ts";
import { tmp } from "./helpers.ts";

const T0 = Date.UTC(2027, 0, 1);
const H = 3_600_000;

function lane(o: { root?: string; name?: string; config?: Record<string, unknown> } = {}) {
  const ws = path.join(o.root ?? tmp("look-"), o.name ?? "lane-a");
  fs.mkdirSync(ws, { recursive: true });
  let ms = T0;
  const cfg = resolveConfig({ workspace: ".", leads: { ownIdeasFirst: 0 }, supervise: { neverPark: { backlog: false } }, ...o.config }, { cwd: ws });
  const ledger = new Ledger(cfg.ledgerPath, () => new Date((ms += 60_000)));
  const dir = tmp("claims-");
  const lever = (name: string, x: Partial<LedgerEntry> = {}) => ledger.append({ kind: "lever", lever: name, outcome: "rejected", reason: "slower", ...x });
  const now = () => new Date(ms + 60_000);
  return {
    cfg, ledger, lever, now, dir,
    wait: (hours: number) => void (ms += hours * H),
    look: (roomPct?: number) => nextLook(cfg, ledger.read(), readDispositions(cfg.stateDir), now(), roomPct)!,
    list: () => workList(cfg, ledger, { now: now(), dir }),
    say: (id: string, disposition: "accepted" | "rejected" | "deferred", x = {}) => dispose(cfg.stateDir, { ts: new Date((ms += 60_000)).toISOString(), id, disposition, why: "w", by: "agent", ...x }),
  };
}
/** Experiments on ten different parts, so that none of the signs shows. */
const many = (l: ReturnType<typeof lane>, n: number, from = 0) => {
  for (let i = from; i < from + n; i++) l.lever(`@g_part${"abcdefghij"[i % 10]} step ${i}`);
};

test("a look is due after 40 experiments, counted again from the last one; each is offered under a name of its own", () => {
  const l = lane();
  many(l, 39);
  assert.equal(l.look().due, false);
  many(l, 1, 39);
  const first = l.list().find((w) => w.kind === "round")!;
  assert.equal(first.id, "round:look-1");
  assert.match(first.why, /40 experiments and 1 hours on record and no independent look yet/);
  l.say("round:look-1", "accepted");
  assert.deepEqual([l.look().n, l.look().experiments, l.look().due], [2, 0, false]);
  many(l, 40, 40);
  assert.equal(l.list().find((w) => w.kind === "round")?.id, "round:look-2");
});

test("put off, a look is not offered until then, and it has not taken place", () => {
  const l = lane();
  many(l, 40);
  l.say("round:look-1", "deferred", { until: new Date(l.now().getTime() + 2 * H).toISOString() });
  assert.ok(l.list().find((w) => w.id === "round:look-1")!.held);
  l.wait(3);
  assert.equal(l.list().find((w) => w.id === "round:look-1")!.held, undefined);
});

test("signs that a lane goes round in its own ideas bring the look forward: one family, shrinking gains, little room", () => {
  const family = lane();
  for (let i = 0; i < 30; i++) family.lever(`@g_moe variant ${i}`);
  assert.deepEqual([family.look().after, family.look().due], [30, true]);
  assert.match(family.look().signs[0], /20 of the last 20 were on g_moe/);

  const gains = lane();
  many(gains, 18);
  for (let i = 0; i < 12; i++) gains.lever(`@g_part${"abcdefghij"[i % 10]} kept ${i}`, { outcome: "kept", gainPct: i < 7 ? 5 : 0.5 });
  assert.match(gains.look().signs.join(), /the last five gains came to 2\.5%, the five before to 25\.0%/);
  assert.equal(gains.look().due, true);
  assert.deepEqual([gains.look(3).after, gains.look(30).after], [20, 30], "a part with room is no sign");
});

test("a slow lane gets its look by the clock, one with hardly any experiments gets none, and 0 and 0 turn it off", () => {
  const l = lane();
  many(l, 4);
  l.wait(200);
  assert.equal(l.look().due, false);
  many(l, 1, 4);
  assert.equal(l.look().due, true);
  const off = lane({ config: { supervise: { neverPark: { looks: { experiments: 0, hours: 0 } } } } });
  many(off, 80);
  assert.equal(off.list().some((w) => w.kind === "round"), false);
});

test("without a panel the lane is asked to answer from the facts; with a preset it is sent to loom_round, and the direction changes each time", () => {
  const alone = lane(), panel = lane({ config: { routing: { preset: "adaptive" } } });
  for (const l of [alone, panel]) many(l, 40);
  assert.match(alone.list().find((w) => w.kind === "round")!.how, /before you read your notes again: three ways that differ in kind/);
  assert.match(panel.list().find((w) => w.kind === "round")!.how, /loom_round, direction mechanism/);
  panel.say("round:look-1", "accepted");
  many(panel, 40, 40);
  assert.match(panel.list().find((w) => w.kind === "round")!.how, /direction bound/);
});

test("a lane at work is told of a due look once; not when it got it as a goal, and not when its work is handed out", () => {
  const l = lane();
  many(l, 40);
  const ask = (o: { told?: string; pulled?: string[] } = {}) => lookDue(l.cfg, l.ledger, { pulled: [], now: l.now(), dir: l.dir, ...o })?.id;
  assert.equal(ask(), "round:look-1");
  assert.equal(ask({ told: "round:look-1" }), undefined);
  assert.equal(ask({ pulled: [pullKey("round:look-1")] }), undefined);
  const goals: string[] = [];
  for (let g; (g = nextGoal(l.cfg, l.ledger, { names: [], pulled: goals, now: l.now(), dir: l.dir })); ) goals.push(g.key);
  assert.ok(goals.includes(pullKey("round:look-1")));
  const handed = lane({ config: { supervise: { neverPark: { mode: "overseer" } } } });
  many(handed, 40);
  assert.equal(lookDue(handed.cfg, handed.ledger, { pulled: [], now: handed.now() }), undefined);
});

test("an idea the lane beside this one measured is offered with what it came to there, and stays offered", () => {
  const root = tmp("doors-");
  const b = lane({ root, name: "lane-b" }), a = lane({ root });
  b.lever("@g_head one workgroup per head", { reason: "6% slower at four chats" });
  b.lever("@g_moe wider tile", { outcome: "kept", gainPct: 2 });
  recordNote(a.ledger, { kind: "idea", text: "one workgroup per head", target: "g_head", expectedGainPct: 6 });
  recordNote(a.ledger, { kind: "idea", text: "one workgroup per head", target: "g_draft", expectedGainPct: 6 });
  const [same, other] = ["g_head", "g_draft"].map((part) => a.list().find((w) => w.kind === "idea" && w.part === part)!);
  assert.deepEqual(same.beside, [`lane-b rejected "@g_head one workgroup per head" on 2027-01-01: 6% slower at four chats`]);
  assert.match(same.how, /That was there, not here/);
  assert.equal(same.held, undefined);
  assert.equal(other.beside, undefined, "the same words about another part are another idea");
  assert.equal(same.score, other.score, "what happened next door is told, not counted");
});

test("rejected here and kept next door since: worth another look, until somebody says why not", () => {
  const root = tmp("doors-");
  const a = lane({ root }), b = lane({ root, name: "lane-b" });
  const mine = a.lever("@g_moe pack the indices in pairs", { reason: "no gain" });
  b.wait(1);
  b.lever("@g_moe_m16 pack indices in pairs", { outcome: "kept", gainPct: 4, reason: "+4% with the narrow path" });
  const w = a.list().find((x) => x.kind === "reopen")!;
  assert.equal(w.id, `reopen:${mine.id}`);
  assert.match(w.how, /lane-b kept \(\+4%\).*Find out what differs/s);
  a.say(w.id, "rejected", { refs: ["jobs/x.log"] });
  assert.ok(a.list().find((x) => x.id === w.id)!.held);
  assert.equal(b.list().some((x) => x.kind === "reopen"), false, "the lane that kept it has nothing to reopen");
});

test("results next door are matched by part and by most of the words, and read again when they change", () => {
  const root = tmp("doors-");
  const a = lane({ root }), b = lane({ root, name: "lane-b" });
  b.lever("@g_moe fuse copy into the kernel");
  assert.equal(likeIt(doorsBeside(a.cfg), "fuse the copy into the kernel", "g_moe").length, 1);
  assert.equal(likeIt(doorsBeside(a.cfg), "fuse the router and the gate", "g_moe").length, 0);
  b.lever("@g_moe fuse the router with the gate");
  assert.equal(likeIt(doorsBeside(a.cfg), "fuse the router and the gate", "g_moe").length, 1);
});
