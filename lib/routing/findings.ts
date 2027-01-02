/**
 * What the specialists brought, and what became of it (docs/routing.md "From a specialist to a result"): every finding,
 * objection and revised assumption on record with the disposition its records give it, every answer nobody has dealt with,
 * and the way from a run's cost to what was measured. Read from the routing's own records; an explicit decision
 * (lib/workstate.ts) stands over what is derived.
 */

import { createHash } from "node:crypto";
import * as path from "node:path";
import { Ledger, type LedgerEntry } from "../ledger.ts";
import type { Disposition, DispositionRow } from "../workstate.ts";
import { readDispositions } from "../workstate.ts";
import type { EvidenceKind, Transition } from "./adaptive.ts";
import type { Decision } from "./decide.ts";
import { type Outcome, type StoreRow, type StoredEvidence, pastRuns, readDecisionRows, readEvidence } from "./store.ts";

const ACTIONABLE = new Set<EvidenceKind>(["finding", "objection", "assumption-revision", "new-mechanism-needed"]);

export interface Finding {
  /** Short and stable: f and a hash of the evidence's id. */
  id: string;
  evidence: string;
  ts: string;
  kind: EvidenceKind;
  text: string;
  model?: string;
  refs: string[];
  /** The routed run it came from, when its refs name one. */
  run?: string;
  disposition: Disposition;
  why: string;
  /** When it got there. */
  since: string;
}

export const findingId = (evidenceId: string): string => `f${createHash("sha1").update(evidenceId).digest("hex").slice(0, 6)}`;

/** The consult rows of routed runs, by decision: loom_handoff writes one with the answer's file. */
const answersOf = (ledger: LedgerEntry[]): Map<string, LedgerEntry> => new Map(ledger.flatMap((r) => (r.kind === "consult" && r.run ? [[r.run, r] as const] : [])));

function runOf(e: StoredEvidence, answers: Map<string, LedgerEntry>): string | undefined {
  for (const r of e.refs ?? []) for (const [run, a] of answers) if (r.replace(/^decision:/, "") === run || (a.evidence && path.basename(r) === path.basename(a.evidence))) return run;
  return undefined;
}

/** What the controller's own records say of one: where it moved the lane, and how that ended. */
function derived(e: StoredEvidence, moves: Transition[], later: StoredEvidence[]): { disposition: Disposition; why: string; since: string } {
  const at = moves.findIndex((t) => t.evidence.includes(e.id) && t.rule !== "new-evidence");
  if (at < 0) return { disposition: "requires-verification", why: "nobody has looked at it yet", since: e.ts };
  const t = moves[at];
  if (t.to === "validate") {
    const end = moves.slice(at + 1).find((x) => x.from === "validate" && x.rule !== "resumed" && !["paused", "blocked"].includes(x.to));
    if (!end) return { disposition: "requires-verification", why: "waits for an independent review", since: t.ts };
    if (end.rule === "admitted") return { disposition: "accepted", why: end.reason, since: end.ts };
    if (end.rule === "review-unavailable") return { disposition: "deferred", why: end.reason, since: end.ts };
    return { disposition: "requires-verification", why: end.reason, since: end.ts };
  }
  const answer = later.find((x) => x.ts > t.ts && (x.kind === "understood" || x.kind === "finding"));
  return answer ? { disposition: "accepted", why: `taken up: ${answer.text ?? answer.kind}`, since: answer.ts } : { disposition: "requires-verification", why: `the lane went to ${t.to} for it`, since: t.ts };
}

export function findings(stateDir: string, ledger: LedgerEntry[], decided: Map<string, DispositionRow> = readDispositions(stateDir)): Finding[] {
  const all = readEvidence(stateDir);
  const rows = readDecisionRows(stateDir);
  const answers = answersOf(ledger);
  return all.flatMap((e, i) => {
    if (!ACTIONABLE.has(e.kind)) return [];
    const id = findingId(e.id);
    const own = decided.get(`finding:${id}`);
    const moves = rows.flatMap((r) => (r.type === "transition" && r.scope === e.scope ? [r as Transition] : []));
    const d = derived(e, moves, all.slice(i + 1).filter((x) => x.scope === e.scope));
    const run = e.run ?? runOf(e, answers);
    return [{ id, evidence: e.id, ts: e.ts, kind: e.kind, text: e.text ?? e.kind, ...(e.model ? { model: e.model } : {}), refs: e.refs ?? [], ...(run ? { run } : {}), ...(own ? { disposition: own.disposition, why: own.why, since: own.ts } : d) }];
  });
}

