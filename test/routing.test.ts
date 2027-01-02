// Routing (lib/routing/, docs/routing.md): the registry and its overlays, the role catalog, presets, resolution with its
// layers and coverage, escalation levels, unavailable CLIs, fallbacks and their limits, slots, and the launcher's routed
// plan. A fake probe stands in for the machine: no CLI, no model, no network.
//
//   node --test test/routing.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { presetsCmd, schemaText } from "../lib/routing/cli.ts";
import { checkPreset, listPresets, loadPreset, loadRegistry, loadRoles, overlay } from "../lib/routing/load.ts";
import { type Probe, RouteError, parseRoleModel, pickEffort, resolveAll, resolveRoute, routingContext } from "../lib/routing/resolve.ts";
import { parseArgs, plan } from "../scripts/launch.mjs";
import { tmp } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

/** A machine with these CLIs on PATH, pi's models, and Codex profiles. */
function probe(o: { bins?: string[]; pi?: Array<{ provider: string; id: string }>; profiles?: string[] } = {}): Probe {
  const bins = o.bins ?? ["pi", "claude", "agy", "agy-xhigh", "codex"];
  return {
    which: (b) => (bins.includes(b) ? `/usr/bin/${b}` : undefined),
    piModels: () => o.pi ?? [{ provider: "gw", id: "example-worker" }, { provider: "gw", id: "example-strategist" }, { provider: "gw", id: "gpt-6.3-astra" }],
    exists: (f) => (o.profiles ?? ["gateway"]).some((p) => f === `/h/.codex/${p}.config.toml`),
    codexHome: "/h/.codex",
  };
}

/** A user config folder: its registry overlay and presets. */
function userDir(o: { overlay?: unknown; presets?: Record<string, unknown> } = {}) {
  const x = tmp("rt-xdg-");
  fs.mkdirSync(path.join(x, "loom-harness", "presets"), { recursive: true });
  if (o.overlay) fs.writeFileSync(path.join(x, "loom-harness", "models.json"), JSON.stringify(o.overlay));
  for (const [n, p] of Object.entries(o.presets ?? {})) fs.writeFileSync(path.join(x, "loom-harness", "presets", `${n}.json`), JSON.stringify(p));
  return { XDG_CONFIG_HOME: x };
}

/** A machine's overlay: it binds the two models the shipped registry names by their part only. */
const bind = (id: string, tier: string) => ({ name: id, provider: "example", tier, prefer: ["agy"], backends: { agy: { model: `${id}-xhigh`, efforts: ["xhigh"], effortFlag: false, bin: "agy-xhigh" }, pi: { model: id, efforts: ["xhigh"] } } });
const MACHINE = { models: { worker: bind("example-worker", "economy"), strategist: bind("example-strategist", "standard"), astra: { backends: { codex: { args: ["--profile", "gateway"] } } } } };

function ctxOf(o: { preset?: string; env?: Record<string, string>; project?: any; runtime?: any; probe?: Probe } = {}) {
  const env = o.env ?? userDir({ overlay: MACHINE });
  return routingContext({ root: ROOT, project: o.project, runtime: { preset: o.preset ?? "lite", ...(o.runtime ?? {}) }, env, home: "/h", probe: o.probe ?? probe() })!;
}

test("the shipped registry, roles and presets are valid, and the published schema is the code's", () => {
  const env = userDir();
  const { registry } = loadRegistry({ root: ROOT, env, home: "/h" });
  const roles = loadRoles({ root: ROOT });
  assert.deepEqual(Object.keys(registry.models).sort(), ["astra", "opus", "strategist", "worker"]);
  for (const name of ["lite", "balanced", "premium"]) assert.deepEqual(checkPreset(loadPreset(name, { root: ROOT, env, home: "/h" }), registry, roles), { errors: [], warnings: [] }, name);
  assert.ok(fs.readFileSync(path.join(ROOT, "config", "routing.schema.json"), "utf-8") === schemaText(), "config/routing.schema.json is stale: loom-pi presets schema --write");
  const out: string[] = [];
  assert.equal(presetsCmd(["validate"], { root: ROOT, env: userDir({ overlay: MACHINE }), home: "/h", out: (s) => out.push(s) }), 0, out.join("\n"));
});

