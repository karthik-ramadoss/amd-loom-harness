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

/** Where an escalation trigger's evidence comes from (lib/routing/escalation.ts). */
export const SIGNALS = ["streak", "family-rejects", "bound-contradiction", "composition-regression", "review", "request"] as const;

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

export const PricingSchema = Type.Object(
  {
    input: Type.Number({ minimum: 0 }),
    output: Type.Number({ minimum: 0 }),
    cacheRead: Type.Optional(Type.Number({ minimum: 0 })),
    cacheWrite: Type.Optional(Type.Number({ minimum: 0 })),
    unit: Type.Literal("USD per 1M tokens"),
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

export const BudgetsSchema = Type.Object(
  {
    usdPerDay: Type.Optional(Amount),
    inputTokensPerDay: Type.Optional(Amount),
    outputTokensPerDay: Type.Optional(Amount),
    cachedTokensPerDay: Type.Optional(Amount),
    wallMinPerTask: Type.Optional(Amount),
    gpuMinPerDay: Type.Optional(Amount),
    hardwareExperimentsPerDay: Type.Optional(Amount),
    escalationsPerDay: Type.Optional(Amount),
    escalationsPerTask: Type.Optional(Amount),
  },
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

export const PresetSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String()),
    name: Slug,
    version: Type.Integer({ minimum: 1 }),
    description: Type.String({ minLength: 1 }),
    objective: Type.Optional(Type.String()),
    extends: Type.Optional(Slug),
    defaults: Type.Optional(Type.Object({ effort: Type.Optional(EffortSpecSchema) }, { additionalProperties: false })),
    roles: Type.Record(Type.String(), RoleRouteSchema),
    coverage: Type.Optional(Type.Object({ A: Type.Optional(lit(["primary", "escalation"] as const)), B: Type.Optional(lit(["primary", "escalation"] as const)), C: Type.Optional(lit(["primary", "escalation"] as const)) }, { additionalProperties: false })),
    mix: Type.Optional(Type.Record(Type.String(), Type.Number({ minimum: 0, maximum: 1 }), { description: "The share of runs per model this preset aims at over a large workload: reported, never forced." })),
    concurrency: Type.Optional(Type.Object({ overseers: Type.Optional(Count), workers: Type.Optional(Count), perModel: Type.Optional(Type.Record(Type.String(), Count)) }, { additionalProperties: false })),
    escalation: Type.Optional(Type.Object({ maxDepth: Type.Optional(Count), maxPerTask: Type.Optional(Count), auto: Type.Optional(Type.Boolean()), triggers: Type.Optional(Type.Array(TriggerSchema)) }, { additionalProperties: false })),
    budgets: Type.Optional(BudgetsSchema),
    fallback: Type.Optional(Type.Object({ backend: Type.Optional(lit(["never", "declared"] as const)), model: Type.Optional(lit(["never", "declared"] as const)), maxTier: Type.Optional(lit(TIERS)) }, { additionalProperties: false })),
    review: Type.Optional(Type.Object({ required: Type.Optional(Type.Array(lit(REVIEW_KINDS))), by: Type.Optional(Slug) }, { additionalProperties: false })),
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
    role: Type.Optional(Slug),
    coverage: Type.Optional(lit(COVERAGE)),
    roles: Type.Optional(Type.Record(Type.String(), RoleOverrideSchema)),
    models: Type.Optional(Type.Record(Type.String(), Type.Any())),
    budgets: Type.Optional(BudgetsSchema),
    slots: Type.Optional(Type.Record(Type.String(), Slug)),
    review: Type.Optional(Type.Object({ paths: Type.Optional(Type.Record(Type.String(), Type.Array(Type.String()))) }, { additionalProperties: false })),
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
