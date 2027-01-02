/**
 * What the user wants of this project, kept where no compaction, restart or change of model loses it (docs/profiles.md
 * "The campaign file"): the profile they chose, the phase it is in, and what they put first for a time. One line per
 * change, nothing is rewritten, in STATE/campaign.jsonl or the file that `intent.file` names, which lanes of one project
 * share. It is read when it is needed, so what has expired needs no process to end it.
 *
 * A line has no field for money, models, permissions or checks: steering cannot grant any.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { HARNESS_ROOT, type LoomConfig } from "./config.ts";
import { CHANGED } from "./inbox.ts";
import { type Phase, type Profile, ProfileSchema, loadProfile, maxLossPct, profileErrors } from "./intent.ts";
import type { LoadOpts } from "./routing/load.ts";

const Iso = Type.String({ pattern: "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d+)?Z$" });
const Ids = Type.Array(Type.String({ minLength: 1 }), { minItems: 1 });
const said = { ts: Iso, by: Type.String({ minLength: 1 }), say: Type.Optional(Type.String()) };
/** A line as it may stand in the file; what is not one is counted and said, never half used. */
const LineSchema = Type.Union([
  Type.Object({ ...said, type: Type.Literal("profile"), profile: ProfileSchema }),
  Type.Object({ ...said, type: Type.Literal("phase"), phase: Type.String({ minLength: 1 }) }),
  Type.Object({ ...said, type: Type.Literal("focus"), workloads: Ids, protect: Type.Optional(Ids), until: Iso }),
  Type.Object({ ...said, type: Type.Literal("resume") }),
]);

interface Said {
  ts: string;
  /** Who wrote it: "user" from a terminal, else a role. */
  by: string;
  /** The user's own words, when somebody else wrote it down. */
  say?: string;
}

export type CampaignLine = Said &
  (
    | { type: "profile"; profile: Profile }
    | { type: "phase"; phase: string }
    /** First for a time: these workloads; the project's guard margin counts for those in `protect` meanwhile. */
    | { type: "focus"; workloads: string[]; protect?: string[]; until: string }
    /** Back to the profile: what was put first before this no longer counts. */
    | { type: "resume" }
  );

export interface Intent {
  profile: Profile;
  /** Who chose it and when; "loom-distro.json" for the project's default. */
  set: Said;
  phase: Phase;
  focus?: Extract<CampaignLine, { type: "focus" }>;
  /** Every workload, in the order it matters now. */
  order: string[];
  /** Lines of the file that could not be read: a wish of the user may be among them. */
  unreadable: number;
}

type Cfg = Pick<LoomConfig, "stateDir" | "intent">;

export const campaignFile = (cfg: Cfg): string => cfg.intent.file ?? path.join(cfg.stateDir, "campaign.jsonl");

export function readLines(file: string): { lines: CampaignLine[]; unreadable: number } {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  let unreadable = 0;
  const lines = text.split("\n").flatMap((l) => {
    if (!l.trim()) return [];
    try {
      const x = JSON.parse(l);
      if (Value.Check(LineSchema, x) && (x.type !== "profile" || !profileErrors(x.profile).length)) return [x as CampaignLine];
    } catch {
      // counted below
    }
    unreadable++;
    return [];
  });
  return { lines, unreadable };
}

export const defaultLoad = (): LoadOpts => ({ root: HARNESS_ROOT });

/**
 * What the user wants at `now`, by the lines written until then; undefined when nobody chose a profile for this project.
 * Throws when that cannot be said: a profile that is not there, or nothing but lines that cannot be read.
 */
export function intentOf(cfg: Cfg, now: Date, load: LoadOpts = defaultLoad()): Intent | undefined {
  const { lines: all, unreadable } = readLines(campaignFile(cfg));
  const lines = all.filter((l) => l.ts <= now.toISOString());
  const at = lines.findLastIndex((l) => l.type === "profile");
  const chosen = at >= 0 ? (lines[at] as Extract<CampaignLine, { type: "profile" }>) : undefined;
  if (!chosen && !cfg.intent.profile) {
    if (unreadable) throw new Error(`${unreadable} line(s) of ${campaignFile(cfg)}, and no other one chooses a profile`);
    return undefined;
  }
  const profile = chosen?.profile ?? loadProfile(cfg.intent.profile!, load);
  // A new profile starts over: the phase and the focus were the old one's.
  const since = lines.slice(at + 1);
  const named = since.findLast((l) => l.type === "phase")?.phase;
  const phase = profile.phases.find((f) => f.name === named) ?? profile.phases[0];
  const last = since.findLast((l) => l.type === "focus" || l.type === "resume");
  const focus = last?.type === "focus" && last.until > now.toISOString() ? last : undefined;
  const from = profile.phases.indexOf(phase);
  const order = [...(focus?.workloads ?? []), ...[...profile.phases.slice(from), ...profile.phases.slice(0, from)].flatMap((f) => f.workloads), ...Object.keys(profile.workloads)];
  return { profile, set: chosen ? { ts: chosen.ts, by: chosen.by, ...(chosen.say ? { say: chosen.say } : {}) } : { ts: "", by: "loom-distro.json" }, phase, ...(focus ? { focus } : {}), order: [...new Set(order)], unreadable };
}

