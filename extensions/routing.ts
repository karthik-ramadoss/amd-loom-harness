/**
 * Routing in a lane's session (docs/routing.md "Lanes"), only when an execution preset is selected: the session is
 * charged to its budget while it runs and paused when that is spent (lib/routing/lanerun.ts), the agent is told when the
 * lane's state moved and what that state calls for, loom_handoff gives one bounded question to the model the routing
 * picks, and loom_round asks several models the same question separately. Without a preset there are no such tools and
 * nothing here runs.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { capabilities } from "../lib/capabilities.ts";
import { intentConstraint } from "../lib/campaignfile.ts";
import { type Companion, prepareRun, resolveCompanions, saveBrief } from "../lib/companion.ts";
import { HARNESS_ROOT, type LoomConfig, loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { sessionFile } from "../lib/host/launch.ts";
import { post } from "../lib/inbox.ts";
import { JobStore } from "../lib/jobs.ts";
import { Ledger } from "../lib/ledger.ts";
import { holdsWork, pauseRun } from "../lib/pause.ts";
import { DIRECTIONS } from "../lib/routing/adaptive.ts";
import { type Handoff, formatHandoff, handoffErrors } from "../lib/routing/handoff.ts";
import { type LaneSession, chargeLane, seenNow, transitionText } from "../lib/routing/lanerun.ts";
import { VERDICT_LINE, recordReview, reviewRefusal, trustedChanges } from "../lib/routing/review.ts";
import { openRound, startRound } from "../lib/routing/rounds.ts";
import { COVERAGE } from "../lib/routing/schema.ts";
import { OBJECTION_LINES, REVIEW_WHY, artifactOf } from "../lib/routing/selective.ts";
import { RUN_ENV, SlotRefused, slotRouting } from "../lib/routing/slots.ts";
import { getTrace, traceEmit } from "../lib/shared.ts";

const text = (t: string, details: unknown = {}) => ({ content: [{ type: "text" as const, text: t }], details });
const TOOLS = ["loom_handoff", "loom_round"];
/** Reading a session's use costs a file read: not after every turn. */
const CHARGE_EVERY_MS = 3 * 60_000;

/** The companion whose tools and time limit a role's question runs with: reading only, and its own charter for a review. */
const RUNNER = (review: boolean) => (review ? "reviewer" : "designer");

