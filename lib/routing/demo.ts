/**
 * `loom-pi routing demo [NAME]`: campaigns played through the real controller, decisions, budgets and reports, with a
 * fixed clock, made-up models and prices, and records written by hand where a lane's trials would be. No model, no GPU,
 * no network, and nothing outside a temporary folder. The same scenarios are checked by test/routing-demo.test.ts.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Ledger } from "../ledger.ts";
import { writeState } from "../state.ts";
import type { Evidence, EvidenceKind } from "./adaptive.ts";
import { entries, readRows, remaining } from "./budget.ts";
import { appendCampaign } from "./campaign.ts";
import { type Decision, type Request, budgetPolicy } from "./decide.ts";
import type { Proof } from "./proof.ts";
import { decisionLine, formatEconomics, formatReview, groupStats } from "./report.ts";
import { type Probe, type RuntimeRouting, routingContext } from "./resolve.ts";
import { type RunDeps, type Used, finish, laneState, route } from "./run.ts";
import type { ProjectRouting } from "./schema.ts";
import { readDecisionRows } from "./store.ts";

const START = "2027-01-04T08:00:00.000Z";
const PROBE: Probe = { which: (b) => `/usr/bin/${b}`, piModels: () => [], exists: () => true, codexHome: "/demo/.codex" };
const model = (name: string, tier: string, input: number, output: number, usd: number) => ({ name, provider: "demo", tier, prefer: ["agy"], backends: { agy: { model: name, efforts: ["xhigh"], effortFlag: false } }, pricing: { input, output, cacheRead: input / 10, unit: "USD per 1M tokens", source: "made up for the demo", date: "2027-01-01" }, observed: { assignments: 20, usdPerAssignment: usd, source: "made up for the demo", date: "2027-01-01" } });
const OVERLAY = { models: { worker: model("demo-worker", "economy", 1, 5, 0.6), strategist: model("demo-strategist", "standard", 3, 15, 2), astra: { pricing: model("", "", 8, 40, 0).pricing, observed: model("", "", 0, 0, 7).observed }, opus: { pricing: model("", "", 6, 30, 0).pricing, observed: model("", "", 0, 0, 5).observed } } };
const SUBJECT = { name: "demo-model", workload: "chat, 2k context", hardware: "one GPU", semantics: "exact tokens" };

export interface Lane {
  name: string;
  stateDir: string;
  d: RunDeps;
  /** Ask for an assignment, and run it with the given use when it is allowed. */
  ask: (r: Partial<Request> & { task: string }, used?: Used) => Decision;
  evidence: (kind: EvidenceKind, e?: Partial<Evidence>) => void;
  /** A trial of the lane, as the harness records one. */
  trial: (lever: string, verdict: string, o?: { metrics?: Record<string, number>; probe?: string; keep?: boolean }) => void;
  state: () => string;
  left: () => ReturnType<typeof remaining>;
  review: () => string;
  economics: () => string;
}

export interface Demo {
  say: (s: string) => void;
  lane: (name: string, runtime?: RuntimeRouting, project?: Partial<ProjectRouting>) => Lane;
}

