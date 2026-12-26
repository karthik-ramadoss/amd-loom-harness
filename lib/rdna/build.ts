/**
 * Offline multi-target Loom build runner over `lib/exec.ts`'s injectable `Runner`.
 *
 * Compiles one `.loom` source and root symbol across a target list sequentially
 * (strictly one worker), with an explicit memory cap, timeout, and GPU-hiding
 * environment variables (`ROCR_VISIBLE_DEVICES=""`, `HIP_VISIBLE_DEVICES=""`).
 * Compile errors preserve the compiler's own message without dropping sibling targets.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Runner, defaultRunner } from "../exec.ts";
import { type CompileReportReadResult, readCompileReport } from "./evidence.ts";

export const DEFAULT_OFFLINE_BUILD_MEMORY_MAX = "8G";
export const DEFAULT_OFFLINE_BUILD_TIMEOUT_MS = 120_000;

export interface OfflineBuildRequest {
  readonly sourcePath: string;
  readonly root: string;
  readonly targets: readonly string[];
  readonly outDir: string;
  readonly format?: string;
  readonly reportMode?: "details" | "summary";
  readonly checkFormat?: boolean;
  /** Extra compiler flags passed verbatim to `loom-compile` and retained for execution identity. */
  readonly flags?: readonly string[];
  readonly memoryMax?: number | string | false;
  readonly timeoutMs?: number;
  readonly loomCompileBin?: string;
  readonly loomFormatBin?: string;
  readonly toolchainVersion?: string;
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly signal?: AbortSignal;
}

export type TargetBuildFailureStatus =
  | "format_error"
  | "compile_error"
  | "timed_out"
  | "missing_artifact"
  | "missing_report"
  | "invalid_report_json";

export interface TargetBuildSuccess {
  readonly ok: true;
  readonly target: string;
  readonly targetFlag: string;
  readonly root: string;
  readonly artifactPath: string;
  readonly artifactBytes: number;
  readonly artifactSha256: string;
  readonly reportPath: string;
  readonly evidence: CompileReportReadResult;
  readonly command: readonly string[];
  readonly flags: readonly string[];
  readonly toolchainVersion: string | undefined;
}

export interface TargetBuildFailure {
  readonly ok: false;
  readonly target: string;
  readonly targetFlag: string;
  readonly root: string;
  readonly status: TargetBuildFailureStatus;
  readonly exitCode: number | null;
  readonly compilerMessage: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly command: readonly string[];
  readonly flags: readonly string[];
}

export type TargetBuildResult = TargetBuildSuccess | TargetBuildFailure;

export interface OfflineBuildResult {
  readonly ok: boolean;
  readonly sourcePath: string;
  readonly sourceSha256: string;
  readonly formatCheck?: {
    readonly ok: boolean;
    readonly compilerMessage: string;
    readonly command: readonly string[];
  };
  readonly results: readonly TargetBuildResult[];
}

const SAFE_TOKEN = /^[A-Za-z0-9_.-]+$/;

export function normalizeTarget(raw: string): { selector: string; flag: string } {
  const selector = raw.trim().replace(/^amdgpu:/, "");
  if (!SAFE_TOKEN.test(selector)) throw new Error(`invalid RDNA target selector: ${JSON.stringify(raw)}`);
  return { selector, flag: `amdgpu:${selector}` };
}

export function normalizeRoot(raw: string): { name: string; flag: string } {
  const name = raw.trim().replace(/^@/, "");
  if (!SAFE_TOKEN.test(name)) throw new Error(`invalid root symbol: ${JSON.stringify(raw)}`);
  return { name, flag: `@${name}` };
}

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
const msgOf = (stderr: string, stdout: string) => (stderr || stdout).trim();

