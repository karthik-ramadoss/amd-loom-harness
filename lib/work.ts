/**
 * What to work on next, from everything on record (docs/supervision.md "Choosing the work"): one list over the stores that
 * each know a part of it. It reads them and copies nothing:
 *
 *   answers, findings, objections   what specialists brought and nobody has dealt with (lib/routing/findings.ts)
 *   ideas, leads, rework            the lane's own and other people's (lib/creativity.ts)
 *   techniques                      the research loop's list (lib/techniques.ts)
 *   opportunities                   what discovery rounds and the lane proposed (lib/routing/campaign.ts)
 *   hot spots and levers            the opportunity map (lib/opportunity.ts): a part with room and no idea yet
 *   measurements                    what the map lacks to rank by, and what was measured on something that has changed
 *   independent looks               when one is due (lib/independent.ts)
 *   discrepancies                   a model and a measurement that disagree
 *   bound, combination, ceilings    no proof of how far it goes; small changes together; what every ceiling takes as fixed
 *
 * The score is the same for all and is said with each: what it is expected to give the whole program in percent, plus
 * what knowing it is worth, over the hours to find out. A chance is a rough one by the kind of evidence, never a model.
 */

import type { LoomConfig } from "./config.ts";
import { sdkVersion } from "./conditions.ts";
import { rankCandidates } from "./creativity.ts";
import { type Calibrated, calibratedText, calibrator } from "./forecastworth.ts";
import { lookHow, lookText, nextLook } from "./independent.ts";
import { type LeverFamily, kernelStem, leverFamily, leverRows, sameFamily } from "./levernotes.ts";
import type { Ledger, LedgerEntry } from "./ledger.ts";
import { type Opportunity, boundText, mapGaps, opportunityMap } from "./opportunity.ts";
import { isDiscrepancy } from "./routing/adaptive.ts";
import { basisText, isProven } from "./routing/bounds.ts";
import { WHICH_IS_WRONG, bestMeasured, boundsOf, contradictions, openOpportunities, readCampaign } from "./routing/campaign.ts";
import { answers, findings } from "./routing/findings.ts";
import { ledgerEvidence } from "./routing/signals.ts";
import { type Door, doorText, doorsBeside, likeIt } from "./nextdoor.ts";
import { mdeFor, stackSummary } from "./stack.ts";
import { readState } from "./state.ts";
import { RUNG_COST, type Technique, readTechniques, retestable } from "./techniques.ts";
import { type Claim, type DispositionRow, claims, readDispositions, settled, workDir } from "./workstate.ts";

export type WorkKind = "answer" | "finding" | "objection" | "idea" | "lead" | "rework" | "technique" | "opportunity" | "hotspot" | "measure" | "discrepancy" | "bound" | "stack" | "round" | "reopen" | "rethink";

export interface Work {
  /** kind:name; what loom-pi work and a claim call it. */
  id: string;
  kind: WorkKind;
  title: string;
  /** What to do, for the agent. */
  how: string;
  /** Expected gain of the whole program, percent: what it can give times its chance. */
  worth: number;
  /** What knowing the answer is worth, in the same unit: it decides what is worked on, not how fast it runs. */
  info: number;
  hours: number;
  score: number;
  /** The terms in words. */
  why: string;
  /** The part of the program it is about. */
  part?: string;
  refs: string[];
  /** Work other lanes of the project could start as well: the topic one of them claims. */
  topic?: string;
  /** Why it is not offered: decided, claimed, locked. */
  held?: string;
  /** Trials that went the same way before, here or in a lane beside this one (lib/closeddoors.ts). */
  prior?: string[];
  /** What lanes beside this one got from the same idea (lib/nextdoor.ts): told, never a reason to hold it. */
  beside?: string[];
  /** What was said it gives, and what it is counted as (lib/forecastworth.ts). */
  forecast?: Calibrated & { most?: number };
}

