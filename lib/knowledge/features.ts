/** Readable rule tables extracting fixed features (GPU, format, kernel kind, 26 mechanisms, concerns, rung, defect, roof %). */

import { leverFamily } from "../levernotes.ts";

export type Rung = "server" | "bench" | "offline" | "paper";
export interface Features {
  gpu?: string; formats: string[]; kernelKind: string; kernelKinds: string[]; phase?: string; stems: string[]; prefix: string;
  primaryChanges: string[]; changes: string[]; concerns: string[]; rung: Rung;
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
  ["moe", /\b(?:moe|experts?|gate[\s/_-]?up|down[\s/_-]?proj|up[\s/_-]?proj|shared[\s-]?expert|w[123][\s-]?(?:up|down|gate|proj)|combine|gu|dn|fgu)\b/i],
  ["attention", /\b(?:attention|attn|fmha|sdpa|flash[\s-]?attn|flash[\s-]?decod\w*|flash2|paged[\s-]?attn|sparse[\s-]?attn|mla|gqa|mqa|mha|kv[\s-]?lds|heads?[\s-]?per[\s-]?wave)\b/i],
  ["deltanet", /\b(?:deltanet|delta[\s-]?net|gdn|conv1d|ssm|recur(?:rent|rence)?|mamba|linear[\s-]?attn|state[\s-]?update|chunk[\s-]?scan|p2[\s-]?solve)\b/i],
  ["spec_decode", /\b(?:spec(?:ulative)?[\s-]?dec\w*|draft(?:er|ing|s|\d+|[\s-]?head)?|mtp|eagle|medusa|tree[\s-]?(?:attn|verify|spec|draft|short|mid|\d+k?)|propos(?:e|al)|shortlist|acceptance|prompt[\s-]?lookup|sdec\d*)\b/i],
  ["router", /\b(?:router|routing|topk\d*|top[\s-]?k|gate[\s-]?logits|dispatch[\s-]?sort|hist(?:ogram)?|indexer|idx[\s-]?score|select[\s-]?cand|scorer|candidate[\s-]?list|slot[\s-]?order|compact[\s-]?scor)\b/i],
  ["kv_cache", /\b(?:kv[\s-]?cache|paged[\s-]?kv|prefix[\s-]?cache|kv[\s-]?quant|kv[\s-]?store)\b/i],
  ["comm", /\b(?:allreduce|all[\s-]?reduce|allgather|reduce[\s-]?scatter|sdma|dma|pm4|p2p|ipc|cross[\s-]?gpu|multi[\s-]?gpu|ring[\s-]?sync|copy[\s-]?channel|link[\s-]?copy|tx[\s/]?rx|upload|comm)\b/i],
  ["rope", /\b(?:rope|rotary|pos[\s-]?emb)\b/i],
  ["norm", /\b(?:rmsnorm|rms[\s-]?norm|layernorm|layer[\s-]?norm|qk[\s-]?norm|norm)\b/i],
  ["softmax", /\b(?:softmax|logsumexp)\b/i],
  ["dequant", /\b(?:dequant|unpack\w*|bitpack|repack|quantiz)\b/i],
  ["lm_head", /\b(?:lm[\s-]?head|logits|vocab[\s-]?proj|sampl(?:er|ing))\b/i],
  ["embed", /\b(?:embed(?:ding)?|token[\s-]?emb)\b/i],
  ["gemv", /\b(?:gemv|matvec|qkv(?:[\s-]?proj)?|in[\s-]?proj|o[\s-]?proj|out[\s-]?proj|linear|ffn|mlp|swiglu|geglu|relu2|silu|dense|fetch\d+)\b/i],
  ["gemm", /\b(?:gemm|matmul|batched[\s-]?mm|dense[\s-]?mm)\b/i],
  ["scheduler", /\b(?:empty[\s-]?dispatch|unify[\s-]?dispatch|sub[\s-]?piece|prefill[\s-]?piece|chunk(?:ed)?[\s-]?prefill|tlsf|allocator|scheduler|host[\s-]?overhead|command[\s-]?buf|graph[\s-]?capture)\b/i],
];

