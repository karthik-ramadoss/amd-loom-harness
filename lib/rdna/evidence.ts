/**
 * Version-pinned RDNA compile-report reader and sourced static target profiles.
 *
 * Unlike `lib/kernels.ts` (`parseCompileReport`), this module validates `kind` and
 * `schema_version`, keeps every missing field explicitly `"not_in_report"` (never 0),
 * marks static instruction and wait counts `"static"`, isolates per-entry rows in
 * multi-entry reports, and preserves unmodeled LDS bank coverage on targets such as
 * gfx1201 without misreporting 0 unmodeled rounds as conflict-free.
 */

export const SUPPORTED_REPORT_KIND = "loom.compile_report";
export const SUPPORTED_REPORT_SCHEMA_VERSION = 0 as const;

export type EvidenceField<T> =
  | { readonly status: "present"; readonly value: T }
  | { readonly status: "not_in_report"; readonly reason?: string };

export const present = <T>(value: T): EvidenceField<T> => ({ status: "present", value });
export const notInReport = <T>(reason?: string): EvidenceField<T> =>
  reason ? { status: "not_in_report", reason } : { status: "not_in_report" };

export interface Dim3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly flat: number;
}

export interface ResidencyConstraint {
  readonly name: string;
  readonly kind: string;
  readonly units: EvidenceField<number>;
  readonly roundedUnits: EvidenceField<number>;
  readonly independentTier: EvidenceField<number>;
  /** What waves share, and in what steps it is given out. */
  readonly poolUnits: EvidenceField<number>;
  readonly granularity: EvidenceField<number>;
  readonly limiting: EvidenceField<boolean>;
}

export interface SpillEvidence {
  readonly spillCount: EvidenceField<number>;
  readonly storageBytes: EvidenceField<number>;
  readonly storeCount: EvidenceField<number>;
  readonly storeBytes: EvidenceField<number>;
  readonly reloadCount: EvidenceField<number>;
  readonly reloadBytes: EvidenceField<number>;
}

export interface StaticInstructionCounts {
  readonly basis: "static";
  readonly instructions: EvidenceField<number>;
  readonly wmma: EvidenceField<number>;
  readonly swmmac: EvidenceField<number>;
  readonly valu: EvidenceField<number>;
  readonly salu: EvidenceField<number>;
  readonly dot: EvidenceField<number>;
  readonly globalLoads: EvidenceField<number>;
  readonly globalStores: EvidenceField<number>;
  readonly bufferLoads: EvidenceField<number>;
  readonly bufferStores: EvidenceField<number>;
  readonly localMemoryOps: EvidenceField<number>;
  readonly scalarMemoryOps: EvidenceField<number>;
}

export interface WaitEvidence {
  readonly basis: "static";
  readonly actionCount: EvidenceField<number>;
  readonly fullDrains: EvidenceField<number>;
  readonly partialWaits: EvidenceField<number>;
  readonly explicitWaits: EvidenceField<number>;
  readonly plannedWaits: EvidenceField<number>;
}

export interface CodeSizeEvidence {
  readonly codeBytes: EvidenceField<number>;
  readonly codeStorageBytes: EvidenceField<number>;
  readonly artifactBytes: EvidenceField<number>;
}

export type LdsBankCoverageStatus = "modeled" | "partial" | "unmodeled" | "unknown" | "no_packets";

export interface LdsBankModelInfo {
  readonly key: string;
  readonly revision?: string;
  readonly evidence?: string;
  readonly requestPolicy?: string;
  readonly waveSize?: number;
  readonly bankCount?: number;
  readonly bankWordBytes?: number;
  readonly packetBytes?: number;
}

export interface LdsBankCoverage {
  readonly status: LdsBankCoverageStatus;
  readonly modeledPackets: EvidenceField<number>;
  readonly unmodeledPackets: EvidenceField<number>;
  readonly exactPackets: EvidenceField<number>;
  readonly unknownPackets: EvidenceField<number>;
  readonly conflictedPackets: EvidenceField<number>;
  readonly requiredRounds: EvidenceField<number>;
  readonly uncontendedRounds: EvidenceField<number>;
  readonly extraRounds: EvidenceField<number>;
  readonly models: readonly LdsBankModelInfo[];
  readonly unmodeledReasons: readonly string[];
}

