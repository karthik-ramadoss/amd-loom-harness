// Synthetic offline tests for T5 Replay cases (`loom.replay.case.v1`).
// Uses strictly invented data only (no real projects, hosts, or private records).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { CHANGES_FORMAT_VERSION, type ChangesFile, modelWorkload } from "../lib/discover/changes.ts";
import { LESSONS_FORMAT_VERSION, type LessonsStore } from "../lib/discover/lessons.ts";
import { MODEL_FORMAT_VERSION, type ExecutionModel, type Quantity, parseTable } from "../lib/discover/model.ts";
import { EXPERIMENTS_FORMAT_VERSION, type ExperimentsFile } from "../lib/discover/plan.ts";
import {
  REPLAY_CASE_FORMAT,
  type DiscoverAssignCase,
  type DiscoverPlanCase,
  type KnowFindCase,
  canonicalJson,
  diffReplayResults,
  formatReplaySuite,
  freezeDiscoverAssignCase,
  freezeDiscoverPlanCase,
  freezeKnowFindCase,
  runReplayCase,
  runReplaySuite,
  validateReplayCase,
} from "../lib/replay-cases.ts";
import { tmp } from "./helpers.ts";

const CLI = path.resolve(import.meta.dirname, "..", "scripts", "launch.mjs");
const q = (value: number | null, unit: string, level: Quantity["level"] = "measured"): Quantity => ({
  value, unit, level, source: "syn",
});

function synKnowCase(): KnowFindCase {
  return {
    format: REPLAY_CASE_FORMAT,
    id: "syn-know-closed-door",
    kind: "know_find",
    frozenAt: "2026-06-15T12:00:00Z",
    question: { text: "LDS staging ffn_gemv", kernel: "ffn_gemv" },
    snapshot: {
      workspaces: [
        {
          name: "proj-alpha",
          experiments: [
            {
              kind: "lever",
              ts: "2026-06-10T10:00:00Z",
              lever: "ffn_gemv_lds_stage",
              outcome: "rejected",
              family: ["ffn_gemv"],
              reason: "LDS staging added barrier overhead: -4.2% (disproof: bandwidth bound at 96% roof)",
              roofPct: 96,
            },
            {
              kind: "note",
              noteKind: "ceiling",
              ts: "2026-06-11T08:00:00Z",
              target: "ffn_gemv",
              ceilingPct: 96,
              text: "ffn_gemv hits 96% HBM roof; closed for local tuning",
            },
          ],
          closedDoors: [
            {
              ts: "2026-06-12T09:00:00Z",
              lever: "ffn_gemv_lds_stage",
              kernels: ["ffn_gemv"],
              result: "rejected: LDS staging slows ffn_gemv (-4.2%), bandwidth bound",
              outcome: "rejected",
            },
          ],
        },
      ],
    },
    actual: { outcome: "avoided", summary: "skipped repeating LDS staging after checking prior door" },
    expectFrom: "what-happened",
    expect: { minHits: 1, mustInclude: ["gemv"], expectClosed: true },
  };
}