/**
 * What a workload may lose now. Where both are set, the tighter one counts: a focus can protect what the profile lets
 * go, never the other way round.
 */
export function mayLose(i: Intent, id: string): { free: boolean; guard: boolean; maxPct?: number } {
  const own = maxLossPct(i.profile, id);
  const watched = !!i.focus?.protect?.includes(id);
  return { free: own === null && !watched, guard: own === undefined || watched, ...(typeof own === "number" ? { maxPct: own } : {}) };
}

/** "3h", "90m", "2d" from now; undefined for anything else. */
export function until(span: string, now: Date): string | undefined {
  const m = /^(\d+(?:\.\d+)?)([mhd])$/.exec(span.trim());
  const ms = m ? Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"] : 0;
  return ms > 0 && ms <= 30 * 86_400_000 ? new Date(now.getTime() + ms).toISOString() : undefined;
}

/** Add a line, checked against what it changes. */
export function steer(cfg: Cfg, line: CampaignLine, load: LoadOpts = defaultLoad()): void {
  if (line.type === "profile") {
    const errors = profileErrors(line.profile);
    if (errors.length) throw new Error(errors.join("\n"));
  } else {
    const i = intentOf(cfg, new Date(line.ts), load);
    if (!i) throw new Error("this project has no profile yet: loom-pi campaign set NAME (loom-pi profiles lists them)");
    if (line.type === "phase" && !i.profile.phases.some((f) => f.name === line.phase)) throw new Error(`${i.profile.name} has no phase ${line.phase} (${i.profile.phases.map((f) => f.name).join(", ")})`);
    if (line.type === "focus") for (const w of [...line.workloads, ...(line.protect ?? [])]) if (!i.profile.workloads[w]) throw new Error(`${i.profile.name} has no workload ${w} (${Object.keys(i.profile.workloads).join(", ")})`);
  }
  const f = campaignFile(cfg);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  // A line that was cut off (a full disk, an editor) keeps to itself.
  const whole = !fs.existsSync(f) || fs.statSync(f).size === 0 || fs.readFileSync(f, "utf-8").endsWith("\n");
  fs.appendFileSync(f, `${whole ? "" : "\n"}${JSON.stringify(line)}\n`);
}

const when = (iso: string) => `${iso.slice(5, 16).replace("T", " ")} UTC`;
const words = (s: Said) => (s.say ? `, in the user's words: "${s.say.replace(/\s+/g, " ").slice(0, 200)}"` : "");
const BY = { order: "in this order", limit: "the farthest from its hardware limit first", weights: "by weight" } as const;
const phaseText = (f: Phase) => `${f.name} (${f.workloads.join(", ")}${f.workloads.length > 1 ? `; ${BY[f.by ?? "order"]}` : ""})`;

/** What every assignment starts with: at most twelve lines. */
export function intentLines(i: Intent): string[] {
  const { profile: p, phase } = i;
  const later = p.phases.slice(p.phases.indexOf(phase) + 1);
  const all = Object.keys(p.workloads).map((w) => ({ w, ...mayLose(i, w) }));
  const free = all.filter((x) => x.free).map((x) => x.w);
  const limits = all.filter((x) => x.maxPct !== undefined).map((x) => `${x.w} ${x.maxPct}%`);
  const held = i.focus?.protect ?? [];
  const lines = [
    `What this project is to be made fast for: ${p.name} v${p.version}, ${p.description} Set by ${i.set.by === "user" ? "the user" : i.set.by}${i.set.ts ? ` ${when(i.set.ts)}` : ""}${words(i.set)}.`,
    ...(i.focus ? [`First until ${when(i.focus.until)}: ${i.focus.workloads.join(", ")}${words(i.focus)}. Then what follows again.`] : []),
    `Now: ${phaseText(phase)}.${later.length ? ` Later: ${later.map(phaseText).join("; ")}.` : ""}`,
    `Every workload is protected: it may lose no more than ${limits.length ? `${limits.join(", ")}, the others ` : ""}the project's guard margin.${free.length ? ` May get slower: ${free.join(", ")}.` : ""}${held.length ? ` Until then the guard margin counts for ${held.join(", ")} too, whatever else is said of it.` : ""}`,
    "The goal is the most that can be verified. A reference or a checkpoint that is reached ends nothing.",
    ...(p.constraints?.length ? [`Has to hold: ${p.constraints.slice(0, 6).join("; ").slice(0, 600)}.`] : []),
    ...(p.research?.lossy === "never" ? ["No lossy changes."] : p.research?.lossy === "propose" ? ["A lossy change is proposed with its measured effect, never made by yourself."] : []),
    ...(i.unreadable ? [`${i.unreadable} line(s) of the campaign file cannot be read: tell the user.`] : []),
    "This changes no budget, permission or check. Work that serves a later phase is fine when nothing better is open for this one.",
  ];
  return lines.map((l) => l.replace(/\s+/g, " ").slice(0, 1200));
}