/** Ordered most-specific to most-general so core mechanisms outrank background stats. */
export const CHANGE_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["split_k", /\b(?:split[\s-]?k|k[\s-]?split|stream[\s-]?k|k[\s-]?part|slice[\s-]?k|k[\s-]?slice|sub[\s-]?piece|prefill[\s-]?piece|chunk[\s-]?split|positions?\/chunk|split[\s-]?(?:decode|prefill|long|ctx|seq))\b/i],
  ["comm_sync", /\b(?:pm4|sdma|dma|allreduce|all[\s-]?reduce|allgather|reduce[\s-]?scatter|xgmi|rccl|p2p|ipc|host[\s-]?fence|barrier[\s-]?flag|cross[\s-]?gpu|copy[\s-]?channel|link[\s-]?copy|copy[\s-]?order|tx[\s/]?rx|upload)\b/i],
  ["concurrent", /\b(?:command\.concurrent|concurrent|dual[\s-]?stream|multi[\s-]?stream|stream[\s-]?overlap|overlap[\s-]?(?:copy|comm|compute|load))\b/i],
  ["persistent", /\b(?:persistent|work[\s-]?steal|megakernel|mega[\s-]?kernel)\b/i],
  ["spec_decode", /\b(?:spec(?:ulative)?|draft(?:er|ing|s|\d+)?|mtp|tree[\s-]?attn|acceptance|probation|sdec\d*|verify[\s-]?(?:step|pass|kernel|tree|draft|batch|token|depth))\b/i],
  ["prompt_lookup", /\b(?:prompt[\s-]?lookup|copied[\s-]?drafts?|suffix[\s-]?match|n[\s-]?gram|ngram|lookahead)\b/i],
  ["kv_cache", /\b(?:kv[\s-]?cache|paged[\s-]?attn|paged[\s-]?kv|prefix[\s-]?cache|kv[\s-]?quant|flash[\s-]?decod\w*|split[\s-]?kv|f16[\s-]?kv|fp8[\s-]?kv)\b/i],
  ["wmma_mfma", /\b(?:wmma|mfma|wave[\s-]?mma|matrix[\s-]?core|dot[24])\b/i],
  ["lds_lut", /\b(?:lds|smem|shared[\s-]?mem|lut|lookup[\s-]?table|staging[\s-]?page|wg[\s-]?staged|staged|bank[\s-]?conflict)\b/i],
  ["fusion", /\b(?:fus(?:e|ed|ing|ion)|merged?[\s-]?kernel|combined?[\s-]?pass|single[\s-]?pass|epilogue|prologue)\b/i],
  ["gating", /\b(?:dispatch[\s-]?guard|gating|bucket|threshold|thr\d+|t[\s-]?sub|switch[\s-]?over|regime[\s-]?split|fallback[\s-]?guard|crossover|nocnd|branchless|branch[\s-]?elim|cold[\s-]?if|scf\.if|predicat|confidence[\s-]?gat\w*|confidences?|adaptive|auto[\s-]?off|tau\b)\b/i],
  ["batching", /\b(?:multi[\s-]?tok|token[\s-]?til|grouped?[\s-]?gemm|grouped?[\s-]?moe|expert[\s-]?batch|micro[\s-]?batch|batch(?:ed|ing)?)\b/i],
  ["layout", /\b(?:repack|preshuffl|transpos|swizzl|weight[\s-]?layout|soa|aos|interleav|contiguous|row[\s-]?major|col[\s-]?major|rowmajor|colmajor|stride|packed?[\s-]?weight|plain[\s-]?code|even[\s-]?load|load[\s-]?balanc|placement)\b/i],
  ["dequant", /\b(?:dequant|unpack\w*|bitpack|scale[\s-]?fus|sub[\s-]?byte|nibbl|packed[\s-]?lut)\b/i],
  ["reduction", /\b(?:reduction|(?:wave|warp|wg|block|tree|k|row|col)[\s-]?reduc(?:e|tion)|ds[\s ]swizzle|ds[\s ]bpermute|shuffle|dpp|wave[\s-]?sum|prefix[\s-]?sum|tree[\s-]?sum)\b/i],
  ["sparsity", /\b(?:spars(?:e|ity)|prune|skip[\s-]?zero|zero[\s-]?skip|early[\s-]?exit|active[\s-]?expert|dead[\s-]?expert)\b/i],
  ["math_approx", /\b(?:fast[\s-]?math|approx|exp2|rsq|sfu|polynom|rcp|afn|lazy[\s-]?rescale|(?:bf16|fp16|f16)[\s-]?accum)\b/i],
  ["alloc_alias", /\b(?:scratch|alias(?:ing)?|buffer[\s-]?reuse|in[\s-]?place|zero[\s-]?copy|pinned?|vram|tlsf|arena|slab|(?:mem(?:ory)?|buffer)[\s-]?pool|oob)\b/i],
  ["launch_host", /\b(?:graph[\s-]?capture|launch[\s-]?overhead|host[\s-]?overhead|indirect[\s-]?dispatch|command[\s-]?buf|hipgraph|empty[\s-]?dispatch|unify[\s-]?dispatch|merge[\s-]?dispatch|skip[\s-]?empty|dispatch[\s-]?elim)\b/i],
  ["pipeline", /\b(?:prefetch|double[\s-]?buff|ping[\s-]?pong|software[\s-]?pipe|pipelin|load[\s-]?overlap|hoist|next[\s-]?layer|async[\s-]?load|load[\s-]?ahead|guess[\s-]?ahead|read[\s-]?ahead|preload)\b/i],
  ["unroll", /\b(?:unroll|k[\s-]?unroll|step\s*=\s*2|u[23468])\b/i],
  ["vectorize", /\b(?:b128|b64|dwordx4|vec[24]|float4|half2|f16x2|bf16x2|pk[\s-]?fma|vectoriz|coalesc|load[\s ]b128|wide[\s-]?load|faster[\s-]?read|read[\s-]?pattern|pair[\s-]?fetch)\b/i],
  ["tiling", /\b(?:til(?:e|ing)|block[\s-]?outer|rows[\s-]?per|row[\s-]?reuse|one[\s-]?row|multi[\s-]?row|heads?[\s-]?per[\s-]?wave|tm\d*|tn\d*|tk\d*|blk\d+|2x8x8|m(?:16|32|64)|n(?:16|32|64|128))\b/i],
  ["sync_wait", /\b(?:waitcnt|vmcnt|lgkmcnt|s[\s ]waitcnt|barrier|s[\s ]barrier|bar\d+|0[\s-]?bar(?:rier)?|zero[\s-]?bar(?:rier)?|no[\s-]?bar(?:rier)?|fold[\s-]?barrier|drop[\s-]?barrier|delet(?:e|ing)[\s-]?barrier|drain)\b/i],
  ["cache_hint", /\b(?:mall|l[012][\s-]?(?:cache|thrash|miss|hit|evict|bypass|resident|pin|hint|line|fill|spill|fetch|load|write)|non[\s-]?temporal|nt[\s-]?(?:load|store|cache|bypass)|bypass[\s-]?cache|slc|glc|dlc|scope\s*=\s*2|th\s*=\s*5|rnt|cache[\s-]?(?:hint|prefetch|line|thrash|evict|miss|hit|bypass)|cold[\s-]?dram)\b/i],
  ["reg_pressure", /\b(?:vgpr|sgpr|agpr|spill|reg(?:ister)?[\s-]?(?:press|alloc|count|budget|reuse))\b/i],
  ["occupancy", /\b(?:occupancy|occ|workgroup|wg\s*=\s*\d+|(?:2|4|8|16)w|w(?:4|8|16|32|64|128|256)|wave(?:32|64)|\d+[\s-]?(?:lane|wave)s?|waves?[\s-]?per)\b/i],
];