function synAssignFixtures(): {
  model: ExecutionModel;
  tableCsv: string;
  changes: ChangesFile;
  lessons: LessonsStore;
} {
  const tableCsv = [
    "rows,accepted,text,gemv_a,attn_b",
    "2,2,p1,700,300",
    "2,2,p1,700,300",
  ].join("\n");
  const model: ExecutionModel = {
    format: MODEL_FORMAT_VERSION,
    project: "proj-syn",
    package: { name: "proj-syn-pkg", hash: "deadbee" },
    workload: { name: "syn-w1", chats: 1, promptLengths: [1024], draftDepth: 2, sampling: "greedy" },
    anchor: { stepTime: { ...q(1000, "us"), runs: 3 }, tokensPerStep: { ...q(2, "tok/step"), runs: 3 } },
    attribution: { profiledStepTime: q(1000, "us"), overhead: { explained: q(0, "us"), unexplained: q(0, "us") } },
    devices: [
      {
        id: "dev0",
        kind: "gpu",
        exclusive: true,
        capacities: {
          memory: { total: q(1024, "MiB", "proved"), used: q(512, "MiB"), reserve: q(64, "MiB", "proved") },
          bandwidth: { theoretical: q(500, "GB/s", "proved"), bestMeasured: q(400, "GB/s") },
        },
      },
    ],
    nodes: [
      {
        id: "gemv_a", device: "dev0", group: "ffn", layer: 0,
        time: { column: "gemv_a", unit: "us", level: "measured", source: "trace" },
        floor: { ...q(200, "us", "proved"), reason: "bw floor" },
        bytes: q(80_000_000, "B"), ops: q(1e9, "ops", "estimated"), hidden: false,
      },
      {
        id: "attn_b", device: "dev0", group: "attn", layer: 0,
        time: { column: "attn_b", unit: "us", level: "measured", source: "trace" },
        floor: { ...q(280, "us", "proved"), reason: "near floor" },
        bytes: q(110_000_000, "B"), ops: q(5e8, "ops", "estimated"), hidden: false,
      },
    ],
    edges: [{ from: "gemv_a", to: "attn_b", kind: "data", source: "syn" }],
    residents: [],
    assumptions: [],
  };
  const table = parseTable(tableCsv);
  const changes: ChangesFile = {
    format: CHANGES_FORMAT_VERSION,
    workload: modelWorkload(model, table),
    changes: [],
  };
  const lessons: LessonsStore = {
    format: LESSONS_FORMAT_VERSION,
    project: "proj-syn",
    lessons: [
      {
        id: "l-ffn-pack",
        project: "proj-syn",
        source: "syn-1",
        class: "conditional",
        measured_on: "dev0",
        was: { kind: "reads", text: "assumed ffn reads each weight twice" },
        now: "weight packing cut ffn reads by 30%",
        holds_if: ["batch <= 4"],
        concerns: ["ffn", "bytes"],
      },
    ],
    closed: [],
  };
  return { model, tableCsv, changes, lessons };
}

function synAssignCase(): DiscoverAssignCase {
  const fx = synAssignFixtures();
  return {
    format: REPLAY_CASE_FORMAT,
    id: "syn-assign-ffn-sheet",
    kind: "discover_assign",
    frozenAt: "2026-06-15T12:00:00Z",
    question: { target: 25 },
    snapshot: fx,
    actual: { outcome: "kept", summary: "ffn redesign delivered +22%" },
    expectFrom: "what-happened",
    expect: { minSheets: 1, mustIncludeSheets: ["gemv_a"], mustSkip: [{ part: "attn_b", kind: "excluded-by-limit" }] },
  };
}

function synPlanCase(): DiscoverPlanCase {
  const experiments: ExperimentsFile = {
    format: EXPERIMENTS_FORMAT_VERSION,
    workload: "syn-w1",
    experiments: [
      {
        id: "exp-fast-win",
        seconds: 60,
        includesLoss: true,
        decision: "keep fused ffn epilogue",
        forecast: { lo: 0.4, mid: 0.9, hi: 1.3 },
        limits: { drop: 0.15, go: 0.5 },
        sets: ["set-a"],
        class: "predicted",
        mechanism: "known",
      },
      {
        id: "exp-new-mech",
        seconds: 90,
        includesLoss: true,
        decision: "test speculative skip",
        forecast: { lo: 0.1, mid: 0.5, hi: 1.1 },
        limits: { drop: 0.15, go: 0.5 },
        sets: ["set-b"],
        class: "predicted",
        mechanism: "new",
      },
      {
        id: "exp-below-drop",
        seconds: 40,
        includesLoss: true,
        decision: "tiny unroll tweak",
        forecast: { lo: 0.01, mid: 0.04, hi: 0.10 },
        limits: { drop: 0.15, go: 0.5 },
        sets: ["set-c"],
        class: "predicted",
        mechanism: "known",
      },
    ],
  };
  return {
    format: REPLAY_CASE_FORMAT,
    id: "syn-plan-order",
    kind: "discover_plan",
    frozenAt: "2026-06-15T12:00:00Z",
    question: { budget: 300, seed: 17, explore: 0.35 },
    snapshot: { experiments },
    actual: { outcome: "kept", summary: "exp-fast-win landed +0.85 ms" },
    expectFrom: "what-happened",
    expect: { minRun: 2, mustRun: ["exp-fast-win", "exp-new-mech"], mustExplore: ["exp-new-mech"], mustWait: ["exp-below-drop"] },
  };
}

