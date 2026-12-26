/**
 * Content-based identity for RDNA artifacts, workloads, and launches.
 *
 * Hashing only `.loom` source misses that distinct sources can compile to byte-identical
 * HSACOs, while hashing only the HSACO misses that the same binary under another launch
 * geometry, binding plan, toolchain version, compiler flags, or host program is another
 * execution. Every part of the key must be known (or explicitly `NOT_APPLICABLE`); any
 * missing or unknown part — including inside nested objects or arrays — marks the key
 * `"incomplete"` with `key: null`, and `keysMatch` always returns `false` so unknown
 * identity never silently matches across runs.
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

/** Explicit hashed marker for a key part that genuinely does not apply to this execution. */
export const NOT_APPLICABLE = "not_applicable" as const;
export type NotApplicable = typeof NOT_APPLICABLE;

export type MaybeKnown<T> = T | UnknownPart | undefined | null;

export const hashBytes = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

export const hashArtifactFile = (filePath: string): string =>
  hashBytes(fs.readFileSync(filePath));

/** Deterministic canonical JSON with sorted object keys. Only called on fully known values. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`non-finite number in canonical identity: ${value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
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
  readonly name?: MaybeKnown<string>;
  readonly kind: MaybeKnown<string>;
  readonly dtype?: MaybeKnown<string>;
  readonly shape?: MaybeKnown<readonly MaybeKnown<number>[]>;
  readonly stride?: MaybeKnown<readonly MaybeKnown<number>[]>;
  readonly alignmentBytes?: MaybeKnown<number>;
  readonly byteOffset?: MaybeKnown<number>;
  readonly byteLength?: MaybeKnown<number>;
  readonly addressSpace?: MaybeKnown<string>;
  readonly scalarValue?: MaybeKnown<string | number | boolean>;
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
  readonly workloadKey?: MaybeKnown<IdentityKey | NotApplicable>;
  readonly hostProgramSha256?: MaybeKnown<string>;
  readonly syncGraphDigest?: MaybeKnown<string>;
  readonly resourceAllocation?: MaybeKnown<Record<string, unknown> | NotApplicable>;
  readonly alignmentClass?: MaybeKnown<string>;
  readonly timingMethod?: MaybeKnown<string>;
  readonly harnessVersion?: MaybeKnown<string>;
  /** Optional: required only when reusing a comparison verdict across runs. */
  readonly comparisonProtocol?: MaybeKnown<Record<string, unknown> | NotApplicable>;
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
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

function normDim(v: unknown): [number, number, number] | UnknownPart {
  if (Array.isArray(v) && v.length === 3 && v.every(isPosInt)) return [v[0], v[1], v[2]];
  if (v && typeof v === "object" && !isUnknown(v)) {
    const d = v as Partial<Dim3>;
    if (isPosInt(d.x) && isPosInt(d.y) && isPosInt(d.z)) return [d.x, d.y, d.z];
  }
  return UNKNOWN;
}

/** Walk the entire canonical tree so no nested unknown, null, undefined, empty string, or NaN can slip into a hash. */
function walkUnknowns(value: unknown, path: string, unknowns: string[]): void {
  if (value === undefined || value === null || isUnknown(value)) {
    unknowns.push(path);
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) unknowns.push(path);
    return;
  }
  if (typeof value === "string") {
    if (value.trim().length === 0) unknowns.push(path);
    return;
  }
  if (typeof value === "boolean") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) walkUnknowns(value[i], `${path}[${i}]`, unknowns);
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      walkUnknowns(v, path ? `${path}.${k}` : k, unknowns);
    }
    return;
  }
  unknowns.push(path);
}

function finishKey(
  kind: IdentityKeyKind,
  canonical: Record<string, unknown>,
  extraUnknowns: string[],
  artifactSha256?: string | null,
): IdentityKey {
  const unknowns = [...extraUnknowns];
  walkUnknowns(canonical, "", unknowns);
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

/** Build a content-addressed workload key; any omitted or nested unknown field disables reuse across runs. */
export function buildWorkloadKey(input: WorkloadKeyInput): IdentityKey {
  const canonical: Record<string, unknown> = {};
  for (const field of WORKLOAD_FIELDS) canonical[field] = input[field];
  return finishKey("rdna.workload_key.v1", canonical, []);
}

function normalizeBinding(b: unknown): unknown {
  if (isMissing(b) || typeof b !== "object" || Array.isArray(b)) return UNKNOWN;
  const src = b as BindingDescriptor;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (v !== undefined) clean[k] = v;
  }
  clean.kind = src.kind === "buffer" || src.kind === "scalar" ? src.kind : UNKNOWN;
  if (clean.kind === "buffer") {
    clean.dtype = isNonEmptyStr(src.dtype) ? src.dtype : UNKNOWN;
    if (Array.isArray(src.shape) && src.shape.length > 0) {
      const dims: unknown[] = [];
      for (let i = 0; i < src.shape.length; i++) dims.push(isNonNegInt(src.shape[i]) ? src.shape[i] : UNKNOWN);
      clean.shape = dims;
    } else {
      clean.shape = UNKNOWN;
    }
    clean.alignmentBytes = isPosInt(src.alignmentBytes) ? src.alignmentBytes : UNKNOWN;
    clean.byteOffset = isNonNegInt(src.byteOffset) ? src.byteOffset : UNKNOWN;
  } else if (clean.kind === "scalar") {
    const sv = src.scalarValue;
    const svOk = (typeof sv === "number" && Number.isFinite(sv)) || typeof sv === "boolean" || isNonEmptyStr(sv);
    clean.scalarValue = svOk ? sv : UNKNOWN;
  }
  return clean;
}