/** One constraint for work that is handed over with a sheet of its own: what comes first now, and what may not be lost. */
export function intentConstraint(cfg: Cfg, now: Date, load: LoadOpts = defaultLoad()): string | undefined {
  try {
    const i = intentOf(cfg, now, load);
    return i && intentLines(i).filter((l) => /^(First until|Now:|Every workload)/.test(l)).join(" ");
  } catch {
    return undefined; // the lane itself is told that it cannot be read
  }
}

/**
 * The lines as one text; why there are none when they cannot be read; undefined without a profile. `at`: as it was then.
 * An agent's prompt has it as of its session's start or last compaction, as the standing rules are (extensions/
 * supervise.ts): a change in between comes as a message, and costs no cache.
 */
export function intentBrief(cfg: Cfg, at: string | Date = new Date(), load: LoadOpts = defaultLoad()): string | undefined {
  try {
    const i = intentOf(cfg, new Date(at), load);
    return i && intentLines(i).join("\n");
  } catch (e) {
    return `What this project is to be made fast for cannot be read: ${(e as Error).message.split("\n")[0].slice(0, 300)}. Tell the user.`;
  }
}

export const USAGE = `usage: loom-pi campaign [status] [--json] | set PROFILE | phase NAME | steer --focus WORKLOAD[,...] --for 3h [--protect WORKLOAD[,...]] | resume-profile
  by anybody but the user at a terminal, each change needs --say "the user's words"`;

export interface CampaignIo {
  cfg: LoomConfig;
  load?: LoadOpts;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  /** The user at a terminal (lib/inbox.ts atTerminal), and who it is otherwise. */
  person: boolean;
  sender: string;
  out: (s: string) => void;
  /** Tells the running lanes of this campaign (lib/inbox.ts post). */
  tell?: (text: string) => void;
}

type Opts = Record<string, string[] | true | undefined> & { _: string[] };

/** `loom-pi campaign`: show what is wanted now, and change it. Returns the exit code. */
export function campaignCmd(o: Opts, io: CampaignIo): number {
  const [sub = "status", name] = o._;
  const load = io.load ?? defaultLoad();
  const one = (k: string) => (Array.isArray(o[k]) ? (o[k] as string[]).at(-1) : undefined);
  const list = (k: string) => (one(k) ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const now = io.now();
  if (sub !== "status") {
    // What is wanted is the user's to say. Somebody who passes it on writes down their words; a lane works by it.
    if (io.env.LOOM_DISTRO_ROOT) throw new Error("a lane does not change what the user wants: propose it with loom_ask_user");
    const say = one("--say");
    if (!io.person && !say) throw new Error(`only the user changes this; passing it on needs their words: --say "..."\n${USAGE}`);
    const said: Said = { ts: now.toISOString(), by: io.sender, ...(say ? { say } : {}) };
    if (sub === "set" && name) steer(io.cfg, { ...said, type: "profile", profile: loadProfile(name, load) }, load);
    else if (sub === "phase" && name) steer(io.cfg, { ...said, type: "phase", phase: name }, load);
    else if (sub === "resume-profile") steer(io.cfg, { ...said, type: "resume" }, load);
    else if (sub === "steer" && list("--focus").length) {
      const end = until(one("--for") ?? "", now);
      if (!end) throw new Error("--for takes a time such as 90m, 3h or 2d, at most 30 days; for good it is a profile: loom-pi campaign set NAME");
      steer(io.cfg, { ...said, type: "focus", workloads: list("--focus"), ...(list("--protect").length ? { protect: list("--protect") } : {}), until: end }, load);
    } else throw new Error(USAGE);
    io.tell?.(`${CHANGED} ${intentBrief(io.cfg, now, load)}`);
  }
  const i = intentOf(io.cfg, now, load);
  if (o["--json"]) io.out(JSON.stringify(i ?? null, null, 2));
  else io.out(i ? `${intentLines(i).join("\n")}\n\nOrder now: ${i.order.join(", ")}\nFile: ${campaignFile(io.cfg)}` : "This project has no profile. loom-pi profiles lists them, loom-pi campaign set NAME chooses one.");
  return 0;
}

/** The state folders of the lanes that share a campaign file: this one, and of `dirs` those that name the same file. */
export function lanesOf(cfg: LoomConfig, dirs: string[], load: (dir: string) => LoomConfig): string[] {
  const other = dirs.flatMap((d) => {
    try {
      const c = load(d);
      return campaignFile(c) === campaignFile(cfg) ? [c.stateDir] : [];
    } catch {
      return []; // a lane whose folder is gone
    }
  });
  return [...new Set([cfg.stateDir, ...other])];
}
