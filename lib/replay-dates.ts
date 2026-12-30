/**
 * Temporal cutoff checks for T5 replay snapshots (`loom.replay.case.v1`).
 * Finds ISO dates/timestamps and short MM-DD dates inside any text field of a snapshot,
 * rejects dates later than `frozenAt` unless explicitly named in `allowLater`, and filters
 * post-cutoff lessons/closed doors when freezing a private snapshot.
 */

import { type LessonsStore } from "./discover/lessons.ts";

export interface AllowLaterRule {
  where: string;
  why: string;
}

export interface FoundDate {
  raw: string;
  resolved: string;
  hasTime: boolean;
  isLate: boolean;
}

const ISO_DATE_RE =
  /(?<![0-9A-Za-z_])(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?(?![0-9])/g;
const SHORT_MD_RE =
  /(?<![0-9A-Za-z_-])(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2}))?(?![0-9A-Za-z_-])/g;
const ROW_TS_PATH_RE = /^snapshot\.(?:workspaces\[\d+\]\.(?:experiments|closedDoors)|recipes)\[\d+\]\.ts$/;

function isValidYmd(y: number, m: number, d: number): boolean {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function evalDate(
  raw: string,
  y: number,
  m: number,
  d: number,
  hh: string | undefined,
  mm: string | undefined,
  ss: string | undefined,
  tz: string | undefined,
  frozenMs: number,
  frozenDay: string,
): FoundDate | null {
  if (!isValidYmd(y, m, d)) return null;
  const day = `${y}-${pad2(m)}-${pad2(d)}`;
  if (hh !== undefined && mm !== undefined) {
    const h = Number(hh), mi = Number(mm), s = Number(ss ?? "0");
    if (h > 23 || mi > 59 || s > 59) return null;
    const normTz = tz && tz !== "Z" ? (tz.includes(":") ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`) : "Z";
    const resolved = `${day}T${pad2(h)}:${pad2(mi)}:${pad2(s)}${normTz}`;
    const ms = Date.parse(resolved);
    if (!Number.isFinite(ms)) return null;
    return { raw, resolved, hasTime: true, isLate: ms > frozenMs };
  }
  return { raw, resolved: day, hasTime: false, isLate: day > frozenDay };
}

export function findDatesInText(text: string, frozenMs: number): FoundDate[] {
  const fdt = new Date(frozenMs);
  const frozenDay = fdt.toISOString().slice(0, 10);
  const frozenYear = fdt.getUTCFullYear();
  const frozenDayMs = Date.UTC(frozenYear, fdt.getUTCMonth(), fdt.getUTCDate());
  const out: FoundDate[] = [];

  for (const m of text.matchAll(ISO_DATE_RE)) {
    const hit = evalDate(m[0], Number(m[1]), Number(m[2]), Number(m[3]), m[4], m[5], m[6], m[7], frozenMs, frozenDay);
    if (hit) out.push(hit);
  }
  for (const m of text.matchAll(SHORT_MD_RE)) {
    const mo = Number(m[1]), d = Number(m[2]);
    let bestY: number | null = null;
    let bestDist = Infinity;
    for (const y of [frozenYear - 1, frozenYear, frozenYear + 1]) {
      if (!isValidYmd(y, mo, d)) continue;
      const dist = Math.abs(Date.UTC(y, mo - 1, d) - frozenDayMs);
      if (dist < bestDist) {
        bestDist = dist;
        bestY = y;
      }
    }
    if (bestY === null) continue;
    const hit = evalDate(m[0], bestY, mo, d, m[3], m[4], m[5], m[6], frozenMs, frozenDay);
    if (hit) out.push(hit);
  }
  return out;
}

export function hasAnyDate(value: unknown, frozenMs: number): boolean {
  if (typeof value === "string") return findDatesInText(value, frozenMs).length > 0;
  if (Array.isArray(value)) return value.some((v) => hasAnyDate(v, frozenMs));
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) => hasAnyDate(v, frozenMs));
  }
  return false;
}

export function hasLateDate(value: unknown, frozenMs: number): boolean {
  if (typeof value === "string") return findDatesInText(value, frozenMs).some((d) => d.isLate);
  if (Array.isArray(value)) return value.some((v) => hasLateDate(v, frozenMs));
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) => hasLateDate(v, frozenMs));
  }
  return false;
}

export function scanSnapshotDates(
  value: unknown,
  fieldPath: string,
  frozenAt: string,
  frozenMs: number,
  allowedWhere: Set<string>,
  errors: string[],
): void {
  if (typeof value === "string") {
    if (ROW_TS_PATH_RE.test(fieldPath)) return;
    if (allowedWhere.has(fieldPath)) return;
    for (const d of findDatesInText(value, frozenMs)) {
      if (d.isLate) {
        errors.push(`${fieldPath}: date "${d.raw}" (${d.resolved}) is later than frozenAt "${frozenAt}"`);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      scanSnapshotDates(value[i], `${fieldPath}[${i}]`, frozenAt, frozenMs, allowedWhere, errors);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      scanSnapshotDates(v, `${fieldPath}.${k}`, frozenAt, frozenMs, allowedWhere, errors);
    }
  }
}

export function filterLessonsBefore(
  store: LessonsStore,
  frozenMs: number,
): { store: LessonsStore; lateLessons: number; lateClosedDoors: number; hasDates: boolean } {
  let lateLessons = 0;
  let lateClosedDoors = 0;
  const keptLessons = (store.lessons ?? []).filter((l) => {
    if (hasLateDate(l, frozenMs)) {
      lateLessons++;
      return false;
    }
    return true;
  });
  const keptClosed = (store.closed ?? []).filter((d) => {
    if (hasLateDate(d, frozenMs)) {
      lateClosedDoors++;
      return false;
    }
    return true;
  });
  const liveLessonIds = new Set(keptLessons.map((l) => l.id));
  const liveDoorKeys = new Set<string>();
  for (const d of keptClosed) {
    if (d.id) liveDoorKeys.add(d.id);
    if (d.what) liveDoorKeys.add(d.what);
  }
  const cleanLessons = keptLessons.map((l) =>
    l.reopens ? { ...l, reopens: l.reopens.filter((r) => liveDoorKeys.has(r)) } : l,
  );
  const cleanClosed = keptClosed.map((d) => ({
    ...d,
    reopened_by: (d.reopened_by ?? []).filter((id) => liveLessonIds.has(id)),
  }));
  const out: LessonsStore = {
    ...store,
    lessons: cleanLessons,
    closed: cleanClosed,
  };
  return { store: out, lateLessons, lateClosedDoors, hasDates: hasAnyDate(out, frozenMs) };
}
