/**
 * What the routing did and what it cost (docs/routing.md "Reports"): status, the review of a campaign, history, a
 * replay of recorded decisions under another configuration, and statistics by model, role, preset, lane or state.
 * Observed numbers only; an estimate, an unknown and a run that did not happen are named as such.
 */

import { Ledger } from "../ledger.ts";
import { progressMetrics, readState } from "../state.ts";
import { type Evidence, LEVELS, type Level, type Scope, direction, newScope, resting, step, unsearched } from "./adaptive.ts";
import { type Bound, CEILING_QUESTIONS, type ProbeResult, basisText, gap, isProven, mismatch, near, probe } from "./bounds.ts";
import { type BudgetRow, type Entry, type Remaining, entries, reservation } from "./budget.ts";
import { bestMeasured, boundsOf, checkpointTexts, levelName, metricText, openOpportunities, readCampaign, referencesOf } from "./campaign.ts";
import type { Decision } from "./decide.ts";
import type { PricedModel } from "./economics.ts";
import type { RoutingContext } from "./resolve.ts";
import { controllerOf, decideIn } from "./run.ts";
import { overrideFor, type Outcome, type StoreRow, type StoredEvidence, pastRuns, plain } from "./store.ts";

const usd = (x: number) => `$${x.toFixed(2)}`;
const pct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;

export const remainingText = (r: Remaining) => `${r.level} ${r.key}: ${Number(r.left.toFixed(2))} left of ${r.limit}${r.reserved ? ` (${Number(r.reserved.toFixed(2))} reserved)` : ""}`;

export function formatStatus(ctx: RoutingContext, scopes: Scope[], rows: StoreRow[], left: Remaining[]): string {
  const a = ctx.adaptive;
  const out = [a ? `${a.preset.name} v${a.preset.version}, preference ${a.preference}, configuration ${ctx.hash}` : `${ctx.preset.name} v${ctx.preset.version} (static), configuration ${ctx.hash}`];
  for (const s of scopes) {
    const p = a && !resting(s.state) ? a.preset.adaptive!.preferences[a.preference].policies[s.state as "triage"] : undefined;
    const last = s.history.at(-1);
    out.push(`${s.key}: ${s.state}${p ? ` (${p})` : ""} since ${s.since}${last ? `, ${last.rule}: ${last.reason}` : ""}`);
    if (s.rest) out.push(`  rests: ${s.rest.reason ?? s.state}: ${s.rest.condition}`);
    if (s.state === "discover") out.push(`  round ${Math.max(1, s.discoverRounds)} since the last accepted improvement, asks for ${direction(s)}`);
    const done = Object.keys(s.saturated).map((l) => LEVELS[Number(l)]);
    out.push(`  ${s.assignments} runs here (${s.specialists} frontier); levels used up: ${done.join(", ") || "none"}; ${s.failed.length} failed approaches on record; ${s.checkpoints.length} checkpoints passed`);
  }
  if (!scopes.length && a) out.push("no lane has a state yet (the first decision or piece of evidence starts one in triage)");
  const ds = rows.filter((r) => r.type === "decision") as Array<{ type: "decision" } & Decision>;
  out.push(`decisions: ${ds.filter((d) => d.action === "run").length} runs, ${ds.filter((d) => d.action === "tool").length} by a tool, ${ds.filter((d) => d.action === "refuse").length} refused`);
  const run = ds.findLast((d) => d.slot === "lane" && d.action === "run");
  const over = overrideFor(rows, run?.id);
  if (over) out.push(`budget  overridden by the operator for the lane's run ${over.id} since ${over.ts}${over.reason ? `: ${over.reason}` : ""} (loom-pi routing override --off takes it back)`);
  out.push(...(left.length ? left.map((r) => `budget  ${remainingText(r)}`) : ["budget  no limit set here"]));
  return out.join("\n");
}

