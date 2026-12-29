/** Assignment sheets (`loom.discover.assign.v1`) from search + missing + lessons + closed doors (`Step 3a/8`). */
import { type ActiveCond, type ChangesFile, type ModelCtx, evalSet, fastPerStepUs, prepModel } from "./changes.ts";
import type { AssumptionKind, EvidenceClass, EvidenceScope, Workload } from "./evidence.ts";
import { type ClosedDoor, type DuplicateMatch, type Lesson, type LessonsStore, type ProposalInput, checkLessons, findDuplicates, lessonOrigin, matchClosedDoors, matchLessons } from "./lessons.ts";
import { type GroupLimitSpec, analyzeLimits } from "./limits.ts";
import { type ExecutionModel, type StepTable, checkModel, isColumnRef } from "./model.ts";
import { replay } from "./replay.ts";
import { type SearchReport, searchChanges } from "./search.ts";

export const ASSIGN_FORMAT_VERSION = "loom.discover.assign.v1" as const;
export interface AssignOptions { target: number; fromMandatory?: boolean; anchorMs?: number; without?: string[]; maxNodes?: number; groupLimits?: GroupLimitSpec[]; proposals?: ProposalInput[]; gpuBudget?: string; cheapOfflineTest?: string; recordingPath?: string; recordingSha256?: string; }
export interface SkippedPart { part: string; kind: "nothing-missing" | "nothing-left" | "cannot-reach-alone"; goneMs: number; shareOfMissing: number | null; pairWith: { partner: string; pairGoneMs: number } | null; reason: string; }
export interface CitedLesson { id: string; class: EvidenceClass; full: boolean; local: boolean; origin: string; was: Lesson["was"]; now: string; holdsIf: string[]; source: string; }
export interface AssignmentSheet {
  part: string; device: string; group: string; limitingConstraint: string; cheapOfflineTest: string; refutedIf: string; gpuBudget: string;
  target: { pct: number; needMs: number; missingMs: number; missingRangeMs: { lo: number; hi: number }; bestSet: string[]; bestSetGainPct: { lo: number; mid: number; hi: number } };
  baseline: { project: string; package: string; workload: Workload; baseStepMs: number; refStepMs: number; anchorStepMs: number | null };
  graphPart: { nodes: string[]; launches: string[] | "unknown"; todayMs: number; counts: number; goneMs: number; busyByPart: Array<{ part: string; ms: number }> };
  required: { missingMs: number; needCut: number; targetPartMs: number }; assumptionsToChallenge: string[] | "unknown";
  mustStaySame: { freeMemoryBytes: Record<string, number>; protectedResidents: string[]; guardrails: Array<{ part: string; slackP50Us: number }>; note: string };
  alreadyTried: { changes: Array<{ id: string; inBestSet: boolean; alone: string }>; closedDoors: ClosedDoor[]; duplicates: DuplicateMatch[] };
  lessons: CitedLesson[]; evidence: { class: EvidenceClass; scope: EvidenceScope; conditions: ActiveCond[]; warnings: string[] };
}
export interface AssignmentsReport { format: typeof ASSIGN_FORMAT_VERSION; project: string; targetPct: number; workload: Workload; workloadMismatch: string[]; skipped: SkippedPart[]; sheets: AssignmentSheet[]; proposals?: Array<{ proposal: ProposalInput; matches: DuplicateMatch[] }>; }

const firstSentence = (s: string, max = 110) => { const m = s.match(/^(.+?[.!?])(\s|$)/), t = m ? m[1] : s; return t.length > max ? `${t.slice(0, max - 3)}...` : t; };
const nm = (a: string, b: string) => a === "*" || b === "*" || a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

function partTags(model: ExecutionModel, file: ChangesFile, part: string, nids: string[], openKinds: Set<AssumptionKind>) {
  const nodes = nids.map((id) => model.nodes.find((n) => n.id === id)!).filter(Boolean), dev = nodes[0]?.device ?? "", grp = nodes[0]?.group ?? "", devObj = model.devices.find((d) => d.id === dev), nidSet = new Set(nids);
  const tags = new Set<string>([part, dev, grp, devObj?.kind ?? "", ...[part, dev, grp].flatMap((s) => s.split(/[:._\-/]+/))].map((s) => s.toLowerCase()).filter(Boolean));
  if (nodes.some((n) => (n.bytes.value ?? 0) > 0 || /mem|band|cache|byte/i.test(n.floor.reason)) || devObj?.capacities.bandwidth) { tags.add("memory"); tags.add("reads"); }
  if (nodes.some((n) => (n.ops.value ?? 0) > 0 || /comp|op|alu|flop/i.test(n.floor.reason))) tags.add("compute");
  if ((model.edges ?? []).some((e) => !e.profilerOnly && e.kind === "order" && (nidSet.has(e.from) || nidSet.has(e.to))) || file.changes.some((c) => (c.uses ?? []).some((u) => nidSet.has(u.node))) || openKinds.has("overlap-free") || openKinds.has("order-kept")) tags.add("overlap");
  if (openKinds.has("tokens-kept") || file.changes.some((c) => c.effects.some((e) => e.kind === "steps" && (nidSet.has(e.target) || e.target === "*")))) tags.add("tokens");
  return { nodes, dev, grp, tags };
}