test("all three replay kinds run offline with byte-identical determinism across repeats", () => {
  const cases = [synKnowCase(), synAssignCase(), synPlanCase()];
  const r1 = runReplaySuite(cases, { repeat: 3 });
  const origNow = Date.now;
  Date.now = () => origNow() + 10 * 365 * 86400_000;
  let r2;
  try {
    r2 = runReplaySuite(cases, { repeat: 2 });
  } finally {
    Date.now = origNow;
  }

  assert.equal(r1.ok, true);
  assert.equal(r1.total, 3);
  assert.equal(r1.passed, 3);
  assert.equal(r1.refused, 0);
  assert.equal(r1.nondeterministic, 0);

  for (let i = 0; i < cases.length; i++) {
    assert.equal(r1.cases[i].status, "pass");
    assert.equal(r1.cases[i].deterministic, true);
    assert.equal(r1.cases[i].answerHash, r2.cases[i].answerHash);
    assert.equal(canonicalJson(r1.cases[i].answer), canonicalJson(r2.cases[i].answer));
  }
  assert.match(formatReplaySuite(r1), /3 case\(s\) — 3 pass, 0 fail, 0 refused, 0 nondeterministic/);
});

test("incomplete or leaking snapshots are strictly refused without running", () => {
  const knowBase = synKnowCase();
  const assignBase = synAssignCase();
  const planBase = synPlanCase();

  const badCases: Array<[string, unknown, RegExp]> = [
    ["wrong format", { ...knowBase, format: "wrong.v0" }, /expected format/],
    ["missing actual", { ...knowBase, actual: undefined }, /missing actual/],
    ["bad frozenAt", { ...knowBase, frozenAt: "not-a-date" }, /frozenAt/],
    ["external path key", { ...knowBase, snapshot: { ...knowBase.snapshot, path: "/etc/passwd" } }, /external file\/path/],
    ["empty know snapshot", { ...knowBase, snapshot: { workspaces: [{ name: "empty-ws", experiments: [] }] } }, /0 records/],
    [
      "post-cutoff timestamp leak",
      {
        ...knowBase,
        snapshot: {
          workspaces: [{ name: "leak-ws", experiments: [{ kind: "lever", ts: "2026-06-15T12:00:00Z", lever: "future", outcome: "kept", reason: "leak" }] }],
        },
      },
      /post-cutoff leak/,
    ],
    ["assign missing lessons", { ...assignBase, snapshot: { ...assignBase.snapshot, lessons: undefined } }, /snapshot\.lessons/],
    ["assign missing tableCsv", { ...assignBase, snapshot: { ...assignBase.snapshot, tableCsv: "" } }, /snapshot\.tableCsv/],
    [
      "assign missing changes array",
      { ...assignBase, snapshot: { ...assignBase.snapshot, changes: { format: CHANGES_FORMAT_VERSION, workload: assignBase.snapshot.changes.workload } } },
      /changes\.changes must be an array/,
    ],
    [
      "assign broken model column",
      { ...assignBase, snapshot: { ...assignBase.snapshot, tableCsv: "rows,accepted,text,only_one\n2,2,p1,500" } },
      /snapshot\.model/,
    ],
    [
      "assign workload mismatch",
      {
        ...assignBase,
        snapshot: {
          ...assignBase.snapshot,
          changes: { ...assignBase.snapshot.changes, workload: { ...assignBase.snapshot.changes.workload, chats: 99 } },
        },
      },
      /workload/,
    ],
    ["plan missing seed", { ...planBase, question: { budget: 300 } }, /question\.seed/],
    [
      "plan empty experiments",
      { ...planBase, snapshot: { experiments: { format: EXPERIMENTS_FORMAT_VERSION, workload: "syn-w1", experiments: [] } } },
      /non-empty array/,
    ],
    [
      "plan invalid forecast lo > mid",
      {
        ...planBase,
        snapshot: {
          experiments: {
            ...planBase.snapshot.experiments,
            experiments: [{ ...planBase.snapshot.experiments.experiments[0], forecast: { lo: 2.0, mid: 1.0, hi: 3.0 } }],
          },
        },
      },
      /lo <= mid <= hi/,
    ],
  ];

  for (const [label, raw, pattern] of badCases) {
    const v = validateReplayCase(raw);
    assert.equal(v.ok, false, `${label}: expected validation failure`);
    assert.match(v.errors.join("\n"), pattern, `${label}: expected error matching ${pattern}`);
    const res = runReplayCase(raw);
    assert.equal(res.status, "refused", `${label}: expected refused status`);
    assert.equal(res.answer, undefined, `${label}: refused case must not produce an answer`);
  }
});

