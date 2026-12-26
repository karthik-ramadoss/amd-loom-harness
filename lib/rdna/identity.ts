/**
 * Content-based identity for RDNA artifacts, workloads, and launches.
 *
 * Hashing only `.loom` source misses that distinct sources can compile to byte-identical
 * HSACOs, while hashing only the HSACO misses that the same binary under another launch
 * geometry, binding plan, toolchain version, compiler flags, or host program is another
 * execution. Any missing or unknown part marks the key `"incomplete"` with `key: null`,
 * and `keysMatch` always returns `false` for incomplete keys so unknown identity never
 * silently matches across runs.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { CompileReportEvidence, Dim3 } from "./evidence.ts";

export interface UnknownPart {
  readonly unknown: true;
  readonly reason?: string;
}

export const UNKNOWN: UnknownPart = Object.freeze({ unknown: true });
export const unknownPart = (reason?: string): UnknownPart =>
  reason ? Object.freeze({ unknown: true, reason }) : UNKNOWN;
export const isUnknown = (v: unknown): v is UnknownPart =>
  Boolean(v && typeof v === "object" && (v as UnknownPart).unknown === true);

export type MaybeKnown<T> = T | UnknownPart | undefined | null;

export const hashBytes = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

export const hashArtifactFile = (filePath: string): string =>
  hashBytes(fs.readFileSync(filePath));

/** Deterministic canonical JSON with sorted object keys and omitted `undefined` properties. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`non-finite number in canonical identity: ${value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(",")}]`;
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const k of Object.keys(rec).sort()) {
      if (rec[k] === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJson(rec[k])}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error(`unsupported type in canonical identity: ${typeof value}`);
}

export interface BindingDescriptor {
  readonly name?: string;
  readonly kind: string;
  readonly dtype?: string;
  readonly shape?: readonly number[];
  readonly stride?: readonly number[];
  readonly alignmentBytes?: number;
  readonly byteOffset?: number;
  readonly byteLength?: number;
  readonly addressSpace?: string;
  readonly scalarValue?: string | number | boolean;
}

export interface LaunchGeometryInput {
  readonly workgroupSize?: MaybeKnown<readonly [number, number, number] | Dim3>;
  readonly grid?: MaybeKnown<readonly [number, number, number] | Dim3>;
  readonly waveSize?: MaybeKnown<number>;
}

export interface ToolchainIdentityInput {
  readonly sdkVersion?: MaybeKnown<string>;
  readonly target?: MaybeKnown<string>;
  readonly format?: MaybeKnown<string>;
  readonly flags?: MaybeKnown<readonly string[]>;
}

export interface ArtifactParticipant {
  readonly target: MaybeKnown<string>;
  readonly sha256: MaybeKnown<string>;
  readonly format?: MaybeKnown<string>;
  readonly role?: string;
}

export interface WorkloadKeyInput {
  readonly model?: MaybeKnown<string>;
  readonly quant?: MaybeKnown<string>;
  readonly root?: MaybeKnown<string>;
  readonly shape?: MaybeKnown<readonly number[] | Record<string, number>>;
  readonly batch?: MaybeKnown<number>;
  readonly context?: MaybeKnown<number>;
  readonly prefillChunk?: MaybeKnown<number>;
  readonly draftDepth?: MaybeKnown<number>;
  readonly acceptedTokenPolicy?: MaybeKnown<string>;
  readonly routeDigest?: MaybeKnown<string>;
  readonly seedSet?: MaybeKnown<readonly number[]>;
  readonly cacheRegime?: MaybeKnown<string>;
  readonly concurrentWorkload?: MaybeKnown<string>;
  readonly topology?: MaybeKnown<string>;
  readonly placement?: MaybeKnown<string>;
  readonly deviceIds?: MaybeKnown<readonly string[]>;
  readonly powerState?: MaybeKnown<string>;
  readonly driver?: MaybeKnown<string>;
  readonly sdk?: MaybeKnown<string>;
}

export interface ExecutionKeyInput {
  readonly artifacts?: MaybeKnown<readonly ArtifactParticipant[]>;
  readonly entryPoints?: MaybeKnown<readonly string[]>;
  readonly launch?: MaybeKnown<LaunchGeometryInput>;
  readonly bindings?: MaybeKnown<readonly BindingDescriptor[]>;
  readonly toolchain?: MaybeKnown<ToolchainIdentityInput>;
  readonly workloadKey?: IdentityKey;
  readonly hostProgramSha256?: MaybeKnown<string>;
  readonly syncGraphDigest?: MaybeKnown<string>;
  readonly resourceAllocation?: MaybeKnown<Record<string, unknown>>;
  readonly alignmentClass?: MaybeKnown<string>;
  readonly timingMethod?: MaybeKnown<string>;
  readonly harnessVersion?: MaybeKnown<string>;
  readonly comparisonProtocol?: MaybeKnown<Record<string, unknown>>;
}

export type IdentityKeyKind = "rdna.workload_key.v1" | "rdna.execution_key.v1";
export type KeyStatus = "complete" | "incomplete";

export interface IdentityKey {
  readonly kind: IdentityKeyKind;
  readonly status: KeyStatus;
  /** SHA-256 digest when `status === "complete"`; always `null` when any part is unknown. */
  readonly key: string | null;
  /** Sorted dotted paths of missing or unknown parts (empty iff `status === "complete"`). */
  readonly unknownParts: readonly string[];
  readonly artifactSha256?: string | null;
  readonly canonical: Record<string, unknown>;
}

