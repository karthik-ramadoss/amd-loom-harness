// lib/knowledge/judge.ts: what the model is asked, what of its answer counts, and what is stored. The model is a made-up
// runner, so nothing here calls one.
//
//   REPO=$PWD <track>/run-tests.sh OUT.tap test/knowledge-judge.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import type { Runner } from "../lib/exec.ts";
import { loadKnowledge } from "../lib/knowledge/index.ts";
import { MAX_PICKS, judgeFind, judgePrompt, judgeRecords, parsePicks } from "../lib/knowledge/judge.ts";
import { findCards, formatFind } from "../lib/knowledge/query.ts";
import { tmp } from "./helpers.ts";

const at = (i: number) => `2026-06-0${1 + Math.floor(i / 10)}T0${i % 10}:00:00Z`;

/** A folder with levers on two kernels, one ceiling, and a lessons file whose words share nothing with the question. */
function store() {
  const dir = tmp();
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  const levers = [...Array(9).keys()].map((i) => ({ kind: "lever", id: `l${i}`, ts: at(i), lever: `split_k_${i} on @toy_attn_f16`, outcome: i % 2 ? "kept" : "rejected", reason: `Split K over ${i + 2} waves, server ABBA ${i % 2 ? "+" : "-"}${i + 1}% on gfx1201.` }));
  write("ws/.loom-distro/experiments.jsonl", [...levers, { kind: "note", noteKind: "ceiling", ts: at(20), target: "@toy_attn_f16", ceilingPct: 97, text: "toy_attn_f16 reads at 97% of the DRAM roof, closed." }].map((r) => JSON.stringify(r)).join("\n") + "\n");
  write("discover/lessons.json", JSON.stringify({
    format: "loom.discover.lesson.v1",
    project: "toy",
    closed: [{ id: 1, part: "link", what: "both directions on one queue", because: "copies wait for each other", rests_on: ["one queue"], state: "closed", measured_on: "gfx1201" }],
    lessons: [{ id: "hidden-work", class: "proven", concerns: ["overlap"], now: "a launch behind a longer one saves nothing when it gets faster", holds_if: ["both run at once"], measured_on: "gfx1201" }],
  }));
  return { dir, cards: loadKnowledge([dir]).cards };
}
const Q = { text: "split the sum over K across more waves", kernel: "toy_attn_f16", gpu: "gfx1201" };
const cfgAt = (dir: string, judge: Record<string, unknown> = { model: "toy/cheap" }) => resolveConfig({ knowledge: { judge } }, { cwd: dir, home: dir });
const answering = (...replies: string[]) => {
  const calls: Array<{ args: string[]; input: string }> = [];
  const run: Runner = async (_cmd, args, o) => {
    calls.push({ args, input: String(o?.input ?? "") });
    return { code: 0, stdout: replies[Math.min(calls.length, replies.length) - 1], stderr: "" };
  };
  return { calls, run, sleep: async () => {} };
};
const picks = (...p: Array<[number, string]>) => JSON.stringify({ picks: p.map(([n, kind]) => ({ n, kind, why: `because of ${n}` })) });

test("the model reads every general lesson and closed door, also without a shared word, and at most three records of a card", () => {
  const { cards } = store();
  const recs = judgeRecords(cards, Q, 40);
  const general = recs.filter((r) => r.obs.origin === "lessons").map((r) => r.obs.lever).sort();
  assert.deepEqual(general, ["both directions on one queue", "hidden-work"]);
  assert.ok(!findCards(cards, Q).some((h) => h.card.observations.some((o) => o.origin === "lessons")), "the plain search finds neither of them");
  const perCard = new Map<string, number>();
  for (const r of recs) perCard.set(r.hit.card.id, (perCard.get(r.hit.card.id) ?? 0) + 1);
  assert.equal(Math.max(...perCard.values()), 3);
  assert.ok(recs.some((r) => r.hit.card.partKind === "ceiling"), "a ceiling comes by its rank");
  assert.equal(new Set(judgeRecords(cards, Q, 1).filter((r) => r.obs.origin !== "lessons").map((r) => r.hit.card.id)).size, 1, "`cards` limits the nearest ones, not the lessons");
  const prompt = judgePrompt(Q, recs);
  assert.match(prompt, /\[1\] /);
  assert.ok(prompt.includes(`[${recs.length}] `) && !prompt.includes(`[${recs.length + 1}] `));
  assert.equal(prompt, judgePrompt(Q, judgeRecords(store().cards, Q, 40)), "the same records make the same prompt");
});