test("the presets route every role as the tables in the design say", () => {
  const lite = Object.fromEntries(resolveAll(ctxOf({ preset: "lite" })).map((r) => [r.role, r.route!.model]));
  assert.equal(Object.values(lite).filter((m) => m === "worker").length, 16);
  assert.deepEqual([lite.overseer, lite["kernel-implementation"], lite["lean-spec-design"], lite.records], ["strategist", "worker", "strategist", "worker"]);
  const premium = Object.fromEntries(resolveAll(ctxOf({ preset: "premium" })).map((r) => [r.role, `${r.route!.model}@${r.route!.backend}`]));
  assert.deepEqual([premium.overseer, premium["independent-research"], premium["kernel-implementation-complex"], premium["assumption-review"], premium.profiling], ["astra@codex", "opus@claude", "opus@claude", "opus@claude", "strategist@agy"]);
  const r = resolveRoute(ctxOf({ preset: "premium" }), { role: "overseer", slot: "pane:overseer" });
  assert.deepEqual([r.cliModel, r.bin, r.args, r.effort, r.effortPassed, r.chain], ["gpt-6.3-astra", "codex", ["--profile", "gateway"], "xhigh", true, ["astra", "opus"]]);
  const h = resolveRoute(ctxOf(), { role: "records" });
  assert.deepEqual([h.cliModel, h.bin, h.effort, h.effortPassed], ["example-worker-xhigh", "agy-xhigh", "xhigh", false], "agy's effort is in the identifier");
});

test("balanced: the strategist oversees, the worker executes, Astra and Opus are called directly for hard discovery and review", () => {
  const rows = resolveAll(ctxOf({ preset: "balanced" }));
  const by = Object.fromEntries(rows.map((r) => [r.role, r.route!]));
  const count = (m: string) => rows.filter((r) => r.route!.model === m).length;
  assert.deepEqual([count("worker"), count("strategist"), count("astra"), count("opus")], [11, 8, 7, 2]);
  assert.deepEqual([by.overseer.model, by.overseer.chain], ["strategist", ["strategist", "astra"]]);
  assert.deepEqual([by["mechanism-discovery"].model, by["mechanism-discovery"].effort], ["astra", "max"], "the highest effort Codex takes, for hard discovery");
  assert.deepEqual([by["assumption-review"].model, by["assumption-review"].effort, by["kernel-implementation-complex"].chain], ["opus", "xhigh", ["strategist", "opus"]]);
  // No worker has to fail first: open-ended implementation goes straight to the strategist.
  assert.equal(resolveRoute(ctxOf({ preset: "balanced" }), { role: "kernel-implementation", coverage: "C" }).model, "strategist");
  const p = loadPreset("balanced", { root: ROOT, env: userDir(), home: "/h" });
  assert.deepEqual([p.mix, p.concurrency], [{ worker: 0.6, strategist: 0.25, astra: 0.1, opus: 0.05 }, { overseers: 1, workers: 7, perModel: { worker: 4, strategist: 2, astra: 1, opus: 1 } }]);
});

test("layers: the command line over the workspace over the preset over the registry, each field on its own", () => {
  const project = { roles: { profiling: { model: "strategist" }, records: { effort: "xhigh", backend: "pi" } } };
  const c = ctxOf({ preset: "premium", project, runtime: { roles: parseRoleModel("profiling=astra:high") } });
  const p = resolveRoute(c, { role: "profiling" });
  assert.deepEqual([p.model, p.effort, p.sources], ["astra", "high", { model: "runtime", effort: "runtime", backend: "registry" }]);
  const rec = resolveRoute(c, { role: "records" });
  assert.deepEqual([rec.model, rec.backend, rec.cliModel, rec.sources.backend], ["worker", "pi", "gw/example-worker", "project"]);
  assert.deepEqual(parseRoleModel("kernel-implementation=strategist:xhigh@agy"), { "kernel-implementation": { model: "strategist", effort: "xhigh", backend: "agy" } });
  assert.throws(() => parseRoleModel("overseer"), /ROLE=MODEL/);
  assert.throws(() => ctxOf({ runtime: { roles: { overseer: { model: "gpt-9" } } } }), /no model gpt-9/);
  assert.throws(() => ctxOf({ project: { roles: { nonsense: { model: "strategist" } } } }), /routing.roles.nonsense: no such role/);
});

