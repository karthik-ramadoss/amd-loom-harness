/**
 * The shapes of the routing configuration (docs/routing.md), as TypeBox schemas: the model registry (config/models.json
 * and its overlays), the role catalog (config/roles.json), execution presets (config/presets/*.json) and a workspace's
 * `routing` in loom-distro.json. They validate the files (lib/routing/load.ts), and config/routing.schema.json is
 * written from them (`loom-pi presets schema`), so the published schema and the checks cannot drift apart.
 */

import { Type, type Static } from "typebox";

/** The CLIs a model runs on (lib/host/agentscfg.ts). */
export const BACKENDS = ["pi", "claude", "agy", "codex"] as const;
export type Backend = (typeof BACKENDS)[number];

/** Reasoning efforts in rising order; a backend lists the ones it takes. */
export const EFFORTS = ["none", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export const TIERS = ["economy", "standard", "premium"] as const;
export type Tier = (typeof TIERS)[number];

/** How much of a task machine checks already constrain (docs/routing.md, "Coverage"). */
export const COVERAGE = ["A", "B", "C"] as const;
export type Coverage = (typeof COVERAGE)[number];

/** Changes that need an independent review whatever model made them. */
export const REVIEW_KINDS = ["verification-assumptions", "correctness-meaning", "trusted-boundary", "acceptance-criteria", "tolerance-weakening", "hardware-model", "inconclusive-to-rejection"] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

/** Where an escalation trigger's evidence comes from (lib/routing/signals.ts, a review, the operator). */
export const SIGNALS = ["streak", "family-rejects", "bound-contradiction", "composition-regression", "review", "request"] as const;

/**
 * The adaptive controller's states (lib/routing/adaptive.ts). The first five each run under a static preset; in the
 * others nothing runs, and each says why. None of them means that a target was reached: that ends nothing.
 */
export const STATES = ["triage", "exploit", "investigate", "discover", "validate", "paused", "blocked", "exhausted", "optimal"] as const;
export type AdaptiveState = (typeof STATES)[number];
export const POLICY_STATES = ["triage", "exploit", "investigate", "discover", "validate"] as const;
export type PolicyState = (typeof POLICY_STATES)[number];

/** The adaptive preset's economic preferences: the same controller with other policies and thresholds. */
export const PREFERENCES = ["economy", "balanced", "performance"] as const;
export type Preference = (typeof PREFERENCES)[number];

/** Budget levels, narrowest first; every level that sets a limit applies (lib/routing/budget.ts). */
export const BUDGET_LEVELS = ["assignment", "hypothesis", "lane", "campaign", "project", "day"] as const;
export type BudgetLevel = (typeof BUDGET_LEVELS)[number];

/** What a budget counts. usd: billed, else API-equivalent estimated, spend; quota: a subscription's own units. */
export const BUDGET_KEYS = ["usd", "quota", "inputTokens", "outputTokens", "gpuMinutes", "wallMinutes", "experiments", "escalations", "specialists", "concurrent"] as const;
export type BudgetKey = (typeof BUDGET_KEYS)[number];

const lit = <T extends readonly string[]>(xs: T, description?: string) => Type.Union(xs.map((x) => Type.Literal(x)) as any, description ? { description } : {});
const Slug = Type.String({ pattern: "^[a-z][a-z0-9-]{0,47}$" });
const Count = Type.Integer({ minimum: 0 });
const Amount = Type.Union([Type.Number({ minimum: 0 }), Type.Null()]);

export const EffortSchema = lit(EFFORTS);
/** A level, or a word resolved against what the backend takes. */
export const EffortSpecSchema = Type.Union([EffortSchema, Type.Literal("highest"), Type.Literal("lowest")]);
export const BackendSchema = lit(BACKENDS);

export const BackendEntrySchema = Type.Object(
  {
    model: Type.String({ minLength: 1, description: "The identifier this CLI takes. pi: without the provider, which is found in pi's models.json unless `provider` names it." }),
    provider: Type.Optional(Type.String({ description: "pi only: the provider in pi's models.json." })),
    efforts: Type.Array(EffortSchema, { minItems: 1, description: "The efforts this model takes on this CLI, checked." }),
    effortFlag: Type.Optional(Type.Boolean({ description: "false: the effort is part of the model identifier and is not passed (agy through a wrapper)." })),
    bin: Type.Optional(Type.String({ description: "The command that runs the CLI (a wrapper); default the CLI's name." })),
    args: Type.Optional(Type.Array(Type.String(), { description: "Arguments this route always passes (a Codex profile)." })),
    available: Type.Optional(Type.Boolean()),
    reason: Type.Optional(Type.String({ description: "Why it is not available." })),
    checked: Type.Optional(Type.String({ description: "When and how this entry was checked." })),
  },
  { additionalProperties: false },
);

const Price = Type.Number({ minimum: 0 });

export const PricingSchema = Type.Object(
  {
    version: Type.Optional(Type.Integer({ minimum: 1, description: "Raised whenever a price changes; each cost record names the version it used." })),
    input: Price,
    output: Price,
    cacheRead: Type.Optional(Price),
    cacheWrite: Type.Optional(Price),
    reasoning: Type.Optional(lit(["output", "unbilled"] as const, "How reasoning tokens are billed: as output (the usual), or not at all.")),
    longContext: Type.Optional(
      Type.Array(Type.Object({ aboveTokens: Type.Integer({ minimum: 1 }), input: Price, output: Price, cacheRead: Type.Optional(Price) }, { additionalProperties: false }), { description: "Prices for a request whose prompt is above a size." }),
    ),
    billing: Type.Optional(lit(["api", "gateway", "subscription"] as const, "api: these prices are billed; gateway: a proxy bills its own way, so costs from these prices are estimates; subscription: a quota, costs are API-equivalent estimates.")),
    unit: Type.Literal("USD per 1M tokens"),
    source: Type.String({ minLength: 1 }),
    date: Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
  },
  { additionalProperties: false },
);

export const QuotaSchema = Type.Object(
  {
    unit: lit(["requests", "tokens", "usd", "messages"] as const),
    limit: Type.Optional(Amount),
    window: lit(["hour", "5h", "day", "week", "month"] as const),
    note: Type.Optional(Type.String()),
  },
  { additionalProperties: false, description: "A subscription's limit. Never taken as unlimited: without a limit, quota use is counted and reported, not assumed free." },
);

/** What this machine observed, as a prior when its own records are too few (lib/routing/learn.ts). */
export const ObservedSchema = Type.Object(
  {
    assignments: Count,
    latencySec: Type.Optional(Type.Number({ minimum: 0 })),
    usdPerAssignment: Type.Optional(Type.Number({ minimum: 0 })),
    usdPerSession: Type.Optional(Type.Number({ minimum: 0, description: "A lane's whole session on it, which lasts for hours: what is set aside for one before this machine has enough of its own." })),
    successRate: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
    escalationRate: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
    source: Type.String({ minLength: 1 }),
    date: Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
  },
  { additionalProperties: false },
);

export const ModelSchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    provider: Type.String({ minLength: 1 }),
    tier: lit(TIERS, "economy < standard < premium: a fallback never goes above the preset's maxTier."),
    family: Type.Optional(Type.String()),
    contextTokens: Type.Optional(Type.Integer({ minimum: 1 })),
    maxOutputTokens: Type.Optional(Type.Integer({ minimum: 1 })),
    capabilities: Type.Optional(Type.Object({ tools: Type.Optional(Type.Boolean()), structuredOutput: Type.Optional(Type.Boolean()), images: Type.Optional(Type.Boolean()) }, { additionalProperties: false })),
    defaultEffort: Type.Optional(EffortSpecSchema),
    prefer: Type.Array(BackendSchema, { description: "The CLIs it runs on, first choice first. Another declared CLI is used only by a preset's fallback.backend \"declared\". Empty: not bound on this machine (an overlay binds it)." }),
    backends: Type.Record(Type.String(), BackendEntrySchema),
    fallback: Type.Optional(Type.Array(Slug, { description: "Models that may stand in when this one cannot run, if the preset allows it (fallback.model \"declared\")." })),
    pricing: Type.Optional(PricingSchema),
    quota: Type.Optional(QuotaSchema),
    rateLimits: Type.Optional(Type.Object({ requestsPerMinute: Type.Optional(Count), tokensPerMinute: Type.Optional(Count) }, { additionalProperties: false })),
    observed: Type.Optional(ObservedSchema),
    available: Type.Optional(Type.Boolean()),
    reason: Type.Optional(Type.String()),
    notes: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const RegistrySchema = Type.Object(
  { $schema: Type.Optional(Type.String()), version: Type.Integer({ minimum: 1 }), note: Type.Optional(Type.String()), models: Type.Record(Type.String(), ModelSchema) },
  { additionalProperties: false },
);

export const RoleSchema = Type.Object(
  {
    title: Type.String({ minLength: 1 }),
    coverage: lit(COVERAGE, "The coverage of this role's usual task: A fully constrained, B partly, C open-ended."),
    kind: lit(["lane", "pane", "oneshot", "any"] as const, "How it runs: a lane, a plain pane (an overseer), a one-shot (a companion), or any."),
    open: Type.Optional(Slug),
    review: Type.Optional(Type.Boolean({ description: "An independent review role: it must not be the author's model." })),
    description: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const RolesSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String()),
    version: Type.Integer({ minimum: 1 }),
    roles: Type.Record(Type.String(), RoleSchema),
    slots: Type.Record(Type.String(), Slug, { description: "The harness's places that use a model, and the role each one plays." }),
  },
  { additionalProperties: false },
);

