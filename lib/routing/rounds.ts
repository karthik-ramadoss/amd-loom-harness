/**
 * An independent discovery round (docs/routing.md "Discovery rounds"): the preset's panel of different models gets the
 * same question with the same facts, each in a context of its own and with an angle of its own, and none of them is told
 * the lane's favourite, what failed, or that others were asked what. Their answers stay sealed in a folder outside the
 * workspace until the last one is in; only then are they compared, so that none could be shaped by another. The
 * comparison says which proposals several models reached alone, which one only, and which the records already know. It
 * proves nothing: what is new becomes an open opportunity, and only a measurement or a proof makes it a finding.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findPriorAttempts } from "../closeddoors.ts";
import { type Companion, type ExecuteDeps, companionOn, execute, prepare, resolveCompanions } from "../companion.ts";
import { HARNESS_ROOT, type LoomConfig } from "../config.ts";
import type { Runner } from "../exec.ts";
import { JobStore } from "../jobs.ts";
import { Ledger } from "../ledger.ts";
import { leverFamily, sameFamily } from "../levernotes.ts";
import { readTechniques } from "../techniques.ts";
import { type Direction, LEVELS, type Level, direction } from "./adaptive.ts";
import { appendCampaign, openOpportunities, readCampaign } from "./campaign.ts";
import { estimateRun } from "./economics.ts";
import { type Handoff, handoffErrors } from "./handoff.ts";
import { inState } from "./resolve.ts";
import { laneState, prices } from "./run.ts";
import { type SlotIo, SlotRefused, type SlotRun, dropSlot, openSlot, slotRouting } from "./slots.ts";
import { storeDir } from "./store.ts";

/** What a round is told: the facts, and nothing that says what the lane thinks. */
export type RoundBrief = Pick<Handoff, "objective" | "question" | "constraints" | "facts" | "measurements" | "sources">;

/** A panelist's angle, and the role whose effort and budget its run has. */
export const ASKS = {
  derive: { role: "mechanism-discovery", text: "Derive from first principles: count the bytes, operations, launches and dependencies the work really needs, find where today's design does more, and propose what removes it." },
  alternative: { role: "independent-research", text: "Propose designs that differ in kind from today's: another dataflow, order, placement, representation or algorithm. Say what today's design assumes that yours does not." },
  hardware: { role: "architecture-research", text: "Start from the hardware: which units, queues, caches and instructions are idle or used below their rate, and what would use them." },
  "prior-work": { role: "literature-research", text: "Start from published work and public engines: which known techniques cut this work, and what bounds them here. Name each source." },
} as const;
export type Asks = keyof typeof ASKS;

const DIRECTION_TEXT: Record<Direction, string> = {
  mechanism: "This round asks for mechanisms: ways to do the same work in less time, or less work.",
  bound: "This round asks for bounds: how fast this can possibly be on this hardware, each bound with the assumptions it needs, and the gap it leaves. A lower bound that today's design beats is wrong: say so.",
  assumptions: "This round asks for assumptions: which of the things taken as given (order, precision, placement, batch, what must be computed at all) are not necessary, and what each one costs.",
};

const MAX_PROPOSALS = 3;
const CHARTER = `You are one of several researchers asked the same question separately. Nobody sees another's answer, and you are not told what the others or the engineers think: answer from the facts below and from what you read yourself. Do not look for earlier ideas in the workspace's notes, queue or ledger; read code, profiles and the sources named. You change nothing and run nothing.
Answer with at most ${MAX_PROPOSALS} proposals, best first, in exactly this form, then one closing paragraph with what you could not settle:
<proposal title="one line" level="0-4" about="the kernel or part it acts on, or the lever in two or three words">
mechanism: how it gains, with the arithmetic
gain: N% metric at most, or unknown
assumes: what has to be true
test: the cheapest thing that would prove it wrong
</proposal>
Levels: ${LEVELS.map((l, i) => `${i} ${l}`).join(", ")}.`;

export interface Proposal {
  seat: number;
  title: string;
  level: Level;
  about: string;
  mechanism: string;
  gain: string;
  assumes: string;
  test: string;
}

export interface Seat {
  n: number;
  model: string;
  asks: Asks;
  /** Why it did not take part. */
  out?: string;
  decision?: string;
  /** Of its sealed answer, taken when it came in. */
  sealedAt?: string;
  sha256?: string;
  answer?: string;
  error?: string;
}