export interface CompileReportEvidence {
  readonly kind: typeof SUPPORTED_REPORT_KIND;
  readonly schemaVersion: typeof SUPPORTED_REPORT_SCHEMA_VERSION;
  readonly mode: "details" | "summary";
  readonly status: EvidenceField<{ readonly code: number; readonly name: string }>;
  readonly targetFamily: EvidenceField<string>;
  readonly targetKey: EvidenceField<string>;
  readonly backend: EvidenceField<string>;
  readonly artifactFormat: EvidenceField<string>;
  readonly entryName: string;
  readonly sourceFunction: EvidenceField<string>;
  readonly finalVgpr: EvidenceField<number>;
  readonly finalSgpr: EvidenceField<number>;
  readonly occupancyPct: EvidenceField<number>;
  readonly limitingResource: EvidenceField<string>;
  readonly residencyConstraints: readonly ResidencyConstraint[];
  readonly allocatedLdsBytes: EvidenceField<number>;
  readonly roundedLdsBytes: EvidenceField<number>;
  readonly scratchBytes: EvidenceField<number>;
  readonly workgroupSize: EvidenceField<Dim3>;
  readonly waveSize: EvidenceField<number>;
  readonly launchGrid: EvidenceField<Dim3>;
  readonly spills: SpillEvidence;
  readonly staticCounts: StaticInstructionCounts;
  readonly waits: WaitEvidence;
  readonly codeSize: CodeSizeEvidence;
  readonly ldsBankCoverage: EvidenceField<LdsBankCoverage>;
}

export type CompileReportReadErrorCode =
  | "invalid_json_shape"
  | "unknown_kind"
  | "unknown_schema_version"
  | "unknown_mode"
  | "missing_entries"
  | "entry_required"
  | "entry_not_found";

export type CompileReportReadResult =
  | { readonly ok: true; readonly report: CompileReportEvidence; readonly entries: readonly CompileReportEvidence[] }
  | { readonly ok: false; readonly status: "cannot_read"; readonly code: CompileReportReadErrorCode; readonly reason: string };

export interface SourcedFact<T> {
  readonly value: T;
  readonly source: string;
}

export interface RdnaTargetProfile {
  readonly targetKey: "gfx1151" | "gfx1201";
  readonly defaultWaveSize: SourcedFact<number>;
  readonly maxLdsBytes: SourcedFact<number>;
  readonly expectedLdsBankModel: SourcedFact<"modeled" | "unmodeled">;
}

/** Static target facts checked against offline compile reports; each carries its verified source. */
export const RDNA_TARGET_PROFILES: Readonly<Record<RdnaTargetProfile["targetKey"], RdnaTargetProfile>> = {
  gfx1151: {
    targetKey: "gfx1151",
    defaultWaveSize: { value: 32, source: "loom-compile 0.3.0 target_resources.subgroup_size and artifact manifest" },
    maxLdsBytes: { value: 65536, source: "loom-compile 0.3.0 artifact manifest max_workgroup_storage_bytes" },
    expectedLdsBankModel: { value: "modeled", source: "loom-compile 0.3.0 source_low.memory.bank_service (silicon-calibrated-vendor-model)" },
  },
  gfx1201: {
    targetKey: "gfx1201",
    defaultWaveSize: { value: 32, source: "loom-compile 0.3.0 target_resources.subgroup_size and artifact manifest" },
    maxLdsBytes: { value: 65536, source: "loom-compile 0.3.0 artifact manifest max_workgroup_storage_bytes" },
    expectedLdsBankModel: { value: "unmodeled", source: "loom-compile 0.3.0 source_low.memory.bank_service (target-model-unavailable)" },
  },
};

export function rdnaTargetProfile(targetKey: string): RdnaTargetProfile | undefined {
  const key = targetKey.replace(/^amdgpu:/, "");
  return key === "gfx1151" || key === "gfx1201" ? RDNA_TARGET_PROFILES[key] : undefined;
}

type Rec = Record<string, unknown>;
const isObj = (v: unknown): v is Rec => Boolean(v && typeof v === "object" && !Array.isArray(v));
const str = (v: unknown): EvidenceField<string> => (typeof v === "string" && v.length > 0 ? present(v) : notInReport());
const num = (v: unknown): EvidenceField<number> => (typeof v === "number" && Number.isFinite(v) ? present(v) : notInReport());
const bool = (v: unknown): EvidenceField<boolean> => (typeof v === "boolean" ? present(v) : notInReport());

function firstNum(...vals: unknown[]): EvidenceField<number> {
  for (const v of vals) if (typeof v === "number" && Number.isFinite(v)) return present(v);
  return notInReport();
}

