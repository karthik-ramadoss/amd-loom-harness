/** Readable rule tables extracting fixed features (GPU, format, kernel kind, 26 mechanisms, rung, defect, roof %). */

import { leverFamily } from "../levernotes.ts";

export type Rung = "server" | "bench" | "offline" | "paper";
export interface Features {
  gpu?: string; formats: string[]; kernelKind: string; phase?: string; stems: string[]; prefix: string;
  primaryChanges: string[]; changes: string[]; rung: Rung;
  implDefect: boolean; benchDiverged: boolean; roofPct?: number; tokens: string[];
}

export const GPU_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["gfx1201", /\b(?:gfx1201|rdna\s*4|r9700)\b/i],
  ["gfx1151", /\b(?:gfx1151|rdna\s*3\.5|strix[\s-]*halo|igpu)\b/i],
  ["gfx1100", /\b(?:gfx1100|rdna\s*3|7900\s*xtx)\b/i],
  ["gfx950", /\b(?:gfx950|cdna\s*4|mi35[05]x?)\b/i],
  ["gfx942", /\b(?:gfx942|cdna\s*3|mi300x?|mi325x?)\b/i],
  ["gfx90a", /\b(?:gfx90a|cdna\s*2|mi250x?)\b/i],
  ["npu", /\b(?:npu|xdna\d*)\b/i],
  ["multi_gpu", /\b(?:multi[\s-]?gpu|dual[\s-]?gpu|cross[\s-]?gpu|p2p|sdma|allreduce)\b/i],
];

const FORMAT_RE = /(?<![a-z0-9])(iq1_s|iq1_m|iq2_xxs|iq2_xs|iq2_s|iq3_xxs|iq3_s|iq4_xs|iq4_nl|q2_k|q3_k|q4_k|q4_0|q4_1|q5_k|q6_k|q8_0|q8_k|mxfp4|fp4|fp8|bf16|fp16|f16|fp32|f32|int8|int4|w4a16|w4m|q4|q6|q8)(?![a-z0-9])/gi;

export const KERNEL_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["moe", /\b(?:moe|experts?|gate[\s-]?up|down[\s-]?proj|up[\s-]?proj|shared[\s-]?expert|(?:gu|dn)\s+(?:iq|q\d|mxfp|fp))\b/i],
  ["attention", /\b(?:attention|attn|fmha|sdpa|flash[\s-]?attn|flash[\s-]?decod|paged[\s-]?attn|mla|gqa|mha)\b/i],
  ["deltanet", /\b(?:deltanet|delta[\s-]?net|gdn|conv1d|ssm|recur(?:rence)?|mamba|linear[\s-]?attn)\b/i],
  ["spec_decode", /\b(?:spec(?:ulative)?[\s-]?dec|draft(?:er|ing)?|mtp|eagle|medusa|tree[\s-]?attn|acceptance)\b/i],
  ["router", /\b(?:router|routing|topk|top[\s-]?k|gate[\s-]?logits|dispatch[\s-]?sort|hist(?:ogram)?)\b/i],
  ["kv_cache", /\b(?:kv[\s-]?cache|paged[\s-]?kv|prefix[\s-]?cache|kv[\s-]?quant|kv[\s-]?store)\b/i],
  ["comm", /\b(?:allreduce|all[\s-]?reduce|allgather|reduce[\s-]?scatter|sdma|pm4|p2p|ipc|cross[\s-]?gpu|multi[\s-]?gpu|ring[\s-]?sync|comm)\b/i],
  ["rope", /\b(?:rope|rotary|pos[\s-]?emb)\b/i],
  ["norm", /\b(?:rmsnorm|rms[\s-]?norm|layernorm|layer[\s-]?norm|qk[\s-]?norm|norm)\b/i],
  ["softmax", /\b(?:softmax|logsumexp)\b/i],
  ["dequant", /\b(?:dequant|unpack|bitpack|repack|quantiz)\b/i],
  ["lm_head", /\b(?:lm[\s-]?head|logits|vocab[\s-]?proj|sampl(?:er|ing))\b/i],
  ["embed", /\b(?:embed(?:ding)?|token[\s-]?emb)\b/i],
  ["gemv", /\b(?:gemv|matvec|qkv|o[\s-]?proj|out[\s-]?proj|linear|ffn|mlp|swiglu|geglu|relu2|silu)\b/i],
  ["gemm", /\b(?:gemm|matmul|batched[\s-]?mm|wmma|mfma)\b/i],
];

