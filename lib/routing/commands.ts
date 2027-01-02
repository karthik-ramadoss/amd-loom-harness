/**
 * `loom-pi routing ...` beyond explain and roles, and `loom-pi stats --group-by|--economics` (docs/routing.md): where
 * the lane stands, what was decided and why, a replay, and the records an operator or an agent adds. Only `decide`
 * reserves a budget; nothing here starts a model.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { priceTable } from "../cost.ts";
import { Ledger } from "../ledger.ts";
import { type Evidence, type EvidenceKind, EVIDENCE_KINDS, LEVELS, type Level, handback, handbackEvidence } from "./adaptive.ts";
import { type Basis, type Bound, type Ceiling, type Region, basisText, boundErrors, fromMs, toMs } from "./bounds.ts";
import { entries, readRows, remaining, routingDir } from "./budget.ts";
import { appendCampaign, openOpportunities, readCampaign } from "./campaign.ts";
import { type Decision, budgetPolicy } from "./decide.ts";
import { type Group, GROUPS, formatDecision, formatEconomics, formatGroups, formatHistory, formatReview, formatSimulation, formatStatus, groupStats, nextSteps, simulate } from "./report.ts";
import { giveOverride, lastLaneRun } from "./lanerun.ts";
import type { RoutingContext } from "./resolve.ts";
import { formatTrace } from "./findings.ts";
import { prove } from "./proof.ts";
import { admitFiles, unsupportedObjection } from "./review.ts";
import { REVIEW_WHY } from "./selective.ts";
import { formatRound, readRounds } from "./rounds.ts";
import { type RunDeps, cancel, finish, laneState, preview, prices, route } from "./run.ts";
import { type Result, type StoreRow, pastRuns, readDecisionRows, readEvidence, readScopes } from "./store.ts";

export interface CommandIo {
  ctx: RoutingContext;
  stateDir: string;
  /** The lane's name: its workspace's (lib/lockroot.ts workspaceTag). */
  lane: string;
  project?: string;
  budgetDir?: string;
  piPrices?: RunDeps["piPrices"];
  trace?: RunDeps["trace"];
  now?: () => Date;
  /** harness: a command the harness itself runs; else who types it. An agent's evidence needs refs. */
  by?: "agent" | "user";
  out: (s: string) => void;
  /** The SDK and machine the lane works with (lib/routing/slots.ts worldOf). */
  world?: string;
  /** The same routing under another preference or preset, for a replay. */
  other?: (o: { preset?: string; preference?: string }) => RoutingContext;
}

export const COMMANDS = ["status", "review", "next", "history", "show", "simulate", "decide", "outcome", "cancel", "evidence", "handback", "pause", "resume", "admit", "bound", "revise", "reference", "opportunity", "close", "rounds", "trace", "override"] as const;

export const USAGE = `usage: loom-pi routing status | review | next [--family F] [--json]
       loom-pi routing history [--limit N] | show ID | simulate [--preference P] [--preset NAME] [--json]
       loom-pi routing decide --role ROLE|--slot SLOT --task TEXT [--kind KIND] [--approach A [--changed TEXT]] [--leverage L]
                       [--escalate REASON --ref R...] [--parent ID] [--author MODEL] [--gpu-min N] [--experiments N] [--dry-run]
                       [--required | --why ${Object.keys(REVIEW_WHY).join("|")} --checked REF... [--artifact ID] [--answers REVIEW]]  (a review role)
       loom-pi routing outcome ID --result useful|not-useful|failed [--what KIND] [--ref R...] [TEXT] | cancel ID REASON
       loom-pi routing evidence --kind KIND --ref R... [--level 0-4] [--approach A] [--cause C [--until T]] [--model M] [--run ID] [--to S] [TEXT]
       loom-pi routing handback [--resolved T] --artifact REF [--bounded T] [--criteria T] [--tool KIND] [--model M]
       loom-pi routing pause REASON | resume [REASON]
       loom-pi routing override [REASON] | override --off    let the lane's current run go past its budgets (yours, not an agent's)
       loom-pi routing bound ID --metric M --at VALUE --basis B --ceiling C --assume TEXT... --ref R... [--region R --name N]
       loom-pi routing bound ID --basis proven --graph MODEL --recording TABLE [--limits F] --part DEVICE:GROUP --target PCT --metric M --at RECORDED
       loom-pi routing admit FILE... WHY      your own review of changed trusted files, when no other model can
       loom-pi routing revise BOUND_ID --assume TEXT --ref R... WHY
       loom-pi routing reference NAME METRIC=VALUE... --ref R
       loom-pi routing opportunity --level 0-4 [--gain PCT] [--why T] TEXT | close ID --ref R... WHY | close --level L --assume T... --ref R... REGION: WHY
       loom-pi routing rounds [ID]    discovery rounds (an agent starts one with loom_round): who answered and what they proposed
       loom-pi routing trace          what each specialist cost, what it found, what was decided and what was measured
       loom-pi routing demo [campaign|cheap|frontier-first|rejected|partial|budget|lanes]   made-up campaigns, no model or GPU
       every command takes --lane NAME|DIR: another lane than this folder's
       evidence kinds: ${EVIDENCE_KINDS.join(", ")}`;

