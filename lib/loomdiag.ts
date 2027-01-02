/**
 * The compiler's numbered diagnostics as data (docs/kernel.md). It says what is wrong and where; this adds what follows
 * from it. A program that is not valid, an access that is not proven in bounds and a form the target does not lower are
 * three results, and none of them says that an idea does not work. The classes go by the domains of the compiler's own
 * catalog (loom.errors.ErrorDomain); a domain this does not know is unresolved.
 */

export const DIAG_CLASSES = {
  invalid: { domains: ["TYPE", "SHAPE", "ENCODING", "STRUCTURE", "DOMINANCE", "SYMBOL", "PARSE"], owner: "the kernel's source", means: "not a valid program" },
  unproven: { domains: ["SUBRANGE"], owner: "the kernel's source", means: "an access is not proven to stay in bounds: it is wrong, or a range is not stated" },
  unsupported: { domains: ["LOWERING", "BACKEND", "TARGET", "AMDGPU"], owner: "the form of the kernel, or the compiler", means: "this form is not lowered for the target: nothing about what the hardware can do" },
  limit: { domains: [], owner: "the kernel's size", means: "over a limit of the target: this size does not fit" },
  mismatch: { domains: ["EXPECT"], owner: "the kernel's result", means: "a check of the values failed" },
  request: { domains: ["COMPILE"], owner: "the compile command", means: "the command lacks something (a root, a config value, a file with a definition): the kernel was not judged" },
  unresolved: { domains: [], owner: "unknown", means: "read the message" },
} as const;
export type DiagClass = keyof typeof DIAG_CLASSES;

/** Codes whose domain says "invalid" or "unsupported" where only a definition or a value was not given. */
const NOT_GIVEN = new Set(["SYMBOL/007", "SYMBOL/017", "SYMBOL/020", "BACKEND/057", "LOWERING/044"]);

export interface Diagnostic {
  severity: string;
  /** As the compiler numbers it: PARSE/001. */
  code: string;
  cls: DiagClass;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  /** The kernel it is in, where the compiler says so. */
  kernel?: string;
  source?: string;
  help?: string;
  /** The line of the diagnostic it only follows from: the value it misses is defined there. */
  follows?: number;
}

const HEAD = /^(?:(.+?):(\d+):(\d+): )?(error|warning|remark) \[([A-Z][A-Z0-9_]*)\/([A-Z0-9_]+)\](?: in export '([^']+)')?: (.*)$/;

/** What the compiler's catalog calls a limit of the target or its hardware. */
const LIMITS = new Set(["TARGET/023", "TARGET/024", "TARGET/025", "TARGET/051", "AMDGPU/052", "AMDGPU/053"]);

export const classOfCode = (code: string): DiagClass =>
  NOT_GIVEN.has(code) ? "request" : LIMITS.has(code) ? "limit" : (Object.keys(DIAG_CLASSES) as DiagClass[]).find((c) => (DIAG_CLASSES[c].domains as readonly string[]).includes(code.split("/")[0])) ?? "unresolved";

/** Every diagnostic in what the compiler printed, in its order. */
export function parseDiagnostics(text: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const l of text.replace(/\x1b\[[0-9;]*m/g, "").split("\n")) {
    const m = HEAD.exec(l);
    if (m) {
      const code = `${m[5]}/${m[6]}`;
      out.push({ severity: m[4], code, cls: classOfCode(code), message: m[8].trim(), ...(m[1] ? { file: m[1], line: Number(m[2]), column: Number(m[3]) } : {}), ...(m[7] ? { kernel: m[7] } : {}) });
      continue;
    }
    const d = out.at(-1);
    const src = /^ *\d+ \| ?(.*)$/.exec(l);
    if (d && src && d.source === undefined) d.source = src[1].trim();
    const help = /^ *= help: (.*)$/.exec(l);
    if (d && help) d.help = help[1];
  }
  for (const [i, d] of out.entries()) {
    const value = d.code === "PARSE/001" ? /'(%[^']+)'/.exec(d.message)?.[1] : undefined;
    const from = value && out.slice(0, i).find((x) => x.source?.includes("=") && x.source.split("=")[0].split(/[\s,:]+/).includes(value));
    if (from) d.follows = from.line;
  }
  return out;
}

/** The ones to act on, one line each; what only follows from them is counted. */
export function formatDiagnostics(ds: Diagnostic[], max = 6): string[] {
  const own = ds.filter((d) => d.follows === undefined);
  const out = own.slice(0, max).map((d) => `${d.line !== undefined ? `line ${d.line}: ` : ""}[${d.code}] ${d.message}${d.source ? `\n    ${d.source.slice(0, 160)}` : ""}${d.help ? `\n    ${d.help}` : ""}`);
  if (own.length > max) out.push(`and ${own.length - max} more`);
  if (ds.length > own.length) out.push(`${ds.length - own.length} more only follow from these`);
  for (const c of new Set(own.map((d) => d.cls))) out.push(`${c}: ${DIAG_CLASSES[c].means} (to change: ${DIAG_CLASSES[c].owner})`);
  return out;
}
