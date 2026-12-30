/** Computed mechanism cards and six closure states (pure view from raw observations, never stored). */

import type { Observation } from "./ingest.ts";

export type CardState = "unmeasured" | "version_lost" | "contradictory" | "lost_here" | "at_limit" | "won_here";
export const CARD_STATES: readonly CardState[] = ["unmeasured", "version_lost", "contradictory", "lost_here", "at_limit", "won_here"];
export interface Card {
  id: string; kernelKind: string; changes: string[]; allChanges: string[]; stems: string[];
  gpus: string[]; formats: string[]; rungs: string[]; state: CardState; isOpen: boolean;
  distinctServerRejects: number; differsBy: string[]; conditions: string[]; caveats: string[]; reopenIf: string[];
  roofPct?: number; headroomPct?: number; roofSource?: string;
  latestTs: string; observations: Observation[]; tokens: Set<string>;
}

const ALGO = new Set(["fusion", "spec_decode", "batching", "sparsity", "comm_sync", "concurrent", "persistent", "kv_cache", "wmma_mfma", "layout", "gating", "math_approx", "launch_host"]);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9_]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "card";
const normVer = (o: Observation) => `${o.lever.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}|${(o.mechanism ?? "").toLowerCase().slice(0, 40)}`;
const scopeKey = (o: Observation) => `${o.features.gpu ?? `ws:${o.workspace}`}|${o.features.formats[0] ?? ""}`;
const uniq = (xs: Iterable<string>) => [...new Set([...xs].filter(Boolean))].sort();

function cardKey(o: Observation): { key: string; ch: string[] } {
  const f = o.features, k = f.kernelKind !== "other" ? f.kernelKind : (f.phase ?? "other"), ch = f.primaryChanges.slice(0, 2);
  if (ch.length >= 2) return { key: `${k}:${ch[0]}+${ch[1]}`, ch };
  if (ch.length === 1) return { key: `${k}:${ch[0]}`, ch };
  return f.stems.length ? { key: `${k}:@${f.stems[0]}`, ch: [] } : { key: `${k}:${f.prefix || slug(o.lever)}`, ch: [] };
}

function findDifferences(kept: Observation[], rej: Observation[], diverged: boolean): string[] {
  const d: string[] = [], diff = (a: string[], b: string[]) => a.length > 0 && b.length > 0 && a.some((x) => !b.includes(x));
  if (diff(uniq(kept.map((o) => o.features.gpu ?? "")), uniq(rej.map((o) => o.features.gpu ?? "")))) d.push("gpu");
  if (diverged || diff(uniq(kept.map((o) => o.features.rung)), uniq(rej.map((o) => o.features.rung)))) d.push("rung(bench vs server)");
  if (diff(uniq(kept.flatMap((o) => o.features.formats)), uniq(rej.flatMap((o) => o.features.formats)))) d.push("format");
  if (diff(uniq(kept.map((o) => o.workspace)), uniq(rej.map((o) => o.workspace)))) d.push("workspace/regime");
  return d.length ? d : ["conditions/regime"];
}

