/**
 * What makes a bound proven (docs/routing.md "Proofs"): a certificate of `loom-pi discover` that the Lean checker
 * accepted, for the execution model and recording it names. A file name proves nothing. The certificate covers changes
 * to one group of parts while every other part keeps its recorded time and order, so the bound is of that group; it is
 * one of the whole program only when the group is all of it.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { CertAssumption } from "../discover/evidence.ts";
import { type GroupLimitSpec, analyzeLimits } from "../discover/limits.ts";
import { loadModel, loadTable } from "../discover/model.ts";
import { verifyLimits } from "../discover/verify.ts";
import type { Assumption } from "./bounds.ts";

export interface ProofFile {
  path: string;
  sha256: string;
}

export interface Proof {
  ts: string;
  /** The execution model, the recording and the limits it was checked from. */
  files: ProofFile[];
  device: string;
  group: string;
  /** Changes to the group alone do not reach this many percent. */
  targetPct: number;
  /** Step times by the checker, ns: as recorded, and the least that is left. */
  todayNs: number;
  leastNs: number;
  checker: ProofFile;
}

const sha = (file: string): string => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const named = (file: string): ProofFile => ({ path: path.resolve(file), sha256: sha(file) });

/** Why a proof no longer stands for its bound, or undefined: what it was checked from is gone or another. */
export function proofStale(p: Proof): string | undefined {
  for (const f of p.files) {
    try {
      if (sha(f.path) !== f.sha256) return `${path.basename(f.path)} changed since the proof`;
    } catch {
      return `${path.basename(f.path)} is gone`;
    }
  }
  return undefined;
}

/** A certificate's assumption in words. */
function inWords(a: CertAssumption, device: string, group: string): string {
  const why = a.text ? ` (${a.text})` : "";
  const text: Partial<Record<CertAssumption["kind"], string>> = {
    "time-kept": `every part but ${device}:${group} takes its recorded time${a.on.length ? "" : " (there is none)"}`,
    "order-kept": "the parts run in the recorded order",
    "placement-kept": `${group} stays on ${device}`,
    "tokens-kept": "a step gives the same tokens",
    "overlap-free": `nothing that runs beside ${group} changes its time`,
    recording: "the recording is a typical run",
    complete: "the execution model has every part of a step",
    reads: `${group} reads what it read${why}`,
    rate: `${device} gives no more than its proven rate (${a.source})`,
  };
  return text[a.kind] ?? `${a.kind}${why}`;
}

/** Check it now. Throws with the checker's word when it is not proved. */
export function prove(o: { model: string; recording: string; limits?: string; part: string; targetPct: number; checker?: string; ts: string; env?: NodeJS.ProcessEnv }): { proof: Proof; assumptions: Assumption[]; wholeProgram: boolean } {
  const at = o.part.indexOf(":");
  const [device, group] = [o.part.slice(0, at), o.part.slice(at + 1)];
  if (at < 1 || !group) throw new Error(`--part ${o.part}: DEVICE:GROUP of the execution model, such as gpu0:attention`);
  if (!Number.isInteger(o.targetPct) || o.targetPct <= 0) throw new Error("--target is a whole number of percent above zero");
  const model = loadModel(o.model);
  const table = loadTable(o.recording);
  const raw = o.limits ? JSON.parse(fs.readFileSync(o.limits, "utf-8")) : undefined;
  const groupLimits: GroupLimitSpec[] | undefined = Array.isArray(raw) ? raw : raw?.groupLimits;
  const opts = { targets: [o.targetPct], groupLimits, recordingPath: path.resolve(o.recording), recordingSha256: sha(o.recording) };
  const report = analyzeLimits(model, table, opts);
  const fam = report.families.find((f) => f.device === device && f.group === group);
  if (!fam) throw new Error(`no group ${o.part} in ${o.model}: ${report.families.map((f) => `${f.device}:${f.group}`).join(", ")}`);
  const cert = fam.targets[o.targetPct].certificate;
  if (!cert) throw new Error(`not proved: ${o.part} alone is ${fam.targets[o.targetPct].result}`);
  const rep = verifyLimits(model, table, { ...opts, report, checker: o.checker, env: o.env });
  const e = rep.exclusions.find((x) => x.device === device && x.group === group && x.targetPct === o.targetPct);
  if (e?.status !== "proved" || !e.checker || !rep.checker) throw new Error(`not proved: ${e?.status ?? "no answer"}${e?.reason ? `: ${e.reason}` : ""}${rep.checker ? "" : " (build it with proofs/discover/build.sh)"}`);
  return {
    proof: { ts: o.ts, files: [o.model, o.recording, ...(o.limits ? [o.limits] : [])].map(named), device, group, targetPct: o.targetPct, todayNs: e.checker.todayNs, leastNs: e.checker.chainNs, checker: named(rep.checker) },
    assumptions: cert.assumptions.filter((a) => a.kind !== "time-kept" || a.on.length).map((a) => ({ text: inWords(a, device, group), holds: true })),
    wholeProgram: model.nodes.every((n) => n.device === device && n.group === group),
  };
}
