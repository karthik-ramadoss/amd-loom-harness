/**
 * The stack: exact changes too small to measure alone, parked until together they are worth a trial. The Inkling
 * run's one keep (t13, +1.1%) was such a stack, assembled by hand from changes that each read as noise (t5 +0.84%,
 * t11 +0.43% [+0.20, +0.65]).
 *
 * A change is parked when it is exact and either its forecast is below the minimum detectable effect while a large
 * lever is open (lib/levergoals.ts), or it was measured with a positive estimate under the floor. When the parked
 * estimates add up to stack.triggerMdes (2) times the MDE, the harness applies every parked change onto the champion
 * and queues that as one trial. Only that trial's own end-to-end measurement decides: parked estimates are not credited
 * and their pairs are not pooled in (six individually winning changes once stacked to a slower step). A stack that
 * loses leaves its members parked; the next one leaves one of them out, and no combination is measured twice against the
 * same champion, on the same SDK, with the same implementations.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { deviceKey, floorsFrom, readCalibration } from "./calibrate.ts";
import { sdkVersion } from "./conditions.ts";
import type { LoomConfig } from "./config.ts";
import type { Git } from "./git.ts";
import type { Ledger } from "./ledger.ts";
import { mdeGate } from "./levergoals.ts";
import { enqueue, inFlight } from "./queue.ts";
import { allowedBoxes } from "./runnerfair.ts";
import { readState, updateState } from "./state.ts";
import { type EnvDiff, championEnv } from "./envmerge.ts";
import { type Row, type StackEntry, memberDiff, parked, rows, stackEnv, stackFile } from "./stackread.ts";
import type { Frozen, TryInput } from "./trial.ts";

export { type StackEntry, memberDiff, parked, stackEnv } from "./stackread.ts";

const append = (stateDir: string, r: Row) => {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(stackFile(stateDir), `${JSON.stringify(r)}\n`);
};

/**
 * The minimum detectable effect on a metric: prefers the target box's calibrated floor (when `box` is given or
 * `allowedBoxes` resolves to a single enabled box, e.g. `rig3` when `trial.localTimed=false`), else local's, else `noiseFloorPct`.
 */
export function mdeFor(cfg: LoomConfig, metric: string, box?: string): number {
  const sdk = sdkVersion(cfg.venv);
  const target =
    box ??
    (() => {
      const allowed = allowedBoxes(cfg, {});
      return allowed?.length === 1 && allowed[0] !== "local" ? allowed[0] : undefined;
    })();
  return (
    floorsFrom(readCalibration(cfg.stateDir, deviceKey(sdk, target)), cfg)[metric] ??
    floorsFrom(readCalibration(cfg.stateDir, deviceKey(sdk)), cfg)[metric] ??
    cfg.noiseFloorPct
  );
}

export function park(stateDir: string, e: Omit<StackEntry, "id" | "ts">, now = new Date()): StackEntry {
  const entry = { ...e, id: `s${rows(stateDir).filter((r) => r.op === "park").length + 1}`, ts: now.toISOString() };
  append(stateDir, { op: "park", entry });
  return entry;
}

/** An entry's implementation (its change and its own knobs), whatever id it was parked under. */
const impl = (ledger: Ledger | undefined, e: StackEntry) => {
  const d = memberDiff(ledger, e);
  return JSON.stringify([e.base.commit, e.commit, Object.entries(d.set).sort(), [...d.removed].sort()]);
};

/** The focus a group of entries is judged under: their own, else the focus whose primaries hold their metric. */
function groupFocus(cfg: LoomConfig, metric: string, entries: StackEntry[]): string | undefined {
  const own = entries.map((e) => e.focus).find(Boolean);
  if (own) return own;
  return Object.entries(cfg.measure.focusPrimary ?? {}).find(([, ms]) => ms.includes(metric))?.[0];
}

export interface StackGroup {
  metric: string;
  focus?: string;
  entries: StackEntry[];
  sumPct: number;
  needPct: number;
}

/**
 * What the stack holds, one group per metric (estimates on different metrics never add up), each against its own
 * trigger; the summary is the group closest to its trigger.
 */
export function stackSummary(cfg: LoomConfig): StackGroup & { groups: StackGroup[] } {
  const by = new Map<string, StackEntry[]>();
  for (const e of parked(cfg.stateDir)) by.set(e.metric, [...(by.get(e.metric) ?? []), e]);
  const groups = [...by].map(([metric, entries]) => {
    const focus = groupFocus(cfg, metric, entries);
    return { metric, ...(focus ? { focus } : {}), entries, sumPct: entries.reduce((a, e) => a + Math.max(0, e.estimatePct), 0), needPct: cfg.stack.triggerMdes * mdeFor(cfg, metric) };
  });
  groups.sort((a, b) => b.sumPct / b.needPct - a.sumPct / a.needPct);
  const top = groups[0] ?? { metric: cfg.measure.primary[0] ?? "dec_tps", entries: [], sumPct: 0, needPct: cfg.stack.triggerMdes * mdeFor(cfg, cfg.measure.primary[0] ?? "dec_tps") };
  return { ...top, groups };
}

