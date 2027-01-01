/**
 * The adaptive preset's controller (docs/routing.md "Adaptive"): a state per scope, a scope being a lane or one
 * hypothesis family in it, moved only by recorded evidence. It is a pure fold: the same evidence and configuration
 * give the same states, so a restart, a replay (`loom-pi routing simulate`) and a test all run this code. No model
 * chooses a model here; an agent can hand in evidence, and what it asserts needs a reference to a record.
 *
 * Moving up (to a state that costs more) is held back by hysteresis, a daily cap and, for DISCOVER, the demand for new
 * evidence. Moving down is never held: once the uncertainty is resolved, a strong model has nothing left to do.
 */

import type { Adaptive, AdaptiveState, PolicyState, Preference } from "./schema.ts";

export const EVIDENCE_KINDS = [
  "scoped", // triage found: established / criteria / bounded, or openEnded / beyondKnown
  "failure", // an approach failed for a cause
  "kept", // an improvement was accepted
  "discrepancy", // predicted against measured
  "spec-suspect", // proof failures point at the specification or model
  "composition-regression", // two good changes regress together
  "mechanism-mismatch", // the generated code or the mechanism is not the intended one
  "understood", // the mechanism is understood: bounded fix, acceptance criteria
  "region-exhausted", // the search region is used up, with support
  "assumption-revision", // an important assumption must change
  "new-mechanism-needed",
  "unexplained-bottleneck",
  "finding", // a novel, actionable hypothesis, bound or mechanism
  "round-empty", // a discovery round produced nothing actionable
  "admitted", // review passed: admission requirements met, a plan exists
  "objection", // review found an unresolved assumption, contradiction or weakness
  "satisfied", // the objective is met
  "concluded", // a justified conclusion that it cannot or should not be
  "blocked", // a dependency, model, quota or budget is missing
  "unblocked",
  "reopened",
  "assignment-ended", // a routed run finished
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export interface Evidence {
  /** The record it comes from (`ledger:e...`, `decision:...`): each is counted once. */
  id: string;
  ts: string;
  kind: EvidenceKind;
  /** harness: derived from the harness's records. agent: asserted, and needs `refs`. user: the operator's word. */
  by: "harness" | "agent" | "user";
  text?: string;
  /** Records, files or measurements behind it. */
  refs?: string[];
  /** failure, kept: the hypothesis family tried, so that retries and parameter changes of one count once. */
  approach?: string;
  /** failure: the cause, normalised (lib/streak.ts causeKey). blocked: what is missing. */
  cause?: string;
  established?: boolean;
  criteria?: boolean;
  bounded?: boolean;
  openEnded?: boolean;
  beyondKnown?: boolean;
  /** discrepancy: percent. `sigma` is the combined standard uncertainty; without it nothing can be called a discrepancy. */
  predicted?: number;
  measured?: number;
  sigma?: number;
  /** objection: where the work goes back to. */
  to?: "investigate" | "discover";
  plan?: boolean;
  /** finding: the author's model. admitted, objection: the reviewer's. assignment-ended: the model that ran. */
  model?: string;
}

export interface Transition {
  ts: string;
  from: AdaptiveState;
  to: AdaptiveState;
  rule: string;
  reason: string;
  evidence: string[];
  /** A move to a state that costs more. */
  up: boolean;
}

export interface Scope {
  v: 1;
  key: string;
  lane: string;
  family?: string;
  state: AdaptiveState;
  createdAt: string;
  since: string;
  /** Runs finished in this state, and how many of them were a frontier model's. */
  assignments: number;
  specialists: number;
  /** DISCOVER rounds used in this scope. */
  discoverRounds: number;
  /** Evidence since the state was entered: what its rules are judged on. */
  open: Evidence[];
  seen: string[];
  history: Transition[];
  /** How often each trigger (rule and cause) has moved the scope up: the same one again and again is a circle. */
  triggers: Record<string, number>;
  /** Approaches that failed, with their causes: never assigned again as they were. */
  failed: Array<{ approach: string; cause: string; evidence: string }>;
  /** In VALIDATE: the model that wrote the finding under review. */
  author?: string;
  /** `resume`: what the state had gathered when something went missing, put back when it returns. */
  blocked?: { condition: string; from: AdaptiveState; since: string; recheckAt?: string; resume?: Pick<Scope, "open" | "assignments" | "specialists" | "author"> };
}

export interface ControllerCfg {
  distinctFailureThreshold: number;
  minAssignmentsBeforeReturn: number;
  maxTransitionsPerDay: number;
  maxSpecialistAssignments: number;
  maxDiscoverRounds: number;
  maxSameTrigger: number;
  discrepancySigmas: number;
  blockedRecheckMinutes: number;
  frontier: string[];
}

export function controllerCfg(a: Adaptive, preference: Preference): ControllerCfg {
  return { ...a.stability, distinctFailureThreshold: a.preferences[preference].distinctFailureThreshold ?? a.routing.distinctFailureThreshold, frontier: a.frontier.models };
}

export const scopeKey = (lane: string, family?: string) => [lane, family].filter(Boolean).map((s) => s!.toLowerCase().replace(/[^a-z0-9@:._-]+/g, "-")).join("/");

export function newScope(lane: string, ts: string, family?: string): Scope {
  return { v: 1, key: scopeKey(lane, family), lane, ...(family ? { family } : {}), state: "triage", createdAt: ts, since: ts, assignments: 0, specialists: 0, discoverRounds: 0, open: [], seen: [], history: [], triggers: {}, failed: [] };
}

/** What is wrong with a piece of evidence, or undefined. An agent's claim without a record behind it moves nothing. */
export function evidenceError(e: Evidence): string | undefined {
  if (!(EVIDENCE_KINDS as readonly string[]).includes(e.kind)) return `no evidence kind ${e.kind} (${EVIDENCE_KINDS.join(", ")})`;
  if (!e.id || Number.isNaN(Date.parse(e.ts))) return "evidence needs an id and a time";
  if (e.by === "agent" && !e.refs?.length && e.kind !== "assignment-ended") return `${e.kind}: give refs, the records, files or measurements behind it`;
  if (e.kind === "failure" && (!e.approach || !e.cause)) return "failure: needs its approach and cause";
  if (e.kind === "blocked" && !e.cause) return "blocked: needs its cause, what is missing";
  if (e.kind === "discrepancy" && (e.predicted === undefined || e.measured === undefined)) return "discrepancy: needs predicted and measured";
  return undefined;
}

/** States by cost: a move to a higher one is an escalation. */
const COST: Record<AdaptiveState, number> = { complete: 0, blocked: 0, exploit: 1, triage: 2, investigate: 2, validate: 2, discover: 3 };

/** An escalation: to a costlier state. Coming back from BLOCKED or COMPLETE is not one. */
const isUp = (from: AdaptiveState, to: AdaptiveState) => COST[from] > 0 && COST[to] > COST[from];

interface Fired {
  to: AdaptiveState;
  rule: string;
  reason: string;
  evidence: string[];
  cause?: string;
}

/** Distinct approaches that failed for one cause since the last keep: the largest such group. */
export function distinctFailures(open: Evidence[]): { cause?: string; approaches: string[]; evidence: string[] } {
  const last = open.map((e) => e.kind).lastIndexOf("kept");
  const by = new Map<string, Map<string, string>>();
  for (const e of open.slice(last + 1)) {
    if (e.kind !== "failure") continue;
    const m = by.get(e.cause!) ?? new Map<string, string>();
    if (!m.has(e.approach!)) m.set(e.approach!, e.id);
    by.set(e.cause!, m);
  }
  let best: { cause?: string; approaches: string[]; evidence: string[] } = { approaches: [], evidence: [] };
  for (const [cause, m] of by) if (m.size > best.approaches.length) best = { cause, approaches: [...m.keys()], evidence: [...m.values()] };
  return best;
}

export const isDiscrepancy = (e: Evidence, sigmas: number): boolean => e.kind === "discrepancy" && !!e.sigma && Math.abs(e.measured! - e.predicted!) > sigmas * e.sigma;

/** The rule that the evidence since the state was entered meets, if any (docs/routing.md lists them by state). */
function fired(s: Scope, c: ControllerCfg): Fired | undefined {
  const last = (...kinds: EvidenceKind[]) => s.open.findLast((e) => kinds.includes(e.kind));
  const on = (e: Evidence | undefined, to: AdaptiveState, rule: string, reason: string): Fired | undefined => (e ? { to, rule, reason: e.text ? `${reason}: ${e.text}` : reason, evidence: [e.id], cause: e.cause } : undefined);

  const done = on(last("satisfied"), "complete", "objective-met", "the objective is met") ?? on(last("concluded"), "complete", "concluded", "a justified conclusion was reached");
  if (done) return done;
  const block = last("blocked");
  if (block) return on(block, "blocked", "blocked", `missing: ${block.cause}`);

  if (s.state === "triage") {
    const facts = s.open.filter((e) => e.kind === "scoped");
    const fact = (k: "established" | "criteria" | "bounded" | "openEnded" | "beyondKnown") => facts.findLast((e) => e[k] !== undefined)?.[k];
    const ids = facts.map((e) => e.id);
    if (fact("beyondKnown")) return { to: "discover", rule: "beyond-known-mechanisms", reason: "the known mechanisms cannot reach the objective", evidence: ids };
    if (fact("openEnded")) return { to: "discover", rule: "open-ended", reason: "the question is open-ended", evidence: ids };
    if (fact("established") && fact("criteria") && fact("bounded")) return { to: "exploit", rule: "bounded-known-work", reason: "an established family, acceptance criteria and a bounded objective", evidence: ids };
    return undefined;
  }
  if (s.state === "exploit") {
    const d = distinctFailures(s.open);
    if (d.approaches.length >= c.distinctFailureThreshold) return { to: "investigate", rule: "distinct-failures", reason: `${d.approaches.length} distinct approaches failed alike (${d.cause}): ${d.approaches.join(", ")}`, evidence: d.evidence, cause: d.cause };
    const disc = s.open.findLast((e) => isDiscrepancy(e, c.discrepancySigmas));
    if (disc) return { to: "investigate", rule: "discrepancy", reason: `predicted ${disc.predicted}, measured ${disc.measured}, ${(Math.abs(disc.measured! - disc.predicted!) / disc.sigma!).toFixed(1)} sigma apart`, evidence: [disc.id], cause: disc.approach };
    return (
      on(last("spec-suspect"), "investigate", "spec-suspect", "the specification or model is in doubt") ??
      on(last("composition-regression"), "investigate", "composition-regression", "changes that were good alone regress together") ??
      on(last("mechanism-mismatch"), "investigate", "mechanism-mismatch", "the code does not do what the mechanism intends")
    );
  }
  if (s.state === "investigate") {
    const u = last("understood");
    if (u?.bounded && u.criteria) return on(u, "exploit", "understood", "the mechanism is understood, the fix bounded, its acceptance criteria there");
    return (
      on(last("region-exhausted"), "discover", "region-exhausted", "the search region is used up") ??
      on(last("assumption-revision"), "discover", "assumption-revision", "an important assumption must be revised") ??
      on(last("new-mechanism-needed"), "discover", "new-mechanism-needed", "what remains needs a new mechanism") ??
      on(last("unexplained-bottleneck"), "discover", "unexplained-bottleneck", "a large bottleneck stays unexplained after investigation")
    );
  }
  if (s.state === "discover") return on(last("finding"), "validate", "finding", "an actionable finding") ?? on(last("round-empty"), "blocked", "round-empty", "the discovery round gave nothing to act on; another needs new evidence");
  if (s.state === "validate") {
    const o = last("objection");
    const a = last("admitted");
    // The later word counts: an objection answered by a new review, or an admission withdrawn.
    if (o && (!a || s.open.indexOf(o) > s.open.indexOf(a))) return on(o, o.to ?? "investigate", "objection", "the review found an unresolved weakness");
    if (a?.plan) return on(a, "exploit", "admitted", "the review passed and a plan exists");
  }
  return undefined;
}

export interface StepResult {
  scope: Scope;
  transitions: Transition[];
  /** Moves the evidence asks for that are held back, and why. They are judged again with the next evidence. */
  held: Array<{ to: AdaptiveState; rule: string; why: string }>;
  refused: Array<{ id: string; why: string }>;
}

/** Why a move up is held back, or undefined. */
function heldBy(s: Scope, f: Fired, ts: string, c: ControllerCfg): string | undefined {
  const day = ts.slice(0, 10);
  const today = s.history.filter((t) => t.up && t.ts.slice(0, 10) === day).length;
  if (today >= c.maxTransitionsPerDay) return `${today} escalations today, the most allowed`;
  // A review's objection does not wait: nothing else is left to run in VALIDATE.
  const prev = s.history.at(-1);
  if (f.rule !== "objection" && prev?.from === f.to && s.assignments < c.minAssignmentsBeforeReturn) return `back to ${f.to} only after ${c.minAssignmentsBeforeReturn} runs in ${s.state} (${s.assignments} so far)`;
  return undefined;
}

/** Evidence, oldest first, into a scope. The input is not changed. */
export function step(scope: Scope, evidence: Evidence[], c: ControllerCfg): StepResult {
  let s: Scope = structuredClone(scope);
  const out: StepResult = { scope: s, transitions: [], held: [], refused: [] };
  const seen = new Set(s.seen);
  for (const e of evidence) {
    if (seen.has(e.id)) continue;
    const bad = evidenceError(e);
    if (bad) {
      out.refused.push({ id: e.id, why: bad });
      continue;
    }
    if (e.kind === "admitted" && e.model) {
      if (s.state === "validate" && s.author === e.model) {
        out.refused.push({ id: e.id, why: `${e.model} wrote the finding: its own review does not admit it` });
        continue;
      }
    }
    seen.add(e.id);
    s.seen.push(e.id);
    if (e.kind === "failure" && !s.failed.some((x) => x.approach === e.approach && x.cause === e.cause)) s.failed.push({ approach: e.approach!, cause: e.cause!, evidence: e.id });
    if (e.kind === "assignment-ended") {
      s.assignments++;
      if (e.model && c.frontier.includes(e.model)) s.specialists++;
    } else s.open.push(e);
    out.held = [];
    s = advance(s, e, c, out);
  }
  out.scope = s;
  return out;
}

function advance(s: Scope, e: Evidence, c: ControllerCfg, out: StepResult): Scope {
  const go = (f: Fired): void => {
    const up = isUp(s.state, f.to);
    const t: Transition = { ts: e.ts, from: s.state, to: f.to, rule: f.rule, reason: f.reason, evidence: f.evidence, up };
    if (up) {
      const k = [f.rule, f.cause].filter(Boolean).join(" | ");
      s.triggers[k] = (s.triggers[k] ?? 0) + 1;
    }
    if (f.to === "discover") s.discoverRounds++;
    const resume = f.rule === "unblocked" ? s.blocked?.resume : undefined;
    if (f.to === "blocked") {
      const kept = f.rule === "blocked" ? { resume: { open: s.open.filter((x) => x.kind !== "blocked"), assignments: s.assignments, specialists: s.specialists, author: s.author } } : {};
      s.blocked = { condition: f.reason, from: s.state, since: e.ts, recheckAt: new Date(Date.parse(e.ts) + c.blockedRecheckMinutes * 60_000).toISOString(), ...kept };
    } else delete s.blocked;
    s.author = f.to === "validate" ? s.open.findLast((x) => x.kind === "finding")?.model : undefined;
    s.history.push(t);
    out.transitions.push(t);
    s.state = f.to;
    s.since = e.ts;
    s.assignments = resume?.assignments ?? 0;
    s.specialists = resume?.specialists ?? 0;
    s.open = resume?.open ?? [];
    if (resume?.author) s.author = resume.author;
    if (!s.author) delete s.author;
  };
  if (s.state === "complete") {
    if (e.kind === "reopened") go({ to: "triage", rule: "reopened", reason: e.text ?? "reopened", evidence: [e.id] });
    return s;
  }
  if (s.state === "blocked") {
    // A discovery round that gave nothing waits for a record it did not have; anything else for its condition to clear.
    const back = s.blocked?.from ?? "triage";
    const waitsForEvidence = ["round-empty", "discover-rounds", "circle"].includes(s.history.at(-1)?.rule ?? "");
    if (e.kind === "satisfied" || e.kind === "concluded") go({ to: "complete", rule: e.kind === "satisfied" ? "objective-met" : "concluded", reason: e.text ?? e.kind, evidence: [e.id] });
    else if (e.kind === "unblocked" && (!waitsForEvidence || e.by === "user")) go({ to: back, rule: "unblocked", reason: e.text ?? "the blocking condition is gone", evidence: [e.id] });
    else if (waitsForEvidence && e.refs?.length && ["discrepancy", "spec-suspect", "mechanism-mismatch", "composition-regression", "assumption-revision", "understood", "kept"].includes(e.kind)) go({ to: "investigate", rule: "new-evidence", reason: e.text ?? `new evidence: ${e.kind}`, evidence: [e.id] });
    return s;
  }
  const f = fired(s, c);
  if (!f) return s;
  if (isUp(s.state, f.to)) {
    const k = [f.rule, f.cause].filter(Boolean).join(" | ");
    if ((s.triggers[k] ?? 0) >= c.maxSameTrigger) {
      go({ to: "blocked", rule: "circle", reason: `${f.rule} came up again after ${s.triggers[k]} escalations for it (${f.reason}); another needs new evidence`, evidence: f.evidence });
      return s;
    }
    const why = heldBy(s, f, e.ts, c);
    if (why) {
      out.held.push({ to: f.to, rule: f.rule, why });
      return s;
    }
  }
  if (f.to === "discover") {
    if (s.discoverRounds >= c.maxDiscoverRounds) {
      go({ to: "blocked", rule: "discover-rounds", reason: `${s.discoverRounds} discovery rounds used, the most allowed for one scope`, evidence: f.evidence });
      return s;
    }
    if (s.discoverRounds > 0 && !s.open.some((x) => f.evidence.includes(x.id) && x.refs?.length)) {
      out.held.push({ to: f.to, rule: f.rule, why: `round ${s.discoverRounds + 1} needs evidence with a record behind it, not only that the target is hard` });
      return s;
    }
  }
  go(f);
  return s;
}

/** The policy state work in this scope runs under, or undefined when nothing runs (complete, blocked). */
export const policyState = (s: Scope): PolicyState | undefined => (s.state === "complete" || s.state === "blocked" ? undefined : s.state);

/** What a stronger model hands back: the questions of docs/routing.md "Handing back", answered on the record. */
export interface Handback {
  /** The uncertainty that was resolved; absent when it was not. */
  resolved?: string;
  /** The artifact: a plan, bound, specification, patch (a path or record id). */
  artifact?: string;
  /** What remains, if it is bounded. */
  bounded?: string;
  /** How the next result is accepted: a formal check, a gate, a measurement. */
  criteria?: string;
  /** A harness tool that can do the rest. */
  tool?: string;
}

/** Where the work goes after an escalation: a tool, the cheaper model, or back with what is missing. */
export function handback(h: Handback): { next: "tool" | "cheaper" | "same"; why: string; missing: string[] } {
  const missing = (["resolved", "artifact", "bounded", "criteria"] as const).filter((k) => !h[k]);
  if (h.tool && h.bounded) return { next: "tool", why: `${h.tool} can do what remains`, missing };
  if (!missing.length) return { next: "cheaper", why: "the uncertainty is resolved and what remains is bounded, with its acceptance criteria", missing };
  return { next: "same", why: `not ready to hand back: no ${missing.join(", no ")}`, missing };
}

/** The evidence a handback is, in the state it was given in. */
export function handbackEvidence(state: AdaptiveState, h: Handback, o: { id: string; ts: string; model?: string }): Evidence | undefined {
  if (!h.artifact) return undefined;
  const base = { id: o.id, ts: o.ts, by: "agent" as const, refs: [h.artifact], text: h.resolved ?? h.bounded, model: o.model };
  if (state === "discover") return { ...base, kind: "finding" };
  if (state === "investigate" && h.resolved && h.bounded && h.criteria) return { ...base, kind: "understood", bounded: true, criteria: true };
  return undefined;
}
