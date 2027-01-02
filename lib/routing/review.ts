/**
 * Independent review of what trust rests on (docs/routing.md "Review"). The workspace says which files those are, by kind
 * (`routing.review.paths`): verification assumptions, a correctness check, a tolerance, the hardware model. A change to
 * one is not measured or submitted until a model other than its author's has admitted exactly these bytes; any later edit
 * asks again. A review is a loom_handoff to a review role, whose answer ends with its verdict.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "../config.ts";
import type { Git } from "../git.ts";
import { globToRegExp } from "../protect.ts";
import { readState } from "../state.ts";
import type { ProjectRouting, ReviewKind } from "./schema.ts";
import { notHeld } from "./selective.ts";
import { storeDir } from "./store.ts";

export interface Trusted {
  kind: ReviewKind;
  file: string;
  /** "" when the file was removed. */
  sha256: string;
}

interface ReviewRow {
  ts: string;
  decision: string;
  model: string;
  /** Where its answer is written. */
  answer: string;
  files: Trusted[];
  /** Nothing required it (lib/routing/selective.ts). */
  optional?: boolean;
}

const file = (stateDir: string) => path.join(storeDir(stateDir), "reviews.jsonl");

/** What a review's answer has to end with. */
export const VERDICT_LINE = 'End with one line: "VERDICT: admit", or "VERDICT: object: " and why.';

/** The verdict of a review's answer, its last one; undefined when it gave none. */
export function verdictOf(answer: string): "admit" | "object" | undefined {
  return [...answer.matchAll(/^\W*VERDICT:\W*(admit|object)\b/gim)].at(-1)?.[1].toLowerCase() as "admit" | "object" | undefined;
}

const trustedGlobs = (cfg: Pick<LoomConfig, "routing">) => Object.entries((cfg.routing as ProjectRouting).review?.paths ?? {}).flatMap(([kind, ps]) => ps.map((p) => ({ kind: kind as ReviewKind, rx: globToRegExp(p) })));

/**
 * The trusted files that differ from the champion (or from the last commit without one), with what they hold now; or in
 * `commit`, when that is what will be measured.
 */
export async function trustedChanges(cfg: LoomConfig, git: Git, commit?: string): Promise<Trusted[]> {
  const globs = trustedGlobs(cfg);
  if (!globs.length || !(await git.isRepo().catch(() => false))) return [];
  const base = readState(cfg.stateDir).champion?.commit;
  const kindOf = (f: string) => globs.find((g) => g.rx.test(f))?.kind;
  const sha = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
  if (commit) {
    const files = (await git.changedBetween(base ?? "HEAD", commit)).filter(kindOf).sort();
    return Promise.all(files.map(async (f) => ({ kind: kindOf(f)!, file: f, sha256: await git.readFile(commit, f).then((t) => (t === undefined ? "" : sha(t))) })));
  }
  const changed = new Set([...(await git.changedFiles(true)), ...(base ? await git.changedBetween(base, "HEAD").catch(() => []) : [])]);
  return [...changed].sort().flatMap((f) => {
    const kind = kindOf(f);
    if (!kind) return [];
    const full = path.join(cfg.workspace, f);
    return [{ kind, file: f, sha256: fs.existsSync(full) ? sha(fs.readFileSync(full)) : "" }];
  });
}

const readReviews = (stateDir: string): ReviewRow[] => {
  try {
    return fs.readFileSync(file(stateDir), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return []; // no review yet
  }
};

/** Why an objection may not move the lane: it cites a review that nothing required, and that has no evidence for it. */
export function unsupportedObjection(stateDir: string, refs: string[]): string | undefined {
  const r = readReviews(stateDir).findLast((x) => x.optional && refs.map((n) => n.trim().replace(/(?::\d+(?:[-:]\d+)*|#.*)$/, "")).some((n) => n === x.decision || (n.length > 3 && x.answer.endsWith(n))));
  return r && fs.existsSync(r.answer) ? notHeld(fs.readFileSync(r.answer, "utf-8")) : undefined;
}

/** A review was started on these files as they are now. */
export function recordReview(stateDir: string, r: ReviewRow): void {
  fs.mkdirSync(storeDir(stateDir), { recursive: true });
  fs.appendFileSync(file(stateDir), `${JSON.stringify(r)}\n`);
}

/** Who may review what no model is left to review: the operator, whose word is kept as a review's answer is. */
const OPERATOR = "the operator";

/**
 * The operator's own review of trusted files as they are now, for when no independent model is left. The gate stays what
 * it is: these bytes, by somebody other than the author, with the reason on record. Returns the files it covers.
 */
export function admitFiles(cfg: Pick<LoomConfig, "stateDir" | "workspace" | "routing">, files: string[], why: string, now: Date): Trusted[] {
  const globs = trustedGlobs(cfg);
  const trusted = files.map((f): Trusted => {
    const rel = path.relative(cfg.workspace, path.resolve(cfg.workspace, f));
    const kind = globs.find((g) => g.rx.test(rel))?.kind;
    if (!kind) throw new Error(`${rel} is not a trusted file here (routing.review.paths)`);
    const full = path.join(cfg.workspace, rel);
    return { kind, file: rel, sha256: fs.existsSync(full) ? createHash("sha256").update(fs.readFileSync(full)).digest("hex") : "" };
  });
  const id = `operator-${now.toISOString().replace(/[^0-9]/g, "")}`;
  const answer = path.join(storeDir(cfg.stateDir), "reviews", `${id}.md`);
  fs.mkdirSync(path.dirname(answer), { recursive: true });
  fs.writeFileSync(answer, `${why}\n\nVERDICT: admit\n`);
  recordReview(cfg.stateDir, { ts: now.toISOString(), decision: id, model: OPERATOR, answer, files: trusted });
  return trusted;
}

/** Why a change to trusted files may not go on, or undefined when each was admitted as it is. */
export function reviewRefusal(stateDir: string, changed: Trusted[]): string | undefined {
  const rows = readReviews(stateDir);
  const state = (t: Trusted): string | undefined => {
    const r = rows.findLast((x) => x.files.some((f) => f.file === t.file && f.sha256 === t.sha256));
    if (!r) return rows.some((x) => x.files.some((f) => f.file === t.file)) ? "changed since its review" : "not reviewed";
    const v = fs.existsSync(r.answer) ? verdictOf(fs.readFileSync(r.answer, "utf-8")) : undefined;
    return v === "admit" ? undefined : v === "object" ? `${r.model} objects (${r.answer})` : fs.existsSync(r.answer) ? `${r.model}'s review gave no verdict (${r.answer})` : `its review by ${r.model} (${r.decision}) is not finished`;
  };
  const open = changed.flatMap((t) => {
    const why = state(t);
    return why ? [`${t.file} (${t.kind}): ${why}`] : [];
  });
  return open.length ? `trusted files changed and need an independent review first (routing.review.paths):\n- ${open.join("\n- ")}\nAsk for it with loom_handoff, role assumption-review (or scientific-review), naming these files in sources; the author's model never reviews its own work. When no other model can run, the operator reviews them: loom-pi routing admit FILE... WHY.` : undefined;
}
