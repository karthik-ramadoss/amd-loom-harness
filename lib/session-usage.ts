/**
 * Unified read-only session usage and knowledge-shown reader (T4) across:
 *   - pi: `.loom-distro/trace/events-*.jsonl` and `~/.pi/agent/sessions/<encoded>/*.jsonl`
 *   - Claude Code: `~/.claude/projects/<encoded>/*.jsonl` and `<session>/subagents/*.jsonl`
 *   - agy: `~/.gemini/antigravity-cli/conversation_summaries.db` + `brain/<id>/.system_generated/logs/transcript.jsonl`
 *   - Codex: `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` (default `~/.codex`), the workspace's by `session_meta.cwd`
 *
 * Strictly read-only, error-swallowing (never throws on missing/corrupt files), and privacy-safe:
 * no prompt text, assistant answer text, thinking text, or raw tool outputs are returned.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type SessionCli = "pi" | "claude" | "agy" | "codex";

export type KnowledgeKind =
  | "knowledge_doc"
  | "lead"
  | "status"
  | "profile"
  | "know_find"
  | "kb_route"
  | "advice";

export interface UsageTurn {
  tsMs: number;
  ts: string;
  cli: SessionCli;
  session: string;
  model?: string;
  /** Uncached / new input tokens. */
  input: number;
  /** Cached input tokens read. */
  cacheRead: number;
  /** Cache creation tokens (0 for CLIs/providers that do not separate cache-write tokens, e.g. agy). */
  cacheWrite: number;
  /** 5-minute cache creation tokens when separated (defaults to cacheWrite - cacheWrite1h). */
  cacheWrite5m?: number;
  /** 1-hour cache creation tokens (e.g. Claude Code `usage.cache_creation.ephemeral_1h_input_tokens`). */
  cacheWrite1h?: number;
  /** Output tokens (includes thinking tokens where the CLI combines them, e.g. agy). */
  output: number;
  /** Turn duration in ms when recorded by the CLI. */
  durationMs?: number;
  /** True for compaction / checkpoint summarization turns. */
  compaction?: boolean;
  /** True for subagent sessions (Claude subagents, agy child conversations, Codex subagent threads). */
  subagent?: boolean;
}

export interface KnowledgeEvent {
  tsMs: number;
  ts: string;
  kind: KnowledgeKind;
  /** Safe short label only (tool or doc name; never prompt/answer/command text). */
  label: string;
  source: "trace" | SessionCli;
}

export interface SessionRoots {
  /** Override `~/.pi/agent/sessions` (pass `null` to skip). */
  piSessionsDir?: string | null;
  /** Override `~/.claude/projects` (pass `null` to skip). */
  claudeProjectsDir?: string | null;
  /** Override `~/.gemini/antigravity-cli` (pass `null` to skip). */
  agyDir?: string | null;
  /** Override Codex's `sessions` folder, `$CODEX_HOME/sessions` (pass `null` to skip). */
  codexSessionsDir?: string | null;
}

/** One CLI's sessions, and of them one (`session`) or those that began at or after `sinceMs`. */
export interface SessionFilter {
  cli: SessionCli;
  session?: string;
  sinceMs?: number;
}

export interface SessionActivity {
  workspace: string;
  clis: SessionCli[];
  turns: UsageTurn[];
  knowledge: KnowledgeEvent[];
  sources: {
    traceFiles: number;
    piSessions: number;
    claudeSessions: number;
    claudeSubagents: number;
    agyConversations: number;
    codexSessions: number;
  };
  warnings: string[];
}

export const defaultSessionRoots = (home = os.homedir(), env: NodeJS.ProcessEnv = process.env): Required<SessionRoots> => ({
  piSessionsDir: path.join(home, ".pi", "agent", "sessions"),
  claudeProjectsDir: path.join(home, ".claude", "projects"),
  agyDir: path.join(home, ".gemini", "antigravity-cli"),
  codexSessionsDir: path.join(env.CODEX_HOME || path.join(home, ".codex"), "sessions"),
});

