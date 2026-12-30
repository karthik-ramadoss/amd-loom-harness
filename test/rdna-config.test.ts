// rdnaAdmission config (lib/rdna/config.ts, lib/config.ts): absent means off, off and shadow are accepted and
// inherited through extends (child wins), enforce and unknown values are refused with a clear error.
//
//   node --test test/rdna-config.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig, resolveConfig } from "../lib/config.ts";
import { parseRdnaAdmission, rdnaConfigFor } from "../lib/rdna/config.ts";
import { tmp } from "./helpers.ts";

const write = (f: string, v: unknown) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(v));
};

test("rdnaAdmission defaults to off when absent and accepts off or shadow", () => {
  const ws = tmp("rdna-cfg-");
  write(path.join(ws, "loom-distro.json"), { workspace: "." });
  const def = loadConfig(ws);
  assert.deepEqual(def.rdnaAdmission, { mode: "off" });
  assert.deepEqual(rdnaConfigFor(def.stateDir), { mode: "off" });

  write(path.join(ws, "loom-distro.json"), { workspace: ".", rdnaAdmission: { mode: "shadow" } });
  const sh = loadConfig(ws);
  assert.deepEqual(sh.rdnaAdmission, { mode: "shadow" });
  assert.deepEqual(rdnaConfigFor(sh.stateDir), { mode: "shadow" });

  assert.deepEqual(parseRdnaAdmission(undefined), { mode: "off" });
  assert.deepEqual(parseRdnaAdmission({}), { mode: "off" });
  assert.deepEqual(parseRdnaAdmission({ mode: "off" }), { mode: "off" });
  assert.deepEqual(parseRdnaAdmission({ mode: "shadow" }), { mode: "shadow" });
});

test("rdnaAdmission is inherited through extends and child overrides parent", () => {
  const root = tmp("rdna-ext-");
  write(path.join(root, "loom-distro.json"), { rdnaAdmission: { mode: "shadow" } });
  write(path.join(root, "lanes", "alpha", "loom-distro.json"), { extends: "../../loom-distro.json", workspace: "." });
  write(path.join(root, "lanes", "beta", "loom-distro.json"), { extends: "../../loom-distro.json", workspace: ".", rdnaAdmission: { mode: "off" } });

  const alpha = loadConfig(path.join(root, "lanes", "alpha"));
  assert.deepEqual(alpha.rdnaAdmission, { mode: "shadow" });
  assert.deepEqual(rdnaConfigFor(alpha.stateDir), { mode: "shadow" });

  const beta = loadConfig(path.join(root, "lanes", "beta"));
  assert.deepEqual(beta.rdnaAdmission, { mode: "off" });
  assert.deepEqual(rdnaConfigFor(beta.stateDir), { mode: "off" });
});

test("rdnaAdmission refuses enforce and invalid values with a clear message", () => {
  const ws = tmp("rdna-enf-");
  assert.throws(() => parseRdnaAdmission({ mode: "enforce" }), /rdnaAdmission\.mode.*"enforce".*not.*(implemented|supported|exist)/i);
  assert.throws(() => resolveConfig({ rdnaAdmission: { mode: "enforce" } }, { cwd: ws }), /rdnaAdmission\.mode.*"enforce"/i);
  assert.throws(() => parseRdnaAdmission({ mode: "auto" }), /rdnaAdmission\.mode.*off.*shadow/i);
  assert.throws(() => parseRdnaAdmission("shadow" as unknown), /rdnaAdmission.*object/i);

  write(path.join(ws, "parent.json"), { rdnaAdmission: { mode: "enforce" } });
  write(path.join(ws, "loom-distro.json"), { extends: "./parent.json" });
  assert.throws(() => loadConfig(ws), /enforce/i);
});