export function decisionLine(d: Decision, o?: Outcome): string {
  const what = d.action === "run" ? `${d.model}@${d.backend} ${d.effort}` : d.action === "tool" ? `tool ${d.tool}` : "refused";
  const cost = o ? (o.usd === null || o.usd === undefined ? "cost unknown" : `${usd(o.usd)} ${o.costKind ?? ""}`.trim()) : d.estimate?.usd !== undefined && d.estimate?.usd !== null && d.action === "run" ? `est. ${usd(d.estimate.usd)}` : "";
  return `${d.ts}  ${d.id}  ${d.role}${d.state ? ` [${d.state}]` : ""}  ${what}${d.escalation ? `  escalated: ${d.escalation.reason}` : ""}${d.leverage ? `  leverage: ${d.leverage}` : ""}${o ? `  ${o.result}` : ""}${cost ? `  ${cost}` : ""}${d.request?.override ? "  (budget overridden)" : ""}${d.shadow?.model && d.shadow.model !== d.model ? `  (shadow: ${d.shadow.model})` : ""}${d.action === "refuse" ? `: ${d.reasons[0]}` : ""}`;
}

/** Decisions, outcomes and state changes in order. */
export function formatHistory(rows: StoreRow[], limit = 50): string {
  const outcome = new Map(pastRuns(rows).map((p) => [p.id, p.outcome]));
  const lines = rows.flatMap((r) => {
    if (r.type === "decision") return [decisionLine(r, outcome.get(r.id))];
    if (r.type === "transition") return [`${r.ts}  ${r.scope}: ${r.from} -> ${r.to} (${r.rule}: ${r.reason}) [${r.evidence.join(", ")}]`];
    if (r.type === "override") return [`${r.ts}  ${r.id}: the operator ${r.off ? "takes the budget override back" : `overrides the budgets${r.reason ? `: ${r.reason}` : ""}`}`];
    return [];
  });
  return lines.slice(-limit).join("\n") || "no decisions yet";
}

/** One decision in full: what was asked, what was weighed, what came of it. */
export function formatDecision(d: Decision, o?: Outcome): string {
  const lines = [
    decisionLine(d, o),
    `  task        ${d.task}`,
    `  configuration ${d.config}: ${d.preset}${d.preference ? `, preference ${d.preference}` : ""}${d.policy ? `, policy ${d.policy}` : ""}${d.coverage ? `, coverage ${d.coverage}` : ""}`,
    ...d.reasons.map((r) => `  because     ${r}`),
    ...(d.estimate ? [`  estimate    ${d.estimate.usd === null ? "unknown" : usd(d.estimate.usd)} (${d.estimate.note})`] : []),
    ...d.alternatives.map((a) => `  instead     ${a.model}: ${a.usd === null ? "cost unknown" : `est. ${usd(a.usd)}`}, ${a.why}`),
    ...(d.shadow ? [`  shadow      ${d.shadow.model ?? "no recommendation"}: ${d.shadow.basis}`] : []),
    ...(d.escalation?.refs.length ? [`  evidence    ${d.escalation.refs.join(", ")}`] : []),
    ...d.remaining.map((r) => `  budget      ${remainingText(r)} before it`),
    ...(o ? [`  outcome     ${o.result}${o.kind ? ` (${o.kind})` : ""}${o.text ? `: ${o.text}` : ""}${o.refs?.length ? ` [${o.refs.join(", ")}]` : ""}`] : []),
  ];
  return lines.join("\n");
}

export const GROUPS = ["model", "role", "preset", "state", "lane", "backend"] as const;
export type Group = (typeof GROUPS)[number];

export interface GroupStat {
  key: string;
  runs: number;
  finished: number;
  useful: number;
  notUseful: number;
  unknown: number;
  escalated: number;
  refused: number;
  usd: number;
  /** Runs whose cost is not known: `usd` is without them. */
  unpriced: number;
  input: number;
  cached: number;
  output: number;
  wallMinutes: number;
  gpuMinutes: number;
}

