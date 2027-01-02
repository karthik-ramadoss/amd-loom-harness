/** Assignment sheets (`loom.discover.assign.v1`) from search + missing + lessons + closed doors (`Step 3a/8`). */
import { type ActiveCond, type ChangesFile, type ModelCtx, evalSet, fastPerStepUs, prepModel } from "./changes.ts";
import { type AssumptionKind, type EvidenceClass, type EvidenceScope, type Workload, levelToClass, mayPrune } from "./evidence.ts";
import { type ClosedDoor, type DuplicateMatch, type Lesson, type LessonsStore, type ProposalInput, checkLessons, closedDoorOrigin, findDuplicates, lessonOrigin, matchClosedDoors, matchLessons } from "./lessons.ts";
import { type GroupLimitSpec, type LimitsReport, analyzeLimits } from "./limits.ts";
import { type ExecutionModel, type Quantity, type StepTable, checkModel, isColumnRef, unitScale } from "./model.ts";
import { type ReplayResult, replay } from "./replay.ts";
import { type SearchReport, searchChanges } from "./search.ts";

export const ASSIGN_FORMAT_VERSION = "loom.discover.assign.v1" as const;
/** A met target is a checkpoint: the sheets then ask for this much beyond the best known set. */
const NEXT_STEP_PCT = 5;
const MAX_BRIEF_LESSONS = 8, r4 = (x: number) => Math.round(x * 1e4) / 1e4;
export interface AssignOptions { target: number; fromMandatory?: boolean; anchorMs?: number; without?: string[]; maxNodes?: number; groupLimits?: GroupLimitSpec[]; proposals?: ProposalInput[]; gpuBudget?: string; cheapOfflineTest?: string; lessonsRef?: string; recordingPath?: string; recordingSha256?: string; }
export interface SkippedPart { part: string; kind: "nothing-missing" | "nothing-left" | "cannot-reach-alone" | "excluded-by-limit"; goneMs: number; roomMs?: number; limitMs?: number | null; limitSource?: string; shareOfMissing: number | null; pairWith: { partner: string; pairGoneMs: number } | null; reason: string; }
export interface CitedLesson { id: string; class: EvidenceClass; full: boolean; local: boolean; origin: string; was: Lesson["was"]; now: string; holdsIf: string[]; source: string; }
export interface CitedDoor extends ClosedDoor { local: boolean; origin: string; }
export interface AssignmentSheet {
  part: string; device: string; group: string; limitingConstraint: string; cheapOfflineTest: string; refutedIf: string; gpuBudget: string;
  target: { pct: number; needMs: number; missingMs: number; missingRangeMs: { lo: number; hi: number }; bestSet: string[]; bestSetGainPct: { lo: number; mid: number; hi: number } };
  baseline: { project: string; package: string; workload: Workload; baseStepMs: number; refStepMs: number; anchorStepMs: number | null };
  graphPart: { nodes: string[]; launches: string[] | "unknown"; todayMs: number; floorMs: number | null; roomMs: number; counts: number; goneMs: number; busyByPart: Array<{ part: string; ms: number }> };
  /** Set when the part cannot close the gap alone: what it can give at most, its share of the gap, and the best partner. */
  partial?: { goneMs: number; share: number; pairWith: SkippedPart["pairWith"] };
  required: { missingMs: number; needCut: number; targetPartMs: number }; assumptionsToChallenge: string[] | "unknown"; assumptionsSource: "certificate" | "graph" | "none";
  mustStaySame: { freeMemoryBytes: Record<string, number>; protectedResidents: string[]; guardrails: Array<{ part: string; slackP50Us: number }>; zeroSlackParts: number; note: string };
  alreadyTried: { changes: Array<{ id: string; text: string; inBestSet: boolean; alone: string; ms: number | null; marginMs: number | null; rangeMs?: { lo: number; hi: number }; enables?: string[] }>; closedDoors: CitedDoor[]; duplicates: DuplicateMatch[] };
  lessons: CitedLesson[]; moreLessons: { count: number; ref: string } | null;
  evidence: { class: EvidenceClass; scope: EvidenceScope; conditions: ActiveCond[]; warnings: string[] };
}
/** sheets: parts that can close the gap alone. partial: parts that give a share of it. metPct: the target asked for, when the best set already meets it. */
export interface AssignmentsReport { format: typeof ASSIGN_FORMAT_VERSION; project: string; targetPct: number; metPct?: number; workload: Workload; workloadMismatch: string[]; skipped: SkippedPart[]; sheets: AssignmentSheet[]; partial: AssignmentSheet[]; proposals?: Array<{ proposal: ProposalInput; matches: DuplicateMatch[] }>; }