export const formatStack = (cfg: LoomConfig) => {
  const s = stackSummary(cfg);
  if (!s.groups.length) return "stack: empty";
  const n = s.groups.reduce((a, g) => a + g.entries.length, 0);
  return `stack: ${n} parked exact change(s); ${s.groups.map((g) => `${g.metric}${g.focus ? ` (focus ${g.focus})` : ""}: +${g.sumPct.toFixed(2)}% of the +${g.needPct.toFixed(2)}% that queues a stack trial (${g.entries.map((e) => `${e.id} ${e.lever} +${e.estimatePct.toFixed(2)}%`).join("; ")})`).join(" | ")}`;
};

/**
 * If the parked estimates reach the trigger, apply every parked change onto the champion and queue that as one trial.
 * A change that does not apply, or whose env knob clashes with an earlier one's, waits for the next stack. While the
 * parked changes still hold a stack that lost against this champion, one of them is left out, the one with the weakest
 * evidence first (a forecast before a measurement, then the smaller estimate): at most one try per member, and never a
 * set already measured.
 */
export async function maybeQueueStack(d: { cfg: LoomConfig; git: Git; ledger?: Ledger; startRunner?: () => void }): Promise<{ trial: string; ids: string[]; skipped: string[] } | undefined> {
  const { cfg, git } = d;
  // One metric's group at a time, the one furthest past its own trigger.
  const s = stackSummary(cfg).groups.find((g) => g.entries.length >= 2 && g.sumPct >= g.needPct);
  if (!s) return undefined;
  const st = readState(cfg.stateDir);
  const champ = st.champion;
  if (!champ?.commit) return undefined;
  if (inFlight(cfg.stateDir).some((i) => i.input.stack?.length)) return undefined; // one stack at a time
  const all = rows(cfg.stateDir);
  const voided = new Set(all.flatMap((r) => (r.op === "void" ? [r.trial] : [])));
  const sdk = sdkVersion(cfg.venv);
  const entryOf = new Map(all.flatMap((r) => (r.op === "park" ? [[r.entry.id, impl(d.ledger, r.entry)] as const] : [])));
  const here = all.flatMap((r) => (r.op === "done" && !r.kept && r.champion === champ.label && (!r.sdk || !sdk || r.sdk === sdk) ? [{ set: r.ids.flatMap((id) => entryOf.get(id) ?? []), voided: voided.has(r.trial) }] : []));
  const within = (a: string[], b: string[]) => a.every((x) => b.includes(x));
  const lost = here.flatMap((r) => (!r.voided && r.set.length ? [r.set] : []));
  // A lost set that was a stack of its own, not a try with a member left out of a larger one (voided or not).
  const whole = lost.filter((m) => !here.some((o) => o.set.length > m.length && within(m, o.set)));
  const weakest = [...s.entries].sort((a, b) => Number(a.from === "measured") - Number(b.from === "measured") || a.estimatePct - b.estimatePct);
  let pick: { out?: StackEntry; env: Record<string, string>; commit: string; members: StackEntry[] } | undefined;
  for (const out of [undefined, ...weakest]) {
    const entries = s.entries.filter((e) => e !== out);
    // Env: the current champion's knobs plus each member's own change (not the knobs it carried when it was parked).
    const built = stackEnv(championEnv(d.ledger ?? ({ query: () => [] } as unknown as Ledger), champ), entries.map((e) => ({ id: e.id, diff: memberDiff(d.ledger, e) })));
    const usable = entries.filter((e) => built.usable.includes(e.id));
    const applied = await git.applyChanges(champ.commit, usable.map((e) => ({ from: e.base.commit, to: e.commit })), "refs/loom-distro/stack/candidate", `stack of ${usable.length} exact changes on ${champ.label}`);
    const members = usable.filter((_, i) => !applied.skipped.includes(i));
    const set = members.map((e) => impl(d.ledger, e));
    if (members.length < 2 && !out) break; // nothing to leave out of a stack that does not go together
    // No set is measured twice; and while everything parked still holds a whole stack that lost, a member is left out.
    if (members.length < 2 || lost.some((m) => m.length === set.length && within(m, set)) || (!out && whole.some((m) => within(m, set)))) continue;
    pick = { ...(out ? { out } : {}), env: built.env, commit: applied.commit, members };
    break;
  }
  if (!pick) return undefined;
  const { members, env } = pick;
  const skipped = s.entries.filter((e) => !members.includes(e)).map((e) => e.id);
  const trial = `t${updateState(cfg.stateDir, (x) => {
    x.trialSeq = (x.trialSeq ?? 0) + 1;
  }).trialSeq!}`;
  await git.setRef(`refs/loom-distro/trials/${trial}`, pick.commit);
  const input: TryInput = {
    lever: `stack: ${members.map((e) => e.lever).join(" + ")}`.slice(0, 200),
    ...(s.focus ? { focus: s.focus } : {}),
    hypothesis: `${members.length} parked exact changes together (${members.map((e) => `${e.id} +${e.estimatePct.toFixed(2)}%`).join(", ")})${pick.out ? `, leaving out ${pick.out.id} after a stack lost` : ""}; decided only by this trial's own measurement`,
    exact: true,
    stack: members.map((e) => e.id),
    ...(members.some((e) => e.ideas.length) ? { idea: [...new Set(members.flatMap((e) => e.ideas))] } : {}),
  };
  const hash = crypto.createHash("sha256").update(`${pick.commit}:${JSON.stringify(Object.entries(env).sort())}`).digest("hex");
  const frozen: Frozen = { trial, hash, commit: pick.commit, env, submittedAt: new Date().toISOString(), base: { label: champ.label, commit: champ.commit }, flying: inFlight(cfg.stateDir).map((i) => ({ trial: i.frozen.trial, commit: i.frozen.commit, base: i.frozen.base?.commit })) };
  enqueue(cfg.stateDir, { frozen, input });
  d.startRunner?.();
  return { trial, ids: members.map((e) => e.id), skipped };
}

