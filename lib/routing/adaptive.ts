/**
 * The adaptive preset's controller (docs/routing.md "Adaptive"): a state per scope, a scope being a lane or one
 * hypothesis family in it, moved only by recorded evidence. It is a pure fold: the same evidence and configuration
 * give the same states, so a restart, a replay (`loom-pi routing simulate`) and a test all run this code. No model
 * chooses a model here; an agent can hand in evidence, and what it asserts needs a reference to a record.
 *
 * Moving up (to a state that costs more) is held back by hysteresis, a daily cap and, for DISCOVER, the demand for new
 * evidence. Moving down is never held: once the uncertainty is resolved, a strong model has nothing left to do.
 *
 * The goal is the fastest correct implementation there can be, so no state means "good enough". A checkpoint (a target
 * met, a reference beaten, a share of a roofline) is recorded and moves nothing. Work rests in one of four states that
 * say why: paused (budget, operator, or no justified action now), blocked (something outside is missing), exhausted
 * (under the current assumptions, every level searched) and optimal (proven, for the scope the proof names); and each
 * is left again when what it rested on changes.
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
  "review-unavailable", // no model that did not work on it is left to review a finding: it waits, the lane goes on
  "checkpoint", // a target, reference or share of a roofline was reached: recorded, never an end
  "saturated", // one level of the search is used up, with support
  "exhausted", // the scope is used up under its current assumptions: every level, with what stays open recorded
  "optimal", // computed from proven bounds, never asserted
  "paused", // the budget is spent, or the operator stops it
  "resumed",
  "blocked", // a dependency, model or quota is missing
  "unblocked",
  "reopened", // by the harness: the champion or a bound that a rest stood on changed (`level`: up to which)
  "environment", // by the harness: the SDK and machine the lane works with; another than before reopens what rests on them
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
  /** The routed run it came from: what a specialist's answer was turned into. */
  run?: string;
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
  /** saturated, kept: the level of the search (LEVELS). */
  level?: Level;
  /** objection: where the work goes back to. */
  to?: "investigate" | "discover";
  /** assignment-ended: the state the run was decided in. One that ends after the lane moved on counts for neither. */
  began?: AdaptiveState;
  /** blocked: what would lift it, when that is more than a look after blockedRecheckMinutes. */
  until?: string;
  plan?: boolean;
  /** finding: the author's model. admitted, objection: the reviewer's. assignment-ended: the model that ran. */
  model?: string;
}

/** Where an optimization acts. A level that gives nothing more opens the next; a higher one need not wait for it. */
export const LEVELS = ["parameters", "kernel", "dataflow", "architecture", "algorithm"] as const;
export type Level = 0 | 1 | 2 | 3 | 4;

/** What a discovery round asks for. One that finds nothing is followed by another question, not the same one. */
export const DIRECTIONS = ["mechanism", "bound", "assumptions"] as const;
export type Direction = (typeof DIRECTIONS)[number];

export type RestReason = "budget" | "operator" | "no-justified-action";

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
  /** Runs finished in this state, and how many of them were a frontier model's since one was handed back. */
  assignments: number;
  specialists: number;
  /** Trials and lever conclusions in this state: the lane's own work counts as work (absent in older files). */
  trials?: number;
  /** DISCOVER rounds since the last accepted improvement: a campaign has no number of rounds after which it is over. */
  discoverRounds: number;
  /** Levels whose search is used up, by the evidence for it. An accepted change at a higher level opens the lower ones. */
  saturated: Partial<Record<Level, string>>;
  checkpoints: Array<{ ts: string; text: string; evidence: string }>;
  /** Evidence since the state was entered: what its rules are judged on. */
  open: Evidence[];
  seen: string[];
  /** The SDK and machine it was last worked on with. */
  world?: string;
  history: Transition[];
  /** How often each trigger (rule and cause) has moved the scope up: the same one again and again is a circle. */
  triggers: Record<string, number>;
  /** Approaches that failed, with their causes: never assigned again as they were. */
  failed: Array<{ approach: string; cause: string; evidence: string }>;
  /** In VALIDATE: the finding under review, and the model that wrote it. */
  reviewing?: string;
  author?: string;
  /** Why nothing runs (paused, blocked, exhausted, optimal). `resume`: what the state had gathered, put back when it goes on. */
  rest?: { condition: string; from: AdaptiveState; since: string; reason?: RestReason; recheckAt?: string; until?: string; resume?: Pick<Scope, "open" | "assignments" | "specialists" | "trials" | "author"> };
}