export interface Idea {
  title: string;
  level: Level;
  /** The seats that reached it alone. */
  by: number[];
  proposals: Proposal[];
  /** The record that already has this idea: it is not recorded again. */
  known?: string;
  /** What was tried on the same part: worth reading before the test, no reason to drop it. */
  related?: string;
}

export interface Round {
  id: string;
  ts: string;
  lane: string;
  direction: Direction;
  brief: RoundBrief;
  briefSha256: string;
  seats: Seat[];
  /** When the last answer was in and all were opened. */
  openedAt?: string;
  ideas?: Idea[];
  opportunities?: string[];
}

export const roundFile = (stateDir: string, id: string) => path.join(storeDir(stateDir), "rounds", `${id}.json`);

export function readRounds(stateDir: string): Round[] {
  const dir = path.join(storeDir(stateDir), "rounds");
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8")) as Round).sort((a, b) => a.ts.localeCompare(b.ts));
  } catch {
    return [];
  }
}

const write = (stateDir: string, r: Round) => {
  const f = roundFile(stateDir, r.id);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(r, null, 1));
  fs.renameSync(`${f}.tmp`, f);
};

/** What is wrong with a round's brief, or []. What the lane believes would make the answers one answer. */
export function briefErrors(b: Partial<Handoff>): string[] {
  const told = (["hypothesis", "attempts", "remaining", "failureClass"] as const).filter((k) => (Array.isArray(b[k]) ? (b[k] as unknown[]).length : b[k]));
  return [...told.map((k) => `${k}: not in an independent round; it would steer every answer (the comparison checks the records afterwards)`), ...handoffErrors({ ...b, deliverable: "proposals", stop: ["one answer"] })];
}

const list = (title: string, xs: string[] | undefined) => (xs?.length ? [`## ${title}`, ...xs.map((x) => `- ${x}`), ""] : []);

function seatQuestion(b: RoundBrief, d: Direction, asks: Asks): string {
  return [`# ${b.question}`, "", `Objective: ${b.objective}`, "", DIRECTION_TEXT[d], ASKS[asks].text, "", ...list("Constraints", b.constraints), ...list("Verified facts", b.facts?.map((f) => `${f.text} [${f.ref}]`)), ...list("Measured", b.measurements), ...list("Read", b.sources)].join("\n").trimEnd();
}

/** A decided seat, ready to run. */
export interface SeatRun {
  seat: Seat;
  run: SlotRun;
}

/**
 * Decide a round: the panel of the preset (under an adaptive one, of its discovery policy), each on its own model and
 * budget. Throws when fewer than two may take part: one answer is a handoff, not a round.
 */