type Opts = Record<string, any> & { _: string[] };

const one = (o: Opts, k: string): string | undefined => o[k]?.[0];
const num = (o: Opts, k: string): number | undefined => {
  const v = one(o, k);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${k} ${v}: not a number`);
  return n;
};
const level = (o: Opts): Level | undefined => {
  const n = num(o, "--level");
  if (n !== undefined && !LEVELS[n]) throw new Error(`--level is 0 to ${LEVELS.length - 1}: ${LEVELS.join(", ")}`);
  return n as Level | undefined;
};

/** One routing command on a lane. Returns the exit code: 3 for a refused decision. */
export function routingCommand(sub: string, o: Opts, io: CommandIo): number {
  const now = io.now ?? (() => new Date());
  const ts = now().toISOString();
  const d: RunDeps = { ctx: io.ctx, stateDir: io.stateDir, budgetDir: io.budgetDir, piPrices: io.piPrices ?? priceTable(), trace: io.trace, now: io.now, world: io.world };
  const family = one(o, "--family");
  const text = o._.join(" ").trim();
  const by = io.by ?? "user";
  const owner = { assignment: "", lane: io.lane, ...(family ? { hypothesis: `${io.lane}/${family}` } : {}), ...(io.ctx.runtime.campaign ?? io.ctx.project.campaign ? { campaign: io.ctx.runtime.campaign ?? io.ctx.project.campaign } : {}), ...(io.project ? { project: io.project } : {}) };
  const all = () => entries(readRows(io.budgetDir ?? routingDir()), now());
  const left = () => remaining(all(), owner, budgetPolicy(io.ctx).limits, now());
  const rows = () => readDecisionRows(io.stateDir);
  const decisions = () => rows().flatMap((r) => (r.type === "decision" ? [r as Decision] : []));
  const find = (id: string | undefined): Decision => {
    const hit = decisions().findLast((x) => x.id === id);
    if (!hit) throw new Error(`no decision ${id ?? ""} in this lane (loom-pi routing history)`);
    return hit;
  };
  const give = (e: Omit<Evidence, "id" | "ts" | "by">): number => {
    const r = laneState(d, io.lane, family, [{ id: `given:${ts}:${e.kind}`, ts, by, ...e }]);
    if (!r) throw new Error(`evidence moves the states of an adaptive preset; ${io.ctx.preset.name} is static`);
    for (const x of r.refused) throw new Error(x.why);
    for (const t of r.transitions) io.out(`${r.scope.key}: ${t.from} -> ${t.to}: ${t.reason}`);
    for (const h of r.held) io.out(`held back: ${h.to}: ${h.why}`);
    if (!r.transitions.length) io.out(`${r.scope.key}: recorded; still ${r.scope.state}`);
    return 0;
  };

  /** An agent closes nothing on a name that leads nowhere. */
  const mustExist = (refs: string[] | undefined): void => {
    const missing = by === "agent" ? (refs ?? []).filter((r) => !refExists(io.stateDir, r, rows())) : [];
    if (missing.length) throw new Error(`no such record or file: ${missing.join(", ")}. Closing something needs what shows it: a trial's label or id, a decision, a bound, an opportunity, a round, or a file of this workspace`);
  };

  switch (sub) {
    case "status": {
      const s = laneState(d, io.lane, family)?.scope;
      if (o["--json"]) io.out(JSON.stringify({ scopes: readScopes(io.stateDir), remaining: left() }, null, 2));
      else io.out(formatStatus(io.ctx, s ? readScopes(io.stateDir) : [], rows(), left()));
      return 0;
    }
    case "review":
      io.out(formatReview(io.ctx, io.stateDir, laneState(d, io.lane, family)?.scope, left()));
      return 0;
    case "next": {
      const s = laneState(d, io.lane, family)?.scope;
      io.out(nextSteps(s, false, openOpportunities(readCampaign(io.stateDir)).length).join("\n"));
      return 0;
    }
    case "history":
      io.out(o["--json"] ? JSON.stringify(rows(), null, 2) : formatHistory(rows(), num(o, "--limit") ?? 50));
      return 0;
    case "show": {
      const hit = find(o._[0]);
      io.out(formatDecision(hit, pastRuns(rows()).find((p) => p.id === hit.id)?.outcome));
      return 0;
    }
    case "simulate": {
      const sel = { preset: one(o, "--sim-preset"), preference: one(o, "--sim-preference") };
      const ctx = (sel.preset || sel.preference) && io.other ? io.other(sel) : io.ctx;
      const rs = simulate({ ctx, prices: prices({ ...d, ctx }), rows: rows(), evidence: readEvidence(io.stateDir) });
      io.out(o["--json"] ? JSON.stringify(rs.map((r) => ({ id: r.was.id, same: r.same, was: { action: r.was.action, model: r.was.model }, now: { action: r.now.action, model: r.now.model, policy: r.now.policy, reasons: r.now.reasons } })), null, 2) : formatSimulation(rs, `${(ctx.adaptive?.preset ?? ctx.preset).name}${ctx.adaptive ? `, preference ${ctx.adaptive.preference}` : ""}`));
      return 0;
    }
    case "decide": {
      const task = one(o, "--task") ?? text;
      if (!task || (!io.ctx.runtime.role && !one(o, "--slot"))) throw new Error(USAGE);
      if (o["--required"] && by === "agent") throw new Error("whether a review is required is not the asker's to say");
      const review = { ...(o["--required"] ? { required: true } : {}), ...(one(o, "--why") ? { why: one(o, "--why") } : {}), ...(o["--checked"] ? { checks: o["--checked"] } : {}), ...(one(o, "--answers") ? { answers: one(o, "--answers") } : {}), ...(one(o, "--artifact") ? { artifact: one(o, "--artifact") } : {}) };
      const needs = { gpuMinutes: num(o, "--gpu-min"), experiments: num(o, "--experiments"), wallMinutes: num(o, "--wall-min") };
      const x = (o["--dry-run"] ? preview : route)(d, {
        lane: io.lane,
        task,
        ...(family ? { family } : {}),
        ...(io.project ? { project: io.project } : {}),
        ...(io.ctx.runtime.role ? { role: io.ctx.runtime.role } : {}),
        ...(one(o, "--slot") ? { slot: one(o, "--slot") } : {}),
        ...(io.ctx.runtime.coverage ? { coverage: io.ctx.runtime.coverage } : {}),
        ...(one(o, "--kind") ? { kind: one(o, "--kind") } : {}),
        ...(one(o, "--approach") ? { approach: one(o, "--approach") } : {}),
        ...(one(o, "--changed") ? { changed: one(o, "--changed") } : {}),
        ...(one(o, "--leverage") ? { leverage: one(o, "--leverage") } : {}),
        ...(one(o, "--escalate") !== undefined ? { escalate: { reason: one(o, "--escalate")!, refs: o["--ref"] ?? [] } } : {}),
        ...(one(o, "--parent") ? { parent: one(o, "--parent") } : {}),
        ...(o["--override-budget"] ? { override: { run: "this decision" } } : {}),
        ...(one(o, "--author") ? { author: one(o, "--author") } : {}),
        ...(Object.keys(review).length ? { review } : {}),
        ...(Object.values(needs).some((v) => v !== undefined) ? { needs: Object.fromEntries(Object.entries(needs).filter(([, v]) => v !== undefined)) } : {}),
      });
      io.out(o["--json"] ? JSON.stringify(x, null, 2) : formatDecision(x));
      return x.action === "refuse" ? 3 : 0;
    }
    case "outcome": {
      const [id, ...words] = o._;
      const result = one(o, "--result") as Result | undefined;
      if (!result || !["useful", "not-useful", "failed", "unknown"].includes(result)) throw new Error("--result is useful, not-useful, failed or unknown");
      if (result === "useful" && !o["--ref"]?.length) throw new Error("useful: give --ref, the record that confirms it (a trial, a proof, a measurement)");
      const hit = find(id);
      const was = pastRuns(rows()).find((p) => p.id === id)?.outcome;
      finish(d, hit, { ...(was?.tokens ? { requests: [was.tokens] } : {}), ...(typeof was?.usd === "number" ? { cost: { usd: was.usd, kind: was.costKind ?? "estimated" } } : {}), ...(was?.wallMinutes !== undefined ? { wallMinutes: was.wallMinutes } : {}), gpuMinutes: num(o, "--gpu-min") ?? was?.gpuMinutes, experiments: num(o, "--experiments") ?? was?.experiments, result, kind: one(o, "--what"), text: words.join(" "), refs: o["--ref"] });
      io.out(`${id}: ${result}`);
      return 0;
    }
    case "cancel": {
      const [id, ...words] = o._;
      cancel(d, find(id), words.join(" ") || "cancelled");
      io.out(`${id}: its reservation is given back`);
      return 0;
    }
    case "evidence": {
      const kind = one(o, "--kind") as EvidenceKind | undefined;
      if (!kind || !(EVIDENCE_KINDS as readonly string[]).includes(kind)) throw new Error(USAGE);
      const flag = (k: string) => (o[k] ? true : undefined);
      if (["saturated", "exhausted", "region-exhausted"].includes(kind)) mustExist(o["--ref"]);
      const open = kind === "objection" && by === "agent" ? unsupportedObjection(io.stateDir, [...(o["--ref"] ?? []), ...(o["--run"] ?? [])]) : undefined;
      if (open) throw new Error(open);
      const facts = { established: flag("--established"), criteria: flag("--has-criteria"), bounded: flag("--is-bounded"), openEnded: flag("--open-ended"), beyondKnown: flag("--beyond-known"), plan: flag("--plan") };
      return give({ kind, ...(text ? { text } : {}), refs: o["--ref"], approach: one(o, "--approach"), cause: one(o, "--cause") ?? (kind === "paused" || kind === "blocked" ? text || undefined : undefined), until: one(o, "--until"), run: one(o, "--run"), level: level(o), model: one(o, "--model"), to: one(o, "--to") as "investigate" | "discover" | undefined, predicted: o["--predicted"] ? Number(one(o, "--predicted")) : undefined, measured: o["--measured"] ? Number(one(o, "--measured")) : undefined, sigma: num(o, "--sigma"), ...Object.fromEntries(Object.entries(facts).filter(([, v]) => v)) });
    }
    case "handback": {
      const h = { resolved: one(o, "--resolved"), artifact: one(o, "--artifact"), bounded: one(o, "--bounded"), criteria: one(o, "--criteria"), tool: one(o, "--tool") };
      const s = laneState(d, io.lane, family)?.scope;
      if (!s) throw new Error("a handback is for an adaptive preset's lanes");
      const r = handback(h);
      io.out(`${r.next === "tool" ? `the rest goes to ${h.tool}` : r.next === "cheaper" ? "the rest goes to the cheaper model" : "the same model goes on"}: ${r.why}`);
      const e = handbackEvidence(s.state, h, { id: `handback:${ts}`, ts, model: one(o, "--model") });
      if (e && one(o, "--run")) e.run = one(o, "--run");
      if (!e) return r.next === "same" ? 3 : 0;
      const { id: _i, ts: _t, by: _b, ...rest } = e;
      return give(rest);
    }
    case "pause":
    case "resume":
      // An agent without ideas has not finished: it records a level as used up, and the search goes to another.
      if (by === "agent") throw new Error(`${sub} is the operator's; an agent records what it found (loom-pi routing evidence, handback, opportunity) and goes on with loom-pi routing next`);
      if (sub === "resume") return give({ kind: "resumed", text: text || "resumed by the operator" });
      if (!text) throw new Error("usage: loom-pi routing pause REASON");
      return give({ kind: "paused", cause: text, text });
    case "override": {
      if (by === "agent") throw new Error("a budget is the operator's to override; an agent hands off what it has, or asks");
      const run = lastLaneRun(rows());
      if (!run) throw new Error("this lane has no run under a preset yet: start one with --override-budget");
      giveOverride({ stateDir: io.stateDir }, { id: run.id, reason: text || undefined, off: !!o["--off"] }, { now: io.now });
      io.out(o["--off"] ? `${run.id}: its budgets hold again` : `${run.id} (${run.role} on ${run.model}) and what it starts go past their budgets until it ends; the use is still counted. If the harness paused the lane for its budget: loom-pi resume`);
      return 0;
    }
    case "admit": {
      if (by === "agent") throw new Error("admit is the operator's own review; an agent asks another model for one (loom_handoff, a review role)");
      const last = o._.length > 1 ? o._.at(-1)! : "";
      if (!/\s/.test(last)) throw new Error('usage: loom-pi routing admit FILE... "WHY, in a sentence"');
      const files = admitFiles({ stateDir: io.stateDir, workspace: path.dirname(io.stateDir), routing: io.ctx.project }, o._.slice(0, -1), last, now());
      io.out(`reviewed by the operator, as they are now: ${files.map((f) => `${f.file} (${f.kind})`).join(", ")}. Any later edit asks again`);
      return 0;
    }
    case "bound": {
      const s = io.ctx.project.subject;
      const at = num(o, "--at");
      const metric = one(o, "--metric") ?? "";
      if (one(o, "--basis") === "proven") {
        // Its value, scope and assumptions are the certificate's, whatever else was typed.
        const need = { "--graph": one(o, "--graph"), "--recording": one(o, "--recording"), "--part": one(o, "--part"), "--target": num(o, "--target"), "--at": at };
        const gone = Object.entries(need).filter(([, v]) => v === undefined).map(([k]) => k);
        if (!o._[0] || gone.length) throw new Error(`a proven bound is checked here: loom-pi routing bound ID --basis proven --graph MODEL --recording TABLE [--limits FILE] --part DEVICE:GROUP --target PERCENT --metric M --at VALUE_OF_THE_RECORDED_RUN${gone.length ? ` (missing: ${gone.join(", ")})` : ""}. Without a proof: --basis extrapolation`);
        const dir = path.dirname(io.stateDir);
        const at2 = (f: string) => path.resolve(dir, f);
        const p = prove({ model: at2(need["--graph"]!), recording: at2(need["--recording"]!), ...(one(o, "--limits") ? { limits: at2(one(o, "--limits")!) } : {}), part: need["--part"]!, targetPct: need["--target"]!, ts });
        const b: Bound = {
          id: o._[0],
          ts,
          subject: { metric, workload: one(o, "--workload") ?? s?.workload ?? "", hardware: one(o, "--hardware") ?? s?.hardware ?? "", semantics: one(o, "--semantics") ?? s?.semantics ?? "", ...(p.wholeProgram ? { region: "program", name: one(o, "--name") ?? s?.name ?? "" } : { region: "region", name: need["--part"]! }) },
          ceiling: (one(o, "--ceiling") as Ceiling) ?? "dataflow",
          basis: "proven",
          ms: (toMs(metric, at!) * p.proof.leastNs) / p.proof.todayNs,
          assumptions: p.assumptions,
          refs: [...new Set([...p.proof.files.map((f) => f.path), ...(o["--ref"] ?? [])])],
          proof: p.proof,
        };
        const bad = boundErrors(b);
        if (bad.length) throw new Error(`bound: ${bad.join("; ")}`);
        appendCampaign(io.stateDir, { type: "bound", ...b });
        io.out(`${b.id}: proved: ${p.wholeProgram ? "the program" : `${need["--part"]} alone`} gives at most ${metric} ${fromMs(metric, b.ms).toPrecision(4)} (${at} recorded), while ${b.assumptions.map((a) => a.text).join("; ")}`);
        return 0;
      }
      const b: Bound = {
        id: o._[0] ?? "",
        ts,
        subject: { metric, workload: one(o, "--workload") ?? s?.workload ?? "", hardware: one(o, "--hardware") ?? s?.hardware ?? "", semantics: one(o, "--semantics") ?? s?.semantics ?? "", region: (one(o, "--region") ?? "program") as Region, name: one(o, "--name") ?? s?.name ?? "" },
        ceiling: one(o, "--ceiling") as Ceiling,
        basis: one(o, "--basis") as Basis,
        ms: at ? toMs(metric, at) : 0,
        assumptions: (o["--assume"] ?? []).map((t: string) => ({ text: t, holds: true })),
        refs: o["--ref"] ?? [],
      };
      const bad = [...(b.id ? [] : ["an id: missing"]), ...boundErrors(b)];
      if (bad.length) throw new Error(`bound: ${bad.join("; ")}`);
      appendCampaign(io.stateDir, { type: "bound", ...b });
      io.out(`${b.id}: ${b.ceiling} (${basisText(b)}), ${metric} at most ${at}, while ${b.assumptions.map((a) => a.text).join(" and ")}`);
      return 0;
    }
    case "revise": {
      const [id, ...why] = o._;
      if (!readCampaign(io.stateDir).some((r) => r.type === "bound" && r.id === id)) throw new Error(`no bound ${id}`);
      if (!why.length || !o["--ref"]?.length) throw new Error("usage: loom-pi routing revise BOUND_ID --assume TEXT --ref R... WHY");
      appendCampaign(io.stateDir, { type: "bound-revised", id, ts, why: why.join(" "), ...(one(o, "--assume") ? { assumption: one(o, "--assume") } : {}), refs: o["--ref"] });
      io.out(`${id}: no longer holds: ${why.join(" ")}`);
      return 0;
    }
    case "reference": {
      const [name, ...kv] = o._;
      const metrics = Object.fromEntries(kv.map((x) => x.split("=")).map(([k, v]) => [k, Number(v)]));
      if (!name || !kv.length || Object.values(metrics).some((v) => !(v > 0))) throw new Error("usage: loom-pi routing reference NAME METRIC=VALUE... --ref R");
      if (!o["--ref"]?.length) throw new Error("reference: give --ref, where the numbers were measured");
      appendCampaign(io.stateDir, { type: "reference", name, ts, metrics, ref: o["--ref"][0] });
      io.out(`${name}: ${kv.join(", ")} (a checkpoint to compare with)`);
      return 0;
    }
    case "rounds": {
      const all = readRounds(io.stateDir);
      const pick = o._[0] ? all.filter((r) => r.id === o._[0]) : all.slice(-5);
      if (o._[0] && !pick.length) throw new Error(`no round ${o._[0]} (${all.map((r) => r.id).join(", ") || "none yet"})`);
      io.out(o["--json"] ? JSON.stringify(pick, null, 2) : pick.length ? pick.map((r) => (o._[0] ? formatRound(r, io.stateDir) : `${r.id}  ${r.ts.slice(0, 16)}  ${r.direction.padEnd(11)}  ${r.ideas ? `${r.ideas.length} ideas from ${r.seats.filter((x) => x.answer).length} models` : "running"}  ${r.brief.question.slice(0, 90)}`)).join("\n") : "no discovery round yet");
      return 0;
    }
    case "trace":
      io.out(formatTrace(io.stateDir, d.ledgerFile));
      return 0;
    case "opportunity": {
      const l = level(o);
      if (l === undefined || !text) throw new Error("usage: loom-pi routing opportunity --level 0-4 [--why T] TEXT");
      const id = `o${readCampaign(io.stateDir).filter((r) => r.type === "opportunity").length + 1}`;
      appendCampaign(io.stateDir, { type: "opportunity", id, ts, level: l, text, ...(num(o, "--gain") !== undefined ? { gainPct: num(o, "--gain") } : {}), ...(one(o, "--why") ? { why: one(o, "--why") } : {}), ...(o["--ref"] ? { refs: o["--ref"] } : {}) });
      io.out(`${id}: ${LEVELS[l]}: ${text}`);
      return 0;
    }
    case "close": {
      if (!o["--ref"]?.length) throw new Error("close: give --ref, the evidence; running out of ideas is not one");
      mustExist(o["--ref"]);
      const l = level(o);
      if (l === undefined) {
        const [id, ...why] = o._;
        if (!openOpportunities(readCampaign(io.stateDir)).some((x) => x.id === id)) throw new Error(`no open opportunity ${id}`);
        if (!why.length) throw new Error("close: say why");
        appendCampaign(io.stateDir, { type: "opportunity-closed", id, ts, why: why.join(" "), refs: o["--ref"] });
        io.out(`${id}: closed: ${why.join(" ")}`);
        return 0;
      }
      const [region, ...why] = text.split(":");
      if (!why.length || !o["--assume"]?.length) throw new Error("close --level L --assume TEXT... --ref R... REGION: WHY (a region is closed under the assumptions it names)");
      const id = `c${readCampaign(io.stateDir).filter((r) => r.type === "region-closed").length + 1}`;
      appendCampaign(io.stateDir, { type: "region-closed", id, ts, level: l, region: region.trim(), why: why.join(":").trim(), assumptions: o["--assume"], refs: o["--ref"] });
      io.out(`${id}: ${LEVELS[l]}: ${region.trim()} closed while ${o["--assume"].join(" and ")}`);
      return 0;
    }
  }
  throw new Error(USAGE);
}