export function groupStats(rows: StoreRow[], by: Group): GroupStat[] {
  const outcome = new Map(pastRuns(rows).map((p) => [p.id, p.outcome]));
  const out = new Map<string, GroupStat>();
  for (const d of rows) {
    if (d.type !== "decision") continue;
    const key = String((by === "preset" ? (d.policy ?? d.preset) : by === "model" && d.action === "tool" ? "(tool)" : d[by]) ?? "-");
    const g = out.get(key) ?? { key, runs: 0, finished: 0, useful: 0, notUseful: 0, unknown: 0, escalated: 0, refused: 0, usd: 0, unpriced: 0, input: 0, cached: 0, output: 0, wallMinutes: 0, gpuMinutes: 0 };
    out.set(key, g);
    if (d.action === "refuse") {
      g.refused++;
      continue;
    }
    g.runs++;
    if (d.escalation) g.escalated++;
    const o = outcome.get(d.id) ?? (d.action === "tool" ? (rows.findLast((r) => r.type === "outcome" && r.id === d.id) as Outcome | undefined) : undefined);
    if (!o) continue;
    g.finished++;
    if (o.result === "useful") g.useful++;
    else if (o.result === "unknown") g.unknown++;
    else g.notUseful++;
    if (typeof o.usd === "number") g.usd += o.usd;
    else g.unpriced++;
    g.input += o.tokens?.input ?? 0;
    g.cached += o.tokens?.cacheRead ?? 0;
    g.output += o.tokens?.output ?? 0;
    g.wallMinutes += o.wallMinutes ?? 0;
    g.gpuMinutes += o.gpuMinutes ?? 0;
  }
  return [...out.values()].sort((a, b) => b.runs - a.runs || a.key.localeCompare(b.key));
}

const k = (x: number) => (x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : x >= 1e3 ? `${(x / 1e3).toFixed(0)}k` : String(x));

export function formatGroups(stats: GroupStat[], by: Group, mix?: Record<string, number>): string {
  if (!stats.length) return "no routed runs yet";
  const total = stats.reduce((a, s) => a + s.runs, 0);
  const head = `${by.padEnd(26)} ${"runs".padStart(5)} ${"share".padStart(6)}${mix && by === "model" ? ` ${"aim".padStart(5)}` : ""} ${"useful".padStart(7)} ${"not".padStart(4)} ${"open".padStart(5)} ${"escal".padStart(6)} ${"refused".padStart(8)} ${"cost".padStart(10)} ${"in/cached/out".padStart(18)} ${"wall min".padStart(9)} ${"GPU min".padStart(8)}`;
  const body = stats.map((s) => `${s.key.padEnd(26)} ${String(s.runs).padStart(5)} ${`${total ? Math.round((100 * s.runs) / total) : 0}%`.padStart(6)}${mix && by === "model" ? ` ${(mix[s.key] !== undefined ? `${Math.round(mix[s.key] * 100)}%` : "-").padStart(5)}` : ""} ${String(s.useful).padStart(7)} ${String(s.notUseful).padStart(4)} ${String(s.unknown + s.runs - s.finished).padStart(5)} ${String(s.escalated).padStart(6)} ${String(s.refused).padStart(8)} ${`${usd(s.usd)}${s.unpriced ? `+${s.unpriced}?` : ""}`.padStart(10)} ${`${k(s.input)}/${k(s.cached)}/${k(s.output)}`.padStart(18)} ${s.wallMinutes.toFixed(0).padStart(9)} ${s.gpuMinutes.toFixed(0).padStart(8)}`);
  const notes = ["useful counts runs whose outcome a record confirms; open: not finished, or its use not known yet"];
  if (stats.some((s) => s.unpriced)) notes.push("+N?: N runs without a known cost, not in the sum");
  if (by === "model") notes.push("models are given different work: their shares of useful runs do not compare across roles (loom-pi routing show ID has the comparable runs)");
  return [head, ...body, "", ...notes].join("\n");
}

