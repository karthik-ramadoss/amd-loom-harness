/**
 * One assignment, decided (docs/routing.md "A decision"): a tool if one can answer it, else the model the lane's state
 * and the role call for, if the budgets hold it, or a refusal with its reason. Deterministic: the same records and
 * request give the same decision, and the record it returns explains it. Works for a static preset too, which has no
 * state and no tools-first rule, so that its runs are counted and budgeted the same way.
 */

import { createHash } from "node:crypto";
import { capabilityFor } from "../capabilities.ts";
import { type Direction, type Scope, direction, resting } from "./adaptive.ts";
import { type Ask, type Entry, type Owner, type Policy, type Refusal, type Remaining, check, laneHold, limitsInForce, remaining } from "./budget.ts";
import { type Estimate, type PricedModel, estimateRun, estimateSession } from "./economics.ts";
import { type Observation, type Recommendation, completionCost, recommend } from "./learn.ts";
import { type Route, RouteError, type RoutingContext, inState, resolveRoute } from "./resolve.ts";
import type { Backend, BudgetKey, Budgets, Coverage, PolicyState } from "./schema.ts";
import { type ReviewAsk, type ReviewTier, optionalReview } from "./selective.ts";

export interface Request {
  id: string;
  ts: string;
  lane: string;
  family?: string;
  campaign?: string;
  project?: string;
  role?: string;
  slot?: string;
  /** What kind of work it is; one of adaptive.deterministic.kinds runs as a tool. */
  kind?: string;
  /** A short description, and its identity for repeat and circle checks. */
  task: string;
  coverage?: Coverage;
  /** The hypothesis family it tries, checked against the ones that failed. */
  approach?: string;
  /** What is materially different when `approach` already failed. */
  changed?: string;
  /** Why this needs a stronger model at once (an entry of adaptive.frontier.leverage). */
  leverage?: string;
  escalate?: { reason: string; refs: string[] };
  /** The assignment that delegated this one. */
  parent?: string;
  /** The models whose work this reviews. */
  author?: string | string[];
  /** Of a review: why it is asked, and whether something requires it. */
  review?: ReviewAsk;
  /** What it will use beside tokens. */
  needs?: { gpuMinutes?: number; experiments?: number; wallMinutes?: number };
  /** The model is the role's own, never another on trial: a lane session, whose CLI is already chosen. */
  fixed?: boolean;
  /** A seat of a discovery round (lib/routing/rounds.ts): its panel names the model. */
  seat?: { round: string; model: string };
  /** The operator's override of the budgets, and the run it was given to. Only the store says so, never who asks. */
  override?: { run: string; reason?: string };
}

export interface Alternative {
  model: string;
  usd: number | null;
  why: string;
}

export interface Decision {
  id: string;
  ts: string;
  lane: string;
  scope: string;
  campaign?: string;
  project?: string;
  parent?: string;
  /** run: a model; tool: tier 0; refuse: nothing runs. */
  action: "run" | "tool" | "refuse";
  reasons: string[];
  role: string;
  slot?: string;
  task: string;
  taskKey: string;
  approach?: string;
  state?: string;
  policy?: string;
  preset?: string;
  preference?: string;
  coverage?: Coverage;
  tier?: 0 | 1 | 2 | 3;
  tool?: string;
  model?: string;
  backend?: Backend;
  effort?: string;
  level?: number;
  escalation?: { reason: string; refs: string[] };
  leverage?: string;
  /** In DISCOVER: what this round asks for. */
  direction?: Direction;
  exploration?: boolean;
  /** A review: required, or the tier it was given. */
  review?: ReviewAsk & { tier?: ReviewTier };
  estimate?: Estimate;
  alternatives: Alternative[];
  shadow?: Pick<Recommendation, "model" | "basis">;
  remaining: Remaining[];
  refusals?: Refusal[];
  /** A review that cannot take place, and why: what waits for it is not admitted, and the lane does not wait. */
  unreviewed?: string;
  config: string;
  route?: Route;
  /** What was asked, so that a replay can ask it again. */
  request: Request;
}