test("only numbers from the list count: made-up ones, other kinds, a second record of a card and a seventh pick are dropped", () => {
  const { cards } = store();
  const recs = judgeRecords(cards, Q, 40);
  const twice = recs.findIndex((r, i) => recs.findIndex((x) => x.hit.card.id === r.hit.card.id) < i);
  const first = recs.findIndex((r) => r.hit.card.id === recs[twice].hit.card.id);
  const got = parsePicks(picks([first + 1, "same"], [twice + 1, "same"], [recs.length + 1, "same"], [0, "lesson"], [1, "maybe"], [2, "lesson"]), recs)!;
  assert.deepEqual(got.map((p) => p.n), [first + 1, 2]);
  assert.deepEqual(parsePicks('{"picks": []}', recs), [], "nothing fits is an answer");
  assert.equal(parsePicks("I would read the third one.", recs), undefined);
  const many = [...Array(8).keys()].map((i) => ({ ...recs[0], hit: { ...recs[0].hit, card: { ...recs[0].hit.card, id: `c${i}` } } }));
  assert.equal(parsePicks(picks(...many.map((_, i) => [i + 1, "same"] as [number, string])), many)!.length, MAX_PICKS);
});

test("a pick shows its record with the reason; its state is the computed one, and the same question is asked once", async () => {
  const { dir, cards } = store();
  const recs = judgeRecords(cards, Q, 40);
  const lesson = recs.findIndex((r) => r.obs.lever === "hidden-work") + 1;
  const lever = recs.findIndex((r) => r.obs.origin === "experiments" && !r.hit.card.partScope) + 1;
  const m = answering(`Here it is:\n\`\`\`json\n${picks([lesson, "lesson"], [lever, "same"])}\n\`\`\``);
  const cfg = cfgAt(dir);
  const j = await judgeFind({ cfg, ...m }, cards, Q);
  assert.deepEqual([j.read, j.stored, j.hits.length], [recs.length, false, 2]);
  assert.deepEqual(j.hits.map((h) => h.note), [`lesson: because of ${lesson}`, `same idea: because of ${lever}`]);
  assert.equal(j.hits[1].bestObs, recs[lever - 1].obs);
  const plain = findCards(cards, Q).find((h) => h.card.id === j.hits[1].card.id)!;
  assert.deepEqual([j.hits[1].state, j.hits[1].isOpen], [plain.state, plain.isOpen]);
  const text = formatFind(j.hits, Q);
  assert.match(text, /lesson: because of/);
  assert.ok(text.length <= 1800);
  assert.ok(m.calls[0].args.includes("toy/cheap") && m.calls[0].input.includes(Q.text));
  const again = await judgeFind({ cfg, ...m }, cards, Q);
  assert.deepEqual([again.stored, again.hits.map((h) => h.note), m.calls.length], [true, j.hits.map((h) => h.note), 1]);
  await judgeFind({ cfg, ...m }, cards, { ...Q, text: "another idea about K" });
  await judgeFind({ cfg: cfgAt(dir, { model: "toy/other" }), ...m }, cards, Q);
  assert.equal(m.calls.length, 3, "another question or another model is asked again");
});

test("an answer without a list is asked for once more, then it is an error and nothing is stored; no model set is an error too", async () => {
  const { dir, cards } = store();
  const second = answering("hm", picks([1, "lesson"]));
  assert.equal((await judgeFind({ cfg: cfgAt(dir), ...second }, cards, Q)).hits.length, 1);
  assert.equal(second.calls.length, 2);
  const never = answering("hm");
  const other = { ...Q, text: "a third idea about K" };
  await assert.rejects(judgeFind({ cfg: cfgAt(dir), ...never }, cards, other), /no list of picks/);
  assert.equal(never.calls.length, 2);
  const after = answering(picks([1, "lesson"]));
  assert.equal((await judgeFind({ cfg: cfgAt(dir), ...after }, cards, other)).stored, false);
  await assert.rejects(judgeFind({ cfg: cfgAt(dir, {}), ...after }, cards, Q), /knowledge\.judge\.model/);
});