export interface ControllerCfg {
  distinctFailureThreshold: number;
  minAssignmentsBeforeReturn: number;
  maxTransitionsPerDay: number;
  maxSpecialistAssignments: number;
  maxDiscoverRounds: number;
  maxSameTrigger: number;
  saturationAttempts: number;
  discrepancySigmas: number;
  blockedRecheckMinutes: number;
  frontier: string[];
}

export function controllerCfg(a: Adaptive, preference: Preference): ControllerCfg {
  return { ...a.stability, distinctFailureThreshold: a.preferences[preference].distinctFailureThreshold ?? a.routing.distinctFailureThreshold, frontier: a.frontier.models };
}

export const scopeKey = (lane: string, family?: string) => [lane, family].filter(Boolean).map((s) => s!.toLowerCase().replace(/[^a-z0-9@:._-]+/g, "-")).join("/");

export function newScope(lane: string, ts: string, family?: string): Scope {
  return { v: 1, key: scopeKey(lane, family), lane, ...(family ? { family } : {}), state: "triage", createdAt: ts, since: ts, assignments: 0, specialists: 0, discoverRounds: 0, saturated: {}, checkpoints: [], open: [], seen: [], history: [], triggers: {}, failed: [] };
}

/** What is wrong with a piece of evidence, or undefined. An agent's claim without a record behind it moves nothing. */
export function evidenceError(e: Evidence): string | undefined {
  if (!(EVIDENCE_KINDS as readonly string[]).includes(e.kind)) return `no evidence kind ${e.kind} (${EVIDENCE_KINDS.join(", ")})`;
  if (!e.id || Number.isNaN(Date.parse(e.ts))) return "evidence needs an id and a time";
  if (e.by === "agent" && !e.refs?.length && e.kind !== "assignment-ended") return `${e.kind}: give refs, the records, files or measurements behind it`;
  if (e.kind === "failure" && (!e.approach || !e.cause)) return "failure: needs its approach and cause";
  if ((e.kind === "blocked" || e.kind === "paused") && !e.cause) return `${e.kind}: needs its cause, ${e.kind === "blocked" ? "what is missing" : "why"}`;
  if (e.kind === "saturated" && (e.level === undefined || !LEVELS[e.level])) return `saturated: needs its level, 0 to ${LEVELS.length - 1} (${LEVELS.join(", ")})`;
  if (e.kind === "environment" && e.by !== "harness") return "environment: the harness reads it from the machine";
  if (e.kind === "blocked" && e.by === "agent" && !e.until) return "blocked: needs --until, what would end it; the harness looks again on its own clock";
  if (e.kind === "optimal" && e.by !== "harness") return "optimal: computed from proven bounds (loom-pi routing bound), not asserted";
  if (e.kind === "paused" && e.by === "agent") return "paused: by the operator or a budget; an agent without ideas records a saturated level, and the search goes to another";
  if (e.kind === "discrepancy" && (e.predicted === undefined || e.measured === undefined)) return "discrepancy: needs predicted and measured";
  return undefined;
}

/** States by cost: a move to a higher one is an escalation. */
const COST: Record<AdaptiveState, number> = { paused: 0, blocked: 0, exhausted: 0, optimal: 0, exploit: 1, triage: 2, investigate: 2, validate: 2, discover: 3 };

/** An escalation: to a costlier state. Going on after a rest is not one. */
const isUp = (from: AdaptiveState, to: AdaptiveState) => COST[from] > 0 && COST[to] > COST[from];

export const resting = (s: AdaptiveState): boolean => COST[s] === 0;

interface Fired {
  to: AdaptiveState;
  rule: string;
  reason: string;
  evidence: string[];
  cause?: string;
  rest?: RestReason;
}

/** Distinct approaches tried without one being kept, whatever they failed for. */
export const triedSinceKept = (open: Evidence[]): string[] => [...new Set(open.slice(open.map((e) => e.kind).lastIndexOf("kept") + 1).flatMap((e) => (e.kind === "failure" ? [e.approach!] : [])))];

