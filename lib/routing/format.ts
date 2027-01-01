/** What `loom-pi presets` and `loom-pi routing` print (docs/routing.md). */

import type { PresetFile } from "./load.ts";
import { type Route, type RoutingContext, SLOT_BACKENDS, inState, resolveAll, unavailable, unbound } from "./resolve.ts";
import { type Backend, type Budgets, POLICY_STATES, PREFERENCES, type Preset, type Registry } from "./schema.ts";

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
  if (ctx.adaptive) return formatAdaptive(ctx);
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

/** An adaptive preset: the policy of each state per preference, the model of each role per state, the controller's rules. */
export function formatAdaptive(ctx: RoutingContext): string {
  const a = ctx.adaptive!;
  const p = a.preset;
  const c = p.adaptive!;
  const out = [`${p.name} v${p.version} (configuration ${ctx.hash}): ${p.description}`];
  if (p.objective) out.push(`objective: ${p.objective}`);
  out.push(`preference: ${a.preference} (from the ${a.preferenceFrom}); ${PREFERENCES.filter((x) => x !== a.preference).join(" and ")} take the same controller with other policies`, "");
  out.push(`${"state".padEnd(12)} ${PREFERENCES.map((x) => (x === a.preference ? `[${x}]` : x).padEnd(14)).join(" ")}`);
  for (const st of POLICY_STATES) out.push(`${st.padEnd(12)} ${PREFERENCES.map((x) => c.preferences[x].policies[st].padEnd(14)).join(" ")}`);
  out.push(`${"paused".padEnd(12)} nothing runs: the budget, the operator, or no justified action now; goes on where it was`, `${"blocked".padEnd(12)} nothing runs until what is missing is there`, `${"exhausted".padEnd(12)} every level searched under the current assumptions; new evidence reopens it`, `${"optimal".padEnd(12)} proven for the scope the proof names`);
  for (const x of PREFERENCES) {
    const pr = c.preferences[x];
    out.push(`  ${x}: ${pr.description} (${pr.proactive ? "stronger models directly for high-leverage work" : "no proactive frontier work"}; discovery panel at most ${pr.panel}${pr.distinctFailureThreshold ? `; investigate after ${pr.distinctFailureThreshold} distinct failures` : ""}${pr.exploration === false ? "; no exploration" : ""})`);
  }
  out.push("", `routes under ${a.preference}, by state:`, `${"role".padEnd(30)} ${POLICY_STATES.map((st) => st.padEnd(12)).join(" ")}`);
  const byState = POLICY_STATES.map((st) => Object.fromEntries(resolveAll(inState(ctx, st)).map((r) => [r.role, r.route ? `${r.route.model}` : "NO ROUTE"])));
  for (const role of Object.keys(ctx.roles.roles)) out.push(`${role.padEnd(30)} ${byState.map((b) => String(b[role]).padEnd(12)).join(" ")}`);
  const r = c.routing;
  out.push(
    "",
    `controller: ${[r.laneLocal ? "a state per lane and hypothesis family" : "one state per campaign", r.deterministicFirst ? `tools first (${c.deterministic.kinds.join(", ")})` : "", r.verificationAware ? "verification-aware" : "", r.proactiveEscalation ? "proactive escalation" : "", r.automaticDeescalation ? "automatic de-escalation" : ""].filter(Boolean).join("; ")}`,
    `transitions: exploit -> investigate after ${r.distinctFailureThreshold} materially distinct failures alike; back up to the state it came from after ${c.stability.minAssignmentsBeforeReturn} runs at least, down at once; at most ${c.stability.maxTransitionsPerDay} moves up a day and ${c.stability.maxSameTrigger} for one cause; a pause after ${c.stability.maxDiscoverRounds} discover rounds without an accepted improvement; a reassessment after ${c.stability.saturationAttempts} distinct approaches without one; no target ends the work; a discrepancy beyond ${c.stability.discrepancySigmas} sigma`,
    `frontier: ${c.frontier.models.join(", ")}; ${pct(c.frontier.reserveFraction)} of each budget kept for them (not a target to spend)${c.frontier.requireEscalationReason ? "; an escalation needs a reason and its evidence" : ""}; directly for ${c.frontier.leverage.join(", ")}; at most ${c.stability.maxSpecialistAssignments} assignments per escalation before the work is handed back`,
    `exploration: ${c.exploration.enabled ? `${pct(c.exploration.discoveryFraction)} of each budget kept for discovery and bound research; ${pct(c.exploration.budgetFraction)} of assignments to another model, never on trusted verification or measurement` : "off"}`,
    `learning: ${c.learning.enabled ? `${c.learning.mode}${c.learning.mode !== "off" ? `, after ${c.learning.minimumObservations} comparable observations` : ""}` : "off"}`,
    `budgets: ${budgetText(c.budgets)} (none: wider limits and existing authorizations apply; nothing is granted)`,
  );
  out.push(...policyLines(p).filter((l) => /^(escalation|independent review|fallback)/.test(l)));
  return out.join("\n");
}

export function budgetText(b: Budgets | undefined): string {
  const parts = Object.entries(b ?? {}).flatMap(([level, lim]) => {
    const set = Object.entries(lim ?? {}).filter(([, v]) => v !== null && v !== undefined);
    return set.length ? [`${level} ${set.map(([k, v]) => `${k} ${v}`).join(", ")}`] : [];
  });
  return parts.length ? parts.join("; ") : "none";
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
  out.push(`budgets: ${budgetText(p.budgets)}`);
  const f = p.fallback ?? {};
  out.push(`fallback: another CLI ${f.backend ?? "never"}, another model ${f.model ?? "never"}, never above ${f.maxTier ?? "premium"}`);
  if (p.review?.required?.length) out.push(`independent review (${p.review.by ?? "assumption-review"}, never the author's model): ${p.review.required.join(", ")}`);
  if (p.discovery) out.push(`discovery panel: ${p.discovery.panel.map((x) => `${x.model} (${x.asks})`).join(", ")}`);
  return out;
}

/** The models the preset uses, where they run, and the ones that cannot run here and why. */
export function modelLines(ctx: RoutingContext, p: Preset): string[] {
  const used = new Set(Object.values(p.roles ?? {}).flatMap((r) => [r.model, ...(r.escalate ?? [])]));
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
    ...(r.adaptive ? [`adaptive    ${r.adaptive.preset} v${r.adaptive.version}, preference ${r.adaptive.preference}, state ${r.adaptive.state}: runs under ${r.preset}`] : []),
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
