/**
 * What a routed run costs (docs/routing.md "Costs"). Billed, estimated and unknown are kept apart: a price times tokens
 * is only billed spend where the registry says the price is what is billed (pricing.billing "api"); behind a gateway or
 * a subscription it is an API-equivalent estimate. A token class without a price of its own is charged at the input
 * price and said so, an upper bound, so that a budget never undercounts. No price: unknown, never zero.
 */

import { loadClaudePrices, matchClaudePrice } from "../decisions.ts";
import type { ModelEntry, Pricing } from "./schema.ts";

/** One request's tokens, or a run's sum. `output` includes reasoning tokens; `reasoning` says how many of them. */
export interface Tokens {
  input: number;
  cacheRead?: number;
  cacheWrite?: number;
  output: number;
  reasoning?: number;
}

export interface Cost {
  /** null: unknown. */
  usd: number | null;
  kind: "billed" | "estimated" | "unknown";
  /** Charged above what it may cost: a token class had no price of its own. */
  upperBound?: boolean;
  source?: string;
  note?: string;
}

export interface PricedModel extends Pricing {
  /** Where the price came from when the registry has none. */
  borrowed?: boolean;
}

/** A model's prices: the registry's, else the harness's Claude list table, else pi's models.json. */
export function pricingFor(m: ModelEntry, piPrices: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {}): PricedModel | undefined {
  if (m.pricing) return m.pricing;
  const claude = m.backends.claude?.model.replace(/\[[^\]]*\]$/, "");
  if (claude) {
    const t = loadClaudePrices();
    const p = matchClaudePrice(claude, 0, t);
    if (p) return { input: p.input, output: p.output, cacheRead: p.cacheRead, cacheWrite: p.cacheWrite5m, billing: "gateway", unit: "USD per 1M tokens", source: t.source, date: t.date, borrowed: true };
  }
  for (const b of Object.values(m.backends)) {
    const hit = Object.entries(piPrices).find(([k, p]) => k.split("/").slice(1).join("/") === b.model && (p.input > 0 || p.output > 0));
    if (hit) return { input: hit[1].input, output: hit[1].output, ...(hit[1].cacheRead ? { cacheRead: hit[1].cacheRead } : {}), ...(hit[1].cacheWrite ? { cacheWrite: hit[1].cacheWrite } : {}), billing: "gateway", unit: "USD per 1M tokens", source: "pi's models.json", date: "1970-01-01", borrowed: true };
  }
  return undefined;
}

/** The cost of requests, each priced by its own prompt size (long-context prices apply per request). */
export function costOf(p: PricedModel | undefined, requests: Tokens | Tokens[]): Cost {
  if (!p) return { usd: null, kind: "unknown", note: "no price: give the model pricing in the registry overlay" };
  let usd = 0;
  const borrowed = new Set<string>();
  for (const t of Array.isArray(requests) ? requests : [requests]) {
    const prompt = t.input + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0);
    const long = [...(p.longContext ?? [])].sort((a, b) => b.aboveTokens - a.aboveTokens).find((x) => prompt > x.aboveTokens);
    const input = long?.input ?? p.input;
    const cacheRead = long ? long.cacheRead : p.cacheRead;
    if (t.cacheRead && cacheRead === undefined) borrowed.add("cached input");
    if (t.cacheWrite && p.cacheWrite === undefined) borrowed.add("cache writes");
    const output = p.reasoning === "unbilled" ? Math.max(0, t.output - (t.reasoning ?? 0)) : t.output;
    usd += (t.input * input + (t.cacheRead ?? 0) * (cacheRead ?? input) + (t.cacheWrite ?? 0) * (p.cacheWrite ?? input) + output * (long?.output ?? p.output)) / 1e6;
  }
  return {
    usd,
    kind: p.billing === "api" ? "billed" : "estimated",
    source: `${p.source} (${p.date === "1970-01-01" ? "undated" : p.date}${p.version ? `, v${p.version}` : ""})`,
    ...(borrowed.size ? { upperBound: true, note: `${[...borrowed].join(" and ")} at the input price: no price of their own` } : {}),
  };
}