export const RoleRouteSchema = Type.Object(
  {
    model: Slug,
    effort: Type.Optional(EffortSpecSchema),
    backend: Type.Optional(BackendSchema),
    escalate: Type.Optional(Type.Array(Slug, { description: "Stronger models in order, for escalation and for open-ended (C) work." })),
    note: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const LimitsSchema = Type.Object(
  Object.fromEntries(BUDGET_KEYS.map((k) => [k, Type.Optional(Amount)])) as Record<BudgetKey, any>,
  { additionalProperties: false, description: "Limits at one level. null or absent: no limit of this level's own; wider levels and existing authorizations still apply, and nothing is granted." },
);

export const BudgetsSchema = Type.Object(
  Object.fromEntries(BUDGET_LEVELS.map((l) => [l, Type.Optional(LimitsSchema)])) as Record<BudgetLevel, any>,
  { additionalProperties: false },
);

export const TriggerSchema = Type.Object(
  { id: Slug, description: Type.String({ minLength: 1 }), signal: lit(SIGNALS), threshold: Type.Optional(Type.Integer({ minimum: 1 })) },
  { additionalProperties: false },
);

export const PanelistSchema = Type.Object(
  { model: Slug, asks: lit(["derive", "alternative", "hardware", "prior-work"] as const, "What this member is asked for."), role: Type.Optional(Slug) },
  { additionalProperties: false },
);

export const PreferenceSchema = Type.Object(
  {
    description: Type.String({ minLength: 1 }),
    policies: Type.Object(Object.fromEntries(POLICY_STATES.map((st) => [st, Slug])) as Record<PolicyState, any>, { additionalProperties: false, description: "The static preset each state runs under." }),
    proactive: Type.Boolean({ description: "Route high-leverage work to the stronger model at once, without a cheaper one failing first." }),
    panel: Count,
    distinctFailureThreshold: Type.Optional(Type.Integer({ minimum: 1 })),
    exploration: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const AdaptiveSchema = Type.Object(
  {
    preference: lit(PREFERENCES),
    preferences: Type.Object(Object.fromEntries(PREFERENCES.map((p) => [p, PreferenceSchema])) as Record<Preference, any>, { additionalProperties: false }),
    routing: Type.Object(
      {
        laneLocal: Type.Boolean({ description: "State per lane (and per hypothesis family within it), not per campaign." }),
        deterministicFirst: Type.Boolean({ description: "An assignment a harness tool can answer runs as that tool (tier 0), not as a model." }),
        verificationAware: Type.Boolean(),
        proactiveEscalation: Type.Boolean(),
        automaticDeescalation: Type.Boolean(),
        distinctFailureThreshold: Type.Integer({ minimum: 1, description: "Materially distinct approaches failing the same way before EXPLOIT turns to INVESTIGATE." }),
      },
      { additionalProperties: false },
    ),
    stability: Type.Object(
      {
        minAssignmentsBeforeReturn: Type.Integer({ minimum: 0, description: "Hysteresis: runs finished in a state before going back up to the costlier one it came from. Going down is never held." }),
        maxTransitionsPerDay: Type.Integer({ minimum: 1, description: "Moves to a costlier state per scope and day." }),
        maxSameTrigger: Type.Integer({ minimum: 1, description: "Escalations for one rule and cause before it counts as a circle and the scope pauses." }),
        maxSpecialistAssignments: Type.Integer({ minimum: 1, description: "Assignments a stronger model gets per escalation before the work is handed back." }),
        maxDiscoverRounds: Type.Integer({ minimum: 1, description: "DISCOVER rounds since the last accepted improvement before the scope pauses; each after the first needs new evidence or asks another question." }),
        saturationAttempts: Type.Integer({ minimum: 1, description: "Distinct approaches without an accepted one before the search is reassessed (INVESTIGATE). Never a reason to stop." }),
        discrepancySigmas: Type.Number({ minimum: 0, description: "Measured against predicted beyond this many standard uncertainties is a discrepancy." }),
        blockedRecheckMinutes: Type.Number({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
    deterministic: Type.Object({ kinds: Type.Array(Slug, { description: "Assignment kinds a harness tool answers (tier 0)." }) }, { additionalProperties: false }),
    budgets: Type.Optional(BudgetsSchema),
    frontier: Type.Object(
      {
        models: Type.Array(Slug, { description: "The specialists whose assignments count against the reserve." }),
        reserveFraction: Type.Number({ minimum: 0, maximum: 1, description: "Kept for frontier work: other work may not spend it. Not a target to spend." }),
        requireEscalationReason: Type.Boolean(),
        leverage: Type.Array(Slug, { description: "Kinds of work where a wrong direction costs more than a strong model: with a proactive preference they run under the discover policy at once." }),
      },
      { additionalProperties: false },
    ),
    exploration: Type.Object(
      {
        enabled: Type.Boolean(),
        budgetFraction: Type.Number({ minimum: 0, maximum: 1, description: "Assignments given to another model than the policy's, to keep learning about it." }),
        discoveryFraction: Type.Number({ minimum: 0, maximum: 1, description: "Kept for independent discovery and bound research throughout: other work may not spend it, so that steady small gains do not starve them." }),
      },
      { additionalProperties: false },
    ),
    learning: Type.Object({ enabled: Type.Boolean(), mode: lit(["off", "shadow", "empirical"] as const), minimumObservations: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
  },
  { additionalProperties: false },
);

export const PresetSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String()),
    name: Slug,
    version: Type.Integer({ minimum: 1 }),
    description: Type.String({ minLength: 1 }),
    objective: Type.Optional(Type.String()),
    extends: Type.Optional(Slug),
    defaults: Type.Optional(Type.Object({ effort: Type.Optional(EffortSpecSchema) }, { additionalProperties: false })),
    roles: Type.Optional(Type.Record(Type.String(), RoleRouteSchema, { description: "Every role of the catalog (a static preset); absent in an adaptive preset, whose states run under static ones." })),
    adaptive: Type.Optional(AdaptiveSchema),
    coverage: Type.Optional(Type.Object({ A: Type.Optional(lit(["primary", "escalation"] as const)), B: Type.Optional(lit(["primary", "escalation"] as const)), C: Type.Optional(lit(["primary", "escalation"] as const)) }, { additionalProperties: false })),
    mix: Type.Optional(Type.Record(Type.String(), Type.Number({ minimum: 0, maximum: 1 }), { description: "The share of runs per model this preset aims at over a large workload: reported, never forced." })),
    concurrency: Type.Optional(Type.Object({ overseers: Type.Optional(Count), workers: Type.Optional(Count), perModel: Type.Optional(Type.Record(Type.String(), Count)) }, { additionalProperties: false })),
    escalation: Type.Optional(Type.Object({ maxDepth: Type.Optional(Count), maxPerTask: Type.Optional(Count), auto: Type.Optional(Type.Boolean()), triggers: Type.Optional(Type.Array(TriggerSchema)) }, { additionalProperties: false })),
    budgets: Type.Optional(BudgetsSchema),
    fallback: Type.Optional(Type.Object({ backend: Type.Optional(lit(["never", "declared"] as const)), model: Type.Optional(lit(["never", "declared"] as const)), maxTier: Type.Optional(lit(TIERS)) }, { additionalProperties: false })),
    review: Type.Optional(
      Type.Object(
        {
          required: Type.Optional(Type.Array(lit(REVIEW_KINDS))),
          by: Type.Optional(Slug),
          optional: Type.Optional(
            Type.Object(
              {
                strategy: lit(["selective", "none"] as const, "selective: a review that nothing requires is asked for a named reason, after the checks without a model. none: never."),
                budgetFraction: Type.Number({ minimum: 0, maximum: 1, description: "The most such reviews may use of each budget that is set: a ceiling, not an allowance." }),
                perDay: Type.Integer({ minimum: 0, description: "The most such reviews per lane and day, with or without a budget." }),
                reviewers: Type.Integer({ minimum: 1, description: "Reviews of the same bytes." }),
                criticRounds: Type.Integer({ minimum: 0, description: "Examinations of an objection by another model." }),
              },
              { additionalProperties: false, description: "Reviews that nothing requires (docs/routing.md). Absent: they are not limited here." },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    discovery: Type.Optional(Type.Object({ panel: Type.Array(PanelistSchema, { minItems: 1 }) }, { additionalProperties: false })),
  },
  { additionalProperties: false },
);

/** A route as a workspace or the command line changes it: every field optional. */
export const RoleOverrideSchema = Type.Partial(RoleRouteSchema);

/** `routing` in loom-distro.json: the project's preset and its own changes to it. */
export const ProjectRoutingSchema = Type.Object(
  {
    preset: Type.Optional(Type.String({ minLength: 1 })),
    preference: Type.Optional(lit(PREFERENCES, "An adaptive preset's economic preference.")),
    campaign: Type.Optional(Slug),
    checkpoints: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Targets on the way (\"+5% decode_tps\", \"beat the reference\"): recorded when reached. None ends the work; the objective is always the fastest correct implementation." })),
    subject: Type.Optional(
      Type.Object(
        { name: Type.String({ minLength: 1 }), workload: Type.String({ minLength: 1 }), hardware: Type.String({ minLength: 1 }), semantics: Type.String({ minLength: 1, description: "The numerical contract: exact tokens, a tolerance, a quantization." }) },
        { additionalProperties: false, description: "What this lane's whole-program numbers are numbers of. Without it no bound can be compared with them." },
      ),
    ),
    deadline: Type.Optional(Type.String({ description: "A wall-clock budget: an ISO time, or a duration such as 8h. The work pauses then." })),
    role: Type.Optional(Slug),
    coverage: Type.Optional(lit(COVERAGE)),
    roles: Type.Optional(Type.Record(Type.String(), RoleOverrideSchema)),
    models: Type.Optional(Type.Record(Type.String(), Type.Any())),
    budgets: Type.Optional(BudgetsSchema),
    slots: Type.Optional(Type.Record(Type.String(), Slug)),
    review: Type.Optional(Type.Object({ paths: Type.Optional(Type.Partial(Type.Object(Object.fromEntries(REVIEW_KINDS.map((k) => [k, Type.Array(Type.String())])) as Record<ReviewKind, any>, { additionalProperties: false }))) }, { additionalProperties: false, description: "Files whose change needs an independent review before it is measured or submitted, as globs by kind." })),
  },
  { additionalProperties: false },
);

export type BackendEntry = Static<typeof BackendEntrySchema>;
export type ModelEntry = Static<typeof ModelSchema>;
export type Registry = Static<typeof RegistrySchema>;
export type RoleEntry = Static<typeof RoleSchema>;
export type RolesCatalog = Static<typeof RolesSchema>;
export type RoleRoute = Static<typeof RoleRouteSchema>;
export type RoleOverride = Static<typeof RoleOverrideSchema>;
export type Budgets = Static<typeof BudgetsSchema>;
export type Limits = Static<typeof LimitsSchema>;
export type Pricing = Static<typeof PricingSchema>;
export type Adaptive = Static<typeof AdaptiveSchema>;
export type PreferenceCfg = Static<typeof PreferenceSchema>;
export type Preset = Static<typeof PresetSchema>;
export type ProjectRouting = Static<typeof ProjectRoutingSchema>;
export type EffortSpec = Static<typeof EffortSpecSchema>;

/** config/routing.schema.json: every schema above under $defs. */
export function publishedSchema(): Record<string, unknown> {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://github.com/loom-fun/loom-harness/config/routing.schema.json",
    title: "loom-harness routing: model registry, role catalog, execution presets, a workspace's routing",
    $defs: { registry: RegistrySchema, roles: RolesSchema, preset: PresetSchema, project: ProjectRoutingSchema },
  };
}