const firstSentence = (s: string, max = 110) => { const m = s.match(/^(.+?[.!?])(\s|$)/), t = m ? m[1] : s; return t.length > max ? `${t.slice(0, max - 3)}...` : t; };
const fmtSigned = (x: number, d = 2) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
const nm = (a: string, b: string) => a === "*" || b === "*" || a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

function buildPrunableFloors(ctx: ModelCtx, lim: LimitsReport, contra: Set<string>): Map<string, Float64Array> {
  const S = ctx.table.steps, out = new Map<string, Float64Array>();
  for (const n of ctx.model.nodes) {
    if (contra.has(`${n.device}\0${n.group}`) || (!isColumnRef(n.floor) && n.floor.value === null) || !mayPrune(levelToClass(n.floor.level, "bound"))) continue;
    const sc = unitScale("time", n.floor.unit)!, arr = new Float64Array(S), col = isColumnRef(n.floor) ? ctx.table.columns[n.floor.column] : null;
    if (col) for (let s = 0; s < S; s++) arr[s] = col[s] * sc; else arr.fill((n.floor as Quantity).value! * sc);
    out.set(n.id, arr);
  }
  for (const f of lim.families) if (!contra.has(`${f.device}\0${f.group}`) && f.limitMeanUs != null && mayPrune(f.class) && f.busyMs > 0) {
    const ratio = f.limitMeanUs / (f.busyMs * 1e3);
    for (const nid of f.parts) if (!out.has(nid)) { const src = ctx.baseDurs[ctx.nodeIdx.get(nid)!], arr = new Float64Array(S); for (let s = 0; s < S; s++) arr[s] = src[s] * ratio; out.set(nid, arr); }
  }
  return out;
}
function makeFloorEval(ctx: ModelCtx, file: ChangesFile, setIds: string[], without: Set<string>, floors: Map<string, Float64Array>) {
  const sel = new Set(setIds), ev = evalSet(ctx, file, sel, "mid", { without }), baseTimes = ev.nodeTimes!, shS = ev.stepShares!, S = ctx.table.steps, t0 = ev.stepMs;
  const dropEdges = file.changes.filter((c) => sel.has(c.id)).flatMap((c) => c.dropEdges ?? []), setDurs = ctx.model.nodes.map((n) => Float64Array.from(baseTimes[n.id]));
  const zeroArr = new Float64Array(S), zeroList = new Array<number>(S).fill(0);
  const evalDown = (nids: string[]): number => {
    let perStep: ArrayLike<number>;
    if (!dropEdges.length) {
      const d: ArrayLike<number>[] = setDurs.slice();
      for (const nid of nids) { const i = ctx.nodeIdx.get(nid)!, fl = floors.get(nid); if (!fl) { d[i] = zeroArr; continue; } const src = setDurs[i], a = new Float64Array(S); for (let s = 0; s < S; s++) a[s] = Math.min(src[s], fl[s]); d[i] = a; }
      perStep = fastPerStepUs(ctx, d);
    } else {
      const nt = { ...baseTimes };
      for (const nid of nids) { const fl = floors.get(nid); nt[nid] = fl ? baseTimes[nid].map((v, s) => Math.min(v, fl[s])) : zeroList; }
      perStep = replay(ctx.model, ctx.table, { nodeTimes: nt, dropEdges, allowOverlap: true }).perStepUs;
    }
    let tot = 0; for (let s = 0; s < S; s++) tot += shS[s] * perStep[s];
    return Math.max(0, t0 - tot / S / 1e3);
  };
  return { evalDown, ev, dropEdges };
}
function graphAssumptions(model: ExecutionModel, rep: ReplayResult, part: string, dev: string, nids: string[], nidSet: Set<string>, dropSet: Set<string>, byNode: boolean, hasBytes: boolean, totalBytes: number): string[] {
  const out: string[] = [], nodeById = new Map(model.nodes.map((n) => [n.id, n]));
  const oEdges = (model.edges ?? []).filter((e) => !e.profilerOnly && e.kind === "order" && (nidSet.has(e.from) || nidSet.has(e.to)) && !dropSet.has(`${e.from}->${e.to}`) && (!e.id || !dropSet.has(e.id)));
  if (oEdges.length) {
    const byPair = new Map<string, { sum: number; cnt: number; top: string; topUs: number }>();
    for (const e of oEdges) {
      const fu = rep.nodes[e.from]?.meanTimeUs ?? 0, tu = rep.nodes[e.to]?.meanTimeUs ?? 0, held = Math.min(fu, tu) > 0 ? Math.min(fu, tu) : Math.max(fu, tu);
      const fn = nodeById.get(e.from)!, tn = nodeById.get(e.to)!, k = byNode ? `${e.from}->${e.to}` : `${fn.device}:${fn.group}->${tn.device}:${tn.group}`;
      const g = byPair.get(k) ?? { sum: 0, cnt: 0, top: `${e.from}->${e.to}`, topUs: -1 };
      g.sum += held; g.cnt++; if (held > g.topUs) { g.topUs = held; g.top = `${e.from}->${e.to}`; } byPair.set(k, g);
    }
    const [k, b] = [...byPair.entries()].sort((a, b) => b[1].sum - a[1].sum || a[0].localeCompare(b[0]))[0];
    out.push(b.cnt > 1 ? `order-kept on ${k} (${b.cnt} edges, top ${b.top}, holds ${(b.sum / 1e3).toFixed(3)} ms)` : `order-kept on ${b.top} (holds ${(b.sum / 1e3).toFixed(3)} ms)`);
  }
  const devKind = model.devices.find((d) => d.id === dev)?.kind, peers = model.devices.filter((d) => d.id !== dev && d.kind === (devKind ?? d.kind));
  if (peers.length) out.push(`placement-kept on ${part} (${dev}; other device: ${peers.map((d) => d.id).join(", ")})`);
  if (hasBytes) out.push(`reads on ${part}${totalBytes > 0 ? ` (${(totalBytes / 1e6).toFixed(1)} MB/step)` : ""}`);
  if (model.nodes.length > nids.length) out.push(`time-kept on unchanged parts (${model.nodes.length - nids.length} other node(s))`);
  return out;
}