export interface Answer {
  run: string;
  role: string;
  model: string;
  question: string;
  file?: string;
  usd?: number | null;
  /** What came of it is not on record: no outcome, no evidence, no decision. */
  open: boolean;
  outcome?: Outcome;
}

/** The finished answers of specialists the lane asked with loom_handoff. */
export function answers(stateDir: string, ledger: LedgerEntry[], decided: Map<string, DispositionRow> = readDispositions(stateDir), rows: StoreRow[] = readDecisionRows(stateDir)): Answer[] {
  const asked = answersOf(ledger);
  const evidence = readEvidence(stateDir);
  return pastRuns(rows).flatMap((p) => {
    const a = asked.get(p.id);
    if (!a || p.outcome.text?.startsWith("did not start")) return [];
    const used = evidence.some((e) => e.run === p.id || runOf(e, new Map([[p.id, a]])) === p.id);
    return [{ run: p.id, role: p.role, model: p.model, question: a.text ?? p.decision.task, ...(a.evidence ? { file: a.evidence } : {}), usd: p.usd, outcome: p.outcome, open: p.outcome.result === "unknown" && !used && !decided.has(`answer:${p.id}`) }];
  });
}

/** From what was spent on specialists, over what was decided, to what was measured. */
export function formatTrace(stateDir: string, ledgerFile = path.join(stateDir, "experiments.jsonl")): string {
  const led = new Ledger(ledgerFile).read();
  const decided = readDispositions(stateDir);
  const all = answers(stateDir, led, decided);
  const found = findings(stateDir, led, decided);
  const usd = (x: number | null | undefined) => (typeof x === "number" ? `$${x.toFixed(2)}` : "cost not known");
  const measured = (refs: string[] | undefined) =>
    (refs ?? []).flatMap((r) => {
      const id = r.replace(/^(trial|ledger):/, "");
      const x = led.findLast((l) => (l.kind === "variant" || l.kind === "lever") && (l.label === id || l.id === id));
      return x ? [`${id}: ${(x.verdict ?? `${x.outcome}: ${x.reason ?? ""}`).slice(0, 120)}`] : [];
    });
  const after = (f: Finding) => led.filter((r) => r.ts > f.since && (r.kind === "variant" || (r.kind === "lever" && r.outcome !== "open")) && JSON.stringify(r).includes(f.id)).map((r) => `${r.label ?? r.lever ?? r.id}: ${(r.verdict ?? `${r.outcome}: ${r.reason ?? ""}`).slice(0, 120)}`);
  const line = (f: Finding, pad: string) => [`${pad}${f.id} ${f.kind}${f.model ? ` by ${f.model}` : ""}: ${f.text.slice(0, 140)}`, `${pad}  ${f.disposition}: ${f.why.slice(0, 160)}`, ...after(f).map((x) => `${pad}  measured: ${x}`)];
  const out: string[] = [];
  for (const a of all) {
    out.push(`${a.run}  ${a.role} on ${a.model}, ${usd(a.usd)}: ${a.question.slice(0, 120)}`);
    const mine = found.filter((f) => f.run === a.run);
    for (const f of mine) out.push(...line(f, "    "));
    const own = decided.get(`answer:${a.run}`);
    if (a.outcome && a.outcome.result !== "unknown") out.push(`    ${a.outcome.result}${a.outcome.text ? `: ${a.outcome.text}` : ""}`, ...measured(a.outcome.refs).map((x) => `    measured: ${x}`));
    else if (own) out.push(`    ${own.disposition}: ${own.why}`);
    else if (!mine.length) out.push("    nobody has said what it came to");
  }
  const loose = found.filter((f) => !f.run || !all.some((a) => a.run === f.run));
  if (loose.length) out.push("Without a run on record:", ...loose.flatMap((f) => line(f, "  ")));
  return out.join("\n") || "no specialist has been asked and nothing was found or objected yet";
}