function readDim3(v: unknown): EvidenceField<Dim3> {
  if (!isObj(v)) return notInReport();
  const { x, y, z, flat } = v;
  if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number") return notInReport();
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return notInReport();
  const f = typeof flat === "number" && Number.isFinite(flat) ? flat : x * y * z;
  return present({ x, y, z, flat: f });
}

function entryAliases(row: Rec): Set<string> {
  const out = new Set<string>();
  for (const k of ["function", "source_function", "target_export", "target_export_symbol"]) {
    if (typeof row[k] === "string" && row[k]) out.add(row[k] as string);
  }
  return out;
}

function sumField(groups: Rec[], read: (g: Rec) => unknown): EvidenceField<number> {
  let total = 0;
  for (const g of groups) {
    const v = read(g);
    if (typeof v !== "number" || !Number.isFinite(v)) return notInReport();
    total += v;
  }
  return present(total);
}

function classifyBankStatus(
  modeled: EvidenceField<number>,
  unmodeled: EvidenceField<number>,
  unknown: EvidenceField<number>,
): LdsBankCoverageStatus {
  if (modeled.status !== "present" || unmodeled.status !== "present" || unknown.status !== "present") {
    return "unknown";
  }
  const m = modeled.value;
  const u = unmodeled.value;
  const unk = unknown.value;
  if (m > 0 && u === 0 && unk === 0) return "modeled";
  if (m > 0) return "partial";
  if (u > 0) return "unmodeled";
  if (unk > 0) return "unknown";
  return "no_packets";
}

function readBankCoverage(report: Rec, aliases: Set<string>, single: boolean): EvidenceField<LdsBankCoverage> {
  const sl = isObj(report.source_low) ? report.source_low : undefined;
  const mem = sl && isObj(sl.memory) ? sl.memory : undefined;
  if (!mem) return notInReport();

  const allGroups = Array.isArray(mem.bank_service_groups) ? mem.bank_service_groups.filter(isObj) : [];
  const matched = allGroups.filter((g) => typeof g.function === "string" && aliases.has(g.function));
  const useGroups = matched.length > 0;
  const summary = !useGroups && single && isObj(mem.bank_service) ? mem.bank_service : undefined;
  if (!useGroups && !summary) return notInReport();

  const modeledPackets = useGroups
    ? sumField(matched, (g) => (isObj(g.summary) ? g.summary.modeled_packet_count : undefined))
    : num(summary!.modeled_packet_count);
  const unmodeledPackets = useGroups
    ? sumField(matched, (g) => (isObj(g.summary) ? g.summary.unmodeled_packet_count : undefined))
    : num(summary!.unmodeled_packet_count);
  const exactPackets = useGroups
    ? sumField(matched, (g) => (isObj(g.summary) ? g.summary.exact_packet_count : undefined))
    : num(summary!.exact_packet_count);
  const unknownPackets = useGroups
    ? sumField(matched, (g) => (isObj(g.summary) ? g.summary.unknown_packet_count : undefined))
    : num(summary!.unknown_packet_count);

  const status = classifyBankStatus(modeledPackets, unmodeledPackets, unknownPackets);

  const modelMap = new Map<string, LdsBankModelInfo>();
  const reasons = new Set<string>();
  for (const g of useGroups ? matched : allGroups) {
    if (isObj(g.model) && typeof g.model.key === "string" && !modelMap.has(g.model.key)) {
      modelMap.set(g.model.key, {
        key: g.model.key,
        revision: typeof g.model.revision === "string" ? g.model.revision : undefined,
        evidence: typeof g.model.evidence === "string" ? g.model.evidence : undefined,
        requestPolicy: typeof g.model.request_policy === "string" ? g.model.request_policy : undefined,
        waveSize: typeof g.model.wave_size === "number" ? g.model.wave_size : undefined,
        bankCount: typeof g.model.bank_count === "number" ? g.model.bank_count : undefined,
        bankWordBytes: typeof g.model.bank_word_bytes === "number" ? g.model.bank_word_bytes : undefined,
        packetBytes: typeof g.model.packet_bytes === "number" ? g.model.packet_bytes : undefined,
      });
    }
    if (isObj(g.unknown_evidence) && typeof g.unknown_evidence.reason === "string") {
      reasons.add(g.unknown_evidence.reason);
    }
  }
  const unmodeledReasons = [...reasons].sort();
  const unmodeledTag = unmodeledReasons[0] ?? status;

  const readStruct = (k: string): EvidenceField<number> => {
    if (status === "unknown" || modeledPackets.status !== "present" || modeledPackets.value <= 0) return notInReport(unmodeledTag);
    if (useGroups) {
      return sumField(matched, (g) => (isObj(g.summary) && isObj(g.summary.structural) ? g.summary.structural[k] : undefined));
    }
    return isObj(summary!.structural) ? num(summary!.structural[k]) : notInReport();
  };

  return present({
    status,
    modeledPackets,
    unmodeledPackets,
    exactPackets,
    unknownPackets,
    conflictedPackets: readStruct("conflicted_packet_count"),
    requiredRounds: readStruct("required_round_count"),
    uncontendedRounds: readStruct("uncontended_round_count"),
    extraRounds: readStruct("extra_round_count"),
    models: [...modelMap.values()],
    unmodeledReasons,
  });
}