const REQUIRED_EXECUTION_CONTEXT = [
  "hostProgramSha256",
  "syncGraphDigest",
  "resourceAllocation",
  "alignmentClass",
  "timingMethod",
  "harnessVersion",
] as const;

/** Build a content-addressed execution key binding finalized artifact bytes to launch, bindings, toolchain, and host context. */
export function buildExecutionKey(input: ExecutionKeyInput): IdentityKey {
  const extraUnknowns: string[] = [];
  const canonical: Record<string, unknown> = {};
  let artifactSha256: string | null = null;

  // 1. Finalized artifact participants
  if (!Array.isArray(input.artifacts) || input.artifacts.length === 0) {
    canonical.artifacts = UNKNOWN;
  } else {
    const normArts: unknown[] = [];
    let allHashesKnown = true;
    for (let i = 0; i < input.artifacts.length; i++) {
      const a = input.artifacts[i];
      if (isMissing(a) || typeof a !== "object") {
        allHashesKnown = false;
        normArts.push(UNKNOWN);
        continue;
      }
      if (!isNonEmptyStr(a.target) || !isNonEmptyStr(a.sha256) || (a.format !== undefined && !isNonEmptyStr(a.format))) {
        allHashesKnown = false;
      }
      normArts.push({
        target: a.target,
        sha256: a.sha256,
        ...(a.format !== undefined ? { format: a.format } : {}),
        ...(a.role !== undefined ? { role: a.role } : {}),
      });
    }
    canonical.artifacts = normArts;
    if (allHashesKnown) {
      artifactSha256 =
        normArts.length === 1
          ? ((normArts[0] as Record<string, unknown>).sha256 as string)
          : hashBytes(canonicalJson(normArts));
    }
  }

  // 2. Entry points
  if (!Array.isArray(input.entryPoints) || input.entryPoints.length === 0) {
    canonical.entryPoints = UNKNOWN;
  } else {
    const eps: unknown[] = [];
    for (let i = 0; i < input.entryPoints.length; i++) {
      const e = input.entryPoints[i];
      eps.push(typeof e === "string" ? e.replace(/^@/, "") : e);
    }
    canonical.entryPoints = eps;
  }

  // 3. Launch geometry
  if (isMissing(input.launch) || typeof input.launch !== "object" || Array.isArray(input.launch)) {
    canonical.launch = UNKNOWN;
  } else {
    const l = input.launch;
    canonical.launch = {
      workgroupSize: normDim(l.workgroupSize),
      grid: normDim(l.grid),
      waveSize: isPosInt(l.waveSize) ? l.waveSize : UNKNOWN,
    };
  }

  // 4. Bindings / arguments (buffers require dtype, shape, alignmentBytes, byteOffset; scalars require scalarValue)
  if (!Array.isArray(input.bindings)) {
    canonical.bindings = UNKNOWN;
  } else {
    const normBindings: unknown[] = [];
    for (let i = 0; i < input.bindings.length; i++) normBindings.push(normalizeBinding(input.bindings[i]));
    canonical.bindings = normBindings;
  }

  // 5. Toolchain version & compiler flags
  if (isMissing(input.toolchain) || typeof input.toolchain !== "object" || Array.isArray(input.toolchain)) {
    canonical.toolchain = UNKNOWN;
  } else {
    const tc = input.toolchain;
    let flags: unknown = UNKNOWN;
    if (Array.isArray(tc.flags)) {
      const arr: unknown[] = [];
      for (let i = 0; i < tc.flags.length; i++) arr.push(typeof tc.flags[i] === "string" ? tc.flags[i] : UNKNOWN);
      flags = arr;
    }
    canonical.toolchain = { sdkVersion: tc.sdkVersion, target: tc.target, format: tc.format, flags };
  }

  // 6. Required workload key & host/execution context (omitted = unknown; pass NOT_APPLICABLE when not applicable)
  if (input.workloadKey === NOT_APPLICABLE) {
    canonical.workloadKey = NOT_APPLICABLE;
  } else if (isMissing(input.workloadKey)) {
    canonical.workloadKey = UNKNOWN;
  } else if (typeof input.workloadKey !== "object" || input.workloadKey.kind !== "rdna.workload_key.v1") {
    extraUnknowns.push("workloadKey");
  } else if (input.workloadKey.status !== "complete" || !isNonEmptyStr(input.workloadKey.key)) {
    const parts = input.workloadKey.unknownParts.length ? input.workloadKey.unknownParts : [""];
    for (const p of parts) extraUnknowns.push(p ? `workloadKey.${p}` : "workloadKey");
  } else {
    canonical.workloadKey = input.workloadKey.key;
  }

  for (const k of REQUIRED_EXECUTION_CONTEXT) canonical[k] = input[k];

  // 7. comparisonProtocol stays optional (needed only when reusing a comparison verdict)
  if (input.comparisonProtocol !== undefined) canonical.comparisonProtocol = input.comparisonProtocol;

  return finishKey("rdna.execution_key.v1", canonical, extraUnknowns, artifactSha256);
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
