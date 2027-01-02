/**
 * A routed run from start to end (docs/routing.md "A decision"): `route` brings the lane's state up to date, decides,
 * reserves the budget and writes the decision down; `finish` settles the reservation with what was used and records the
 * outcome. Everything that starts a model goes through these two when a preset is set.
 */

import * as fs from "node:fs";
import type { Trace } from "../trace.ts";
import { type ControllerCfg, type Evidence, type Scope, type StepResult, controllerCfg, resting, step } from "./adaptive.ts";
import { campaignEvidence, changedGround, deadlineAt } from "./campaign.ts";
import { type Amounts, type Ask, type Entry, check, entries, readRows, release, reserve, routingDir, settle } from "./budget.ts";
import { type Decision, type Request, budgetOf, budgetPolicy, decide } from "./decide.ts";
import { type Cost, type PricedModel, type Tokens, costOf, estimateRun, pricingFor } from "./economics.ts";
import type { Observation } from "./learn.ts";
import type { RoutingContext } from "./resolve.ts";
import type { BudgetKey } from "./schema.ts";
import { type Outcome, type Result, type StoreRow, appendRow, overrideFor, pastRuns, readDecisionRows, readScope, sync } from "./store.ts";

export interface RunDeps {
  ctx: RoutingContext;
  stateDir: string;
  /** The machine's budget folder (lib/routing/budget.ts routingDir). */
  budgetDir?: string;
  piPrices?: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>;
  trace?: Pick<Trace, "emit">;
  now?: () => Date;
  newId?: () => string;
  ledgerFile?: string;
  /** The SDK and machine this lane works with, in one line. */
  world?: string;
}

let n = 0;
const defaultId = (now: Date) => `r${now.getTime().toString(36)}-${process.pid.toString(36)}${(n++).toString(36)}`;

export const controllerOf = (ctx: RoutingContext): ControllerCfg | undefined => (ctx.adaptive ? controllerCfg(ctx.adaptive.preset.adaptive!, ctx.adaptive.preference) : undefined);

export function observationsOf(rows: StoreRow[]): Observation[] {
  return pastRuns(rows).map((r) => ({ model: r.model, role: r.role, usd: r.usd, tokens: r.tokens, gpuMinutes: r.gpuMinutes, wallMinutes: r.wallMinutes, ...(r.decision.slot === "lane" ? { session: true } : {}), coverage: r.decision.coverage ?? "B", state: r.decision.state, useful: r.outcome.result === "unknown" ? undefined : r.outcome.result === "useful" }));
}

const BUDGET_PAUSE = "budget: ";

export function prices(d: RunDeps): (alias: string) => PricedModel | undefined {
  return (alias) => {
    const m = d.ctx.registry.models[alias];
    return m ? pricingFor(m, d.piPrices) : undefined;
  };
}

/** The lane's state, up to date with its records. Undefined under a static preset. */
export function laneState(d: RunDeps, lane: string, family?: string, extra?: Evidence[]): StepResult | undefined {
  const cfg = controllerOf(d.ctx);
  if (!cfg) return undefined;
  const now = (d.now?.() ?? new Date()).toISOString();
  // The whole program's checkpoints and bounds are the lane's, not one family's.
  const own = family ? [] : campaignEvidence(d.stateDir, d.ctx, now, d.ledgerFile);
  const scope = readScope(d.stateDir, lane, family, cfg, now);
  if (d.world && scope.world !== d.world) own.push({ id: `environment:${now}`, ts: now, kind: "environment", by: "harness", text: d.world });
  own.push(...changedGround(d.stateDir, scope, own, now));
  return sync(d.stateDir, { lane, family, cfg, now, extra: [...own, ...(extra ?? [])], config: d.ctx.hash, ledgerFile: d.ledgerFile });
}