/** What reviews cost, those that something required apart from the others, and how many found something. */
function reviewLines(rows: StoreRow[], runs: ReturnType<typeof pastRuns>, spent: number): string[] {
  const refused = rows.filter((r) => r.type === "decision" && r.action === "refuse" && r.review && !r.review.required).length;
  const say = (required: boolean) => {
    const of = runs.filter((r) => r.decision.review && !!r.decision.review.required === required);
    if (!of.length) return "none";
    const cost = of.reduce((a, r) => a + (r.usd ?? 0), 0), found = of.filter((r) => r.outcome.result === "useful").length, open = of.filter((r) => typeof r.usd !== "number").length;
    return `${of.length}, ${usd(cost)}${open ? ` (${open} of unknown cost)` : ""}${spent > 0 ? `, ${((100 * cost) / spent).toFixed(1)}% of the spend` : ""}, useful ${found}${found ? ` (${usd(cost / found)} each)` : ""}`;
  };
  return runs.some((r) => r.decision.review) || refused ? [`  reviews that were required: ${say(true)}`, `  reviews that nothing required: ${say(false)}; refused ${refused}`] : [];
}

/** Spend by what it was for, and what came of it. Improvements are counted once, from the champion, not per run. */
export function formatEconomics(ctx: RoutingContext, stateDir: string, rows: StoreRow[], budget: Entry[], left: Remaining[]): string {
  const runs = pastRuns(rows);
  const known = runs.filter((r) => typeof r.usd === "number");
  const sum = (xs: typeof runs) => xs.reduce((a, r) => a + (r.usd ?? 0), 0);
  const kind = (c: string) => sum(known.filter((r) => r.outcome.costKind === c));
  const gpu = runs.reduce((a, r) => a + (r.gpuMinutes ?? 0), 0) + rows.reduce((a, r) => a + (r.type === "outcome" && !runs.some((x) => x.id === r.id) ? (r.gpuMinutes ?? 0) : 0), 0);
  const st = readState(stateDir);
  const best = progressMetrics(st);
  const gains = Object.entries(st.baseline?.metrics ?? {}).filter(([m, v]) => /_tps$/.test(m) && v > 0 && best[m]).map(([m, v]) => [m, best[m] / v - 1] as const);
  const spent = sum(known);
  const led = new Ledger(`${stateDir}/experiments.jsonl`).read();
  const first = rows.find((r) => r.type === "decision")?.ts ?? "";
  const accepted = led.filter((r) => r.kind === "variant" && /^better/.test(r.verdict ?? "") && r.ts >= first).length;
  const mech = runs.filter((r) => r.outcome.result === "useful" && r.outcome.kind === "mechanism");
  const est = runs.filter((r) => typeof r.usd === "number" && typeof r.decision.estimate?.usd === "number");
  const esc = runs.filter((r) => r.decision.escalation);
  const states = new Map<string, number>();
  const tr = rows.filter((r) => r.type === "transition") as Array<Extract<StoreRow, { type: "transition" }>>;
  tr.forEach((t, i) => {
    const next = tr.slice(i + 1).find((x) => x.scope === t.scope);
    if (next) states.set(t.to, (states.get(t.to) ?? 0) + (Date.parse(next.ts) - Date.parse(t.ts)) / 3_600_000);
  });
  const per = (what: string, n: number, cost = spent) => `${what.padEnd(34)} ${n ? usd(cost / n) : "none yet"}`;
  const out = [
    "Spend",
    `  billed ${usd(kind("billed"))}, estimated (API-equivalent) ${usd(kind("estimated"))}, not known for ${runs.length - known.length} of ${runs.length} runs`,
    `  set aside for runs in flight: ${usd(budget.filter((e) => e.state === "running").reduce((a, e) => a + (e.held.usd ?? 0), 0))}; for runs that stopped reporting: ${usd(budget.filter((e) => e.state === "lapsed").reduce((a, e) => a + (e.held.usd ?? 0), 0))}`,
    `  GPU ${(gpu / 60).toFixed(2)} h; tokens ${k(runs.reduce((a, r) => a + (r.tokens?.input ?? 0), 0))} new, ${k(runs.reduce((a, r) => a + (r.tokens?.cacheRead ?? 0), 0))} cached, ${k(runs.reduce((a, r) => a + (r.tokens?.output ?? 0), 0))} out`,
    ...(est.length ? [`  estimates: ${usd(est.reduce((a, r) => a + r.decision.estimate!.usd!, 0))} set aside for ${est.length} runs that cost ${usd(sum(est))}`] : []),
    "What came of it",
    `  ${per("per accepted optimization", accepted)} (${accepted})`,
    `  ${per("per validated mechanism", mech.length, sum(mech.length ? runs : []))} (${mech.length})`,
    ...gains.map(([m, g]) => `  ${m} ${pct(g)} over the baseline${spent > 0 ? `, ${((g * 100) / spent).toFixed(3)} points per $` : ""}${gpu > 0 ? `, ${((g * 100) / (gpu / 60)).toFixed(2)} per GPU-hour` : ""} (the lane's whole gain over its routed spend, not any one run's)`),
    `  runs that led nowhere              ${usd(sum(runs.filter((r) => r.outcome.result === "not-useful" || r.outcome.result === "failed")))}`,
    `  escalations ${esc.length}, useful ${esc.filter((r) => r.outcome.result === "useful").length}, ${usd(sum(esc))}`,
    ...reviewLines(rows, runs, spent),
    `  answered by a tool instead of a model: ${rows.filter((r) => r.type === "decision" && r.action === "tool").length}; refused before spending: ${rows.filter((r) => r.type === "decision" && r.action === "refuse").length} (what they would have cost is not known, and not counted as saved)`,
    ...(states.size ? [`Time in states: ${[...states].map(([s, h]) => `${s} ${h.toFixed(1)} h`).join(", ")}`] : []),
    ...(left.length ? ["Left", ...left.map((r) => `  ${remainingText(r)}`)] : []),
  ];
  return out.join("\n");
}

