// Version-pinned RDNA compile-report reader (lib/rdna/evidence.ts).
// Uses saved hrx-loom 0.3.0 fixtures; never spawns compiler or GPU binaries.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import {
  SUPPORTED_REPORT_KIND,
  SUPPORTED_REPORT_SCHEMA_VERSION,
  rdnaTargetProfile,
  readCompileReport,
  type EvidenceField,
} from "../lib/rdna/evidence.ts";

const loadFix = (rel: string) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), "utf-8"));
const gfx1151Wmma = () => loadFix("./fixtures/rdna/gfx1151-wmma.report.json");
const gfx1201Wmma = () => loadFix("./fixtures/rdna/gfx1201-wmma.report.json");
const gfx1151Dyn = () => loadFix("./fixtures/rdna/gfx1151-dyn-lds.report.json");
const gfx1201Dyn = () => loadFix("./fixtures/rdna/gfx1201-dyn-lds.report.json");

function expectPresent<T>(f: EvidenceField<T>, label: string): T {
  assert.equal(f.status, "present", `${label} should be present`);
  return f.value;
}

function expectMissing(f: EvidenceField<unknown>, label: string): void {
  assert.equal(f.status, "not_in_report", `${label} must stay not_in_report, never coerced to 0`);
}

test("gfx1151 details fixture extracts final registers, LDS, scratch, launch, static counts, waits, code size and modeled LDS coverage", () => {
  const res = readCompileReport(gfx1151Wmma());
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const r = res.report;
  assert.equal(r.kind, SUPPORTED_REPORT_KIND);
  assert.equal(r.schemaVersion, SUPPORTED_REPORT_SCHEMA_VERSION);
  assert.equal(r.mode, "details");
  assert.equal(r.entryName, "probe_wmma_gfx1151");
  assert.equal(expectPresent(r.targetKey, "targetKey"), "gfx1151");
  assert.equal(expectPresent(r.finalVgpr, "finalVgpr"), 32);
  assert.equal(expectPresent(r.finalSgpr, "finalSgpr"), 8);
  assert.equal(expectPresent(r.allocatedLdsBytes, "allocatedLdsBytes"), 512);
  assert.equal(expectPresent(r.roundedLdsBytes, "roundedLdsBytes"), 1024);
  assert.equal(expectPresent(r.scratchBytes, "scratchBytes"), 0);
  assert.equal(expectPresent(r.waveSize, "waveSize"), 32);
  assert.deepEqual(expectPresent(r.workgroupSize, "workgroupSize"), { x: 32, y: 1, z: 1, flat: 32 });
  assert.deepEqual(expectPresent(r.launchGrid, "launchGrid"), { x: 4, y: 1, z: 1, flat: 4 });
  assert.equal(expectPresent(r.spills.storageBytes, "spills.storageBytes"), 0);
  assert.equal(expectPresent(r.spills.reloadCount, "spills.reloadCount"), 0);
  assert.equal(expectPresent(r.spills.reloadBytes, "spills.reloadBytes"), 0);
  assert.equal(r.staticCounts.basis, "static");
  assert.equal(expectPresent(r.staticCounts.instructions, "instructions"), 26);
  assert.equal(expectPresent(r.staticCounts.wmma, "wmma"), 1);
  assert.equal(expectPresent(r.staticCounts.valu, "valu"), 5);
  assert.equal(expectPresent(r.staticCounts.globalLoads, "globalLoads"), 1);
  assert.equal(expectPresent(r.staticCounts.globalStores, "globalStores"), 1);
  assert.equal(expectPresent(r.staticCounts.localMemoryOps, "localMemoryOps"), 3);
  assert.equal(r.waits.basis, "static");
  assert.equal(expectPresent(r.waits.actionCount, "waits.actionCount"), 6);
  assert.equal(expectPresent(r.waits.fullDrains, "waits.fullDrains"), 6);
  assert.equal(expectPresent(r.waits.partialWaits, "waits.partialWaits"), 0);
  assert.equal(expectPresent(r.codeSize.codeBytes, "codeBytes"), 136);
  assert.equal(expectPresent(r.codeSize.artifactBytes, "artifactBytes"), 9184);

  const bank = expectPresent(r.ldsBankCoverage, "ldsBankCoverage");
  assert.equal(bank.status, "modeled");
  assert.equal(expectPresent(bank.modeledPackets, "modeledPackets"), 3);
  assert.equal(expectPresent(bank.unmodeledPackets, "unmodeledPackets"), 0);
  assert.equal(expectPresent(bank.extraRounds, "extraRounds"), 8);
  assert.ok(bank.models.some((m) => m.evidence === "silicon-calibrated-vendor-model"));
  assert.deepEqual(bank.unmodeledReasons, []);

  const prof = rdnaTargetProfile("gfx1151");
  assert.ok(prof);
  assert.equal(expectPresent(r.waveSize, "waveSize"), prof.defaultWaveSize.value);
  assert.ok(expectPresent(r.allocatedLdsBytes, "lds") <= prof.maxLdsBytes.value);
  assert.equal(bank.status, prof.expectedLdsBankModel.value);
  assert.ok(prof.defaultWaveSize.source.length > 0 && prof.maxLdsBytes.source.length > 0 && prof.expectedLdsBankModel.source.length > 0);
});