function stage(dir: string, say: (s: string) => void): Demo {
  const xdg = path.join(dir, "config");
  fs.mkdirSync(path.join(xdg, "loom-harness"), { recursive: true });
  fs.writeFileSync(path.join(xdg, "loom-harness", "models.json"), JSON.stringify(OVERLAY));
  let clock = Date.parse(START);
  let n = 0;
  const tick = (min: number) => new Date((clock += min * 60_000)).toISOString();
  return {
    say,
    lane: (name, runtime = {}, project = {}) => {
      const stateDir = path.join(dir, name, ".loom-distro");
      fs.mkdirSync(stateDir, { recursive: true });
      const ctx = routingContext({ root: path.resolve(import.meta.dirname, "..", ".."), project: { subject: SUBJECT, ...project }, runtime: { preset: "adaptive", campaign: "demo", ...runtime }, env: { XDG_CONFIG_HOME: xdg }, home: "/demo", probe: PROBE })!;
      const d: RunDeps = { ctx, stateDir, budgetDir: path.join(dir, "budget"), now: () => new Date((clock += 1000)), newId: () => `d${++n}` };
      const led = new Ledger(path.join(stateDir, "experiments.jsonl"));
      let trials = 0;
      let shown = readDecisionRows(stateDir).filter((x) => x.type === "transition").length;
      const champion = { tps: 100 };
      writeState(stateDir, { champion: { label: "t0", hash: "0", metrics: { decode_tps: 100 }, ts: START }, baseline: { label: "t0", metrics: { decode_tps: 100 } } });
      const sync = (es?: Evidence[]) => {
        const r = laneState(d, name, undefined, es);
        const moves = readDecisionRows(stateDir).filter((x) => x.type === "transition");
        for (const t of moves.slice(shown)) say(`    ${name}: ${t.from} -> ${t.to}: ${t.reason}`);
        shown = moves.length;
        for (const h of r?.held ?? []) say(`    ${name}: held back, ${h.to}: ${h.why}`);
        return r?.scope;
      };
      sync();
      const entriesNow = () => entries(readRows(d.budgetDir!), new Date(clock));
      const left = () => remaining(entriesNow(), { assignment: "", lane: name, campaign: ctx.runtime.campaign }, budgetPolicy(ctx).limits, new Date(clock));
      return {
        name,
        stateDir,
        d,
        ask: (r, used) => {
          const x = route(d, { lane: name, ...r });
          const ran = x.action !== "refuse";
          tick(used?.wallMinutes ?? 5);
          const o = ran ? finish(d, x, used ?? {}) : undefined;
          say(`  ${decisionLine(x, o).replace(/^\S+\s+/, "")}`);
          sync();
          return x;
        },
        evidence: (kind, e = {}) => void sync([{ id: `demo:${++n}`, ts: tick(1), kind, by: "harness", refs: [`demo:${n}`], ...e }]),
        trial: (lever, verdict, o = {}) => {
          const label = `t${++trials}`;
          const ts = tick(30);
          const v = led.append({ kind: "variant", label, verdict, ts, metrics: o.metrics, ...(o.metrics ? { spread: Object.fromEntries(Object.keys(o.metrics).map((k) => [k, 0.3])) } : {}), ...(o.probe ? { probe: o.probe } : {}) });
          led.append({ kind: "lever", source: "harness", lever, outcome: o.keep ? "kept" : "rejected", evidence: `${label} ${v.id}`, ts });
          if (o.keep && o.metrics?.decode_tps) {
            champion.tps = o.metrics.decode_tps;
            writeState(stateDir, { champion: { label, hash: label, metrics: o.metrics, ts }, baseline: { label: "t0", metrics: { decode_tps: 100 } }, claimed: { decode_tps: champion.tps / 100 } });
          }
          say(`  trial ${label}, ${lever}: ${verdict}`);
          sync();
        },
        state: () => sync()?.state ?? "static",
        left,
        review: () => formatReview(ctx, stateDir, sync(), left()),
        economics: () => formatEconomics(ctx, stateDir, readDecisionRows(stateDir), entriesNow().filter((e) => e.owner.lane === name), left()),
      };
    },
  };
}

const cheap = (o: Used = {}): Used => ({ requests: [{ input: 150_000, cacheRead: 1_200_000, output: 40_000 }], wallMinutes: 20, ...o });
const deep = (o: Used = {}): Used => ({ requests: [{ input: 250_000, cacheRead: 900_000, output: 60_000, reasoning: 45_000 }], wallMinutes: 35, ...o });

/** What a checked proof leaves on record (lib/routing/proof.ts), made up like the rest. */
function madeUpProof(dir: string): Proof {
  const file = path.join(dir, "weights-once.json");
  fs.writeFileSync(file, "made up\n");
  const of = { path: file, sha256: createHash("sha256").update("made up\n").digest("hex") };
  return { ts: START, files: [of], device: "gpu0", group: "all", targetPct: 60, todayNs: 10_000_000, leastNs: 6_250_000, checker: of };
}

