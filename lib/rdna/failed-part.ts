/** Advisory-only failed-part notices (never stops, delays, or reorders any job); unknown parts stay "unknown". */
import * as fs from "node:fs";
import * as path from "node:path";
import { markRdnaDegraded, readRdnaEvents, type RdnaConcludedEvent, type RdnaProposedEvent } from "./events.ts";
import { traceEmit } from "../shared.ts";

export interface PackagePartsRecord { pkg: string; parts: string[] | null; builtAt?: string }
export interface NegativeVerdict { part: string; test: string; date: string; workload: string; context: string; noteId?: string }
const norm = (s: string) => s.trim().toLowerCase().replace(/^@/, "");
const pkgsDir = (sd: string) => path.join(sd, "packages");
const defaultAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };
const uniqDirs = (sd: string, extra: string[] = []) => [...new Set([sd, ...extra].map((d) => path.resolve(d)))];
const ctxText = (part: string, comps: unknown) => { const rest = Array.isArray(comps) ? comps.map(String).filter((p) => norm(p) !== norm(part)) : []; return rest.length ? `together with ${rest.join(", ")}` : "alone"; };
export function guardFailedPart<T>(stateDir: string, phase: string, fn: () => T): T | undefined {
  try { return fn(); } catch (e) { markRdnaDegraded(stateDir, e); traceEmit("failed_part_error", { phase, error: String((e as Error)?.message ?? e).slice(0, 300) }); return undefined; }
}

/** Record (or mark null = unknown) the optional parts list for a built package. */
export function recordPackageParts(stateDir: string, pkg: string, parts: string[] | null, builtAt = new Date().toISOString()): void {
  fs.mkdirSync(pkgsDir(stateDir), { recursive: true });
  fs.writeFileSync(path.join(pkgsDir(stateDir), `${pkg.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80)}.json`), JSON.stringify({ pkg, parts, builtAt }) + "\n");
}

/** Read built packages and parts lists from `<stateDir>/packages/*.json` and R1 proposed events. */
export function readPackages(stateDir: string, extra: string[] = []): PackagePartsRecord[] {
  const byPkg = new Map<string, PackagePartsRecord>();
  for (const sd of uniqDirs(stateDir, extra)) {
    const dir = pkgsDir(sd);
    if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir).sort()) if (f.endsWith(".json")) try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8"));
      if (typeof r?.pkg === "string") byPkg.set(r.pkg, { pkg: r.pkg, parts: Array.isArray(r.parts) ? r.parts.map(String) : null, builtAt: r.builtAt });
    } catch { /* ignore */ }
    for (const e of readRdnaEvents(sd).events) {
      if (e.type !== "proposed" || !e.pkg) continue;
      const cur = byPkg.get(e.pkg);
      if (!cur || (cur.parts === null && Array.isArray(e.parts)))
        byPkg.set(e.pkg, { pkg: e.pkg, parts: Array.isArray(e.parts) ? e.parts.map(String) : cur?.parts ?? null, builtAt: cur?.builtAt ?? e.ts });
    }
  }
  return [...byPkg.values()].sort((a, b) => a.pkg.localeCompare(b.pkg));
}

/** Collect parts whose latest conclusive verdict (kept vs rejected) is negative. */
export function negativeVerdicts(stateDir: string, extra: string[] = []): NegativeVerdict[] {
  const seen = new Set<string>(), dirs = uniqDirs(stateDir, extra), latest = new Map<string, { ms: number; neg?: NegativeVerdict }>();
  const prop = new Map<string, RdnaProposedEvent>(), conc: RdnaConcludedEvent[] = [];
  const put = (part: string, ts: string | undefined, neg?: NegativeVerdict) => {
    const k = norm(part), n = Date.parse(String(ts || "")), ms = Number.isFinite(n) ? n : -1, cur = latest.get(k);
    if (k && (!cur || ms >= cur.ms)) latest.set(k, { ms, neg });
  };
  for (const sd of dirs) for (const e of readRdnaEvents(sd).events) e.type === "proposed" ? prop.set(e.runId, e) : e.type === "concluded" && conc.push(e);
  for (const c of conc) {
    if ((c.outcome !== "rejected" && c.outcome !== "kept") || typeof c.lever !== "string" || !c.lever || (c.noteId && seen.has(c.noteId))) continue;
    if (c.noteId) seen.add(c.noteId);
    const link = (Array.isArray(c.runs) ? c.runs : []).map((r) => prop.get(r?.runId)).find(Boolean);
    put(c.lever, c.ts, c.outcome === "rejected" ? { part: c.lever, test: c.stage || link?.jobName || link?.stage || link?.tag || "unknown test", date: String(c.ts || "").slice(0, 10) || "unknown", workload: c.workload || link?.workload || (link?.targetSet?.length ? link.targetSet.join("+") : "unknown"), context: ctxText(c.lever, c.withParts ?? link?.parts), noteId: c.noteId } : undefined);
  }
  for (const sd of dirs) {
    const lf = path.join(sd, "experiments.jsonl");
    if (fs.existsSync(lf)) for (const line of fs.readFileSync(lf, "utf-8").split("\n")) if (line.trim()) try {
      const e = JSON.parse(line);
      if (e.kind === "lever" && (e.outcome === "rejected" || e.outcome === "kept") && typeof e.lever === "string" && e.lever && (!e.id || !seen.has(e.id))) { if (e.id) seen.add(e.id); put(e.lever, e.ts, e.outcome === "rejected" ? { part: e.lever, test: e.stage || "unknown test", date: String(e.ts || "").slice(0, 10) || "unknown", workload: e.workload || "unknown", context: ctxText(e.lever, e.withParts), noteId: e.id } : undefined); }
    } catch { /* ignore */ }
  }
  return [...latest.values()].flatMap((v) => (v.neg ? [v.neg] : []));
}
const pkgFromCmd = (cmd: string | undefined, known: Map<string, PackagePartsRecord>) => !cmd ? undefined : /\bpkgs\/([A-Za-z0-9_.-]+)\b/.exec(cmd)?.[1] ?? [...known.keys()].find((k) => cmd.includes(k));