const CONCERN_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["memory", /\b(?:memory|dram|bw|bandwidth|bytes|hbm|vram|roof|ceiling|cache|mall|read[\s-]?pattern|loader)\b/i],
  ["overlap", /\b(?:overlap|concurrent|stream|prefetch|next[\s-]?layer|loader|pipeline|async|copy)\b/i],
  ["compute", /\b(?:compute|valu|wmma|mfma|flops|math|alu|fma)\b/i],
  ["tokens", /\b(?:token|draft|spec(?:ulative)?|acceptance|prompt|batch|verify)\b/i],
  ["prefill", /\b(?:prefill|pf\d+k?|pp\d+k?)\b/i],
  ["decode", /\b(?:decode|dec\d*|t\s*==?\s*1)\b/i],
  ["igpu", /\b(?:igpu|gfx1151|strix[\s-]*halo|rdna\s*3\.5)\b/i],
];

const STOP = new Set("the and for with from that this into over under when then than also only both each same more less none true false null not but are was were has have had does did can will just all any per via use using used new old about above across after against alone already always another around because before between change changes could during every might must never other should since still their there these those through while where which within without would kernel kernels lever test tests tested run runs kept rejected closed door open pass fail failed faster slower loss win won lost better worse base baseline champion variant variants pair pairs abba held fixed negatives disproof json log line file stage rung bench microbench server e2e real text step steps".split(" "));
const SERVER_RE = /\b(?:e2e|end[\s-]?to[\s-]?end|server|tok\/s|real[\s-]?text|paired|ab[\s-]?ba|abba|a\/b|shipped|s\d+[a-z]?[\s-]?gate|l1[\s-]?gate)\b/i;
const BENCH_RE = /\b(?:micro[\s-]?bench|rung\s*\(?d\)?|isolated|standalone|round[\s-]?robin|device[\s-]?tick|cold[\s-]?dram[\s-]?ring|kernel[\s-]?bench|bench)\b/i;
const OFFLINE_RE = /\b(?:offline[\s-]?replay|compile[\s-]?report|rung\s*\(?c\)?|build[\s-]?fail|compile[\s-]?fail|static[\s-]?check|lint|coded in|no gpu run|built only)\b/i;
const PAPER_RE = /\b(?:withdrawn by audit|not evidence of silicon|untimed|no timing|before (?:any )?gpu|desk(?:[\s-]?(?:audit|check|bound|priority|stop))?|rung\s*\(?[ab]\)?|paper|static (?:savings|projection|estimate|only)|simulator only)\b/i;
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
  return PAPER_RE.test(b) && !SERVER_RE.test(b) ? "paper" : OFFLINE_RE.test(b) && !SERVER_RE.test(b) && !BENCH_RE.test(b) ? "offline" : SERVER_RE.test(b) && !mb.test(b) ? "server" : BENCH_RE.test(b) ? "bench" : fallback;
}