test("gfx1201 details fixture preserves unmodeled LDS bank coverage and keeps unmodeled rounds not_in_report", () => {
  const res = readCompileReport(gfx1201Wmma());
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const r = res.report;
  assert.equal(expectPresent(r.targetKey, "targetKey"), "gfx1201");
  assert.equal(expectPresent(r.finalVgpr, "finalVgpr"), 24);
  assert.equal(expectPresent(r.waveSize, "waveSize"), 32);
  assert.equal(expectPresent(r.staticCounts.wmma, "wmma"), 1);
  assert.equal(expectPresent(r.staticCounts.valu, "valu"), 7);
  assert.equal(expectPresent(r.codeSize.codeBytes, "codeBytes"), 132);

  const bank = expectPresent(r.ldsBankCoverage, "ldsBankCoverage");
  assert.equal(bank.status, "unmodeled");
  assert.equal(expectPresent(bank.modeledPackets, "modeledPackets"), 0);
  assert.equal(expectPresent(bank.unmodeledPackets, "unmodeledPackets"), 2);
  assert.deepEqual(bank.unmodeledReasons, ["target-model-unavailable"]);
  assert.deepEqual(bank.models, []);
  expectMissing(bank.extraRounds, "gfx1201 unmodeled extraRounds");
  expectMissing(bank.conflictedPackets, "gfx1201 unmodeled conflictedPackets");
  expectMissing(bank.requiredRounds, "gfx1201 unmodeled requiredRounds");

  const prof = rdnaTargetProfile("gfx1201");
  assert.ok(prof);
  assert.equal(bank.status, prof.expectedLdsBankModel.value);
  assert.equal(rdnaTargetProfile("gfx9999"), undefined);
});

test("dynamic-grid fixtures keep missing launchGrid as not_in_report on both targets", () => {
  for (const [raw, expectedBank] of [[gfx1151Dyn(), "modeled"], [gfx1201Dyn(), "unmodeled"]] as const) {
    const res = readCompileReport(raw);
    assert.equal(res.ok, true);
    if (!res.ok) continue;
    assert.equal(res.report.mode, "summary");
    assert.deepEqual(expectPresent(res.report.workgroupSize, "workgroupSize"), { x: 32, y: 1, z: 1, flat: 32 });
    expectMissing(res.report.launchGrid, "dynamic launchGrid");
    assert.equal(expectPresent(res.report.ldsBankCoverage, "ldsBankCoverage").status, expectedBank);
  }
});

