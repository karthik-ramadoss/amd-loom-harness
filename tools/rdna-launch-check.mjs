#!/usr/bin/env node
// Check concrete check.case kernel launches against kernel assumptions and buffer extents (R7a).
//
//   node tools/rdna-launch-check.mjs FILE.loom [--case NAME] [--target amdgpu:gfx1151] [--json]
//
// Exit codes: 0 (all proven or proven_except), 1 (any refused), 3 (any unknown, none refused), 2 (usage error).

import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { checkFileLaunches, exitCodeForResults } from "../lib/rdna/launch.ts";

export function formatLaunchResults(results) {
  const lines = [];
  for (const r of results) {
    const tag = `${r.verdict.toUpperCase().padEnd(13)} @${r.caseName}#${r.launchIndex} -> @${r.kernel} (${r.durationMs}ms)`;
    const extras = [];
    if (r.witnesses.length) extras.push(...r.witnesses.map((w) => w.kind === "buffer_size" ? `${w.kind}:${w.param} off=${w.offsetBytes}+${w.viewBytes}B>${w.tensorBytes}B` : w.kind === "empty_grid" ? `${w.kind}:${w.detail}` : `${w.kind}:${w.code} ${w.compilerLine}`));
    if (r.remainingAssumptions.length) extras.push(`except(${r.remainingAssumptions.length}): ${r.remainingAssumptions.join("; ")}`);
    if (r.unknownReason) extras.push(`reason=${r.unknownReason}${r.compilerLine ? ` (${r.compilerLine})` : ""}`);
    if (r.uncheckedBuffers.length) extras.push(`unchecked=[${r.uncheckedBuffers.join("; ")}]`);
    if (r.notes.length) extras.push(`notes=[${r.notes.join("; ")}]`);
    lines.push(extras.length ? `${tag} | ${extras.join(" | ")}` : tag);
  }
  return lines.join("\n");
}

export async function runLaunchCheckCli(argv, run) {
  const args = [...argv];
  const take = (flag) => {
    const i = args.indexOf(flag);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const json = args.includes("--json");
  const caseName = take("--case");
  const target = take("--target");
  const files = args.filter((a) => a !== "--json" && !a.startsWith("-"));
  if (files.length !== 1) {
    return { exitCode: 2, stdout: "", stderr: "usage: node tools/rdna-launch-check.mjs FILE.loom [--case NAME] [--target amdgpu:gfx1151] [--json]\n" };
  }
  const results = await checkFileLaunches({ sourcePath: path.resolve(files[0]), caseName, target }, run);
  const stdout = (json ? JSON.stringify(results, null, 2) : formatLaunchResults(results)) + "\n";
  return { exitCode: exitCodeForResults(results), stdout, stderr: "" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const res = await runLaunchCheckCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}
