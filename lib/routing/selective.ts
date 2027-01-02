/**
 * A review that nothing requires (docs/routing.md "Reviews nobody requires"). Checks that need no model come first, and a
 * candidate that passes them goes on without one. A review is worth asking where a wrong conclusion would cost much later:
 * then one model is asked one question, once for the same bytes, and a second only to answer an objection that has
 * evidence. What it may spend is a share of the budget that is there, never an allowance of its own. Required reviews
 * (trusted files, a finding in VALIDATE) are not touched by any of this.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** Why one is worth asking, and how hard it is to see that the conclusion is wrong. */
export const REVIEW_WHY = {
  "new-mechanism": { tier: "R1", means: "an algorithm or execution architecture not used before" },
  contradiction: { tier: "R1", means: "a measurement against a forecast, a bound or a ceiling, unexplained" },
  numerical: { tier: "R1", means: "a change of numerical assumptions" },
  "hardware-model": { tier: "R1", means: "a change of a performance model or a ceiling" },
  "surprising-gain": { tier: "R2", means: "a gain far beyond what was expected" },
  "new-specification": { tier: "R2", means: "a specification or check that others will rest on" },
  impossibility: { tier: "R2", means: "a claim that something cannot work" },
  closing: { tier: "R2", means: "a substantial opportunity is to be closed" },
  harness: { tier: "R2", means: "a change of the harness" },
} as const;
export type ReviewWhy = keyof typeof REVIEW_WHY;

/** R0: checks without a model. R1: one cheap independent look. R2: a strong model. R3: the answer to an objection. */
export type ReviewTier = "R0" | "R1" | "R2" | "R3";

export interface ReviewAsk {
  /** Only the harness says so: trusted files changed, or a finding waits for it. */
  required?: boolean;
  why?: string;
  /** What was checked without a model, and passed: trials, tests, proofs, reports. */
  checks?: string[];
  /** The bytes it is about (artifactOf). */
  artifact?: string;
  /** The review whose objection this one examines. */
  answers?: string;
}

export interface OptionalReviews {
  strategy: "selective" | "none";
  budgetFraction: number;
  perDay: number;
  reviewers: number;
  criticRounds: number;
}

/** A review that ran or runs, as the lane's decisions keep it. */
export interface PastReview {
  id: string;
  ts: string;
  model?: string;
  review: ReviewAsk & { tier?: ReviewTier };
  /** It ended without an answer. */
  failed?: boolean;
}

/** The tier a review nobody requires gets, or why it is not asked. `past`: the lane's reviews that were started. */
export function optionalReview(p: OptionalReviews, q: ReviewAsk, past: PastReview[], now: string, o: { named: boolean } = { named: true }): { tier: ReviewTier; why: string } | { refuse: string } {
  const goesOn = "the work goes on without it, and required reviews are not affected";
  if (p.strategy === "none") return { refuse: `reviews that nothing requires are off (review.optional.strategy): ${goesOn}` };
  const why = q.why !== undefined && Object.hasOwn(REVIEW_WHY, q.why) ? REVIEW_WHY[q.why as ReviewWhy] : undefined;
  if (o.named && !why) return { refuse: `R0: nothing requires this review, and checks without a model decide. Where a wrong conclusion would cost much later, say why: ${Object.entries(REVIEW_WHY).map(([k, v]) => `${k} (${v.means})`).join("; ")}` };
  if (o.named && !q.checks?.length) return { refuse: "R0: run what can be checked without a model first, and name what passed (review.checks)" };
  if (o.named && !q.artifact) return { refuse: "R0: name what is to be reviewed (sources): the same bytes are reviewed once" };
  const extra = past.filter((x) => !x.review.required);
  const same = q.artifact ? extra.filter((x) => x.review.artifact === q.artifact && !x.failed) : [];
  if (q.answers) {
    const first = same.find((x) => x.id === q.answers);
    if (!first) return { refuse: `${q.answers} is no review of these bytes` };
    if (same.filter((x) => x.review.answers).length >= p.criticRounds) return { refuse: `the objection was examined ${p.criticRounds === 1 ? "once" : `${p.criticRounds} times`} already: settle it with an experiment or a proof, or record it as unresolved` };
  } else if (same.filter((x) => !x.review.answers).length >= p.reviewers) return { refuse: `the same bytes were reviewed already: use the answer of ${same.map((x) => x.id).join(", ")} (loom-pi routing show ${same[0].id})` };
  const today = extra.filter((x) => x.ts.slice(0, 10) === now.slice(0, 10)).length;
  if (today >= p.perDay) return { refuse: `${today} reviews that nothing required today, the most allowed: ${goesOn}` };
  if (q.answers) return { tier: "R3", why: `R3: examines the objection of ${q.answers}` };
  return why ? { tier: why.tier, why: `${why.tier}: ${why.means}` } : { tier: "R1", why: "R1: one independent look" };
}