/** Advisory notice on negative verdict: lists built packages and waiting jobs containing the part. */
export function noticeOnNegativeVerdict(stateDir: string, part: string, opts: { extraStateDirs?: string[]; alive?: (pid: number) => boolean } = {}) {
  return guardFailedPart(stateDir, "verdict", () => {
    const key = norm(part);
    if (!key) return { packages: [] as string[], waitingJobs: [] as string[], unknownPackages: [] as string[] };
    const pkgs = readPackages(stateDir, opts.extraStateDirs), byPkg = new Map(pkgs.map((p) => [p.pkg, p]));
    const packages = pkgs.filter((p) => p.parts?.some((x) => norm(x) === key)).map((p) => p.pkg);
    const unknownPackages = pkgs.filter((p) => p.parts === null).map((p) => p.pkg);
    const pkgHit = new Set(packages), waiting = new Set<string>(), alive = opts.alive ?? defaultAlive;
    for (const sd of uniqDirs(stateDir, opts.extraStateDirs)) {
      const jdir = path.join(sd, "jobs");
      if (fs.existsSync(jdir)) for (const f of fs.readdirSync(jdir).sort()) if (f.endsWith(".meta") && !fs.existsSync(path.join(jdir, `${f.slice(0, -5)}.exit`))) try {
        const m = JSON.parse(fs.readFileSync(path.join(jdir, f), "utf-8"));
        if (typeof m.pid === "number" && !alive(m.pid)) continue;
        const pName = m.pkg ?? pkgFromCmd(m.cmd, byPkg);
        if ((pName && pkgHit.has(pName)) || (Array.isArray(m.parts) && m.parts.some((x: string) => norm(x) === key))) waiting.add(m.name || f.slice(0, -5));
      } catch { /* ignore */ }
      const evs = readRdnaEvents(sd).events;
      const ended = new Set(evs.filter((e) => (e.type === "measured" || e.type === "cancelled") && e.runId).map((e) => e.runId!));
      for (const e of evs) if (e.type === "proposed" && !ended.has(e.runId) && ((e.pkg && pkgHit.has(e.pkg)) || e.parts?.some((x) => norm(x) === key))) waiting.add(e.jobName || e.tag || e.runId);
    }
    const waitingJobs = [...waiting].sort();
    if (!packages.length && !waitingJobs.length && !unknownPackages.length) return { packages, waitingJobs, unknownPackages };
    const text = [`Notice (advisory): ${part} got a negative verdict.`, ...(packages.length ? [`  Built packages containing ${part}: ${packages.join(", ")}`] : []), ...(waitingJobs.length ? [`  Waiting jobs containing ${part}: ${waitingJobs.join(", ")}`] : []), ...(unknownPackages.length ? [`  Built packages with unknown parts: ${unknownPackages.join(", ")}`] : []), "  (advisory only — nothing stopped, delayed, or reordered)"].join("\n");
    return { packages, waitingJobs, unknownPackages, text };
  }) ?? { packages: [] as string[], waitingJobs: [] as string[], unknownPackages: [] as string[] };
}

/** Advisory notice when a package queues: lists failed parts (or "unknown" without a parts list). */
export function noticeOnPackageQueued(stateDir: string, req: { pkg?: string; parts?: string[] | null; cmd?: string }, opts: { extraStateDirs?: string[] } = {}) {
  return guardFailedPart(stateDir, "queued", () => {
    const pkgs = readPackages(stateDir, opts.extraStateDirs), byPkg = new Map(pkgs.map((p) => [p.pkg, p]));
    const pkg = req.pkg ?? pkgFromCmd(req.cmd, byPkg);
    if (!pkg && req.parts === undefined) return { status: "none" as const, failedParts: [] as NegativeVerdict[] };
    const parts = Array.isArray(req.parts) ? req.parts : req.parts === null ? null : (pkg ? byPkg.get(pkg)?.parts ?? null : null);
    if (parts === null) return { status: "unknown" as const, failedParts: [] as NegativeVerdict[], text: `Notice (advisory): package ${pkg ?? "(unnamed)"} parts: unknown (no parts list); job queued without delay.` };
    const partKeys = new Set(parts.map(norm));
    const failedParts = negativeVerdicts(stateDir, opts.extraStateDirs).filter((v) => partKeys.has(norm(v.part)));
    if (!failedParts.length) return { status: "clean" as const, failedParts: [] as NegativeVerdict[] };
    return {
      status: "failed-parts" as const, failedParts,
      text: [`Notice (advisory): package ${pkg ?? "(unnamed)"} contains part(s) with a negative verdict:`, ...failedParts.map((v) => `  - ${v.part}: failed ${v.test} on ${v.date} (workload: ${v.workload}, ${v.context})`), "  (advisory only — job queued without delay; a part that failed alone may behave differently in combination)"].join("\n"),
    };
  }) ?? { status: "none" as const, failedParts: [] as NegativeVerdict[] };
}
