/** Lesson & closed-door store (`loom.discover.lesson.v1`), checker, matcher, duplicate naming, and draft-lesson builder (`Steps 3a/8`). */
import * as fs from "node:fs";
import { type Change, type ChangesFile, effScale, evalSet, forecastVal, prepModel } from "./changes.ts";
import type { AssumptionKind, EvidenceClass } from "./evidence.ts";
import { type ExecutionModel, type StepTable, unitScale } from "./model.ts";

export const LESSONS_FORMAT_VERSION = "loom.discover.lesson.v1" as const;
const CLASSES = new Set<EvidenceClass>(["proven", "conditional", "predicted", "unknown"]);
const KINDS = new Set<AssumptionKind>(["time-kept", "order-kept", "placement-kept", "reads", "rate", "tokens-kept", "overlap-free", "recording", "complete"]);
const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "more", "less", "only", "than", "when", "what", "all", "not", "are", "was", "has", "have", "per", "one", "its", "can", "use", "using"]);

export interface ForecastComparison { changeId: string; target?: string; forecast: { lo: number; mid: number; hi: number; unit: string }; measured: { value: number; unit: string }; share: number | null; inRange: boolean; verdict: "inside range" | "below forecast range" | "above forecast range" | "sign flipped"; }
export interface Lesson { id: string; source: string; class: EvidenceClass; measured_on: string; was: { kind: AssumptionKind; text: string }; now: string; holds_if: string[]; concerns: string[]; project?: string; reopens?: string[]; comparison?: ForecastComparison; }
export interface ClosedDoor { id?: string; what: string; when: string; because: string; rests_on: string[]; part: string; reopened_by: string[]; state: string; changeIds?: string[]; project?: string; measured_on?: string; }
export interface LessonsStore { format: typeof LESSONS_FORMAT_VERSION; note?: string; project?: string; lessons: Lesson[]; closed: ClosedDoor[]; }
export interface DraftLesson extends Lesson { status: "draft"; needsReview: true; comparison: ForecastComparison; }
export interface ProposalInput { id?: string; text: string; part?: string; touches?: string[]; effects?: Change["effects"]; dropEdges?: Change["dropEdges"]; uses?: Change["uses"]; }
export interface DuplicateMatch { proposal: string; relation: "identical" | "similar"; kind: "change" | "closed"; matchId: string; label: string; reason: string; reopenedBy: string[]; text: string; }

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const strArr = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(nonEmpty);
const splitToks = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean));
export const wordTokens = (s: string): Set<string> => new Set(s.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 2 && !STOP.has(t)));
const jaccard = (a: Set<string>, b: Set<string>): number => { if (!a.size || !b.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); };
export function loadLessons(files: string | string[]): LessonsStore {
  const list = Array.isArray(files) ? files : [files];
  if (!list.length) throw new Error("at least one --lessons file is required");
  const lessons: Lesson[] = [], closed: ClosedDoor[] = []; let format: string = LESSONS_FORMAT_VERSION;
  for (const f of list) {
    const raw = JSON.parse(fs.readFileSync(f, "utf-8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`lessons file must be a JSON object: ${f}`);
    if (raw.format !== LESSONS_FORMAT_VERSION) format = String(raw.format ?? "");
    const proj = nonEmpty(raw.project) ? raw.project : undefined;
    if (Array.isArray(raw.lessons)) lessons.push(...raw.lessons.map((l: Lesson) => (proj && !l.project ? { ...l, project: proj } : l)));
    if (Array.isArray(raw.closed)) closed.push(...raw.closed.map((d: ClosedDoor) => (proj && !d.project ? { ...d, project: proj } : d)));
  }
  return { format: format as typeof LESSONS_FORMAT_VERSION, lessons, closed };
}
export function checkLessons(store: LessonsStore): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!store || typeof store !== "object") return { ok: false, errors: ["lessons store must be an object"] };
  if (store.format !== LESSONS_FORMAT_VERSION) errors.push(`expected format "${LESSONS_FORMAT_VERSION}", got "${String((store as any).format)}"`);
  if (!Array.isArray(store.lessons)) errors.push("lessons must be an array");
  if (!Array.isArray(store.closed)) errors.push("closed must be an array");
  const ids = new Set<string>(), doorKeys = new Set<string>();
  for (const d of Array.isArray(store.closed) ? store.closed : []) { if (nonEmpty(d?.id)) doorKeys.add(d.id); if (nonEmpty(d?.what)) doorKeys.add(d.what); }
  for (const [i, l] of (Array.isArray(store.lessons) ? store.lessons : []).entries()) {
    const p = `lessons[${i}]${nonEmpty(l?.id) ? `(${l.id})` : ""}`;
    if (!nonEmpty(l?.id)) errors.push(`${p}: missing id`); else if (ids.has(l.id)) errors.push(`${p}: duplicate lesson id "${l.id}"`); else ids.add(l.id);
    if (!nonEmpty(l?.source)) errors.push(`${p}: missing source`);
    if (!CLASSES.has(l?.class)) errors.push(`${p}: invalid class "${String(l?.class)}"`);
    if (!nonEmpty(l?.measured_on)) errors.push(`${p}: missing measured_on`);
    if (!l?.was || !KINDS.has(l.was.kind) || !nonEmpty(l.was.text)) errors.push(`${p}: invalid was.{kind,text}`);
    if (!nonEmpty(l?.now)) errors.push(`${p}: missing now`);
    if (!strArr(l?.holds_if)) errors.push(`${p}: holds_if must be a non-empty string array`);
    if (!strArr(l?.concerns)) errors.push(`${p}: concerns must be a non-empty string array`);
    for (const r of l?.reopens ?? []) if (!doorKeys.has(r)) errors.push(`${p}: reopens unknown closed door "${r}"`);
  }
  for (const [i, d] of (Array.isArray(store.closed) ? store.closed : []).entries()) {
    const p = `closed[${i}]`;
    for (const k of ["what", "when", "because", "part", "state"] as const) if (!nonEmpty(d?.[k])) errors.push(`${p}: missing ${k}`);
    if (!strArr(d?.rests_on)) errors.push(`${p}: rests_on must be a non-empty string array`);
    if (!Array.isArray(d?.reopened_by)) errors.push(`${p}: reopened_by must be an array`);
    else for (const lid of d.reopened_by) if (!ids.has(lid)) errors.push(`${p}: reopened_by references unknown lesson "${lid}"`);
  }
  return { ok: errors.length === 0, errors };
}

