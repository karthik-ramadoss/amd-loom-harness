/**
 * `loom-pi presets list|show|validate|schema` and `loom-pi routing explain|roles` (docs/routing.md). Read-only: they
 * print what a preset would do on this machine and start nothing.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatExplain, formatPreset, formatPresetList } from "./format.ts";
import { checkPreset, listPresets, loadPreset, loadRegistry, loadRoles } from "./load.ts";
import { laneStateOf, paneArgs, runtimeRouting } from "./lane.ts";
import { RouteError, type RuntimeRouting, isCoverage, resolveRoute, routingContext } from "./resolve.ts";
import { publishedSchema } from "./schema.ts";

export interface CliIo {
  root: string;
  /** The workspace's raw loom-distro.json (its `routing`), when there is one. */
  rawCfg?: any;
  flags?: RuntimeRouting;
  env?: NodeJS.ProcessEnv;
  home?: string;
  out: (s: string) => void;
}

const SCHEMA_FILE = (root: string) => path.join(root, "config", "routing.schema.json");
export const schemaText = () => `${JSON.stringify(publishedSchema(), null, 2)}\n`;

/** `loom-pi presets ...`. Returns the exit code. */
export function presetsCmd(args: string[], io: CliIo): number {
  const [sub = "list", ...rest] = args;
  const env = io.env ?? process.env;
  const home = io.home ?? os.homedir();
  const load = { root: io.root, env, home };
  if (sub === "list") {
    const files = listPresets(load).map((f) => {
      try {
        const p = loadPreset(f.name, load);
        return { ...f, description: p.description, version: p.version };
      } catch (e) {
        return { ...f, error: (e as Error).message };
      }
    });
    io.out(formatPresetList(files));
    return 0;
  }
  if (sub === "show") {
    const name = rest[0] ?? io.flags?.preset ?? io.rawCfg?.routing?.preset;
    if (!name) throw new Error("usage: loom-pi presets show NAME");
    const ctx = routingContext({ root: io.root, project: io.rawCfg?.routing, runtime: { ...runtimeRouting(io.flags, env), preset: name }, env, home });
    io.out(formatPreset(ctx!));
    return 0;
  }
  if (sub === "validate") {
    const names = rest.length ? rest : listPresets(load).map((f) => f.name);
    let bad = 0;
    let registry;
    let roles;
    try {
      registry = loadRegistry({ ...load, project: io.rawCfg?.routing?.models }).registry;
      roles = loadRoles({ ...load, slots: io.rawCfg?.routing?.slots });
    } catch (e) {
      io.out(`FAIL  ${(e as Error).message}`);
      return 1;
    }
    const schema = fs.existsSync(SCHEMA_FILE(io.root)) ? fs.readFileSync(SCHEMA_FILE(io.root), "utf-8") : "";
    if (schema !== schemaText()) {
      io.out(`FAIL  ${SCHEMA_FILE(io.root)} is not what lib/routing/schema.ts says: loom-pi presets schema --write`);
      bad++;
    }
    for (const n of names) {
      try {
        const p = loadPreset(n, load);
        const { errors, warnings } = checkPreset(p, registry, roles);
        // Every role resolved on this machine: what cannot run here is a warning, not an invalid preset.
        const ctx = routingContext({ root: io.root, project: io.rawCfg?.routing, runtime: { preset: n }, env, home })!;
        const here = Object.keys(roles.roles).flatMap((role) => {
          try {
            resolveRoute(ctx, { role, slot: roles.roles[role].kind === "pane" ? "pane:overseer" : "lane" });
            return [];
          } catch (e) {
            return [`${role}: ${e instanceof RouteError ? e.reasons.join("; ") : (e as Error).message}`];
          }
        });
        if (errors.length) bad++;
        io.out(`${errors.length ? "FAIL" : "ok  "}  ${n} v${p.version}${errors.length ? `\n  ${errors.join("\n  ")}` : ""}${warnings.length ? `\n  warning: ${warnings.join("\n  warning: ")}` : ""}${here.length ? `\n  cannot run here (${here.length}): ${here.join("\n    ")}` : ""}`);
      } catch (e) {
        bad++;
        io.out(`FAIL  ${n}\n  ${(e as Error).message.replace(/\n/g, "\n  ")}`);
      }
    }
    return bad ? 1 : 0;
  }
  if (sub === "schema") {
    if (rest.includes("--write")) {
      fs.writeFileSync(SCHEMA_FILE(io.root), schemaText());
      io.out(`wrote ${SCHEMA_FILE(io.root)}`);
    } else io.out(schemaText().trimEnd());
    return 0;
  }
  throw new Error("usage: loom-pi presets list | show NAME | validate [NAME...] | schema [--write]");
}

/** `loom-pi routing ...`. Returns the exit code. */
export function routingCmd(args: string[], io: CliIo & { json?: boolean; slot?: string; level?: number; stateDir?: string; lane?: string }): number {
  const [sub = "explain"] = args;
  const env = io.env ?? process.env;
  const home = io.home ?? os.homedir();
  const runtime = runtimeRouting(io.flags, env);
  if (sub === "roles") {
    const cat = loadRoles({ root: io.root, env, home, slots: io.rawCfg?.routing?.slots });
    const bySlot = Object.entries(cat.slots);
    io.out(Object.entries(cat.roles).map(([k, r]) => `${k.padEnd(30)} ${r.coverage}  ${r.kind.padEnd(7)} ${r.title}${r.open ? ` (open-ended: ${r.open})` : ""}${bySlot.filter(([, v]) => v === k).length ? `  [slots: ${bySlot.filter(([, v]) => v === k).map(([s]) => s).join(", ")}]` : ""}`).join("\n"));
    return 0;
  }
  if (sub === "explain") {
    // Under an adaptive preset the answer is the one of the state the lane is in.
    if (!runtime.state && io.stateDir && io.lane) runtime.state = laneStateOf({ stateDir: io.stateDir, read: (f) => fs.readFileSync(f, "utf-8") }, io.lane);
    const ctx = routingContext({ root: io.root, project: io.rawCfg?.routing, runtime, env, home });
    if (!ctx) throw new Error("no preset selected: pass --preset NAME or set routing.preset in loom-distro.json (nothing is routed without one)");
    const role = runtime.role ?? (io.slot ? undefined : io.rawCfg?.routing?.role);
    if (!role && !io.slot) throw new Error("usage: loom-pi routing explain --role ROLE | --slot SLOT [--coverage A|B|C] [--level N] [--preset NAME] [--role-model ROLE=MODEL[:EFFORT][@CLI]]");
    if (runtime.coverage && !isCoverage(runtime.coverage)) throw new Error("--coverage is A, B or C");
    const pane = !io.slot && ctx.roles.roles[role!]?.kind === "pane";
    const r = resolveRoute(ctx, { role, slot: io.slot ?? (pane ? "pane:overseer" : "lane"), coverage: runtime.coverage, level: io.level });
    if (io.json) io.out(JSON.stringify(r, null, 2));
    else io.out(formatExplain(ctx, r, r.slot === "pane:overseer" ? [r.bin, ...paneArgs(r)] : undefined));
    return 0;
  }
  throw new Error("usage: loom-pi routing explain --role ROLE | roles");
}