test("suite refuses duplicate ids and invalid JSON files", () => {
  const dir = tmp();
  const c = synPlanCase();
  fs.writeFileSync(path.join(dir, "01-a.json"), JSON.stringify(c));
  fs.writeFileSync(path.join(dir, "02-dup.json"), JSON.stringify(c));
  fs.writeFileSync(path.join(dir, "03-bad.json"), "{broken json");

  const res = runReplaySuite(dir, { repeat: 2 });
  assert.equal(res.ok, false);
  assert.equal(res.total, 3);
  assert.equal(res.passed, 1);
  assert.equal(res.refused, 2);
  assert.match(res.cases[1].errors.join("\n"), /duplicate case id/);
  assert.match(res.cases[2].errors.join("\n"), /invalid JSON/);
});

test("baseline diff detects unchanged, changed, added, and removed cases", () => {
  const c1 = synKnowCase();
  const c2 = synPlanCase();
  const c3 = synAssignCase();
  const base = runReplaySuite([c1, c2], { repeat: 1 });
  const c2Mod: DiscoverPlanCase = { ...c2, question: { ...c2.question, budget: 60 } };
  const cur = runReplaySuite([c1, c2Mod, c3], { repeat: 1, baseline: base });

  const byId = new Map((cur.diff ?? []).map((d) => [d.id, d.status]));
  assert.equal(byId.get(c1.id), "unchanged");
  assert.equal(byId.get(c2.id), "changed");
  assert.equal(byId.get(c3.id), "added");

  const removedDiff = diffReplayResults(runReplaySuite([c1], { repeat: 1 }), base);
  assert.equal(removedDiff.find((d) => d.id === c2.id)?.status, "removed");
});

