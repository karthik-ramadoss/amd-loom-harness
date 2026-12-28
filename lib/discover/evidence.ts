/** Evidence classes, workloads, assumptions, certificates, escapes, openings, and fixed-text math. */
import type { EvidenceLevel } from "./model.ts";

export const CERTIFICATE_FORMAT_VERSION = "loom.discover.certificate.v1" as const;
export type EvidenceClass = "proven" | "conditional" | "predicted" | "unknown";
export type EvidenceScope = "traces" | "workload" | "model";
export type OrderKind = "program" | "overlap" | "profiler";
export type AssumptionKind =
  | "time-kept" | "order-kept" | "placement-kept" | "reads"
  | "rate" | "tokens-kept" | "overlap-free" | "recording" | "complete";
export type CandidateEffect =
  | "time" | "bytes" | "reads-elsewhere" | "order" | "placement" | "tokens" | "memory" | "neighbors";

export interface ClassInput { class: EvidenceClass; reason: string; }
export interface Classification { class: EvidenceClass; mayPrune: boolean; reason: string; inputs: ClassInput[]; }
export type AnswerSteps = number | number[] | { min: number; max: number } | null;
export interface Workload {
  name?: string; answerSteps?: AnswerSteps; rowsPerStep?: number | string;
  contextLength?: number | string; sampling?: string; texts?: string; package?: string; chats?: number;
}
export interface NumberWithWorkload { value: number; unit: string; class: EvidenceClass; reason: string; workload: Workload; }
export interface NumberOpResult { ok: boolean; value: number | null; cmp?: -1 | 0 | 1 | null; unit?: string; class: EvidenceClass; reason: string; diffs?: string[]; }
export interface TippingPoint { value: number; unit: string; description: string; }
export interface CertAssumption { id: string; kind: AssumptionKind; on: string[]; class: EvidenceClass; source: string; text?: string; tips?: TippingPoint | null; }
export interface Certificate {
  format: typeof CERTIFICATE_FORMAT_VERSION;
  claim: { targetPct: number; status: "excluded"; result: string; worth: string; maxGainPct: number; todayNs: number; boundNs: number; targetNs: number };
  class: EvidenceClass; scope: EvidenceScope; order?: OrderKind; workload: Workload;
  family: { device: string; group: string; parts: string[]; downTo: "zero" | "limit"; limitBytes?: number; readElsewhereBytes?: number; cacheBytes?: number; rateBytesPerSec?: number };
  assumptions: CertAssumption[]; need: { totalNs: number; fromParts: string[]; note: string };
  recording?: { path?: string; sha256?: string; steps: number; order?: OrderKind };
  numbers?: { file?: string; sha256?: string }; checker?: { version: string; result: string };
}
export interface ChangeCondition { text: string; class: EvidenceClass; source: string; holdsFor: string[]; }
export interface ChangeVariant {
  where: { format?: string; rows?: number | number[] | string; [k: string]: unknown };
  choice: "as-is" | (string & {});
  saves: { value: number; spread?: number; class: EvidenceClass; source: string };
}
export interface Candidate {
  id?: string; touches: string[]; effects: CandidateEffect[]; beside?: string[];
  unknownEffects?: string[]; conditions?: ChangeCondition[]; variants?: ChangeVariant[];
}
export interface BrokenAssumption { assumption: CertAssumption; why: string; mustShow: string; }
export interface EscapeResult { status: "applies" | "escapes" | "unknown"; applies: boolean; broken: BrokenAssumption[]; reason: string; }
export interface OpeningSet { size: number; assumptions: Array<{ kind: AssumptionKind; on: string[]; ids: string[] }>; }
export interface OpeningsResult { sets: OpeningSet[]; certificatesTotal: number; certificatesUsed: number; truncated: boolean; truncatedReason?: string; }
export interface TextPassage { name: string; tokens: number; steps: number; stepMs: number; deltaTokensPerStep?: number; deltaStepMs?: number; }
export interface FixedTextResult {
  baselineMs: number; newMs: number; gainPercent: number; fixedStepsGainPercent: number;
  passages: Array<{ name: string; baselineMs: number; newMs: number; baselineSteps: number; newSteps: number }>;
}

const RANK: Record<EvidenceClass, number> = { unknown: 0, predicted: 1, conditional: 2, proven: 3 };
const BY_RANK: EvidenceClass[] = ["unknown", "predicted", "conditional", "proven"];
const WK_KEYS: Array<keyof Workload> = ["answerSteps", "rowsPerStep", "contextLength", "sampling", "texts", "package", "chats", "name"];
const NON_CAND = new Set<AssumptionKind>(["rate", "recording", "complete"]);