function resolvePathVariants(p: string): string[] {
  const abs = path.resolve(p);
  try {
    const real = fs.realpathSync(abs);
    return real === abs ? [abs] : [abs, real];
  } catch {
    return [abs];
  }
}

export const encodeClaudeProjectDir = (wsPath: string): string =>
  wsPath.replace(/[^A-Za-z0-9-]/g, "-");

export const encodePiSessionDir = (wsPath: string): string =>
  `--${wsPath.replace(/^\/+/, "").replace(/[^A-Za-z0-9-]/g, "-")}--`;

function parseMs(iso?: string): number {
  if (!iso) return NaN;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : NaN;
}

function classifyToolKnowledge(toolName: string, preview: string): { kind: KnowledgeKind; label: string } | undefined {
  const name = toolName.replace(/^mcp__[^_]+__/, "");
  if (name === "loom_lead") return { kind: "lead", label: "loom_lead" };
  if (name === "loom_status") return { kind: "status", label: "loom_status" };
  if (name === "loom_profile") return { kind: "profile", label: "loom_profile" };
  if (/\bKNOWLEDGE\.md\b/.test(preview)) return { kind: "knowledge_doc", label: "KNOWLEDGE.md" };
  if (/\b(?:loom-pi\s+)?know\s+(?:find|search|show|list)\b/.test(preview)) return { kind: "know_find", label: "know find" };
  if (/\bkb\.py\b/.test(preview)) return { kind: "kb_route", label: "kb.py" };
  return undefined;
}