test("stripped optional fields stay not_in_report and never turn into 0; non-zero scratch and spills are preserved", () => {
  const stripped = gfx1151Wmma();
  const row = stripped.entries.rows[0];
  delete row.target_resources.vector.final.register_count;
  delete stripped.target_resources.vector.final.register_count;
  delete row.local_memory_bytes;
  delete stripped.memory.local_bytes;
  delete row.private_memory_bytes;
  delete stripped.memory.private_bytes;
  delete row.target_resources.subgroup_size;
  delete stripped.target_resources.subgroup_size;
  delete row.static_instruction_mix.wmma_count;
  delete stripped.static_instruction_mix.wmma_count;
  delete row.static_instruction_mix.swmmac_count;
  delete stripped.static_instruction_mix.swmmac_count;
  delete row.allocation_materialized_spill_storage_bytes;
  delete stripped.allocation.materialized_spill_storage_bytes;
  delete row.allocation_materialized_reload_count;
  delete stripped.allocation.materialized_reload_count;
  delete row.wait_plan.full_drain_count;
  delete stripped.wait_plan.full_drain_count;
  delete row.code_byte_count;
  delete stripped.emission.code_byte_count;
  delete stripped.source_low;

  const res = readCompileReport(stripped);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  expectMissing(res.report.finalVgpr, "finalVgpr");
  expectMissing(res.report.allocatedLdsBytes, "allocatedLdsBytes");
  expectMissing(res.report.scratchBytes, "scratchBytes");
  expectMissing(res.report.waveSize, "waveSize");
  expectMissing(res.report.staticCounts.wmma, "wmma");
  expectMissing(res.report.staticCounts.swmmac, "swmmac");
  expectMissing(res.report.spills.storageBytes, "spills.storageBytes");
  expectMissing(res.report.spills.reloadCount, "spills.reloadCount");
  expectMissing(res.report.waits.fullDrains, "waits.fullDrains");
  expectMissing(res.report.codeSize.codeBytes, "codeBytes");
  expectMissing(res.report.ldsBankCoverage, "ldsBankCoverage");

  const withSpills = gfx1151Wmma();
  const sRow = withSpills.entries.rows[0];
  sRow.private_memory_bytes = 256;
  sRow.allocation_spill_count = 3;
  sRow.allocation_materialized_spill_storage_bytes = 128;
  sRow.allocation_materialized_spill_store_count = 4;
  sRow.allocation_materialized_spill_store_bytes = 64;
  sRow.allocation_materialized_reload_count = 5;
  sRow.allocation_materialized_reload_bytes = 80;
  const sRes = readCompileReport(withSpills);
  assert.equal(sRes.ok, true);
  if (!sRes.ok) return;
  assert.equal(expectPresent(sRes.report.scratchBytes, "scratchBytes"), 256);
  assert.equal(expectPresent(sRes.report.spills.spillCount, "spillCount"), 3);
  assert.equal(expectPresent(sRes.report.spills.storageBytes, "storageBytes"), 128);
  assert.equal(expectPresent(sRes.report.spills.storeCount, "storeCount"), 4);
  assert.equal(expectPresent(sRes.report.spills.storeBytes, "storeBytes"), 64);
  assert.equal(expectPresent(sRes.report.spills.reloadCount, "reloadCount"), 5);
  assert.equal(expectPresent(sRes.report.spills.reloadBytes, "reloadBytes"), 80);
});

test("unknown report version, wrong kind, bad mode, malformed input and missing entry return cannot_read", () => {
  const cases: Array<[unknown, string, { entry?: string }?]> = [
    [null, "invalid_json_shape"],
    [{ ...gfx1151Wmma(), kind: "loom.other" }, "unknown_kind"],
    [{ ...gfx1151Wmma(), schema_version: 1 }, "unknown_schema_version"],
    [{ ...gfx1151Wmma(), schema_version: "0" }, "unknown_schema_version"],
    [{ ...gfx1151Wmma(), schema_version: undefined }, "unknown_schema_version"],
    [{ ...gfx1151Wmma(), mode: "verbose" }, "unknown_mode"],
    [{ ...gfx1151Wmma(), entries: { count: 0, rows: [] } }, "missing_entries"],
    [gfx1151Wmma(), "entry_not_found", { entry: "@does_not_exist" }],
  ];
  for (const [raw, expectedCode, opts] of cases) {
    const res = readCompileReport(raw, opts);
    assert.equal(res.ok, false, `expected cannot_read for ${expectedCode}`);
    if (res.ok) continue;
    assert.equal(res.status, "cannot_read");
    assert.equal(res.code, expectedCode);
  }
});