/** The place in a file that a reference names, and the spaces around it. */
export const fileOf = (ref: string): string => ref.trim().replace(/(?::\d+(?:[-:]\d+)*|#.*)$/, "");

/** The identity of what a review reads: the bytes of the files its sources name; without one, what the sources say. */
export function artifactOf(workspace: string, sources: string[]): string | undefined {
  const isFile = (f: string) => fs.existsSync(f) && fs.statSync(f).isFile();
  const files = [...new Set(sources.map((s) => path.resolve(workspace, fileOf(s))))].filter(isFile).sort();
  const said = files.length ? files.map((f) => `${path.relative(workspace, f)}\0${createHash("sha256").update(fs.readFileSync(f)).digest("hex")}`) : [...new Set(sources.map((s) => s.trim()).filter(Boolean))].sort();
  return said.length ? createHash("sha256").update(said.join("\0")).digest("hex").slice(0, 16) : undefined;
}

/** What an objection rests on. Only the first two speak against the work; the rest is work to do or an open question. */
export const OBJECTIONS = {
  contradiction: "a record or a fact says otherwise, and it is named",
  counterexample: "an input or a run that shows it, and how to repeat it",
  concern: "could be wrong, and a check can tell",
  "missing-evidence": "something required was not shown",
  unresolved: "nobody can tell now",
} as const;
export type ObjectionKind = keyof typeof OBJECTIONS;

export interface Objection {
  kind: ObjectionKind;
  text: string;
  /** The smallest thing that settles it. */
  check?: string;
}

/** What a review nobody requires is asked to answer with. */
export const OBJECTION_LINES = `Name the strongest other explanation and the assumption most likely to be wrong, each only if it is credible. For each objection one line: "OBJECTION (${Object.keys(OBJECTIONS).join("|")}): what is wrong, with the record or input that shows it | CHECK: the smallest check that settles it". No supported objection is a good answer.`;

export const objectionsOf = (answer: string): Objection[] =>
  [...answer.matchAll(/^\W*OBJECTION\s*\(([a-z-]+)\)\W*\s*(.+)$/gim)].flatMap((m) => {
    const kind = m[1].toLowerCase(), [text, check] = m[2].split(/\|\s*\**CHECK\**:/i).map((x) => x.replace(/[\s*|]+$/, "").trim());
    return Object.hasOwn(OBJECTIONS, kind) ? [{ kind: kind as ObjectionKind, text, ...(check ? { check } : {}) }] : [];
  });

/** Speaks against the work: it names what shows it, and how to see it. Without a check it is a claim like any other. */
export const supported = (o: Objection): boolean => (o.kind === "contradiction" || o.kind === "counterexample") && !!o.check;

/** Why an answer does not hold work up, or undefined when it has an objection with evidence. */
export function notHeld(answer: string): string | undefined {
  const all = objectionsOf(answer);
  if (all.some(supported)) return undefined;
  const open = all.filter((o) => o.check);
  return `the review gives no contradiction or counterexample with a check: it does not hold the work up. ${open.length ? `To test, as work of its own: ${open.map((o) => o.check).join("; ")}` : all.length ? "Record it as an open question" : "It has no objection of a named kind"}`;
}