export function openRound(cfg: LoomConfig, b: RoundBrief, o: { direction?: Direction } = {}, io: SlotIo = {}): { round: Round; runs: SeatRun[] } {
  const s = slotRouting(cfg, io);
  if (!s) throw new Error("a discovery round needs an execution preset (routing.preset)");
  const bad = briefErrors(b);
  if (bad.length) throw new Error(`the brief is not ready:\n- ${bad.join("\n- ")}`);
  const scope = laneState(s.d, s.lane)?.scope;
  const preset = inState(s.d.ctx, "discover").preset;
  const most = s.d.ctx.adaptive ? s.d.ctx.adaptive.preset.adaptive!.preferences[s.d.ctx.adaptive.preference].panel : Infinity;
  if (most < 2) throw new Error(`preference ${s.d.ctx.adaptive!.preference} asks one model at a time: use loom_handoff`);
  const panel = (preset.discovery?.panel ?? []).slice(0, most);
  if (panel.length < 2) throw new Error(`preset ${preset.name} has no panel of at least two models (discovery.panel)`);
  const now = (io.now?.() ?? new Date()).toISOString();
  const brief: RoundBrief = { objective: b.objective, question: b.question, ...(b.constraints ? { constraints: b.constraints } : {}), ...(b.facts ? { facts: b.facts } : {}), ...(b.measurements ? { measurements: b.measurements } : {}), ...(b.sources ? { sources: b.sources } : {}) };
  const sha = createHash("sha256").update(JSON.stringify(brief)).digest("hex");
  const round: Round = { id: `d${readRounds(cfg.stateDir).length + 1}-${sha.slice(0, 6)}`, ts: now, lane: s.lane, direction: o.direction ?? (scope?.state === "discover" ? direction(scope) : "mechanism"), brief, briefSha256: sha, seats: [] };
  const runs: SeatRun[] = [];
  round.seats = panel.map((p, i) => ({ n: i + 1, model: p.model, asks: p.asks as Asks }));
  // The cheapest first: when the budget does not hold the whole panel, more independent answers are worth more than one.
  const cost = (seat: Seat) => estimateRun(seat.model, "", s.d.ctx.registry.models[seat.model], prices(s.d)(seat.model), []).usd ?? 0;
  for (const seat of [...round.seats].sort((a, b) => cost(a) - cost(b))) {
    const { asks, n } = seat;
    const p = panel[n - 1];
    try {
      const run = openSlot(cfg, { slot: "companion:designer", role: p.role ?? ASKS[asks].role, task: `${round.id} seat ${seat.n} (${asks}): ${b.question}`, seat: { round: round.id, model: p.model } }, io)!;
      seat.decision = run.decision.id;
      runs.push({ seat, run });
    } catch (e) {
      if (!(e instanceof SlotRefused)) throw e;
      seat.out = e.decision.reasons.join("; ");
    }
  }
  if (runs.length < 2) {
    for (const r of runs) dropSlot(cfg, r.run, `${round.id}: fewer than two seats could run`, io);
    throw new Error(`no round: ${runs.length} of ${panel.length} models may run now, and two independent answers are the least:\n${round.seats.filter((x) => x.out).map((x) => `- ${x.model}: ${x.out}`).join("\n")}`);
  }
  write(cfg.stateDir, round);
  return { round, runs };
}

/** The proposals in an answer, in its order. */
export function parseProposals(seat: number, answer: string): Proposal[] {
  return [...answer.matchAll(/<proposal\s+([^>]*)>([\s\S]*?)<\/proposal>/g)].slice(0, MAX_PROPOSALS).flatMap((m) => {
    const attr = (k: string) => new RegExp(`${k}="([^"]*)"`).exec(m[1])?.[1]?.trim() ?? "";
    const field = (k: string) => new RegExp(`^${k}:\\s*([\\s\\S]*?)(?=^(?:mechanism|gain|assumes|test):|$(?![\\s\\S]))`, "m").exec(m[2])?.[1]?.replace(/\s+/g, " ").trim() ?? "";
    const level = Number(attr("level"));
    const p: Proposal = { seat, title: attr("title"), level: (LEVELS[level] ? level : 1) as Level, about: attr("about"), mechanism: field("mechanism"), gain: field("gain") || "unknown", assumes: field("assumes"), test: field("test") };
    return p.title && p.mechanism ? [p] : [];
  });
}

const STOP = new Set("the and for with that this from into per its are not one two each when what than then only same more less will would can".split(" "));
const words = (p: Pick<Proposal, "title" | "about" | "mechanism">) => new Set(`${p.title} ${p.about} ${p.mechanism}`.toLowerCase().match(/[a-z][a-z0-9]{2,}/g)?.filter((w) => !STOP.has(w)).map((w) => w.replace(/(?:ing|ed|es|s)$/, "")) ?? []);

/** The share of the shorter text's words that the other has too. */
function overlapOf(a: Pick<Proposal, "title" | "about" | "mechanism">, b: Pick<Proposal, "title" | "about" | "mechanism">): number {
  const [x, y] = [words(a), words(b)];
  return [...x].filter((w) => y.has(w)).length / Math.max(1, Math.min(x.size, y.size));
}

/** Two proposals are one idea: the same part at the same level and related words, or nearly the same words. */
function sameIdea(a: Proposal, b: Proposal): boolean {
  const overlap = overlapOf(a, b);
  const part = sameFamily({ lever: a.about, family: leverFamily(a.about, a.title) }, { lever: b.about, family: leverFamily(b.about, b.title) });
  return overlap >= 0.6 || (!!part && a.level === b.level && overlap >= 0.25);
}

