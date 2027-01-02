/**
 * The commands that answer a kind of work without a model (config/capabilities.json, docs/routing.md "Tools first"). The
 * router names the one for a question it does not give to a model, and a lane that does the same by hand is told once.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { HARNESS_ROOT } from "./config.ts";

export interface Capability {
  id: string;
  version: number;
  /** The kinds of work it answers (adaptive.deterministic.kinds). */
  kinds: string[];
  command: string;
  does: string;
  input: string;
  output: string;
  devices?: string[];
  needs: string[];
  cost: string;
  changes: string;
  /** Against what, and when. Absent: only by its own tests. */
  validated?: string;
  limits: string;
  /** What to do where it does not apply. */
  fallback: string;
  /** A shell command that does the same by hand. */
  byHand?: string;
}

let all: Capability[] | undefined;
export const capabilities = (): Capability[] => (all ??= JSON.parse(fs.readFileSync(path.join(HARNESS_ROOT, "config", "capabilities.json"), "utf-8")));

export const capabilityFor = (kind: string): Capability | undefined => capabilities().find((c) => c.kinds.includes(kind));

/** A command that does by hand what a capability does, the first time in a session (`told` keeps which were said). */
export function byHandHint(command: string, told: Set<string>): string | undefined {
  const c = capabilities().find((x) => x.byHand && !told.has(x.id) && new RegExp(x.byHand).test(command));
  if (!c || command.includes(c.command.split(" ").slice(0, 2).join(" "))) return undefined;
  told.add(c.id);
  return `One command gives this: ${c.command}: ${c.does}. ${c.limits}.`;
}