/** Where the lane stands, and what keeps it from being faster (docs/routing.md "The campaign"). */
export function formatReview(ctx: RoutingContext, stateDir: string, scope: Scope | undefined, left: Remaining[]): string {
  const st = readState(stateDir);
  const rows = readCampaign(stateDir);
  const led = new Ledger(`${stateDir}/experiments.jsonl`).read();
  const bounds = boundsOf(rows);
  const best = bestMeasured(st, led, ctx.project.subject);
  const now = progressMetrics(st);
  const out = ["What prevents this implementation from being faster, and what evidence establishes whether that limitation is unavoidable?", ""];
  out.push("Now");
  if (!st.champion) out.push("  no champion yet");
  for (const [m, v] of Object.entries(now).filter(([m]) => /(_tps|_ms)$/.test(m))) {
    const b = st.baseline?.metrics[m];
    const gain = (ref: number) => pct(/_ms$/.test(m) ? ref / v - 1 : v / ref - 1);
    const refs = Object.entries(referencesOf(rows)).filter(([, x]) => x[m]).map(([n, x]) => `${gain(x[m])} on ${n}`);
    out.push(`  ${m} ${v.toPrecision(4)}${b ? `, ${gain(b)} on the baseline ${b.toPrecision(4)}` : ""}${refs.length ? `, ${refs.join(", ")}` : ""}`);
  }
  const passed = scope?.checkpoints ?? [];
  const open = checkpointTexts(ctx, st).filter((t) => !passed.some((c) => c.text.startsWith(`${t},`)));
  out.push(`  checkpoints passed: ${passed.map((c) => c.text).join("; ") || "none"}; ahead: ${open.join("; ") || "none set"} (they end nothing)`, "", "Bounds");
  if (!ctx.project.subject) out.push("  no routing.subject in loom-distro.json (name, workload, hardware, semantics): nothing to compare a bound with");
  const applies = bounds.filter((b) => best.some((x) => !mismatch(b, x.subject)));
  for (const x of best) {
    const g = gap(x, bounds);
    if (g) out.push(`  ${x.subject.metric}: ${metricText(x.subject.metric, g.tBest)} now, at most ${metricText(x.subject.metric, g.tLower)} by the proven bound ${g.bound.id}: ${g.state === "closed" ? "no room left that could be measured" : g.state === "contradicted" ? "FASTER THAN THE BOUND, an assumption is wrong" : `up to ${pct(g.maxGain)}${g.range ? ` (${pct(g.range[0])} to ${pct(g.range[1])})` : ", uncertainty not recorded"}`}`);
    else out.push(`  ${x.subject.metric}: no proven bound applies, so how far it can still go is not known: bound research`);
    const ceilings = near(x, bounds);
    for (const c of ceilings) out.push(`  near ${c.bound.id} (${c.bound.ceiling}, ${basisText(c.bound)}, ${pct(c.room)} room): it takes as fixed: ${c.bound.assumptions.map((a) => a.text).join("; ")}${c.next ? `. Next: the ${c.next} level` : ""}`);
    if (ceilings.length) out.push(...CEILING_QUESTIONS.map((q) => `    ${q}`));
    const p = probe(x, bounds);
    if (applies.length) out.push(`  what each step would take: ${stepText(p)}`);
  }
  for (const b of applies) out.push(`  ${b.id}: ${b.ceiling}, ${basisText(b)}, ${b.subject.metric} ${metricText(b.subject.metric, b.ms)}; assumes ${b.assumptions.map((a) => a.text).join("; ")} [${b.refs.join(", ")}]`);
  const revised = bounds.filter((b) => b.assumptions.some((a) => !a.holds));
  if (revised.length) out.push(`  no longer hold: ${revised.map((b) => `${b.id} (${b.assumptions.find((a) => !a.holds)!.text})`).join("; ")}`);
  out.push("", "Open opportunities");
  const ops = openOpportunities(rows);
  for (const o of ops) out.push(`  ${levelName(o.level)}: ${o.text}${o.why ? ` (waits: ${o.why})` : ""} [${o.id}]`);
  if (!ops.length) out.push("  none recorded (loom-pi routing opportunity --level L TEXT)");
  out.push("", "How far what is known reaches", ...reachText(scope, bounds, rows.filter((r) => r.type === "region-closed").length).map((x) => `  ${x}`));
  const shut = rows.filter((r) => r.type === "region-closed");
  out.push("", "Closed regions", ...(shut.length ? shut.map((r) => `  ${levelName(r.level)}: ${r.region}: ${r.why}, under ${r.assumptions.join("; ")} [${r.refs.join(", ")}]`) : ["  none"]));
  out.push("", "Next");
  out.push(...nextSteps(scope, best.length > 0 && best.some((x) => !gap(x, bounds)), ops.length).map((x) => `  ${x}`));
  if (left.length) out.push("", "Left", ...left.map((r) => `  ${remainingText(r)}`));
  return out.join("\n");
}