/** The opened answers compared: one entry per idea, those several seats reached alone first. */
export function compareProposals(ps: Proposal[], record: (p: Proposal) => Pick<Idea, "known" | "related"> = () => ({})): Idea[] {
  const ideas: Idea[] = [];
  for (const p of ps) {
    const hit = ideas.find((i) => i.proposals.some((q) => sameIdea(p, q)));
    if (hit) {
      hit.proposals.push(p);
      if (!hit.by.includes(p.seat)) hit.by.push(p.seat);
    } else ideas.push({ title: p.title, level: p.level, by: [p.seat], proposals: [p] });
  }
  for (const i of ideas) {
    const r = i.proposals.map(record);
    const [known, related] = [r.find((x) => x.known)?.known, r.find((x) => x.related)?.related];
    Object.assign(i, known ? { known } : {}, related ? { related } : {});
  }
  return ideas.sort((a, b) => Number(!!a.known) - Number(!!b.known) || b.by.length - a.by.length || a.proposals[0].seat - b.proposals[0].seat);
}

/** The least gain its proposals claim, when they name one. */
function gainOf(ps: Proposal[]): { gainPct?: number } {
  const all = ps.flatMap((p) => {
    const m = /(\d+(?:\.\d+)?)(?:\s*(?:-|to|–)\s*\d+(?:\.\d+)?)?\s*%/.exec(p.gain);
    return m && Number(m[1]) > 0 ? [Number(m[1])] : [];
  });
  return all.length ? { gainPct: Math.min(...all) } : {};
}

/** What the lane's records already have of a proposal. */
function recordOf(cfg: LoomConfig, failed: Array<{ approach: string; cause: string }>): (p: Proposal) => Pick<Idea, "known" | "related"> {
  const open = openOpportunities(readCampaign(cfg.stateDir));
  // A record says nothing of its level or part: only nearly the same words make it the same idea.
  const like = (p: Proposal, title: string, mechanism: string) => overlapOf(p, { title, about: "", mechanism }) >= 0.6;
  const techniques = readTechniques(cfg.stateDir).filter((t) => t.status === "closed" || t.status === "kept");
  return (p) => {
    const fam = { lever: p.about, family: leverFamily(p.about, p.title) };
    const t = techniques.find((x) => like(p, x.title, x.mechanism));
    const o = open.find((x) => like(p, x.text, x.why ?? ""));
    const known = t ? `${t.id} ${t.title} (${t.status})` : o ? `${o.id} ${o.text} (open)` : undefined;
    const f = failed.find((x) => fam.family.stems.some((k) => x.approach.includes(`@${k}`)));
    const door = findPriorAttempts(cfg, { lever: p.about || p.title, text: `${p.title} ${p.mechanism}` }, 1)[0]?.door;
    const related = f ? `${f.approach} failed here: ${f.cause}` : door ? `${door.trial ?? "an earlier trial"} ${door.lever}: ${door.result}`.slice(0, 200) : undefined;
    return { ...(known ? { known } : {}), ...(related ? { related } : {}) };
  };
}

/** Start a decided round as a background job of the lane; its comparison arrives as a message. Returns the job's name. */
export function startRound(cfg: LoomConfig, round: Round, runs: SeatRun[]): string {
  const req = path.join(storeDir(cfg.stateDir), "rounds", `${round.id}.req`);
  fs.writeFileSync(req, JSON.stringify({ workspace: cfg.workspace, round, runs }));
  const name = `companion-round-${round.id}`;
  new JobStore(path.join(cfg.stateDir, "jobs")).start({ name, cmd: `node --disable-warning=ExperimentalWarning "${HARNESS_ROOT}/scripts/routing-round.mjs" "${req}"`, cwd: cfg.workspace });
  return name;
}

/**
 * Run a decided round: every seat at once, each answer sealed until the last is in, then opened, compared and recorded.
 * A seat that fails is left out and said so.
 */
