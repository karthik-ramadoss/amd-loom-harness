/** Replay-based "what is still missing" (`loom.discover.missing.v1`) and search report formatter (`Step 2b`). */
import { type ChangesFile, type ModelCtx, type SetEvalResult, evalSet, fastPerStepUs } from "./changes.ts";
import { type CertAssumption, type EvidenceClass, type OpeningsResult, type Workload, openings } from "./evidence.ts";
import { replay } from "./replay.ts";
import type { SearchReport } from "./search.ts";

export const MISSING_FORMAT_VERSION = "loom.discover.missing.v1" as const;
export interface MissingPartLeverage { part: string; todayMs: number; counts: number; band: "full" | "part" | "little"; goneMs: number; needCut: number | null; }
export interface MissingForSet {
  set: string[]; stepMs: number; targetMs: number; missingMs: number; gainPct: { lo: number; mid: number; hi: number };
  parts: MissingPartLeverage[]; assumptionsToBreak: OpeningsResult; freeMemoryBytes: Record<string, number>;
  guardrails: Array<{ part: string; slackP50Us: number }>; zeroSlackCount: number; conditionsLearned: SetEvalResult["activeConditions"]; summary: string;
}
export interface MissingReport { format: typeof MISSING_FORMAT_VERSION; targetPct: number; workload: Workload; sets: MissingForSet[]; }

