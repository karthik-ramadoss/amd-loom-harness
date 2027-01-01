/** What `loom-pi presets` and `loom-pi routing` print (docs/routing.md). */

import type { PresetFile } from "./load.ts";
import { type Route, type RoutingContext, SLOT_BACKENDS, resolveAll, unavailable, unbound } from "./resolve.ts";
import type { Backend, Preset, Registry } from "./schema.ts";

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function formatPresetList(files: Array<PresetFile & { description?: string; version?: number; error?: string }>): string {
  if (!files.length) return "no presets (config/presets/ and ~/.config/loom-harness/presets/ are empty)";
  return files.map((p) => `${p.name.padEnd(12)} v${p.version ?? "?"}  ${p.source}${p.shadows ? " (in place of the shipped one)" : ""}  ${p.error ? `INVALID: ${p.error.split("\n")[0]}` : (p.description ?? "")}`).join("\n");
}

/** One line per route: role, model on its CLI at its effort, the chain, and what decided it. */
export function routeLine(r: Route): string {
  const src = Object.entries(r.sources).filter(([, v]) => v !== "preset" && v !== "registry").map(([k, v]) => `${k} from ${v}`);
  const tail = [r.level ? `escalation level ${r.level}` : "", ...src, ...(r.fallback ? [`FALLBACK ${r.fallback.from} -> ${r.fallback.to}`] : [])].filter(Boolean);
  return `${r.role.padEnd(30)} ${`${r.model}@${r.backend}`.padEnd(14)} ${r.effort.padEnd(6)} ${r.chain.length > 1 ? r.chain.join(" > ") : r.chain[0]}${tail.length ? `  (${tail.join("; ")})` : ""}`;
}

/** `presets show NAME`: the resolved routes of every role, the policies, and what cannot run here. */
export function formatPreset(ctx: RoutingContext): string {
  const p = ctx.preset;
  const rows = resolveAll(ctx);
  const out = [`${p.name} v${p.version} (configuration ${ctx.hash}): ${p.description}`];
  if (p.objective) out.push(`objective: ${p.objective}`);
  out.push("", `${"role".padEnd(30)} ${"model@cli".padEnd(14)} effort escalation`);
  for (const r of rows) out.push(r.route ? routeLine(r.route) : `${r.role.padEnd(30)} NO ROUTE: ${r.error!.join("; ")}`);
  out.push("", ...policyLines(p), "", ...modelLines(ctx, p));
  const notes = rows.flatMap((r) => r.route?.notes.map((n) => `${r.role}: ${n}`) ?? []);
  if (notes.length) out.push("", "notes:", ...notes.map((n) => `  ${n}`));
  return out.join("\n");
}

export function policyLines(p: Preset): string[] {
  const out: string[] = [];
  if (p.mix) out.push(`mix (a target over many runs, never forced): ${Object.entries(p.mix).map(([m, x]) => `${m} ${pct(x)}`).join(", ")}`);
  const c = p.concurrency;
  if (c) out.push(`concurrency: ${[c.overseers !== undefined ? `${c.overseers} overseer(s)` : "", c.workers !== undefined ? `at most ${c.workers} workers` : "", ...Object.entries(c.perModel ?? {}).map(([m, n]) => `${m} at most ${n}`)].filter(Boolean).join(", ")}`);
  const cov = p.coverage ?? {};
  out.push(`coverage: A ${cov.A ?? "primary"}, B ${cov.B ?? "primary"} (escalation triggers armed), C ${cov.C ?? "primary"}`);
  const e = p.escalation;
  if (e) out.push(`escalation: depth at most ${e.maxDepth ?? 1}, at most ${e.maxPerTask ?? 2} per task, ${e.auto ? "automatic" : "on request or a trigger's advice"}; triggers: ${(e.triggers ?? []).map((t) => `${t.id}${t.threshold ? ` (${t.threshold})` : ""}`).join(", ") || "none"}`);
  const b = p.budgets ?? {};
  const set = Object.entries(b).filter(([, v]) => v !== null && v !== undefined);
  out.push(`budgets: ${set.length ? set.map(([k, v]) => `${k} ${v}`).join(", ") : "none"}`);
  const f = p.fallback ?? {};
  out.push(`fallback: another CLI ${f.backend ?? "never"}, another model ${f.model ?? "never"}, never above ${f.maxTier ?? "premium"}`);
  if (p.review?.required?.length) out.push(`independent review (${p.review.by ?? "assumption-review"}, never the author's model): ${p.review.required.join(", ")}`);
  if (p.discovery) out.push(`discovery panel: ${p.discovery.panel.map((x) => `${x.model} (${x.asks})`).join(", ")}`);
  return out;
}

