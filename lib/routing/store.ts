/**
 * Where a lane's routing is kept: STATE/routing/. evidence.jsonl is what the controller was given, in order;
 * decisions.jsonl every decision, outcome and transition; scopes/ the current states, a cache of the fold that is
 * rebuilt from evidence.jsonl when it is missing. Everything a replay needs is here.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Ledger, harnessStamp } from "../ledger.ts";
import { withLock } from "../state.ts";
import { type ControllerCfg, type Evidence, type Scope, type StepResult, type Transition, newScope, scopeKey, step } from "./adaptive.ts";
import type { PastRun, Tokens } from "./economics.ts";
import { harnessEvidence } from "./signals.ts";

export const storeDir = (stateDir: string) => path.join(stateDir, "routing");

export type Result = "useful" | "not-useful" | "failed" | "unknown";

/** What a routed run came to. `result` is unknown until a record says otherwise; a model's own word is not one. */
export interface Outcome {
  type: "outcome";
  id: string;
  ts: string;
  result: Result;
  /** What was useful: a verified improvement, a mechanism, a bound, an eliminated region, a flaw found, a reusable part. */
  kind?: string;
  usd?: number | null;
  costKind?: "billed" | "estimated" | "unknown";
  tokens?: Tokens;
  quota?: number;
  wallMinutes?: number;
  gpuMinutes?: number;
  experiments?: number;
  text?: string;
  refs?: string[];
}

/**
 * The operator lets one run, and the runs it starts, go past the budgets (docs/routing.md "Overriding a budget"). `id`:
 * the lane session's decision, or a name of its own for a lane without one. `off`: taken back.
 */
export interface Override {
  type: "override";
  id: string;
  ts: string;
  by: "user";
  reason?: string;
  off?: boolean;
}

export type StoreRow = ({ type: "decision" } & import("./decide.ts").Decision) | Outcome | Override | ({ type: "transition"; scope: string; config?: string } & Transition);

const read = <T>(file: string): T[] => {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((l) => {
    try {
      return l.trim() ? [JSON.parse(l) as T] : [];
    } catch {
      return [];
    }
  });
};

const append = (file: string, row: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
};

export const readDecisionRows = (stateDir: string): StoreRow[] => read(path.join(storeDir(stateDir), "decisions.jsonl"));
export const appendRow = (stateDir: string, row: StoreRow): void => append(path.join(storeDir(stateDir), "decisions.jsonl"), { ...harnessStamp(), ...row });

/** The override a run has: its own, or the one of the run that started it. */
export function overrideFor(rows: StoreRow[], id: string | undefined): Override | undefined {
  if (!id) return undefined;
  const from = rows.findLast((r) => r.type === "decision" && r.id === id) as { request?: { override?: { run: string } } } | undefined;
  const run = from?.request?.override?.run ?? id;
  const o = rows.findLast((r) => r.type === "override" && r.id === run) as Override | undefined;
  return o && !o.off ? o : undefined;
}

/** `created`: when its scope was, before which the harness's records do not concern it. */
export type StoredEvidence = Evidence & { scope: string; created: string };
export const readEvidence = (stateDir: string): StoredEvidence[] => read(path.join(storeDir(stateDir), "evidence.jsonl"));

/** The evidence as the controller was given it. */
export const plain = ({ scope: _s, created: _c, ...e }: StoredEvidence): Evidence => e;

const scopeFile = (stateDir: string, key: string) => path.join(storeDir(stateDir), "scopes", `${encodeURIComponent(key)}.json`);

function writeScope(stateDir: string, s: Scope): void {
  const f = scopeFile(stateDir, s.key);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(`${f}.${process.pid}.tmp`, JSON.stringify(s, null, 1));
  fs.renameSync(`${f}.${process.pid}.tmp`, f);
}

/** A scope as it is now: its file, else the fold of its evidence, else a new one. */
export function readScope(stateDir: string, lane: string, family: string | undefined, c: ControllerCfg, now: string): Scope {
  const key = scopeKey(lane, family);
  try {
    return JSON.parse(fs.readFileSync(scopeFile(stateDir, key), "utf-8"));
  } catch {
    const mine = readEvidence(stateDir).filter((e) => e.scope === key);
    return mine.length ? step(newScope(lane, mine[0].created, family), mine.map(plain), c).scope : newScope(lane, now, family);
  }
}

export function readScopes(stateDir: string): Scope[] {
  const dir = path.join(storeDir(stateDir), "scopes");
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
  return names.flatMap((f) => {
    try {
      return [JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8")) as Scope];
    } catch {
      return [];
    }
  });
}

/**
 * Bring a scope up to date: what the harness recorded since it was created and has not seen, then `extra`, in order.
 * Evidence is written down before the state that follows from it, so a crash in between repeats nothing and loses
 * nothing.
 */
export function sync(stateDir: string, o: { lane: string; family?: string; cfg: ControllerCfg; now: string; extra?: Evidence[]; config?: string; ledgerFile?: string }): StepResult {
  return withLock(storeDir(stateDir), () => {
    const scope = readScope(stateDir, o.lane, o.family, o.cfg, o.now);
    const seen = new Set(scope.seen);
    const recorded = readEvidence(stateDir).filter((e) => e.scope === scope.key && !seen.has(e.id));
    const known = new Set([...seen, ...recorded.map((e) => e.id)]);
    const rows = new Ledger(o.ledgerFile ?? path.join(stateDir, "experiments.jsonl")).read();
    const fresh = [...harnessEvidence(stateDir, rows, scope.createdAt, o.family), ...(o.extra ?? [])].filter((e) => !known.has(e.id));
    const file = path.join(storeDir(stateDir), "evidence.jsonl");
    const r = step(scope, [...recorded.map(plain), ...fresh], o.cfg);
    const refused = new Set(r.refused.map((x) => x.id));
    for (const e of fresh) if (!refused.has(e.id)) append(file, { ...e, scope: scope.key, created: scope.createdAt });
    for (const t of r.transitions) appendRow(stateDir, { type: "transition", scope: scope.key, ...(o.config ? { config: o.config } : {}), ...t });
    writeScope(stateDir, r.scope);
    return r;
  });
}

/** Finished runs, for estimates: each decision that ran, with its outcome. */
export function pastRuns(rows: StoreRow[]): Array<PastRun & { id: string; outcome: Outcome; decision: import("./decide.ts").Decision }> {
  const last = new Map<string, Outcome>();
  for (const r of rows) if (r.type === "outcome") last.set(r.id, { ...(last.get(r.id) ?? {}), ...r });
  return rows.flatMap((r) => {
    if (r.type !== "decision" || !r.model) return [];
    const o = last.get(r.id);
    return o ? [{ id: r.id, model: r.model, role: r.role, usd: o.usd, tokens: o.tokens, gpuMinutes: o.gpuMinutes, wallMinutes: o.wallMinutes, outcome: o, decision: r }] : [];
  });
}