export const VALUED = ["--family", "--limit", "--sim-preference", "--sim-preset", "--slot", "--level", "--task", "--kind", "--approach", "--changed", "--leverage", "--escalate", "--ref", "--parent", "--author", "--gpu-min", "--experiments", "--wall-min", "--result", "--what", "--cause", "--model", "--to", "--predicted", "--measured", "--sigma", "--resolved", "--artifact", "--bounded", "--criteria", "--tool", "--metric", "--at", "--basis", "--ceiling", "--graph", "--recording", "--limits", "--part", "--target", "--until", "--run", "--gain", "--assume", "--region", "--name", "--workload", "--hardware", "--semantics", "--why", "--checked", "--answers"];
export const BARE = ["--json", "--off", "--dry-run", "--established", "--has-criteria", "--is-bounded", "--open-ended", "--beyond-known", "--plan", "--required"];

/** `loom-pi stats --group-by G` and `--economics`, over one lane or several. */
export function statsCommand(o: { by?: string; economics?: boolean; json?: boolean }, io: CommandIo & { stateDirs?: string[] }): number {
  const dirs = io.stateDirs ?? [io.stateDir];
  const rows = dirs.flatMap((x) => readDecisionRows(x));
  if (o.by && !(GROUPS as readonly string[]).includes(o.by)) throw new Error(`--group-by is ${GROUPS.join(", ")}`);
  if (o.by) {
    const s = groupStats(rows, o.by as Group);
    io.out(o.json ? JSON.stringify(s, null, 2) : formatGroups(s, o.by as Group, io.ctx.adaptive ? undefined : io.ctx.preset.mix));
  }
  if (o.economics) {
    const now = (io.now ?? (() => new Date()))();
    const es = entries(readRows(io.budgetDir ?? routingDir()), now).filter((e) => e.owner.lane === io.lane);
    io.out(formatEconomics(io.ctx, io.stateDir, readDecisionRows(io.stateDir), es, remaining(es, { assignment: "", lane: io.lane, ...(io.project ? { project: io.project } : {}) }, budgetPolicy(io.ctx).limits, now)));
  }
  return 0;
}

/** Whether a ref names something: a record of this lane, or a file. */
export function refExists(stateDir: string, ref: string, rows: StoreRow[]): boolean {
  const id = ref.replace(/^(ledger|trial|decision|bound|round|note|evidence):/, "");
  const ws = path.dirname(stateDir);
  if (fs.existsSync(path.resolve(ws, id.replace(/:\d+(-\d+)?$/, "")))) return true;
  return (
    new Ledger(path.join(stateDir, "experiments.jsonl")).read().some((r) => r.id === id || r.label === id || (!!r.commit && id.length >= 7 && r.commit.startsWith(id))) ||
    rows.some((r) => "id" in r && r.id === id) ||
    readCampaign(stateDir).some((r) => "id" in r && r.id === id) ||
    readRounds(stateDir).some((r) => r.id === id) ||
    readEvidence(stateDir).some((e) => e.id === ref || e.id === id)
  );
}

export const laneStateExists = (stateDir: string) => fs.existsSync(path.join(stateDir, "routing"));
