// Profiles (docs/profiles.md): the shipped ones, a user's own, what is refused, and which workloads a project can measure.
// Files in temp folders; nothing runs.
//
//   node --test test/intent.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { type Profile, formatProfile, listProfiles, loadProfile, maxLossPct, measurable, points, profilesCmd } from "../lib/intent.ts";
import { tmp } from "./helpers.ts";

const ROOT = path.join(import.meta.dirname, "..");
/** A user's profile folder with these files. */
function user(files: Record<string, object> = {}) {
  const dir = tmp("profiles-");
  for (const [n, v] of Object.entries(files)) fs.writeFileSync(path.join(dir, `${n}.json`), JSON.stringify({ name: n, version: 1, ...v }));
  return { root: ROOT, env: { LOOM_PROFILES_DIR: dir }, home: "/h" };
}

test("the shipped profiles: each valid, each with every workload either in a phase or protected, and with its own first concern", () => {
  const o = user();
  const first = Object.fromEntries(listProfiles(o).map((f) => [f.name, loadProfile(f.name, o).phases[0]]));
  assert.deepEqual(Object.keys(first), ["agentic", "balanced", "coding", "interactive", "long-context", "prefill", "roofline", "throughput"]);
  assert.deepEqual(first.prefill.workloads, ["read_short"]);
  assert.deepEqual(first["long-context"].workloads, ["read_long", "write_long"]);
  assert.equal(first.roofline.by, "limit");
  for (const f of listProfiles(o)) {
    const p = loadProfile(f.name, o);
    for (const id of Object.keys(p.workloads)) assert.notEqual(maxLossPct(p, id), null, `${f.name}: ${id} may not get slower unless somebody says so`);
    assert.deepEqual(p.phases.flatMap((x) => x.workloads).sort(), Object.keys(p.workloads).sort(), `${f.name}: no workload is forgotten`);
  }
});

test("a user's profile lies on what it extends and wins by name", () => {
  const o = user({
    mine: { extends: "coding", description: "d", workloads: { write_short: { sampling: "sampled" }, four_chats: null }, phases: [{ name: "all", workloads: ["write_short"] }], protect: { maxLossPct: 2, per: { read_long: 1 } }, mayRegress: ["first_word"] },
    prefill: { extends: "balanced", description: "my own" },
  });
  const p = loadProfile("mine", o);
  assert.deepEqual([p.workloads.write_short.sampling, p.workloads.write_short.metric, p.workloads.four_chats], ["sampled", "decode_tps", undefined]);
  // In no phase is not the same as free to get slower.
  assert.deepEqual(["write_short", "read_long", "first_word", "next_turn"].map((id) => maxLossPct(p, id)), [2, 1, null, 2]);
  assert.equal(loadProfile("prefill", o).description, "my own");
  assert.match(formatProfile(p), /first_word: [^\n]*\n[^\n]*may get slower/);
});

test("what is refused: unknown workloads, a workload in two phases, weights without their rule, fields a profile does not have", () => {
  const bad = (v: object) => {
    try {
      loadProfile("bad", user({ bad: { extends: "balanced", description: "d", ...v } }));
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  assert.match(bad({ phases: [{ name: "a", workloads: ["nope"] }] }), /phase a: no workload nope/);
  assert.match(bad({ phases: [{ name: "a", workloads: ["read_short"] }, { name: "b", workloads: ["read_short"] }] }), /phase b: read_short is in an earlier phase/);
  assert.match(bad({ phases: [{ name: "a", workloads: ["read_short"], weights: { read_short: 1 } }] }), /weights go with by/);
  assert.match(bad({ protect: { per: { read_short: 1 } }, mayRegress: ["read_short"] }), /read_short is in protect\.per and in mayRegress/);
  assert.match(bad({ workloads: { read_short: { context: [1] } } }), /prompt or context, not both/);
  assert.match(bad({ references: [{ workload: "read_short", value: 1, source: "s" }] }), /no workload read_short \(with a length/);
  // Nothing in a profile reaches money, models, permissions or checks.
  for (const k of ["budget", "maxUsd", "preset", "permissions", "tolerance", "skipGates"]) assert.match(bad({ [k]: 1 }), /profile bad/, k);
  assert.equal(bad({}), "");
});

test("a project's numbers: each length by itself; what has no number, or whose command is missing, is said and never replaced", () => {
  const p = loadProfile("prefill", user());
  const cfg = resolveConfig(
    {
      commands: { perf: "perf {pkg}", perfFocus: { c4: "perf {pkg} --c4" } },
      measure: { guards: [{ name: "long", command: "perf {pkg} --long", metrics: ["pf128k_tps"] }] },
      intent: {
        measure: {
          "read_short@4096": { by: "perf", metric: "pf4k_tps" },
          read_long: { by: "guard:long", metric: "pf128k_tps" },
          "read_long@131072": { by: "guard:long", metric: "pf128k_tps" },
          "write_long@131072": { by: "guard:long", metric: "dec128k_tps" },
          "write_short@4096": { by: "focus:dec", metric: "dec_tps" },
          four_chats: { by: "focus:c4", metric: "c4_tps" },
        },
      },
    },
    { cwd: "/" },
  );
  const at = Object.fromEntries(measurable(p, cfg).map((x) => [x.id, x]));
  assert.deepEqual(points(p, "read_short").map((x) => x.id), ["read_short@4096", "read_short@16384", "read_short@32768"]);
  assert.deepEqual(at["read_short@4096"].measure, { by: "perf", metric: "pf4k_tps" });
  assert.match(at["read_short@16384"].missing!, /^no intent\.measure\.read_short@16384$/, "the 4K number does not stand in for 16K");
  assert.match(at["read_long@65536"].missing!, /names one number for 3 lengths/);
  assert.ok(at["read_long@131072"].measure);
  assert.match(at["write_long@131072"].missing!, /guard long does not report dec128k_tps/);
  assert.match(at["write_short@4096"].missing!, /says focus:dec, which this project does not have/);
  assert.ok(at["four_chats@4096"].measure, "one length: the workload's name is enough");
});

test("loom-pi profiles: list, show in a project, validate with a broken file", () => {
  const o = user({ broken: { description: "d", workloads: {}, phases: [] } });
  const out: string[] = [];
  const run = (args: string[], cfg?: any) => ((out.length = 0), profilesCmd(args, { ...o, cfg, out: (s) => out.push(s) }));
  assert.equal(run(["list"]), 1);
  assert.match(out.join("\n"), /^FAIL {2}profile broken phases/m);
  assert.equal(run(["validate", "coding"]), 0);
  assert.equal(run(["validate", "nope"]), 1);
  const cfg = resolveConfig({ commands: { perf: "x" }, intent: { profile: "prefill", measure: { "read_short@4096": { by: "perf", metric: "pf4k_tps" } } } }, { cwd: "/" });
  assert.equal(run(["show"], cfg), 0);
  assert.match(out[0], /^prefill v1: .*[\s\S]*read_short@4096: perf pf4k_tps\n\s+read_short@16384: not measurable here/);
  assert.throws(() => run(["show"]), /names none: intent\.profile/);
  assert.throws(() => run(["show", "nope"]), /no profile nope: loom-pi profiles list/);
});