/** Chances and hours by kind, before anything is known of an item. Rough on purpose: the order matters, not the digits. */
export const PRIORS = {
  /** A hot spot nobody has an idea for: that looking at it gives all of its bound is unlikely. */
  hotspot: { p: 0.15, hours: 3 },
  /** The same where it is not known whether the part is on the critical path at all. */
  hidden: { p: 0.08, hours: 3 },
  idea: { hours: 2 },
  rework: { hours: 1 },
  technique: { p: 0.2 },
  /** A proposal of a discovery round. That several models reached it is no evidence. */
  opportunity: { p: 0.15, hours: 2 },
  /** Rejected here, kept since in a lane beside this one: something differs, and the other result is measured. */
  reopen: { p: 0.3, hours: 2 },
  stack: { p: 0.8, hours: 1 },
  /** Paid for already: reading an answer, settling what was objected, the first step of what was admitted, a review. */
  answer: { info: 3, hours: 0.1 },
  objection: { info: 4.5, hours: 0.5 },
  admitted: { info: 4, hours: 0.5 },
  finding: { info: 3, hours: 0.5 },
  /** No part's share is known: everything after it is ranked by it. */
  profile: { info: 3, hours: 0.25 },
  /** What ranks the work is wrong somewhere. */
  beaten: { info: 2, hours: 0.5 },
  /** An independent look that is due, and up to twice that when it is overdue. */
  look: { info: 3, hours: 1 },
  /** Cheap measurements, worth a share of the bound they would settle. */
  exposure: { share: 0.1, hours: 0.25 },
  ceiling: { share: 0.05, hours: 0.5 },
} as const;

const SETUP_HOURS = 0.5;
const num = (x: number) => (Math.abs(x) >= 10 ? x.toFixed(0) : x.toFixed(1));

type Draft = Omit<Work, "score" | "why" | "info" | "worth" | "refs"> & { gain?: number; p?: number; worth?: number; info?: number; because?: string; refs?: string[] };

function weigh(d: Draft): Work {
  const { gain, p, because, ...rest } = d;
  const worth = d.worth ?? (gain ?? 0) * (p ?? 0);
  const info = d.info ?? 0;
  const terms = [
    gain !== undefined ? `${num(gain)}% if it works, chance ${(p ?? 0).toFixed(2)}` : worth ? `${num(worth)}% expected` : "",
    info ? `worth ${num(info)} to know` : "",
    `${d.hours} h`,
    because ?? "",
  ];
  return { ...rest, worth, info, score: (worth + info) / (SETUP_HOURS + d.hours), why: terms.filter(Boolean).join("; "), refs: d.refs ?? [] };
}

/** The map's entries to work on: a lever's named parts in its place, and nothing that runs hidden behind something else. */
export const openLevers = (map: Opportunity[]): Opportunity[] => map.filter((o) => !map.some((x) => x.parent === o.target) && (o.boundPct >= 0.1 || (!!o.unknown && o.lever !== "kernel")));

export interface WorkOpts {
  now?: Date;
  /** The claims' folder (lib/workstate.ts workDir). */
  dir?: string;
  /** Also what other lanes of the project have: a lane that looks at it on purpose, independently. */
  independent?: boolean;
}