const isMissing = (v: unknown): boolean => v === undefined || v === null || isUnknown(v);

function checkNonEmptyStr(v: unknown, path: string, unknowns: string[]): string | undefined {
  if (isMissing(v) || typeof v !== "string" || v.trim().length === 0) {
    unknowns.push(path);
    return undefined;
  }
  return v;
}

function normDim(v: unknown, path: string, unknowns: string[]): [number, number, number] | undefined {
  if (isMissing(v)) {
    unknowns.push(path);
    return undefined;
  }
  if (Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isInteger(n) && n > 0)) {
    return [v[0], v[1], v[2]];
  }
  if (v && typeof v === "object") {
    const d = v as Partial<Dim3>;
    if (
      typeof d.x === "number" && Number.isInteger(d.x) && d.x > 0 &&
      typeof d.y === "number" && Number.isInteger(d.y) && d.y > 0 &&
      typeof d.z === "number" && Number.isInteger(d.z) && d.z > 0
    ) {
      return [d.x, d.y, d.z];
    }
  }
  unknowns.push(path);
  return undefined;
}

function finishKey(
  kind: IdentityKeyKind,
  canonical: Record<string, unknown>,
  unknowns: string[],
  artifactSha256?: string | null,
): IdentityKey {
  const unknownParts = [...new Set(unknowns)].sort();
  if (unknownParts.length > 0) {
    return { kind, status: "incomplete", key: null, unknownParts, ...(artifactSha256 !== undefined ? { artifactSha256 } : {}), canonical };
  }
  const key = hashBytes(canonicalJson({ kind, ...canonical }));
  return { kind, status: "complete", key, unknownParts: [], ...(artifactSha256 !== undefined ? { artifactSha256 } : {}), canonical };
}

const WORKLOAD_FIELDS: ReadonlyArray<keyof WorkloadKeyInput> = [
  "model", "quant", "root", "shape", "batch", "context", "prefillChunk",
  "draftDepth", "acceptedTokenPolicy", "routeDigest", "seedSet", "cacheRegime",
  "concurrentWorkload", "topology", "placement", "deviceIds", "powerState", "driver", "sdk",
];

/** Build a content-addressed workload key; any omitted or unknown field disables reuse across runs. */
export function buildWorkloadKey(input: WorkloadKeyInput): IdentityKey {
  const unknowns: string[] = [];
  const canonical: Record<string, unknown> = {};
  for (const field of WORKLOAD_FIELDS) {
    const v = input[field];
    if (isMissing(v) || (typeof v === "string" && v.trim().length === 0)) {
      unknowns.push(field);
    } else if (typeof v === "number" && !Number.isFinite(v)) {
      unknowns.push(field);
    } else {
      canonical[field] = v;
    }
  }
  return finishKey("rdna.workload_key.v1", canonical, unknowns);
}