test("freezers cut off post-frozenAt records, redact secrets, and survive deleting source files", () => {
  const dir = tmp();
  const ws = path.join(dir, "ws-syn");
  fs.mkdirSync(path.join(ws, ".loom-distro"), { recursive: true });
  const secretKey = "sk-testsecretvalue0123456789abcdef";
  fs.writeFileSync(
    path.join(ws, ".loom-distro", "experiments.jsonl"),
    [
      JSON.stringify({
        kind: "lever",
        ts: "2026-06-01T10:00:00Z",
        lever: "attn_tiling",
        outcome: "rejected",
        reason: `tiling regressed -3% (leaked token ${secretKey})`,
      }),
      JSON.stringify({
        kind: "lever",
        ts: "2026-06-20T10:00:00Z",
        lever: "future_lever_after_cutoff",
        outcome: "kept",
        reason: "must never appear in frozen snapshot",
      }),
    ].join("\n") + "\n",
  );

  const frozenKnow = freezeKnowFindCase({
    id: "frozen-know-1",
    frozenAt: "2026-06-10T00:00:00Z",
    roots: [dir],
    question: { text: "attn_tiling" },
    actual: { outcome: "rejected", summary: "skipped tiling" },
  });
  const jsonText = JSON.stringify(frozenKnow);
  assert.ok(!jsonText.includes("future_lever_after_cutoff"), "post-cutoff record must be excluded");
  assert.ok(!jsonText.includes(secretKey), "secret must be redacted");

  const fx = synAssignFixtures();
  const mFile = path.join(dir, "model.json");
  const tFile = path.join(dir, "table.csv");
  const cFile = path.join(dir, "changes.json");
  const lFile = path.join(dir, "lessons.json");
  const eFile = path.join(dir, "experiments.json");
  fs.writeFileSync(mFile, JSON.stringify(fx.model));
  fs.writeFileSync(tFile, fx.tableCsv);
  fs.writeFileSync(cFile, JSON.stringify(fx.changes));
  fs.writeFileSync(lFile, JSON.stringify(fx.lessons));
  fs.writeFileSync(eFile, JSON.stringify(synPlanCase().snapshot.experiments));

  const frozenAssign = freezeDiscoverAssignCase({
    id: "frozen-assign-1",
    frozenAt: "2026-06-10T00:00:00Z",
    modelPath: mFile,
    tablePath: tFile,
    changesPath: cFile,
    lessonsPaths: lFile,
    question: { target: 25 },
    actual: { outcome: "kept", summary: "ffn win" },
  });
  const frozenPlan = freezeDiscoverPlanCase({
    id: "frozen-plan-1",
    frozenAt: "2026-06-10T00:00:00Z",
    experimentsPath: eFile,
    lessonsPaths: lFile,
    question: { budget: 300, seed: 7 },
    actual: { outcome: "kept", summary: "fast win ran first" },
  });

  // Delete all source files: frozen cases must still run completely offline.
  fs.rmSync(dir, { recursive: true, force: true });
  const res = runReplaySuite([frozenKnow, frozenAssign, frozenPlan], { repeat: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.passed, 3);
});

test("CLI replay check, run (--save/--baseline), and refusal exit code", () => {
  const dir = tmp();
  const casesDir = path.join(dir, "cases");
  fs.mkdirSync(casesDir, { recursive: true });
  fs.writeFileSync(path.join(casesDir, "01-know.json"), JSON.stringify(synKnowCase()));
  fs.writeFileSync(path.join(casesDir, "02-assign.json"), JSON.stringify(synAssignCase()));
  fs.writeFileSync(path.join(casesDir, "03-plan.json"), JSON.stringify(synPlanCase()));

  const chkOut = execFileSync("node", [CLI, "replay", "check", casesDir, "--json"], { encoding: "utf-8" });
  const chk = JSON.parse(chkOut);
  assert.equal(chk.ok, true);
  assert.equal(chk.passed, 3);

  const baseFile = path.join(dir, "baseline.json");
  const runOut = execFileSync("node", [CLI, "replay", "run", casesDir, "--repeat", "2", "--save", baseFile, "--json"], { encoding: "utf-8" });
  const r1 = JSON.parse(runOut);
  assert.equal(r1.ok, true);
  assert.equal(r1.passed, 3);

  const diffOut = execFileSync("node", [CLI, "replay", "run", casesDir, "--repeat", "2", "--baseline", baseFile, "--json"], { encoding: "utf-8" });
  const r2 = JSON.parse(diffOut);
  assert.equal(r2.ok, true);
  assert.ok(r2.diff.every((d: { status: string }) => d.status === "unchanged"));

  // Add an incomplete case and verify exit code 1 with status "refused".
  fs.writeFileSync(path.join(casesDir, "04-hole.json"), JSON.stringify({ ...synPlanCase(), id: "bad-hole", question: { budget: 100 } }));
  let exitCode = 0;
  let stdout = "";
  try {
    execFileSync("node", [CLI, "replay", "run", casesDir, "--json"], { encoding: "utf-8" });
  } catch (e: unknown) {
    const err = e as { status?: number; stdout?: string };
    exitCode = err.status ?? 0;
    stdout = err.stdout ?? "";
  }
  assert.equal(exitCode, 1);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.refused, 1);

  // CLI freeze plan -> check -> run roundtrip.
  const eFile = path.join(dir, "exp.json");
  const outFrozen = path.join(dir, "frozen-plan.json");
  fs.writeFileSync(eFile, JSON.stringify(synPlanCase().snapshot.experiments));
  const frOut = execFileSync(
    "node",
    [
      CLI, "replay", "freeze", "plan",
      "--id", "cli-frozen-plan",
      "--frozen-at", "2026-06-15T12:00:00Z",
      "--experiments", eFile,
      "--budget", "300",
      "--seed", "17",
      "--outcome", "kept",
      "--summary", "cli freeze roundtrip",
      "--out", outFrozen,
      "--json",
    ],
    { encoding: "utf-8" },
  );
  assert.equal(JSON.parse(frOut).id, "cli-frozen-plan");
  const singleOut = execFileSync("node", [CLI, "replay", "run", outFrozen, "--repeat", "2", "--json"], { encoding: "utf-8" });
  const single = JSON.parse(singleOut);
  assert.equal(single.ok, true);
  assert.equal(single.passed, 1);
});