export function buildAssignments(model: ExecutionModel, table: StepTable, file: ChangesFile, store: LessonsStore, opts: AssignOptions): AssignmentsReport {
  const lChk = checkLessons(store); if (!lChk.ok) throw new Error(`invalid lessons store: ${lChk.errors.join("; ")}`);
  const rep: SearchReport = searchChanges(model, table, file, { targets: [opts.target], fromMandatory: opts.fromMandatory, anchorMs: opts.anchorMs, without: opts.without, maxNodes: opts.maxNodes, groupLimits: opts.groupLimits, recordingPath: opts.recordingPath, recordingSha256: opts.recordingSha256 });
  if (rep.workloadMismatch.length) return { format: ASSIGN_FORMAT_VERSION, project: model.project, targetPct: opts.target, workload: rep.workload, workloadMismatch: rep.workloadMismatch, skipped: [{ part: "*", kind: "nothing-left", goneMs: 0, shareOfMissing: null, pairWith: null, reason: `unknown: workload mismatch (${rep.workloadMismatch.join("; ")})` }], sheets: [], partial: [] };
  const tRes = rep.targets[opts.target], refStepMs = rep.referenceStepMs ?? rep.baseStepMs, anchorStepMs = rep.anchorStepMs ?? null;
  const needMs = (anchorStepMs ?? refStepMs) * (1 - 1 / (1 + opts.target / 100)), ms = tRes.missing?.sets[0];
  if (!ms || ms.missingMs <= 1e-9) {
    const bs = tRes.bestSet, note = bs && bs.gainPct.lo < opts.target ? ` (lo +${bs.gainPct.lo.toFixed(2)}% misses; top sensitivity: ${bs.sensitivity[0]?.id ?? "unknown"})` : "";
    const met = (then: string): SkippedPart => ({ part: "*", kind: "nothing-missing", goneMs: 0, shareOfMissing: 0, pairWith: null, reason: `nothing missing: best set already reaches +${opts.target}% at mid${note}${then}` });
    const next = bs ? r4(((1 + bs.gainPct.mid / 100) * (1 + NEXT_STEP_PCT / 100) - 1) * 100) : 0;
    if (next <= opts.target) return { format: ASSIGN_FORMAT_VERSION, project: model.project, targetPct: opts.target, workload: rep.workload, workloadMismatch: [], skipped: [met("")], sheets: [], partial: [] };
    const rest = buildAssignments(model, table, file, store, { ...opts, target: next });
    return { ...rest, metPct: opts.target, skipped: [met(`; the sheets are for +${next}%, ${NEXT_STEP_PCT}% beyond it`), ...rest.skipped] };
  }
  const ctx = prepModel(model, table), without = new Set(opts.without ?? []), lim = analyzeLimits(model, table, { targets: [opts.target], groupLimits: opts.groupLimits }), mChk = checkModel(model, table);
  const byNode = model.nodes.length <= 40, partMap = new Map<string, string[]>(), S = table.steps;
  for (const n of model.nodes) if (!n.hidden) { const k = byNode ? n.id : `${n.device}:${n.group}`; (partMap.get(k) ?? partMap.set(k, []).get(k)!).push(n.id); }
  const contra = new Set(lim.contradictions.map((c) => `${c.device}\0${c.group}`)), floors = buildPrunableFloors(ctx, lim, contra);
  const { evalDown, ev: baseEv, dropEdges } = makeFloorEval(ctx, file, ms.set, without, floors), dropSet = new Set(dropEdges.map((r) => typeof r === "string" ? r : `${r.from}->${r.to}`));
  const propDups = findDuplicates(opts.proposals ?? [], file.changes, store), chDoorDups = findDuplicates(file.changes.map((c) => ({ id: c.id, text: c.text, touches: c.touches, effects: c.effects })), [], store);
  const bs = tRes.bestSet, missLo = bs ? Math.max(0, bs.stepMs.hi - ms.targetMs) : ms.missingMs, missHi = bs ? Math.max(0, bs.stepMs.lo - ms.targetMs) : ms.missingMs;
  const busyByPart = ms.parts.map((p) => ({ part: p.part, ms: p.todayMs })), skipped: SkippedPart[] = [], sheets: AssignmentSheet[] = [], partial: AssignmentSheet[] = [];
  const allParts = [...ms.parts, ...[...partMap.keys()].filter((k) => !ms.parts.some((p) => p.part === k)).map((part) => ({ part, todayMs: 0, counts: 0, band: "little" as const, goneMs: 0, needCut: null }))];
  const partMeta = new Map<string, { nids: string[]; floorMs: number | null; roomMs: number; limSaved: number; limExcluded: boolean; limSource: string }>();
  for (const p of allParts) {
    const nids = partMap.get(p.part) ?? [], nodes = nids.map((id) => model.nodes[ctx.nodeIdx.get(id)!]).filter(Boolean);
    const dev = nodes[0]?.device ?? "", grp = nodes[0]?.group ?? "", fam = lim.families.find((f) => f.device === dev && f.group === grp);
    const exactFam = !!fam && fam.parts.length === nids.length, hasContra = contra.has(`${dev}\0${grp}`);
    const floorMs = exactFam && fam!.limitMeanUs != null ? fam!.limitMeanUs / 1e3 : (!hasContra && nodes.length > 0 && nodes.every((n) => isColumnRef(n.floor) || n.floor.value !== null) ? nodes.reduce((a, n) => { const sc = unitScale("time", n.floor.unit)!; if (!isColumnRef(n.floor)) return a + (n.floor as Quantity).value! * sc; const col = table.columns[n.floor.column]; let sum = 0; for (let s = 0; s < S; s++) sum += col[s] * sc; return a + sum / S; }, 0) / 1e3 : null);
    const prunable = !hasContra && (exactFam && fam!.limitMeanUs != null ? mayPrune(fam!.class) : (floorMs != null && nodes.every((n) => floors.has(n.id))));
    const limSaved = prunable ? evalDown(nids) : p.goneMs;
    const limExcluded = prunable && ((exactFam && ms.set.length === 0 && opts.anchorMs == null && fam!.targets[opts.target]?.status === "excluded") || limSaved < ms.missingMs - 1e-9);
    const roomMs = Math.max(0, (floorMs != null ? Math.max(0, p.todayMs - floorMs) : p.todayMs) * p.counts);
    const spec = (opts.groupLimits ?? []).find((g) => g.device === dev && g.group === grp);
    const limSource = spec?.source ?? ([...new Set(nodes.map((n) => n.floor.source).filter((x) => x && x !== "none"))].join("; ") || "node.floor");
    partMeta.set(p.part, { nids, floorMs, roomMs, limSaved, limExcluded, limSource });
  }
  const bestPair = (pPart: string) => {
    const pm = partMeta.get(pPart)!;
    const pairs = ms.parts.filter((q) => q.part !== pPart && q.todayMs > 1e-9 && partMeta.get(q.part)!.limSaved < ms.missingMs - 1e-9).map((q) => {
      const qm = partMeta.get(q.part)!, both = evalDown([...pm.nids, ...qm.nids]);
      return { partner: q.part, qRoom: qm.roomMs, qSaved: qm.limSaved, pairGoneMs: r4(both) };
    }).filter((x) => x.pairGoneMs >= ms.missingMs - 1e-9 && x.pairGoneMs > x.qSaved + 1e-9 && x.pairGoneMs > pm.limSaved + 1e-9).sort((a, b) => b.pairGoneMs - a.pairGoneMs || b.qRoom - a.qRoom || a.partner.localeCompare(b.partner));
    return pairs[0] ? { partner: pairs[0].partner, pairGoneMs: pairs[0].pairGoneMs } : null;
  };

  for (const p of allParts) {
    const pm = partMeta.get(p.part)!, nids = pm.nids;
    if (p.todayMs <= 1e-9 || (p.goneMs <= 1e-9 && !bestPair(p.part))) { skipped.push({ part: p.part, kind: "nothing-left", goneMs: 0, roomMs: 0, shareOfMissing: 0, pairWith: null, reason: "gives nothing (0.000 ms even at zero)" }); continue; }
    let part: AssignmentSheet["partial"], needCut = p.needCut ?? 0;
    if (p.needCut === null || p.goneMs < ms.missingMs - 1e-9 || pm.limExcluded) {
      const best = bestPair(p.part), avail = pm.limExcluded ? pm.limSaved : p.goneMs, share = avail / ms.missingMs, byLim = pm.limExcluded && p.goneMs >= ms.missingMs - 1e-9;
      const pairTxt = best ? `best pair that closes it: ${p.part} + ${best.partner} (up to ${best.pairGoneMs.toFixed(3)} ms, recomputed)` : `no pair with ${p.part} closes it (recomputed)`;
      skipped.push({
        part: p.part, kind: byLim ? "excluded-by-limit" : "cannot-reach-alone", goneMs: p.goneMs, roomMs: r4(pm.roomMs),
        ...(byLim ? { limitMs: pm.floorMs != null ? r4(pm.floorMs) : null, limitSource: pm.limSource } : {}), shareOfMissing: r4(share), pairWith: best,
        reason: byLim ? `excluded by limit: floor ${pm.floorMs?.toFixed(3) ?? "?"} ms (${pm.limSource}) leaves at most ${avail.toFixed(3)} ms (${Math.round(share * 100)}% of ${ms.missingMs.toFixed(3)} ms missing); ${pairTxt}` : `cannot reach alone: at most ${avail.toFixed(3)} ms (${Math.round(share * 100)}% of ${ms.missingMs.toFixed(3)} ms missing); ${pairTxt}`,
      });
      if (avail <= 1e-9 && !best) continue;
      part = { goneMs: r4(avail), share: r4(share), pairWith: best };
      needCut = pm.floorMs != null ? Math.max(0, 1 - pm.floorMs / p.todayMs) : 1;
    }
    const nodes = nids.map((id) => model.nodes[ctx.nodeIdx.get(id)!]).filter(Boolean), dev = nodes[0]?.device ?? "", grp = nodes[0]?.group ?? "", devObj = model.devices.find((d) => d.id === dev), nidSet = new Set(nids);
    const openKinds = new Set<AssumptionKind>(), certOpen: string[] = [];
    for (const s of ms.assumptionsToBreak.sets) for (const a of s.assumptions) if (a.on.some((o) => nm(o, p.part) || nm(o, dev) || nm(o, grp) || nids.some((id) => nm(o, id)))) { openKinds.add(a.kind); certOpen.push(`${a.kind} on ${a.on.join(",")}`); }
    const tags = new Set<string>([p.part, dev, grp, devObj?.kind ?? "", ...[p.part, dev, grp].flatMap((s) => s.split(/[:._\-/]+/))].map((s) => s.toLowerCase()).filter(Boolean));
    if (nodes.some((n) => (n.bytes.value ?? 0) > 0 || /mem|band|cache|byte/i.test(n.floor.reason)) || devObj?.capacities.bandwidth) { tags.add("memory"); tags.add("reads"); }
    if (nodes.some((n) => (n.ops.value ?? 0) > 0 || /comp|op|alu|flop/i.test(n.floor.reason))) tags.add("compute");
    if ((model.edges ?? []).some((e) => !e.profilerOnly && e.kind === "order" && (nidSet.has(e.from) || nidSet.has(e.to))) || file.changes.some((c) => (c.uses ?? []).some((u) => nidSet.has(u.node))) || openKinds.has("overlap-free") || openKinds.has("order-kept")) tags.add("overlap");
    if (openKinds.has("tokens-kept") || file.changes.some((c) => c.effects.some((e) => e.kind === "steps" && (nidSet.has(e.target) || e.target === "*")))) tags.add("tokens");
    const nodeOpen = [...new Set(nodes.flatMap((n) => n.assumptions ?? []))].map((aid) => model.assumptions.find((x) => x.id === aid)).filter((a): a is NonNullable<typeof a> => !!a).map((a) => `${a.id}: ${a.text} (${a.level}; reopen: ${a.reopen})`);
    const totalBytes = nodes.reduce((a, n) => a + (n.bytes.value ?? 0) * (unitScale("bytes", n.bytes.unit) ?? 1), 0);
    const hasBytes = totalBytes > 0 || (opts.groupLimits ?? []).some((g) => g.device === dev && g.group === grp && ((g.bytes ?? 0) > 0 || !!g.bytesByRows));
    const uniqCert = [...new Set([...certOpen, ...nodeOpen])], gOpen = uniqCert.length ? [] : graphAssumptions(model, baseEv.replay!, p.part, dev, nids, nidSet, dropSet, byNode, hasBytes, totalBytes);
    const assumptionsSource: AssignmentSheet["assumptionsSource"] = uniqCert.length ? "certificate" : gOpen.length ? "graph" : "none";
    const assumptionsToChallenge: AssignmentSheet["assumptionsToChallenge"] = uniqCert.length ? uniqCert : gOpen.length ? gOpen : "unknown";
    const launches = [...new Set(nodes.flatMap((n) => n.launches ?? []))], fam = lim.families.find((f) => f.device === dev && f.group === grp), flReasons = [...new Set(nodes.map((n) => n.floor.reason).filter((r) => r && r !== "none"))];
    const limTxt = fam?.limitMeanUs != null ? `floor ${(fam.limitMeanUs / 1e3).toFixed(3)} ms/step (${fam.class}; ${flReasons.join("; ") || "group limit"})` : pm.floorMs != null ? `${flReasons.join("; ") || "node floor"}` : "unknown";
    const exactParts = new Set([p.part, grp, dev && grp ? `${dev}:${grp}` : "", ...nids].map((s) => s.toLowerCase()).filter(Boolean));
    const doorNames = new Set([...exactParts, dev.toLowerCase()].filter(Boolean));
    const rawDoors = matchClosedDoors(store, doorNames), doors: CitedDoor[] = rawDoors.map((d) => { const o = closedDoorOrigin(d, model.project, dev); return { ...d, local: o.local, origin: o.text }; });
    const matched = matchLessons(store, tags, openKinds, rawDoors, { project: model.project, exactParts }), fullL = matched.filter((x) => x.full), briefL = matched.filter((x) => !x.full), keptBrief = briefL.slice(0, MAX_BRIEF_LESSONS), omitted = briefL.length - keptBrief.length;
    const lessons: CitedLesson[] = [...fullL, ...keptBrief].map(({ lesson: l, full }) => { const o = lessonOrigin(l, model.project, dev); return { id: l.id, class: l.class, full, local: o.local, origin: o.text, was: l.was, now: l.now, holdsIf: l.holds_if, source: l.source }; });
    const moreLessons = omitted > 0 ? { count: omitted, ref: opts.lessonsRef || "`loom-pi discover lessons`" } : null;
    const touchChanges = rep.changes.filter((cs) => { const c = file.changes.find((x) => x.id === cs.id)!; return c.touches.some((t) => nids.includes(t) || t === grp || t === dev) || c.effects.some((e) => nids.includes(e.target) || e.target === grp || e.target === dev); });
    const chIds = new Set(touchChanges.map((c) => c.id)), doorIds = new Set(rawDoors.map((d) => d.id ?? d.what));
    const dupes: DuplicateMatch[] = [...propDups.flatMap((x) => x.matches.filter((m) => (x.proposal.part ? tags.has(x.proposal.part.toLowerCase()) : (x.proposal.touches ?? []).some((t) => nids.includes(t) || tags.has(t.toLowerCase()))) || (m.kind === "change" ? chIds.has(m.matchId) : doorIds.has(m.matchId)))), ...chDoorDups.filter((x) => chIds.has(x.proposal.id ?? "")).flatMap((x) => x.matches)];
    const baseMs = anchorStepMs ?? refStepMs, pctToMs = (pct: number) => baseMs * (1 - 1 / (1 + pct / 100));
    (part ? partial : sheets).push({
      part: p.part, device: dev, group: grp, limitingConstraint: limTxt, cheapOfflineTest: opts.cheapOfflineTest ?? "unknown", gpuBudget: opts.gpuBudget ?? "unknown",
      refutedIf: `replay on recorded steps with measured times saves less than the low end of the change's own forecast (or exceeds free memory / regresses a guardrail); a proven saving under the missing ${ms.missingMs.toFixed(3)} ms/step is a part of it, not a refutation`,
      ...(part ? { partial: part } : {}),
      target: { pct: opts.target, needMs: r4(needMs), missingMs: r4(ms.missingMs), missingRangeMs: { lo: r4(Math.min(missLo, missHi)), hi: r4(Math.max(missLo, missHi)) }, bestSet: ms.set, bestSetGainPct: ms.gainPct },
      baseline: { project: model.project, package: `${model.package.name}@${model.package.hash}`, workload: rep.workload, baseStepMs: rep.baseStepMs, refStepMs, anchorStepMs },
      graphPart: { nodes: nids, launches: launches.length ? launches : "unknown", todayMs: p.todayMs, floorMs: pm.floorMs != null ? r4(pm.floorMs) : null, roomMs: r4(pm.roomMs), counts: p.counts, goneMs: p.goneMs, busyByPart },
      required: { missingMs: r4(ms.missingMs), needCut, targetPartMs: r4(p.todayMs * (1 - needCut)) }, assumptionsToChallenge, assumptionsSource,
      mustStaySame: { freeMemoryBytes: ms.freeMemoryBytes, protectedResidents: model.residents.filter((r) => r.protected).map((r) => `${r.id} (${r.device})`), guardrails: ms.guardrails, zeroSlackParts: ms.zeroSlackCount, note: "same workload and outputs; protected residents and low-slack parts must not regress" },
      alreadyTried: { changes: touchChanges.map((c) => { const ag = c.worth.aloneGainPct, enables = c.worth.enables.length ? { enables: c.worth.enables.map((e) => e.id) } : {}; if (!ag) return { id: c.id, text: c.text, inBestSet: ms.set.includes(c.id), alone: c.worth.notModelled.length ? "not modelled" : "infeasible", ms: null, marginMs: null, ...enables }; const lo = r4(pctToMs(ag.lo)), mid = r4(pctToMs(ag.mid)), hi = r4(pctToMs(ag.hi)); return { id: c.id, text: c.text, inBestSet: ms.set.includes(c.id), alone: `${fmtSigned(ag.mid)}%`, ms: mid, marginMs: r4((hi - lo) / 2), rangeMs: { lo, hi }, ...enables }; }), closedDoors: doors, duplicates: dupes },
      lessons, moreLessons, evidence: { class: tRes.class, scope: tRes.scope, conditions: ms.conditionsLearned, warnings: mChk.warnings.map((w) => w.message) },
    });
  }
  partial.sort((a, b) => b.partial!.share - a.partial!.share || b.graphPart.roomMs - a.graphPart.roomMs || a.part.localeCompare(b.part));
  sheets.sort((a, b) => b.graphPart.roomMs - a.graphPart.roomMs || a.required.needCut - b.required.needCut || a.part.localeCompare(b.part));
  skipped.sort((a, b) => Number(a.kind === "nothing-left") - Number(b.kind === "nothing-left") || (b.roomMs ?? 0) - (a.roomMs ?? 0) || a.part.localeCompare(b.part));
  return { format: ASSIGN_FORMAT_VERSION, project: model.project, targetPct: opts.target, workload: rep.workload, workloadMismatch: [], skipped, sheets, partial, ...(opts.proposals?.length ? { proposals: propDups } : {}) };
}

