// Research feedback (lib/techniques.ts, redesign F3 closed loop): a trial that cites a technique (loom_try idea: T1)
// updates it, kept with the gain or closed when it measured worse, and the library's ranking is rewritten.
//
//   node --test test/techniques.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { applyOutcome, readTechniques, renderBlock, retestable, score, writeTechniques, type Technique } from "../lib/techniques.ts";

const t = (id: string, o: Partial<Technique> = {}): Technique => ({ id, kind: "mechanism", title: `technique ${id}`, mechanism: "m", source: "s", applies: "a", bound: "b", test: "t", rung: 1, gainPct: 5, p: 0.3, status: "open", trials: [], added: "x", updated: "x", ...o });

test("applyOutcome: kept with the gain; worse closes with the cause; failed or unmeasured is only tried; facts untouched", () => {
  const list = [t("T1"), t("T2"), t("T3"), t("T4", { kind: "fact", status: "fact" })];
  const now = new Date("2026-11-25T07:00:00Z");
  assert.deepEqual(applyOutcome(list, ["T1"], { trial: "t50", status: "kept", gainPct: 3.21 }, now), ["T1 kept in t50 (+3.21%)"]);
  assert.deepEqual(applyOutcome(list, ["T2"], { trial: "t51", status: "rejected", cause: "worse: dec_tps -1.20% [-2.0%, -0.4%]", on: { champion: "t50", sdk: "0.2.0" } }, now), ["T2 closed by t51"]);
  assert.equal(list[1].closedReason, "closed by t51: worse: dec_tps -1.20% [-2.0%, -0.4%]");
  assert.deepEqual(list[1].closedOn, { champion: "t50", sdk: "0.2.0" });
  assert.deepEqual(applyOutcome(list, ["T3"], { trial: "t52", status: "failed", cause: "build: syntax error" }, now), ["T3 tried in t52 (failed)"]);
  assert.equal(list[2].status, "open", "a build failure says nothing about the technique");
  assert.deepEqual(applyOutcome(list, ["T3"], { trial: "t53", status: "rejected", cause: "no-op: the built package is byte-identical" }, now), ["T3 tried in t53 (rejected)"]);
  assert.deepEqual(applyOutcome(list, ["T4"], { trial: "t54", status: "kept" }, now), []);
});

test("applyOutcome: noise and a failed check close nothing; noise halves the rank and opens a door tried again", () => {
  const list = [t("T1"), t("T2", { status: "closed", closedReason: "closed by t3: worse", closedOn: { champion: "t2" } })];
  const now = new Date("2026-11-25T07:00:00Z");
  const before = score(list[0])!;
  assert.deepEqual(applyOutcome(list, ["T1"], { trial: "t60", status: "rejected", cause: "noise: dec_tps +0.20% [-0.5%, +0.9%]" }, now), ["T1 tried in t60 (noise: no gain this trial could see; open)"]);
  assert.equal(score(list[0]), before / 2);
  assert.deepEqual(applyOutcome(list, ["T1"], { trial: "t61", status: "rejected", cause: "gate: 2 of 40 tokens differ" }, now), ["T1 tried in t61 (rejected)"]);
  assert.equal(list[0].status, "open", "a wrong implementation says nothing about the technique");
  applyOutcome(list, ["T2"], { trial: "t62", status: "rejected", cause: "noise: dec_tps +0.10%" }, now);
  assert.equal(list[1].status, "open");
});

test("a closed door is shut while the champion and the SDK it rests on stay the same", () => {
  const door = t("T1", { status: "closed", closedReason: "closed by t3: worse", closedOn: { champion: "t2", sdk: "0.1.0" } });
  assert.equal(retestable(door, { champion: "t2", sdk: "0.1.0" }), undefined);
  assert.equal(retestable(door, { champion: "t9", sdk: "0.2.0" }), "the champion was t2, now t9; the SDK was 0.1.0, now 0.2.0");
  assert.match(retestable(t("T2", { status: "closed" }), { champion: "t2" })!, /not recorded/);
  const now = new Date("2026-11-25T07:00:00Z");
  assert.match(renderBlock([door], now, { champion: "t9", sdk: "0.1.0" }), /- T1 technique T1: closed by t3: worse \(may be tried again: the champion was t2, now t9\)/);
  assert.doesNotMatch(renderBlock([door], now, { champion: "t2", sdk: "0.1.0" }), /may be tried again/);
});