test("multi-entry reports isolate per-entry fields, residency constraints, and LDS bank coverage without top-level bleed", () => {
  const a = gfx1151Dyn();
  const b = gfx1151Wmma();
  const combined = {
    ...b,
    function: undefined,
    entries: { count: 2, rows: [a.entries.rows[0], b.entries.rows[0]] },
    residency_constraints: {
      count: a.residency_constraints.rows.length + b.residency_constraints.rows.length,
      rows: [...a.residency_constraints.rows, ...b.residency_constraints.rows],
    },
    source_low: {
      memory: {
        bank_service: b.source_low.memory.bank_service,
        bank_service_groups: [
          ...a.source_low.memory.bank_service_groups,
          ...b.source_low.memory.bank_service_groups,
        ],
      },
    },
  };
  const rDyn = readCompileReport(combined, { entry: "@probe_lds_dyn" });
  const rWmma = readCompileReport(combined, { entry: "probe_wmma_gfx1151" });
  const rNoEntry = readCompileReport(combined);
  assert.equal(rNoEntry.ok, false, "multi-entry report without entry must return cannot_read");
  if (!rNoEntry.ok) {
    assert.equal(rNoEntry.status, "cannot_read");
    assert.equal(rNoEntry.code, "entry_required");
  }
  assert.equal(rDyn.ok, true);
  assert.equal(rWmma.ok, true);
  if (!rDyn.ok || !rWmma.ok) return;
  assert.equal(expectPresent(rDyn.report.finalVgpr, "dyn vgpr"), 12);
  expectMissing(rDyn.report.launchGrid, "dyn grid must not bleed from top-level wmma workload");
  assert.equal(expectPresent(rDyn.report.ldsBankCoverage, "dyn bank").extraRounds.status, "present");
  assert.equal(expectPresent(expectPresent(rDyn.report.ldsBankCoverage, "dyn bank").extraRounds, "dyn extra"), 0);
  assert.equal(expectPresent(rWmma.report.finalVgpr, "wmma vgpr"), 32);
  assert.deepEqual(expectPresent(rWmma.report.launchGrid, "wmma grid"), { x: 4, y: 1, z: 1, flat: 4 });
  assert.equal(expectPresent(expectPresent(rWmma.report.ldsBankCoverage, "wmma bank").extraRounds, "wmma extra"), 8);
});

test("reads benchmark envelope and existing summary fixture report-real.json with missing fields preserved", () => {
  const envRes = readCompileReport({ type: "compile_report", compile_report: gfx1151Wmma() });
  assert.equal(envRes.ok, true);
  if (envRes.ok) assert.equal(envRes.report.entryName, "probe_wmma_gfx1151");

  const realSummary = loadFix("./fixtures/profile/report-real.json");
  const sumRes = readCompileReport(realSummary);
  assert.equal(sumRes.ok, true);
  if (!sumRes.ok) return;
  assert.equal(expectPresent(sumRes.report.finalVgpr, "vgpr"), 81);
  assert.equal(expectPresent(sumRes.report.waveSize, "waveSize"), 32);
  expectMissing(sumRes.report.workgroupSize, "report-real workgroupSize");
  expectMissing(sumRes.report.launchGrid, "report-real launchGrid");
  expectMissing(sumRes.report.ldsBankCoverage, "report-real ldsBankCoverage");
});

test("bank coverage with missing packet counts reports unknown rather than no_packets", () => {
  const missingCounts = gfx1151Wmma();
  for (const g of missingCounts.source_low.memory.bank_service_groups) {
    delete g.summary.modeled_packet_count;
    delete g.summary.unmodeled_packet_count;
    delete g.summary.unknown_packet_count;
  }
  delete missingCounts.source_low.memory.bank_service.modeled_packet_count;
  delete missingCounts.source_low.memory.bank_service.unmodeled_packet_count;
  delete missingCounts.source_low.memory.bank_service.unknown_packet_count;

  const res = readCompileReport(missingCounts);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const bank = expectPresent(res.report.ldsBankCoverage, "ldsBankCoverage");
  assert.equal(bank.status, "unknown");
  expectMissing(bank.modeledPackets, "modeledPackets");
  expectMissing(bank.unmodeledPackets, "unmodeledPackets");
  expectMissing(bank.unknownPackets, "unknownPackets");
  expectMissing(bank.extraRounds, "extraRounds when packet counts are missing");

  // Also test partial omission (only unknown_packet_count missing on a zero-packet summary)
  const partialMissing = gfx1151Wmma();
  partialMissing.source_low.memory.bank_service_groups = [];
  partialMissing.source_low.memory.bank_service = {
    modeled_packet_count: 0,
    unmodeled_packet_count: 0,
    structural: { extra_round_count: 0 },
  };
  const pRes = readCompileReport(partialMissing);
  assert.equal(pRes.ok, true);
  if (!pRes.ok) return;
  const pBank = expectPresent(pRes.report.ldsBankCoverage, "partial ldsBankCoverage");
  assert.equal(pBank.status, "unknown");
  expectMissing(pBank.extraRounds, "extraRounds when unknown_packet_count is missing");
});