export function formatAssignmentSheet(s: AssignmentSheet): string {
  const mem = Object.entries(s.mustStaySame.freeMemoryBytes).map(([d, b]) => `${d} ${(b / 1048576).toFixed(1)} MiB`).join(", ") || "unknown";
  const wk = `${s.baseline.workload.name ?? "unknown"} (chats=${s.baseline.workload.chats ?? "unknown"}, ctx=${s.baseline.workload.contextLength ?? "unknown"})`;
  const conds = [...new Map(s.evidence.conditions.map((c) => [c.id, `${c.id}[${c.status}]`])).values()];
  const gTxt = s.mustStaySame.guardrails.length ? `${s.mustStaySame.guardrails.map((g) => `${g.part}(${g.slackP50Us}us)`).join(", ")} (${s.mustStaySame.zeroSlackParts} with no slack)` : `none above 0us (${s.mustStaySame.zeroSlackParts} with no slack)`;
  const rmTxt = s.graphPart.floorMs != null ? `room ${s.graphPart.roomMs.toFixed(3)} ms above ${s.graphPart.floorMs.toFixed(3)} ms floor` : `room ${s.graphPart.roomMs.toFixed(3)} ms (limit unknown)`;
  const lLines = s.lessons.length ? s.lessons.map((l) => l.full ? `- **${l.id}** (${l.class}): assumed *${l.was.text}* (\`${l.was.kind}\`). ${l.now} *${l.origin}.*` : `- **${l.id}** (${l.class}): ${firstSentence(l.now)} *${l.local ? l.origin.split("; holds if:")[0] : l.origin}.*`) : ["- none"];
  if (s.moreLessons && s.moreLessons.count > 0) lLines.push(`- ${s.moreLessons.count} more: ${s.moreLessons.ref}`);
  const fmtChMs = (c: AssignmentSheet["alreadyTried"]["changes"][number]) => {
    if (c.ms == null) return "";
    const rg = c.rangeMs, sym = !rg || Math.abs((rg.hi - c.ms) - (c.ms - rg.lo)) <= 0.0015;
    return `, ${fmtSigned(c.ms, 3)}${sym ? ((c.marginMs ?? 0) >= 0.0005 ? ` ± ${c.marginMs!.toFixed(3)}` : "") : ` (${fmtSigned(rg!.lo, 3)}..${fmtSigned(rg!.hi, 3)})`} ms`;
  };
  return [
    `# Assignment: ${s.part} (+${s.target.pct}%)${s.graphPart.floorMs == null ? " — limit unknown" : ""}`, `| Field | Value |`, `|---|---|`,
    `| Baseline & workload | ${s.baseline.project} (${s.baseline.package}), ${wk}; ref ${s.baseline.refStepMs.toFixed(3)} ms${s.baseline.anchorStepMs != null ? `, anchor ${s.baseline.anchorStepMs.toFixed(3)} ms` : ""} |`,
    `| Target & missing | +${s.target.pct}% (need ${s.target.needMs.toFixed(3)} ms); known [${s.target.bestSet.join("+") || "base"}] leaves **${s.target.missingMs.toFixed(3)} ms** (range ${s.target.missingRangeMs.lo.toFixed(3)}..${s.target.missingRangeMs.hi.toFixed(3)}) |`,
    `| Part of graph | ${s.part} (${s.graphPart.nodes.length} node(s), launches: ${s.graphPart.launches === "unknown" ? "unknown" : s.graphPart.launches.join(", ")}); today ${s.graphPart.todayMs.toFixed(3)} ms, ${(s.graphPart.counts * 100).toFixed(0)}% arrives, ${rmTxt} |`,
    s.partial
      ? `| Required number | any proven cut counts: at most **${s.partial.goneMs.toFixed(3)} ms** (${Math.round(s.partial.share * 100)}% of the missing) alone, at ${s.required.targetPartMs.toFixed(3)} ms${s.partial.pairWith ? `; with ${s.partial.pairWith.partner} up to ${s.partial.pairWith.pairGoneMs.toFixed(3)} ms, which closes it` : ""} |`
      : `| Required number | cut **${(s.required.needCut * 100).toFixed(1)}%** (to ${s.required.targetPartMs.toFixed(3)} ms) alone on top of known set |`,
    `| Limiting constraint | ${s.limitingConstraint} |`,
    `| Must stay the same | ${s.mustStaySame.note}; free memory: ${mem}; protected: ${s.mustStaySame.protectedResidents.join(", ") || "none"}; guardrails: ${gTxt} |`,
    `| Evidence | ${s.evidence.class} (scope: ${s.evidence.scope})${conds.length ? `; conditions: ${conds.join(", ")}` : ""} |`,
    `| Cheap offline test | ${s.cheapOfflineTest} |`, `| Refuted if | ${s.refutedIf} |`, `| GPU budget | ${s.gpuBudget} |`,
    `\n## Assumptions to Challenge`, ...(s.assumptionsSource === "graph" ? ["*(from the graph, not from a certificate)*"] : []),
    ...(s.assumptionsToChallenge === "unknown" ? ["- unknown"] : s.assumptionsToChallenge.map((a, i) => `${i + 1}. ${a}`)),
    `\n## Lessons`, ...lLines, `\n## Already Tried & Duplicates`,
    `- Changes: ${s.alreadyTried.changes.map((c) => `${c.id}: ${c.text} (${c.inBestSet ? "in set" : "out"}, alone ${c.alone}${fmtChMs(c)}${c.enables ? `, enables ${c.enables.join(", ")}` : ""})`).join("; ") || "none"}`,
    ...(s.alreadyTried.closedDoors.length ? s.alreadyTried.closedDoors.map((d) => `- Closed (${d.when}): ${d.what} — ${d.because}; rests on: ${d.rests_on.join("; ")}; ${firstSentence(d.state)}${d.reopened_by.length ? ` [reopened by: ${d.reopened_by.join(", ")}]` : ""}${d.local ? "" : ` *${d.origin}.*`}`) : ["- Closed doors: none"]),
    ...(s.alreadyTried.duplicates.length ? s.alreadyTried.duplicates.map((m) => `- Duplicate check (${m.proposal}): ${m.text}${m.reopenedBy.length ? ` [reopened by: ${m.reopenedBy.join(", ")}]` : ""}`) : []),
  ].join("\n") + "\n";
}

export function formatAssignmentsReport(rep: AssignmentsReport): string {
  const out = [`discover assign (${rep.project}, +${rep.targetPct}%): ${rep.sheets.length} sheet(s), ${rep.partial.length} for a share of the gap, ${rep.skipped.length} that cannot close it alone`];
  const shares = new Set(rep.partial.map((s) => s.part));
  for (const s of rep.skipped) out.push(`  ${s.part}: ${shares.has(s.part) ? "sheet for a share (--out writes it)" : "no sheet written"} — ${s.reason}`);
  for (const sh of rep.sheets) out.push("", formatAssignmentSheet(sh).trimEnd());
  return out.join("\n");
}