/** Ordered most-specific to most-general so core mechanisms outrank background stats. */
export const CHANGE_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["split_k", /\b(?:split[\s-]?k|k[\s-]?split|stream[\s-]?k|k[\s-]?part|slice[\s-]?k|k[\s-]?slice)\b/i],
  ["comm_sync", /\b(?:pm4|sdma|allreduce|all[\s-]?reduce|allgather|reduce[\s-]?scatter|xgmi|rccl|p2p|ipc|host[\s-]?fence|barrier[\s-]?flag|cross[\s-]?gpu)\b/i],
  ["concurrent", /\b(?:command\.concurrent|concurrent|dual[\s-]?stream|multi[\s-]?stream|stream[\s-]?overlap)\b/i],
  ["persistent", /\b(?:persistent|work[\s-]?steal|megakernel|mega[\s-]?kernel)\b/i],
  ["spec_decode", /\b(?:spec(?:ulative)?|draft|mtp|verify|acceptance|tree[\s-]?attn|probation|n[\s-]?gram|ngram|lookahead)\b/i],
  ["kv_cache", /\b(?:kv[\s-]?cache|paged[\s-]?attn|prefix[\s-]?cache|kv[\s-]?quant|flash[\s-]?decod)\b/i],
  ["wmma_mfma", /\b(?:wmma|mfma|wave[\s-]?mma|matrix[\s-]?core|dot[24])\b/i],
  ["lds_lut", /\b(?:lds|smem|shared[\s-]?mem|lut|lookup[\s-]?table|staging[\s-]?page|bank[\s-]?conflict)\b/i],
  ["fusion", /\b(?:fus(?:e|ed|ing|ion)|merged?[\s-]?kernel|combined?[\s-]?pass|single[\s-]?pass|epilogue|prologue)\b/i],
  ["gating", /\b(?:dispatch[\s-]?guard|gating|bucket|threshold|switch[\s-]?over|regime[\s-]?split|fallback[\s-]?guard|crossover)\b/i],
  ["batching", /\b(?:multi[\s-]?tok|token[\s-]?til|grouped?[\s-]?gemm|grouped?[\s-]?moe|expert[\s-]?batch|micro[\s-]?batch|batch(?:ed|ing)?)\b/i],
  ["layout", /\b(?:repack|preshuffl|transpos|swizzl|weight[\s-]?layout|soa|aos|interleav|packed?[\s-]?weight)\b/i],
  ["dequant", /\b(?:dequant|unpack|bitpack|scale[\s-]?fus|sub[\s-]?byte|nibbl)\b/i],
  ["reduction", /\b(?:reduc(?:e|tion)|ds[\s ]swizzle|ds[\s ]bpermute|shuffle|dpp|wave[\s-]?sum|prefix[\s-]?sum|tree[\s-]?sum)\b/i],
  ["sparsity", /\b(?:spars(?:e|ity)|prune|skip[\s-]?zero|zero[\s-]?skip|early[\s-]?exit|active[\s-]?expert|dead[\s-]?expert)\b/i],
  ["math_approx", /\b(?:fast[\s-]?math|approx|exp2|rsq|sfu|polynom|rcp|afn|(?:bf16|fp16|f16)[\s-]?accum)\b/i],
  ["alloc_alias", /\b(?:scratch|alias(?:ing)?|workspace|buffer[\s-]?reuse|in[\s-]?place|zero[\s-]?copy|pinned?)\b/i],
  ["launch_host", /\b(?:graph[\s-]?capture|launch[\s-]?overhead|host[\s-]?overhead|indirect[\s-]?dispatch|command[\s-]?buf|hipgraph)\b/i],
  ["unroll", /\b(?:unroll|k[\s-]?unroll|step\s*=\s*2|u[23468])\b/i],
  ["vectorize", /\b(?:b128|b64|dwordx4|vec[24]|float4|half2|f16x2|bf16x2|pk[\s-]?fma|vectoriz|coalesc|load[\s ]b128|wide[\s-]?load)\b/i],
  ["tiling", /\b(?:til(?:e|ing)|block[\s-]?outer|rows[\s-]?per|row[\s-]?reuse|m(?:16|32|64)|n(?:16|32|64|128))\b/i],
  ["pipeline", /\b(?:prefetch|double[\s-]?buff|ping[\s-]?pong|software[\s-]?pipe|pipelin|load[\s-]?overlap|overlap)\b/i],
  ["sync_wait", /\b(?:waitcnt|vmcnt|lgkmcnt|s[\s ]waitcnt|barrier|s[\s ]barrier|drain)\b/i],
  ["cache_hint", /\b(?:mall|l2|l1|l0|non[\s-]?temporal|nt[\s-]?load|bypass[\s-]?cache|slc|glc|cache[\s-]?hint|cold[\s-]?dram)\b/i],
  ["reg_pressure", /\b(?:vgpr|sgpr|agpr|spill|reg(?:ister)?[\s-]?(?:press|alloc|count|budget|reuse))\b/i],
  ["occupancy", /\b(?:occupancy|occ|workgroup|wg\s*=\s*\d+|(?:2|4|8|16)w|w(?:64|128|256)|wave(?:32|64)|waves?[\s-]?per)\b/i],
];