/** What a decision is made from: read from the store for a live one, rebuilt in memory for a replay. */
export interface Memory {
  scope?: Scope;
  past: Decision[];
  observations: Observation[];
  entries: Entry[];
  /** Runs that ended without an answer. */
  failed?: Set<string>;
}

/** Runs whose end was a failure, by `at`. What is said later of one that did answer does not take its answer away. */
export function failedRuns(rows: StoreRow[], at = "~"): Set<string> {
  const ends = rows.flatMap((r) => (r.type === "outcome" && r.ts <= at ? [r] : []));
  const answered = new Set(ends.flatMap((r) => (r.result === "failed" ? [] : [r.id])));
  return new Set(ends.flatMap((r) => (answered.has(r.id) ? [] : [r.id])));
}

/** The deadline that has passed, in words. A duration counts from the start of the lane's scope, else from its first run. */
export function pastDeadline(ctx: RoutingContext, o: { scope?: Scope; past: Decision[]; lane: string; ts: string }): string | undefined {
  const due = deadlineAt(ctx.runtime.deadline ?? ctx.project.deadline, o.scope?.createdAt ?? o.past.find((p) => p.lane === o.lane)?.ts ?? o.ts);
  return due && o.ts >= due ? `the deadline ${due} has passed` : undefined;
}

/**
 * The decision with what the budget does to the lane: a pure function, so that `route` and a replay cannot differ.
 * `evidence`: the pauses and resumptions it caused, already in the returned scope.
 */
export function decideIn(o: { ctx: RoutingContext; prices: (alias: string) => PricedModel | undefined }, m: Memory, q: Request): { decision: Decision; ask?: Ask; scope?: Scope; evidence: Evidence[] } {
  const bp = budgetPolicy(o.ctx);
  const cfg = controllerOf(o.ctx);
  const evidence: Evidence[] = [];
  let scope = m.scope;
  // Does any model's run still fit, each with the shares it may use? A lane pauses on its budget only when none does.
  const fits = (): string | undefined => {
    let first: string | undefined;
    for (const [k, x] of Object.entries(o.ctx.registry.models)) {
      const cost = x.prefer.length ? estimateRun(k, "", x, o.prices(k), m.observations).usd : null;
      if (cost === null) continue;
      const no = check(m.entries, { id: q.id, ts: q.ts, owner: { assignment: q.id, lane: q.lane, campaign: q.campaign, project: q.project }, amounts: { usd: cost, ...(q.needs ?? {}) }, model: k, frontier: bp.frontier.includes(k), discovery: true, ...(q.parent ? { parent: q.parent } : {}) }, bp.limits, { reserveFraction: bp.policy.reserveFraction });
      if (!no.length) return undefined;
      first ??= no[0].why;
    }
    return first;
  };
  const say = (kind: "paused" | "resumed" | "review-unavailable", text: string): void => {
    const e: Evidence = { id: `${kind}:${q.id}`, ts: q.ts, kind, by: "harness", cause: text, text };
    evidence.push(e);
    scope = step(scope!, [e], cfg!).scope;
  };
  const late = q.override ? undefined : pastDeadline(o.ctx, { scope, past: m.past, lane: q.lane, ts: q.ts });
  // A spent budget pauses the lane with everything it knows; it goes on by itself when there is room, and only then.
  if (scope?.state === "paused" && scope.rest?.reason === "budget" && !late && !fits()) say("resumed", "the budget has room again");
  if (late && scope && !resting(scope.state)) say("paused", `${BUDGET_PAUSE}${late}`);
  const { decision, ask } = decide({ ctx: o.ctx, scope, past: m.past, observations: m.observations, entries: m.entries, prices: o.prices, ...(m.failed ? { failed: m.failed } : {}), late }, q);
  if (decision.refusals?.length && scope && !resting(scope.state) && !q.override) {
    const why = fits();
    if (why) say("paused", `${BUDGET_PAUSE}${why}`);
  }
  // VALIDATE waits for a review: one that cannot take place is no reason to do nothing. The finding stays unadmitted.
  if (decision.unreviewed && scope?.state === "validate") say("review-unavailable", decision.unreviewed);
  return { decision, ask, scope, evidence };
}