function makeZeroEval(ctx: ModelCtx, file: ChangesFile, setIds: string[], without: Set<string>) {
  const sel = new Set(setIds), ev = evalSet(ctx, file, sel, "mid", { without }), baseTimes = ev.nodeTimes!, shS = ev.stepShares!, S = ctx.table.steps, t0 = ev.stepMs;
  const dropEdges = file.changes.filter((c) => sel.has(c.id)).flatMap((c) => c.dropEdges ?? []), setDurs = ctx.model.nodes.map((n) => Float64Array.from(baseTimes[n.id]));
  const zeroArr = new Float64Array(S), zeroList = new Array<number>(S).fill(0);
  return (nids: string[]): number => {
    let perStep: ArrayLike<number>;
    if (!dropEdges.length) { const d: ArrayLike<number>[] = setDurs.slice(); for (const nid of nids) d[ctx.nodeIdx.get(nid)!] = zeroArr; perStep = fastPerStepUs(ctx, d); }
    else { const nt = { ...baseTimes }; for (const nid of nids) nt[nid] = zeroList; perStep = replay(ctx.model, ctx.table, { nodeTimes: nt, dropEdges, allowOverlap: true }).perStepUs; }
    let tot = 0; for (let s = 0; s < S; s++) tot += shS[s] * perStep[s];
    return Math.max(0, t0 - tot / S / 1e3);
  };
}