function readResidency(report: Rec, aliases: Set<string>, single: boolean): ResidencyConstraint[] {
  const rc = isObj(report.residency_constraints) && Array.isArray(report.residency_constraints.rows)
    ? report.residency_constraints.rows.filter(isObj)
    : [];
  const rows = rc.filter((r) => (typeof r.function === "string" ? aliases.has(r.function) : single));
  return rows.map((r) => ({
    name: typeof r.name === "string" ? r.name : "<unknown>",
    kind: typeof r.kind === "string" ? r.kind : "<unknown>",
    units: num(r.units),
    roundedUnits: num(r.rounded_units),
    independentTier: num(r.independent_tier),
    poolUnits: num(r.pool_units),
    granularity: num(r.allocation_granularity),
    limiting: bool(r.limiting),
  }));
}

function parseEntry(report: Rec, row: Rec, mode: "details" | "summary", single: boolean): CompileReportEvidence {
  const aliases = entryAliases(row);
  const entryName =
    (typeof row.function === "string" && row.function) ||
    (typeof row.source_function === "string" && row.source_function) ||
    (typeof row.target_export === "string" && row.target_export) ||
    (typeof row.target_export_symbol === "string" && row.target_export_symbol) ||
    "<unnamed>";

  const topTr = single && isObj(report.target_resources) ? report.target_resources : undefined;
  const tr = isObj(row.target_resources) ? row.target_resources : topTr;
  const topMix = single && isObj(report.static_instruction_mix) ? report.static_instruction_mix : undefined;
  const mix = isObj(row.static_instruction_mix) ? row.static_instruction_mix : topMix;
  const topWp = single && isObj(report.wait_plan) ? report.wait_plan : undefined;
  const wp = isObj(row.wait_plan) ? row.wait_plan : topWp;
  const topWl = single && isObj(report.workload) ? report.workload : undefined;
  const wl = isObj(row.workload) ? row.workload : topWl;
  const topAlloc = single && isObj(report.allocation) ? report.allocation : undefined;
  const topMem = single && isObj(report.memory) ? report.memory : undefined;
  const topEmit = single && isObj(report.emission) ? report.emission : undefined;

  const residencyConstraints = readResidency(report, aliases, single);
  const ldsConstraint = residencyConstraints.find((c) => c.name === "amdgpu.lds");

  const statusObj = isObj(report.status) && typeof report.status.code === "number" && typeof report.status.name === "string"
    ? present({ code: report.status.code, name: report.status.name })
    : notInReport<{ readonly code: number; readonly name: string }>();

  const vecFinal = tr && isObj(tr.vector) && isObj(tr.vector.final) ? tr.vector.final : undefined;
  const sclFinal = tr && isObj(tr.scalar) && isObj(tr.scalar.final) ? tr.scalar.final : undefined;

  return {
    kind: SUPPORTED_REPORT_KIND,
    schemaVersion: SUPPORTED_REPORT_SCHEMA_VERSION,
    mode,
    status: statusObj,
    targetFamily: str(report.target_family),
    targetKey: str(report.target_key),
    backend: str(report.backend),
    artifactFormat: str(report.artifact_format),
    entryName,
    sourceFunction: str(row.source_function),
    finalVgpr: num(vecFinal?.register_count),
    finalSgpr: num(sclFinal?.register_count),
    occupancyPct: num(tr?.occupancy_percent),
    limitingResource: str(tr?.limiting_resource),
    residencyConstraints,
    allocatedLdsBytes: firstNum(row.local_memory_bytes, topMem?.local_bytes),
    roundedLdsBytes: ldsConstraint ? ldsConstraint.roundedUnits : notInReport(),
    scratchBytes: firstNum(row.private_memory_bytes, topMem?.private_bytes),
    workgroupSize: readDim3(wl?.workgroup_size),
    waveSize: num(tr?.subgroup_size),
    launchGrid: readDim3(wl?.workgroup_count),
    spills: {
      spillCount: firstNum(row.allocation_spill_count, topAlloc?.spill_count),
      storageBytes: firstNum(row.allocation_materialized_spill_storage_bytes, topAlloc?.materialized_spill_storage_bytes),
      storeCount: firstNum(row.allocation_materialized_spill_store_count, topAlloc?.materialized_spill_store_count),
      storeBytes: firstNum(row.allocation_materialized_spill_store_bytes, topAlloc?.materialized_spill_store_bytes),
      reloadCount: firstNum(row.allocation_materialized_reload_count, topAlloc?.materialized_reload_count),
      reloadBytes: firstNum(row.allocation_materialized_reload_bytes, topAlloc?.materialized_reload_bytes),
    },
    staticCounts: {
      basis: "static",
      instructions: firstNum(row.instruction_count, topEmit?.instruction_count),
      wmma: num(mix?.wmma_count),
      swmmac: num(mix?.swmmac_count),
      valu: num(mix?.vector_alu_count),
      salu: num(mix?.scalar_alu_count),
      dot: num(mix?.dot_count),
      globalLoads: num(mix?.global_load_count),
      globalStores: num(mix?.global_store_count),
      bufferLoads: num(mix?.buffer_load_count),
      bufferStores: num(mix?.buffer_store_count),
      localMemoryOps: num(mix?.local_memory_count),
      scalarMemoryOps: num(mix?.scalar_memory_count),
    },
    waits: {
      basis: "static",
      actionCount: num(wp?.action_count),
      fullDrains: num(wp?.full_drain_count),
      partialWaits: num(wp?.partial_wait_count),
      explicitWaits: num(wp?.explicit_action_count),
      plannedWaits: num(wp?.planned_action_count),
    },
    codeSize: {
      codeBytes: firstNum(row.code_byte_count, topEmit?.code_byte_count),
      codeStorageBytes: firstNum(row.code_storage_byte_count, topEmit?.code_storage_byte_count),
      artifactBytes: num(report.artifact_size),
    },
    ldsBankCoverage: readBankCoverage(report, aliases, single),
  };
}

