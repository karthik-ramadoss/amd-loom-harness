/**
 * Evidence from the harness's own records (docs/routing.md "Evidence"): trials and lever conclusions in the ledger,
 * measured stacks and promotions. Nothing here is written by the routing, and what a record does not say is not
 * inferred: an unmeasured trial, an inconclusive one or a parked exact change is no failure.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LedgerEntry } from "../ledger.ts";
import { familyKeys, leverFamily } from "../levernotes.ts";
import { causeKey } from "../streak.ts";
import type { Evidence } from "./adaptive.ts";
import { fromTrialVerdict, isFailure } from "./verification.ts";

/** Forecast bases that are a model of the hardware: one that is far off is a discrepancy; a wrong guess is not. */
const MODELLED = new Set(["kernel_test", "model", "roofline"]);

/**
 * The approach a change is: its kernels (else its lever's prefix) and the kind of idea when recorded, so that another
 * parameter value of one idea is the same approach and a different idea on the same kernel is not.
 */
export function approachOf(r: { lever?: string; kernels?: string[]; principle?: string; text?: string }): string | undefined {
  const named = (r.kernels ?? []).map((k) => `@${k}`).join(" ");
  const keys = familyKeys(leverFamily(r.lever ?? "", `${named} ${r.text ?? ""}`));
  const stems = keys.filter((k) => k.startsWith("@")).sort();
  const where = stems.length ? stems.join("+") : keys[0];
  return where ? `${where}${r.principle ? `:${r.principle.toLowerCase()}` : ""}` : undefined;
}

export function ledgerEvidence(rows: LedgerEntry[]): Evidence[] {
  const out: Evidence[] = [];
  // A forecast is written with the idea, its outcome with the conclusion: they meet in their thread.
  const saidIn = new Map<string, NonNullable<LedgerEntry["forecast"]>>();
  // The harness writes a trial twice: its variant row, and a lever row that names the lever and the variant row's id.
  const leverOf = new Map<string, LedgerEntry>();
  for (const r of rows) if (r.kind === "lever" && r.source === "harness") leverOf.set(r.evidence?.split(" ")[1] ?? "", r);
  for (const r of rows) {
    const base = { ts: r.ts, by: "harness" as const, refs: [`ledger:${r.id}`] };
    if (r.kind === "variant") {
      const lever = leverOf.get(r.id);
      const approach = approachOf({ lever: lever?.lever ?? r.lever ?? r.label, kernels: r.kernels, principle: r.principle });
      const text = `${r.label ?? r.id}: ${(r.verdict ?? "").slice(0, 160)}`;
      const cls = fromTrialVerdict(r.verdict);
      if (/did not engage|mechanism falsified/.test(r.probe ?? "")) out.push({ ...base, id: `mechanism:${r.id}`, kind: "mechanism-mismatch", approach, cause: approach, text: `${r.label ?? r.id}: ${r.probe!.slice(0, 160)}` });
      if (cls === "improved") out.push({ ...base, id: `trial:${r.id}`, kind: "kept", approach, text });
      else if (cls && isFailure(cls) && approach) out.push({ ...base, id: `trial:${r.id}`, kind: "failure", approach, cause: causeKey(r.verdict) ?? cls, text });
    }
    // The agent's own conclusion of a lever (a trial's comes from its variant row above).
    if (r.kind === "lever" && r.source !== "harness") {
      const approach = approachOf({ lever: r.lever, principle: r.principle, text: r.reason });
      const text = `${r.lever}: ${(r.reason ?? "").slice(0, 160)}`;
      if (r.outcome === "kept") out.push({ ...base, id: `lever:${r.id}`, kind: "kept", approach, text });
      else if (r.outcome === "rejected" && approach) out.push({ ...base, id: `lever:${r.id}`, kind: "failure", approach, cause: `rejected: ${r.stage ?? "concluded"}`, text });
    }
    const f = r.forecast ?? (r.threadId ? saidIn.get(r.threadId) : undefined);
    const o = r.forecastOutcome;
    if (r.forecast && !o) for (const id of [r.threadId, r.id]) if (id) saidIn.set(id, r.forecast);
    // What a forecast rests on must have been said, and its result recorded: neither is taken from the words of a note.
    if (f && o && MODELLED.has(f.basis) && !f.basisInferred && o.actualFrom !== "text") {
      // A range is read as two standard uncertainties either side; a point forecast has none, so it claims nothing.
      const sigma = f.range ? Math.abs(f.range[1] - f.range[0]) / 4 : undefined;
      const predicted = f.range ? (f.range[0] + f.range[1]) / 2 : f.value;
      const approach = approachOf({ lever: r.lever });
      out.push({ ...base, id: `forecast:${r.id}`, kind: "discrepancy", predicted, measured: o.actual, ...(sigma ? { sigma } : {}), approach, text: `${r.lever ?? r.id}: ${f.metric} predicted ${predicted}${f.unit} (${f.basis}), measured ${o.actual}${o.unit}` });
    }
  }
  return out;
}

const jsonl = (file: string): any[] => {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((l) => {
    try {
      return l.trim() ? [JSON.parse(l)] : [];
    } catch {
      return [];
    }
  });
};

/** Changes that were good alone and lost together: a measured stack that was not kept, a promotion taken back. */
export function compositionEvidence(stateDir: string): Evidence[] {
  const stack = jsonl(path.join(stateDir, "stack.jsonl"));
  const unfair = new Set(stack.filter((r) => r.op === "void").map((r) => r.trial));
  const out: Evidence[] = stack
    .filter((r) => r.op === "done" && !r.kept && r.ids?.length > 1 && !unfair.has(r.trial))
    .map((r) => ({ id: `stack:${r.trial}`, ts: r.ts, kind: "composition-regression", by: "harness", refs: [`trial:${r.trial}`, ...r.ids.map((i: string) => `stack:${i}`)], cause: [...r.ids].sort().join("+"), text: `${r.ids.join(" + ")} together were not kept (${r.trial})` }));
  for (const e of jsonl(path.join(stateDir, "events.jsonl"))) {
    if (e.type === "promotion-demoted") out.push({ id: `promotion:${e.data?.trial ?? e.ts}`, ts: e.ts, kind: "composition-regression", by: "harness", refs: [`trial:${e.data?.trial ?? "?"}`], cause: e.data?.trial, text: String(e.text).slice(0, 200) });
  }
  return out;
}

/** Everything the records say since a time, oldest first. `family`: only what concerns that hypothesis family. */
export function harnessEvidence(stateDir: string, rows: LedgerEntry[], since: string, family?: string): Evidence[] {
  return [...ledgerEvidence(rows), ...compositionEvidence(stateDir)]
    .filter((e) => e.ts >= since && (!family || e.approach?.split(":")[0].split("+").includes(family)))
    .sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id));
}