export function buildAssignments(model: ExecutionModel, table: StepTable, file: ChangesFile, store: LessonsStore, opts: AssignOptions): AssignmentsReport {
  const lChk = checkLessons(store); if (!lChk.ok) throw new Error(`invalid lessons store: ${lChk.errors.join("; ")}`);
  const rep: SearchReport = searchChanges(model, table, file, { targets: [opts.target], fromMandatory: opts.fromMandatory, anchorMs: opts.anchorMs, without: opts.without, maxNodes: opts.maxNodes, groupLimits: opts.groupLimits, recordingPath: opts.recordingPath, recordingSha256: opts.recordingSha256 });
  if (rep.workloadMismatch.length) return { format: ASSIGN_FORMAT_VERSION, project: model.project, targetPct: opts.target, workload: rep.workload, workloadMismatch: rep.workloadMismatch, skipped: [{ part: "*", kind: "nothing-left", goneMs: 0, shareOfMissing: null, pairWith: null, reason: `unknown: workload mismatch (${rep.workloadMismatch.join("; ")})` }], sheets: [] };
  const tRes = rep.targets[opts.target], refStepMs = rep.referenceStepMs ?? rep.baseStepMs, anchorStepMs = rep.anchorStepMs ?? null;
  const needMs = anchorStepMs != null ? anchorStepMs - anchorStepMs / (1 + opts.target / 100) : refStepMs - refStepMs / (1 + opts.target / 100), ms = tRes.missing?.sets[0];
  if (!ms || ms.missingMs <= 1e-9) {
    const bs = tRes.bestSet, note = bs && bs.gainPct.lo < opts.target ? ` (lo +${bs.gainPct.lo.toFixed(2)}% misses; top sensitivity: ${bs.sensitivity[0]?.id ?? "unknown"})` : "";
    return { format: ASSIGN_FORMAT_VERSION, project: model.project, targetPct: opts.target, workload: rep.workload, workloadMismatch: [], skipped: [{ part: "*", kind: "nothing-missing", goneMs: 0, shareOfMissing: 0, pairWith: null, reason: `nothing missing: best set already reaches +${opts.target}% at mid${note}` }], sheets: [] };
  }
  const ctx = prepModel(model, table), without = new Set(opts.without ?? []), zeroSaved = makeZeroEval(ctx, file, ms.set, without);
  const lim = analyzeLimits(model, table, { targets: [opts.target], groupLimits: opts.groupLimits }), mChk = checkModel(model, table);
  const byNode = model.nodes.length <= 40, partMap = new Map<string, string[]>();
  for (const n of model.nodes) if (!n.hidden) { const k = byNode ? n.id : `${n.device}:${n.group}`; (partMap.get(k) ?? partMap.set(k, []).get(k)!).push(n.id); }
  const propDups = findDuplicates(opts.proposals ?? [], file.changes, store), chDoorDups = findDuplicates(file.changes.map((c) => ({ id: c.id, text: c.text, touches: c.touches, effects: c.effects })), [], store);
  const bs = tRes.bestSet, missLo = bs ? Math.max(0, bs.stepMs.hi - ms.targetMs) : ms.missingMs, missHi = bs ? Math.max(0, bs.stepMs.lo - ms.targetMs) : ms.missingMs;
  const busyByPart = ms.parts.map((p) => ({ part: p.part, ms: p.todayMs })), skipped: SkippedPart[] = [], sheets: AssignmentSheet[] = [];
  const allParts = [...ms.parts, ...[...partMap.keys()].filter((k) => !ms.parts.some((p) => p.part === k)).map((part) => ({ part, todayMs: 0, counts: 0, band: "little" as const, goneMs: 0, needCut: null }))];

  for (const p of allParts) {
    const nids = partMap.get(p.part) ?? [];
    if (p.todayMs <= 1e-9 || (p.goneMs <= 1e-9 && !ms.parts.some((q) => q.part !== p.part && q.todayMs > 1e-9 && q.goneMs < ms.missingMs - 1e-9 && zeroSaved([...nids, ...(partMap.get(q.part) ?? [])]) >= ms.missingMs - 1e-9))) {
      skipped.push({ part: p.part, kind: "nothing-left", goneMs: 0, shareOfMissing: 0, pairWith: null, reason: "gives nothing (0.000 ms even at zero)" }); continue;
    }
    if (p.needCut === null || p.goneMs < ms.missingMs - 1e-9) {
      const pairs = ms.parts.filter((q) => q.part !== p.part && q.todayMs > 1e-9).map((q) => ({ partner: q.part, todayMs: q.todayMs, qGone: q.goneMs, pairGoneMs: Math.round(zeroSaved([...nids, ...(partMap.get(q.part) ?? [])]) * 1e4) / 1e4 })).filter((x) => x.pairGoneMs >= ms.missingMs - 1e-9 && x.pairGoneMs > x.qGone + 1e-9).sort((a, b) => Number(a.qGone >= ms.missingMs - 1e-9) - Number(b.qGone >= ms.missingMs - 1e-9) || a.todayMs - b.todayMs || a.pairGoneMs - b.pairGoneMs || a.partner.localeCompare(b.partner));
      const best = pairs[0] ? { partner: pairs[0].partner, pairGoneMs: pairs[0].pairGoneMs } : null, share = p.goneMs / ms.missingMs;
      const pairTxt = best ? `smallest pair that closes it: ${p.part} + ${best.partner} (up to ${best.pairGoneMs.toFixed(3)} ms, recomputed)` : `no pair with ${p.part} closes it (recomputed)`;
      skipped.push({ part: p.part, kind: "cannot-reach-alone", goneMs: p.goneMs, shareOfMissing: Math.round(share * 1e4) / 1e4, pairWith: best, reason: `cannot reach alone: at most ${p.goneMs.toFixed(3)} ms (${Math.round(share * 100)}% of ${ms.missingMs.toFixed(3)} ms missing); ${pairTxt}` }); continue;
    }
    const openKinds = new Set<AssumptionKind>(), openList: string[] = [];
    for (const s of ms.assumptionsToBreak.sets) for (const a of s.assumptions) if (a.on.some((o) => nm(o, p.part) || nids.some((id) => nm(o, id)))) { openKinds.add(a.kind); openList.push(`${a.kind} on ${a.on.join(",")}`); }
    const { nodes, dev, grp, tags } = partTags(model, file, p.part, nids, openKinds);
    for (const s of ms.assumptionsToBreak.sets) for (const a of s.assumptions) if (a.on.some((o) => nm(o, dev) || nm(o, grp))) { openKinds.add(a.kind); openList.push(`${a.kind} on ${a.on.join(",")}`); }
    for (const aid of new Set(nodes.flatMap((n) => n.assumptions ?? []))) { const a = model.assumptions.find((x) => x.id === aid); if (a) openList.push(`${a.id}: ${a.text} (${a.level}; reopen: ${a.reopen})`); }
    const uniqOpen = [...new Set(openList)], launches = [...new Set(nodes.flatMap((n) => n.launches ?? []))], fam = lim.families.find((f) => f.device === dev && f.group === grp);
    const hasFloor = nodes.some((n) => isColumnRef(n.floor) || n.floor.value !== null), flReasons = [...new Set(nodes.map((n) => n.floor.reason).filter((r) => r && r !== "none"))];
    const limTxt = fam?.limitMeanUs != null ? `floor ${(fam.limitMeanUs / 1e3).toFixed(3)} ms/step (${fam.class}; ${flReasons.join("; ") || "group limit"})` : hasFloor ? `${flReasons.join("; ") || "node floor"}` : "unknown";
    const doors = matchClosedDoors(store, tags), lessons: CitedLesson[] = matchLessons(store, tags, openKinds, doors).map(({ lesson: l, full }) => { const o = lessonOrigin(l, model.project, dev); return { id: l.id, class: l.class, full, local: o.local, origin: o.text, was: l.was, now: l.now, holdsIf: l.holds_if, source: l.source }; });
    const touchChanges = rep.changes.filter((cs) => { const c = file.changes.find((x) => x.id === cs.id)!; return c.touches.some((t) => nids.includes(t) || t === grp || t === dev) || c.effects.some((e) => nids.includes(e.target) || e.target === grp || e.target === dev); });
    const chIds = new Set(touchChanges.map((c) => c.id)), doorIds = new Set(doors.map((d) => d.id ?? d.what));
    const dupes: DuplicateMatch[] = [...propDups.flatMap((x) => x.matches.filter((m) => (x.proposal.part ? tags.has(x.proposal.part.toLowerCase()) : (x.proposal.touches ?? []).some((t) => nids.includes(t) || tags.has(t.toLowerCase()))) || (m.kind === "change" ? chIds.has(m.matchId) : doorIds.has(m.matchId)))), ...chDoorDups.filter((x) => chIds.has(x.proposal.id ?? "")).flatMap((x) => x.matches)];
    sheets.push({
      part: p.part, device: dev, group: grp, limitingConstraint: limTxt, cheapOfflineTest: opts.cheapOfflineTest ?? "unknown", gpuBudget: opts.gpuBudget ?? "unknown",
      refutedIf: `replay on recorded steps with measured times saves under ${ms.missingMs.toFixed(3)} ms/step (or exceeds free memory / regresses a guardrail)`,
      target: { pct: opts.target, needMs: Math.round(needMs * 1e4) / 1e4, missingMs: Math.round(ms.missingMs * 1e4) / 1e4, missingRangeMs: { lo: Math.round(Math.min(missLo, missHi) * 1e4) / 1e4, hi: Math.round(Math.max(missLo, missHi) * 1e4) / 1e4 }, bestSet: ms.set, bestSetGainPct: ms.gainPct },
      baseline: { project: model.project, package: `${model.package.name}@${model.package.hash}`, workload: rep.workload, baseStepMs: rep.baseStepMs, refStepMs, anchorStepMs },
      graphPart: { nodes: nids, launches: launches.length ? launches : "unknown", todayMs: p.todayMs, counts: p.counts, goneMs: p.goneMs, busyByPart },
      required: { missingMs: Math.round(ms.missingMs * 1e4) / 1e4, needCut: p.needCut, targetPartMs: Math.round(p.todayMs * (1 - p.needCut) * 1e4) / 1e4 },
      assumptionsToChallenge: uniqOpen.length ? uniqOpen : "unknown",
      mustStaySame: { freeMemoryBytes: ms.freeMemoryBytes, protectedResidents: model.residents.filter((r) => r.protected).map((r) => `${r.id} (${r.device})`), guardrails: ms.guardrails, note: "same workload and outputs; protected residents and low-slack parts must not regress" },
      alreadyTried: { changes: touchChanges.map((c) => ({ id: c.id, inBestSet: ms.set.includes(c.id), alone: c.worth.aloneGainPct ? `+${c.worth.aloneGainPct.mid.toFixed(2)}%` : "infeasible" })), closedDoors: doors, duplicates: dupes },
      lessons, evidence: { class: tRes.class, scope: tRes.scope, conditions: ms.conditionsLearned, warnings: mChk.warnings.map((w) => w.message) },
    });
  }
  sheets.sort((a, b) => a.required.needCut - b.required.needCut || a.part.localeCompare(b.part));
  return { format: ASSIGN_FORMAT_VERSION, project: model.project, targetPct: opts.target, workload: rep.workload, workloadMismatch: [], skipped, sheets, ...(opts.proposals?.length ? { proposals: propDups } : {}) };
}

