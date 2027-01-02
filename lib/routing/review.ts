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
}

const file = (stateDir: string) => path.join(storeDir(stateDir), "reviews.jsonl");

/** What a review's answer has to end with. */
export const VERDICT_LINE = 'End with one line: "VERDICT: admit", or "VERDICT: object: " and why.';

/** The verdict of a review's answer, its last one; undefined when it gave none. */
export function verdictOf(answer: string): "admit" | "object" | undefined {
  return [...answer.matchAll(/^\W*VERDICT:\W*(admit|object)\b/gim)].at(-1)?.[1].toLowerCase() as "admit" | "object" | undefined;
}

/**
 * The trusted files that differ from the champion (or from the last commit without one), with what they hold now; or in
 * `commit`, when that is what will be measured.
 */
export async function trustedChanges(cfg: LoomConfig, git: Git, commit?: string): Promise<Trusted[]> {
  const paths = (cfg.routing as ProjectRouting).review?.paths ?? {};
  const globs = Object.entries(paths).flatMap(([kind, ps]) => ps.map((p) => ({ kind: kind as ReviewKind, rx: globToRegExp(p) })));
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

/** A review was started on these files as they are now. */
export function recordReview(stateDir: string, r: ReviewRow): void {
  fs.mkdirSync(storeDir(stateDir), { recursive: true });
  fs.appendFileSync(file(stateDir), `${JSON.stringify(r)}\n`);
}

/** Why a change to trusted files may not go on, or undefined when each was admitted as it is. */
export function reviewRefusal(stateDir: string, changed: Trusted[]): string | undefined {
  let rows: ReviewRow[] = [];
  try {
    rows = fs.readFileSync(file(stateDir), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    // no review yet
  }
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
  return open.length ? `trusted files changed and need an independent review first (routing.review.paths):\n- ${open.join("\n- ")}\nAsk for it with loom_handoff, role assumption-review (or scientific-review), naming these files in sources; the author's model never reviews its own work.` : undefined;
}