/** What finished runs of a model in a role cost, for an estimate of the next (lib/routing/store.ts outcomes). */
export interface PastRun {
  model: string;
  role: string;
  usd?: number | null;
  tokens?: Tokens;
  gpuMinutes?: number;
  wallMinutes?: number;
  /** A lane's whole session, not one question: the two cost differently by orders of magnitude. */
  session?: boolean;
}

export interface Estimate {
  usd: number | null;
  /** How the number was reached; "none": there is no basis and it is not guessed. */
  basis: "role-history" | "model-history" | "registry" | "one-full-request" | "full-requests" | "none";
  n: number;
  note: string;
  /** A lane session: below this it is not worth starting (one full request). */
  least?: number;
}

/**
 * A lane session before this machine has records of its own: as many requests with a full context. A session runs for
 * hours on hundreds of requests; the cheapest of a dozen measured ones came to about 16 of these, the middle one to 60.
 */
export const SESSION_REQUESTS = 20;

/** The value below which a share of the observations lie. */
export function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
}

/**
 * The cost to set aside for a run: the 80th percentile of this model's runs in this role (five at least), else of its
 * runs in any role, else the registry's observed cost, else one request that fills the context. Never the mean: a
 * reservation that is too small overruns the budget.
 */
export function estimateRun(alias: string, role: string, m: ModelEntry, p: PricedModel | undefined, past: PastRun[], min = 5): Estimate {
  const known = past.filter((r) => r.model === alias && typeof r.usd === "number" && !r.session);
  const same = known.filter((r) => r.role === role);
  if (same.length >= min) return { usd: quantile(same.map((r) => r.usd!), 0.8), basis: "role-history", n: same.length, note: `80th percentile of ${same.length} ${role} runs` };
  if (known.length >= min) return { usd: quantile(known.map((r) => r.usd!), 0.8), basis: "model-history", n: known.length, note: `80th percentile of ${known.length} runs of ${alias} in any role` };
  if (m.observed?.usdPerAssignment !== undefined) return { usd: m.observed.usdPerAssignment, basis: "registry", n: m.observed.assignments, note: `the registry's observed cost (${m.observed.source}, ${m.observed.date})` };
  if (p && m.contextTokens) {
    const c = costOf(p, { input: m.contextTokens - (m.maxOutputTokens ?? 0), output: m.maxOutputTokens ?? 0 });
    return { usd: c.usd, basis: "one-full-request", n: 0, note: "no runs yet: one request with a full context and the longest answer" };
  }
  return { usd: null, basis: "none", n: known.length, note: p ? "no runs yet and no context size to bound one" : "no price for this model" };
}

/** The same for a lane session: from sessions only, and before there are five, at least the dearest so far. */
export function estimateSession(alias: string, m: ModelEntry, p: PricedModel | undefined, past: PastRun[], min = 5): Estimate {
  const known = past.filter((r) => r.model === alias && typeof r.usd === "number" && r.session).map((r) => r.usd!);
  // Its unit: a request with a full context, or what the registry says one question costs.
  const full = estimateRun(alias, "", { ...m, observed: undefined }, p, []);
  const one = full.usd !== null ? full : estimateRun(alias, "", m, p, []);
  const least = one.usd !== null ? { least: one.usd } : {};
  if (known.length >= min) return { usd: quantile(known, 0.8), basis: "model-history", n: known.length, note: `80th percentile of ${known.length} lane sessions on ${alias}`, ...least };
  const seen = Math.max(0, ...known);
  const prior = m.observed?.usdPerSession;
  if (prior !== undefined) return { usd: Math.max(prior, seen), basis: "registry", n: known.length, note: `the registry's observed cost of a session (${m.observed!.source}, ${m.observed!.date})`, ...least };
  if (one.usd === null) return { ...one, n: known.length };
  return { usd: Math.max(one.usd * SESSION_REQUESTS, seen), basis: "full-requests", n: known.length, note: `too few sessions yet: ${SESSION_REQUESTS} times ${full.usd !== null ? "a request with a full context" : "the registry's cost of one question"}${seen ? `, and the dearest session so far cost $${seen.toFixed(2)}` : ""}`, ...least };
}