export function formatAssignmentSheet(s: AssignmentSheet): string {
  const mem = Object.entries(s.mustStaySame.freeMemoryBytes).map(([d, b]) => `${d} ${(b / 1048576).toFixed(1)} MiB`).join(", ") || "unknown";
  const wk = `${s.baseline.workload.name ?? "unknown"} (chats=${s.baseline.workload.chats ?? "unknown"}, ctx=${s.baseline.workload.contextLength ?? "unknown"})`;
  const conds = [...new Map(s.evidence.conditions.map((c) => [c.id, `${c.id}[${c.status}]`])).values()];
  return [
    `# Assignment: ${s.part} (+${s.target.pct}%)`,
    `| Field | Value |`, `|---|---|`,
    `| Baseline & workload | ${s.baseline.project} (${s.baseline.package}), ${wk}; ref ${s.baseline.refStepMs.toFixed(3)} ms${s.baseline.anchorStepMs != null ? `, anchor ${s.baseline.anchorStepMs.toFixed(3)} ms` : ""} |`,
    `| Target & missing | +${s.target.pct}% (need ${s.target.needMs.toFixed(3)} ms); known [${s.target.bestSet.join("+") || "base"}] leaves **${s.target.missingMs.toFixed(3)} ms** (range ${s.target.missingRangeMs.lo.toFixed(3)}..${s.target.missingRangeMs.hi.toFixed(3)}) |`,
    `| Part of graph | ${s.part} (${s.graphPart.nodes.length} node(s), launches: ${s.graphPart.launches === "unknown" ? "unknown" : s.graphPart.launches.join(", ")}); today ${s.graphPart.todayMs.toFixed(3)} ms, ${(s.graphPart.counts * 100).toFixed(0)}% arrives, zero saves ${s.graphPart.goneMs.toFixed(3)} ms |`,
    `| Required number | cut **${(s.required.needCut * 100).toFixed(1)}%** (to ${s.required.targetPartMs.toFixed(3)} ms) alone on top of known set |`,
    `| Limiting constraint | ${s.limitingConstraint} |`,
    `| Must stay the same | ${s.mustStaySame.note}; free memory: ${mem}; protected: ${s.mustStaySame.protectedResidents.join(", ") || "none"}; guardrails: ${s.mustStaySame.guardrails.map((g) => `${g.part}(${g.slackP50Us}us)`).join(", ") || "none"} |`,
    `| Evidence | ${s.evidence.class} (scope: ${s.evidence.scope})${conds.length ? `; conditions: ${conds.join(", ")}` : ""} |`,
    `| Cheap offline test | ${s.cheapOfflineTest} |`, `| Refuted if | ${s.refutedIf} |`, `| GPU budget | ${s.gpuBudget} |`,
    `\n## Assumptions to Challenge`, ...(s.assumptionsToChallenge === "unknown" ? ["- unknown"] : s.assumptionsToChallenge.map((a, i) => `${i + 1}. ${a}`)),
    `\n## Lessons`, ...(s.lessons.length ? s.lessons.map((l) => l.full ? `- **${l.id}** (${l.class}): assumed *${l.was.text}* (\`${l.was.kind}\`). ${l.now} *${l.origin}.*` : `- **${l.id}** (${l.class}): ${firstSentence(l.now)} *${l.local ? l.origin.split("; holds if:")[0] : l.origin}.*`) : ["- none"]),
    `\n## Already Tried & Duplicates`,
    `- Changes: ${s.alreadyTried.changes.map((c) => `${c.id} (${c.inBestSet ? "in set" : "out"}, alone ${c.alone})`).join("; ") || "none"}`,
    ...(s.alreadyTried.closedDoors.length ? s.alreadyTried.closedDoors.map((d) => `- Closed (${d.when}): ${d.what} — ${d.because}; rests on: ${d.rests_on.join("; ")}; ${firstSentence(d.state)}${d.reopened_by.length ? ` [reopened by: ${d.reopened_by.join(", ")}]` : ""}`) : ["- Closed doors: none"]),
    ...(s.alreadyTried.duplicates.length ? s.alreadyTried.duplicates.map((m) => `- Duplicate check (${m.proposal}): ${m.text}${m.reopenedBy.length ? ` [reopened by: ${m.reopenedBy.join(", ")}]` : ""}`) : []),
  ].join("\n") + "\n";
}

export function formatAssignmentsReport(rep: AssignmentsReport): string {
  const out = [`discover assign (${rep.project}, +${rep.targetPct}%): ${rep.sheets.length} sheet(s), ${rep.skipped.length} skipped`];
  for (const s of rep.skipped) out.push(`  ${s.part}: no sheet written — ${s.reason}`);
  for (const sh of rep.sheets) out.push("", formatAssignmentSheet(sh).trimEnd());
  return out.join("\n");
}