/** The campaign of the specification: analysis, mechanism, admission, variants, a surprise, its cause, a review, more. */
function campaign(s: Demo): Record<string, unknown> {
  const l = s.lane("decode", { budgets: { campaign: { usd: 60, gpuMinutes: 240 } }, checkpoints: ["+5% decode_tps"] });
  appendCampaign(l.stateDir, { type: "bound", id: "weights-once", ts: START, subject: { metric: "decode_tps", workload: SUBJECT.workload, hardware: SUBJECT.hardware, semantics: SUBJECT.semantics, region: "program", name: SUBJECT.name }, ceiling: "fundamental", basis: "proven", ms: 1000 / 160, assumptions: [{ text: "every weight is read once per token from memory", holds: true }], refs: ["proofs/weights-once"], proof: madeUpProof(l.stateDir) });
  s.say("1. The strategist analyses the lane.");
  const analyse = l.ask({ role: "bottleneck-decomposition", task: "What limits decode, and what is known about it?" }, cheap({ result: "useful", kind: "analysis", refs: ["profile:p1"] }));
  s.say("2. No known mechanism gets further: a new one is derived, and reviewed by another model.");
  l.evidence("scoped", { beyondKnown: true, text: "the KV layout sets the pace, and every known layout has been tried" });
  const derive = l.ask({ role: "mechanism-discovery", task: "A KV layout that reads each line once" }, deep({ result: "useful", kind: "mechanism", refs: ["notes/layout.md"] }));
  l.evidence("finding", { model: derive.model, refs: ["notes/layout.md"], text: "interleaved KV pages" });
  const admit = l.ask({ role: "scientific-review", author: derive.model, task: "Does the page argument hold?" }, deep({ result: "useful", kind: "review", refs: ["notes/review-1.md"] }));
  l.evidence("admitted", { model: admit.model, plan: true, refs: ["notes/review-1.md"], text: "admitted with a measurement plan" });
  s.say("3. Admission throws out what cannot work, without a model.");
  const admission = l.ask({ role: "candidate-generation", kind: "admission", task: "12 page sizes against the alignment rules" }, { result: "useful", kind: "eliminated-region", text: "7 of 12 cannot be aligned", refs: ["admission:a1"] });
  s.say("4. The worker builds what is left.");
  const build = l.ask({ role: "kernel-implementation", approach: "@kv_page", task: "interleaved pages of 64", needs: { gpuMinutes: 20 } }, cheap({ gpuMinutes: 18, experiments: 1, result: "useful", kind: "verified-improvement", refs: ["trial:t1"] }));
  l.trial("pages @kv_page", "better: decode +6.1% (CI 5.2 to 7.0)", { metrics: { decode_tps: 106.1 }, keep: true });
  s.say("   The +5% checkpoint is passed, and the work goes on.");
  s.say("5. A larger page should help more, and does the opposite.");
  l.ask({ role: "kernel-implementation", approach: "@kv_page_large", task: "interleaved pages of 256", needs: { gpuMinutes: 20 } }, cheap({ gpuMinutes: 19, experiments: 1, result: "not-useful" }));
  l.evidence("discrepancy", { predicted: 4, measured: -3, sigma: 0.5, approach: "@kv_page_large", refs: ["trial:t2"] });
  s.say("6. The strategist looks into it; the cause contradicts the model behind the plan.");
  l.ask({ role: "experiment-analysis", task: "Why does a page of 256 lose 3% where 4% were predicted?" }, cheap({ result: "useful", kind: "resolved-discrepancy", refs: ["profile:p2"] }));
  l.evidence("assumption-revision", { refs: ["profile:p2"], text: "the page walk is not free above 128" });
  s.say("7. The mechanism is derived again with that.");
  const again = l.ask({ role: "mechanism-discovery", task: "The layout with the cost of the page walk" }, deep({ result: "useful", kind: "mechanism", refs: ["notes/layout-2.md"] }));
  l.evidence("finding", { model: again.model, refs: ["notes/layout-2.md"], text: "two page sizes, by head" });
  s.say("8. Another model challenges the conclusion.");
  const challenge = l.ask({ role: "scientific-review", author: again.model, task: "Is the page-walk account right?" }, deep({ result: "useful", kind: "review", refs: ["notes/review-2.md"] }));
  l.evidence("admitted", { model: challenge.model, plan: true, refs: ["notes/review-2.md"], text: "holds on both probes" });
  s.say("9. Bounded again, so the worker goes on.");
  const resume = l.ask({ role: "kernel-implementation", approach: "@kv_two_pages", task: "two page sizes", needs: { gpuMinutes: 20 } }, cheap({ gpuMinutes: 21, experiments: 1, result: "useful", kind: "verified-improvement", refs: ["trial:t2"] }));
  l.trial("two sizes @kv_two_pages", "better: decode +5.4% (CI 4.6 to 6.2)", { metrics: { decode_tps: 111.8 }, keep: true });
  appendCampaign(l.stateDir, { type: "opportunity", id: "o1", ts: START, level: 3, text: "overlap the page walk with the sampler" });
  s.say("10. What it came to, and what is still in the way.");
  s.say(l.economics().replace(/^/gm, "  "));
  s.say("");
  s.say(l.review().replace(/^/gm, "  "));
  return { models: [analyse, derive, admit, build, again, challenge, resume].map((d) => d.model), admission: admission.action, state: l.state(), review: l.review() };
}

