import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { buildCards, extractFeatures, findCards, formatCard, formatFind, formatList, loadKnowledge, loadRecords } from "../lib/knowledge/index.ts";

const bin = new URL("../bin/loom-pi", import.meta.url).pathname;

function mkTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "loom-know-test-"));
}

function writeJsonl(file: string, rows: Array<Record<string, unknown> | string>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n")}\n`);
}

test("extractFeatures parses GPUs, formats, kernel kinds, mechanisms, rungs, defects and roof %", () => {
  const f1 = extractFeatures({
    lever: "split_k_4w on @toy_gemv_q4_k",
    mechanism: "slice K across 4 waves with b128 wide loads",
    text: "Paired ABBA server e2e +4.2% tok/s on gfx1201 at 82.5% of DRAM roof, 0 spills, ASan=0.",
    stage: "paired server ABBA",
  });
  assert.equal(f1.gpu, "gfx1201");
  assert.ok(f1.formats.includes("q4_k"));
  assert.equal(f1.kernelKind, "gemv");
  assert.ok(f1.primaryChanges.includes("split_k"));
  assert.ok(f1.changes.includes("vectorize"));
  assert.equal(f1.rung, "server");
  assert.equal(f1.implDefect, false);
  assert.equal(f1.roofPct, 82.5);
  assert.ok(f1.tokens.includes("gemv") && f1.tokens.includes("split"));

  const f2 = extractFeatures({
    lever: "fake_moe_mxfp4_lds",
    text: "Microbench rung (d) hit aliased scratch and parity fail; VGPR 64 -> 128.",
    workspace: "sample-igpu-lane",
  });
  assert.equal(f2.gpu, "gfx1151");
  assert.ok(f2.formats.includes("mxfp4"));
  assert.equal(f2.kernelKind, "moe");
  assert.equal(f2.rung, "bench");
  assert.equal(f2.implDefect, true);

  const f3 = extractFeatures({
    lever: "paper_projection",
    text: "Withdrawn by audit — desk bound static projection before any GPU timing.",
    defaultRung: "bench",
  });
  assert.equal(f3.rung, "paper");
});

