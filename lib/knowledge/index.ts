/** Cross-project knowledge store (read-only view over experiments.jsonl, closed-doors.jsonl and recipes.jsonl). */

import * as os from "node:os";
import * as path from "node:path";
import type { LoomConfig } from "../config.ts";
import { recipesFile } from "../recipes.ts";
import { type Card, buildCards } from "./cards.ts";
import { type LoadResult, loadRecords } from "./ingest.ts";

export * from "./cards.ts";
export * from "./features.ts";
export * from "./ingest.ts";
export * from "./query.ts";

const expand = (p: string, base: string) => path.resolve(base, p.replace(/^~(?=\/|$)/, os.homedir()));
export interface KnowledgeStore { loaded: LoadResult; cards: Card[]; byId: Map<string, Card>; }

export function resolveRoots(cfg: Pick<LoomConfig, "workspace" | "knowledge">, cliRoots?: string[], cwd = cfg.workspace): string[] {
  const useCli = Boolean(cliRoots?.length), raw = useCli ? cliRoots! : cfg.knowledge.roots.length ? cfg.knowledge.roots : [cfg.workspace];
  return raw.flatMap((r) => r.split(",")).map((r) => r.trim()).filter(Boolean).map((r) => expand(r, useCli ? cwd : cfg.workspace));
}

export function loadKnowledge(roots: string[], opts: { recipesFile?: string; beforeTs?: string } = {}): KnowledgeStore {
  const loaded = loadRecords(roots, opts), cards = buildCards(loaded.observations);
  return { loaded, cards, byId: new Map(cards.map((c) => [c.id, c])) };
}

export function loadKnowledgeForConfig(cfg: Pick<LoomConfig, "workspace" | "recipes" | "knowledge">, opts: { roots?: string[]; cwd?: string; beforeTs?: string; includeRecipes?: boolean; env?: NodeJS.ProcessEnv } = {}): KnowledgeStore {
  return loadKnowledge(resolveRoots(cfg, opts.roots, opts.cwd), { recipesFile: opts.includeRecipes === false ? undefined : recipesFile(cfg, opts.env), beforeTs: opts.beforeTs });
}