export const mayPrune = (c: EvidenceClass): boolean => c === "proven" || c === "conditional";

export function classify(inputs: ClassInput[]): Classification {
  if (!inputs.length) return { class: "unknown", mayPrune: false, reason: "no evidence inputs", inputs: [] };
  let minR = 3;
  for (const x of inputs) if (RANK[x.class] < minR) minR = RANK[x.class];
  const cls = BY_RANK[minR];
  const reasons = [...new Set(inputs.filter((x) => x.class === cls).map((x) => x.reason).filter(Boolean))];
  return { class: cls, mayPrune: mayPrune(cls), reason: reasons.join("; ") || cls, inputs };
}

export function levelToClass(level: EvidenceLevel, role: "constraint" | "kept" | "bound"): EvidenceClass {
  if (level === "proved") return "proven";
  if (level === "measured") return role === "kept" ? "conditional" : "predicted";
  return level === "calibrated" || level === "estimated" ? "predicted" : "unknown";
}

export function liftScope(from: EvidenceScope, to: EvidenceScope, c: Classification): Classification {
  if (from !== "traces" || to !== "workload") return c;
  const cls = BY_RANK[Math.min(RANK[c.class], RANK.predicted)];
  return {
    class: cls, mayPrune: mayPrune(cls), reason: `${c.reason}; lifted scope traces -> workload`,
    inputs: [...c.inputs, { class: "predicted", reason: "scope lift traces -> workload" }],
  };
}

export function checkConditions(conditions: ChangeCondition[], place: string): Classification {
  if (!conditions.length) return { class: "proven", mayPrune: true, reason: "no conditions", inputs: [] };
  const miss = conditions.filter((c) => !c.holdsFor.includes(place) && !c.holdsFor.includes("*"));
  if (miss.length) return { class: "unknown", mayPrune: false, reason: `condition not shown for ${place}: ${miss.map((c) => c.text).join("; ")}`, inputs: miss.map((c) => ({ class: "unknown" as const, reason: `${c.text} (not shown for ${place})` })) };
  return classify(conditions.map((c) => ({ class: c.class, reason: c.text })));
}

const fmtVal = (v: unknown): string => (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v));
const stepSortKey = (s: AnswerSteps | undefined): number => (typeof s === "number" ? s : Array.isArray(s) && s.length ? s[0] : s && typeof s === "object" ? s.min : 0);

export function workloadDiffs(a: Workload, b: Workload): string[] {
  const diffs: string[] = [];
  for (const k of WK_KEYS) {
    const va = a[k], vb = b[k];
    if (k === "package" && (typeof va !== "string" || !va.replace(/@/g, "").trim() || typeof vb !== "string" || !vb.replace(/@/g, "").trim())) { diffs.push(`package: unknown (${fmtVal(va)} vs ${fmtVal(vb)})`); continue; }
    if (va === undefined && vb === undefined) continue;
    if (va === null || vb === null) diffs.push(`${k}: unknown (${fmtVal(va)} vs ${fmtVal(vb)})`);
    else if (fmtVal(va) !== fmtVal(vb)) diffs.push(`${k}: ${fmtVal(va)} vs ${fmtVal(vb)}`);
  }
  return diffs;
}

export function subtractNumbers(a: NumberWithWorkload, b: NumberWithWorkload): NumberOpResult {
  if (a.unit !== b.unit) return { ok: false, value: null, cmp: null, class: "unknown", reason: `unit mismatch: ${a.unit} vs ${b.unit}` };
  const diffs = workloadDiffs(a.workload, b.workload);
  if (diffs.length) return { ok: false, value: null, cmp: null, class: "unknown", reason: `workload mismatch (${diffs.join("; ")})`, diffs };
  const c = classify([{ class: a.class, reason: a.reason }, { class: b.class, reason: b.reason }]), value = a.value - b.value;
  return { ok: true, value, cmp: value < 0 ? -1 : value > 0 ? 1 : 0, unit: a.unit, class: c.class, reason: c.reason };
}

export const compareNumbers = (a: NumberWithWorkload, b: NumberWithWorkload): NumberOpResult => subtractNumbers(a, b);