const STOP = new Set("the and for with from that this into over under when then than also only both each same more less none true false null not but are was were has have had does did can will just all any per via use using used new old kernel kernels lever test tests tested run runs kept rejected closed door open pass fail failed faster slower loss win won lost better worse base baseline champion variant variants pair pairs abba held fixed negatives disproof json log line file stage rung bench microbench server e2e real text step steps".split(" "));
const SERVER_RE = /\b(?:e2e|end[\s-]?to[\s-]?end|server|tok\/s|real[\s-]?text|paired|ab[\s-]?ba|abba|a\/b|shipped|s\d+[a-z]?[\s-]?gate|l1[\s-]?gate)\b/i;
const BENCH_RE = /\b(?:micro[\s-]?bench|rung\s*\(?d\)?|isolated|standalone|round[\s-]?robin|device[\s-]?tick|cold[\s-]?dram[\s-]?ring|kernel[\s-]?bench|bench)\b/i;
const OFFLINE_RE = /\b(?:offline[\s-]?replay|compile[\s-]?report|rung\s*\(?c\)?|build[\s-]?fail|compile[\s-]?fail|static[\s-]?check|lint)\b/i;
const PAPER_RE = /\b(?:withdrawn by audit|not evidence of silicon|untimed|no timing|before (?:any )?gpu|desk(?:[\s-]?(?:audit|check|bound|priority|stop))?|rung\s*\(?[ab]\)?|paper|static (?:savings|projection|estimate|only))\b/i;
const DEFECT_RE = /\b(?:bug|gotcha|alias(?:ed|ing)?|serializ(?:ed|es)|(?:parity|asan|gate|compile|build)[\s-]?(?:fail|error|fault|violation)|segfault|nan|wrong[\s-]?(?:guard|threshold|path)|vgpr\s*\d+\s*(?:->|→)\s*\d+)\b/i;
const CLEAN_RE = /\b(?:0\s+(?:spills?|faults?|errors?|mismatch|diffs?)|(?:asan|faults?|errors?|mismatch)\s*[:=]\s*0|sanitizer\s+clean|0[\s-]?ulp)\b/gi;
export const ROOF_RE = /\b(\d+(?:\.\d+)?)\s*%\s*(?:of\s+)?(?:the\s+)?(?:dram\s+|bw\s+|hw\s+|hardware\s+)?(?:roof|ceiling)\b/i;
const sp = (s: string) => s.replace(/_/g, " ");
export const normGpu = (t: string): string | undefined => { const s = sp(t); for (const [id, re] of GPU_RULES) if (re.test(s)) return id; return /\bgfx\d{3,4}[a-z]?\b/i.exec(s)?.[0].toLowerCase(); };
export const extractFormats = (t: string): string[] => [...new Set([...t.matchAll(FORMAT_RE)].map((m) => m[1].toLowerCase().replace(/^fp16$/, "f16").replace(/^fp32$/, "f32")))].sort();
export const tokenize = (t: string): string[] => [...new Set(t.toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length >= 3 && !/^\d+$/.test(x) && !STOP.has(x)))];

