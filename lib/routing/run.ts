/**
 * A routed run from start to end (docs/routing.md "A decision"): `route` brings the lane's state up to date, decides,
 * reserves the budget and writes the decision down; `finish` settles the reservation with what was used and records the
 * outcome. Everything that starts a model goes through these two when a preset is set.
 */

import * as fs from "node:fs";
import type { Trace } from "../trace.ts";
import { type ControllerCfg, type Evidence, type Scope, type StepResult, controllerCfg, resting } from "./adaptive.ts";
import { campaignEvidence, deadlineAt } from "./campaign.ts";
import { type Amounts, check, entries, readRows, release, reserve, routingDir, settle } from "./budget.ts";
import { type Decision, type Request, budgetPolicy, decide } from "./decide.ts";
import { type Cost, type PricedModel, type Tokens, costOf, estimateRun, pricingFor } from "./economics.ts";
import type { Observation } from "./learn.ts";
import type { RoutingContext } from "./resolve.ts";
import type { BudgetKey } from "./schema.ts";
import { type Outcome, type Result, type StoreRow, appendRow, pastRuns, readDecisionRows, sync } from "./store.ts";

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
}

let n = 0;
const defaultId = (now: Date) => `r${now.getTime().toString(36)}-${process.pid.toString(36)}${(n++).toString(36)}`;

export const controllerOf = (ctx: RoutingContext): ControllerCfg | undefined => (ctx.adaptive ? controllerCfg(ctx.adaptive.preset.adaptive!, ctx.adaptive.preference) : undefined);

export function observationsOf(rows: StoreRow[]): Observation[] {
  return pastRuns(rows).map((r) => ({ model: r.model, role: r.role, usd: r.usd, tokens: r.tokens, gpuMinutes: r.gpuMinutes, wallMinutes: r.wallMinutes, coverage: r.decision.coverage ?? "B", state: r.decision.state, useful: r.outcome.result === "unknown" ? undefined : r.outcome.result === "useful" }));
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
  return sync(d.stateDir, { lane, family, cfg, now, extra: [...own, ...(extra ?? [])], config: d.ctx.hash, ledgerFile: d.ledgerFile });
}

/** Decide one assignment and, when it may run, hold its budget. The caller runs it and then calls `finish`. */
export function route(d: RunDeps, req: Omit<Request, "id" | "ts"> & { id?: string }): Decision {
  const now = d.now?.() ?? new Date();
  const ts = now.toISOString();
  const q: Request = { ...req, campaign: req.campaign ?? d.ctx.runtime.campaign ?? d.ctx.project.campaign, id: req.id ?? d.newId?.() ?? defaultId(now), ts };
  const dir = d.budgetDir ?? routingDir();
  const rows = readDecisionRows(d.stateDir);
  const past = rows.flatMap((r) => (r.type === "decision" ? [r as Decision] : []));
  const observations = observationsOf(rows);
  const price = prices(d);
  const bp = budgetPolicy(d.ctx);
  let scope: Scope | undefined = laneState(d, q.lane, q.family)?.scope;

  // Does even the cheapest run fit? A lane pauses on its budget only when nothing does.
  const fits = (): string | undefined => {
    const costs = Object.entries(d.ctx.registry.models).filter(([, m]) => m.prefer.length).map(([k, m]) => estimateRun(k, "", m, price(k), observations).usd).filter((x): x is number => x !== null);
    const least: Amounts = costs.length ? { usd: Math.min(...costs) } : {};
    const no = check(entries(readRows(dir), now), { id: q.id, ts, owner: { assignment: q.id, lane: q.lane, campaign: q.campaign, project: q.project }, amounts: { ...least, ...(q.needs ?? {}) }, frontier: true, discovery: true }, bp.limits);
    return no[0]?.why;
  };
  const evidence = (kind: "paused" | "resumed", text: string): void => {
    scope = laneState(d, q.lane, q.family, [{ id: `${kind}:${q.id}`, ts, kind, by: "harness", cause: text, text }])?.scope;
  };
  const due = deadlineAt(d.ctx.runtime.deadline ?? d.ctx.project.deadline, scope?.createdAt ?? ts);
  const late = due && ts >= due ? `the deadline ${due} has passed` : undefined;
  // A spent budget pauses the lane with everything it knows; it goes on by itself when there is room, and only then.
  if (scope?.state === "paused" && scope.rest?.reason === "budget" && !late && !fits()) evidence("resumed", "the budget has room again");
  if (late && scope && !resting(scope.state)) evidence("paused", `${BUDGET_PAUSE}${late}`);

  let { decision, ask } = decide({ ctx: d.ctx, scope, past, observations, entries: entries(readRows(dir), now), prices: price }, q);
  if (ask) {
    // Checked again under the lock: another lane may have taken the last of it since.
    const no = reserve(dir, ask, bp.limits, bp.policy);
    if (no.length) decision = { ...decision, action: "refuse", reasons: [...no.map((r) => r.why), ...decision.reasons], refusals: no };
  }
  if (decision.refusals?.length && scope && !resting(scope.state)) {
    const why = fits();
    if (why) evidence("paused", `${BUDGET_PAUSE}${why}`);
  }
  appendRow(d.stateDir, { type: "decision", ...decision });
  const { route: _r, remaining: _m, alternatives: _a, ...short } = decision;
  d.trace?.emit("routing", short);
  return decision;
}