/** A run that an overridden one starts is overridden too. */
function withOverride<T extends Pick<Request, "override" | "parent">>(rows: StoreRow[], req: T): T {
  const o = req.override ? undefined : overrideFor(rows, req.parent);
  return o ? { ...req, override: { run: o.id, ...(o.reason ? { reason: o.reason } : {}) } } : req;
}

/** What `route` would answer now: nothing is written and no budget is held. */
export function preview(d: RunDeps, req: Omit<Request, "id" | "ts">): Decision {
  const now = d.now?.() ?? new Date();
  const campaign = req.campaign ?? d.ctx.runtime.campaign ?? d.ctx.project.campaign;
  const rows = readDecisionRows(d.stateDir);
  const q: Request = { ...withOverride(rows, req), ...(campaign ? { campaign } : {}), id: "preview", ts: now.toISOString() };
  const cfg = controllerOf(d.ctx);
  const scope = cfg ? readScope(d.stateDir, q.lane, q.family, cfg, q.ts) : undefined;
  return decideIn({ ctx: d.ctx, prices: prices(d) }, { scope, past: rows.flatMap((r) => (r.type === "decision" ? [r as Decision] : [])), observations: observationsOf(rows), entries: entries(readRows(d.budgetDir ?? routingDir()), now), failed: failedRuns(rows) }, q).decision;
}

/** Decide one assignment and, when it may run, hold its budget. The caller runs it and then calls `finish`. */
export function route(d: RunDeps, req: Omit<Request, "id" | "ts"> & { id?: string }): Decision {
  const now = d.now?.() ?? new Date();
  const ts = now.toISOString();
  const campaign = req.campaign ?? d.ctx.runtime.campaign ?? d.ctx.project.campaign;
  const dir = d.budgetDir ?? routingDir();
  const rows = readDecisionRows(d.stateDir);
  const q: Request = { ...withOverride(rows, req), ...(campaign ? { campaign } : {}), id: req.id ?? d.newId?.() ?? defaultId(now), ts };
  const past = rows.flatMap((r) => (r.type === "decision" ? [r as Decision] : []));
  const observations = observationsOf(rows);
  const bp = budgetOf(d.ctx, q.override);
  const scope = laneState(d, q.lane, q.family)?.scope;
  const attempt = () => decideIn({ ctx: d.ctx, prices: prices(d) }, { scope, past, observations, entries: entries(readRows(dir), now), failed: failedRuns(rows) }, q);
  let r = attempt();
  // Checked again under the lock: another lane may have taken the last of the budget since, and then it decides anew.
  if (r.ask && reserve(dir, r.ask, bp.limits, r.ask.model ? bp.policy : {}).length) {
    r = attempt();
    if (r.ask && reserve(dir, r.ask, bp.limits, r.ask.model ? bp.policy : {}).length) throw new Error(`${q.id}: the budget changed twice while this run was being decided; ask again`);
  }
  if (r.evidence.length) laneState(d, q.lane, q.family, r.evidence);
  appendRow(d.stateDir, { type: "decision", ...r.decision });
  const { route: _r, remaining: _m, alternatives: _a, request: _q, ...short } = r.decision;
  d.trace?.emit("routing", short);
  return r.decision;
}

export interface Used {
  requests?: Tokens[];
  /** A cost the CLI itself reported, or one already on record: taken over the price of the tokens. */
  cost?: Cost;
  wallMinutes?: number;
  gpuMinutes?: number;
  experiments?: number;
  quota?: number;
  result?: Result;
  kind?: string;
  text?: string;
  refs?: string[];
}