export default function (pi: ExtensionAPI) {
  // Companions and subagents are runs of their own, decided and charged by who started them.
  if (process.env.PI_SUBAGENT_DEPTH || process.env.PI_SUBAGENT_NAME) return;
  let cfg: LoomConfig | undefined;
  const ids = new Set<string>();
  let piId: string | undefined;
  let lastMs = 0;
  let charging = false;
  let seen: number | undefined;
  let warned = false;
  let timer: NodeJS.Timeout | undefined;

  const sessionNow = (): LaneSession | undefined => {
    if (!process.env.LOOM_HOSTED) {
      if (piId) ids.add(piId);
      return { cli: "pi", ids: [...ids] };
    }
    try {
      const s = JSON.parse(fs.readFileSync(sessionFile(cfg!.stateDir), "utf-8"));
      ids.add(s.id);
      return { cli: s.cli, ids: [...ids] };
    } catch {
      return undefined;
    }
  };

  const charge = async (o: { final?: boolean; now?: boolean } = {}) => {
    if (!cfg || charging) return;
    // A session that is new is written down at once: the next one would not know of it.
    const known = ids.size;
    const session = sessionNow();
    if (!o.final && !o.now && ids.size === known && Date.now() - lastMs < CHARGE_EVERY_MS) return;
    charging = true;
    lastMs = Date.now();
    try {
      const c = await chargeLane(cfg, { id: process.env[RUN_ENV], session, final: o.final, seen }, { trace: getTrace() });
      if (!c || o.final) return;
      seen = c.seen;
      if (c.nearly && !warned) {
        warned = true;
        post(cfg.stateDir, `Routing: most of what this session may use is spent (${c.nearly}). Hand over the open question that matters most while you can (loom_handoff, loom_round), and write down what would be lost: the lane pauses when the rest is spent.`, { from: "routing" });
      }
      if (c.spent) {
        if (!holdsWork(cfg.stateDir)) await pauseRun(cfg, { run: defaultRunner, store: new JobStore(path.join(cfg.stateDir, "jobs")) }, { reason: `routing budget spent: ${c.spent}. Everything is kept; loom-pi resume goes on once the budget in loom-distro.json (routing.budgets) has room, or after the operator's loom-pi routing override` });
        return;
      }
      const t = transitionText(c);
      if (t) post(cfg.stateDir, t, { from: "routing" });
    } catch (e) {
      traceEmit("routing-error", { what: "charge", error: String((e as Error)?.message ?? e).slice(0, 300) });
    } finally {
      charging = false;
    }
  };

  pi.on("session_start", (_e: any, ctx: any) => {
    cfg = loadConfig(ctx.cwd);
    let on = false;
    try {
      on = !!slotRouting(cfg);
    } catch (e) {
      ctx.ui?.notify?.(`routing is off in this session: ${(e as Error).message}`, "warning");
    }
    if (!on) {
      cfg = undefined;
      const active = (pi as any).getActiveTools?.() as string[] | undefined;
      if (active?.some((n) => TOOLS.includes(n))) (pi as any).setActiveTools(active.filter((n) => !TOOLS.includes(n)));
      return;
    }
    piId = ctx.sessionManager?.getSessionId?.();
    lastMs = 0;
    seen = seenNow(cfg.stateDir);
    // A turn can last for hours and a lane can wait for one: both are charged, and neither looks like a session that died.
    clearInterval(timer);
    timer = setInterval(() => void charge({ now: true }), CHARGE_EVERY_MS);
    timer.unref();
  });
  // A change to what trust rests on is reviewed by another model before it is measured (docs/routing.md "Review").
  pi.on("tool_call", async (event: any) => {
    if (!cfg || !["loom_try", "loom_submit"].includes(event.toolName)) return undefined;
    const commit = event.toolName === "loom_submit" ? event.input?.commit : undefined;
    let reason: string | undefined;
    try {
      reason = reviewRefusal(cfg.stateDir, await trustedChanges(cfg, new Git(defaultRunner, commit ? cfg.submit.repo : cfg.workspace), commit));
    } catch (e) {
      reason = `whether trusted files changed (routing.review.paths) can't be told${commit ? ` for commit ${commit}` : ""}: ${(e as Error).message}`;
    }
    return reason ? { block: true, reason } : undefined;
  });
  pi.on("turn_end", () => charge());
  // Another session in the same lane (/new, /resume, /fork) or a reload goes on with the run.
  pi.on("session_shutdown", (e: any) => {
    clearInterval(timer);
    return charge(["new", "resume", "fork", "reload"].includes(e?.reason) ? { now: true } : { final: true });
  });

  const list = (d: string) => Type.Optional(Type.Array(Type.String(), { description: d }));
  pi.registerTool({
    name: "loom_handoff",
    label: "Handoff",
    description:
      "Hand one bounded, unresolved question to the model this lane's routing picks for a role (a stronger one when the lane's state or an escalation calls for it, a reviewer that is not the author's model for a review role). Give the sheet, not a transcript: it is refused when a part is missing or too long. The model reads files itself and changes none. Runs in the background; its answer arrives as a message. Refused, with the reason, when the budget, a limit or the lane's state does not allow it.",
    promptGuidelines: [
      "Use loom_handoff when the evidence says the question is beyond routine work (distinct approaches failed the same way, a measurement contradicts the model or a proven bound, a new mechanism or an independent review is needed); set escalate with the reason and the record ids. Do bounded work yourself or with loom_implement.",
      "After a handoff answer, check it against a record (a trial, a measurement, a proof), then note what it came to: loom-pi routing outcome ID --result useful|not-useful --ref REF. If it leaves bounded work, loom-pi routing handback sends the rest to the cheaper model.",
    ],
    parameters: Type.Object({
      role: Type.String({ description: "The role to ask, e.g. mechanism-discovery, independent-research, bound-derivation, correctness-investigation, scientific-review, assumption-review (loom-pi routing roles lists them)" }),
      objective: Type.String({ description: "What the work is for, in one sentence" }),
      question: Type.String({ description: "The one unresolved question" }),
      deliverable: Type.String({ description: "What to give back" }),
      stop: Type.Array(Type.String(), { description: "When to stop without an answer" }),
      constraints: list("What must not change"),
      facts: Type.Optional(Type.Array(Type.Object({ text: Type.String(), ref: Type.String({ description: "The record that verifies it: trial, file:line, artifact" }) }), { description: "Verified facts" })),
      hypothesis: Type.Optional(Type.String()),
      sources: list("Files and lines, commits, documents to read"),
      attempts: Type.Optional(Type.Array(Type.Object({ what: Type.String(), outcome: Type.String(), ref: Type.Optional(Type.String()) }))),
      measurements: list("Numbers with their uncertainty"),
      failureClass: Type.Optional(Type.String()),
      remaining: list("What is still open"),
      kind: Type.Optional(Type.String({ description: `What kind of work it is, when a command may answer it: ${[...new Set(capabilities().flatMap((c) => c.kinds))].join(", ")}. You are then told the command, and no model runs` })),
      approach: Type.Optional(Type.String({ description: "The hypothesis family it is about; one that already failed needs `changed`" })),
      changed: Type.Optional(Type.String({ description: "What is materially different from the failed attempts" })),
      coverage: Type.Optional(Type.String({ description: "A: trusted verification covers the work; B: partly; C: not (default: the role's)" })),
      leverage: Type.Optional(Type.String({ description: "Why a strong model is worth it at once, e.g. performance-bound" })),
      review: Type.Optional(
        Type.Object(
          {
            why: Type.String({ description: Object.entries(REVIEW_WHY).map(([k, v]) => `${k}: ${v.means}`).join("; ") }),
            checks: Type.Array(Type.String(), { description: "What was checked without a model and passed: trials, tests, reports, proofs" }),
            answers: Type.Optional(Type.String({ description: "The decision id of the review whose objection is to be examined" })),
          },
          { description: "For a review role when nothing requires the review. A routine candidate that passes its checks needs none; the same bytes are reviewed once" },
        ),
      ),
      escalate: Type.Optional(Type.Object({ reason: Type.String(), refs: Type.Array(Type.String(), { description: "The records behind it" }) })),
    }),
    async execute(_id, p: any) {
      if (!cfg) return text("no execution preset is selected here", { status: "refused" });
      const { role, kind, approach, changed, coverage, leverage, escalate, review: why, ...sheet } = p;
      const s = slotRouting(cfg)!;
      const r = s.d.ctx.roles.roles[role];
      if (!r) return text(`no role ${role}; roles: ${Object.keys(s.d.ctx.roles.roles).join(", ")}`, { status: "refused" });
      if (r.kind === "pane") return text(`${role} is a pane's role: ask the overseer by mail`, { status: "refused" });
      if (coverage && !(COVERAGE as readonly string[]).includes(coverage)) return text(`coverage is ${COVERAGE.join(", ")}`, { status: "refused" });
      // Whether something requires it is what the files say, not who asks.
      const trusted = r.review ? (await trustedChanges(cfg, new Git(defaultRunner, cfg.workspace))).filter((t) => sheet.sources?.some((x: string) => x.includes(t.file))) : [];
      const artifact = r.review ? artifactOf(cfg.workspace, sheet.sources ?? []) : undefined;
      const review = r.review ? { ...(why ? { why: why.why, checks: why.checks, ...(why.answers ? { answers: why.answers } : {}) } : {}), ...(trusted.length ? { required: true } : {}), ...(artifact ? { artifact } : {}) } : undefined;
      const limited = (s.d.ctx.adaptive?.preset ?? s.d.ctx.preset).review?.optional && !trusted.length;
      if (r.review && sheet.deliverable) sheet.deliverable = `${sheet.deliverable}. ${limited ? `${OBJECTION_LINES} ` : ""}${VERDICT_LINE}`;
      const bad = handoffErrors(sheet as Partial<Handoff>);
      if (bad.length) return text(`the sheet is not ready:\n- ${bad.join("\n- ")}`, { status: "refused" });
      // What the project is to be made fast for goes along; a review judges evidence, not wishes.
      const wanted = r.review ? undefined : intentConstraint(cfg, new Date());
      if (wanted) sheet.constraints = [...(sheet.constraints ?? []), wanted];
      // The routing decides this run, so a command of the workspace's own in the runner's place is not it.
      const runner = RUNNER(!!r.review);
      const { [runner]: own, ...others } = cfg.companions;
      const base: Companion = resolveCompanions(own?.kind === "command" ? { ...cfg, companions: others } : cfg)[runner];
      let prep;
      try {
        prep = await prepareRun(defaultRunner, cfg, base, { name: base.name, question: formatHandoff(sheet as Handoff) }, { ask: { role, ...(kind ? { kind } : {}), ...(approach ? { approach } : {}), ...(changed ? { changed } : {}), ...(coverage ? { coverage } : {}), ...(leverage ? { leverage } : {}), ...(escalate ? { escalate } : {}), ...(review ? { review } : {}) } }, { trace: getTrace() });
      } catch (e) {
        if (e instanceof SlotRefused) return text(e.message, { status: "refused", decision: e.decision.id });
        throw e;
      }
      if (prep.cached !== undefined) return text(`(the same sheet was answered before)\n\n${prep.cached}`);
      saveBrief(prep);
      const c = prep.companion;
      const d = c.run!.decision;
      const req = path.join(cfg.stateDir, "companion", `${prep.id}.req.json`);
      fs.writeFileSync(req, JSON.stringify({ workspace: cfg.workspace, name: c.name, id: prep.id, companion: c }));
      const job = `companion-${role.slice(0, 20)}-${prep.id.slice(0, 6)}`;
      new JobStore(path.join(cfg.stateDir, "jobs")).start({ name: job, cmd: `node --disable-warning=ExperimentalWarning "${HARNESS_ROOT}/scripts/companion-run.mjs" "${req}"`, cwd: cfg.workspace });
      if (r.review) recordReview(cfg.stateDir, { ts: new Date().toISOString(), decision: d.id, model: d.model!, answer: prep.file, files: trusted, ...(d.review?.tier ? { optional: true } : {}) });
      new Ledger(cfg.ledgerPath).append({ kind: "consult", label: `${role}:${c.model}`, text: String(p.question).slice(0, 300), evidence: prep.file, run: d.id, verdict: "started" });
      return text(`${d.id}: ${d.role} on ${d.model} (${d.backend}, ${d.effort}${d.level ? `, escalation level ${d.level}` : ""}) is working on it in the background (job ${job}): ${d.reasons.join("; ")}. Its answer arrives as a message and is saved to ${prep.file}; do not poll.`, { job, decision: d.id, id: prep.id });
    },
  });

  pi.registerTool({
    name: "loom_round",
    label: "Discovery round",
    description:
      "An independent discovery round: several different models get the same question and facts separately, each from another angle (first principles, hardware, prior work, other designs), and none sees another's answer. Their proposals are opened together and compared: which several reached alone, which one only, what the records already have. New ones become open opportunities. Give facts only: a hypothesis, failed attempts or a favourite would make it one answer. Background; the comparison arrives as a message.",
    promptGuidelines: [
      "Use loom_round when the lane is in discover, when a level of the search is used up, or when what limits it is an assumption nobody has questioned; loom_handoff is for one question to one model. Agreement between models is not evidence: test the cheapest falsifier of a proposal before building it.",
    ],
    parameters: Type.Object({
      objective: Type.String({ description: "What should become faster, in one sentence" }),
      question: Type.String({ description: "The question, without a hint at the answer you expect" }),
      direction: Type.Optional(Type.String({ description: "mechanism, bound or assumptions (default: what the lane's state asks for)" })),
      constraints: list("What must not change"),
      facts: Type.Optional(Type.Array(Type.Object({ text: Type.String(), ref: Type.String() }), { description: "Verified facts, each with its record" })),
      measurements: list("Numbers with their uncertainty"),
      sources: list("Files and lines, profiles, documents to read"),
    }),
    async execute(_id, p: any) {
      if (!cfg) return text("no execution preset is selected here", { status: "refused" });
      const { direction, ...brief } = p;
      if (direction && !(DIRECTIONS as readonly string[]).includes(direction)) return text(`direction is ${DIRECTIONS.join(", ")}`, { status: "refused" });
      try {
        const { round, runs } = openRound(cfg, brief, { direction }, { trace: getTrace() });
        const job = startRound(cfg, round, runs);
        return text(`Round ${round.id} (${round.direction}) asks ${runs.map((r) => `${r.seat.model} (${r.seat.asks})`).join(", ")}${round.seats.some((x) => x.out) ? `; not asked: ${round.seats.filter((x) => x.out).map((x) => `${x.model} (${x.out})`).join("; ")}` : ""}. The comparison arrives as a message (job ${job}); do not poll, and do not read the answers of one before the others are in.`, { job, round: round.id });
      } catch (e) {
        return text((e as Error).message, { status: "refused" });
      }
    },
  });
}