/** Everything on record that could be worked on, best first. What is decided, claimed or locked is last, with the reason. */
export function workList(cfg: LoomConfig, ledger: Ledger, o: WorkOpts = {}): Work[] {
  const now = o.now ?? new Date();
  const ts = now.toISOString();
  const st = readState(cfg.stateDir);
  const champion = st.champion?.label;
  const sdk = sdkVersion(cfg.venv);
  const decided = readDispositions(cfg.stateDir);
  const rows = ledger.read();
  const campaign = readCampaign(cfg.stateDir);
  const map = opportunityMap(cfg, ledger);
  const out: Work[] = [];
  const add = (d: Draft) => out.push(weigh(d));

  for (const a of answers(cfg.stateDir, rows, decided)) {
    if (a.open) add({ id: `answer:${a.run}`, kind: "answer", title: `${a.model}'s answer as ${a.role}: ${a.question.slice(0, 80)}`, ...PRIORS.answer, refs: a.file ? [a.file] : [], how: `${a.model} answered as ${a.role} (${a.file ?? a.run}) and nobody has said what came of it: "${a.question.slice(0, 200)}". Read it, check what it says against a record, and write down what it is: loom-pi routing evidence --kind finding|objection|assumption-revision --run ${a.run} --ref REF TEXT, loom-pi routing handback, or loom-pi routing outcome ${a.run} --result useful|not-useful --ref REF.` });
  }
  for (const f of findings(cfg.stateDir, rows, decided)) {
    const own = decided.get(`finding:${f.id}`);
    const done = f.disposition === "accepted" && rows.some((r) => r.ts > f.since && (r.kind === "variant" || (r.kind === "lever" && r.outcome !== "open")));
    if (done) continue;
    const objection = f.kind === "objection";
    const id = `${objection ? "objection" : "finding"}:${f.id}`;
    const what = f.disposition === "accepted" ? `it was accepted (${f.why}) and nothing has been built or measured since: take the first step of it` : f.disposition === "deferred" ? `it waits (${f.why}): ask again for an independent review (loom_handoff, a review role), or check it yourself against a record` : objection ? "answer it with a record: a measurement, a proof, or a change that removes it" : "check its cheapest falsifier, then have it reviewed by a model that did not write it (loom_handoff, a review role)";
    add({ id, kind: objection ? "objection" : "finding", title: f.text.slice(0, 120), ...(f.disposition === "accepted" ? PRIORS.admitted : objection ? PRIORS.objection : PRIORS.finding), refs: f.refs, because: f.disposition, ...(own && settled(own, { ts, sdk }) ? { held: settled(own, { ts, sdk }) } : {}), how: `${f.model ?? "A specialist"} ${objection ? "objected" : "found"}: "${f.text.slice(0, 400)}"${f.refs.length ? ` (${f.refs.join(", ")})` : ""}: ${what}. Name ${f.id} in the note or trial that settles it.` });
  }

  const concluded = leverRows(ledger).filter((r) => r.outcome && r.outcome !== "open");
  for (const c of rankCandidates(cfg.stateDir, ledger, cfg, champion)) {
    const id = `${c.kind}:${c.id}`;
    const note = c.kind === "idea" ? rows.find((r) => r.id === c.id) : undefined;
    // Lanes conclude levers with notes, not with trials that name their idea: what was concluded on the same part since may
    // have been it.
    const since = note ? laterOn(note, concluded) : [];
    if (note && concluded.some((r) => r.ts > note.ts && JSON.stringify(r).includes(c.id))) continue;
    const half = since.length ? 0.5 : 1;
    add({
      id, kind: c.kind, title: c.locked ? "a lead (locked)" : c.title, worth: c.score * 100 * half, hours: c.kind === "rework" ? PRIORS.rework.hours : PRIORS.idea.hours, refs: [c.id],
      ...(c.hotspot ? { part: c.hotspot } : {}),
      because: [c.why, since.length ? `${since.length} conclusions on the same part since (${since.slice(-2).map((r) => r.lever).join(", ").slice(0, 120)}): half` : "", c.needs ?? ""].filter(Boolean).join("; "),
      ...(c.forecast ? { forecast: c.forecast } : {}), ...(c.locked ? { held: c.locked } : {}), ...(c.priorTrials?.length ? { prior: c.priorTrials } : {}),
      how: `${c.kind === "idea" ? "Your idea" : c.kind === "lead" ? "The lead" : "The rework"} ${c.id}${c.hotspot ? ` on ${c.hotspot}` : ""} has not been settled: "${c.title}"${c.kind === "lead" ? ` (loom_lead ${c.id})` : ""}. ${since.length ? "First see whether what was concluded on that part since was this. " : ""}Work out its cheapest falsifier and run that; conclude it with loom_note kind lever, naming ${c.id}.`,
    });
  }

  const calibrate = calibrator(cfg);
  /** A gain somebody else says: what such claims came to here counts. */
  const claimed = (pct: number, basis: "reference" | "guess", p: number) => {
    const c = calibrate(basis, pct);
    return { gain: c.pct, p, forecast: c, ...(c.factor < 0.995 ? { because: calibratedText(c) } : {}) };
  };
  const on = { champion, sdk };
  for (const t of readTechniques(cfg.stateDir)) {
    const again = t.status === "closed" ? retestable(t, on) : undefined;
    if (t.status !== "open" && !(again && t.closedOn?.sdk && t.closedOn.sdk !== sdk)) continue;
    const p = (t.p ?? PRIORS.technique.p) * 0.5 ** (t.noise ?? 0) * (again ? 0.5 : 1);
    const c = t.gainPct !== undefined ? claimed(t.gainPct, "reference", p) : { info: 0.5 };
    add({ id: `technique:${t.id}`, kind: "technique", title: t.title, ...c, hours: t.costGpuH ?? RUNG_COST[t.rung] ?? 1, refs: [t.id, t.source], topic: `technique:${t.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 60)}`, because: [again ? `closed before (${t.closedReason ?? "measured worse"}), but ${again}` : "", "because" in c ? c.because : ""].filter(Boolean).join("; "), how: techniqueHow(t, again) });
  }

  for (const x of openOpportunities(campaign)) {
    add({ id: `opportunity:${x.id}`, kind: "opportunity", title: x.text, ...(x.gainPct !== undefined ? claimed(x.gainPct, "guess", PRIORS.opportunity.p) : { info: 0.5 }), hours: PRIORS.opportunity.hours, refs: x.refs ?? [], ...(x.why ? { because: x.why.slice(0, 160) } : {}), how: `An open opportunity (${x.id}): ${x.text}${x.why ? `\n${x.why}` : ""}\nTest its cheapest falsifier before building it. Then record it: loom-pi routing evidence --kind finding --ref RECORD TEXT, or loom-pi routing close ${x.id} --ref RECORD WHY.` });
  }

  // The map: parts with room, and what is missing to know how much.
  const levers = openLevers(map);
  for (const x of levers) {
    const prior = x.exposure === "unknown" ? PRIORS.hidden : PRIORS.hotspot;
    const key = topicOf(x);
    const word = x.lever === "kernel" || x.lever === "overhead" ? "hot spot" : "lever";
    add({ id: `hotspot:${x.target}`, kind: "hotspot", title: `${x.target} (${boundText(x)})`, ...(x.unknown ? { info: 1 } : { gain: x.boundPct, p: prior.p }), hours: prior.hours, part: x.target, refs: x.from ? [x.from] : [], topic: `part:${key}`, because: x.exposure === "unknown" ? "not known to be on the critical path" : undefined, how: `${levers[0] === x ? `The latest profile's top ${word}` : `The next open ${word}`} is ${x.target} (${x.why}; ${boundText(x)}). Work it: profile first if the profile predates ${champion ?? "your last change"}, check its closed doors in loom_status, then try one change on it. Near its ceiling, local tuning has little left: look for fewer bytes or FLOPs, fusion, another unit or another algorithm. If nothing on it is worth a trial now, record what you checked and what would reopen it with loom_note and end your turn; the next one follows.` });
    if (x.beaten) continue;
    if (x.lever !== "kernel" || !x.from || x.unknown) continue;
    const measure = (what: string, share: number, hours: number, how: string) => add({ id: `measure:${what}:${x.target}`, kind: "measure", title: `${what} of ${x.target}`, info: x.boundPct * share, hours, part: x.target, refs: [x.from!], topic: `${what}:${key}`, because: `it settles a bound of ${num(x.boundPct)}%`, how });
    if (x.stale) measure("time", PRIORS.exposure.share, PRIORS.exposure.hours, `The time of ${x.target} on record is old (${x.stale}), and ${boundText(x)} rests on it. Measure it again on what runs now and write it down: loom_note kind profile (wallMs, parts with timeMs and exposedMs).`);
    else if (x.exposure === "unknown") measure("exposure", PRIORS.exposure.share, PRIORS.exposure.hours, `${x.target} ${x.why.split(",")[0]}, which would be ${boundText(x)}, but how much of it is on the critical path is not on record: a part hidden behind a longer one gives nothing. Work it out from your last recording (what the step would lose if it took no time) and write it down: loom_note kind profile, exposedMs.`);
    if (!x.ceiling) measure("ceiling", PRIORS.ceiling.share, PRIORS.ceiling.hours, `How close ${x.target} is to its hardware ceiling has not been measured, so half of its time counts as recoverable (${boundText(x)}). Measure its achieved bandwidth or FLOPs against a microbenchmark of the same access, and write it down: loom_note kind ceiling.`);
  }
  if (!map.some((x) => x.lever === "kernel" && !x.unknown) && rows.some((r) => r.kind === "lever" || r.kind === "note" || r.kind === "variant")) add({ id: "measure:profile", kind: "measure", title: "where the time of a step goes", ...PRIORS.profile, refs: [], because: "nothing ranks the kernels without it", how: `There is ${mapGaps(map)[0]}. Measure nothing new if a recording of what runs now exists.` });

  const look = nextLook(cfg, rows, decided, now, map.some((x) => !x.unknown) ? Math.max(...levers.map((x) => x.boundPct), 0) : undefined);
  if (look?.due) add({ id: `round:look-${look.n}`, kind: "round", title: "an independent look", info: PRIORS.look.info * Math.min(2, look.over), hours: PRIORS.look.hours, refs: [], because: lookText(look), how: lookHow(look, !!(cfg.routing as { preset?: string }).preset) });

  // The newest two disagreements between a model of the hardware and a measurement that nobody has taken up.
  for (const e of ledgerEvidence(rows).filter((x) => x.kind === "discrepancy" && isDiscrepancy(x, 2) && !rows.some((r) => r.ts > x.ts && JSON.stringify(r.text ?? r.reason ?? "").includes(x.refs![0].slice(7)))).slice(-2)) {
    add({ id: `discrepancy:${e.refs![0].slice(7)}`, kind: "discrepancy", title: e.text!.slice(0, 120), info: 1.5, hours: 1, refs: e.refs, how: `A prediction from a model of the hardware and its measurement disagree: ${e.text}. Find out which is wrong (the measurement, the model, or the change did not do what it should): the same model stands behind other forecasts. Name ${e.refs![0].slice(7)} in the note that says it.` });
  }

  // A ceiling that was beaten is no end of anything: it is wrong, or what beat it is.
  const wrong = (name: string, title: string, how: string, refs: string[], part?: string) => add({ id: `discrepancy:${name}`, kind: "discrepancy", title, ...PRIORS.beaten, refs, ...(part ? { part } : {}), because: "what ranks the work rests on this ceiling", how: `${how} Find out which is wrong: ${WHICH_IS_WRONG}. Then write down what it is.` });
  for (const x of map) if (x.beaten) wrong(`ceiling-of-${x.target}`, `${x.target} at ${x.beaten.toFixed(0)}% of its ceiling`, `${x.target} is on record at ${x.beaten.toFixed(0)}% of its ceiling, more than there can be: until that is settled half of its time counts as recoverable.`, x.from ? [x.from] : [], x.target);
  const subjectOf = (cfg.routing as { subject?: Parameters<typeof bestMeasured>[2] }).subject;
  for (const { b, bound } of contradictions(bestMeasured(st, rows, subjectOf), boundsOf(campaign))) wrong(`bound-${bound.id}`, `faster than the ceiling ${bound.id}`, `${champion} is at ${b.ms.toPrecision(4)} ms on ${b.subject.metric}, and the ceiling ${bound.id} (${basisText(bound)}) says ${bound.ms.toPrecision(4)} ms is the least. It takes as fixed: ${bound.assumptions.map((a) => a.text).join("; ")}. A ceiling that is wrong is taken back with loom-pi routing revise ${bound.id} --ref RECORD WHY.`, [b.ref, `bound:${bound.id}`]);

  const groups = stackSummary(cfg).groups.filter((g) => g.entries.length >= 2 && g.sumPct >= mdeFor(cfg, g.metric));
  for (const s of champion ? groups : []) add({ id: `stack:${s.entries.map((e) => e.id).join("+")}`, kind: "stack", title: `${s.entries.length} parked exact changes together`, gain: s.sumPct, p: PRIORS.stack.p, hours: PRIORS.stack.hours, refs: s.entries.map((e) => e.id), how: `${s.entries.length} exact changes are parked that are too small to measure alone: ${s.entries.map((e) => `${e.id} ${e.lever} (+${e.estimatePct.toFixed(2)}%)`).join("; ")}. Together they come to about +${s.sumPct.toFixed(2)}% ${s.metric}, which a trial here can resolve. Apply them together on ${champion} and submit one loom_try (exact: true, idea: the ideas they tried).` });

  if (subjectOf?.name && champion && !boundsOf(campaign).some(isProven)) add({ id: "bound:program", kind: "bound", title: "how far the largest parts can go, proved", info: 1, hours: 1, refs: [], topic: "bound:program", how: `Nothing on record proves how far ${subjectOf.name} can still go, so every ceiling is an estimate. Bound the largest part first: an execution model and a recording (loom-pi discover limits MODEL TABLE), then loom-pi routing bound ID --basis proven --graph MODEL --recording TABLE --part DEVICE:GROUP --target PCT --metric M --at RECORDED; or hand the derivation over (loom_handoff, role bound-derivation).` });

  if (map.length && champion) add({ id: "rethink", kind: "rethink", title: "what the ceilings take as fixed", info: 0.01, hours: 1, refs: [], how: `By now every open lever of ${champion} has been looked at. That is no end: ask what keeps ${champion} from being faster, and what shows that it has to be so. Take the largest cost that is left and question what its ceiling takes as fixed: is all of that work needed, can its traffic or an intermediate result go, can a dependency be relaxed, can it overlap or move to another device, does another algorithm or order have another bound, is the ceiling itself right? Record each answer that opens something as an idea (loom_note kind idea, with its target and expected gain), and each that closes something with its evidence and the assumption it rests on.` });

  const doors = doorsBeside(cfg);
  const mine = leverRows(ledger);
  for (const r of doors.length ? mine.filter((x) => x.outcome === "rejected") : []) {
    const kept = likeIt(doors, r.lever!).find((d) => d.outcome === "kept" && d.ts > r.ts);
    if (kept) add({ id: `reopen:${r.id}`, kind: "reopen", title: `${r.lever!.slice(0, 80)}: rejected here, kept in ${kept.lane}`, ...(kept.gainPct !== undefined ? { gain: kept.gainPct, p: PRIORS.reopen.p } : { info: 0.5 }), hours: PRIORS.reopen.hours, refs: [r.id, `${kept.lane}:${kept.lever}`], how: `You rejected "${r.lever}" (${(r.reason ?? "no reason on record").slice(0, 200)}), and since then ${doorText(kept, sdk)}. Find out what differs (the build, the part's shape, the workload, what else was in it) before you build anything. If it may hold here now, test it; if not, say why: loom-pi work say reopen:${r.id} rejected --ref EVIDENCE WHY.` });
  }
  for (const w of doors.length ? out : []) {
    if (!SHARED_KINDS.has(w.kind)) continue;
    const like = likeIt(doors, w.title, w.part).slice(0, 2);
    if (!like.length) continue;
    w.beside = like.map((d: Door) => doorText(d, sdk));
    w.how += ` The like of it was measured beside this lane: ${w.beside.join("; ")}. That was there, not here: read what decided it before you build this.`;
  }

  enabling(out);
  const held = claims(cfg.workspace, now, o.dir ?? workDir());
  for (const w of out) w.held ??= settled(decided.get(w.id), { ts, sdk }) ?? (o.independent ? undefined : takenBy(w, held, cfg.workspace));
  return out.sort((a, b) => Number(!!a.held) - Number(!!b.held) || b.score - a.score);
}

/** What another lane may have tried already. */
const SHARED_KINDS = new Set<WorkKind>(["idea", "lead", "technique", "opportunity"]);

const topicOf = (x: Opportunity): string => `${x.metric}:${(x.lever === "kernel" ? kernelStem(x.target) : undefined) ?? x.target.toLowerCase()}`;

function takenBy(w: Work, held: Claim[], workspace: string): string | undefined {
  const c = w.topic ? held.find((x) => x.lane !== workspace && x.topic === w.topic) : undefined;
  return c && `${c.lane.split("/").at(-1)} has it until ${c.until.slice(11, 16)} UTC`;
}

/** Concluded levers on the part an idea is about, after it was written down. */
function laterOn(idea: LedgerEntry, concluded: LedgerEntry[]): LedgerEntry[] {
  const of = (e: LedgerEntry, name: string, text: string): LeverFamily => (e.family?.length ? { stems: e.family.filter((k) => k.startsWith("@")).map((k) => k.slice(1)), prefix: e.family.find((k) => k.startsWith("lever:"))?.slice(6) ?? "" } : leverFamily(name, text));
  const fam = of(idea, idea.target ? `@${idea.target.replace(/^@/, "")}` : "", idea.text ?? "");
  return concluded.filter((r) => r.ts > idea.ts && sameFamily({ lever: idea.target, family: fam }, { lever: r.lever, family: of(r, r.lever ?? "", r.reason ?? "") }));
}

const techniqueHow = (t: Technique, again?: string): string => `The research list has an open technique, ${t.id} ${t.title}${t.gainPct !== undefined ? ` (up to ${t.gainPct}%${t.metric ? ` ${t.metric}` : ""}, chance ${t.p ?? "not given"})` : ""}: ${t.mechanism.slice(0, 400)}${again ? `\nIt was closed (${t.closedReason ?? "measured worse"}), but ${again}.` : ""}\nCheapest test: ${t.test}. Name ${t.id} in the trial (loom_try idea) or the note that settles it.`;

/** What other items wait for is worth a part of theirs: an item that another one names in its text opens it. */
function enabling(items: Work[]): void {
  for (const w of items) {
    const ref = w.id.slice(w.id.indexOf(":") + 1);
    if (!["idea", "technique", "opportunity", "finding"].includes(w.kind)) continue;
    const re = new RegExp(`\\b(?:needs|waits for|after|requires|enabled by)\\b[^.;]{0,40}\\b${ref.replace(/[^\w]/g, "\\$&")}\\b`, "i");
    const opens = items.filter((x) => x !== w && re.test(x.how));
    if (!opens.length) continue;
    const plus = 0.3 * opens.reduce((a, x) => a + x.worth, 0);
    w.info += plus;
    w.score = (w.worth + w.info) / (SETUP_HOURS + w.hours);
    w.why += `; opens ${opens.map((x) => x.id).join(", ")} (+${num(plus)})`;
  }
}

/** One line for a status. */
export const workLine = (w: Work): string => `${w.id}: ${w.title.slice(0, 80)} (${w.score.toFixed(2)})${w.prior ? ` [prior: ${w.prior.join(", ")}]` : ""}`;

/** The list for people and agents: what is offered with its terms, and what is not with the reason. */
export function formatWork(list: Work[], o: { max?: number; all?: boolean; decided?: Map<string, DispositionRow> } = {}): string {
  const open = list.filter((w) => !w.held);
  const held = list.filter((w) => w.held);
  if (!list.length) return "nothing on record to work on: no idea, no proposal, no finding and no profile";
  return [
    ...open.slice(0, o.all ? undefined : (o.max ?? 12)).map((w) => `${w.score.toFixed(2).padStart(6)}  ${w.id}  ${w.title.slice(0, 90)}\n        ${w.why}${w.prior ? `; tried before: ${w.prior.join(", ")}` : ""}${w.beside ? `; beside this lane: ${w.beside.map((b) => b.slice(0, 120)).join("; ")}` : ""}`),
    ...(!o.all && open.length > (o.max ?? 12) ? [`        ${open.length - (o.max ?? 12)} more (--all)`] : []),
    ...(held.length ? [`not offered now: ${held.length}`, ...(o.all ? held.map((w) => `        ${w.id}  ${w.title.slice(0, 70)}: ${w.held}`) : [])] : []),
  ].join("\n");
}
