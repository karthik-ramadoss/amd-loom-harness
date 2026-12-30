/**
 * Pre-run target %-of-roof lookup for shadow `proposed` events (kept outside lib/rdna/events.ts so lite-api's
 * runtime import closure does not pull in levernotes/ledger/state).
 */

import type { LoomConfig } from "../config.ts";
import { Ledger } from "../ledger.ts";
import { kernelStem, leverFamily, roofFor } from "../levernotes.ts";
import { readState } from "../state.ts";
import { guardRdna } from "./events.ts";

/** Current %-of-roof of `lever`'s target before a run, from the latest ceiling note or champion profile. */
export function roofBefore(cfg: Pick<LoomConfig, "stateDir" | "ledgerPath">, lever?: string): number | undefined {
  if (!lever) return undefined;
  return guardRdna(cfg.stateDir, () => {
    const f = leverFamily(lever);
    const s = !f.stems.length ? kernelStem(lever) : undefined;
    return roofFor(new Ledger(cfg.ledgerPath), f.stems.length ? f : { stems: s ? [s] : [], prefix: f.prefix }, readState(cfg.stateDir).champion?.label)?.pct;
  });
}