/** Build a content-addressed execution key binding finalized artifact bytes to launch, bindings, and toolchain. */
export function buildExecutionKey(input: ExecutionKeyInput): IdentityKey {
  const unknowns: string[] = [];
  const canonical: Record<string, unknown> = {};
  let artifactSha256: string | null = null;

  // 1. Finalized artifact participants
  if (isMissing(input.artifacts) || !Array.isArray(input.artifacts) || input.artifacts.length === 0) {
    unknowns.push("artifacts");
  } else {
    const normArts: Array<Record<string, unknown>> = [];
    let allHashesKnown = true;
    input.artifacts.forEach((a, i) => {
      const target = checkNonEmptyStr(a.target, `artifacts[${i}].target`, unknowns);
      const sha = checkNonEmptyStr(a.sha256, `artifacts[${i}].sha256`, unknowns);
      const format = a.format !== undefined ? checkNonEmptyStr(a.format, `artifacts[${i}].format`, unknowns) : undefined;
      if (!sha) allHashesKnown = false;
      normArts.push({ target, sha256: sha, ...(format !== undefined ? { format } : {}), ...(a.role !== undefined ? { role: a.role } : {}) });
    });
    canonical.artifacts = normArts;
    if (allHashesKnown) {
      artifactSha256 = normArts.length === 1 ? (normArts[0].sha256 as string) : hashBytes(canonicalJson(normArts));
    }
  }

  // 2. Entry points
  if (isMissing(input.entryPoints) || !Array.isArray(input.entryPoints) || input.entryPoints.length === 0) {
    unknowns.push("entryPoints");
  } else {
    const eps: string[] = [];
    input.entryPoints.forEach((e, i) => {
      const s = checkNonEmptyStr(e, `entryPoints[${i}]`, unknowns);
      if (s) eps.push(s.replace(/^@/, ""));
    });
    canonical.entryPoints = eps;
  }

  // 3. Launch geometry
  if (isMissing(input.launch) || typeof input.launch !== "object") {
    unknowns.push("launch");
  } else {
    const l = input.launch;
    const workgroupSize = normDim(l.workgroupSize, "launch.workgroupSize", unknowns);
    const grid = normDim(l.grid, "launch.grid", unknowns);
    const waveOk = !isMissing(l.waveSize) && typeof l.waveSize === "number" && Number.isInteger(l.waveSize) && l.waveSize > 0;
    if (!waveOk) unknowns.push("launch.waveSize");
    canonical.launch = { workgroupSize, grid, waveSize: waveOk ? l.waveSize : undefined };
  }

  // 4. Bindings / arguments
  if (isMissing(input.bindings) || !Array.isArray(input.bindings)) {
    unknowns.push("bindings");
  } else {
    const normBindings: Array<Record<string, unknown>> = [];
    input.bindings.forEach((b, i) => {
      if (isMissing(b) || typeof b !== "object") {
        unknowns.push(`bindings[${i}]`);
        return;
      }
      const clean: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(b)) {
        if (v === undefined) continue;
        if (isUnknown(v)) unknowns.push(`bindings[${i}].${k}`);
        else clean[k] = v;
      }
      if (typeof clean.kind !== "string" || !clean.kind) unknowns.push(`bindings[${i}].kind`);
      normBindings.push(clean);
    });
    canonical.bindings = normBindings;
  }

  // 5. Toolchain version & compiler flags
  if (isMissing(input.toolchain) || typeof input.toolchain !== "object") {
    unknowns.push("toolchain");
  } else {
    const tc = input.toolchain;
    const sdkVersion = checkNonEmptyStr(tc.sdkVersion, "toolchain.sdkVersion", unknowns);
    const target = checkNonEmptyStr(tc.target, "toolchain.target", unknowns);
    const format = checkNonEmptyStr(tc.format, "toolchain.format", unknowns);
    let flags: readonly string[] | undefined;
    if (isMissing(tc.flags) || !Array.isArray(tc.flags) || !tc.flags.every((f) => typeof f === "string")) {
      unknowns.push("toolchain.flags");
    } else {
      flags = [...tc.flags];
    }
    canonical.toolchain = { sdkVersion, target, format, flags };
  }

  // 6. Optional workload key & host/comparison context
  if (input.workloadKey !== undefined) {
    if (input.workloadKey.kind !== "rdna.workload_key.v1" || input.workloadKey.status !== "complete" || !input.workloadKey.key) {
      const parts = input.workloadKey.unknownParts.length ? input.workloadKey.unknownParts : [""];
      for (const p of parts) unknowns.push(p ? `workload.${p}` : "workload");
    } else {
      canonical.workloadKey = input.workloadKey.key;
    }
  }

  const optionalKeys = [
    "hostProgramSha256",
    "syncGraphDigest",
    "resourceAllocation",
    "alignmentClass",
    "timingMethod",
    "harnessVersion",
    "comparisonProtocol",
  ] as const;
  for (const k of optionalKeys) {
    if (input[k] === undefined) continue;
    const v = input[k];
    if (v === null || isUnknown(v) || (typeof v === "string" && v.trim().length === 0)) {
      unknowns.push(k);
    } else {
      canonical[k] = v;
    }
  }

  return finishKey("rdna.execution_key.v1", canonical, unknowns, artifactSha256);
}

/** True iff both keys have the same kind, are complete, and share the same digest. Incomplete keys never match. */
export function keysMatch(a: IdentityKey, b: IdentityKey): boolean {
  return a.kind === b.kind && a.status === "complete" && b.status === "complete" && a.key !== null && a.key === b.key;
}

/** Bridge compile-report launch fields into execution-key input, keeping missing dynamic grids explicitly unknown. */
export function launchFromEvidence(ev: CompileReportEvidence): LaunchGeometryInput {
  return {
    workgroupSize: ev.workgroupSize.status === "present" ? ev.workgroupSize.value : unknownPart(ev.workgroupSize.reason ?? "not_in_report"),
    grid: ev.launchGrid.status === "present" ? ev.launchGrid.value : unknownPart(ev.launchGrid.reason ?? "not_in_report"),
    waveSize: ev.waveSize.status === "present" ? ev.waveSize.value : unknownPart(ev.waveSize.reason ?? "not_in_report"),
  };
}