export function compareByWorkload(as: NumberWithWorkload[], bs: NumberWithWorkload[]) {
  const out: Array<{ workload: Workload; a: NumberWithWorkload; b: NumberWithWorkload; result: NumberOpResult }> = [];
  for (const a of as) {
    const b = bs.find((x) => workloadDiffs(a.workload, x.workload).length === 0);
    if (b) out.push({ workload: a.workload, a, b, result: subtractNumbers(a, b) });
  }
  return out.sort((x, y) => stepSortKey(x.workload.answerSteps) - stepSortKey(y.workload.answerSteps));
}

const nameMatches = (t: string, target: string): boolean => t === target || target.endsWith(`.${t}`) || t.endsWith(`.${target}`);
function touchesOn(touches: string[], on: string[]): boolean {
  if (on.includes("*")) return true;
  for (const t of touches) for (const o of on) if (nameMatches(t, o)) return true;
  return false;
}

export function escapes(
  cert: Pick<Certificate, "class" | "assumptions"> & { family?: Partial<Certificate["family"]> },
  cand: Candidate,
  place?: string,
): EscapeResult {
  if (!mayPrune(cert.class)) return { status: "unknown", applies: false, broken: [], reason: `certificate class "${cert.class}" cannot prune` };
  if (cand.unknownEffects?.length) return { status: "unknown", applies: false, broken: [], reason: `candidate has unknown effects: ${cand.unknownEffects.join(", ")}` };
  if (place && cand.conditions?.length) { const cc = checkConditions(cand.conditions, place); if (cc.class === "unknown") return { status: "unknown", applies: false, broken: [], reason: cc.reason }; }
  const known: string[] = [...(cert.family?.parts ?? [])];
  if (cert.family?.device) known.push(cert.family.device);
  if (cert.family?.group) known.push(cert.family.group);
  for (const a of cert.assumptions) for (const o of a.on) if (o !== "*") known.push(o);
  const unknown = [...cand.touches, ...(cand.beside ?? [])].filter((t) => !known.some((k) => nameMatches(t, k)));
  if (unknown.length) return { status: "unknown", applies: false, broken: [], reason: `unknown part(s) not in certificate: ${[...new Set(unknown)].join(", ")}` };

  const eff = new Set(cand.effects), broken: BrokenAssumption[] = [];
  const hit = (a: CertAssumption, why: string, mustShow: string) => broken.push({ assumption: a, why, mustShow });
  let timeKeptHit = false, hasTimeKept = false;
  for (const a of cert.assumptions) {
    if (NON_CAND.has(a.kind)) continue;
    if (a.kind === "time-kept") {
      hasTimeKept = true;
      if (cand.effects.length > 0 && touchesOn(cand.touches, a.on)) { timeKeptHit = true; hit(a, "modifies a part whose recorded time was held fixed", "re-evaluate step time with the modified part"); }
      else if (eff.has("neighbors") && cand.beside?.length && touchesOn(cand.beside, a.on)) { timeKeptHit = true; hit(a, "runs beside a kept part and can slow it", "measure or bound co-run slowdown on the kept part"); }
    } else if (a.kind === "order-kept" && eff.has("order")) hit(a, "changes launch order, concurrency, or synchronization", "replay the modified dependency graph");
    else if (a.kind === "placement-kept" && eff.has("placement")) hit(a, "moves or splits work across devices", "recompute device balance and transfer costs");
    else if (a.kind === "reads" && touchesOn(cand.touches, a.on) && (eff.has("bytes") || eff.has("reads-elsewhere") || eff.has("memory"))) hit(a, "changes bytes read in these launches (prefetch, cache, format)", "establish net bytes read inside the family's launches");
    else if (a.kind === "tokens-kept" && eff.has("tokens")) hit(a, "changes accepted tokens per step", "evaluate throughput at fixed text with the new acceptance rate");
    else if (a.kind === "overlap-free" && eff.has("neighbors")) hit(a, "adds or removes co-running neighbours", "measure or bound co-run slowdown on shared hardware");
  }
  if (eff.has("neighbors") && !timeKeptHit && hasTimeKept && !cand.beside?.length) return { status: "unknown", applies: false, broken, reason: "candidate has neighbors effect without naming which parts it runs beside" };
  return broken.length
    ? { status: "escapes", applies: false, broken, reason: `breaks ${broken.map((b) => b.assumption.kind).join(", ")}` }
    : { status: "applies", applies: true, broken: [], reason: "candidate preserves every certificate assumption" };
}