/** What is proven, what trials used up and what nobody has looked at: three different things, each by its own name. */
function reachText(s: Scope | undefined, bounds: Bound[], closed: number): string[] {
  const proofs = bounds.filter((b) => isProven(b) && b.assumptions.every((a) => a.holds));
  const used = LEVELS.flatMap((name, l) => (s?.saturated[l as Level] ? [`${name} (${s.saturated[l as Level]})`] : []));
  const free = s ? unsearched(s) : [...LEVELS];
  return [
    `proven, each for its own scope: ${proofs.map((b) => `${b.id}: ${b.subject.region} ${b.subject.name}, alone at most ${metricText(b.subject.metric, b.ms)} ${b.subject.metric}`).join("; ") || "nothing"}`,
    `used up by trials, not proven: ${used.join(", ") || "no level"}${closed ? `; ${closed} closed regions, below` : ""}`,
    `not known: ${free.length ? free.join(", ") : "what the assumptions behind all levels leave out"}`,
  ];
}

/** Probes with the same ceilings in their way in one phrase. */
function stepText(ps: ProbeResult[]): string {
  const text = (r: ProbeResult) => (r.verdict === "allowed" ? "no known ceiling in the way" : r.verdict === "excluded" ? `excluded while ${r.blockers.map((b) => b.id).join(" and ")} holds` : `lifting ${r.blockers.map((b) => b.id).join(" and ")}`);
  const out: Array<{ labels: string[]; text: string }> = [];
  for (const r of ps) {
    if (out.at(-1)?.text === text(r)) out.at(-1)!.labels.push(r.label);
    else out.push({ labels: [r.label], text: text(r) });
  }
  return out.map((g) => `${g.labels.length > 2 ? `${g.labels[0]} to ${g.labels.at(-1)}` : g.labels.join(" and ")}: ${g.text}`).join("; ");
}