/** The level to search next: the lowest above `from` that is not used up, else the lowest that is not, else none. */
export function nextLevel(saturated: Scope["saturated"], from = -1): Level | undefined {
  const free = ([0, 1, 2, 3, 4] as Level[]).filter((l) => !saturated[l]);
  return free.find((l) => l > from) ?? free[0];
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
  const on = (e: Evidence | undefined, to: AdaptiveState, rule: string, reason: string): Fired | undefined => (e ? { to, rule, reason: e.text && !reason.includes(e.text) ? `${reason}: ${e.text}` : reason, evidence: [e.id], cause: e.cause } : undefined);

  const opt = last("optimal");
  if (opt) return on(opt, "optimal", "proven-optimal", "proven optimal in its scope");
  const ex = last("exhausted");
  // A family closes on its evidence; a whole lane only when every level has been searched.
  if (ex && (s.family || nextLevel(s.saturated) === undefined)) return on(ex, "exhausted", "exhausted", "used up under the current assumptions");
  const pause = last("paused");
  if (pause) return { ...on(pause, "paused", "paused", pause.cause!)!, rest: pause.by === "user" ? "operator" : "budget" };
  const block = last("blocked");
  if (block) return on(block, "blocked", "blocked", `missing: ${block.cause}`);
  const sat = last("saturated");
  if (sat && s.state !== "validate" && s.state !== "discover") {
    const n = nextLevel(s.saturated, sat.level);
    const to = n === undefined || n >= 3 ? "discover" : "investigate";
    if (to !== s.state) return on(sat, to, "level-saturated", `${LEVELS[sat.level!]} is used up; next ${n === undefined ? "the bounds and assumptions" : LEVELS[n]}`);
  }

  // What a stronger model or a review found is heard in every working state: it was paid for, and the lane may have
  // moved on while it ran. VALIDATE is already the answer to a finding.
  if (s.state === "triage" || s.state === "exploit" || s.state === "investigate") {
    const o = last("objection");
    if (o && s.state !== "investigate") return on(o, o.to ?? "investigate", "objection", "a review found an unresolved weakness");
    const f = s.open.find((e) => e.kind === "finding");
    if (f) return on(f, "validate", "finding", "an actionable finding");
    if (s.state === "exploit") {
      const a = last("assumption-revision") ?? last("unexplained-bottleneck");
      if (a) return on(a, "investigate", a.kind, a.kind === "assumption-revision" ? "an important assumption must be revised" : "a large bottleneck is unexplained");
      const m = last("new-mechanism-needed");
      if (m) return on(m, "discover", "new-mechanism-needed", "what remains needs a new mechanism");
    }
  }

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
      on(last("mechanism-mismatch"), "investigate", "mechanism-mismatch", "the code does not do what the mechanism intends") ??
      saturating(s, c)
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
  if (s.state === "discover") return on(s.open.find((e) => e.kind === "finding"), "validate", "finding", "an actionable finding");
  if (s.state === "validate") {
    if (last("review-unavailable")) return on(last("review-unavailable"), "exploit", "review-unavailable", "the finding waits on record, not admitted");
    const o = last("objection");
    const a = last("admitted");
    // The later word counts: an objection answered by a new review, or an admission withdrawn.
    if (o && (!a || s.open.indexOf(o) > s.open.indexOf(a))) return on(o, o.to ?? "investigate", "objection", "the review found an unresolved weakness");
    if (a?.plan) return on(a, "exploit", "admitted", "the review passed and a plan exists");
  }
  return undefined;
}

/** Diminishing returns are a reason to look elsewhere, at another level or at the bounds, never to stop. */
function saturating(s: Scope, c: ControllerCfg): Fired | undefined {
  const tried = triedSinceKept(s.open);
  if (tried.length < c.saturationAttempts) return undefined;
  return { to: "investigate", rule: "diminishing-returns", reason: `${tried.length} distinct approaches since the last accepted one: reassess where to search`, evidence: s.open.filter((e) => e.kind === "failure").slice(-c.saturationAttempts).map((e) => e.id), cause: [...tried].sort().join("+") };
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
  // Nor does what another model found or objected: it is new, not the same signal swinging back.
  const prev = s.history.at(-1);
  const done = s.assignments + (s.trials ?? 0);
  if (f.rule !== "objection" && f.rule !== "finding" && prev?.from === f.to && done < c.minAssignmentsBeforeReturn) return `back to ${f.to} only after ${c.minAssignmentsBeforeReturn} runs or trials in ${s.state} (${done} so far)`;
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
    if (e.kind === "checkpoint") s.checkpoints.push({ ts: e.ts, text: e.text ?? e.id, evidence: e.id });
    if (e.kind === "saturated") s.saturated[e.level!] = e.id;
    if (e.kind === "environment") {
      const was = s.world;
      s.world = e.text;
      if (was === undefined || was === e.text || !resting(s.state)) continue;
    }
    if (e.kind === "kept") {
      // Progress: the limits that guard against going round in circles start again, and the levels below are worth
      // searching again on the new champion.
      s.discoverRounds = 0;
      s.triggers = {};
      for (const l of [0, 1, 2, 3, 4] as Level[]) if (l < (e.level ?? 1)) delete s.saturated[l];
    }
    if (e.kind === "failure" || e.kind === "kept") s.trials = (s.trials ?? 0) + 1;
    // A result handed back closes the account of the frontier runs behind it.
    if (e.kind === "finding" || e.kind === "understood" || e.kind === "objection") s.specialists = 0;
    if (e.kind === "assignment-ended") {
      if (e.began && e.began !== s.state) continue;
      s.assignments++;
      if (e.model && c.frontier.includes(e.model)) s.specialists++;
    } else if (e.kind !== "checkpoint" && ((e.kind !== "reopened" && e.kind !== "environment") || resting(s.state))) s.open.push(e);
    out.held = [];
    s = advance(s, e, c, out);
  }
  out.scope = s;
  return out;
}