function readJsonlLines(filePath: string, filter: (line: string) => boolean, onRow: (row: any) => void, warnings: string[]): void {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (e) {
    warnings.push(`read failed (${path.basename(filePath)}): ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    return;
  }
  let pos = 0;
  const len = raw.length;
  while (pos < len) {
    let nl = raw.indexOf("\n", pos);
    if (nl === -1) nl = len;
    const line = raw.slice(pos, nl);
    pos = nl + 1;
    if (!line || !filter(line)) continue;
    try {
      onRow(JSON.parse(line));
    } catch {
      // skip torn/corrupt JSONL line
    }
  }
}

/* ------------------------------------------------------------------------------------------ */
/* 1. Harness trace (`.loom-distro/trace/events-*.jsonl`)                                      */

function loadHarnessTrace(
  stateDir: string,
  traceTurns: UsageTurn[],
  knowledge: KnowledgeEvent[],
  warnings: string[],
): number {
  const traceDir = path.join(stateDir, "trace");
  let files: string[];
  try {
    files = fs.readdirSync(traceDir).filter((f) => /^events-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  } catch {
    return 0;
  }
  for (const f of files) {
    readJsonlLines(
      path.join(traceDir, f),
      (l) => l.includes('"type":"turn"') || l.includes('"type":"tool_call"') || (l.includes('"type":"note"') && l.includes('"advice"')),
      (r) => {
        const tsMs = parseMs(r.ts);
        if (!Number.isFinite(tsMs)) return;
        if (r.type === "turn" && !r.imported) {
          const u = r.usage ?? {};
          const input = Number(u.input) || 0;
          const cacheRead = Number(u.cacheRead) || 0;
          const cacheWrite1h = Number(u.cacheWrite1h) || 0;
          const cacheWriteRaw = Number(u.cacheWrite) || 0;
          const cacheWrite5m = u.cacheWrite5m !== undefined ? Number(u.cacheWrite5m) || 0 : Math.max(0, cacheWriteRaw - cacheWrite1h);
          const cacheWrite = Math.max(cacheWriteRaw, cacheWrite5m + cacheWrite1h);
          const output = Number(u.output) || 0;
          // Hosted agy / Claude Code emit empty usage:{} here; skip so native readers supply their turns.
          if (input + cacheRead + cacheWrite + output <= 0) return;
          traceTurns.push({
            tsMs,
            ts: r.ts,
            cli: "pi",
            session: String(r.session ?? f),
            ...(r.model ? { model: String(r.model) } : {}),
            input,
            cacheRead,
            cacheWrite,
            ...(cacheWrite > 0 ? { cacheWrite5m, cacheWrite1h } : {}),
            output,
            ...(typeof r.ms === "number" && r.ms >= 0 ? { durationMs: r.ms } : {}),
          });
        } else if (r.type === "tool_call") {
          const hit = classifyToolKnowledge(String(r.name ?? ""), String(r.preview ?? ""));
          if (hit) knowledge.push({ tsMs, ts: r.ts, ...hit, source: "trace" });
        } else if (r.type === "note" && Number(r.advice) > 0) {
          knowledge.push({ tsMs, ts: r.ts, kind: "advice", label: "loom_note advice", source: "trace" });
        }
      },
      warnings,
    );
  }
  return files.length;
}

/* ------------------------------------------------------------------------------------------ */
/* 2. Native pi session JSONL (`~/.pi/agent/sessions/<encoded>/*.jsonl`)                       */

function loadPiSessions(
  stateDir: string,
  wsVariants: string[],
  piDir: string | null,
  turns: UsageTurn[],
  knowledge: KnowledgeEvent[],
  nativePiSessionIds: Set<string>,
  nativePiByUsage: Map<string, number[]>,
  hasTraceKnowledge: boolean,
  warnings: string[],
  want: (file: string) => boolean = () => true,
): number {
  const entries: Array<{ file: string; subagent: boolean }> = [];
  if (piDir) {
    const dirs = new Set<string>();
    for (const w of wsVariants) {
      const d = path.join(piDir, encodePiSessionDir(w));
      if (fs.existsSync(d)) dirs.add(d);
    }
    for (const d of dirs) {
      try {
        for (const f of fs.readdirSync(d)) if (f.endsWith(".jsonl")) entries.push({ file: path.join(d, f), subagent: false });
      } catch {
        // ignore
      }
    }
    // Fallback: if piDir directly contains session JSONL files (e.g. unit test fixture), inspect them by header cwd.
    if (!entries.length) {
      try {
        for (const f of fs.readdirSync(piDir)) {
          if (!f.endsWith(".jsonl")) continue;
          const full = path.join(piDir, f);
          try {
            const fd = fs.openSync(full, "r");
            const buf = Buffer.alloc(1024);
            const n = fs.readSync(fd, buf, 0, buf.length, 0);
            fs.closeSync(fd);
            const first = buf.toString("utf-8", 0, n).split("\n", 1)[0];
            const hdr = JSON.parse(first);
            if (hdr?.type === "session" && typeof hdr.cwd === "string" && wsVariants.includes(path.resolve(hdr.cwd))) {
              entries.push({ file: full, subagent: false });
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore missing piDir
      }
    }
  }
  // Companion implementer sessions stored inside `<stateDir>/companion/sessions/*/*.jsonl`.
  const compDir = path.join(stateDir, "companion", "sessions");
  if (fs.existsSync(compDir)) {
    try {
      for (const ent of fs.readdirSync(compDir, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.endsWith(".jsonl")) {
          entries.push({ file: path.join(compDir, ent.name), subagent: true });
        } else if (ent.isDirectory()) {
          const sub = path.join(compDir, ent.name);
          try {
            for (const f of fs.readdirSync(sub)) if (f.endsWith(".jsonl")) entries.push({ file: path.join(sub, f), subagent: true });
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }
  if (!entries.length) return 0;

  const wanted = entries.filter((e) => want(e.file));
  const seenResp = new Set<string>();
  let matched = 0;
  for (const { file, subagent } of wanted.sort((a, b) => a.file.localeCompare(b.file))) {
    matched++;
    const sessionName = path.basename(file, ".jsonl");
    let sessionId = sessionName;
    readJsonlLines(
      file,
      (l) =>
        l.includes('"type":"session"') ||
        (l.includes('"assistant"') && (l.includes('"usage"') || (!hasTraceKnowledge && l.includes('"toolCall"')))),
      (r) => {
        if (r.type === "session" && typeof r.id === "string" && r.id) {
          sessionId = r.id;
          nativePiSessionIds.add(r.id);
          return;
        }
        const m = r.message;
        if (!m || m.role !== "assistant") return;
        const tsMs = parseMs(r.timestamp);
        if (!Number.isFinite(tsMs)) return;
        if (!hasTraceKnowledge && Array.isArray(m.content)) {
          for (const b of m.content) {
            if (b?.type !== "toolCall") continue;
            const args = b.arguments ?? {};
            const preview = `${args.path ?? ""} ${args.command ?? ""}`;
            const hit = classifyToolKnowledge(String(b.name ?? ""), preview);
            if (hit) knowledge.push({ tsMs, ts: r.timestamp, ...hit, source: "pi" });
          }
        }
        const u = m.usage;
        if (!u) return;
        const input = Number(u.input) || 0;
        const cacheRead = Number(u.cacheRead) || 0;
        const cacheWrite1h = Number(u.cacheWrite1h) || 0;
        const cacheWriteRaw = Number(u.cacheWrite) || 0;
        const cacheWrite5m = u.cacheWrite5m !== undefined ? Number(u.cacheWrite5m) || 0 : Math.max(0, cacheWriteRaw - cacheWrite1h);
        const cacheWrite = Math.max(cacheWriteRaw, cacheWrite5m + cacheWrite1h);
        const output = Number(u.output) || 0;
        if (input + cacheRead + cacheWrite + output <= 0) return;
        const respKey = m.responseId ? String(m.responseId) : `${file}|${r.timestamp}|${output}`;
        if (seenResp.has(respKey)) return;
        seenResp.add(respKey);
        const sig = `${input}|${cacheRead}|${cacheWrite}|${output}`;
        const list = nativePiByUsage.get(sig);
        if (list) list.push(tsMs);
        else nativePiByUsage.set(sig, [tsMs]);
        const model = m.model ? (m.provider ? `${m.provider}/${m.model}` : String(m.model)) : undefined;
        turns.push({
          tsMs,
          ts: r.timestamp,
          cli: "pi",
          session: sessionId,
          ...(model ? { model } : {}),
          input,
          cacheRead,
          cacheWrite,
          ...(cacheWrite > 0 ? { cacheWrite5m, cacheWrite1h } : {}),
          output,
          ...(typeof m.durationMs === "number" && m.durationMs >= 0 ? { durationMs: m.durationMs } : {}),
          ...(subagent ? { subagent: true } : {}),
        });
      },
      warnings,
    );
  }
  return matched;
}

/* ------------------------------------------------------------------------------------------ */
/* 3. Claude Code sessions (`~/.claude/projects/<encoded>/*.jsonl` + `subagents/*.jsonl`)      */

function loadClaudeSessions(
  wsVariants: string[],
  claudeDir: string,
  turns: UsageTurn[],
  knowledge: KnowledgeEvent[],
  hasTraceKnowledge: boolean,
  warnings: string[],
  want: (file: string) => boolean = () => true,
): { main: number; subagents: number } {
  const dirs = new Set<string>();
  for (const w of wsVariants) {
    const d = path.join(claudeDir, encodeClaudeProjectDir(w));
    if (fs.existsSync(d)) dirs.add(d);
  }
  const mainFiles: string[] = [];
  const subFiles: string[] = [];
  for (const d of dirs) {
    try {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.endsWith(".jsonl")) mainFiles.push(path.join(d, ent.name));
        else if (ent.isDirectory()) {
          const sd = path.join(d, ent.name, "subagents");
          if (fs.existsSync(sd)) {
            for (const sf of fs.readdirSync(sd)) if (sf.endsWith(".jsonl")) subFiles.push(path.join(sd, sf));
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const byMsgId = new Map<string, UsageTurn>();
  const readFile = (file: string, subagent: boolean) => {
    const sessionName = path.basename(file, ".jsonl");
    readJsonlLines(
      file,
      (l) => l.includes('"assistant"') && (l.includes('"usage"') || (!hasTraceKnowledge && l.includes('"tool_use"'))),
      (r) => {
        if (r.type !== "assistant") return;
        const tsMs = parseMs(r.timestamp);
        if (!Number.isFinite(tsMs)) return;
        const m = r.message ?? {};
        if (!hasTraceKnowledge && Array.isArray(m.content)) {
          for (const b of m.content) {
            if (b?.type !== "tool_use") continue;
            const inp = b.input ?? {};
            const preview = `${inp.file_path ?? ""} ${inp.path ?? ""} ${inp.command ?? ""}`;
            const hit = classifyToolKnowledge(String(b.name ?? ""), preview);
            if (hit) knowledge.push({ tsMs, ts: r.timestamp, ...hit, source: "claude" });
          }
        }
        const u = m.usage;
        if (!u) return;
        const input = Number(u.input_tokens) || 0;
        const cacheRead = Number(u.cache_read_input_tokens) || 0;
        const cc = u.cache_creation && typeof u.cache_creation === "object" ? u.cache_creation : undefined;
        const cacheWrite1h = Number(cc?.ephemeral_1h_input_tokens) || 0;
        const cwRaw = Number(u.cache_creation_input_tokens) || 0;
        const cw5mRaw =
          cc && cc.ephemeral_5m_input_tokens !== undefined ? Number(cc.ephemeral_5m_input_tokens) || 0 : Math.max(0, cwRaw - cacheWrite1h);
        const cacheWrite = Math.max(cwRaw, cw5mRaw + cacheWrite1h);
        const cacheWrite5m = Math.max(cw5mRaw, cacheWrite - cacheWrite1h);
        const output = Number(u.output_tokens) || 0;
        if (input + cacheRead + cacheWrite + output <= 0) return;
        const key = m.id ? String(m.id) : `${file}|${r.timestamp}`;
        const prev = byMsgId.get(key);
        if (!prev || output > prev.output) {
          byMsgId.set(key, {
            tsMs,
            ts: r.timestamp,
            cli: "claude",
            session: sessionName,
            ...(m.model && m.model !== "<synthetic>" ? { model: String(m.model) } : {}),
            input,
            cacheRead,
            cacheWrite,
            ...(cacheWrite > 0 ? { cacheWrite5m, cacheWrite1h } : {}),
            output,
            ...(subagent ? { subagent: true } : {}),
          });
        }
      },
      warnings,
    );
  };

  for (const f of mainFiles.sort()) if (want(f)) readFile(f, false);
  for (const f of subFiles.sort()) if (want(f)) readFile(f, true);
  for (const t of byMsgId.values()) turns.push(t);
  return { main: mainFiles.length, subagents: subFiles.length };
}

/* ------------------------------------------------------------------------------------------ */
/* 4. agy sessions (`~/.gemini/antigravity-cli`)                                               */

interface AgySummaryRow {
  conversation_id: string;
  workspace_uris?: string | string[];
  parent_conversation_id?: string;
  spawner_conversation_id?: string;
}

async function readAgySummaries(agyDir: string, warnings: string[]): Promise<AgySummaryRow[]> {
  const dbPath = path.join(agyDir, "conversation_summaries.db");
  if (fs.existsSync(dbPath)) {
    try {
      const mod = await import("node:sqlite");
      const db = new mod.DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db
          .prepare(
            "SELECT conversation_id, workspace_uris, parent_conversation_id, spawner_conversation_id FROM conversation_summaries",
          )
          .all() as unknown as AgySummaryRow[];
        return rows;
      } finally {
        db.close();
      }
    } catch (e) {
      warnings.push(`agy sqlite unavailable: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    }
  }
  const jsonPath = path.join(agyDir, "conversation_summaries.json");
  if (fs.existsSync(jsonPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
      return Array.isArray(raw) ? raw : [];
    } catch (e) {
      warnings.push(`agy summaries json invalid: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    }
  }
  return [];
}

function parseWorkspaceUris(raw?: string | string[]): string[] {
  let list: string[] = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      // ignore
    }
  }
  const out: string[] = [];
  for (const u of list) {
    let p = u.startsWith("file://") ? u.slice(7) : u;
    try {
      p = decodeURIComponent(p);
    } catch {
      // keep raw path
    }
    for (const v of resolvePathVariants(p)) if (!out.includes(v)) out.push(v);
  }
  return out;
}

async function loadAgySessions(
  wsVariants: string[],
  agyDir: string,
  turns: UsageTurn[],
  knowledge: KnowledgeEvent[],
  hasTraceKnowledge: boolean,
  warnings: string[],
  want: (file: string) => boolean = () => true,
): Promise<number> {
  const rows = await readAgySummaries(agyDir, warnings);
  if (!rows.length) return 0;

  const wsSet = new Set(wsVariants);
  const directIds = new Set<string>();
  for (const r of rows) {
    if (!r.conversation_id) continue;
    const uris = parseWorkspaceUris(r.workspace_uris);
    if (uris.some((u) => wsSet.has(u))) directIds.add(r.conversation_id);
  }
  const subIds = new Set<string>();
  for (const r of rows) {
    if (!r.conversation_id || directIds.has(r.conversation_id)) continue;
    if ((r.parent_conversation_id && directIds.has(r.parent_conversation_id)) || (r.spawner_conversation_id && directIds.has(r.spawner_conversation_id))) {
      subIds.add(r.conversation_id);
    }
  }

  const allIds = [...directIds].map((id) => ({ id, sub: false })).concat([...subIds].map((id) => ({ id, sub: true })));
  let matched = 0;
  for (const { id, sub } of allIds) {
    const tp = path.join(agyDir, "brain", id, ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(tp) || !want(tp)) continue;
    matched++;
    let lastModel: string | undefined;
    readJsonlLines(
      tp,
      (l) => l.includes('"PLANNER_RESPONSE"') || l.includes('"CHECKPOINT"'),
      (r) => {
        if (r.type !== "PLANNER_RESPONSE" && r.type !== "CHECKPOINT") return;
        const tsMs = parseMs(r.created_at);
        if (!Number.isFinite(tsMs)) return;
        if (r.type === "PLANNER_RESPONSE") {
          if (typeof r.model === "string" && r.model) lastModel = r.model;
          if (!hasTraceKnowledge && Array.isArray(r.tool_calls)) {
            for (const tc of r.tool_calls) {
              const name = String(tc?.name ?? "");
              const args = String(tc?.args ?? "");
              let hit = classifyToolKnowledge(name, args);
              if (!hit && name === "call_mcp_tool") {
                const m = /ToolName['":\s]+([a-zA-Z0-9_]+)/.exec(args);
                if (m) hit = classifyToolKnowledge(m[1], args);
              }
              if (hit) knowledge.push({ tsMs, ts: r.created_at, ...hit, source: "agy" });
            }
          }
        }
        const input = Number(r.input_tokens) || 0;
        const cacheRead = Number(r.cache_read_tokens) || 0;
        const output = Number(r.output_tokens) || 0;
        if (input + cacheRead + output <= 0) return;
        turns.push({
          tsMs,
          ts: r.created_at,
          cli: "agy",
          session: id,
          ...(r.type === "PLANNER_RESPONSE" && r.model ? { model: String(r.model) } : lastModel ? { model: lastModel } : {}),
          input,
          cacheRead,
          cacheWrite: 0,
          output,
          ...(r.type === "CHECKPOINT" ? { compaction: true } : {}),
          ...(sub ? { subagent: true } : {}),
        });
      },
      warnings,
    );
  }
  return matched;
}

/* ------------------------------------------------------------------------------------------ */
/* Public entry point                                                                          */

/**
 * Codex's rollouts of this workspace (their first line, `session_meta`, names the folder it ran in): one turn per
 * `token_usage_record`, a request, taken once by its response id. Codex's input_tokens hold the cached and the newly
 * cached tokens; output_tokens hold the reasoning.
 */
function loadCodexSessions(wsVariants: string[], sessionsDir: string, turns: UsageTurn[], warnings: string[], want: (file: string) => boolean = () => true): number {
  const files: string[] = [];
  const walk = (d: string, depth: number) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (e.isDirectory() && depth < 3) walk(path.join(d, e.name), depth + 1);
      else if (e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) files.push(path.join(d, e.name));
    }
  };
  walk(sessionsDir, 0);
  const mine = (cwd: unknown) => typeof cwd === "string" && wsVariants.some((w) => path.resolve(cwd) === w);
  const seen = new Set<string>();
  let sessions = 0;
  for (const file of files.filter(want)) {
    let first = "";
    try {
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(65_536);
        first = buf.toString("utf-8", 0, fs.readSync(fd, buf, 0, buf.length, 0)).split("\n")[0];
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      continue;
    }
    let meta: any;
    try {
      meta = JSON.parse(first);
    } catch {
      // the first line is longer than the buffer: its instructions; the cwd comes before them
      meta = { type: "session_meta", payload: { cwd: /"cwd":\s*"((?:[^"\\]|\\.)*)"/.exec(first)?.[1], session_id: /"session_id":\s*"([^"]+)"/.exec(first)?.[1] } };
    }
    if (meta?.type !== "session_meta" || !mine(meta.payload?.cwd)) continue;
    sessions++;
    const session = String(meta.payload?.session_id ?? meta.payload?.id ?? path.basename(file, ".jsonl"));
    const subagent = !!meta.payload?.parent_thread_id || meta.payload?.thread_source === "subagent";
    readJsonlLines(
      file,
      (l) => l.includes('"token_usage_record"'),
      (r) => {
        if (r.type !== "token_usage_record") return;
        const p = r.payload ?? {};
        const u = p.usage ?? {};
        const key = String(p.response_id ?? `${session}:${r.ordinal ?? r.timestamp}`);
        if (seen.has(key)) return;
        seen.add(key);
        const tsMs = parseMs(r.timestamp);
        if (!Number.isFinite(tsMs)) return;
        const cacheRead = Number(u.cached_input_tokens ?? 0);
        const cacheWrite = Number(u.cache_write_input_tokens ?? 0);
        turns.push({
          tsMs,
          ts: r.timestamp,
          cli: "codex",
          session,
          ...(p.model ? { model: String(p.model) } : {}),
          input: Math.max(0, Number(u.input_tokens ?? 0) - cacheRead - cacheWrite),
          cacheRead,
          cacheWrite,
          output: Number(u.output_tokens ?? 0),
          ...(subagent ? { subagent } : {}),
        });
      },
      warnings,
    );
  }
  return sessions;
}

/** The requests of some sessions of a workspace, without reading the others: what one run or one lane session used. */
export async function sessionTurns(workspace: string, f: SessionFilter, roots: SessionRoots = defaultSessionRoots()): Promise<UsageTurn[]> {
  const ws = resolvePathVariants(workspace);
  const turns: UsageTurn[] = [];
  const none = () => undefined;
  // A session that began after `sinceMs` has no file written before it.
  const want = (file: string) => {
    if (f.session && !file.includes(f.session)) return false;
    if (f.sinceMs === undefined) return true;
    try {
      return fs.statSync(file).mtimeMs >= f.sinceMs - 1000;
    } catch {
      return false;
    }
  };
  if (f.cli === "claude" && roots.claudeProjectsDir) loadClaudeSessions(ws, roots.claudeProjectsDir, turns, [], true, [], want);
  else if (f.cli === "codex" && roots.codexSessionsDir) loadCodexSessions(ws, roots.codexSessionsDir, turns, [], want);
  else if (f.cli === "agy" && roots.agyDir) await loadAgySessions(ws, roots.agyDir, turns, [], true, [], want).catch(none);
  else if (f.cli === "pi" && roots.piSessionsDir) loadPiSessions(path.join(path.resolve(workspace), ".loom-distro", "none"), ws, roots.piSessionsDir, turns, [], new Set(), new Map(), true, [], want);
  const first = new Map<string, number>();
  for (const t of turns) first.set(t.session, Math.min(first.get(t.session) ?? Infinity, t.tsMs));
  return turns.filter((t) => f.sinceMs === undefined || first.get(t.session)! >= f.sinceMs - 1000).sort((a, b) => a.tsMs - b.tsMs);
}

export async function loadSessionActivity(
  stateDir: string,
  roots: SessionRoots = defaultSessionRoots(),
): Promise<SessionActivity> {
  const resolvedState = path.resolve(stateDir);
  const workspace = path.dirname(resolvedState);
  const wsVariants = resolvePathVariants(workspace);
  const turns: UsageTurn[] = [];
  const knowledge: KnowledgeEvent[] = [];
  const warnings: string[] = [];
  const traceTurns: UsageTurn[] = [];
  const nativePiSessionIds = new Set<string>();
  const nativePiByUsage = new Map<string, number[]>();

  const traceFiles = loadHarnessTrace(resolvedState, traceTurns, knowledge, warnings);
  const hasTraceKnowledge = knowledge.length > 0;

  const piSessions = loadPiSessions(
    resolvedState,
    wsVariants,
    roots.piSessionsDir ?? null,
    turns,
    knowledge,
    nativePiSessionIds,
    nativePiByUsage,
    hasTraceKnowledge,
    warnings,
  );
  // Keep trace `turn` rows only when their session wasn't already loaded from native pi JSONL
  // (trace writes `turn` at turn_end, after tool calls finish, which can lag native pi by minutes).
  for (const tt of traceTurns) {
    if (nativePiSessionIds.has(tt.session)) continue;
    const sig = `${tt.input}|${tt.cacheRead}|${tt.cacheWrite}|${tt.output}`;
    const times = nativePiByUsage.get(sig);
    if (times) {
      const idx = times.findIndex((nt) => tt.tsMs >= nt - 5_000 && tt.tsMs <= nt + 3_600_000);
      if (idx >= 0) {
        times.splice(idx, 1);
        continue;
      }
    }
    turns.push(tt);
  }
  const claude =
    roots.claudeProjectsDir
      ? loadClaudeSessions(wsVariants, roots.claudeProjectsDir, turns, knowledge, hasTraceKnowledge, warnings)
      : { main: 0, subagents: 0 };
  const agyConversations =
    roots.agyDir ? await loadAgySessions(wsVariants, roots.agyDir, turns, knowledge, hasTraceKnowledge, warnings) : 0;
  const codexSessions = roots.codexSessionsDir ? loadCodexSessions(wsVariants, roots.codexSessionsDir, turns, warnings) : 0;

  turns.sort((a, b) => a.tsMs - b.tsMs);
  knowledge.sort((a, b) => a.tsMs - b.tsMs);
  const clis = [...new Set(turns.map((t) => t.cli))];

  return {
    workspace,
    clis,
    turns,
    knowledge,
    sources: {
      traceFiles,
      piSessions,
      claudeSessions: claude.main,
      claudeSubagents: claude.subagents,
      agyConversations,
      codexSessions,
    },
    warnings,
  };
}