/** What to do next by the lane's state: never "nothing", unless it rests, and then what would end the rest. */
export function nextSteps(s: Scope | undefined, unbounded: boolean, opportunities: number): string[] {
  const out: string[] = [];
  if (!s) out.push("no state yet: triage the lane (what is established, its acceptance criteria, what is bounded)");
  else if (s.state === "paused") out.push(`paused (${s.rest?.reason}): ${s.rest?.condition}. ${s.rest?.reason === "budget" ? "A larger budget resumes it where it was" : s.rest?.reason === "operator" ? "loom-pi routing resume goes on" : "New evidence or loom-pi routing resume goes on"}`);
  else if (s.state === "blocked") out.push(`blocked: ${s.rest?.condition}${s.rest?.until ? `, until ${s.rest.until}` : ""}; looked at again from ${s.rest?.recheckAt}`);
  else if (s.state === "exhausted") out.push(`used up by trials under its current assumptions, which proves nothing: question them (${opportunities} opportunities on record), or derive the bounds. Another champion, SDK, machine or a bound taken back opens it again`);
  else if (s.state === "optimal") out.push("proven optimal in its scope, by a checked proof: a changed champion, recording, assumption, workload or contract opens it again");
  else {
    const free = unsearched(s);
    if (s.state === "triage") out.push("triage: what is established, its acceptance criteria, what is bounded, or that it is open-ended");
    if (s.state === "exploit") out.push("bounded work on the known mechanism, by the cheaper model");
    if (s.state === "investigate") out.push("explain what was unexpected; hand back a bounded fix, or what has to be revised");
    if (s.state === "discover") out.push(`an independent round that asks for ${direction(s)} (loom_round; under economy, loom_handoff)`);
    if (s.state === "validate") out.push("an independent review of the finding by another model");
    out.push(free.length ? `levels not used up: ${free.join(", ")}` : "every level is used up: bounds and assumptions");
  }
  if (unbounded && (!s || !resting(s.state))) out.push("bound research: no proven bound applies to what is measured");
  return out;
}

export interface Replayed {
  was: Decision;
  now: Decision;
  same: boolean;
  /** The recorded outcome, only when the same model ran: what another would have given is not known. */
  outcome?: Outcome;
}

/**
 * Recorded decisions asked again under a configuration, with the evidence as it came in. No model and no GPU runs. Run
 * costs are the recorded ones where the same model is chosen and estimates where it is not.
 */
