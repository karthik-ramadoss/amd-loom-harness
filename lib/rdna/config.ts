/**
 * RDNA admission config (R1): absent = "off"; "off" and "shadow" accepted; "enforce" and invalid values refused.
 */

import * as path from "node:path";

export type RdnaAdmissionMode = "off" | "shadow";
export interface RdnaAdmissionConfig { mode: RdnaAdmissionMode; }
export interface RdnaRuntimeMeta { mode: RdnaAdmissionMode; project: string; boxDevices: Record<string, string[]>; }

export function parseRdnaAdmission(raw: unknown): RdnaAdmissionConfig {
  if (raw === undefined) return { mode: "off" };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error('rdnaAdmission must be an object, e.g. { "mode": "off" | "shadow" }');
  }
  const mode = (raw as Record<string, unknown>).mode;
  if (mode === undefined) return { mode: "off" };
  if (mode === "off" || mode === "shadow") return { mode };
  if (mode === "enforce") {
    throw new Error('rdnaAdmission.mode "enforce" is not implemented yet; valid values are "off" and "shadow"');
  }
  throw new Error(`rdnaAdmission.mode must be "off" or "shadow", got ${JSON.stringify(mode)}`);
}

const registry = new Map<string, RdnaRuntimeMeta>();

/** Register a workspace's RDNA admission mode and metadata by stateDir (called from resolveConfig). */
export function registerRdnaConfig(stateDir: string, cfg: RdnaAdmissionConfig, meta: { project?: string; boxDevices?: Record<string, string[]> } = {}): void {
  registry.set(path.resolve(stateDir), {
    mode: cfg.mode,
    project: meta.project ?? path.basename(path.dirname(path.resolve(stateDir))),
    boxDevices: meta.boxDevices ?? {},
  });
}

export const rdnaMetaFor = (stateDir: string): RdnaRuntimeMeta =>
  registry.get(path.resolve(stateDir)) ?? { mode: "off", project: path.basename(path.dirname(path.resolve(stateDir))), boxDevices: {} };
export const rdnaConfigFor = (stateDir: string): RdnaAdmissionConfig => ({ mode: rdnaMetaFor(stateDir).mode });
export const isRdnaShadow = (stateDir: string): boolean => rdnaMetaFor(stateDir).mode === "shadow";