export interface DecideDeps {
  ctx: RoutingContext;
  scope?: Scope;
  /** Decisions so far in this lane, for circles, repeats and the escalations of one task. */
  past: Decision[];
  observations: Observation[];
  entries: Entry[];
  prices: (alias: string) => PricedModel | undefined;
  /** Runs that ended without an answer. */
  failed?: Set<string>;
  /** The deadline that has passed, when one has (run.ts pastDeadline). */
  late?: string;
}

export const taskKey = (task: string): string => createHash("sha256").update(task.toLowerCase().replace(/[^a-z0-9@]+/g, " ").trim()).digest("hex").slice(0, 12);

const TIER_NUMBER = { economy: 1, standard: 2, premium: 3 } as const;

/** Roles whose work is discovery or bound research in any state: they may use the budget share kept for it. */
const DISCOVERY = new Set(["mechanism-discovery", "independent-research", "bound-derivation", "lean-spec-design"]);

/** Roles whose work the exploration never touches: trusted verification and measurement. */
const NO_EXPLORATION = new Set(["lean-spec-design", "bound-derivation", "benchmark-construction", "assumption-review", "scientific-review", "strategic-review", "overseer"]);

/** The limits, concurrency and reserve of a routing: the selected preset's, with the project's and the command line's. */
export function budgetPolicy(ctx: RoutingContext): { limits: Budgets; notes: string[]; policy: Policy; frontier: string[] } {
  const a = ctx.adaptive?.preset.adaptive;
  const preset: Budgets = { ...(ctx.adaptive?.preset ?? ctx.preset).budgets, ...(a?.budgets ?? {}) };
  const { limits, notes } = limitsInForce(preset, ctx.project.budgets, ctx.runtime.budgets);
  const cc = ctx.preset.concurrency;
  const frontier = a?.frontier.models ?? Object.entries(ctx.registry.models).filter(([, m]) => m.tier === "premium").map(([k]) => k);
  const optionalShare = (ctx.adaptive?.preset ?? ctx.preset).review?.optional?.budgetFraction;
  return { limits, notes, policy: { ...(a ? { reserveFraction: a.frontier.reserveFraction, discoveryFraction: a.exploration.discoveryFraction, explorationFraction: a.exploration.budgetFraction } : {}), ...(optionalShare !== undefined ? { optionalFraction: optionalShare } : {}), ...(cc?.perModel ? { perModel: cc.perModel } : {}), ...(cc?.workers !== undefined ? { workers: cc.workers } : {}) }, frontier };
}

/**
 * The budgets a run is held to. Under the operator's override only what protects the machine and the providers stays: how
 * many runs go at once. Its use is recorded and counts for every run without an override.
 */
export function budgetOf(ctx: RoutingContext, override: Request["override"]): ReturnType<typeof budgetPolicy> {
  const bp = budgetPolicy(ctx);
  if (!override) return bp;
  const limits = Object.fromEntries(Object.entries(bp.limits).flatMap(([level, l]) => (typeof l?.concurrent === "number" ? [[level, { concurrent: l.concurrent }]] : []))) as Budgets;
  const { perModel, workers } = bp.policy;
  return { ...bp, limits, notes: [`the operator overrides the budgets for ${override.run}${override.reason ? ` (${override.reason})` : ""}: no spending limit holds this run, and its use is still counted`], policy: { ...(perModel ? { perModel } : {}), ...(workers !== undefined ? { workers } : {}) } };
}

/** The chain of assignments that led to one, nearest first. */
function ancestors(past: Decision[], id: string | undefined): Decision[] {
  const by = new Map(past.map((d) => [d.id, d]));
  const out: Decision[] = [];
  for (let d = id ? by.get(id) : undefined; d && !out.includes(d); d = d.parent ? by.get(d.parent) : undefined) out.push(d);
  return out;
}

const NO_REVIEWER = "without an independent review nothing is admitted: what waits for it stays on record, and the operator can review it (loom-pi routing admit)";