function cheapOnly(s: Demo): Record<string, unknown> {
  const l = s.lane("tuning");
  l.evidence("scoped", { established: true, criteria: true, bounded: true, text: "a known family with a gate and a benchmark" });
  l.ask({ role: "parameter-exploration", kind: "parameter-enumeration", task: "tile sizes that fit the registers" }, { result: "useful", refs: ["enum:1"] });
  l.ask({ role: "kernel-implementation", approach: "@tile", task: "the three sizes that are left", needs: { gpuMinutes: 15 } }, cheap({ gpuMinutes: 12, result: "useful", refs: ["trial:t1"] }));
  l.ask({ role: "experiment-analysis", kind: "statistics", task: "paired comparison of the rounds" }, { result: "useful", refs: ["stats:1"] });
  l.ask({ role: "records", task: "the ledger entry" }, cheap());
  return { by: groupStats(readDecisionRows(l.stateDir), "model").map((g) => [g.key, g.runs]), state: l.state() };
}

function frontierFirst(s: Demo): Record<string, unknown> {
  const l = s.lane("direction", { budgets: { campaign: { usd: 60 } } });
  l.evidence("scoped", { established: true, criteria: true, bounded: true });
  s.say("  A wrong direction would cost weeks of cheap runs: the strong model is asked at once, for this question only.");
  const d = l.ask({ role: "research-direction", leverage: "target-decomposition", task: "Working back from the bound: what has to change first?" }, deep({ result: "useful", kind: "mechanism", refs: ["notes/direction.md"] }));
  const next = l.ask({ role: "kernel-implementation", approach: "@first_step", task: "the first step of it" }, cheap());
  const e = s.lane("direction-economy", { preference: "economy", budgets: { campaign: { usd: 60 } } });
  e.evidence("scoped", { established: true, criteria: true, bounded: true });
  s.say("  The same under economy:");
  const eco = e.ask({ role: "research-direction", leverage: "target-decomposition", task: "Working back from the bound: what has to change first?" }, cheap());
  return { first: d.model, next: next.model, state: l.state(), economy: eco.model };
}

function rejectedByTool(s: Demo): Record<string, unknown> {
  const l = s.lane("admission");
  const d = l.ask({ role: "candidate-generation", kind: "admission", approach: "@impossible", task: "a layout that needs 300 GB of 128" }, { result: "useful", kind: "eliminated-region", text: "proven not to fit under the memory rule", refs: ["proof:fit"] });
  l.evidence("failure", { approach: "@impossible", cause: "proven-infeasible: does not fit", refs: ["proof:fit"] });
  const again = l.ask({ role: "kernel-implementation", approach: "@impossible", task: "build it anyway" }, cheap());
  return { action: d.action, model: d.model, again: again.action, cost: groupStats(readDecisionRows(l.stateDir), "model").reduce((a, g) => a + g.usd, 0) };
}