test("loadRecords tolerates torn lines, deduplicates across all three sources, and respects beforeTs", () => {
  const dir = mkTmp();
  try {
    const exp = path.join(dir, "proj-a", "lane-alpha", ".loom-distro", "experiments.jsonl");
    const doors = path.join(dir, "proj-a", "lane-alpha", ".loom-distro", "closed-doors.jsonl");
    const rec = path.join(dir, "recipes.jsonl");
    writeJsonl(exp, [
      { kind: "note", noteKind: "ceiling", ts: "2026-01-01T00:00:00Z", target: "@toy_gemv_q4", ceilingPct: 84, text: "84% of DRAM roof" },
      { kind: "note", noteKind: "ceiling", ts: "2026-01-01T00:01:00Z", target: "t1", ceilingPct: 99, text: "short stem ignored" },
      "{torn json line without closing brace",
      { kind: "lever", id: "L1", ts: "2026-01-02T10:15:00Z", lever: "split-k on @toy_gemv_q4", outcome: "kept", reason: "Server ABBA +5.1% on gfx1201. HELD-FIXED: gfx1201, q4." },
      { kind: "lever", id: "L2", ts: "2026-01-03T10:15:00Z", lever: "lds-lut on @toy_gemv_q4", outcome: "rejected", reason: "Microbench -2.3% on gfx1201. HELD-FIXED: gfx1201, q4. DISPROOF: bank conflicts." },
      { kind: "note", noteKind: "gotcha", id: "G1", ts: "2026-01-03T11:00:00Z", target: "@toy_gemv_q4", text: "Always align LDS staging stride to avoid bank conflict." },
      { kind: "note", noteKind: "finding", ts: "2026-01-03T12:00:00Z", text: "ignored non-indexed finding line" },
    ]);
    writeJsonl(doors, [
      { ts: "2026-01-03T10:40:00Z", workspace: "lane-alpha", lever: "lds-lut on @toy_gemv_q4", outcome: "rejected", result: "duplicate of L2 within same hour" },
      "not-json-at-all",
      { ts: "2026-01-04T09:00:00Z", workspace: "lane-alpha", lever: "unroll-u8 on @toy_gemv_q4", kernels: ["toy_gemv_q4"], outcome: "rejected", stage: "microbench", result: "Microbench -1.4% due to reg pressure." },
    ]);
    writeJsonl(rec, [
      { ts: "2026-01-02T10:30:00Z", workspace: "lane-alpha", model: "toy-7b", modelFamily: "toy", lever: "split-k on @toy_gemv_q4", what: "duplicate recipe of L1", where: ["toy_gemv_q4"], gainPct: 5.1 },
      "{half-written recipe",
      { ts: "2026-01-05T08:00:00Z", workspace: "lane-beta", model: "toy-7b", modelFamily: "toy", lever: "fused-rmsnorm on @toy_norm_f16", what: "Fuse rmsnorm epilogue into f16 projection", where: ["toy_norm_f16"], gainPct: 3.4, conditions: "gfx1201, f16" },
    ]);

    const beforeMtime = fs.statSync(rec).mtimeMs;
    const loaded = loadRecords([path.join(dir, "proj-a")], { recipesFile: rec });
    assert.equal(fs.statSync(rec).mtimeMs, beforeMtime, "recipes.jsonl must never be modified");
    assert.equal(loaded.tornLines, 3);
    assert.equal(loaded.byOrigin.experiments, 4); // ceiling(84%), L1, L2, G1
    assert.equal(loaded.byOrigin["closed-doors"], 1); // L2 duplicate skipped
    assert.equal(loaded.byOrigin.recipes, 1); // L1 duplicate skipped
    assert.equal(loaded.ceilings.has("t1"), false, "short generic stem must not pollute ceilings");
    assert.equal(loaded.ceilings.get("toy_gemv")?.roofPct, 84);
    assert.match(loaded.ceilings.get("toy_gemv")!.source, /:1$/);

    const recObs = loaded.observations.find((o) => o.origin === "recipes");
    assert.equal(recObs?.source, "recipes.jsonl:3", "exact 1-indexed source line after torn line");
    const l1 = loaded.observations.find((o) => o.id === "L1");
    assert.equal(l1?.roofPct, 84);
    assert.match(l1?.roofSource ?? "", /:1$/);

    const early = loadRecords([path.join(dir, "proj-a")], { recipesFile: rec, beforeTs: "2026-01-03T00:00:00Z" });
    assert.equal(early.observations.length, 2); // ceiling + L1
    assert.ok(early.observations.some((o) => o.id === "L1") && early.observations.some((o) => o.partScope && o.partKind === "ceiling"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildCards computes all six states, enforces 3-server-version scoped bar, and protects algorithmic levers from at_limit", () => {
  const dir = mkTmp();
  try {
    const exp = path.join(dir, "ws", ".loom-distro", "experiments.jsonl");
    writeJsonl(exp, [
      // 1) unmeasured (paper only)
      { kind: "lever", ts: "2026-01-01T00:00:00Z", lever: "prefetch_idea on @toy_attn_f16", outcome: "open", reason: "Desk bound paper projection before any GPU timing." },
      // 2) version_lost: 2 clean server rejects + 1 defective server reject -> only 2 valid versions -> stays open!
      { kind: "lever", ts: "2026-01-02T01:00:00Z", lever: "cache_hint_v1 on @toy_gemv_q8", outcome: "rejected", reason: "Server ABBA -1.2% on gfx1201 q8_0. HELD-FIXED: gfx1201, q8_0. DISPROOF: L2 thrash." },
      { kind: "lever", ts: "2026-01-02T02:00:00Z", lever: "cache_hint_v2 on @toy_gemv_q8", outcome: "rejected", reason: "Server ABBA -0.9% on gfx1201 q8_0. HELD-FIXED: gfx1201, q8_0. DISPROOF: SLC miss." },
      { kind: "lever", ts: "2026-01-02T03:00:00Z", lever: "cache_hint_v3 on @toy_gemv_q8", outcome: "rejected", reason: "Server ABBA -5.0% on gfx1201 q8_0 due to bug in guard. HELD-FIXED: gfx1201, q8_0. DISPROOF: wrong path." },
      // 3) lost_here: 3 distinct clean server versions in the SAME scope (gfx1201 + q4_k)
      { kind: "lever", ts: "2026-01-03T01:00:00Z", lever: "sync_wait_v1 on @toy_moe_q4_k", outcome: "rejected", reason: "Server ABBA -1.8% on gfx1201 q4_k. HELD-FIXED: gfx1201, q4_k. DISPROOF: s_waitcnt stalls." },
      { kind: "lever", ts: "2026-01-03T02:00:00Z", lever: "sync_wait_v2 on @toy_moe_q4_k", outcome: "rejected", reason: "Server ABBA -1.5% on gfx1201 q4_k. HELD-FIXED: gfx1201, q4_k. DISPROOF: vmcnt drain." },
      { kind: "lever", ts: "2026-01-03T03:00:00Z", lever: "sync_wait_v3 on @toy_moe_q4_k", outcome: "rejected", reason: "Server ABBA -1.1% on gfx1201 q4_k. HELD-FIXED: gfx1201, q4_k. DISPROOF: barrier stall." },
      // 4) at_limit: local tuning (unroll) on kernel at 96% DRAM roof -> closed for local tuning
      { kind: "note", noteKind: "ceiling", ts: "2026-01-04T00:00:00Z", target: "@toy_fast_gemv", ceilingPct: 96, text: "96% of DRAM roof" },
      { kind: "lever", ts: "2026-01-04T01:00:00Z", lever: "unroll_u4 on @toy_fast_gemv", outcome: "rejected", reason: "Server ABBA +0.1% noise on gfx1201 q4_k at 96% of DRAM roof. HELD-FIXED: gfx1201, q4_k. DISPROOF: bandwidth bound." },
      // 4b) algorithmic lever (fusion) on same 96%-roof stem must stay OPEN (not closed by at_limit!)
      { kind: "lever", ts: "2026-01-04T02:00:00Z", lever: "fused_epilogue on @toy_fast_gemv", outcome: "rejected", reason: "Server ABBA -0.8% on gfx1201 q4_k at 96% of DRAM roof. HELD-FIXED: gfx1201, q4_k. DISPROOF: register spill in v1." },
      // 4c) bench-only 96%-roof local tuning must stay OPEN (only server measurement can close as at_limit!)
      { kind: "lever", ts: "2026-01-04T03:00:00Z", lever: "vectorize_b128 on @toy_fast_gemv", outcome: "rejected", reason: "Microbench -0.2% on gfx1201 q4_k at 96% of DRAM roof. HELD-FIXED: gfx1201, q4_k. DISPROOF: isolated bench limit." },
      // 5) contradictory: won on gfx1151, lost on gfx1201
      { kind: "lever", ts: "2026-01-05T01:00:00Z", lever: "lds_lut_v1 on @toy_dequant_q4", outcome: "kept", reason: "Server ABBA +6.2% on gfx1151 q4_0. HELD-FIXED: gfx1151, q4_0." },
      { kind: "lever", ts: "2026-01-05T02:00:00Z", lever: "lds_lut_v2 on @toy_dequant_q4", outcome: "rejected", reason: "Server ABBA -2.4% on gfx1201 q4_0. HELD-FIXED: gfx1201, q4_0. DISPROOF: VALU cheaper than LDS." },
      // 6) won_here: kept on gfx1151
      { kind: "lever", ts: "2026-01-06T01:00:00Z", lever: "split_k_wave on @toy_proj_q4", outcome: "kept", reason: "Server ABBA +8.5% on gfx1151 q4_k at 72% of DRAM roof. HELD-FIXED: gfx1151, q4_k." },
    ]);

    const store = loadKnowledge([dir]);
    const byChange = (k: string, ch: string) => store.cards.find((c) => c.kernelKind === k && c.changes.includes(ch));

    const unm = byChange("attention", "pipeline");
    assert.equal(unm?.state, "unmeasured");
    assert.equal(unm?.isOpen, true);

    const vl = byChange("gemv", "cache_hint");
    assert.equal(vl?.state, "version_lost");
    assert.equal(vl?.isOpen, true);
    assert.equal(vl?.distinctServerRejects, 2);

    const lh = byChange("moe", "sync_wait");
    assert.equal(lh?.state, "lost_here");
    assert.equal(lh?.isOpen, false);
    assert.equal(lh?.distinctServerRejects, 3);
    assert.ok(lh?.reopenIf.some((r) => r.includes("gfx1201")));

    const al = byChange("gemv", "unroll");
    assert.equal(al?.state, "at_limit");
    assert.equal(al?.isOpen, false);
    assert.equal(al?.headroomPct, 4);
    assert.ok(al?.reopenIf.some((r) => /algorithmic/i.test(r)));

    const algoOpen = byChange("gemv", "fusion");
    assert.equal(algoOpen?.state, "version_lost", "algorithmic lever must not be closed by bandwidth at_limit");
    assert.equal(algoOpen?.isOpen, true);

    const benchHigh = byChange("gemv", "vectorize");
    assert.equal(benchHigh?.state, "version_lost", "bench-only 96% roof must stay open");
    assert.equal(benchHigh?.isOpen, true);

    const contra = byChange("dequant", "lds_lut");
    assert.equal(contra?.state, "contradictory");
    assert.equal(contra?.isOpen, true);
    assert.ok(contra?.differsBy.includes("gpu"));

    const won = store.cards.find((c) => c.changes.includes("split_k"));
    assert.equal(won?.state, "won_here");
    assert.equal(won?.isOpen, true);
    assert.equal(won?.headroomPct, 28);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("time-ordered replay keeps an idea open at every step before its later win", () => {
  const dir = mkTmp();
  try {
    const exp = path.join(dir, "ws", ".loom-distro", "experiments.jsonl");
    writeJsonl(exp, [
      { kind: "lever", ts: "2026-02-01T01:00:00Z", lever: "split_k_v1 on @toy_gemv_q4", outcome: "rejected", reason: "Microbench -3.0% on gfx1201 q4_k. HELD-FIXED: gfx1201, q4_k. DISPROOF: atomic contention." },
      { kind: "lever", ts: "2026-02-02T01:00:00Z", lever: "split_k_v2 on @toy_gemv_q4", outcome: "rejected", reason: "Server ABBA -1.5% on gfx1201 q4_k. HELD-FIXED: gfx1201, q4_k. DISPROOF: excess barrier." },
      { kind: "lever", ts: "2026-02-03T01:00:00Z", lever: "split_k_v3 on @toy_gemv_q4", outcome: "rejected", reason: "Server ABBA -0.9% on gfx1201 q4_k. HELD-FIXED: gfx1201, q4_k. DISPROOF: too many splits." },
      { kind: "lever", ts: "2026-02-04T01:00:00Z", lever: "split_k_v4 on @toy_gemv_q4", outcome: "kept", reason: "Server ABBA +7.4% on gfx1201 q4_k with reduction epilogue. HELD-FIXED: gfx1201, q4_k." },
    ]);

    for (const cutoff of ["2026-02-02T00:00:00Z", "2026-02-03T00:00:00Z", "2026-02-04T00:00:00Z"]) {
      const snap = loadKnowledge([dir], { beforeTs: cutoff });
      const hits = findCards(snap.cards, { text: "slice K across waves on q4_k gemv", gpu: "gfx1201" });
      assert.ok(hits.length >= 1, `should recall split_k before ${cutoff}`);
      assert.equal(hits[0].card.isOpen, true, `card must stay open at ${cutoff} before the win`);
    }
    const after = loadKnowledge([dir]);
    assert.equal(after.cards[0].state, "contradictory");
    assert.equal(after.cards[0].isOpen, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("findCards matches synonyms, suppresses noise, gates cross-GPU wins, and caps output to <=6 cards / <=1800 chars", () => {
  const dir = mkTmp();
  try {
    const exp = path.join(dir, "ws", ".loom-distro", "experiments.jsonl");
    const rows: Array<Record<string, unknown>> = [
      { kind: "lever", ts: "2026-03-01T00:00:00Z", lever: "lds_lut on @toy_moe_q4", outcome: "kept", reason: "Server ABBA +5.5% on gfx1151 q4_0 at 70% of DRAM roof. HELD-FIXED: gfx1151, q4_0." },
    ];
    for (let i = 0; i < 12; i++) {
      rows.push({
        kind: "lever", ts: `2026-03-02T0${i % 9}:00:00Z`,
        lever: `gemv_variant_${i} split-k on @toy_gemv_${i}`,
        outcome: "rejected",
        reason: `Microbench -${i + 1}.0% on gfx1201 q4_k at ${50 + i}% of DRAM roof with long diagnostic detail ${"x".repeat(120)}. HELD-FIXED: gfx1201, q4_k, batch=1, ctx=4096.`,
      });
    }
    writeJsonl(exp, rows);
    const store = loadKnowledge([dir]);

    // Synonym + cross-GPU caveat check
    const crossHits = findCards(store.cards, { text: "shared memory lookup table for moe experts", gpu: "gfx1201" });
    assert.ok(crossHits.length >= 1);
    assert.equal(crossHits[0].crossGpu, true);
    assert.equal(crossHits[0].state, "unmeasured");
    assert.equal(crossHits[0].stateGpu, "gfx1201");
    const crossText = formatFind(crossHits, { text: "shared memory lookup table for moe experts", gpu: "gfx1201" });
    assert.match(crossText, /unmeasured on gfx1201 \(gfx1151:won_here; caveats only, no speed promise\)/);
    assert.match(crossText, /30% left \(70% roof \[.*:1\]\)/);

    // Unrelated query -> 0 hits
    assert.equal(findCards(store.cards, { text: "completely unrelated kitchen recipe banana" }).length, 0);

    // Hard caps: <= 6 cards and <= 1,800 characters
    const manyHits = findCards(store.cards, { text: "split k on gemv q4_k", gpu: "gfx1201" });
    assert.ok(manyHits.length <= 6);
    const manyText = formatFind(manyHits, { text: "split k on gemv q4_k", gpu: "gfx1201" });
    assert.ok(manyText.length <= 1800, `formatFind exceeded 1800 chars: ${manyText.length}`);

    // Headroom sorting + card detail formatting
    const listed = formatList(store.cards, { byHeadroom: true });
    assert.ok(listed.includes("headroom") || listed.includes("% left"));
    const detail = formatCard(crossHits[0].card);
    assert.match(detail, /observations \(1\):/);
    assert.match(detail, /\[.*:1\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("knowledge.roots is empty by default and loom-pi know CLI serves stats, list, find, card", () => {
  const cfg = resolveConfig({}, { cwd: "/tmp", home: "/tmp" });
  assert.deepEqual([cfg.knowledge.roots, cfg.knowledge.judge.model], [[], ""], "no other folder is read and no model is asked");

  const dir = mkTmp();
  try {
    writeJsonl(path.join(dir, "lane-one", ".loom-distro", "experiments.jsonl"), [
      { kind: "lever", ts: "2026-04-01T00:00:00Z", lever: "split-k on @toy_gemv_q4_k", outcome: "kept", reason: "Server ABBA +6.0% on gfx1201 q4_k at 75% of DRAM roof. HELD-FIXED: gfx1201, q4_k." },
      { kind: "lever", ts: "2026-04-02T00:00:00Z", lever: "unroll_u4 on @toy_gemv_q4_k", outcome: "rejected", reason: "Microbench -1.1% on gfx1201 q4_k at 60% of DRAM roof. HELD-FIXED: gfx1201, q4_k." },
    ]);
    const run = (...args: string[]) => execFileSync(bin, ["know", ...args, "--roots", dir], {
      cwd: dir, encoding: "utf-8", env: { ...process.env, LOOM_DISTRO_TEST: "1" },
    });

    const stats = run("stats");
    assert.match(stats, /files: 1\s+observations: 2/);
    assert.match(stats, /won_here=1/);

    const list = run("list", "--state", "version_lost", "--by-headroom");
    assert.match(list, /gemv-unroll \| version_lost/);
    assert.match(list, /40% left \(60% roof/);

    const found = run("find", "slice K across waves", "--kernel", "gemv", "--gpu", "gfx1201", "--format", "q4_k");
    assert.match(found, /\[gemv-split_k\] won_here/);
    assert.ok(found.length <= 1800);

    const card = run("card", "gemv-split_k");
    assert.match(card, /card: gemv-split_k\s+state: won_here/);
    assert.match(card, /25% left \(75% roof/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildCards does not close a card when 3 server rejects are split across different GPUs", () => {
  const dir = mkTmp();
  try {
    writeJsonl(path.join(dir, "ws", ".loom-distro", "experiments.jsonl"), [
      { kind: "lever", ts: "2026-05-01T01:00:00Z", lever: "wait_v1 on @toy_moe_q4", outcome: "rejected", reason: "Server ABBA -1.0% on gfx1201 q4. HELD-FIXED: gfx1201, q4. DISPROOF: stall." },
      { kind: "lever", ts: "2026-05-01T02:00:00Z", lever: "wait_v2 on @toy_moe_q4", outcome: "rejected", reason: "Server ABBA -1.2% on gfx1201 q4. HELD-FIXED: gfx1201, q4. DISPROOF: stall." },
      { kind: "lever", ts: "2026-05-01T03:00:00Z", lever: "wait_v3 on @toy_moe_q4", outcome: "rejected", reason: "Server ABBA -1.4% on gfx1151 q4. HELD-FIXED: gfx1151, q4. DISPROOF: stall." },
    ]);
    const cards = buildCards(loadRecords([dir]).observations);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].distinctServerRejects, 2);
    assert.equal(cards[0].state, "version_lost");
    assert.equal(cards[0].isOpen, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildCards splits large buckets to <=12 obs unless same kernel stem, and keeps catch-all other open", () => {
  const dir = mkTmp();
  try {
    const rows: Array<Record<string, unknown>> = [];
    // 16 distinct gemv tiling ideas on different kernels -> must split so none exceeds 12 obs
    const names = ["alpha", "beta", "gamma", "delta", "epsil", "zetak", "etakn", "theta", "iotak", "kappa", "lambd", "mukrn", "nukrn", "xikrn", "omicr", "pikrn"];
    for (let i = 0; i < 16; i++) {
      rows.push({
        kind: "lever", ts: `2026-06-01T${String(i).padStart(2, "0")}:00:00Z`,
        lever: `gemv_tile_idea_${names[i]} block_outer on @toy_${names[i]}_kern`,
        outcome: "rejected",
        reason: `Microbench on gfx1201 q4_k using unique_${names[i]} group_${i % 4}. HELD-FIXED: gfx1201.`,
      });
    }
    // 15 observations on the SAME kernel stem -> allowed to stay >12 in one card
    for (let i = 0; i < 15; i++) {
      rows.push({
        kind: "lever", ts: `2026-06-02T${String(i).padStart(2, "0")}:00:00Z`,
        lever: `unroll_v${i} on @toy_same_matvec_q8`,
        outcome: "rejected",
        reason: `Microbench sweep step ${i} on gfx1201 q8_0. HELD-FIXED: gfx1201.`,
      });
    }
    // 4 unrelated server rejects in catch-all other -> must stay open (never closed as lost_here)
    for (let i = 0; i < 4; i++) {
      rows.push({
        kind: "lever", ts: `2026-06-03T0${i}:00:00Z`,
        lever: `misc_experiment_${i}`,
        outcome: "rejected",
        reason: `Server ABBA -1.${i}% on gfx1201. HELD-FIXED: same build. DISPROOF: no gain in run ${i}.`,
      });
    }
    writeJsonl(path.join(dir, "ws", ".loom-distro", "experiments.jsonl"), rows);
    const store = loadKnowledge([dir]);
    const diffCards = store.cards.filter((c) => c.kernelKind === "gemv" && c.changes.includes("tiling"));
    assert.ok(diffCards.length >= 2, "16 distinct-kernel records must split into multiple cards");
    assert.ok(diffCards.every((c) => c.observations.length <= 12), "no distinct-kernel card may exceed 12 obs");

    const sameCard = store.cards.find((c) => c.stems.includes("toy_same_matvec"));
    assert.equal(sameCard?.observations.length, 15, "same kernel stem may exceed 12 obs");

    const otherClosed = store.cards.filter((c) => c.kernelKind === "other" && !c.isOpen);
    assert.equal(otherClosed.length, 0, "catch-all other cards must stay open");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("whole-part lessons.json doors and ceilings get up to 2 reserved slots without leaking to unrelated parts", () => {
  const dir = mkTmp();
  try {
    const discDir = path.join(dir, "discover");
    fs.mkdirSync(discDir, { recursive: true });
    fs.writeFileSync(path.join(discDir, "lessons.json"), JSON.stringify({
      format: "loom.discover.lesson.v1",
      project: "toy-proj",
      closed: [
        { id: 1, part: "attention", what: "attention core smaller tiles", because: "too little time left", rests_on: ["taken alone"], state: "closed", measured_on: "gfx1201" },
        { id: 2, part: "moe", what: "unpacked experts on igpu", because: "more bytes at memory roof", rests_on: ["memory bound"], state: "closed", measured_on: "gfx1151" },
      ],
      lessons: [
        { id: "queue-order", class: "proven", concerns: ["comm", "overlap"], now: "keep opposite copy directions on separate queues", holds_if: ["dual-gpu link"], measured_on: "gfx1201" },
      ],
    }));
    writeJsonl(path.join(dir, "ws", ".loom-distro", "experiments.jsonl"), [
      { kind: "lever", ts: "2026-06-04T00:00:00Z", lever: "attn_tile_a on @toy_attn_f16", outcome: "rejected", reason: "Microbench -1% on gfx1201." },
      { kind: "lever", ts: "2026-06-04T01:00:00Z", lever: "attn_split_k on @toy_attn_f16", outcome: "kept", reason: "Server ABBA +3% on gfx1201." },
      { kind: "note", noteKind: "ceiling", ts: "2026-06-04T02:00:00Z", target: "@toy_attn_f16", ceilingPct: 96, text: "Attention core at 96% DRAM roof, closed for local tuning." },
    ]);
    const store = loadKnowledge([dir]);
    assert.equal(store.loaded.byOrigin.lessons, 3);

    const attnHits = findCards(store.cards, { text: "smaller tile split on attention core", gpu: "gfx1201" });
    const partHits = attnHits.filter((h) => h.card.partScope);
    assert.ok(partHits.length >= 1 && partHits.length <= 2, "up to 2 reserved whole-part slots");
    assert.ok(partHits.some((h) => h.card.observations.some((o) => o.source.includes("lessons.json#closed:1"))));
    assert.ok(!partHits.some((h) => h.card.observations.some((o) => o.source.includes("lessons.json#closed:2"))), "moe closed door must not leak onto attention query");

    const commHits = findCards(store.cards, { text: "sdma copy channel direction overlap", gpu: "gfx1201" });
    assert.ok(commHits.some((h) => h.card.observations.some((o) => o.source.includes("lessons.json#lesson:queue-order"))));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("zero-word-overlap recall finds note:idea and offline records, fills all 6 slots <=1800 chars, and computes per-GPU state", () => {
  const dir = mkTmp();
  try {
    writeJsonl(path.join(dir, "ws", ".loom-distro", "experiments.jsonl"), [
      // Idea-only note (paper) and offline-built lever with completely different wording from the query
      { kind: "note", noteKind: "idea", ts: "2026-07-01T00:00:00Z", target: "@toy_attn_proj", text: "Double-buffer next-layer weights via async prefetch." },
      { kind: "lever", ts: "2026-07-01T01:00:00Z", lever: "hoist_ping_pong on @toy_attn_b", outcome: "rejected", stage: "compile report", reason: "Built only, no GPU run; compile report showed extra VGPRs." },
      // Multi-GPU card: won on gfx1201, 3 clean server rejects on gfx1151
      { kind: "lever", ts: "2026-07-02T01:00:00Z", lever: "wmma_v1 on @toy_moe_mxfp4", outcome: "kept", reason: "Server ABBA +9.0% on gfx1201 mxfp4. HELD-FIXED: gfx1201, mxfp4." },
      { kind: "lever", ts: "2026-07-02T02:00:00Z", lever: "wmma_v2 on @toy_moe_mxfp4", outcome: "rejected", reason: "Server ABBA -2.1% on gfx1151 mxfp4. HELD-FIXED: gfx1151, mxfp4. DISPROOF: ALU limit." },
      { kind: "lever", ts: "2026-07-02T03:00:00Z", lever: "wmma_v3 on @toy_moe_mxfp4", outcome: "rejected", reason: "Server ABBA -1.9% on gfx1151 mxfp4. HELD-FIXED: gfx1151, mxfp4. DISPROOF: wave stalls." },
      { kind: "lever", ts: "2026-07-02T04:00:00Z", lever: "wmma_v4 on @toy_moe_mxfp4", outcome: "rejected", reason: "Server ABBA -1.5% on gfx1151 mxfp4. HELD-FIXED: gfx1151, mxfp4. DISPROOF: bandwidth floor." },
      // 6 distinct gemv cards (4 mech + 2 ceiling) to verify all 6 slots fill even when slot 1 has an exact stem hit
      { kind: "lever", ts: "2026-07-03T01:00:00Z", lever: "split_k on @toy_exact_gemv_q4", outcome: "kept", reason: "Server ABBA +5% on gfx1201 q4_k. HELD-FIXED: gfx1201." },
      { kind: "lever", ts: "2026-07-03T02:00:00Z", lever: "unroll_u4 on @toy_gemv_b", outcome: "rejected", reason: "Microbench -1% on gfx1201 q4_k. HELD-FIXED: gfx1201." },
      { kind: "lever", ts: "2026-07-03T03:00:00Z", lever: "vectorize_b128 on @toy_gemv_c", outcome: "kept", reason: "Server ABBA +2% on gfx1201 q4_k. HELD-FIXED: gfx1201." },
      { kind: "lever", ts: "2026-07-03T04:00:00Z", lever: "cache_hint_nt on @toy_gemv_d", outcome: "rejected", reason: "Microbench -3% on gfx1201 q4_k. HELD-FIXED: gfx1201." },
      { kind: "note", noteKind: "ceiling", ts: "2026-07-03T05:00:00Z", target: "@toy_gemv_e", ceilingPct: 97, text: "Q4 GEMV ceiling 97% of DRAM roof on gfx1201." },
      { kind: "note", noteKind: "ceiling", ts: "2026-07-03T06:00:00Z", target: "@toy_gemv_f", ceilingPct: 95, text: "Dense linear matvec at 95% DRAM roof on gfx1201." },
    ]);
    const store = loadKnowledge([dir]);

    // 0%-word-overlap query matching (attention + pipeline) recalls both note:idea and offline build
    const pipeHits = findCards(store.cards, { text: "preload read_ahead during fmha" });
    assert.ok(pipeHits.some((h) => h.card.observations.some((o) => o.outcome === "open" && o.features.rung === "paper")), "note:idea must be recalled");
    assert.ok(pipeHits.some((h) => h.card.observations.some((o) => o.features.rung === "offline")), "offline build must be recalled");

    // Per-GPU state on multi-GPU contradictory card
    const h1201 = findCards(store.cards, { text: "wmma moe mxfp4", gpu: "gfx1201" })[0];
    assert.equal(h1201.card.state, "contradictory");
    assert.equal(h1201.state, "won_here");
    assert.equal(h1201.stateGpu, "gfx1201");
    assert.match(formatFind([h1201], { text: "wmma moe mxfp4", gpu: "gfx1201" }), /won_here on gfx1201.*\[also gfx1151:lost_here\]/);

    const h1151 = findCards(store.cards, { text: "wmma moe mxfp4", gpu: "gfx1151" })[0];
    assert.equal(h1151.state, "lost_here");
    assert.equal(h1151.isOpen, false);
    assert.match(formatFind([h1151], { text: "wmma moe mxfp4", gpu: "gfx1151" }), /lost_here on gfx1151/);

    const h942 = findCards(store.cards, { text: "wmma moe mxfp4", gpu: "gfx942" })[0];
    assert.equal(h942.state, "unmeasured");
    assert.equal(h942.crossGpu, true);
    assert.match(formatFind([h942], { text: "wmma moe mxfp4", gpu: "gfx942" }), /unmeasured on gfx942 .*caveats only, no speed promise/);

    // Fill all 6 slots even when slot 1 has an exact stem match, staying <= 1,800 chars
    const sixHits = findCards(store.cards, { text: "split_k unroll vectorize cache_hint on @toy_exact_gemv_q4", gpu: "gfx1201" });
    assert.equal(sixHits.length, 6);
    const sixOut = formatFind(sixHits, { text: "split_k", gpu: "gfx1201" });
    assert.equal((sixOut.match(/^\[/gm) ?? []).length, 6, "all 6 hits must print inside 1800 chars");
    assert.ok(sixOut.length <= 1800);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a kernel asked for by name brings its own record first, also when its name has no stem and other parts score higher on the words", () => {
  const dir = mkTmp();
  try {
    const at = (i: number) => `2026-06-05T0${i}:00:00Z`;
    writeJsonl(path.join(dir, "ws", ".loom-distro", "experiments.jsonl"), [
      { kind: "note", noteKind: "ceiling", ts: at(0), target: "toy_hc_post", ceilingPct: 96.4, text: "toy_hc_post reads at 96.4% of the DRAM roof on gfx1201, closed." },
      { kind: "note", noteKind: "ceiling", ts: at(1), target: "toy_moe_combine_top6", ceilingPct: 80, text: "moe combine roof ceiling on gfx1201 80%, one hc_post beside it." },
      { kind: "note", noteKind: "ceiling", ts: at(2), target: "toy_moe_gate_top6", ceilingPct: 97, text: "moe gate roof ceiling on gfx1201 97%, moe combine after it." },
      { kind: "lever", ts: at(3), lever: "moe_combine_wide on @toy_moe_combine_a", outcome: "kept", reason: "Server ABBA +2% on gfx1201, moe combine nearer the roof." },
    ]);
    const { cards } = loadKnowledge([dir]);
    const own = (kernel?: string) => findCards(cards, { text: "hc_post moe_combine roof ceiling", gpu: "gfx1201", kernel }).findIndex((h) => h.bestObs?.lever === "toy_hc_post");
    const parts = (kernel?: string) => findCards(cards, { text: "hc_post moe_combine roof ceiling", gpu: "gfx1201", kernel }).filter((h) => h.card.partScope).map((h) => h.bestObs?.lever);
    assert.equal(own(), -1, "without the name the two moe ceilings take both places");
    assert.equal(parts("toy_hc_post")[0], "toy_hc_post");
    assert.equal(parts("@Toy_HC_Post")[0], "toy_hc_post", "written as in the source");
    assert.deepEqual(parts("moe"), parts(), "a part is not a kernel's name: nothing is moved up for it");
    assert.equal(findCards(cards, { text: "", kernel: "toy_hc_post" })[0]?.bestObs?.lever, "toy_hc_post", "the name alone is enough");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