export function buildCards(observations: Observation[]): Card[] {
  const groups = new Map<string, { ch: string[]; list: Observation[] }>(), gotchas: Observation[] = [];
  for (const o of observations) {
    if (o.outcome === "gotcha") { gotchas.push(o); continue; }
    const { key, ch } = cardKey(o);
    let g = groups.get(key); if (!g) { g = { ch, list: [] }; groups.set(key, g); }
    g.list.push(o);
  }
  const stemIdx = new Map<string, Set<string>>();
  for (const [key, { list }] of groups) for (const o of list) for (const s of o.features.stems) {
    let a = stemIdx.get(s); if (!a) { a = new Set(); stemIdx.set(s, a); } a.add(key);
  }
  for (const g of gotchas) {
    const targets = new Set<string>();
    for (const s of g.features.stems) for (const k of stemIdx.get(s) ?? []) targets.add(k);
    const { key, ch } = cardKey(g);
    if (!targets.size && groups.has(key)) targets.add(key);
    if (targets.size) for (const k of targets) groups.get(k)!.list.push(g);
    else if (g.features.kernelKind !== "other" && ch.length) {
      let grp = groups.get(key); if (!grp) { grp = { ch, list: [] }; groups.set(key, grp); } grp.list.push(g);
    }
  }

  const usedIds = new Map<string, number>(), cards: Card[] = [];
  for (const [key, { ch, list: raw }] of groups) {
    const list = [...raw].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    const measured = list.filter((o) => o.outcome !== "gotcha"), silicon = measured.filter((o) => o.features.rung === "server" || o.features.rung === "bench");
    const kept = silicon.filter((o) => o.outcome === "kept"), rej = silicon.filter((o) => o.outcome === "rejected"), diverged = measured.some((o) => o.features.benchDiverged);

    let roofPct: number | undefined, roofSource: string | undefined;
    for (const o of measured) if (o.roofPct !== undefined) { roofPct = o.roofPct; roofSource = o.roofSource ?? o.source; }
    const headroomPct = roofPct !== undefined ? Math.max(0, Math.round((100 - roofPct) * 10) / 10) : undefined;
    const byScope = new Map<string, Set<string>>();
    for (const o of rej) if (o.features.rung === "server" && !o.features.implDefect && o.heldFixed && (o.disproof || o.summary.length >= 16)) {
      const sk = scopeKey(o); let set = byScope.get(sk); if (!set) { set = new Set(); byScope.set(sk, set); } set.add(normVer(o));
    }
    const distinctServerRejects = Math.max(0, ...[...byScope.values()].map((s) => s.size));
    const cleanSrv = silicon.filter((o) => o.features.rung === "server" && !o.features.implDefect), isAlgo = ch.some((c) => ALGO.has(c));
    const atLimit = !isAlgo && cleanSrv.some((o) => o.roofPct !== undefined && o.roofPct >= 95) && !cleanSrv.some((o) => o.roofPct !== undefined && o.roofPct < 90);

    let state: CardState, differsBy: string[] = [];
    if (!silicon.length) state = "unmeasured";
    else if ((kept.length > 0 && rej.length > 0) || diverged) { state = "contradictory"; differsBy = findDifferences(kept, rej, diverged); }
    else if (kept.length > 0) state = "won_here";
    else if (atLimit) state = "at_limit";
    else if (distinctServerRejects >= 3) state = "lost_here";
    else state = "version_lost";

    const gpus = uniq(list.map((o) => o.features.gpu ?? "")), formats = uniq(list.flatMap((o) => o.features.formats));
    const stems = uniq(list.flatMap((o) => o.features.stems)), allChanges = uniq(list.flatMap((o) => o.features.changes));
    const reopenIf = state === "at_limit" ? ["algorithmic lever lowering bytes/FLOPs", "different GPU/format or new SDK roof"]
      : state === "lost_here" ? [...(gpus.length ? [`GPU != ${gpus.join("/")}`] : []), ...(formats.length ? [`format != ${formats.slice(0, 3).join("/")}`] : []), "new SDK, champion/package, or workload"]
      : state === "won_here" ? ["re-verify on different GPU, format, SDK or workload"]
      : state === "contradictory" ? [`open — split by ${differsBy.join(", ")}`]
      : state === "version_lost" ? ["open — <3 clean server versions in scope; fix pitfall or test in server"]
      : ["open — needs timed silicon run"];
    const baseId = slug(key), n = (usedIds.get(baseId) ?? 0) + 1; usedIds.set(baseId, n);
    const tokens = new Set<string>(); for (const o of list) for (const t of o.features.tokens) tokens.add(t);
    cards.push({
      id: n === 1 ? baseId : `${baseId}-${n}`, kernelKind: list[0].features.kernelKind,
      changes: ch.length ? ch : allChanges.slice(0, 2), allChanges, stems, gpus, formats,
      rungs: uniq(measured.map((o) => o.features.rung)), state, isOpen: state !== "lost_here" && state !== "at_limit",
      distinctServerRejects, differsBy, conditions: uniq(measured.map((o) => o.heldFixed ?? "")).slice(0, 3),
      caveats: uniq([...list.filter((o) => o.outcome === "gotcha").map((o) => `${o.summary} [${o.source}]`), ...rej.filter((o) => o.features.implDefect).map((o) => `impl defect: ${o.summary} [${o.source}]`)]).slice(0, 4),
      reopenIf, roofPct, headroomPct, roofSource, latestTs: list[list.length - 1]?.ts ?? "", observations: list, tokens,
    });
  }
  return cards;
}