export function extractRung(stage: string, text: string, fallback: Rung = "bench"): Rung {
  const s = sp(stage.trim()), b = sp(text), mb = /\bmicro[\s-]?bench|rung\s*\(?d\)?/i;
  if (s) return PAPER_RE.test(s) ? "paper" : OFFLINE_RE.test(s) ? "offline" : SERVER_RE.test(s) && !mb.test(s) ? "server" : BENCH_RE.test(s) ? "bench" : extractRung("", text, fallback);
  return PAPER_RE.test(b) && !SERVER_RE.test(b) ? "paper" : SERVER_RE.test(b) && !mb.test(b) ? "server" : BENCH_RE.test(b) ? "bench" : OFFLINE_RE.test(b) ? "offline" : fallback;
}

export function extractFeatures(i: {
  lever?: string; mechanism?: string; text?: string; stage?: string; gpu?: string; format?: string; kernel?: string; workspace?: string; roofPct?: number; defaultRung?: Rung;
}): Features {
  const head = `${i.lever ?? ""} ${i.mechanism ?? ""} ${i.kernel ?? ""}`.slice(0, 500), body = `${i.text ?? ""}`.slice(0, 750);
  const full = `${head} ${body} ${i.stage ?? ""} ${i.gpu ?? ""} ${i.format ?? ""}`, fullSp = sp(full), headSp = sp(head), bodySp = sp(body);
  const fam = leverFamily(i.lever ?? i.kernel ?? "", `${head} ${body}`);
  let kernelKind = "other";
  for (const src of [sp(i.kernel ?? ""), headSp, fullSp]) if (src.trim()) {
    for (const [k, re] of KERNEL_RULES) if (re.test(src)) { if (kernelKind === "other" || ((kernelKind === "gemm" || kernelKind === "gemv") && k !== "gemm" && k !== "gemv")) kernelKind = k; break; }
    if (kernelKind !== "other" && kernelKind !== "gemm" && kernelKind !== "gemv") break;
  }
  const allCh: string[] = [], headCh: string[] = [];
  for (const [id, re] of CHANGE_RULES) if (re.test(fullSp)) { allCh.push(id); if (re.test(headSp)) headCh.push(id); }
  const phase = /\bprefill\b/i.test(headSp) ? "prefill" : /\bdecode\b/i.test(headSp) ? "decode" : /\bverify\b/i.test(headSp) ? "verify" : undefined;
  const rm = typeof i.roofPct === "number" && i.roofPct > 0 ? i.roofPct : Number(ROOF_RE.exec(full)?.[1] ?? NaN);
  return {
    gpu: (i.gpu ? normGpu(i.gpu) ?? i.gpu.toLowerCase() : undefined) ?? normGpu(full) ?? (i.workspace ? normGpu(i.workspace) : undefined),
    formats: extractFormats(`${i.format ?? ""} ${full}`), kernelKind, phase, stems: fam.stems, prefix: fam.prefix,
    primaryChanges: headCh.length ? headCh : allCh, changes: allCh, rung: extractRung(i.stage ?? "", body, i.defaultRung ?? "bench"),
    implDefect: DEFECT_RE.test(fullSp.replace(CLEAN_RE, " ")),
    benchDiverged: /\b(?:won|faster|beats?|promising)\b/i.test(bodySp) && /\b(?:bench|micro[\s-]?bench)\b/i.test(bodySp) && /\b(?:lost|slower|did not translate|regress)\b/i.test(bodySp) && /\b(?:e2e|server|abba|end[\s-]?to[\s-]?end|standalone)\b/i.test(bodySp),
    roofPct: Number.isFinite(rm) && rm > 0 && rm <= 100 ? rm : undefined, tokens: tokenize(`${head} ${body}`),
  };
}