test("FIX_T5: late lesson is refused by checker and dropped with count on freeze", () => {
  const base = synAssignCase();
  const lateAssign: DiscoverAssignCase = {
    ...base,
    snapshot: {
      ...base.snapshot,
      lessons: {
        ...base.snapshot.lessons,
        lessons: [
          { ...base.snapshot.lessons.lessons[0], measured_on: "dev0 (2026-06-16)" },
        ],
      },
    },
  };
  const v = validateReplayCase(lateAssign);
  assert.equal(v.ok, false, "late lesson must be refused");
  assert.match(v.errors.join("\n"), /snapshot\.lessons\.lessons\[0\]\.measured_on/);

  const dir = tmp();
  const mFile = path.join(dir, "model.json");
  const tFile = path.join(dir, "table.csv");
  const cFile = path.join(dir, "changes.json");
  const lFile = path.join(dir, "lessons.json");
  fs.writeFileSync(mFile, JSON.stringify(lateAssign.snapshot.model));
  fs.writeFileSync(tFile, lateAssign.snapshot.tableCsv);
  fs.writeFileSync(cFile, JSON.stringify(lateAssign.snapshot.changes));
  fs.writeFileSync(lFile, JSON.stringify(lateAssign.snapshot.lessons));
  let stats: { lateLessons?: number; undatedFiles?: string[] } | undefined;
  const frozen = freezeDiscoverAssignCase({
    id: "frozen-drop-late-lesson",
    frozenAt: "2026-06-15T12:00:00Z",
    modelPath: mFile,
    tablePath: tFile,
    changesPath: cFile,
    lessonsPaths: lFile,
    question: { target: 25 },
    actual: { outcome: "kept", summary: "ok" },
    onStats: (s: { lateLessons: number; undatedFiles: string[] }) => { stats = s; },
  } as Parameters<typeof freezeDiscoverAssignCase>[0]);
  assert.equal(frozen.snapshot.lessons.lessons.length, 0);
  assert.equal(stats?.lateLessons, 1);
  assert.ok(Array.isArray((frozen as { undated?: string[] }).undated) && (frozen as { undated?: string[] }).undated!.includes("model"));
});

test("FIX_T5: late date inside arbitrary snapshot text is refused; same-day date without time is allowed", () => {
  const base = synPlanCase();
  const sameDayOk: DiscoverPlanCase = {
    ...base,
    snapshot: {
      experiments: {
        ...base.snapshot.experiments,
        experiments: [
          { ...base.snapshot.experiments.experiments[0], decision: "note from 2026-06-15 before cutoff" },
        ],
      },
    },
  };
  assert.equal(validateReplayCase(sameDayOk).ok, true, "same-day date without time must not be treated as late");

  const lateTimeSameDay: DiscoverPlanCase = {
    ...base,
    snapshot: {
      experiments: {
        ...base.snapshot.experiments,
        experiments: [
          { ...base.snapshot.experiments.experiments[0], decision: "confirmed 2026-06-15 14:00Z after cutoff" },
        ],
      },
    },
  };
  const v1 = validateReplayCase(lateTimeSameDay);
  assert.equal(v1.ok, false, "later timestamp on same day must be refused");
  assert.match(v1.errors.join("\n"), /snapshot\.experiments\.experiments\[0\]\.decision/);

  const lateShortMd: DiscoverPlanCase = {
    ...base,
    snapshot: {
      experiments: {
        ...base.snapshot.experiments,
        experiments: [
          { ...base.snapshot.experiments.experiments[0], decision: "rechecked on 06-16" },
        ],
      },
    },
  };
  const v2 = validateReplayCase(lateShortMd);
  assert.equal(v2.ok, false, "later MM-DD date in text must be refused");
  assert.match(v2.errors.join("\n"), /snapshot\.experiments\.experiments\[0\]\.decision/);
});