export async function runRound(cfg: LoomConfig, run: Runner, round: Round, runs: SeatRun[], io: SlotIo = {}, deps: ExecuteDeps = {}): Promise<Round> {
  const now = () => (io.now?.() ?? new Date()).toISOString();
  const sealed = fs.mkdtempSync(path.join(os.tmpdir(), "loom-round-"));
  const base = resolveCompanions(cfg).designer;
  const answers = await Promise.all(
    runs.map(async ({ seat, run: r }) => {
      const c: Companion = { ...companionOn({ ...base, role: CHARTER, statePacket: false, context: [], memory: false, cache: false }, r), run: r };
      try {
        const p = await prepare(run, cfg, new Ledger(cfg.ledgerPath), c, { name: c.name, question: seatQuestion(round.brief, round.direction, seat.asks) });
        const own = path.join(sealed, `${seat.n}`);
        fs.mkdirSync(own);
        const a = await execute(run, cfg, { ...p, file: path.join(own, `${p.id}.md`) }, Date.now, { ...deps, routing: io });
        return { seat, at: now(), answer: a.answer };
      } catch (e) {
        return { seat, at: now(), error: (e as Error).message };
      }
    }),
  );
  fs.rmSync(sealed, { recursive: true, force: true });
  const seats = round.seats.map((x) => {
    const a = answers.find((y) => y.seat.n === x.n);
    if (!a) return x;
    return a.error !== undefined ? { ...x, error: a.error.slice(0, 400) } : { ...x, sealedAt: a.at, sha256: createHash("sha256").update(a.answer!).digest("hex"), answer: a.answer };
  });
  const s = slotRouting(cfg, io)!;
  const proposals = seats.flatMap((x) => (x.answer ? parseProposals(x.n, x.answer) : []));
  const ideas = compareProposals(proposals, recordOf(cfg, laneState(s.d, s.lane)?.scope.failed ?? []));
  const done: Round = { ...round, seats, openedAt: now(), ideas, opportunities: [] };
  let n = readCampaign(cfg.stateDir).filter((r) => r.type === "opportunity").length;
  for (const i of ideas.filter((x) => !x.known)) {
    const id = `o${++n}`;
    done.opportunities!.push(id);
    appendCampaign(cfg.stateDir, { type: "opportunity", id, ts: done.openedAt!, level: i.level, text: i.title, ...gainOf(i.proposals), why: `round ${round.id}, ${i.by.length} of ${answers.length} models on their own: ${i.proposals[0].mechanism}`.slice(0, 600), refs: [roundFile(cfg.stateDir, round.id)] });
  }
  write(cfg.stateDir, done);
  // Nothing proposed is a result of the round. A proposal is not a finding: the lane says that, with its record.
  if (seats.filter((x) => x.answer).length && !ideas.length) laneState(s.d, s.lane, undefined, [{ id: `round-empty:${round.id}`, ts: done.openedAt!, kind: "round-empty", by: "harness", text: `round ${round.id} (${round.direction}) proposed nothing`, refs: [roundFile(cfg.stateDir, round.id)] }]);
  return done;
}

export function formatRound(r: Round, stateDir: string): string {
  const who = (n: number) => r.seats.find((s) => s.n === n)!;
  const fresh = r.ideas?.filter((i) => !i.known) ?? [];
  return [
    `Discovery round ${r.id} (${r.direction}): ${r.brief.question}`,
    ...r.seats.map((s) => `- seat ${s.n}, ${s.model} (${s.asks}): ${s.out ? `not asked: ${s.out}` : s.error ? `no answer: ${s.error}` : s.answer ? `${r.ideas?.filter((i) => i.by.includes(s.n)).length ?? 0} ideas` : "running"}`),
    ...(r.ideas
      ? [
          "",
          r.ideas.length ? `${r.ideas.length} distinct ideas, ${r.ideas.filter((i) => i.by.length > 1).length} reached by several on their own:` : "No proposals.",
          ...r.ideas.flatMap((i) => {
            const p = i.proposals[0];
            const o = i.known ? undefined : r.opportunities?.[fresh.indexOf(i)];
            return [`- ${o ? `${o} ` : ""}[L${i.level} ${LEVELS[i.level]}] ${i.title} (${i.by.map((n) => who(n).model).join(" and ")}; gain ${p.gain})${i.known ? `\n  on record: ${i.known}` : ""}`, `  ${p.mechanism}`, ...(i.related ? [`  tried on the same part: ${i.related}`] : []), ...(p.test ? [`  cheapest test: ${p.test}`] : [])];
          }),
          "",
          `All answers: ${roundFile(stateDir, r.id)}. None of this is evidence yet: agreement is not proof. Test the cheapest falsifier first, then record it: loom-pi routing evidence --kind finding --ref RECORD, or close ID --ref RECORD WHY.`,
        ]
      : []),
  ].join("\n");
}
