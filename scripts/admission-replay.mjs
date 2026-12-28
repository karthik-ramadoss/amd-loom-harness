#!/usr/bin/env node
/**
 * Replay scorer for admission-policy regression datasets (JSONL).
 * Computes false-negative rates (good lost / all good), lost candidate IDs, and GPU hours saved
 * (gross, net, and config retries) across periods, shipped status, and measured-gain splits.
 */
import * as fs from "node:fs";
import { pathToFileURL } from "node:url";

export const DEFAULT_RULES = ["R1", "R2", "R3", "R4", "R5"];

/** Load a JSONL admission dataset. */
export const loadCases = (filePath) =>
  fs.readFileSync(filePath, "utf-8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));

/** Build a policy function from a subset of frozen rule IDs. */
export function rulesPolicy(rules) {
  const set = new Set(rules);
  return (c) => {
    const trig = (c.rules_triggered ?? []).filter((r) => set.has(r));
    const reject = trig.length > 0;
    let saveS = 0, saveNetS = 0, retrySaveS = 0;
    if (c.verdict === "accepted") {
      for (const [r, v] of Object.entries(c.rules_retry_save_s ?? {})) if (set.has(r)) retrySaveS += Number(v) || 0;
      if (typeof c.union_retry_save_s === "number" && retrySaveS > c.union_retry_save_s) retrySaveS = c.union_retry_save_s;
    } else if (reject) {
      if ((c.rules_triggered ?? []).every((r) => set.has(r)) && typeof c.union_save_s === "number") {
        saveS = c.union_save_s;
        saveNetS = typeof c.union_save_net_s === "number" ? c.union_save_net_s : saveS;
      } else {
        for (const r of trig) {
          const g = Number(c.rules_save_s?.[r]) || 0;
          const n = Number(c.rules_save_net_s?.[r] ?? g) || 0;
          if (g > saveS) saveS = g;
          if (n > saveNetS) saveNetS = n;
        }
      }
    }
    return { reject, saveS, saveNetS, retrySaveS };
  };
}

const hrs = (s) => Math.round((s / 3600) * 10000) / 10000;

/** Score a slice of cases against policy(c) -> boolean | { reject, saveS?, saveNetS?, retrySaveS? }. */
export function scoreSlice(cases, policy) {
  let good = 0, lostGood = 0, traps = 0, trapsLost = 0, saveS = 0, saveNetS = 0, retrySaveS = 0;
  const lostNames = [];
  for (const c of cases) {
    const raw = policy(c);
    const dSave = c.verdict !== "accepted" ? (c.union_save_s ?? c.total_gpu_s ?? 0) : 0;
    const dNet = c.verdict !== "accepted" ? (c.union_save_net_s ?? dSave) : 0;
    const r = typeof raw === "boolean"
      ? { reject: raw, saveS: raw ? dSave : 0, saveNetS: raw ? dNet : 0, retrySaveS: 0 }
      : { reject: Boolean(raw?.reject), saveS: Number(raw?.saveS) || 0, saveNetS: Number(raw?.saveNetS ?? raw?.saveS) || 0, retrySaveS: Number(raw?.retrySaveS) || 0 };
    if (c.trap) traps++;
    if (c.verdict === "accepted") {
      good++;
      retrySaveS += r.retrySaveS;
      if (r.reject) { lostGood++; lostNames.push(c.id); if (c.trap) trapsLost++; }
    } else if (r.reject) {
      saveS += r.saveS;
      saveNetS += r.saveNetS;
    }
  }
  lostNames.sort();
  return {
    total: cases.length, good, lostGood, fnr: good ? lostGood / good : 0, lostNames,
    traps, trapsLost, gpuSavedH: hrs(saveS), gpuSavedNetH: hrs(saveNetS),
    retrySavedH: hrs(retrySaveS), totalSavedNetH: hrs(saveNetS + retrySaveS),
  };
}

/** Score a policy across overall, period, shipped, and measured-gain slices. */
export function scorePolicy(cases, policy) {
  const noGain = (c) => c.verdict === "accepted" && Boolean(c.accepted_without_measured_gain);
  return {
    overall: scoreSlice(cases, policy),
    p1: scoreSlice(cases.filter((c) => c.period === "P1"), policy),
    p2: scoreSlice(cases.filter((c) => c.period === "P2"), policy),
    shipped: scoreSlice(cases.filter((c) => c.shipped), policy),
    p1Shipped: scoreSlice(cases.filter((c) => c.period === "P1" && c.shipped), policy),
    p2Shipped: scoreSlice(cases.filter((c) => c.period === "P2" && c.shipped), policy),
    withMeasuredGain: scoreSlice(cases.filter((c) => !noGain(c)), policy),
    withoutMeasuredGain: scoreSlice(cases.filter(noGain), policy),
    p2WithMeasuredGain: scoreSlice(cases.filter((c) => c.period === "P2" && !noGain(c)), policy),
    p2WithoutMeasuredGain: scoreSlice(cases.filter((c) => c.period === "P2" && noGain(c)), policy),
  };
}

/** Score each individual rule and their union on a dataset. */
export function scoreRuleSuite(cases, rules = DEFAULT_RULES) {
  return {
    perRule: Object.fromEntries(rules.map((r) => [r, scorePolicy(cases, rulesPolicy([r]))])),
    union: scorePolicy(cases, rulesPolicy(rules)),
  };
}

const frac = (s) => `${s.lostGood}/${s.good} (${(s.fnr * 100).toFixed(1)}%)`;

/** Format a compact plain-text table for human reading. */
export function formatReport(cases, rules = DEFAULT_RULES) {
  const { perRule, union } = scoreRuleSuite(cases, rules);
  const lines = ["Rule   | P1 FNR       | P1 saved | P2 FNR        | P2 shipped FNR | P2 saved net (+retry) | Lost (P2)"];
  for (const [label, s] of [...rules.map((r) => [r, perRule[r]]), ["UNION", union]]) {
    const left = `${label.padEnd(6)} | ${frac(s.p1).padEnd(12)} | ${s.p1.gpuSavedNetH.toFixed(2).padStart(6)} h | ${frac(s.p2).padEnd(13)} | ${frac(s.p2Shipped).padEnd(14)} | ${s.p2.gpuSavedNetH.toFixed(2)} h (+${s.p2.retrySavedH.toFixed(2)} h)`;
    lines.push(`${left.padEnd(88)} | ${s.p2.lostNames.join(", ") || "-"}`);
  }
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file) { console.error("usage: admission-replay.mjs <cases.jsonl> [--json]"); process.exit(2); }
  const cases = loadCases(file);
  console.log(process.argv.includes("--json") ? JSON.stringify(scoreRuleSuite(cases), null, 2) : formatReport(cases));
}