/** The decision, and what to reserve for it. Nothing is written: see `route` in lib/routing/run.ts. */
export function decide(d: DecideDeps, q: Request): { decision: Decision; ask?: Ask; limits: Budgets; policy: Policy } {
  const a = d.ctx.adaptive?.preset.adaptive;
  const pref = a && d.ctx.adaptive ? a.preferences[d.ctx.adaptive.preference] : undefined;
  const role = q.role ?? d.ctx.roles.slots[q.slot ?? ""] ?? "?";
  const cat = d.ctx.roles.roles[role];
  const bp = budgetOf(d.ctx, q.override);
  // A lane that rests only on its budget works on for an overridden run, in the state it rested from.
  const rest = q.override && d.scope?.rest?.reason === "budget" ? d.scope.rest : undefined;
  const s = rest ? { ...d.scope!, state: rest.from, specialists: rest.resume?.specialists ?? 0 } : d.scope;
  const owner: Owner = { assignment: q.id, lane: q.lane, ...(q.family ? { hypothesis: `${q.lane}/${q.family}` } : q.approach ? { hypothesis: `${q.lane}/${q.approach}` } : {}), ...(q.campaign ? { campaign: q.campaign } : {}), ...(q.project ? { project: q.project } : {}) };
  const required = !!q.review?.required || s?.state === "validate";
  const base: Decision = {
    id: q.id,
    ts: q.ts,
    lane: q.lane,
    scope: d.scope?.key ?? q.lane,
    ...(q.campaign ? { campaign: q.campaign } : {}),
    ...(q.project ? { project: q.project } : {}),
    ...(q.parent ? { parent: q.parent } : {}),
    action: "refuse",
    reasons: [],
    role,
    ...(q.slot ? { slot: q.slot } : {}),
    task: q.task.slice(0, 300),
    taskKey: taskKey(q.task),
    ...(q.approach ? { approach: q.approach } : {}),
    ...(s ? { state: s.state } : {}),
    preset: (d.ctx.adaptive?.preset ?? d.ctx.preset).name,
    ...(d.ctx.adaptive ? { preference: d.ctx.adaptive.preference } : {}),
    alternatives: [],
    ...(cat?.review ? { review: { ...q.review, required } } : {}),
    remaining: remaining(d.entries, owner, budgetPolicy(d.ctx).limits, new Date(q.ts)),
    config: d.ctx.hash,
    request: q,
  };
  const done = (o: Partial<Decision>, ask?: Ask) => ({ decision: { ...base, ...o }, ...(ask ? { ask } : {}), limits: bp.limits, policy: bp.policy });
  const refuse = (...reasons: string[]) => done({ action: "refuse", reasons });
  if (!cat) return refuse(`no role ${role} in the catalog`);

  const why: string[] = [...bp.notes];
  // 1. Nothing runs in a scope at rest: paused, blocked, exhausted or proven optimal.
  if (a && s && resting(s.state)) return refuse(`${s.state}${s.rest?.reason ? ` (${s.rest.reason})` : ""} since ${s.rest?.since}: ${s.rest?.condition}`);

  if (d.late) return refuse(d.late);

  // 2. A tool that can answer comes before any model.
  const byTool = a?.routing.deterministicFirst && !cat.review && q.kind && a.deterministic.kinds.includes(q.kind);
  const capability = byTool ? capabilityFor(q.kind!) : undefined;
  if (byTool && !capability) why.push(`no command is registered for ${q.kind} (config/capabilities.json)`);
  if (capability) {
    const ask: Ask = { id: q.id, ts: q.ts, owner, amounts: { ...(q.needs ?? {}) } };
    const no = check(d.entries, ask, bp.limits);
    const out: Partial<Decision> = { tier: 0, tool: q.kind };
    if (no.length) return done({ ...out, action: "refuse", reasons: no.map((r) => r.why), refusals: no });
    return done({ ...out, action: "tool", reasons: [`${q.kind} is answered without a model: ${capability.command} (where it does not apply: ${capability.fallback})`, ...why] }, ask);
  }

  // 3. What already failed is not paid for again, unless something material changed.
  const failed = q.approach ? s?.failed.filter((f) => f.approach === q.approach) : undefined;
  if (failed?.length && !q.changed) return refuse(`${q.approach} already failed (${failed.map((f) => `${f.cause}, ${f.evidence}`).join("; ")}): say what is materially different (changed), or try another approach`);
  if (failed?.length) why.push(`${q.approach} failed before; different now: ${q.changed}`);

  // 4. A question handed round in a circle comes back to where it was asked.
  const up = ancestors(d.past, q.parent);
  const circle = up.find((p) => p.taskKey === base.taskKey && p.role === role);
  if (circle) return refuse(`circular delegation: ${circle.id} asked ${role} the same (${up.map((p) => p.id).join(" <- ")})`);

  // 5. A review that nothing requires is asked for a reason and within limits of its own.
  // A lane that is a reviewer was started by the operator.
  const optional = cat.review && q.slot !== "lane" ? (d.ctx.adaptive?.preset ?? d.ctx.preset).review?.optional : undefined;
  // A companion asked as such has no way to give a reason; a role asked for by name has (loom_handoff).
  const named = q.role !== undefined;
  let tier: ReviewTier | undefined;
  if (optional && !required) {
    const x = optionalReview(optional, q.review ?? {}, d.past.flatMap((p) => (p.action === "run" && p.review ? [{ id: p.id, ts: p.ts, model: p.model, review: p.review, failed: d.failed?.has(p.id) }] : [])), q.ts, { named });
    if ("refuse" in x) return refuse(x.refuse);
    tier = x.tier;
    base.review!.tier = tier;
    why.push(x.why);
  }

  // 6. The policy: the state's, or for one assignment a review's or high-leverage work's.
  let st: PolicyState | undefined = a && s ? (s.state as PolicyState) : undefined;
  if (a && st) {
    if (cat.review) {
      if (st !== "validate" && st !== "discover" && tier !== "R1") why.push("an independent review runs under the validate policy whatever the lane's state");
      if (st !== "discover") st = "validate";
    } else if (q.leverage) {
      if (!a.frontier.leverage.includes(q.leverage)) return refuse(`leverage ${q.leverage}: not one of ${a.frontier.leverage.join(", ")}`);
      if (a.routing.proactiveEscalation && pref!.proactive) {
        why.push(`${q.leverage} is high-leverage work: this assignment runs under the discover policy, the lane stays in ${s!.state}`);
        st = "discover";
      } else why.push(`${q.leverage} is high-leverage work, but ${d.ctx.adaptive!.preference} does not route it up by itself`);
    }
  }
  const own = st ? inState(d.ctx, q.seat ? "discover" : st) : d.ctx;
  let ctx = q.seat ? { ...own, runtime: { ...own.runtime, roles: { ...own.runtime.roles, [role]: { model: q.seat.model } } } } : own;
  const esc = ctx.adaptive?.preset.escalation ?? ctx.preset.escalation;

  // 7. An escalation: one level up, with a reason and its evidence, within its limits.
  let level = 0;
  if (q.escalate) {
    if ((a?.frontier.requireEscalationReason ?? true) && (!q.escalate.reason.trim() || !q.escalate.refs.length)) return refuse("an escalation needs a reason and the records behind it (refs)");
    const same = d.past.filter((p) => p.escalation && p.taskKey === base.taskKey && p.action === "run");
    if (same.length >= (esc?.maxPerTask ?? 2)) return refuse(`${same.length} escalations for this task already, the most allowed`);
    level = Math.max(0, ...[...up, ...same].filter((p) => p.role === role || p.taskKey === base.taskKey).map((p) => p.level ?? 0)) + 1;
    if (level > (esc?.maxDepth ?? 1)) return refuse(`escalation level ${level} is beyond the ${esc?.maxDepth ?? 1} allowed: hand back what is known, or ask the operator`);
  }

  // 8. The route. The author of the work never reviews it.
  // Nor does the model whose finding waits for this review.
  const answered = tier === "R3" ? d.past.find((p) => p.id === q.review!.answers)?.model : undefined;
  const exclude = cat.review ? [...new Set([...[q.author ?? []].flat(), ...(s?.state === "validate" && s.author ? [s.author] : []), ...(answered ? [answered] : [])])] : [];
  let route: Route;
  const routed = (lv: number, on = ctx) => resolveRoute(on, { role, slot: q.slot, coverage: a && !a.routing.verificationAware ? undefined : q.coverage, level: lv, exclude });
  try {
    // The first look goes to the cheaper policy's reviewer, where that one may review this.
    const cheap = tier === "R1" && st && !level && named ? inState(d.ctx, "exploit") : undefined;
    try {
      route = routed(level, cheap);
      if (cheap) [st, ctx] = ["exploit", cheap];
    } catch (e) {
      if (!cheap) throw e;
      route = routed(level);
    }
  } catch (e) {
    return done({ action: "refuse", reasons: [...(e instanceof RouteError ? e.reasons : [(e as Error).message]), ...(cat.review ? [NO_REVIEWER] : [])], ...(cat.review ? { unreviewed: "no model that did not write it can run" } : {}), policy: ctx.preset.name });
  }
  why.push(`${d.ctx.adaptive ? `${st} runs under ${ctx.preset.name}: ` : ""}${route.role} is ${route.model}'s${route.level ? ` at escalation level ${route.level}` : ""}`, ...route.notes);

  const min = a?.learning.minimumObservations ?? 30;
  const chain = route.chain.filter((m) => !exclude.includes(m));
  const session = q.slot === "lane";
  const est = (m: string) => (session ? estimateSession(m, d.ctx.registry.models[m], d.prices(m), d.observations) : estimateRun(m, route.role, d.ctx.registry.models[m], d.prices(m), d.observations));
  // What it would set aside on a model.
  const askOn = (model: string, explores = false): { ask: Ask; estimate: Estimate } => {
    const estimate = est(model);
    const frontier = bp.frontier.includes(model);
    const ask: Ask = { id: q.id, ts: q.ts, owner, model, frontier, discovery: !!q.seat || st === "discover" || DISCOVERY.has(route.role), exploration: explores, ...(optional && !required ? { optional: true } : {}), ...(q.parent ? { parent: q.parent } : {}), amounts: { ...(estimate.usd !== null ? { usd: estimate.usd } : {}), ...(q.needs ?? {}), ...(frontier ? { specialists: 1 } : {}), ...(q.escalate ? { escalations: 1 } : {}) }, ...(estimate.usd === null ? { unknown: ["usd"] as BudgetKey[] } : {}) };
    if (session && estimate.usd !== null) ask.amounts.usd = laneHold(d.entries, ask, bp.limits, bp.policy, estimate.least ?? estimate.usd);
    return { ask, estimate };
  };
  const shadow = a?.learning.enabled && a.learning.mode !== "off" && !cat.review ? recommend(d.observations, { role: route.role, coverage: route.coverage, state: s?.state }, route.model, chain, min) : undefined;

  // 9. Economy only pays for an escalation that is expected to be cheaper to completion, when both costs are known.
  if (q.escalate && d.ctx.adaptive?.preference === "economy") {
    const from = route.chain[level - 1];
    const [stay, go] = [from, route.model].map((m) => completionCost(d.observations, { role: route.role, coverage: route.coverage }, m, Math.min(min, 10)));
    if (stay !== undefined && go !== undefined) {
      const t = `expected to completion: ${from} $${stay.toFixed(2)}, ${route.model} $${go.toFixed(2)}`;
      if (go >= stay) return refuse(`economy: ${t}; the escalation does not pay`);
      why.push(`economy: ${t}`);
    } else why.push("economy: too few finished runs to compare the costs to completion; the evidence decides");
  }

  // 10. Empirical mode and exploration: another model of the same chain, for work that is not trusted verification.
  let exploration = false;
  const mayVary = !!a && !q.fixed && !q.seat && !q.escalate && !q.leverage && !cat.review && !NO_EXPLORATION.has(route.role);
  const swap = (model: string): boolean => {
    try {
      route = routed(route.chain.indexOf(model));
      return true;
    } catch {
      return false;
    }
  };
  if (mayVary && a!.learning.mode === "empirical" && shadow?.model && shadow.model !== route.model && swap(shadow.model)) why.push(`learning (empirical): ${shadow.basis}`);
  else if (mayVary && a!.exploration.enabled && pref!.exploration !== false && chain.length > 1 && Object.values(bp.limits).some((l) => typeof l?.usd === "number")) {
    // A fixed share of assignments, picked by their id, so a replay picks the same ones. Without a USD budget there is
    // no share of it to spend, and no exploration.
    const share = parseInt(createHash("sha256").update(q.id).digest("hex").slice(0, 8), 16) / 0xffffffff;
    if (share < a!.exploration.budgetFraction) {
      const seenBy = (m: string) => d.observations.filter((o) => o.model === m && o.role === route.role && o.coverage === route.coverage).length;
      const other = chain.filter((m) => m !== route.model).sort((x, y) => seenBy(x) - seenBy(y))[0];
      // A share that is used up, or too small for one run, is no reason to refuse the work itself.
      const full = other ? check(d.entries, askOn(other, true).ask, bp.limits, bp.policy)[0] : undefined;
      if (full) why.push(`no exploration this time: ${full.why}`);
      else if (other && swap(other)) {
        exploration = true;
        why.push(`exploration: ${other} instead, which has the fewest runs in this role`);
      }
    }
  }

  // 11. A frontier model hands back before it is given more.
  const frontier = bp.frontier.includes(route.model);
  if (a && s && frontier && !cat.review && s.specialists >= a.stability.maxSpecialistAssignments) return done({ action: "refuse", reasons: [`${s.specialists} frontier runs in ${s.state} since it was entered, the most allowed: hand back what was found (loom-pi routing handback), so that the rest can go to a cheaper model`], policy: ctx.preset.name, model: route.model });

  // 12. The budgets.
  const { ask, estimate } = askOn(route.model, exploration);
  const no = check(d.entries, ask, bp.limits, bp.policy);
  if (session && !no.length && estimate.usd !== null && ask.amounts.usd! < estimate.usd) why.push(`$${ask.amounts.usd!.toFixed(2)} is what its budget leaves of the $${estimate.usd.toFixed(2)} a session is expected to use: it pauses when that is spent`);
  if (session && d.entries.some((e) => e.state === "running" && (e.held.usd ?? 0) > 0) && no.some((r) => r.key === "usd" && r.asked > 0 && ["campaign", "project", "day", "frontier-reserve", "discovery-reserve"].includes(r.level))) why.push("other runs hold a part of it: wait for them, or give each lane its own part (budgets.lane.usd), which is then all it sets aside");
  const out: Partial<Decision> = {
    policy: ctx.preset.name,
    coverage: route.coverage,
    tier: TIER_NUMBER[route.tier as keyof typeof TIER_NUMBER],
    role: route.role,
    model: route.model,
    backend: route.backend,
    effort: route.effort,
    level: route.level,
    ...(q.escalate ? { escalation: q.escalate } : {}),
    ...(q.leverage ? { leverage: q.leverage } : {}),
    ...(s?.state === "discover" ? { direction: direction(s) } : {}),
    ...(exploration ? { exploration } : {}),
    estimate,
    alternatives: chain.filter((m) => m !== route.model).map((m) => ({ model: m, usd: est(m).usd, why: route.chain.indexOf(m) < route.chain.indexOf(route.model) ? "the cheaper model before it" : "the next escalation" })),
    ...(shadow ? { shadow: { ...(shadow.model ? { model: shadow.model } : {}), basis: shadow.basis } } : {}),
    route,
  };
  // Runs that are going on end; a budget that holds no review does not grow by waiting.
  const unpaid = !!cat.review && no.some((r) => r.key !== "concurrent");
  if (no.length) return done({ ...out, action: "refuse", reasons: [...no.map((r) => r.why), ...why, ...(unpaid ? [NO_REVIEWER] : [])], refusals: no, ...(unpaid ? { unreviewed: "the budget holds no review" } : {}) });
  return done({ ...out, action: "run", reasons: why }, ask);
}