test("coverage: A and B keep the cheap worker; C moves a routine role to its open-ended counterpart or first escalation", () => {
  const c = ctxOf({ preset: "premium" });
  assert.equal(resolveRoute(c, { role: "kernel-implementation", coverage: "A" }).model, "worker");
  assert.equal(resolveRoute(c, { role: "kernel-implementation", coverage: "B" }).model, "worker");
  const k = resolveRoute(c, { role: "kernel-implementation", coverage: "C" });
  assert.deepEqual([k.role, k.model, k.coverageFrom], ["kernel-implementation-complex", "opus", "task"]);
  const e = resolveRoute(c, { role: "evidence-collection", coverage: "C" });
  assert.deepEqual([e.model, e.level], ["strategist", 1]);
  assert.equal(resolveRoute(c, { role: "overseer", coverage: "C" }).model, "astra", "an open-ended role keeps its own model");
  const lane = ctxOf({ preset: "premium", project: { role: "profiling", coverage: "C" } });
  assert.deepEqual([resolveRoute(lane, { role: "profiling" }).model, resolveRoute(lane, { role: "profiling" }).coverageFrom], ["astra", "workspace"]);
  assert.equal(resolveRoute(lane, { role: "records" }).coverage, "A", "a lane's coverage is its own role's only");
});

test("escalation levels follow the chain, stop at its end, and never return to a model already used", () => {
  const c = ctxOf({ preset: "premium" });
  assert.equal(resolveRoute(c, { role: "kernel-implementation", level: 1 }).model, "strategist");
  assert.throws(() => resolveRoute(c, { role: "kernel-implementation", level: 2 }), (e: any) => e instanceof RouteError && /beyond them/.test(e.message));
  assert.throws(() => resolveRoute(c, { role: "kernel-implementation", level: 1, exclude: ["strategist"] }), /excluded/);
  const review = resolveRoute(c, { role: "assumption-review", exclude: ["opus"] });
  assert.deepEqual([review.model, review.excluded], ["astra", ["opus"]], "a review skips the author's model");
});

test("a model that cannot run here is an error with its reason: nothing cheaper or dearer is put in its place", () => {
  const noCodex = ctxOf({ preset: "premium", probe: probe({ bins: ["pi", "claude", "agy", "agy-xhigh"] }) });
  assert.throws(() => resolveRoute(noCodex, { role: "overseer", slot: "pane:overseer" }), (e: any) => e instanceof RouteError && /codex \(codex\) is not on PATH/.test(e.message));
  assert.throws(() => resolveRoute(ctxOf({ preset: "premium", probe: probe({ profiles: [] }) }), { role: "overseer" }), /Codex profile gateway is not there/);
  const off = ctxOf({ preset: "premium", env: userDir({ overlay: overlay(MACHINE, { models: { opus: { available: false, reason: "quota spent" } } }) }) });
  assert.throws(() => resolveRoute(off, { role: "scientific-review" }), /opus is switched off in the registry: quota spent/);
  const piTwice = ctxOf({ probe: probe({ pi: [{ provider: "a", id: "example-worker" }, { provider: "b", id: "example-worker" }] }), project: { roles: { records: { backend: "pi" } } } });
  assert.throws(() => resolveRoute(piTwice, { role: "records" }), /from a and b: name one as provider/);
  const shipped = ctxOf({ env: userDir() });
  assert.throws(() => resolveRoute(shipped, { role: "records" }), /worker is not bound to a model on this machine: give it prefer and backends in ~\/.config\/loom-harness\/models.json/);
  // The rest of the preset still resolves.
  assert.equal(resolveAll(noCodex).filter((r) => r.error).length, 9, "the roles on astra");
});