/** Records that reopen what rested for want of a justified action, or under assumptions that may have changed. */
const NEWS = new Set<EvidenceKind>(["discrepancy", "spec-suspect", "mechanism-mismatch", "composition-regression", "assumption-revision", "new-mechanism-needed", "unexplained-bottleneck", "objection", "finding", "understood", "kept"]);

/** What stays to be answered when the state changes: it is taken up by the next state's rules, not dropped. */
const UNANSWERED = new Set<EvidenceKind>(["finding", "objection", "assumption-revision", "new-mechanism-needed"]);

/**
 * What an escalation is about, so that the same one coming back is a circle and another is not: the cause or approach
 * named, the level used up, else what was said.
 */
const subjectOf = (f: Fired, s: Scope): string | undefined => {
  if (f.cause) return f.cause;
  const e = s.open.find((x) => x.id === f.evidence[0]);
  return e?.approach ?? (e?.level !== undefined ? LEVELS[e.level] : e?.text?.toLowerCase().replace(/[^a-z0-9@]+/g, " ").trim().slice(0, 80)) ?? undefined;
};
const triggerKey = (f: Fired, s: Scope) => [f.rule, subjectOf(f, s)].filter(Boolean).join(" | ");

function advance(s: Scope, e: Evidence, c: ControllerCfg, out: StepResult): Scope {
  const go = (f: Fired): void => {
    const [from, carried, reviewed] = [s.state, s.open, s.reviewing];
    const up = isUp(s.state, f.to);
    const t: Transition = { ts: e.ts, from: s.state, to: f.to, rule: f.rule, reason: f.reason, evidence: f.evidence, up };
    if (up) {
      const k = triggerKey(f, s);
      s.triggers[k] = (s.triggers[k] ?? 0) + 1;
    }
    if (f.to === "discover") s.discoverRounds++;
    const resume = f.rule === "resumed" ? s.rest?.resume : undefined;
    if (resting(f.to)) {
      const keeps = f.rule === "blocked" || f.rule === "paused";
      s.rest = {
        condition: f.reason,
        from: s.state,
        since: e.ts,
        ...(f.rest ? { reason: f.rest } : {}),
        ...(f.to === "blocked" ? { recheckAt: new Date(Date.parse(e.ts) + c.blockedRecheckMinutes * 60_000).toISOString(), ...(e.until ? { until: e.until } : {}) } : {}),
        ...(keeps ? { resume: { open: s.open.filter((x) => x.kind !== "blocked" && x.kind !== "paused"), assignments: s.assignments, specialists: s.specialists, trials: s.trials, author: s.author } } : {}),
      };
    } else delete s.rest;
    s.author = f.to === "validate" ? s.open.find((x) => x.id === f.evidence[0])?.model : undefined;
    s.history.push(t);
    out.transitions.push(t);
    s.state = f.to;
    s.since = e.ts;
    s.assignments = resume?.assignments ?? 0;
    s.specialists = resume?.specialists ?? 0;
    s.trials = resume?.trials ?? 0;
    // Judged: what moved the scope, and the finding a review has just answered or that waits for one.
    const judged = new Set([...(f.rule === "new-evidence" && e.kind === "finding" ? [] : f.evidence), ...(from === "validate" && reviewed ? [reviewed] : [])]);
    s.open = resume?.open ?? carried.filter((x) => UNANSWERED.has(x.kind) && !judged.has(x.id));
    if (f.to === "validate" && f.rule !== "resumed") s.reviewing = f.evidence[0];
    else if (f.to !== "validate" && !resting(f.to)) delete s.reviewing;
    if (resume?.author) s.author = resume.author;
    if (!s.author) delete s.author;
  };
  if (resting(s.state)) {
    const back = s.rest?.from ?? "triage";
    const waits = s.state === "exhausted" || s.state === "optimal" || s.rest?.reason === "no-justified-action";
    if (e.kind === "paused" && e.by === "user" && s.rest?.reason !== "operator") {
      // The operator's stop outlasts whatever it rested on before.
      const rest = s.rest!;
      go({ to: "paused", rule: "paused", reason: e.cause!, evidence: [e.id], rest: "operator" });
      s.rest = { ...s.rest!, from: rest.from, ...(rest.resume ? { resume: rest.resume } : {}) };
      return s;
    }
    const say = (to: AdaptiveState, rule: string, reason: string) => go({ to, rule, reason: e.kind === "environment" ? `another SDK or machine: ${e.text}` : (e.text ?? reason), evidence: [e.id] });
    if (e.by === "harness" && (e.kind === "reopened" || e.kind === "environment")) {
      // The ground changed, not the evidence: what was used up on the old one is open again, and a pause for money or by
      // the operator is no claim about the search.
      if (!waits && s.state !== "blocked") return s;
      for (const l of [0, 1, 2, 3, 4] as Level[]) if (l <= (e.kind === "environment" ? 4 : (e.level ?? 1))) delete s.saturated[l];
      say(s.state === "blocked" ? back : "investigate", s.state === "blocked" ? "resumed" : "new-ground", "what it rested on has changed");
    } else if (e.kind === "reopened" && (e.by === "user" || s.rest?.reason !== "operator")) say("triage", "reopened", "reopened");
    else if ((e.kind === "resumed" || e.kind === "unblocked") && (e.by === "user" || (!waits && s.rest?.reason !== "operator"))) say(back, "resumed", "what it waited for is there");
    // What rested on the records so far is open again as soon as a record says something new.
    else if (waits && e.refs?.length && NEWS.has(e.kind)) {
      say("investigate", "new-evidence", `new evidence: ${e.kind}`);
      if (s.open.length) return advance(s, e, c, out);
    }
    return s;
  }
  if (s.state === "discover" && e.kind === "round-empty") {
    s.discoverRounds++;
    s.specialists = 0;
    if (s.discoverRounds > c.maxDiscoverRounds) go({ to: "paused", rule: "discover-rounds", reason: `${c.maxDiscoverRounds} discovery rounds since the last accepted improvement found nothing to act on: what stays open is recorded, and new evidence or the operator goes on with it`, evidence: [e.id], rest: "no-justified-action" });
    return s;
  }
  const f = fired(s, c);
  if (e.kind === "exhausted" && f?.rule !== "exhausted") out.held.push({ to: "exhausted", rule: "exhausted", why: `not searched yet: ${unsearched(s).join(", ")}; record each as saturated with its evidence, or search it` });
  if (!f) return s;
  if (isUp(s.state, f.to)) {
    const k = triggerKey(f, s);
    if ((s.triggers[k] ?? 0) >= c.maxSameTrigger) {
      go({ to: "paused", rule: "circle", reason: `${f.rule} came up again after ${s.triggers[k]} escalations for it without an accepted improvement (${f.reason}); another needs new evidence`, evidence: f.evidence, rest: "no-justified-action" });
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
      go({ to: "paused", rule: "discover-rounds", reason: `${s.discoverRounds} discovery rounds since the last accepted improvement, the most without one`, evidence: f.evidence, rest: "no-justified-action" });
      return s;
    }
    if (s.discoverRounds > 0 && !s.open.some((x) => f.evidence.includes(x.id) && x.refs?.length)) {
      out.held.push({ to: f.to, rule: f.rule, why: `round ${s.discoverRounds + 1} needs evidence with a record behind it, not only that the target is hard` });
      return s;
    }
  }
  go(f);
  // What was carried over is judged by the new state's rules at once.
  return s.open.length && !resting(s.state) ? advance(s, e, c, out) : s;
}

/** The policy state work in this scope runs under, or undefined while it rests. */
export const policyState = (s: Scope): PolicyState | undefined => (resting(s.state) ? undefined : (s.state as PolicyState));

/** What the next discovery round asks for: mechanisms, then the bounds, then the assumptions behind them, in turn. */
export const direction = (s: Scope): Direction => DIRECTIONS[Math.max(0, s.discoverRounds - 1) % DIRECTIONS.length];

/** What an `exhausted` claim for a lane still lacks. */
export const unsearched = (s: Scope): string[] => LEVELS.filter((_, l) => !s.saturated[l as Level]);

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
  if (h.resolved && h.bounded && h.criteria) return { ...base, kind: "understood", bounded: true, criteria: true };
  // A stronger model was asked from EXPLOIT or TRIAGE and settled something that isn't bounded work yet: it is reviewed.
  if (h.resolved && state !== "investigate") return { ...base, kind: "finding" };
  return undefined;
}
