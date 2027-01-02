// The commands that answer a kind of work without a model (config/capabilities.json, lib/capabilities.ts).
//
//   node --test test/capabilities.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { byHandHint, capabilities, capabilityFor } from "../lib/capabilities.ts";
import { HARNESS_ROOT } from "../lib/config.ts";
import { parseArgs } from "../scripts/launch.mjs";

test("every entry names a command that exists and says what it needs, costs, changes and does not do", () => {
  const ids = new Set<string>(), help = fs.readFileSync(path.join(HARNESS_ROOT, "scripts/launch.mjs"), "utf-8");
  for (const c of capabilities()) {
    assert.ok(!ids.has(c.id) && ids.add(c.id), `${c.id} once`);
    for (const k of ["command", "does", "input", "output", "cost", "changes", "limits", "fallback"] as const) assert.ok(c[k]?.trim(), `${c.id}: ${k}`);
    assert.ok(c.kinds.length && Array.isArray(c.needs) && Number.isInteger(c.version), c.id);
    for (const [, cmd, sub] of c.command.matchAll(/loom-pi (\w+)(?: ([a-z]+)\b)?/g)) {
      assert.equal(parseArgs([cmd]).cmd, cmd, `${c.id}: loom-pi ${cmd}`);
      if (sub) assert.ok(help.includes(`loom-pi ${cmd} ${sub}`) || help.includes(`| ${cmd} ${sub}`) || help.includes(`| ${sub}`), `${c.id}: loom-pi ${cmd} ${sub} is in the help`);
    }
    if (c.byHand) new RegExp(c.byHand);
  }
  const kinds = capabilities().flatMap((c) => c.kinds);
  assert.equal(new Set(kinds).size, kinds.length, "one command per kind");
  const adaptive = JSON.parse(fs.readFileSync(path.join(HARNESS_ROOT, "config/presets/adaptive.json"), "utf-8")).adaptive.deterministic.kinds;
  assert.deepEqual(kinds.filter((k) => !adaptive.includes(k)), [], "the router knows each kind");
});

test("a lane that reads compile reports by hand is told of the command once, and one that uses it is not", () => {
  const told = new Set<string>();
  const byHand = "loom-compile k.loom --target=amdgpu:gfx1201 --compile-report=details --compile-report-output=r.json && python3 -c 'import json; print(json.load(open(\"r.json\")))'";
  assert.equal(byHandHint("loom-compile k.loom --target=amdgpu:gfx1201 --output=k.hsaco", told), undefined);
  assert.equal(byHandHint("loom-pi kernel r.json --json | python3 -c 'target_resources'", told), undefined);
  assert.match(byHandHint(byHand, told)!, /^One command gives this: loom-pi kernel FILE/);
  assert.equal(byHandHint(byHand, told), undefined, "once in a session");
  assert.match(byHandHint("jq .entries.rows[0].target_resources r.json", new Set())!, /loom-pi kernel/);
  for (const no of ["loom-compile k.loom --compile-report-output=r.json 2>&1 | grep -i error", "python3 gen.py > k.loom && loom-compile k.loom --compile-report=details --compile-report-output=r.json"]) assert.equal(byHandHint(no, new Set()), undefined, "no report is read there");
});

test("a kind without a command has none", () => assert.equal(capabilityFor("mechanical-transform"), undefined));