export function extractFeatures(i: {
  lever?: string; mechanism?: string; text?: string; stage?: string; gpu?: string; format?: string; kernel?: string; workspace?: string; roofPct?: number; defaultRung?: Rung;
}): Features {
  const leverSp = sp((i.lever ?? "").slice(0, 220)), mechSp = sp(`${i.mechanism ?? ""} ${i.kernel ?? ""}`.slice(0, 320));
  const head = `${i.lever ?? ""} ${i.mechanism ?? ""} ${i.kernel ?? ""}`.slice(0, 500), body = `${i.text ?? ""}`.slice(0, 750);
  const full = `${head} ${body} ${i.stage ?? ""} ${i.gpu ?? ""} ${i.format ?? ""}`, fullSp = sp(full), headSp = sp(head), bodySp = sp(body);
  const cut = body.search(/\b(?:HELD[- ]?FIXED|DISPROOF|NEGATIVES)\s*:/i);
  const leadBody = sp(cut >= 0 ? body.slice(0, Math.min(cut, 260)) : body.slice(0, 260));
  const fam = leverFamily(i.lever ?? i.kernel ?? "", `${head} ${body}`);
  const matchKinds = (s: string) => KERNEL_RULES.flatMap(([k, re]) => { const m = re.exec(s); return m ? [[k, m.index + (k === "gemm" || k === "gemv" ? 16 : 0)] as const] : []; }).sort((a, b) => a[1] - b[1]).map(([k]) => k);
  const kExp = i.kernel ? matchKinds(sp(i.kernel)) : [], kHead = matchKinds(headSp);
  const kernelKinds = [...new Set([...kExp, ...kHead, ...(kExp.length || kHead.length ? [] : matchKinds(leadBody))])];
  const kernelKind = kernelKinds[0] ?? "other";
  const allCh: string[] = [], levCore: string[] = [], levOther: string[] = [], mechCore: string[] = [], mechOther: string[] = [], leadCore: string[] = [];
  for (let idx = 0; idx < CHANGE_RULES.length; idx++) {
    const [id, re] = CHANGE_RULES[idx];
    if (re.test(fullSp)) {
      allCh.push(id);
      if (re.test(leverSp)) (idx < 20 ? levCore : levOther).push(id);
      else if (re.test(mechSp)) (idx < 20 ? mechCore : mechOther).push(id);
      else if (idx < 20 && re.test(leadBody)) leadCore.push(id);
    }
  }
  const levNonOcc = levOther.filter((c) => c !== "occupancy"), mechNonOcc = mechOther.filter((c) => c !== "occupancy");
  const primaryChanges = [...new Set([...levCore, ...levNonOcc, ...mechCore, ...mechNonOcc, ...(levCore.length + levNonOcc.length + mechCore.length === 0 ? leadCore : []), ...levOther, ...mechOther])];
  if (!primaryChanges.length) primaryChanges.push(...allCh);
  const concerns: string[] = [];
  for (const [id, re] of CONCERN_RULES) if (re.test(fullSp)) concerns.push(id);
  const phase = /\bprefill\b/i.test(headSp) ? "prefill" : /\bdecode\b/i.test(headSp) ? "decode" : /\bverify\b/i.test(headSp) ? "verify" : undefined;
  const rm = typeof i.roofPct === "number" && i.roofPct > 0 ? i.roofPct : Number(ROOF_RE.exec(full)?.[1] ?? NaN);
  return {
    gpu: (i.gpu ? normGpu(i.gpu) ?? i.gpu.toLowerCase() : undefined) ?? normGpu(full) ?? (i.workspace ? normGpu(i.workspace) : undefined),
    formats: extractFormats(`${i.format ?? ""} ${full}`), kernelKind, kernelKinds, phase, stems: fam.stems, prefix: fam.prefix,
    primaryChanges, changes: allCh, concerns, rung: extractRung(i.stage ?? "", body, i.defaultRung ?? "bench"),
    implDefect: DEFECT_RE.test(fullSp.replace(CLEAN_RE, " ")),
    benchDiverged: /\b(?:won|faster|beats?|promising)\b/i.test(bodySp) && /\b(?:bench|micro[\s-]?bench)\b/i.test(bodySp) && /\b(?:lost|slower|did not translate|regress)\b/i.test(bodySp) && /\b(?:e2e|server|abba|end[\s-]?to[\s-]?end|standalone)\b/i.test(bodySp),
    roofPct: Number.isFinite(rm) && rm > 0 && rm <= 100 ? rm : undefined, tokens: tokenize(`${head} ${body}`),
  };
}
