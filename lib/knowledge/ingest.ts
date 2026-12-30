/** Read-only ingestion of experiments.jsonl, closed-doors.jsonl, lib/recipes.ts recipes.jsonl, and discover lessons.json. */

import * as fs from "node:fs";
import * as path from "node:path";
import { LESSONS_FORMAT_VERSION, type LessonsStore } from "../discover/lessons.ts";
import { gainOf, kernelStem, leverFamily, parseEffect, parseStage } from "../levernotes.ts";
import type { Recipe } from "../recipes.ts";
import { type Features, ROOF_RE, extractFeatures } from "./features.ts";

export type ObsOutcome = "kept" | "rejected" | "inconclusive" | "open" | "gotcha";
export interface Observation {
  id: string; ts: string; source: string; origin: "experiments" | "closed-doors" | "recipes" | "lessons";
  workspace: string; lever: string; outcome: ObsOutcome; summary: string; mechanism?: string;
  heldFixed?: string; disproof?: string; effect?: string; gainPct?: number;
  roofPct?: number; roofSource?: string; ownRoof?: boolean;
  partScope?: boolean; partKind?: "closed" | "lesson" | "ceiling"; partTags?: string[]; reopenHints?: string[];
  features: Features;
}
export interface LoadResult {
  observations: Observation[]; ceilings: Map<string, { roofPct: number; source: string; ts: string }>;
  filesRead: number; tornLines: number;
  byOrigin: { experiments: number; "closed-doors": number; recipes: number; lessons: number }; elapsedMs: number;
}

const SKIP = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", "build", "dist", "target", "runs", "logs", "models", "weights", "test", "fixtures"]);
const HELD_RE = /(?:^|[\n.;)])\s*HELD[- ]?FIXED\s*:\s*([^\n]+)/i, DISPROOF_RE = /(?:^|[\n.;)])\s*DISPROOF\s*:\s*([^\n]+)/i, NEXT_LBL_RE = /\s+(?:NEGATIVES|DISPROOF|HELD[- ]?FIXED)\s*:.*$/i;
const PART_WIDE_RE = /\b(?:closed for (?:tuning|local|this kernel|all|@)|closed on paper for|only (?:fewer bytes|algorithmic)|part[- ]?wide|nothing left in|closed individually)\b/i;
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const first = (s: string, max = 180) => { const c = s.replace(/\s+/g, " ").trim(), x = /^.*?[.!?](?=\s|$)/.exec(c)?.[0] ?? c; return x.length > max ? `${x.slice(0, max - 1)}…` : x; };
const labelOf = (text: string, re: RegExp) => { const m = re.exec(text); return m ? m[1].replace(NEXT_LBL_RE, "").trim().slice(0, 220) : undefined; };
const validStem = (s: string) => s.length >= 5 || (s.length >= 4 && s.includes("_"));

export function discoverFiles(roots: string[]): { exp: string[]; doors: string[]; recipes: string[]; lessons: string[] } {
  const exp = new Set<string>(), doors = new Set<string>(), recipes = new Set<string>(), lessons = new Set<string>();
  const add = (p: string) => {
    const b = path.basename(p), abs = path.resolve(p);
    if (b === "experiments.jsonl") exp.add(abs);
    else if (b === "closed-doors.jsonl") doors.add(abs);
    else if (b === "recipes.jsonl") recipes.add(abs);
    else if (/lesson.*\.json$/i.test(b)) lessons.add(abs);
  };
  const walk = (dir: string, depth: number) => {
    let st: fs.Stats; try { st = fs.statSync(dir); } catch { return; }
    if (st.isFile()) return add(dir);
    if (!st.isDirectory()) return;
    const ld = path.join(dir, ".loom-distro");
    let foundWs = false;
    for (const d of [ld, dir]) for (const f of ["experiments.jsonl", "closed-doors.jsonl", "recipes.jsonl", "lessons.json"]) {
      const p = path.join(d, f); if (fs.existsSync(p)) { add(p); if (d === ld) foundWs = true; }
    }
    const discLessons = path.join(dir, "discover", "lessons.json");
    if (fs.existsSync(discLessons)) lessons.add(path.resolve(discLessons));
    if (depth <= 0 || foundWs) return;
    try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name)) walk(path.join(dir, e.name), depth - 1); } catch {}
  };
  for (const r of roots) if (r) walk(path.resolve(r), 2);
  return { exp: [...exp].sort(), doors: [...doors].sort(), recipes: [...recipes].sort(), lessons: [...lessons].sort() };
}