const cannotRead = (code: CompileReportReadErrorCode, reason: string): CompileReportReadResult => ({
  ok: false,
  status: "cannot_read",
  code,
  reason,
});

/** Parse a version-0 `loom-compile` report (direct or benchmark envelope) into typed evidence. */
export function readCompileReport(raw: unknown, opts?: { entry?: string }): CompileReportReadResult {
  if (!isObj(raw)) return cannotRead("invalid_json_shape", "compile report must be a JSON object");

  const report = raw.type === "compile_report" && isObj(raw.compile_report) ? raw.compile_report : raw;
  if (report.kind !== SUPPORTED_REPORT_KIND) {
    return cannotRead("unknown_kind", `expected kind ${SUPPORTED_REPORT_KIND}, got ${String(report.kind)}`);
  }
  if (typeof report.schema_version !== "number" || !Number.isInteger(report.schema_version) || report.schema_version !== SUPPORTED_REPORT_SCHEMA_VERSION) {
    return cannotRead("unknown_schema_version", `unsupported schema_version ${JSON.stringify(report.schema_version)}; expected ${SUPPORTED_REPORT_SCHEMA_VERSION}`);
  }
  if (report.mode !== "details" && report.mode !== "summary") {
    return cannotRead("unknown_mode", `unsupported report mode ${JSON.stringify(report.mode)}`);
  }

  const rows = isObj(report.entries) && Array.isArray(report.entries.rows) ? report.entries.rows.filter(isObj) : [];
  if (!rows.length) return cannotRead("missing_entries", "compile report has no entries.rows");

  const single = rows.length === 1;
  const entries = rows.map((row) => parseEntry(report, row, report.mode as "details" | "summary", single));

  if (opts?.entry) {
    const want = opts.entry.replace(/^@/, "");
    const idx = rows.findIndex((row) => entryAliases(row).has(want));
    if (idx < 0) return cannotRead("entry_not_found", `entry ${opts.entry} is not in entries.rows`);
    return { ok: true, report: entries[idx], entries };
  }
  if (rows.length > 1) {
    return cannotRead(
      "entry_required",
      `compile report has ${rows.length} entries (${entries.map((e) => e.entryName).join(", ")}); pass { entry } to select one`,
    );
  }
  return { ok: true, report: entries[0], entries };
}