export function lessonOrigin(lesson: Lesson, project: string, deviceId: string): { local: boolean; text: string } {
  const local = !!lesson.project && lesson.project.toLowerCase() === project.toLowerCase() && splitToks(lesson.measured_on).has(deviceId.toLowerCase());
  const holds = lesson.holds_if.join("; ");
  return { local, text: local ? `seen on ${lesson.measured_on}; holds if: ${holds}` : `seen on ${lesson.measured_on}, not checked here; holds if: ${holds}` };
}
export function closedDoorOrigin(door: ClosedDoor, project: string, deviceId: string, _store?: LessonsStore): { local: boolean; text: string } {
  const projOk = !!door.project && door.project.toLowerCase() === project.toLowerCase();
  const local = projOk && (!door.measured_on || splitToks(door.measured_on).has(deviceId.toLowerCase()));
  const place = projOk ? (door.measured_on ?? door.project ?? "another project") : (door.project ?? door.measured_on ?? "another project");
  return { local, text: local ? "seen here" : `seen on ${place}, not checked here` };
}
export const matchClosedDoors = (store: LessonsStore, names: Set<string>): ClosedDoor[] =>
  store.closed.filter((d) => { const p = d.part.toLowerCase(); return p === "all" || names.has(p); });
export function matchLessons(
  store: LessonsStore, tags: Set<string>, openKinds: Set<AssumptionKind>, doors: ClosedDoor[],
  opts?: { project?: string; exactParts?: Set<string> },
): Array<{ lesson: Lesson; full: boolean; localPart: boolean; sameProject: boolean; overlap: number }> {
  const reopeners = new Set(doors.flatMap((d) => d.reopened_by)), doorKeys = new Set(doors.flatMap((d) => [d.id, d.what].filter(nonEmpty)));
  const projLow = opts?.project?.toLowerCase(), exact = opts?.exactParts;
  const out: Array<{ lesson: Lesson; full: boolean; localPart: boolean; sameProject: boolean; overlap: number }> = [];
  for (const l of store.lessons) {
    const concerns = [...new Set(l.concerns.map((x) => x.toLowerCase()))];
    const sameProject = !!projLow && !!l.project && l.project.toLowerCase() === projLow;
    const localPart = sameProject && !!exact && concerns.some((c) => exact.has(c));
    const foreignProj = !!projLow && !!l.project && !sameProject;
    const reopens = reopeners.has(l.id) || (l.reopens ?? []).some((r) => doorKeys.has(r)), hitsOpen = openKinds.has(l.was.kind);
    let overlap = 0; for (const c of concerns) if (tags.has(c)) overlap++;
    if (localPart || reopens || hitsOpen || overlap > 0)
      out.push({ lesson: l, full: sameProject || (!foreignProj && (reopens || hitsOpen)), localPart, sameProject, overlap });
  }
  return out.sort((a, b) => Number(b.localPart) - Number(a.localPart) || Number(b.sameProject) - Number(a.sameProject) || Number(b.full) - Number(a.full) || b.overlap - a.overlap || a.lesson.id.localeCompare(b.lesson.id));
}
const effSig = (x: { effects?: Change["effects"]; dropEdges?: Change["dropEdges"]; uses?: Change["uses"] }): string => JSON.stringify({
  e: (x.effects ?? []).map((e) => [e.kind, e.target, e.forecast.lo, e.forecast.mid, e.forecast.hi, e.forecast.unit, e.when ?? null, e.where ?? null]).sort(),
  d: (x.dropEdges ?? []).map((r) => typeof r === "string" ? r : `${r.from}->${r.to}`).sort(),
  u: (x.uses ?? []).map((u) => [u.resource, u.node, u.amount, u.unit]).sort(),
});
const tgtSig = (x: { effects?: Change["effects"]; touches?: string[] }): string => JSON.stringify([...new Set([...(x.effects ?? []).map((e) => `${e.kind}:${e.target}`), ...(x.touches ?? [])])].sort());
export function findDuplicates(proposals: ProposalInput[], changes: Change[], store: LessonsStore): Array<{ proposal: ProposalInput; matches: DuplicateMatch[] }> {
  const fmt = (proposal: string, relation: DuplicateMatch["relation"], kind: DuplicateMatch["kind"], matchId: string, label: string, reason: string, reopenedBy: string[] = []): DuplicateMatch =>
    ({ proposal, relation, kind, matchId, label, reason, reopenedBy, text: relation === "identical" ? `identical to ${kind} "${matchId}" (${reason})` : `similar to ${kind} "${matchId}" (${reason}; person decides)` });
  return proposals.map((prop) => {
    const pName = prop.id ?? prop.text.slice(0, 60), pTok = wordTokens(`${prop.id ?? ""} ${prop.text}`), pSig = tgtSig(prop), matches: DuplicateMatch[] = [];
    const pPart = new Set([...(prop.part ? prop.part.toLowerCase().split(/[:._\-\s]+/) : []), ...(prop.touches ?? []).map((t) => t.toLowerCase())]);
    for (const c of changes) {
      if (prop.id && prop.id === c.id) { matches.push(fmt(pName, "identical", "change", c.id, c.text, "identical id")); continue; }
      if (prop.effects?.length && c.effects.length && effSig(prop) === effSig(c)) { matches.push(fmt(pName, "identical", "change", c.id, c.text, "identical effects")); continue; }
      const jac = jaccard(pTok, wordTokens(`${c.id} ${c.text}`));
      if ((prop.effects?.length || prop.touches?.length) && pSig === tgtSig(c) && pSig !== "[]") matches.push(fmt(pName, "similar", "change", c.id, c.text, "same target/effect signature"));
      else if (jac >= 0.45) matches.push(fmt(pName, "similar", "change", c.id, c.text, `text overlap ${Math.round(jac * 100)}%`));
    }
    for (const d of store.closed) {
      const did = d.id ?? d.what, dp = d.part.toLowerCase();
      if (prop.id && (prop.id === d.id || d.changeIds?.includes(prop.id))) { matches.push(fmt(pName, "identical", "closed", did, d.what, "identical id", d.reopened_by)); continue; }
      const jac = jaccard(pTok, wordTokens(d.what)), partOk = !pPart.size || dp === "all" || pPart.has(dp) || dp.split(/[:._\-\s]+/).some((t) => pPart.has(t));
      if (jac >= (partOk ? 0.45 : 0.65)) matches.push(fmt(pName, "similar", "closed", did, d.what, `matches closed door (${Math.round(jac * 100)}% overlap)`, d.reopened_by));
    }
    return { proposal: prop, matches };
  });
}

