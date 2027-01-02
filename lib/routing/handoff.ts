/**
 * What goes from one model to another (docs/routing.md "Handoffs"): a bounded sheet with references, never a
 * transcript, a log or a repository. A stronger model gets the question and the evidence behind it; a cheaper one gets
 * the refined hypothesis back in the same form.
 */

export interface Attempt {
  what: string;
  outcome: string;
  ref?: string;
}

export interface Handoff {
  objective: string;
  /** What is asked for: the one unresolved question. */
  question: string;
  deliverable: string;
  /** When to stop without an answer. */
  stop: string[];
  constraints?: string[];
  /** Facts with the record that verifies each. */
  facts?: Array<{ text: string; ref: string }>;
  hypothesis?: string;
  /** Files and lines, commits, documents. */
  sources?: string[];
  attempts?: Attempt[];
  /** Numbers with their uncertainty. */
  measurements?: string[];
  failureClass?: string;
  remaining?: string[];
}

export const HANDOFF_MAX = 8000;
const FIELD_MAX = 1200;
const LIST_MAX = 12;

/** What is missing or too long, or [] when the sheet can be sent. */
export function handoffErrors(h: Partial<Handoff>): string[] {
  const out: string[] = [];
  for (const k of ["objective", "question", "deliverable"] as const) if (!h[k]?.trim()) out.push(`${k}: missing`);
  if (!h.stop?.length) out.push("stop: missing (when to give up without an answer)");
  for (const [k, v] of Object.entries(h)) {
    const parts = (Array.isArray(v) ? v : [v]).map((x) => (typeof x === "string" ? x : JSON.stringify(x ?? "")));
    if (Array.isArray(v) && v.length > LIST_MAX) out.push(`${k}: ${v.length} entries, at most ${LIST_MAX}; name the record that has them all`);
    for (const p of parts) if (p.length > FIELD_MAX) out.push(`${k}: ${p.length} characters in one entry, at most ${FIELD_MAX}; give a path or record id instead`);
  }
  for (const f of h.facts ?? []) if (!f.ref) out.push(`facts: "${f.text.slice(0, 60)}" has no record behind it; it is a hypothesis`);
  const size = formatHandoff(h as Handoff).length;
  if (!out.length && size > HANDOFF_MAX) out.push(`${size} characters in all, at most ${HANDOFF_MAX}`);
  return out;
}

const list = (title: string, xs: string[] | undefined) => (xs?.length ? [`## ${title}`, ...xs.map((x) => `- ${x}`), ""] : []);

export function formatHandoff(h: Handoff): string {
  return [
    `# ${h.question ?? ""}`,
    "",
    `Objective: ${h.objective ?? ""}`,
    `Deliver: ${h.deliverable ?? ""}`,
    "",
    ...list("Stop when", h.stop),
    ...list("Constraints", h.constraints),
    ...list("Verified facts", h.facts?.map((f) => `${f.text} [${f.ref}]`)),
    ...(h.hypothesis ? [`## Current hypothesis (not verified)`, h.hypothesis, ""] : []),
    ...(h.failureClass ? [`Failure class: ${h.failureClass}`, ""] : []),
    ...list("Tried", h.attempts?.map((a) => `${a.what}: ${a.outcome}${a.ref ? ` [${a.ref}]` : ""}`)),
    ...list("Measured", h.measurements),
    ...list("Read", h.sources),
    ...list("What is left", h.remaining),
  ].join("\n").trimEnd();
}