/** The models the preset uses, where they run, and the ones that cannot run here and why. */
export function modelLines(ctx: RoutingContext, p: Preset): string[] {
  const used = new Set(Object.values(p.roles).flatMap((r) => [r.model, ...(r.escalate ?? [])]));
  return ["models:", ...[...used].sort().map((m) => `  ${modelLine(ctx, ctx.registry, m)}`)];
}

function modelLine(ctx: RoutingContext, reg: Registry, alias: string): string {
  const m = reg.models[alias];
  if (!m) return `${alias}: not in the registry`;
  if (!m.prefer.length) return `${alias.padEnd(10)} ${m.name}, ${m.tier}: ${unbound(alias)}`;
  const bs = (Object.keys(m.backends) as Backend[]).map((b) => {
    const why = unavailable(ctx, alias, m, b);
    return `${b}${m.prefer[0] === b ? "*" : ""} ${why ? `unavailable: ${why}` : `ok (${m.backends[b]!.efforts.join("/")})`}`;
  });
  return `${alias.padEnd(10)} ${m.name}, ${m.tier}${m.pricing ? `, $${m.pricing.input}/${m.pricing.output} per 1M in/out (${m.pricing.source})` : ", no price"}: ${bs.join("; ")}`;
}

/** `routing explain --role R`: one route, every decision behind it, and the command it leads to. */
export function formatExplain(ctx: RoutingContext, r: Route, command?: string[]): string {
  const m = ctx.registry.models[r.model];
  const lines = [
    `role        ${r.role} (${r.title})${r.slot !== "lane" ? `, slot ${r.slot}` : ""}`,
    `coverage    ${r.coverage} (from the ${r.coverageFrom})`,
    `preset      ${r.preset} v${r.presetVersion}, configuration ${r.configHash} (${ctx.files.join(" + ")})`,
    `model       ${r.model}: ${r.modelName} (${r.tier}), chosen by the ${r.sources.model}`,
    `cli         ${r.backend}: ${r.bin}${r.args.length ? ` ${r.args.join(" ")}` : ""}, model ${r.cliModel}, chosen by the ${r.sources.backend}`,
    `effort      ${r.effort} (${r.effortPassed ? "passed to the CLI" : "part of the model identifier"}; ${m?.backends[r.backend]?.efforts.join("/")} on ${r.backend}), chosen by the ${r.sources.effort}`,
    `escalation  ${r.chain.map((x, i) => (i === r.level ? `[${x}]` : x)).join(" > ")}${r.chain.length === 1 ? " (none)" : ""}`,
    `slot        runs on ${(SLOT_BACKENDS[r.slot] ?? []).join(", ")}`,
  ];
  if (r.fallback) lines.push(`fallback    ${r.fallback.from} -> ${r.fallback.to}: ${r.fallback.reason}`);
  if (r.excluded?.length) lines.push(`excluded    ${r.excluded.join(", ")}`);
  for (const n of r.notes) lines.push(`note        ${n}`);
  if (command) lines.push(`command     ${command.map((a) => (/[\s"'{}]/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
  return lines.join("\n");
}
