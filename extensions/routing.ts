/**
 * Routing in a lane's session (docs/routing.md "Lanes"), only when an execution preset is selected: the session is
 * charged to its budget while it runs and paused when that is spent (lib/routing/lanerun.ts), the agent is told when the
 * lane's state moved and what that state calls for, and loom_handoff gives it one bounded question to the model the
 * routing picks. Without a preset there is no tool and nothing here runs.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Companion, prepareRun, resolveCompanions, saveBrief } from "../lib/companion.ts";
import { HARNESS_ROOT, type LoomConfig, loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { sessionFile } from "../lib/host/launch.ts";
import { post } from "../lib/inbox.ts";
import { JobStore } from "../lib/jobs.ts";
import { Ledger } from "../lib/ledger.ts";
import { pauseRun } from "../lib/pause.ts";
import { type Handoff, formatHandoff, handoffErrors } from "../lib/routing/handoff.ts";
import { type LaneSession, chargeLane, transitionText } from "../lib/routing/lanerun.ts";
import { COVERAGE } from "../lib/routing/schema.ts";
import { RUN_ENV, SlotRefused, slotRouting } from "../lib/routing/slots.ts";
import { getTrace, traceEmit } from "../lib/shared.ts";

const text = (t: string, details: unknown = {}) => ({ content: [{ type: "text" as const, text: t }], details });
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

  const charge = async (final = false) => {
    if (!cfg || charging || (!final && Date.now() - lastMs < CHARGE_EVERY_MS)) return;
    charging = true;
    lastMs = Date.now();
    try {
      const c = await chargeLane(cfg, { id: process.env[RUN_ENV], session: sessionNow(), final }, { trace: getTrace() });
      if (!c || final) return;
      if (c.spent) {
        await pauseRun(cfg, { run: defaultRunner, store: new JobStore(path.join(cfg.stateDir, "jobs")) }, { reason: `routing budget spent: ${c.spent}. Everything is kept; loom-pi resume goes on once the budget in loom-distro.json (routing.budgets) has room` });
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
      if (active?.includes("loom_handoff")) (pi as any).setActiveTools(active.filter((n) => n !== "loom_handoff"));
      return;
    }
    piId = ctx.sessionManager?.getSessionId?.();
    lastMs = 0;
  });
  pi.on("turn_end", () => charge());
  pi.on("session_shutdown", () => charge(true));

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
      approach: Type.Optional(Type.String({ description: "The hypothesis family it is about; one that already failed needs `changed`" })),
      changed: Type.Optional(Type.String({ description: "What is materially different from the failed attempts" })),
      coverage: Type.Optional(Type.String({ description: "A: trusted verification covers the work; B: partly; C: not (default: the role's)" })),
      leverage: Type.Optional(Type.String({ description: "Why a strong model is worth it at once, e.g. performance-bound" })),
      escalate: Type.Optional(Type.Object({ reason: Type.String(), refs: Type.Array(Type.String(), { description: "The records behind it" }) })),
    }),
    async execute(_id, p: any) {
      if (!cfg) return text("no execution preset is selected here", { status: "refused" });
      const { role, approach, changed, coverage, leverage, escalate, ...sheet } = p;
      const s = slotRouting(cfg)!;
      const r = s.d.ctx.roles.roles[role];
      if (!r) return text(`no role ${role}; roles: ${Object.keys(s.d.ctx.roles.roles).join(", ")}`, { status: "refused" });
      if (r.kind === "pane") return text(`${role} is a pane's role: ask the overseer by mail`, { status: "refused" });
      if (coverage && !(COVERAGE as readonly string[]).includes(coverage)) return text(`coverage is ${COVERAGE.join(", ")}`, { status: "refused" });
      const bad = handoffErrors(sheet as Partial<Handoff>);
      if (bad.length) return text(`the sheet is not ready:\n- ${bad.join("\n- ")}`, { status: "refused" });
      const base: Companion = resolveCompanions(cfg)[RUNNER(!!r.review)];
      let prep;
      try {
        prep = await prepareRun(defaultRunner, cfg, base, { name: base.name, question: formatHandoff(sheet as Handoff) }, { ask: { role, ...(approach ? { approach } : {}), ...(changed ? { changed } : {}), ...(coverage ? { coverage } : {}), ...(leverage ? { leverage } : {}), ...(escalate ? { escalate } : {}) } }, { trace: getTrace() });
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
      new Ledger(cfg.ledgerPath).append({ kind: "consult", label: `${role}:${c.model}`, text: String(p.question).slice(0, 300), evidence: prep.file, verdict: "started" });
      return text(`${d.id}: ${d.role} on ${d.model} (${d.backend}, ${d.effort}${d.level ? `, escalation level ${d.level}` : ""}) is working on it in the background (job ${job}): ${d.reasons.join("; ")}. Its answer arrives as a message and is saved to ${prep.file}; do not poll.`, { job, decision: d.id, id: prep.id });
    },
  });
}