function partial(s: Demo): Record<string, unknown> {
  const l = s.lane("parts", { checkpoints: ["+5% decode_tps"] });
  l.evidence("scoped", { established: true, criteria: true, bounded: true });
  l.trial("prefetch @router", "stack: +0.6% alone, exact: kept for a combination");
  l.trial("pack @router", "stack: +0.7% alone, exact: kept for a combination");
  s.say("  Neither reaches the checkpoint alone. Neither is a failure, and both stay available:");
  const d = l.ask({ role: "optimization-composition", approach: "@router", task: "both together" }, cheap({ gpuMinutes: 15 }));
  l.trial("both @router", "better: decode +1.4% (CI 0.9 to 1.9)", { metrics: { decode_tps: 101.4 }, keep: true });
  return { action: d.action, failed: laneState(l.d, l.name)!.scope.failed.length, state: l.state() };
}

function spent(s: Demo): Record<string, unknown> {
  const l = s.lane("small", { budgets: { campaign: { usd: 2 } }, campaign: "small" });
  l.evidence("scoped", { established: true, criteria: true, bounded: true });
  const out: string[] = [];
  for (let i = 1; i <= 6; i++) out.push(l.ask({ role: i > 2 ? "independent-research" : "kernel-implementation", approach: `@v${i}`, task: `variant ${i}` }, { requests: [{ input: 400_000, output: 40_000 }] }).action);
  s.say(`  ${l.state()}, with everything it knows: ${laneState(l.d, l.name)!.scope.seen.length} records. The operator gives it more:`);
  const ctx = s.lane("small", { budgets: { campaign: { usd: 20 } }, campaign: "small" });
  const next = ctx.ask({ role: "kernel-implementation", approach: "@v7", task: "variant 7" }, cheap());
  return { out, after: next.action, state: ctx.state() };
}

function twoLanes(s: Demo): Record<string, unknown> {
  const [a, b] = [s.lane("attention"), s.lane("experts")];
  a.evidence("scoped", { openEnded: true, text: "no known mechanism for the new attention block" });
  b.evidence("scoped", { established: true, criteria: true, bounded: true, text: "the known expert packing" });
  const x = a.ask({ role: "mechanism-discovery", task: "another way to do the block" }, deep());
  const y = b.ask({ role: "kernel-implementation", approach: "@experts", task: "pack the experts" }, cheap());
  return { a: [a.state(), x.policy, x.model], b: [b.state(), y.policy, y.model] };
}

export const DEMOS: Record<string, { title: string; play: (s: Demo) => Record<string, unknown> }> = {
  campaign: { title: "A campaign: a new mechanism, a surprise, its cause, a review, and on", play: campaign },
  cheap: { title: "Tools and the worker alone", play: cheapOnly },
  "frontier-first": { title: "The strong model at once, because a wrong direction costs more", play: frontierFirst },
  rejected: { title: "An infeasible candidate thrown out without a model", play: rejectedByTool },
  partial: { title: "Two small gains kept and combined", play: partial },
  budget: { title: "A budget runs out: a pause that can be resumed", play: spent },
  lanes: { title: "Two lanes in different states", play: twoLanes },
};

/** Play one demonstration, or all. Returns what each came to, for the tests. */
export function playDemos(names: string[], say: (s: string) => void): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const n of names.length ? names : Object.keys(DEMOS)) {
    const d = DEMOS[n];
    if (!d) throw new Error(`no demo ${n} (${Object.keys(DEMOS).join(", ")})`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-routing-demo-"));
    try {
      say(`== ${d.title}`);
      out[n] = d.play(stage(dir, say));
      say("");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  say("Models, prices and results above are made up; the states, decisions, budgets and reports are the harness's own code.");
  return out;
}