export function draftLesson(
  file: ChangesFile, changeId: string, measured: number,
  opts: { unit?: string; target?: string; model?: ExecutionModel; table?: StepTable; source?: string; measuredOn?: string; holdsIf?: string[] } = {},
): DraftLesson {
  const c = file.changes.find((x) => x.id === changeId);
  if (!c) throw new Error(`unknown change id "${changeId}"`);
  if (!Number.isFinite(measured)) throw new Error("measured value must be a finite number");
  let lo: number, mid: number, hi: number, unit: string, tgt: string | undefined = opts.target;
  if (opts.model && opts.table && !opts.target) {
    const ctx = prepModel(opts.model, opts.table), mand = new Set(file.changes.filter((x) => !x.optional).map((x) => x.id)), sel = new Set([...mand, changeId]);
    for (let ch = true; ch; ) { ch = false; for (const id of [...sel]) for (const r of file.changes.find((x) => x.id === id)?.needs ?? []) if (!sel.has(r)) { sel.add(r); ch = true; } }
    const base = evalSet(ctx, file, mand, "mid", { fast: true }), eL = evalSet(ctx, file, sel, "lo", { fast: true }), eM = evalSet(ctx, file, sel, "mid", { fast: true }), eH = evalSet(ctx, file, sel, "hi", { fast: true });
    if (!base.feasible || !eM.feasible) throw new Error(`cannot replay change "${changeId}": ${eM.reason ?? base.reason}`);
    unit = opts.unit ?? "ms"; const sc = unitScale("time", unit); if (!sc) throw new Error(`invalid time unit "${unit}"`);
    const conv = 1e3 / sc; lo = (base.stepMs - eL.stepMs) * conv; mid = (base.stepMs - eM.stepMs) * conv; hi = (base.stepMs - eH.stepMs) * conv;
  } else {
    const effs = opts.target ? c.effects.filter((e) => e.target === opts.target) : c.effects;
    if (!effs.length) throw new Error(`change "${changeId}" has no matching effect${opts.target ? ` for target "${opts.target}"` : ""}`);
    const kind = effs[0].kind; if (effs.some((e) => e.kind !== kind)) throw new Error(`change "${changeId}" has mixed effect kinds; pass --effect TARGET or --model/--table`);
    unit = opts.unit ?? effs[0].forecast.unit; const sc = effScale(kind, unit); if (!Number.isFinite(sc)) throw new Error(`invalid unit "${unit}" for ${kind}`);
    lo = effs.reduce((a, e) => a + forecastVal(e, "lo"), 0) / sc; mid = effs.reduce((a, e) => a + forecastVal(e, "mid"), 0) / sc; hi = effs.reduce((a, e) => a + forecastVal(e, "hi"), 0) / sc;
    tgt = effs.length === 1 ? effs[0].target : undefined;
  }
  const loV = Math.min(lo, hi), hiV = Math.max(lo, hi), share = Math.abs(mid) > 1e-12 ? measured / mid : null, inRange = loV - 1e-9 <= measured && measured <= hiV + 1e-9;
  const verdict: ForecastComparison["verdict"] = (mid > 1e-9 && measured < -1e-9) || (mid < -1e-9 && measured > 1e-9) ? "sign flipped" : inRange ? "inside range" : measured < loV ? "below forecast range" : "above forecast range";
  const wasKind: AssumptionKind = c.breaks?.[0]?.kind ?? (c.uses?.length ? "overlap-free" : c.effects.some((e) => e.kind === "steps") ? "tokens-kept" : c.effects.some((e) => e.kind === "bytes" || e.kind === "memory") ? "reads" : "complete");
  const concerns = [...new Set([...c.touches.map((t) => t.toLowerCase()), ...(c.uses?.length || c.dropEdges?.length ? ["overlap"] : []), ...c.effects.map((e) => e.kind === "memory" || e.kind === "bytes" ? "memory" : e.kind === "time" ? "compute" : "tokens")])];
  const comparison: ForecastComparison = { changeId, ...(tgt ? { target: tgt } : {}), forecast: { lo: loV, mid, hi: hiV, unit }, measured: { value: measured, unit }, share, inRange, verdict };
  return {
    status: "draft", needsReview: true, id: `draft-${changeId}`, source: opts.source ?? "unknown (fill in experiment receipt)", class: "unknown", measured_on: opts.measuredOn ?? "unknown",
    was: { kind: wasKind, text: `forecast for ${changeId}: ${loV.toFixed(3)}..${hiV.toFixed(3)} (mid ${mid.toFixed(3)}) ${unit}` },
    now: `Measured ${measured.toFixed(3)} ${unit} vs forecast ${loV.toFixed(3)}..${hiV.toFixed(3)} (mid ${mid.toFixed(3)}) ${unit}: ${share === null ? "n/a" : `${(share * 100).toFixed(0)}% of mid`} (${verdict}). TODO: person/overseer to finish mechanism, class, and holds_if.`,
    holds_if: opts.holdsIf?.length ? opts.holdsIf : ["unknown (person/overseer to state scope)"], concerns: concerns.length ? concerns : ["compute"], comparison,
  };
}