test("fallbacks only as the preset allows, shown on the route, and never above its tier", () => {
  const p = probe({ bins: ["pi", "claude", "codex"] });
  const strict = ctxOf({ preset: "lite", probe: p });
  assert.throws(() => resolveRoute(strict, { role: "records" }), /agy-xhigh \(agy\) is not on PATH/);
  const env = userDir({ overlay: MACHINE, presets: { "lite-pi": { name: "lite-pi", version: 1, description: "lite, pi when agy cannot run", extends: "lite", roles: {}, fallback: { backend: "declared", model: "declared", maxTier: "standard" } } } });
  const r = resolveRoute(ctxOf({ preset: "lite-pi", env, probe: p }), { role: "records" });
  assert.deepEqual([r.model, r.backend, r.fallback?.kind, r.fallback?.from], ["worker", "pi", "backend", "worker@agy"]);
  assert.ok(r.notes.some((n) => /fallback: worker@agy -> worker@pi/.test(n)));
  const env3 = userDir({ overlay: overlay(MACHINE, { models: { strategist: { available: false, fallback: ["astra"] } } }), presets: { x: { name: "x", version: 1, description: "x", extends: "lite", roles: {}, fallback: { model: "declared", maxTier: "standard" } } } });
  assert.throws(() => resolveRoute(ctxOf({ preset: "x", env: env3 }), { role: "overseer", slot: "pane:overseer" }), /astra may stand in for strategist, but it is premium, above x's standard tier/);
});

test("slots: a slot runs on the CLIs its code runs, else the model's other declared CLI, said in a note", () => {
  const c = ctxOf({ preset: "premium" });
  const r = resolveRoute(c, { slot: "research-rounds" });
  assert.deepEqual([r.role, r.model, r.backend, r.cliModel], ["literature-research", "worker", "pi", "gw/example-worker"]);
  assert.match(r.notes.join(), /research-rounds runs on pi or claude: worker through pi, not agy/);
  assert.throws(() => resolveRoute(c, { slot: "scout", role: "scientific-review" }), /runs only on pi, and opus declares none of them/);
  assert.throws(() => resolveRoute(ctxOf({ preset: "premium", runtime: { roles: { overseer: { model: "worker", backend: "pi" } } } }), { role: "overseer", slot: "pane:overseer" }), /runs only on claude, agy, codex/);
});

test("efforts: highest and lowest against what the CLI takes; a level it does not take is refused", () => {
  assert.equal(pickEffort("highest", ["low", "max", "xhigh"]), "max");
  assert.equal(pickEffort("lowest", ["xhigh"]), "xhigh");
  assert.equal(pickEffort("minimal", ["low", "high"]), undefined);
  assert.equal(resolveRoute(ctxOf({ preset: "premium" }), { role: "records" }).effort, "xhigh", "lowest of what agy takes");
  assert.throws(() => resolveRoute(ctxOf({ runtime: { roles: { records: { effort: "low" } } } }), { role: "records" }), /worker on agy takes the efforts xhigh, not low \(runtime\)/);
});

test("presets: extends per role, user presets by name, a cycle or a wrong name refused, the whole checked", () => {
  const env = userDir({ overlay: MACHINE, presets: { "lite-astra": { name: "lite-astra", version: 2, description: "lite with Astra overseeing", extends: "lite", roles: { overseer: { model: "astra" } } }, a: { name: "a", version: 1, description: "a", extends: "b", roles: {} }, b: { name: "b", version: 1, description: "b", extends: "a", roles: {} }, c: { name: "wrong", version: 1, description: "c", roles: {} } } });
  const p = loadPreset("lite-astra", { root: ROOT, env, home: "/h" });
  assert.deepEqual([p.roles.overseer.model, p.roles.records.model, p.version, p.mix?.worker], ["astra", "worker", 2, 0.85]);
  assert.throws(() => loadPreset("a", { root: ROOT, env, home: "/h" }), /circle \(a -> b -> a\)/);
  assert.throws(() => loadPreset("c", { root: ROOT, env, home: "/h" }), /its name is "wrong"/);
  assert.throws(() => loadPreset("nope", { root: ROOT, env, home: "/h" }), /no preset nope/);
  assert.deepEqual(listPresets({ root: ROOT, env, home: "/h" }).map((f) => `${f.name}:${f.source}`), ["a:user", "adaptive:shipped", "b:user", "balanced:shipped", "c:user", "lite:shipped", "lite-astra:user", "premium:shipped"]);
  const { registry } = loadRegistry({ root: ROOT, env, home: "/h" });
  const bad = checkPreset({ ...p, roles: { ...p.roles, records: { model: "worker", effort: "low", escalate: ["worker"] } } } as any, registry, loadRoles({ root: ROOT }));
  assert.deepEqual(bad.errors, ["roles.records.escalate: escalates to its own model worker", "roles.records.effort: worker on agy takes xhigh, not low"]);
});

test("the registry overlay: fields merge, null removes, and what is wrong is named", () => {
  const { registry, files } = loadRegistry({ root: ROOT, env: userDir({ overlay: MACHINE }), home: "/h", project: { opus: { notes: "ours" } } });
  assert.equal(registry.models.worker.backends.agy?.bin, "agy-xhigh");
  assert.equal(registry.models.worker.backends.agy?.model, "example-worker-xhigh", "the shipped fields stay");
  assert.equal(files.length, 3);
  assert.equal(loadRegistry({ root: ROOT, env: userDir({ overlay: { models: { worker: { backends: { pi: null } } } } }), home: "/h" }).registry.models.worker.backends.pi, undefined);
  assert.throws(() => loadRegistry({ root: ROOT, env: userDir({ overlay: { models: { x: { name: "X", provider: "p", tier: "economy", prefer: ["gemini"], backends: { gemini: { model: "x", efforts: ["high"] } } } } } }), home: "/h" }), /models.x.prefer.0: must be[\s\S]*models.x.backends.gemini: not a CLI the harness runs/);
  assert.throws(() => loadRegistry({ root: ROOT, env: userDir({ overlay: { models: { worker: { tier: "cheap" } } } }), home: "/h" }), /models.worker.tier: /);
});

test("no preset, nothing routed: the launcher's plan is the same as before", () => {
  const files: Record<string, string> = { "/w/loom-distro.json": JSON.stringify({ piModel: "gw/strategist", thinking: "high" }) };
  const read = (f: string) => files[f] ?? fs.readFileSync(f, "utf-8");
  const fake = ["/usr/bin/pi", "/usr/bin/agy-xhigh", "/usr/bin/codex", "/usr/bin/claude", "/h/.codex/gateway.config.toml"];
  const at = (args: string[], env: Record<string, string> = { PATH: "/usr/bin", ...userDir({ overlay: MACHINE }) }) =>
    plan(parseArgs(args), env, "/w", { exists: (x: string) => x in files || fake.includes(x) || ((x.startsWith(ROOT) || x.startsWith(env.XDG_CONFIG_HOME ?? "/none")) && fs.existsSync(x)), home: "/h", read });
  const before = at([]);
  assert.equal(before.cli, "pi");
  assert.ok(!before.route && !before.env.LOOM_ROUTING);
  files["/h/.pi/agent/models.json"] = JSON.stringify({ providers: { gw: { models: [{ id: "example-worker" }] } } });
  const p = at(["--preset", "lite", "--role", "records", "--", "--thinking", "xhigh"]);
  assert.deepEqual([p.cli, p.route.model], ["agy", "worker"]);
  assert.equal(p.cmd, "/usr/bin/agy-xhigh");
  assert.deepEqual(JSON.parse(p.env.LOOM_ROUTING), { preset: "lite", role: "records", roles: {}, dir: "/w" });
  assert.match(p.notes.join("\n"), /routed: records -> worker@agy \(example-worker-xhigh, xhigh\), preset lite v1/);
  // What the command line says reaches the companions of a lane without a role too; the workspace's preset is enough.
  files["/w/loom-distro.json"] = JSON.stringify({ routing: { preset: "lite" } });
  const free = at(["--api-budget-usd", "5", "--role-model", "records=worker"]);
  assert.deepEqual([free.route, JSON.parse(free.env.LOOM_ROUTING)], [undefined, { roles: { records: { model: "worker" } }, budgets: { campaign: { usd: 5 } }, dir: "/w" }]);
  // A role in the environment is the lane's own only when it was given to this folder.
  files["/w/loom-distro.json"] = JSON.stringify({ routing: { preset: "lite", role: "records" } });
  const from = (dir: string, role = "profiling") => at([], { PATH: "/usr/bin", ...userDir({ overlay: MACHINE }), LOOM_ROUTING: JSON.stringify({ preset: "lite", role, dir }) }).route.role;
  assert.deepEqual([from("/elsewhere"), from("/w"), from("/w", "overseer")], ["records", "profiling", "records"]);
  delete files["/w/loom-distro.json"];
  assert.throws(() => at(["--api-budget-usd", "5"]), /routing options \(budgets\) need a preset/);
  const onPi = at(["--preset", "lite", "--role", "records", "--cli", "pi"]);
  assert.deepEqual([onPi.cli, onPi.args.slice(-4)], ["pi", ["--model", "gw/example-worker", "--thinking", "xhigh"]], "--cli is the role's CLI");
  assert.match(at(["--preset", "lite"]).notes.join("\n"), /no role .*not routed/);
  const codex = at(["--preset", "premium", "--role", "overseer"]);
  assert.deepEqual([codex.cli, codex.cmd], ["codex", "/usr/bin/codex"], "an overseer lane on premium is Astra on Codex");
  files["/w/loom-distro.json"] = JSON.stringify({ piModel: "gw/strategist", routing: { preset: "none" } });
  assert.ok(!at(["--role", "records"]).route, "preset none: not routed");
});

test("the documented examples are valid and set no limits", () => {
  for (const f of ["routing-balanced", "routing-adaptive"]) {
    const { routing } = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "examples", `${f}.json`), "utf-8"));
    const ctx = ctxOf({ project: routing, runtime: { preset: routing.preset }, env: userDir({ overlay: MACHINE }) })!;
    assert.ok(resolveRoute(ctx, { role: routing.role, slot: "lane" }).model, f);
    for (const level of Object.values(routing.budgets)) assert.ok(Object.values(level as object).every((v) => v === null), "an example authorizes nothing");
  }
});