export interface Used {
  requests?: Tokens[];
  /** A cost the CLI itself reported, when its tokens are not known. */
  usd?: number;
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

/** The end of a routed run: its use in place of its reservation, and its outcome. Anything not known stays unknown. */
export function finish(d: RunDeps, decision: Decision, u: Used): Outcome {
  const ts = (d.now?.() ?? new Date()).toISOString();
  const dir = d.budgetDir ?? routingDir();
  const cost: Cost = decision.action === "tool" ? { usd: 0, kind: "billed" } : u.requests ? costOf(prices(d)(decision.model!), u.requests) : u.usd !== undefined ? { usd: u.usd, kind: "estimated" } : { usd: null, kind: "unknown" };
  const tokens = u.requests ? total(u.requests) : undefined;
  const amounts: Amounts = { ...(cost.usd !== null ? { usd: cost.usd } : {}), ...(tokens ? { inputTokens: tokens.input + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0), outputTokens: tokens.output } : {}), ...(u.gpuMinutes !== undefined ? { gpuMinutes: u.gpuMinutes } : {}), ...(u.wallMinutes !== undefined ? { wallMinutes: u.wallMinutes } : {}), ...(u.experiments !== undefined ? { experiments: u.experiments } : {}), ...(u.quota !== undefined ? { quota: u.quota } : {}), ...(decision.escalation ? { escalations: 1 } : {}), ...(decision.model && budgetPolicy(d.ctx).frontier.includes(decision.model) ? { specialists: 1 } : {}) };
  const unknown: BudgetKey[] = [...(cost.usd === null ? (["usd"] as const) : []), ...(u.gpuMinutes === undefined ? (["gpuMinutes"] as const) : []), ...(u.experiments === undefined ? (["experiments"] as const) : []), ...(u.wallMinutes === undefined ? (["wallMinutes"] as const) : [])];
  settle(dir, decision.id, ts, amounts, unknown);
  const o: Outcome = { type: "outcome", id: decision.id, ts, result: u.result ?? "unknown", usd: cost.usd, costKind: cost.kind, ...(tokens ? { tokens } : {}), ...(u.quota !== undefined ? { quota: u.quota } : {}), ...(u.wallMinutes !== undefined ? { wallMinutes: u.wallMinutes } : {}), ...(u.gpuMinutes !== undefined ? { gpuMinutes: u.gpuMinutes } : {}), ...(u.experiments !== undefined ? { experiments: u.experiments } : {}), ...(u.kind ? { kind: u.kind } : {}), ...(u.text ? { text: u.text.slice(0, 400) } : {}), ...(u.refs?.length ? { refs: u.refs } : {}) };
  appendRow(d.stateDir, o);
  d.trace?.emit("routing-outcome", { ...o, type: undefined });
  if (decision.action === "run" && decision.state) {
    const family = decision.scope.includes("/") ? decision.scope.slice(decision.scope.indexOf("/") + 1) : undefined;
    laneState(d, decision.lane, family, [{ id: `run:${decision.id}`, ts, kind: "assignment-ended", by: "harness", model: decision.model }]);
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