export function computeMissing(
  ctx: ModelCtx, file: ChangesFile, topSets: string[][], targetPct: number,
  certs: Array<{ class: EvidenceClass; assumptions: CertAssumption[] }>, without: Set<string>,
  opts?: { targetMs?: number; refGainPct?: (totalUs: number) => number },
): MissingReport {
  const S = ctx.table.steps, targetMs = opts?.targetMs ?? (ctx.baseTotalUs / (1 + targetPct / 100)) / S / 1e3;
  const gp = (ev: SetEvalResult) => opts?.refGainPct ? opts.refGainPct(ev.totalUs) : ev.gainPct;
  const byNode = ctx.model.nodes.length <= 40, partMap = new Map<string, string[]>();
  for (const n of ctx.model.nodes) if (!n.hidden) {
    const k = byNode ? n.id : `${n.device}:${n.group}`;
    (partMap.get(k) ?? partMap.set(k, []).get(k)!).push(n.id);
  }
  const sets: MissingForSet[] = [];
  for (const ids of topSets.slice(0, 3)) {
    const sel = new Set(ids), ev = evalSet(ctx, file, sel, "mid", { without });
    if (!ev.feasible || !ev.replay) continue;
    const lo = evalSet(ctx, file, sel, "lo", { without, fast: true }), hi = evalSet(ctx, file, sel, "hi", { without, fast: true });
    const t0 = ev.stepMs, missingMs = Math.max(0, t0 - targetMs);
    const dropEdges = file.changes.filter((c) => sel.has(c.id)).flatMap((c) => c.dropEdges ?? []);
    const baseTimes = ev.nodeTimes!, shS = ev.stepShares!, setDurs = ctx.model.nodes.map((n) => Float64Array.from(baseTimes[n.id]));
    const stepMsWith = (nids: string[], cut: number) => {
      let perStep: ArrayLike<number>;
      if (!dropEdges.length) { const d: ArrayLike<number>[] = setDurs.slice(); for (const nid of nids) { const i = ctx.nodeIdx.get(nid)!, src = setDurs[i], a = new Float64Array(S); for (let s = 0; s < S; s++) a[s] = src[s] * (1 - cut); d[i] = a; } perStep = fastPerStepUs(ctx, d); }
      else { const nt = { ...baseTimes }; for (const nid of nids) nt[nid] = baseTimes[nid].map((v) => v * (1 - cut)); perStep = replay(ctx.model, ctx.table, { nodeTimes: nt, dropEdges, allowOverlap: true }).perStepUs; }
      let tot = 0; for (let s = 0; s < S; s++) tot += shS[s] * perStep[s];
      return tot / S / 1e3;
    };
    const parts: MissingPartLeverage[] = [];
    for (const [part, nids] of partMap) {
      const todayMs = nids.reduce((a, id) => a + ev.replay!.nodes[id].meanTimeUs, 0) / 1e3;
      if (todayMs <= 1e-9) continue;
      const t10 = stepMsWith(nids, 0.1), tZ = stepMsWith(nids, 1), counts = Math.max(0, (t0 - t10) / (0.1 * todayMs)), goneMs = Math.max(0, t0 - tZ);
      let needCut: number | null = null;
      if (missingMs <= 1e-9) needCut = 0;
      else if (goneMs >= missingMs - 1e-9) {
        let l = 0, h = 1;
        for (let k = 0; k < 14; k++) { const md = (l + h) / 2; if (t0 - stepMsWith(nids, md) < missingMs) l = md; else h = md; }
        needCut = Math.round(h * 1e4) / 1e4;
      }
      parts.push({ part, todayMs: Math.round(todayMs * 1e4) / 1e4, counts: Math.round(counts * 1e3) / 1e3, band: counts >= 0.9 ? "full" : counts >= 0.1 ? "part" : "little", goneMs: Math.round(goneMs * 1e4) / 1e4, needCut });
    }
    parts.sort((a, b) => b.counts - a.counts || b.goneMs - a.goneMs);
    const assumptionsToBreak = openings(certs);
    const visNodes = Object.values(ev.replay.nodes).filter((n) => n.meanTimeUs > 0 && !ctx.model.nodes[ctx.nodeIdx.get(n.id)!]?.hidden);
    const zeroSlackCount = visNodes.filter((n) => n.slackUs.p50 <= 1e-6).length;
    const guardrails = visNodes.filter((n) => n.slackUs.p50 > 1e-6).sort((a, b) => a.slackUs.p50 - b.slackUs.p50 || a.id.localeCompare(b.id)).slice(0, 5).map((n) => ({ part: n.id, slackP50Us: Math.round(n.slackUs.p50 * 100) / 100 }));
    const full = parts.filter((p) => p.band === "full").map((p) => `${p.part} (${(p.counts * 100).toFixed(0)}%, up to ${p.goneMs.toFixed(3)} ms)`);
    const partial = parts.filter((p) => p.band === "part").map((p) => `${p.part} (${(p.counts * 100).toFixed(0)}%)`);
    const opTxt = assumptionsToBreak.sets.slice(0, 2).map((o) => o.assumptions.map((a) => `${a.kind} on ${a.on.join(",")}`).join(" + ")).join(" or ");
    const memTxt = Object.entries(ev.freeBytes).map(([d, b]) => `${d} ${(b / 1048576).toFixed(1)} MiB`).join(", ");
    const summary = `On top of ${ids.length ? ids.join(" + ") : "baseline"} another ${missingMs.toFixed(3)} ms/step are missing for +${targetPct}%.`
      + (full.length ? ` Saving counts in full on ${full.join(", ")}.` : "")
      + (partial.length ? ` In part on ${partial.join(", ")}.` : "")
      + (opTxt ? ` Assumptions to break: ${opTxt}.` : "")
      + (memTxt ? ` Free memory: ${memTxt}.` : "");
    sets.push({ set: ids, stepMs: t0, targetMs, missingMs, gainPct: { lo: gp(lo), mid: gp(ev), hi: gp(hi) }, parts, assumptionsToBreak, freeMemoryBytes: ev.freeBytes, guardrails, zeroSlackCount, conditionsLearned: ev.activeConditions, summary });
  }
  return { format: MISSING_FORMAT_VERSION, targetPct, workload: ctx.workload, sets };
}

