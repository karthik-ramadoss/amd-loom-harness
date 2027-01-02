// Where the time goes from the lanes' own notes (lib/parts.ts) into the opportunity map: a bound counts only what is on
// the critical path, what a note does not say stays unknown, and what changed since is said to be old.
//
//   node --test test/parts.test.ts

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { recordNote } from "../lib/compaction.ts";
import { resolveConfig } from "../lib/config.ts";
import { hotSpots, rankCandidates } from "../lib/creativity.ts";
import { Ledger } from "../lib/ledger.ts";
import { formatOpportunities, mapGaps, opportunityMap } from "../lib/opportunity.ts";
import { partsOnRecord } from "../lib/parts.ts";
import { appendCampaign } from "../lib/routing/campaign.ts";
import { updateState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

function world() {
  const ws = tmp();
  let min = 0;
  const cfg = resolveConfig({ workspace: ws, leads: { ownIdeasFirst: 0 } }, { cwd: ws });
  const ledger = new Ledger(path.join(cfg.stateDir, "experiments.jsonl"), () => new Date(Date.UTC(2027, 0, 1, 0, min++)));
  const map = () => opportunityMap(cfg, ledger);
  const by = () => Object.fromEntries(map().map((o) => [o.target, o]));
  return { cfg, ledger, map, by };
}
const PROFILE = { kind: "profile" as const, wallMs: 1000, evidence: "jobs/profile-7.log" };

test("a part that runs hidden behind another has nothing to give, however long it takes; no trial and no champion is needed", () => {
  const { ledger, map, by, cfg } = world();
  assert.deepEqual(map(), []);
  recordNote(ledger, { ...PROFILE, parts: [{ name: "copy", timeMs: 800, exposedMs: 0 }, { name: "moe", timeMs: 600, exposedMs: 600, ceilingPct: 80 }, { name: "attn", timeMs: 400, exposedMs: 400 }] });
  assert.deepEqual(map().map((o) => [o.target, Math.round(o.boundPct), o.exposure]), [["attn", 25, "measured"], ["moe", 14, "measured"], ["copy", 0, "measured"]]);
  assert.match(by().copy.why, /800 of 1000 ms, 0 ms of it on the critical path/);
  assert.deepEqual(hotSpots(ledger).map((f) => [f.name, f.sharePct]), [["moe", 60], ["attn", 40], ["copy", 0]]);
  const idea = (target: string) => recordNote(ledger, { kind: "idea", text: `a better ${target}`, target });
  idea("copy");
  idea("attn");
  assert.deepEqual(rankCandidates(cfg.stateDir, ledger, cfg).map((c) => c.hotspot), ["attn", "copy"], "an idea is ranked by it, too");
});

test("what a note does not say stays unknown and is asked for", () => {
  const { ledger, map, by } = world();
  assert.match(mapGaps(map())[0], /^no profile on record, .*loom_note kind profile/);
  recordNote(ledger, { kind: "ceiling", text: "t", target: "head", ceilingPct: 62, evidence: "148 of 240 GB/s" });
  recordNote(ledger, { kind: "ceiling", text: "t", target: "embed", ceilingPct: 97, evidence: "233 of 240 GB/s" });
  assert.deepEqual(map().map((o) => [o.target, o.unknown, o.boundPct]), [["head", true, 0]], "one at its ceiling has nothing to ask for");
  assert.match(formatOpportunities(map()), /head: dec_tps, bound not known yet \(at 62% of its measured ceiling; how much of the step it takes is not on record\)/);
  assert.match(mapGaps(map())[0], /Ceilings are known for head/);
  recordNote(ledger, { ...PROFILE, parts: [{ name: "head", timeMs: 300 }, { name: "attn", timeMs: 200 }] });
  assert.deepEqual([Math.round(by().head.boundPct), Math.round(by().attn.boundPct)], [13, 11]);
  assert.match(by().attn.why, /how much of it is on the critical path not known, its ceiling not measured \(half counted\)/);
  assert.deepEqual(mapGaps(map()), ["how much is on the critical path is not known for head, attn (loom_note kind profile, exposedMs)", "no measured ceiling for attn (loom_note kind ceiling)"]);
  // A ceiling with its times is a profile of one part.
  recordNote(ledger, { kind: "ceiling", text: "t", target: "attn", ceilingPct: 50, evidence: "x", timeMs: 200, exposedMs: 200, wallMs: 1000, spreadPct: 3 });
  assert.equal(by().attn.exposure, "measured");
  assert.match(by().attn.why, /\(\+-3%\), all on the critical path, at 50% of its measured ceiling/);
});

test("times that cannot be are refused, with what is wrong", () => {
  const { ledger } = world();
  const note = (o: object) => () => recordNote(ledger, { ...PROFILE, ...o });
  assert.throws(note({}), /kind profile needs `parts`/);
  assert.throws(note({ wallMs: undefined, parts: [{ name: "a", timeMs: 1 }] }), /`wallMs`/);
  assert.throws(note({ parts: [{ name: "a", timeMs: 5, exposedMs: 9 }] }), /a: exposedMs is what the step would lose.*between 0 and its timeMs/);
  assert.throws(note({ parts: [{ name: "a", timeMs: 800, exposedMs: 800 }, { name: "b", timeMs: 700, exposedMs: 700 }] }), /add up to 1500\.00 ms of 1000 ms/);
  assert.throws(note({ evidence: undefined, parts: [{ name: "a", timeMs: 1 }] }), /needs `evidence`/);
  assert.equal(ledger.read().length, 0);
});

test("the newest time of a part counts, by metric and workload; a kept change or another SDK makes it old", () => {
  const { ledger, map, by } = world();
  const at = { conditions: { sdk: "1.0" }, vs: "t4" };
  recordNote(ledger, { ...PROFILE, ...at, workload: "chat", parts: [{ name: "q_moe_dn", timeMs: 500, exposedMs: 500 }] });
  recordNote(ledger, { ...PROFILE, ...at, workload: "chat", parts: [{ name: "q_moe_dn", timeMs: 400, exposedMs: 400 }] });
  recordNote(ledger, { ...PROFILE, ...at, workload: "long", parts: [{ name: "q_moe_dn", timeMs: 100, exposedMs: 100 }] });
  recordNote(ledger, { ...PROFILE, ...at, metric: "pf8k_tps", parts: [{ name: "q_gemm", timeMs: 700, exposedMs: 700 }] });
  assert.deepEqual(map().map((o) => [o.target, o.metric, Math.round(o.boundPct)]), [["q_gemm", "pf8k_tps", 54], ["q_moe_dn (chat)", "dec_tps", 25], ["q_moe_dn (long)", "dec_tps", 5]]);
  assert.match(by().q_gemm.why, /measured on t4/);
  assert.deepEqual(partsOnRecord(ledger, { sdk: "1.0" }).map((p) => p.stale), [undefined, undefined, undefined]);
  assert.equal(partsOnRecord(ledger, { sdk: "1.1" })[0].stale, "measured with SDK 1.0");
  // The lane concluded a change to that kernel: what was measured before is of another kernel.
  recordNote(ledger, { kind: "lever", lever: "prefetch in @q_moe_dn_le16", outcome: "kept", text: "+3.1% dec_tps, 8 pairs" });
  const old = partsOnRecord(ledger).filter((p) => p.stale).map((p) => [p.name, p.stale]);
  assert.deepEqual(old, [["q_moe_dn", "prefetch in @q_moe_dn_le16 changed it since"], ["q_moe_dn", "prefetch in @q_moe_dn_le16 changed it since"]]);
  assert.match(mapGaps(map()).at(-1)!, /^to be measured again: q_moe_dn \(chat\)/);
});

test("the champion's own profile stands unless the note knows what is exposed; a checked proof bounds a part further", () => {
  const { cfg, ledger, by } = world();
  updateState(cfg.stateDir, (s) => {
    s.champion = { label: "t1", hash: "h", metrics: { dec_tps: 50 }, ts: "2027-01-01T00:00:00.000Z" };
  });
  ledger.append({ kind: "variant", label: "t1", verdict: "baseline", profileFamilies: [{ name: "moe", sharePct: 40, kernels: ["g_moe"] }] });
  recordNote(ledger, { ...PROFILE, parts: [{ name: "moe", timeMs: 900 }] });
  assert.match(by().moe.why, /40% of decode GPU time/);
  recordNote(ledger, { ...PROFILE, parts: [{ name: "moe", timeMs: 400, exposedMs: 200 }] });
  assert.equal(Math.round(by().moe.boundPct), 11);
  const proof = { ts: "2027-01-01T00:00:00.000Z", files: [], device: "gpu0", group: "moe", targetPct: 5, todayNs: 100, leastNs: 97, checker: { path: "c", sha256: "x" } };
  appendCampaign(cfg.stateDir, { type: "bound", id: "b1", ts: "2027-01-01T00:00:00.000Z", subject: { metric: "dec_tps", workload: "w", hardware: "h", region: "region", name: "gpu0:moe", semantics: "exact" }, ceiling: "dataflow", basis: "proven", ms: (1000 / 50) * 0.97, assumptions: [{ text: "a", holds: true }], refs: ["model.json"], proof });
  assert.equal(by().moe.boundPct.toFixed(1), "3.1");
  assert.match(by().moe.why, /at most \+3\.1% by the proof b1/);
});