/**
 * At submission: an exact change forecast below the MDE while a large lever is open is parked here instead of refused
 * (its source frozen under refs/loom-distro/stack/), and the stack is queued if it is now worth a trial.
 */
export async function parkUnderMde(d: { cfg: LoomConfig; ledger: Ledger; git: Git; startRunner?: () => void }, input: TryInput): Promise<string | undefined> {
  if (!input.exact) return undefined;
  const gate = mdeGate(d.cfg, d.ledger, input);
  const champ = readState(d.cfg.stateDir).champion;
  if (!gate || !champ?.commit) return undefined;
  const commit = await d.git.snapshot(`refs/loom-distro/stack/p${rows(d.cfg.stateDir).length + 1}`, `parked: ${input.lever}`);
  const e = park(d.cfg.stateDir, { lever: input.lever, commit, base: { label: champ.label, commit: champ.commit }, env: input.env ?? {}, ...(input.envDiff ? { envDiff: input.envDiff } : {}), ...(input.focus ? { focus: input.focus } : {}), ideas: ideaList(input), estimatePct: gate.pct, metric: gate.metric, from: "forecast" });
  const q = await maybeQueueStack(d);
  return `Parked on the stack as ${e.id} instead of measured alone: ${gate.why.replace(/; an exact change .*$/, "")}. ${q ? `The stack is now worth a trial: ${q.trial} measures ${q.ids.join(", ")} together.` : formatStack(d.cfg)}. Your working tree is unchanged; keep working.`;
}

const ideaList = (input: TryInput) => (input.idea === undefined ? [] : Array.isArray(input.idea) ? input.idea : [input.idea]);

/** A stack trial's verdict: kept, its members leave the stack; not kept, they stay parked and this set is not retried
 * against this champion on this SDK. */
export function recordStackResult(stateDir: string, ids: string[], trial: string, kept: boolean, champion: string, sdk?: string): void {
  append(stateDir, { op: "done", ids, trial, kept, champion, ...(sdk ? { sdk } : {}), ts: new Date().toISOString() });
}

/**
 * How a newly measured change relates to the parked ones (code and knobs both): it contains two or more of them (a
 * stack submitted by hand, like t89 and t91: parking it would count its members twice), it is contained in one, or it
 * contains exactly one (a newer version of it, as t83 was of t59: it supersedes that entry).
 */
export async function stackRelation(git: Pick<Git, "contains">, ledger: Ledger, stateDir: string, n: Omit<StackEntry, "id" | "ts">): Promise<{ kind: "new" | "combination" | "contained" | "supersedes"; ids: string[] }> {
  const holds = (big: EnvDiff, small: EnvDiff) => Object.entries(small.set).every(([k, v]) => big.set[k] === v) && small.removed.every((k) => big.removed.includes(k));
  const nd = memberDiff(ledger, n as StackEntry);
  const inN: string[] = [];
  const nIn: string[] = [];
  for (const p of parked(stateDir)) {
    const pd = memberDiff(ledger, p);
    if (holds(nd, pd) && (await git.contains(n.commit, p.base.commit, p.commit))) inN.push(p.id);
    else if (holds(pd, nd) && (await git.contains(p.commit, n.base.commit, n.commit))) nIn.push(p.id);
  }
  if (nIn.length) return { kind: "contained", ids: nIn };
  if (inN.length >= 2) return { kind: "combination", ids: inN };
  if (inN.length === 1) return { kind: "supersedes", ids: inN };
  return { kind: "new", ids: [] };
}

/** Take entries off the stack: they are no longer parked (the change is tried another way). */
export function unpark(stateDir: string, ids: string[], reason: string): void {
  append(stateDir, { op: "unpark", ids, reason, ts: new Date().toISOString() });
}

/** A stack trial found unfair after the fact: its set may be tried again against the same champion. */
export function voidStackResult(stateDir: string, trial: string, reason: string): void {
  append(stateDir, { op: "void", trial, reason, ts: new Date().toISOString() });
}