export function formatSearchReport(rep: SearchReport): string {
  const refTxt = rep.referenceStepMs != null || rep.anchorStepMs != null ? ` [ref ${(rep.referenceStepMs ?? rep.baseStepMs).toFixed(3)} ms${rep.anchorStepMs != null ? `, anchor ${rep.anchorStepMs.toFixed(3)} ms` : ""}]` : "";
  const lines = [`discover search (${rep.project}, ${rep.steps} steps): base ${rep.baseStepMs.toFixed(3)} ms (${rep.baseTokensPerSec.toFixed(2)} tok/s)${refTxt}`];
  if (rep.workloadMismatch.length) return [...lines, `unknown: workload mismatch (${rep.workloadMismatch.join("; ")})`].join("\n");
  for (const [tp, t] of Object.entries(rep.targets)) {
    lines.push(`\nTarget +${tp}%: ${t.verdict} (${t.class}, ${t.scope}) — ${t.reason} [visited ${t.nodesVisited}, pruned ${t.nodesPruned}, coverage ${(t.coverage * 100).toFixed(1)}%]`);
    for (const s of t.minimalSets) lines.push(`  set [${s.ids.join(" + ")}]: +${s.gainPct.lo.toFixed(2)} / +${s.gainPct.mid.toFixed(2)} / +${s.gainPct.hi.toFixed(2)}% (top sensitivity: ${s.sensitivity[0]?.id ?? "-"})${s.conditions.filter((c) => c.id.startsWith("sync:")).map((c) => `; ${c.text}`).join("")}`);
    if (t.missing) for (const ms of t.missing.sets) {
      lines.push(`  still missing: ${ms.summary}`);
      const shown = ms.parts.filter((p) => p.counts >= 0.01 || p.goneMs > 1e-3 || p.needCut !== null);
      if (shown.length) {
        lines.push("    part | today ms | counts | at zero ms | need cut");
        for (const p of shown) lines.push(`    ${p.part} | ${p.todayMs.toFixed(3)} | ${(p.counts * 100).toFixed(0)}% | ${p.goneMs.toFixed(3)} | ${p.needCut === null ? "n/a" : `${(p.needCut * 100).toFixed(1)}%`}`);
      }
    }
  }
  if (rep.withoutDiff) {
    lines.push(`\nWithout [${rep.withoutDiff.dropped.join(", ")}]:`);
    for (const [tp, d] of Object.entries(rep.withoutDiff.byTarget)) lines.push(`  +${tp}%: ${d.beforeVerdict} -> ${d.afterVerdict}${d.reopened ? " (reopened)" : ""} (+${d.addedSets.length}/-${d.removedSets.length} sets)`);
  }
  lines.push("\nChanges (result vs worth):");
  const tps = Object.keys(rep.targets).map(Number);
  for (const c of rep.changes) {
    const rTxt = tps.map((tp) => c.result[tp]?.text).filter(Boolean).join("; ");
    const setsTxt = tps.flatMap((tp) => (c.worth.inTargetSets[tp] ?? []).map((s) => `[${s.join("+")}]`)).join(", ");
    const openTxt = tps.flatMap((tp) => c.worth.opensWayFor[tp] ?? []).join(",");
    const enTxt = c.worth.enables.map((e) => (e.gainPct ?? 0) > 1e-9 ? `${e.id} (+${e.gainPct!.toFixed(2)}% together)` : e.id).join(", ");
    lines.push(`  ${c.id}: result: ${rTxt} | worth: alone ${c.worth.aloneGainPct ? `+${c.worth.aloneGainPct.mid.toFixed(2)}%` : c.worth.notModelled.length ? `not modelled (traffic on ${c.worth.notModelled.join(",")})` : "infeasible"}${setsTxt ? `, in ${setsTxt}` : ""}${openTxt ? `, opens ${openTxt}` : ""}${enTxt ? `, enables ${enTxt}` : ""}${c.worth.overlaps.length ? `, may save the same as ${c.worth.overlaps.join(",")} (counted once)` : ""}`);
  }
  return lines.join("\n");
}
