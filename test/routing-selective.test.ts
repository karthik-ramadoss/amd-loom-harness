// Reviews that nothing requires (lib/routing/selective.ts, docs/routing.md "Reviews nobody requires"): what an objection
// rests on, which ones hold work up, and the identity of what was reviewed. The decisions are in routing-decide.test.ts.
//
//   node --test test/routing-selective.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { recordReview, unsupportedObjection } from "../lib/routing/review.ts";
import { artifactOf, notHeld, objectionsOf, optionalReview } from "../lib/routing/selective.ts";
import { tmp } from "./helpers.ts";

const SPECULATIVE = "The gain may be noise.\n\nOBJECTION (concern): the baseline may have been cold | CHECK: two more warm pairs\nOBJECTION (unresolved): the cache policy could matter\n\nVERDICT: object: not convinced";
const GROUNDED = "- **OBJECTION (counterexample)**: at 17 rows the tail reads row 16 twice, see out/17.json | CHECK: run the tail case with 17 rows\n\nVERDICT: object: wrong at 17 rows";

test("an objection is read with its kind and the check that settles it", () => {
  assert.deepEqual(objectionsOf(SPECULATIVE), [{ kind: "concern", text: "the baseline may have been cold", check: "two more warm pairs" }, { kind: "unresolved", text: "the cache policy could matter" }]);
  assert.deepEqual(objectionsOf(GROUNDED).map((o) => [o.kind, o.check]), [["counterexample", "run the tail case with 17 rows"]]);
  assert.deepEqual(objectionsOf("OBJECTION (feeling): hm | CHECK: x\nno objection"), []);
});

test("only a contradiction or a counterexample that can be repeated holds work up; a doubt becomes a test", () => {
  assert.equal(notHeld(GROUNDED), undefined);
  assert.match(notHeld(SPECULATIVE)!, /does not hold the work up\. To test, as work of its own: two more warm pairs/);
  assert.match(notHeld("OBJECTION (contradiction): the record says otherwise\nVERDICT: object")!, /open question/, "without a check it is a claim");
  assert.match(notHeld("No supported objection.\nVERDICT: admit")!, /no objection of a named kind/);
});

test("an objection that cites a review without evidence does not move the lane; one of a required review does", () => {
  const stateDir = tmp("sel-"), answer = (name: string, text: string) => {
    fs.writeFileSync(path.join(stateDir, name), text);
    return path.join(stateDir, name);
  };
  const row = { ts: "", model: "opus", files: [] };
  recordReview(stateDir, { ...row, decision: "r1", answer: answer("one.md", SPECULATIVE), optional: true });
  recordReview(stateDir, { ...row, decision: "r2", answer: answer("two.md", GROUNDED), optional: true });
  recordReview(stateDir, { ...row, decision: "r3", answer: answer("three.md", SPECULATIVE) });
  assert.match(unsupportedObjection(stateDir, ["r1"])!, /does not hold the work up/);
  assert.match(unsupportedObjection(stateDir, ["one.md"])!, /does not hold the work up/, "also by the file of its answer");
  assert.deepEqual([["r2"], ["r3"], ["t12"]].map((r) => unsupportedObjection(stateDir, r)), [undefined, undefined, undefined]);
});

test("what was reviewed is known by its bytes, wherever the lines are that were named", () => {
  const ws = tmp("sel-");
  fs.writeFileSync(path.join(ws, "k.loom"), "one");
  const a = artifactOf(ws, ["k.loom:10-20", "abc123"]);
  assert.equal(artifactOf(ws, ["abc123", "k.loom"]), a);
  fs.writeFileSync(path.join(ws, "k.loom"), "two");
  assert.notEqual(artifactOf(ws, ["abc123", "k.loom"]), a);
});

test("an objection is examined once, and switched off is off", () => {
  const p = { strategy: "selective", budgetFraction: 0.05, perDay: 9, reviewers: 1, criticRounds: 1 } as const;
  const now = "2027-01-02T10:00:00Z", past = [{ id: "r1", ts: now, review: { artifact: "a" } }, { id: "r2", ts: now, review: { artifact: "a", answers: "r1" } }];
  const q = { why: "closing", checks: ["t1"], artifact: "a", answers: "r1" };
  assert.deepEqual(optionalReview(p, q, past.slice(0, 1), now), { tier: "R3", why: "R3: examines the objection of r1" });
  assert.match((optionalReview(p, q, past, now) as { refuse: string }).refuse, /settle it with an experiment or a proof, or record it as unresolved/);
  assert.match((optionalReview(p, { ...q, artifact: "b" }, past, now) as { refuse: string }).refuse, /r1 is no review of these bytes/);
  assert.match((optionalReview({ ...p, strategy: "none" }, q, [], now) as { refuse: string }).refuse, /are off/);
});