const total = (ts: Tokens[]): Tokens => ts.reduce((a, t) => ({ input: a.input + t.input, cacheRead: (a.cacheRead ?? 0) + (t.cacheRead ?? 0), cacheWrite: (a.cacheWrite ?? 0) + (t.cacheWrite ?? 0), output: a.output + t.output, reasoning: (a.reasoning ?? 0) + (t.reasoning ?? 0) }), { input: 0, output: 0 } as Tokens);

/** What a run counts for by having started, whatever it uses. */
export const startsOf = (ctx: RoutingContext, d: Decision): Amounts => ({ ...(d.escalation ? { escalations: 1 } : {}), ...(d.model && budgetPolicy(ctx).frontier.includes(d.model) ? { specialists: 1 } : {}) });

/** The end of a routed run: its use in place of its reservation, and its outcome. Anything not known stays unknown. */
export function finish(d: RunDeps, decision: Decision, u: Used): Outcome {
  const ts = (d.now?.() ?? new Date()).toISOString();
  const dir = d.budgetDir ?? routingDir();
  const cost: Cost = decision.action === "tool" ? { usd: 0, kind: "billed" } : (u.cost ?? (u.requests ? costOf(prices(d)(decision.model!), u.requests) : { usd: null, kind: "unknown" }));
  const tokens = u.requests ? total(u.requests) : undefined;
  const amounts: Amounts = { ...(cost.usd !== null ? { usd: cost.usd } : {}), ...(tokens ? { inputTokens: tokens.input + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0), outputTokens: tokens.output } : {}), ...(u.gpuMinutes !== undefined ? { gpuMinutes: u.gpuMinutes } : {}), ...(u.wallMinutes !== undefined ? { wallMinutes: u.wallMinutes } : {}), ...(u.experiments !== undefined ? { experiments: u.experiments } : {}), ...(u.quota !== undefined ? { quota: u.quota } : {}), ...startsOf(d.ctx, decision) };
  const unknown: BudgetKey[] = [...(cost.usd === null ? (["usd"] as const) : []), ...(u.gpuMinutes === undefined ? (["gpuMinutes"] as const) : []), ...(u.experiments === undefined ? (["experiments"] as const) : []), ...(u.wallMinutes === undefined ? (["wallMinutes"] as const) : [])];
  settle(dir, decision.id, ts, amounts, { unknown });
  const o: Outcome = { type: "outcome", id: decision.id, ts, result: u.result ?? "unknown", usd: cost.usd, costKind: cost.kind, ...(tokens ? { tokens } : {}), ...(u.quota !== undefined ? { quota: u.quota } : {}), ...(u.wallMinutes !== undefined ? { wallMinutes: u.wallMinutes } : {}), ...(u.gpuMinutes !== undefined ? { gpuMinutes: u.gpuMinutes } : {}), ...(u.experiments !== undefined ? { experiments: u.experiments } : {}), ...(u.kind ? { kind: u.kind } : {}), ...(u.text ? { text: u.text.slice(0, 400) } : {}), ...(u.refs?.length ? { refs: u.refs } : {}) };
  appendRow(d.stateDir, o);
  d.trace?.emit("routing-outcome", { ...o, type: undefined });
  if (decision.action === "run" && decision.state) {
    const family = decision.scope.includes("/") ? decision.scope.slice(decision.scope.indexOf("/") + 1) : undefined;
    laneState(d, decision.lane, family, [{ id: `run:${decision.id}`, ts, kind: "assignment-ended", by: "harness", model: decision.model, began: decision.state as Evidence["began"] }]);
  }
  return o;
}

/** A decided run that never started gives its reservation back. */
export function cancel(d: RunDeps, decision: Decision, why: string): void {
  const ts = (d.now?.() ?? new Date()).toISOString();
  release(d.budgetDir ?? routingDir(), decision.id, ts, why);
  appendRow(d.stateDir, { type: "outcome", id: decision.id, ts, result: "unknown", usd: 0, text: `did not start: ${why}` });
}

export const hasRouting = (stateDir: string): boolean => fs.existsSync(`${stateDir}/routing`);