export function openings(
  certs: Array<Pick<Certificate, "class" | "assumptions">>,
  opts?: { maxCerts?: number; maxSize?: number },
): OpeningsResult {
  const maxCerts = opts?.maxCerts ?? 5, maxSize = opts?.maxSize ?? 3;
  const prunable = certs.filter((c) => mayPrune(c.class)), used = prunable.slice(0, maxCerts), M = used.length;
  const reasons: string[] = [];
  if (prunable.length > maxCerts) reasons.push(`capped at ${maxCerts} of ${prunable.length} certificates`);
  if (!M) return { sets: [], certificatesTotal: prunable.length, certificatesUsed: 0, truncated: reasons.length > 0, ...(reasons.length ? { truncatedReason: reasons.join("; ") } : {}) };

  const byPart = new Map<string, { kind: AssumptionKind; target: string; ids: string[]; mask: number }>();
  for (let i = 0; i < M; i++) for (const a of used[i].assumptions) {
    if (NON_CAND.has(a.kind)) continue;
    for (const target of a.on) {
      const key = `${a.kind}\0${target}`, e = byPart.get(key) ?? { kind: a.kind, target, ids: [], mask: 0 };
      if (!e.ids.includes(a.id)) e.ids.push(a.id);
      e.mask |= 1 << i; byPart.set(key, e);
    }
  }
  const byMask = new Map<string, { key: string; kind: AssumptionKind; on: string[]; ids: string[]; mask: number }>();
  for (const e of byPart.values()) {
    const mk = `${e.kind}\0${e.mask}`, g = byMask.get(mk) ?? { key: "", kind: e.kind, on: [], ids: [], mask: e.mask };
    g.on.push(e.target); for (const id of e.ids) if (!g.ids.includes(id)) g.ids.push(id);
    byMask.set(mk, g);
  }
  for (const g of byMask.values()) { g.on.sort(); g.ids.sort(); g.key = `${g.kind}\0${g.on.join(",")}`; }
  const items = [...byMask.values()].sort((a, b) => a.key.localeCompare(b.key)), full = (1 << M) - 1, found: number[][] = [];
  const isSup = (pick: number[]) => found.some((f) => f.every((x) => pick.includes(x)));
  const search = (start: number, sz: number, cur: number[], mask: number, collect: boolean): boolean => {
    if (cur.length === sz) { if (mask !== full || isSup(cur)) return false; if (collect) found.push([...cur]); return true; }
    for (let i = start; i <= items.length - (sz - cur.length); i++) {
      if ((mask | items[i].mask) === mask) continue;
      cur.push(i); const hit = search(i + 1, sz, cur, mask | items[i].mask, collect); cur.pop();
      if (hit && !collect) return true;
    }
    return false;
  };
  for (let sz = 1; sz <= Math.min(maxSize, M); sz++) search(0, sz, [], 0, true);
  let cut = false;
  for (let sz = maxSize + 1; sz <= M && !cut; sz++) if (search(0, sz, [], 0, false)) cut = true;
  if (cut) reasons.push(`search cut short at size ${maxSize}`);
  const sets: OpeningSet[] = found.map((idxs) => ({ size: idxs.length, assumptions: idxs.map((i) => ({ kind: items[i].kind, on: items[i].on, ids: items[i].ids })) }));
  return { sets, certificatesTotal: prunable.length, certificatesUsed: M, truncated: reasons.length > 0, ...(reasons.length ? { truncatedReason: reasons.join("; ") } : {}) };
}

export function fixedTextGain(passages: TextPassage[]): FixedTextResult {
  let baseMs = 0, newMs = 0, baseTok = 0, fsTok = 0, fsMs = 0;
  const out: FixedTextResult["passages"] = [];
  for (const p of passages) {
    const bMs = p.steps * p.stepMs, nTps = p.tokens / p.steps + (p.deltaTokensPerStep ?? 0), nStepMs = p.stepMs + (p.deltaStepMs ?? 0);
    const nSteps = p.tokens / nTps, nMs = nSteps * nStepMs;
    baseMs += bMs; newMs += nMs; baseTok += p.tokens; fsTok += p.steps * nTps; fsMs += p.steps * nStepMs;
    out.push({ name: p.name, baselineMs: bMs, newMs: nMs, baselineSteps: p.steps, newSteps: nSteps });
  }
  return {
    baselineMs: baseMs, newMs, gainPercent: (baseMs / newMs - 1) * 100,
    fixedStepsGainPercent: ((fsTok / fsMs) / (baseTok / baseMs) - 1) * 100, passages: out,
  };
}