export function simulate(o: { ctx: RoutingContext; prices: (alias: string) => PricedModel | undefined; rows: StoreRow[]; evidence: StoredEvidence[] }): Replayed[] {
  const cfg = controllerOf(o.ctx);
  const outcomes = new Map<string, Outcome>();
  for (const r of o.rows) if (r.type === "outcome") outcomes.set(r.id, { ...(outcomes.get(r.id) ?? {}), ...r });
  const failed = new Set([...outcomes].flatMap(([id, x]) => (x.result === "failed" ? [id] : [])));
  const scopes = new Map<string, Scope>();
  // What the recorded budget did to the lane is decided again, not copied; the rest of the evidence is as it was.
  const given = o.evidence.filter((e) => !/^(paused|resumed|run):/.test(e.id));
  let at = 0;
  const past: Decision[] = [];
  const observations: Parameters<typeof decideIn>[1]["observations"] = [];
  const budget: BudgetRow[] = [];
  const open: Array<{ ts: string; done: () => void }> = [];
  const out: Replayed[] = [];
  const feed = (key: string, lane: string, family: string | undefined, es: StoredEvidence[] | ReturnType<typeof plain>[], created: string) => {
    if (!cfg) return;
    scopes.set(key, step(scopes.get(key) ?? newScope(lane, created, family), es, cfg).scope);
  };
  const until = (ts: string) => {
    for (const x of open.splice(0).sort((a, b) => a.ts.localeCompare(b.ts))) {
      if (x.ts <= ts) x.done();
      else open.push(x);
    }
  };
  for (const d of o.rows) {
    if (d.type !== "decision") continue;
    until(d.ts);
    const key = d.scope;
    for (; at < given.length && given[at].ts <= d.ts; at++) {
      const e = given[at];
      const [lane, ...fam] = e.scope.split("/");
      feed(e.scope, lane, fam.join("/") || undefined, [plain(e)], e.created);
    }
    if (cfg && !scopes.has(key)) scopes.set(key, newScope(d.lane, d.ts, d.request.family));
    // Before reviews had reasons, each one was treated as the required ones are.
    const request = o.ctx.roles.roles[d.role]?.review && !d.review ? { ...d.request, review: { required: true } } : d.request;
    const r = decideIn({ ctx: o.ctx, prices: o.prices }, { scope: scopes.get(key), past, observations, entries: entries(budget, new Date(d.ts)), failed }, request);
    if (r.scope) scopes.set(key, r.scope);
    const now = r.decision;
    past.push(now);
    const same = now.action === d.action && now.model === d.model;
    const outcome = same ? outcomes.get(d.id) : undefined;
    out.push({ was: d, now, same, ...(outcome ? { outcome } : {}) });
    if (!r.ask) continue;
    const ask = r.ask;
    budget.push(reservation(ask));
    const end = outcomes.get(d.id);
    if (!end) continue;
    open.push({
      ts: end.ts,
      done: () => {
        budget.push({ type: "settle", id: d.id, ts: end.ts, amounts: { ...ask.amounts, ...(typeof outcome?.usd === "number" ? { usd: outcome.usd } : {}), ...(outcome?.gpuMinutes !== undefined ? { gpuMinutes: outcome.gpuMinutes } : {}), ...(outcome?.experiments !== undefined ? { experiments: outcome.experiments } : {}) } });
        if (outcome && now.model) observations.push({ model: now.model, role: now.role, usd: outcome.usd, ...(now.slot === "lane" ? { session: true } : {}), coverage: now.coverage ?? "B", state: now.state, useful: outcome.result === "unknown" ? undefined : outcome.result === "useful" });
        if (now.action === "run" && cfg) feed(key, d.lane, d.request.family, [{ id: `run:${d.id}`, ts: end.ts, kind: "assignment-ended", by: "harness", model: now.model, began: now.state as Evidence["began"] }], d.ts);
      },
    });
  }
  return out;
}

export function formatSimulation(rs: Replayed[], label: string): string {
  if (!rs.length) return "no recorded decisions to replay";
  const changed = rs.filter((r) => !r.same);
  const what = (d: Decision) => (d.action === "run" ? `${d.model} (${d.policy})` : d.action === "tool" ? `tool ${d.tool}` : "refused");
  const cost = (r: Replayed) => r.now.action === "run" ? (r.outcome?.usd ?? r.now.estimate?.usd ?? 0) : 0;
  const was = rs.reduce((a, r) => a + (r.was.action === "run" ? (r.outcome?.usd ?? r.was.estimate?.usd ?? 0) : 0), 0);
  return [
    `replayed ${rs.length} decisions under ${label}: ${rs.length - changed.length} the same, ${changed.length} different`,
    ...changed.map((r) => `  ${r.was.id}  ${r.was.role}: ${what(r.was)} -> ${what(r.now)}: ${r.now.reasons[0]}`),
    `cost: ${usd(rs.reduce((a, r) => a + cost(r), 0))} against ${usd(was)} (recorded where the same model ran, estimates elsewhere)`,
    ...(changed.length ? ["what the different choices would have found is not known"] : []),
  ].join("\n");
}