/** Compile one `.loom` source and root across `req.targets` sequentially through `run`. */
export async function buildOffline(req: OfflineBuildRequest, run: Runner = defaultRunner): Promise<OfflineBuildResult> {
  if (!req.targets.length) throw new Error("buildOffline requires at least one target");
  const root = normalizeRoot(req.root);
  const targets = req.targets.map(normalizeTarget);
  const sourceSha256 = sha256(fs.readFileSync(req.sourcePath));
  fs.mkdirSync(req.outDir, { recursive: true });

  const format = req.format ?? "amdgpu-hsaco";
  const reportMode = req.reportMode ?? "details";
  const flags = [...(req.flags ?? [])];
  const compileBin = req.loomCompileBin ?? "loom-compile";
  const formatBin = req.loomFormatBin ?? "loom-format";
  const memoryMax = req.memoryMax !== undefined ? req.memoryMax : DEFAULT_OFFLINE_BUILD_MEMORY_MAX;
  const timeoutMs = req.timeoutMs ?? DEFAULT_OFFLINE_BUILD_TIMEOUT_MS;
  const env: Record<string, string | undefined> = {
    ROCR_VISIBLE_DEVICES: "",
    HIP_VISIBLE_DEVICES: "",
    ...req.env,
  };
  const runOpts = { cwd: req.cwd, env, timeoutMs, memoryMax, reapOnExit: true, signal: req.signal };

  let formatCheck: OfflineBuildResult["formatCheck"];
  if (req.checkFormat) {
    const fArgs = ["--check", req.sourcePath];
    const fCmd = [formatBin, ...fArgs];
    const fr = await run(formatBin, fArgs, runOpts);
    const fMsg = msgOf(fr.stderr, fr.stdout);
    const fOk = !fr.timedOut && fr.code === 0;
    formatCheck = { ok: fOk, compilerMessage: fMsg, command: fCmd };
    if (!fOk) {
      return {
        ok: false,
        sourcePath: req.sourcePath,
        sourceSha256,
        formatCheck,
        results: targets.map((t) => ({
          ok: false,
          target: t.selector,
          targetFlag: t.flag,
          root: root.name,
          status: fr.timedOut ? "timed_out" : "format_error",
          exitCode: fr.code,
          compilerMessage: fMsg,
          stdout: fr.stdout,
          stderr: fr.stderr,
          command: fCmd,
          flags,
        })),
      };
    }
  }

  // Strictly one worker: compile targets sequentially so offline builds stay bounded on shared hosts.
  const results: TargetBuildResult[] = [];
  for (const t of targets) {
    const artifactPath = path.join(req.outDir, `${t.selector}.hsaco`);
    const reportPath = path.join(req.outDir, `${t.selector}.report.json`);
    const args = [
      req.sourcePath,
      `--root=${root.flag}`,
      `--format=${format}`,
      `--target=${t.flag}`,
      `--output=${artifactPath}`,
      `--compile-report=${reportMode}`,
      `--compile-report-output=${reportPath}`,
      ...flags,
    ];
    const command = [compileBin, ...args];
    const r = await run(compileBin, args, runOpts);
    const compilerMessage = msgOf(r.stderr, r.stdout);

    if (r.timedOut || r.code !== 0) {
      results.push({
        ok: false,
        target: t.selector,
        targetFlag: t.flag,
        root: root.name,
        status: r.timedOut ? "timed_out" : "compile_error",
        exitCode: r.code,
        compilerMessage,
        stdout: r.stdout,
        stderr: r.stderr,
        command,
        flags,
      });
      continue;
    }

    if (!fs.existsSync(artifactPath)) {
      results.push({
        ok: false,
        target: t.selector,
        targetFlag: t.flag,
        root: root.name,
        status: "missing_artifact",
        exitCode: r.code,
        compilerMessage: compilerMessage || `compiler exited 0 without writing ${artifactPath}`,
        stdout: r.stdout,
        stderr: r.stderr,
        command,
        flags,
      });
      continue;
    }

    if (!fs.existsSync(reportPath)) {
      results.push({
        ok: false,
        target: t.selector,
        targetFlag: t.flag,
        root: root.name,
        status: "missing_report",
        exitCode: r.code,
        compilerMessage: compilerMessage || `compiler exited 0 without writing ${reportPath}`,
        stdout: r.stdout,
        stderr: r.stderr,
        command,
        flags,
      });
      continue;
    }

    const bytes = fs.readFileSync(artifactPath);
    let parsedReport: unknown;
    try {
      parsedReport = JSON.parse(fs.readFileSync(reportPath, "utf-8"));
    } catch (err) {
      results.push({
        ok: false,
        target: t.selector,
        targetFlag: t.flag,
        root: root.name,
        status: "invalid_report_json",
        exitCode: r.code,
        compilerMessage: (err as Error).message,
        stdout: r.stdout,
        stderr: r.stderr,
        command,
        flags,
      });
      continue;
    }

    results.push({
      ok: true,
      target: t.selector,
      targetFlag: t.flag,
      root: root.name,
      artifactPath,
      artifactBytes: bytes.length,
      artifactSha256: sha256(bytes),
      reportPath,
      evidence: readCompileReport(parsedReport, { entry: root.name }),
      command,
      flags,
      toolchainVersion: req.toolchainVersion,
    });
  }

  const ok = (!formatCheck || formatCheck.ok) && results.every((r) => r.ok && r.evidence.ok);
  return { ok, sourcePath: req.sourcePath, sourceSha256, formatCheck, results };
}