test("FIX_T5: planned future date requires explicit allowLater with where and why", () => {
  const base = synPlanCase();
  const withLease: DiscoverPlanCase = {
    ...base,
    frozenAt: "2026-12-30T09:00:00Z",
    snapshot: {
      experiments: {
        ...base.snapshot.experiments,
        experiments: [
          { ...base.snapshot.experiments.experiments[0], decision: "run before lease ends 01-05" },
        ],
      },
    },
  };
  const vBlocked = validateReplayCase(withLease);
  assert.equal(vBlocked.ok, false, "unmarked future plan date must be refused");
  assert.match(vBlocked.errors.join("\n"), /snapshot\.experiments\.experiments\[0\]\.decision/);

  const withAllow = {
    ...withLease,
    allowLater: [{ where: "snapshot.experiments.experiments[0].decision", why: "lease end date, not a post-cutoff fact" }],
  };
  const vOk = validateReplayCase(withAllow);
  assert.equal(vOk.ok, true, `expected allowed later date to pass, got: ${vOk.errors.join("; ")}`);
});

test("FIX_T5: undated know_find row is refused by checker and dropped with count on freeze", () => {
  const base = synKnowCase();
  const undated: KnowFindCase = {
    ...base,
    snapshot: {
      workspaces: [
        {
          name: "proj-alpha",
          experiments: [
            { kind: "lever", lever: "no_ts_lever", outcome: "rejected", reason: "missing ts field" },
          ],
        },
      ],
    },
  };
  const v = validateReplayCase(undated);
  assert.equal(v.ok, false, "row without ts must be refused");
  assert.match(v.errors.join("\n"), /missing ts/i);

  const dir = tmp();
  const ws = path.join(dir, "ws-syn");
  fs.mkdirSync(path.join(ws, ".loom-distro"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".loom-distro", "experiments.jsonl"),
    [
      JSON.stringify({ kind: "lever", ts: "2026-06-01T10:00:00Z", lever: "good_row", outcome: "rejected", reason: "dated" }),
      JSON.stringify({ kind: "lever", lever: "undated_row", outcome: "rejected", reason: "no ts" }),
      JSON.stringify({ kind: "lever", ts: "2026-06-20T10:00:00Z", lever: "late_row", outcome: "kept", reason: "late" }),
    ].join("\n") + "\n",
  );
  let stats: { undatedRows?: number; lateRows?: number } | undefined;
  const frozen = freezeKnowFindCase({
    id: "frozen-undated-drop",
    frozenAt: "2026-06-10T00:00:00Z",
    roots: [dir],
    question: { text: "good_row" },
    actual: { outcome: "avoided", summary: "ok" },
    onStats: (s: { undatedRows: number; lateRows: number }) => { stats = s; },
  } as Parameters<typeof freezeKnowFindCase>[0]);
  assert.equal(frozen.snapshot.workspaces[0].experiments?.length, 1);
  assert.equal(stats?.undatedRows, 1);
  assert.equal(stats?.lateRows, 1);
});

test("FIX_T5: expectFrom separates what-happened vs tool-answer in suite counts and formatted output", () => {
  const c1 = { ...synKnowCase(), expectFrom: "what-happened" as const };
  const c2 = { ...synPlanCase(), expectFrom: "tool-answer" as const };
  const res = runReplaySuite([c1, c2], { repeat: 1 }) as ReturnType<typeof runReplaySuite> & {
    byExpectFrom?: {
      whatHappened: { total: number; passed: number; failed: number };
      toolAnswer: { total: number; passed: number; failed: number };
    };
  };
  assert.deepEqual(res.byExpectFrom?.whatHappened, { total: 1, passed: 1, failed: 0 });
  assert.deepEqual(res.byExpectFrom?.toolAnswer, { total: 1, passed: 1, failed: 0 });
  const text = formatReplaySuite(res);
  assert.match(text, /1 of 1 against what happened/);
  assert.match(text, /1 of 1 unchanged/);

  // A case with expect but missing expectFrom must be refused.
  const noTag = { ...synPlanCase() };
  delete (noTag as { expectFrom?: string }).expectFrom;
  assert.equal(validateReplayCase(noTag).ok, false, "expect without expectFrom must be refused");
});