export function loadRecords(roots: string[], opts: { recipesFile?: string; beforeTs?: string } = {}): LoadResult {
  const t0 = performance.now(), disc = discoverFiles(roots), recFiles = new Set(disc.recipes);
  if (opts.recipesFile && fs.existsSync(opts.recipesFile)) recFiles.add(path.resolve(opts.recipesFile));
  const observations: Observation[] = [], ceilings = new Map<string, { roofPct: number; source: string; ts: string }>();
  const seen = new Set<string>(), byOrigin = { experiments: 0, "closed-doors": 0, recipes: 0, lessons: 0 };
  let tornLines = 0, filesRead = 0;
  const before = opts.beforeTs, dk = (ws: string, lv: string, ts: string, out: string) => `${ws.toLowerCase()}|${norm(lv)}|${ts.slice(0, 13)}|${out}`;
  const addCeiling = (stems: string[], pct: number, source: string, ts: string) => {
    if (Number.isFinite(pct) && pct > 0 && pct <= 100) for (const s of stems) if (validStem(s)) {
      const c = ceilings.get(s); if (!c || ts >= c.ts) ceilings.set(s, { roofPct: pct, source, ts });
    }
  };
  const scan = (file: string, prefilter: boolean, labelOverride: string | undefined, fn: (o: Record<string, unknown>, src: string, ws: string) => void) => {
    let raw: string; try { raw = fs.readFileSync(file, "utf-8"); } catch { return; }
    filesRead++;
    const p = file.split(path.sep), idx = p.lastIndexOf(".loom-distro");
    const ws = idx >= 1 ? p[idx - 1] : path.basename(path.dirname(file));
    const label = labelOverride ?? (idx >= 2 ? `${p[idx - 2]}/${p[idx - 1]}` : idx === 1 ? p[0] : p.slice(-2).join("/"));
    for (let i = 0, lines = raw.split("\n"); i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (line[0] !== "{" || line[line.length - 1] !== "}") { tornLines++; continue; }
      if (prefilter && !line.includes('"kind":"lever"') && !line.includes('"noteKind":"gotcha"') && !line.includes('"noteKind":"ceiling"') && !line.includes('"noteKind":"idea"')
        && !line.includes('"kind": "lever"') && !line.includes('"noteKind": "gotcha"') && !line.includes('"noteKind": "ceiling"') && !line.includes('"noteKind": "idea"')) continue;
      let o: Record<string, unknown>; try { o = JSON.parse(line) as Record<string, unknown>; } catch { tornLines++; continue; }
      if (!o || typeof o !== "object") { tornLines++; continue; }
      if (before && typeof o.ts === "string" && o.ts && o.ts >= before) continue;
      fn(o, `${label}:${i + 1}`, ws);
    }
  };

  for (const file of disc.exp) scan(file, true, undefined, (o, src, ws) => {
    const ts = typeof o.ts === "string" ? o.ts : "";
    if (o.kind === "note" && o.noteKind === "ceiling") {
      const txt = String(o.text ?? "").trim(), pct = typeof o.ceilingPct === "number" ? o.ceilingPct : typeof o.roofPct === "number" ? o.roofPct : Number(ROOF_RE.exec(txt)?.[1] ?? NaN);
      const tgt = String(o.target ?? txt), stems = leverFamily(tgt, txt).stems;
      if (!stems.length && tgt) { const s = kernelStem(tgt); if (s) stems.push(s); }
      addCeiling(stems, pct, src, ts);
      if (txt && (pct >= 80 || /\b(?:closed|roof|ceiling|bw[- ]?bound|only fewer bytes)\b/i.test(txt))) {
        const f = extractFeatures({ lever: tgt, text: txt, workspace: ws, roofPct: Number.isFinite(pct) ? pct : undefined, defaultRung: "server" });
        if (f.kernelKind !== "other" || stems.some((s) => s.length >= 4)) {
          observations.push({ id: String(o.id ?? src), ts, source: src, origin: "experiments", workspace: ws, lever: first(tgt, 70), outcome: (pct >= 95 || /\bclosed\b/i.test(txt)) ? "rejected" : "inconclusive", summary: first(txt), roofPct: f.roofPct, roofSource: f.roofPct !== undefined ? src : undefined, ownRoof: f.roofPct !== undefined, partScope: true, partKind: "ceiling", partTags: [f.kernelKind, ...f.concerns], features: f });
          byOrigin.experiments++;
        }
      }
      return;
    }
    if (o.kind === "note" && o.noteKind === "gotcha") {
      const txt = String(o.text ?? "").trim(); if (!txt) return;
      observations.push({ id: String(o.id ?? src), ts, source: src, origin: "experiments", workspace: ws, lever: String(o.target ?? first(txt, 60)), outcome: "gotcha", summary: first(txt), features: extractFeatures({ lever: String(o.target ?? ""), text: txt, workspace: ws, defaultRung: "bench" }) });
      return void byOrigin.experiments++;
    }
    if (o.kind === "note" && o.noteKind === "idea") {
      const txt = String(o.text ?? "").trim(), tgt = String(o.target ?? "").trim();
      if (!txt) return;
      const lv = tgt ? `${tgt}: ${first(txt, 70)}` : first(txt, 80), key = dk(ws, lv, ts, "open");
      if (seen.has(key)) return;
      seen.add(key);
      observations.push({ id: String(o.id ?? src), ts, source: src, origin: "experiments", workspace: ws, lever: lv, outcome: "open", summary: first(txt), features: extractFeatures({ lever: tgt, mechanism: first(txt, 140), text: txt, workspace: ws, defaultRung: "paper" }) });
      return void byOrigin.experiments++;
    }
    if (o.kind !== "lever") return;
    const outcome = String(o.outcome ?? "open") as ObsOutcome;
    const lever = String(o.lever ?? "").trim(), reason = String(o.reason ?? o.text ?? "").trim();
    if (!["kept", "rejected", "inconclusive", "open"].includes(outcome) || (!lever && !reason)) return;
    const mechanism = typeof o.mechanism === "string" ? o.mechanism.trim() : undefined;
    const f = extractFeatures({ lever, mechanism, kernel: Array.isArray(o.family) ? o.family.map(String).join(" ") : "", workspace: ws, text: `${reason} ${o.evidence ?? ""}`, stage: typeof o.stage === "string" ? o.stage : parseStage(reason) ?? "", roofPct: typeof o.roofPct === "number" && o.roofPct > 0 ? o.roofPct : undefined, defaultRung: outcome === "open" ? "paper" : outcome === "kept" ? "server" : "bench" });
    seen.add(dk(ws, lever, ts, outcome));
    if (f.roofPct !== undefined && f.stems.length) addCeiling(f.stems, f.roofPct, src, ts);
    const pw = outcome === "rejected" && PART_WIDE_RE.test(`${lever} ${reason}`);
    observations.push({ id: String(o.id ?? src), ts, source: src, origin: "experiments", workspace: ws, lever, outcome, summary: first(reason || mechanism || lever), mechanism, heldFixed: labelOf(reason, HELD_RE) ?? (o.conditions ? JSON.stringify(o.conditions) : undefined), disproof: labelOf(reason, DISPROOF_RE), effect: parseEffect(reason), gainPct: gainOf({ gainPct: typeof o.gainPct === "number" ? o.gainPct : undefined, reason }), roofPct: f.roofPct, roofSource: f.roofPct !== undefined ? src : undefined, ownRoof: f.roofPct !== undefined, ...(pw ? { partScope: true, partKind: "closed" as const, partTags: [f.kernelKind, ...f.concerns] } : {}), features: f });
    byOrigin.experiments++;
  });

  for (const file of disc.doors) scan(file, false, undefined, (d, src, ws) => {
    const ts = typeof d.ts === "string" ? d.ts : "", lever = String(d.lever ?? "").trim(), result = String(d.result ?? "").trim();
    if (!lever && !result) return;
    const outcome: ObsOutcome = d.outcome === "noise" ? "inconclusive" : "rejected", dws = String(d.workspace ?? ws), key = dk(dws, lever, ts, outcome);
    if (seen.has(key)) return;
    seen.add(key);
    const ks = [...(Array.isArray(d.kernels) ? d.kernels : []), ...(Array.isArray(d.newKernels) ? d.newKernels : [])].map((k) => `@${k}`).join(" ");
    const mechanism = typeof d.mechanism === "string" ? d.mechanism : undefined;
    const f = extractFeatures({ lever, mechanism, kernel: ks, workspace: dws, text: `${result} ${d.disproof ?? ""}`, stage: String(d.stage ?? ""), roofPct: typeof d.roofPct === "number" ? d.roofPct : undefined, defaultRung: "bench" });
    const pw = outcome === "rejected" && PART_WIDE_RE.test(`${lever} ${result}`);
    observations.push({ id: String(d.trial ?? src), ts, source: src, origin: "closed-doors", workspace: dws, lever, outcome, summary: first(result || lever), mechanism, heldFixed: typeof d.heldFixed === "string" ? d.heldFixed : labelOf(result, HELD_RE), disproof: typeof d.disproof === "string" ? d.disproof : labelOf(result, DISPROOF_RE), effect: typeof d.effect === "string" ? d.effect : parseEffect(result), roofPct: f.roofPct, roofSource: f.roofPct !== undefined ? src : undefined, ownRoof: f.roofPct !== undefined, ...(pw ? { partScope: true, partKind: "closed" as const, partTags: [f.kernelKind, ...f.concerns] } : {}), features: f });
    byOrigin["closed-doors"]++;
  });

  for (const file of recFiles) scan(file, false, path.basename(file), (raw, src) => {
    const r = raw as unknown as Recipe;
    if (!r.workspace || !r.lever) return;
    const key = dk(r.workspace, r.lever, r.ts ?? "", "kept");
    if (seen.has(key)) return;
    seen.add(key);
    const where = Array.isArray(r.where) ? r.where.map((w) => `@${w}`).join(" ") : "";
    observations.push({ id: src, ts: r.ts ?? "", source: src, origin: "recipes", workspace: r.workspace, lever: r.lever, outcome: "kept", summary: first(r.what || r.lever), heldFixed: r.conditions, gainPct: r.gainPct, effect: r.gainPct !== undefined ? `+${r.gainPct}%` : undefined, features: extractFeatures({ lever: r.lever, mechanism: r.what, kernel: where, workspace: r.workspace, text: `${r.what ?? ""} ${r.conditions ?? ""} ${r.model ?? ""}`, defaultRung: "server" }) });
    byOrigin.recipes++;
  });

  for (const file of disc.lessons) {
    let parsed: LessonsStore;
    try { parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as LessonsStore; } catch { tornLines++; continue; }
    if (!parsed || parsed.format !== LESSONS_FORMAT_VERSION) continue;
    filesRead++;
    const label = file.split(path.sep).slice(-2).join("/"), proj = parsed.project ?? path.basename(path.dirname(file));
    for (const [i, d] of (Array.isArray(parsed.closed) ? parsed.closed : []).entries()) {
      const part = String(d.part ?? "all").toLowerCase(), what = String(d.what ?? "").trim(), because = String(d.because ?? "").trim();
      if (!what) continue;
      const src = `${label}#closed:${d.id ?? i + 1}`, rests = Array.isArray(d.rests_on) ? d.rests_on.join("; ") : undefined;
      const f = extractFeatures({ lever: what, kernel: part, text: `${because} ${rests ?? ""} ${d.when ?? ""} ${d.measured_on ?? ""}`, gpu: d.measured_on, workspace: d.project ?? proj, defaultRung: "server" });
      observations.push({ id: src, ts: "", source: src, origin: "lessons", workspace: d.project ?? proj, lever: what, outcome: /reopen/i.test(String(d.state ?? "")) ? "inconclusive" : "rejected", summary: first(`${what} — ${because}`), heldFixed: rests, disproof: because, partScope: true, partKind: "closed", partTags: [part, f.kernelKind, ...f.concerns], reopenHints: Array.isArray(d.reopened_by) && d.reopened_by.length ? d.reopened_by : undefined, features: f });
      byOrigin.lessons++;
    }
    for (const l of Array.isArray(parsed.lessons) ? parsed.lessons : []) {
      const id = String(l.id ?? "").trim(), now = String(l.now ?? "").trim();
      if (!id || !now) continue;
      const src = `${label}#lesson:${id}`, concerns = Array.isArray(l.concerns) ? l.concerns.map((c) => String(c).toLowerCase()) : [];
      const holds = Array.isArray(l.holds_if) ? l.holds_if.join("; ") : undefined;
      const f = extractFeatures({ lever: id, kernel: concerns.join(" "), text: `${now} ${l.was?.text ?? ""} ${holds ?? ""} ${l.measured_on ?? ""}`, gpu: l.measured_on, workspace: l.project ?? proj, defaultRung: l.class === "proven" || l.class === "conditional" ? "server" : "paper" });
      observations.push({ id: src, ts: "", source: src, origin: "lessons", workspace: l.project ?? proj, lever: id, outcome: "open", summary: first(`${now}${l.was?.text ? ` (was: ${l.was.text})` : ""}`), heldFixed: holds, partScope: true, partKind: "lesson", partTags: [...concerns, f.kernelKind, ...f.concerns], features: f });
      byOrigin.lessons++;
    }
  }

  for (const obs of observations) if (obs.roofPct === undefined) for (const s of obs.features.stems) {
    const c = ceilings.get(s); if (c) { obs.roofPct = c.roofPct; obs.roofSource = c.source; obs.ownRoof = false; break; }
  }
  return { observations, ceilings, filesRead, tornLines, byOrigin, elapsedMs: Math.round(performance.now() - t0) };
}
