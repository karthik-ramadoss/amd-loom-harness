#!/usr/bin/env python3
"""Strict symbolic SSA extractor for Loom matrix kernels -> TileLayout checker.

Condition 4: every unknown Loom IR op raises UnsupportedOpError (never skipped).
"""
from __future__ import annotations
import argparse, pathlib, re
from typing import NamedTuple

class UnsupportedOpError(RuntimeError):
    pass

class Buf(NamedTuple): kind: str; name: str; size: int
class View(NamedTuple): buf: Buf; byte_off: int; shape: tuple[int, ...]; elem_bytes: int; strides: tuple[int, ...]
class ZeroVal(NamedTuple): pass
class ScaleElem(NamedTuple): byte_off: int; is_zero: bool = False
class CodeElem(NamedTuple): byte_off: int; scale: ScaleElem | None = None; is_zero: bool = False
class InputElem(NamedTuple): token: int; act_k: int
class LdsRef(NamedTuple): buf: str; a: int; b: int
class VecVal(NamedTuple): elems: tuple
class FragLhs(NamedTuple): rows: tuple
class FragRhs(NamedTuple): col: int; elems: tuple
class Term(NamedTuple): token: int; act_k: int; w_ref: LdsRef; sc_ref: LdsRef | None; prov: tuple
class FragAcc(NamedTuple): by_elem: list
class TileAcc(NamedTuple): frags: list

ELEM_BYTES = {"i8": 1, "u8": 1, "f16": 2, "bf16": 2, "f32": 4, "i32": 4}
RE_RES = re.compile(r"^(%[A-Za-z0-9_]+(?:\s*,\s*%[A-Za-z0-9_]+)*)\s*=\s*(.+)$")
RE_FOR = re.compile(r"^scf\.for\s+(%[A-Za-z0-9_]+)\s*=\s*\[([^]]+?)\s+to\s+([^]]+?)\s+step\s+([^]]+?)\](?:\(([^)]*)\))?")
RE_IF = re.compile(r"^scf\.if\s+(%[A-Za-z0-9_]+)")
RE_VIEW = re.compile(r"^buffer\.view\s+(%[A-Za-z0-9_]+)\[(%[A-Za-z0-9_]+|\d+)\]\s*:\s*buffer\s*->\s*view<([^>]+)>$")
RE_VLOAD = re.compile(r"^vector\.load\s+(%[A-Za-z0-9_]+)\[([^]]+)\]\s*:.*->\s*vector<(\d+)x([a-z0-9]+)>$")
RE_VSTORE = re.compile(r"^vector\.store\s+(%[A-Za-z0-9_]+),\s*(%[A-Za-z0-9_]+)\[([^]]+)\]\s*:")
RE_SLOAD = re.compile(r"^view\.load\s+(%[A-Za-z0-9_]+)\[([^]]+)\]\s*:.*->\s*([a-z0-9]+)$")
RE_SSTORE = re.compile(r"^view\.store\s+(%[A-Za-z0-9_]+),\s*(%[A-Za-z0-9_]+)\[([^]]+)\]\s*:")
RE_FLOAD = re.compile(r"^vector\.fragment\.load<(lhs|rhs)>\s+(%[A-Za-z0-9_]+)\[([^]]+)\]\s+shape\s*\[([^]]+)\]")
RE_VEXT = re.compile(r"^vector\.extract\s+(%[A-Za-z0-9_]+)\[(%[A-Za-z0-9_]+|\d+)\]")
RE_VINS = re.compile(r"^vector\.insert\s+(%[A-Za-z0-9_]+)\s+into\s+(%[A-Za-z0-9_]+)\[(%[A-Za-z0-9_]+|\d+)\]")

def _m(rx: re.Pattern, s: str, ln: int) -> re.Match:
    m = rx.match(s)
    if not m: raise UnsupportedOpError(f"line {ln}: malformed op: {s}")
    return m

def parse_func(text: str, fn_name: str) -> tuple[list[str], list]:
    lines = text.splitlines()
    hdr = re.compile(rf"^(?:template\.def<[^>]+>\s+device|func\.def\b[^{{]*)\s+@{re.escape(fn_name)}\(([^)]*)\)")
    for i, raw in enumerate(lines):
        m = hdr.match(raw.strip())
        if m:
            params = [p.strip().split(":")[0].strip() for p in m.group(1).split(",") if p.strip()]
            body, end_i = _parse_block(lines, i + 1)
            if lines[end_i].strip() != "}": raise UnsupportedOpError(f"line {end_i+1}: expected '}}'")
            return params, body
    raise UnsupportedOpError(f"function @{fn_name} not found")

def _parse_block(lines: list[str], i: int) -> tuple[list, int]:
    stmts = []
    while i < len(lines):
        s, ln = lines[i].strip(), i + 1; i += 1
        if not s or s.startswith("//"): continue
        if s in ("}", "} else {"): return stmts, i - 1
        m = RE_RES.match(s)
        res, rhs = ([x.strip() for x in m.group(1).split(",")], m.group(2).strip()) if m else ([], s)
        if rhs.startswith("scf.for ") and rhs.endswith("{"):
            fm = _m(RE_FOR, rhs, ln)
            inits = [(p.split("=", 1)[0].strip(), p.split("=", 1)[1].split(":")[0].strip())
                     for p in (fm.group(5) or "").split(",") if p.strip()]
            body, end_i = _parse_block(lines, i)
            if lines[end_i].strip() != "}": raise UnsupportedOpError(f"line {end_i+1}: unclosed scf.for")
            stmts.append(("for", ln, res, fm.group(1), fm.group(2).strip(), fm.group(3).strip(), fm.group(4).strip(), inits, body))
            i = end_i + 1
        elif rhs.startswith("scf.if ") and rhs.endswith("{"):
            im = _m(RE_IF, rhs, ln)
            tb, end_i = _parse_block(lines, i); eb = []
            if lines[end_i].strip() == "} else {": eb, end_i = _parse_block(lines, end_i + 1)
            if lines[end_i].strip() != "}": raise UnsupportedOpError(f"line {end_i+1}: unclosed scf.if")
            stmts.append(("if", ln, res, im.group(1), tb, eb))
            i = end_i + 1
        else:
            stmts.append(("op", ln, res, rhs.split()[0], rhs))
    raise UnsupportedOpError("unexpected EOF inside block")

def _val(env: dict, tok: str):
    t = tok.strip(); return env[t] if t.startswith("%") else int(t)

def _args(rhs: str) -> list[str]:
    h = rhs.split(":", 1)[0]
    return [x.strip() for x in (h.split(None, 1)[1] if " " in h else "").split(",") if x.strip()]

def _parse_view(spec: str, env: dict, ln: int) -> tuple[tuple[int, ...], int, tuple[int, ...]]:
    lay = None
    if "," in spec:
        spec, lt = [x.strip() for x in spec.split(",", 1)]
        if env[lt][0] != "strided": raise UnsupportedOpError(f"line {ln}: bad layout {env[lt]}")
        lay = env[lt][1]
    parts = spec.split("x"); eb = ELEM_BYTES.get(parts[-1])
    if eb is None: raise UnsupportedOpError(f"line {ln}: unknown elem {parts[-1]!r}")
    dims = tuple(int(_val(env, d[1:-1])) if d.startswith("[") and d.endswith("]") else int(d) for d in parts[:-1])
    if lay is None:
        st, acc = [], 1
        for d in reversed(dims): st.append(acc); acc *= d
        lay = tuple(reversed(st))
    return dims, eb, lay

def _flat(v: View, idxs: list[int], ln: int) -> int:
    if v.byte_off % v.elem_bytes != 0: raise UnsupportedOpError(f"line {ln}: unaligned view")
    return v.byte_off // v.elem_bytes + sum(i * s for i, s in zip(idxs, v.strides))

class TileState:
    def __init__(self, inputs: int):
        self.inputs, self.max_phys = inputs, 0
        self.w_rows = self.w_pitch = self.sc_len = 0
        self.w_writes: list = []; self.sc_writes: list = []; self.input_lds: dict = {}

def exec_stmts(stmts: list, env: dict, st: TileState, pctx: list[int]):
    for node in stmts:
        tag = node[0]
        if tag == "for":
            _, _, res, iv, lo_t, hi_t, step_t, inits, body = node
            cur = [env[v] for _, v in inits]
            for idx in range(int(_val(env, lo_t)), int(_val(env, hi_t)), int(_val(env, step_t))):
                sub = dict(env); sub[iv] = idx
                for (name, _), val in zip(inits, cur): sub[name] = val
                old = pctx[3]; pctx[3] = idx
                y = exec_stmts(body, sub, st, pctx)
                pctx[3] = old
                if inits: cur = list(y)
            for name, val in zip(res, cur): env[name] = val
        elif tag == "if":
            _, _, res, cond_t, tb, eb = node
            y = exec_stmts(tb if bool(env[cond_t]) else eb, dict(env), st, pctx)
            for name, val in zip(res, y or ()): env[name] = val
        elif tag == "op":
            _, ln, res, op, rhs = node
            out = _exec_op(ln, res, op, rhs, env, st, pctx)
            if op in ("scf.yield", "template.return"): return out
            if res:
                for name, val in zip(res, out if len(res) > 1 else (out,)): env[name] = val
        else:
            raise UnsupportedOpError(f"unknown AST node {tag!r}")
    return ()

def _exec_op(ln: int, res: list[str], op: str, rhs: str, env: dict, st: TileState, pctx: list[int]):
    wg, wave, lane, it = pctx
    if op == "kernel.workitem.id<x>": return env["__tid__"]
    if op == "kernel.subgroup.id": return wave
    if op == "kernel.subgroup.lane.id": return lane
    if op == "index.constant": return int(_args(rhs)[0])
    if op in ("index.add", "index.sub", "index.mul", "index.div", "index.rem", "index.scale"):
        a, b = int(_val(env, _args(rhs)[0])), int(_val(env, _args(rhs)[1]))
        if op == "index.sub" and a < b: raise UnsupportedOpError(f"line {ln}: negative sub {a}-{b}")
        if op in ("index.div", "index.rem") and b == 0: raise UnsupportedOpError(f"line {ln}: div by 0")
        return {"index.add": a + b, "index.sub": a - b, "index.mul": a * b,
                "index.scale": a * b, "index.div": a // b if b else 0, "index.rem": a % b if b else 0}[op]
    if op == "index.madd": a, b, c = [int(_val(env, x)) for x in _args(rhs)]; return a * b + c
    if op == "index.cmp":
        pred, at, bt = _args(rhs); a, b = int(_val(env, at)), int(_val(env, bt))
        ops = {"ult": a < b, "ule": a <= b, "ugt": a > b, "uge": a >= b, "eq": a == b, "ne": a != b}
        if pred not in ops: raise UnsupportedOpError(f"line {ln}: unknown cmp {pred}")
        return ops[pred]
    if op == "scalar.andi": a, b = _args(rhs); return bool(env[a]) and bool(env[b])
    if op == "scalar.constant":
        if float(_args(rhs)[0]) != 0.0: raise UnsupportedOpError(f"line {ln}: non-zero scalar.constant")
        return ZeroVal()
    if op in ("scalar.extf", "vector.sitofp", "vector.fptrunc", "vector.extf"): return env[_args(rhs)[0]]
    if op == "scf.select": c, t, f = _args(rhs); return env[t] if bool(env[c]) else env[f]
    if op == "buffer.alloca<workgroup>": return Buf("lds", res[0], int(_val(env, rhs.split(":")[0].split()[-1])))
    if op == "encoding.layout.strided":
        m = re.search(r"\[([^]]+)\]", rhs)
        if not m: raise UnsupportedOpError(f"line {ln}: bad strided layout")
        return ("strided", tuple(int(_val(env, x)) for x in m.group(1).split(",")))
    if op == "buffer.view":
        m = _m(RE_VIEW, rhs, ln); dims, eb, strides = _parse_view(m.group(3), env, ln)
        return View(env[m.group(1)], int(_val(env, m.group(2))), dims, eb, strides)
    if op == "vector.splatf":
        vs, ts = [x.strip() for x in rhs[len(op):].split(":", 1)]
        if float(vs) != 0.0: raise UnsupportedOpError(f"line {ln}: non-zero vector.splatf")
        mt = re.match(r"vector<\[(%[A-Za-z0-9_]+)\]x8xf32>$", ts)
        if mt: return TileAcc([FragAcc([[] for _ in range(8)]) for _ in range(int(env[mt.group(1)]))])
        mv = _m(re.compile(r"vector<(\d+)x[a-z0-9]+>$"), ts, ln)
        return VecVal(tuple(ZeroVal() for _ in range(int(mv.group(1)))))
    if op == "vector.splat":
        vs, ts = [x.strip() for x in rhs[len(op):].split(":", 1)]
        mv = _m(re.compile(r"vector<(\d+)x[a-z0-9]+>$"), ts, ln)
        return VecVal(tuple(env[vs] for _ in range(int(mv.group(1)))))
    if op == "vector.fragment<init>":
        src = env[rhs.split()[1]]
        return FragAcc([list(xs) for xs in src.by_elem]) if isinstance(src, FragAcc) else FragAcc([[] for _ in range(8)])
    if op == "vector.load":
        m = _m(RE_VLOAD, rhs, ln); v = env[m.group(1)]; n = int(m.group(3))
        flat = _flat(v, [int(_val(env, x)) for x in m.group(2).split(",")], ln); bo = flat * v.elem_bytes
        if v.buf.kind == "weight":
            st.max_phys = max(st.max_phys, bo + n * v.elem_bytes)
            return VecVal(tuple(CodeElem(bo + j * v.elem_bytes) for j in range(n)))
        if v.buf.kind == "input":
            return VecVal(tuple(InputElem(flat // st.inputs, flat % st.inputs + j) for j in range(n)))
        raise UnsupportedOpError(f"line {ln}: vector.load from {v.buf.kind}")
    if op == "view.load":
        m = _m(RE_SLOAD, rhs, ln); v = env[m.group(1)]
        flat = _flat(v, [int(_val(env, x)) for x in m.group(2).split(",")], ln); bo = flat * v.elem_bytes
        if v.buf.kind == "weight": st.max_phys = max(st.max_phys, bo + v.elem_bytes); return ScaleElem(bo)
        if v.buf.kind == "lds": return LdsRef(v.buf.name, flat, 0)
        raise UnsupportedOpError(f"line {ln}: view.load from {v.buf.kind}")
    if op == "vector.select":
        mk, tv, fv = [env[x] for x in _args(rhs)]
        return VecVal(tuple(t if m else f for m, t, f in zip(mk.elems, tv.elems, fv.elems)))
    if op == "vector.mulf":
        av, bv = [env[x] for x in _args(rhs)]; out = []
        for a, b in zip(av.elems, bv.elems):
            if isinstance(a, CodeElem) and isinstance(b, ScaleElem): out.append(CodeElem(a.byte_off, b, a.is_zero or b.is_zero))
            elif isinstance(a, CodeElem) and isinstance(b, ZeroVal): out.append(CodeElem(a.byte_off, None, True))
            else: raise UnsupportedOpError(f"line {ln}: unsupported vector.mulf {type(a)}, {type(b)}")
        return VecVal(tuple(out))
    if op == "vector.store":
        m = _m(RE_VSTORE, rhs, ln); vec, v = env[m.group(1)], env[m.group(2)]
        if v.buf.kind != "lds": raise UnsupportedOpError(f"line {ln}: vector.store to {v.buf.kind}")
        flat = _flat(v, [int(_val(env, x)) for x in m.group(3).split(",")], ln)
        if any(isinstance(e, CodeElem) for e in vec.elems):
            pitch = v.shape[-1]; st.w_rows, st.w_pitch = v.shape[0], pitch
            st.w_writes.extend(((wg, wave, lane, it, j), (flat + j) // pitch, (flat + j) % pitch, e) for j, e in enumerate(vec.elems))
        else:
            for j, e in enumerate(vec.elems):
                key = (v.buf.name, flat + j)
                if key in st.input_lds: raise UnsupportedOpError(f"line {ln}: input LDS conflict {key}")
                st.input_lds[key] = e
        return ()
    if op == "view.store":
        m = _m(RE_SSTORE, rhs, ln); val, v = env[m.group(1)], env[m.group(2)]
        if v.buf.kind != "lds": raise UnsupportedOpError(f"line {ln}: view.store to {v.buf.kind}")
        st.sc_len = v.shape[0]; st.sc_writes.append(((wg, wave, lane, it, 0), _flat(v, [int(_val(env, x)) for x in m.group(3).split(",")], ln), val))
        return ()
    if op in ("vector.fragment.load<lhs>", "vector.fragment.load<rhs>"):
        m = _m(RE_FLOAD, rhs, ln); side, v = m.group(1), env[m.group(2)]
        i0, i1 = [int(_val(env, x)) for x in m.group(3).split(",")]
        if [int(_val(env, x)) for x in m.group(4).split(",")] != [16, 16]: raise UnsupportedOpError(f"line {ln}: non-16x16 frag")
        if side == "lhs":
            def get_in(r, k):
                key = (v.buf.name, _flat(v, [r, k], ln))
                if key not in st.input_lds: raise UnsupportedOpError(f"line {ln}: uninit input LDS {key}")
                return st.input_lds[key]
            return FragLhs(tuple(tuple(get_in(i0 + e * 2 + (lane // 16), i1 + kk) for kk in range(16)) for e in range(8)))
        col = i1 + (lane % 16)
        return FragRhs(col, tuple(LdsRef(v.buf.name, f // st.w_pitch, f % st.w_pitch) for kk in range(16) for f in [_flat(v, [i0 + kk, col], ln)]))
    if op == "vector.mma":
        lhs, rhs_f, acc = [env[x] for x in _args(rhs)]
        out = FragAcc([list(xs) for xs in acc.by_elem])
        for e in range(8):
            out.by_elem[e].extend(Term(inp.token, inp.act_k, rhs_f.elems[kk], None, (wg, wave, lane, it, e))
                                  for kk, inp in enumerate(lhs.rows[e]) if isinstance(inp, InputElem))
        return out
    if op == "vector.fmaf":
        dot, sc, acc = [env[x] for x in _args(rhs)]
        out = FragAcc([list(xs) for xs in acc.by_elem])
        for e in range(8):
            for t in dot.by_elem[e]:
                if t.sc_ref is not None: raise UnsupportedOpError(f"line {ln}: double scale in fmaf")
                out.by_elem[e].append(Term(t.token, t.act_k, t.w_ref, sc.elems[e], t.prov))
        return out
    if op == "vector.extract":
        m = _m(RE_VEXT, rhs, ln); return env[m.group(1)].frags[int(_val(env, m.group(2)))]
    if op == "vector.insert":
        m = _m(RE_VINS, rhs, ln); tile = TileAcc(list(env[m.group(2)].frags))
        tile.frags[int(_val(env, m.group(3)))] = env[m.group(1)]; return tile
    if op in ("scf.yield", "template.return"): return tuple(env[x] for x in _args(rhs))
    raise UnsupportedOpError(f"line {ln}: unsupported op {op!r}")

def _shift_delta(split: bool, rb: int, dn: int, dk: int) -> tuple[int, int]:
    return ((dn // 4) * (4 * rb) + (dk // 32) * 128, (dn // 4) * (4 * rb) + (dk // 32) * 8) if split else (dn * rb + (dk // 32) * 34,) * 2

def _unsh(off: int, delta: int) -> int: return off - delta if off >= delta else 999_999_999

def extract_tile(params: list[str], body: list, cfg: dict, gn: int, gk: int, tok_sel: int):
    outer = [i for i, s in enumerate(body) if s[0] == "for"]
    if len(outer) != 1: raise UnsupportedOpError(f"expected 1 outer K loop, found {len(outer)}")
    pro, (_, _, _, iv, lo_t, hi_t, step_t, inits, lbody) = body[:outer[0]], body[outer[0]]
    bars = [i for i, s in enumerate(lbody) if s[0] == "op" and s[3] == "kernel.barrier<workgroup>"]
    if len(bars) != 2: raise UnsupportedOpError(f"expected 2 barriers, found {len(bars)}")
    prod_s, cons_s = lbody[:bars[0]], lbody[bars[0] + 1 : bars[1]]
    threads, st = cfg["wave_rows"] * cfg["wave_columns"] * 32, TileState(cfg["inputs"])
    base = {p: cfg.get(p[1:]) for p in params}
    base.update({"%channel_base": gn * cfg["tile_columns"], "%input": Buf("input", "%input", cfg["capacity"] * cfg["inputs"] * 2),
                 "%weight": Buf("weight", "%weight", cfg["phys_buf_bytes"])})
    if any(v is None for v in base.values()): raise UnsupportedOpError("missing kernel parameter")
    envs, gk_hi = [], 0
    for tid in range(threads):
        env = dict(base, __tid__=tid); pctx = [0, tid // 32, tid % 32, 0]
        exec_stmts(pro, env, st, pctx); gk_hi = int(_val(env, hi_t))
        if int(_val(env, lo_t)) != 0 or int(_val(env, step_t)) != 1: raise UnsupportedOpError("bad outer loop bounds")
        env[iv] = gk
        for name, v in inits: env[name] = env[v]
        exec_stmts(prod_s, env, st, pctx); envs.append(env)
    pwc = cfg["tile_columns"] // cfg["wave_columns"]; cfrags = pwc // 16
    reads, n0, k0 = [], gn * cfg["tile_columns"], gk * cfg["tk"]
    for tid, env in enumerate(envs):
        wave, lane = tid // 32, tid % 32
        exec_stmts(cons_s, env, st, [0, wave, lane, 0])
        acc = env[lbody[-1][4].split()[1]] if lbody[-1][0] == "op" and lbody[-1][3] == "scf.yield" else None
        if not isinstance(acc, TileAcc): raise UnsupportedOpError("outer loop must yield TileAcc")
        wcb = (wave % cfg["wave_columns"]) * pwc
        for oi, frag in enumerate(acc.frags):
            out_n = n0 + wcb + (oi % cfrags) * 16 + (lane % 16)
            if out_n >= cfg["outputs"]: continue
            for e in range(8):
                reads.extend((t.prov, _unsh(out_n, n0), _unsh(t.act_k, k0), t.w_ref, t.sc_ref)
                             for t in frag.by_elem[e] if t.token == tok_sel)
    return gk_hi, st, reads

def emit_tile(lines: list[str], name: str, st: TileState, reads: list, cd: int, sd: int):
    lines.append(f"tile {name} lds {st.w_rows} {st.w_pitch} {st.sc_len}")
    for (wg, wv, ln, it, el), sn, sk, e in st.w_writes:
        sc_s = f"{_unsh(e.scale.byte_off, sd)} {_unsh(e.scale.byte_off, sd)}" if e.scale else "-"
        lines.append(f"WW {wg} {wv} {ln} {it} {el} {sn} {sk} {_unsh(e.byte_off, cd)} 0 - 0 {sc_s} {int(e.is_zero)}")
    for (wg, wv, ln, it, el), sl, e in st.sc_writes:
        sb = 0 if isinstance(e, ZeroVal) else _unsh(e.byte_off, sd)
        lines.append(f"SW {wg} {wv} {ln} {it} {el} {sl} {sb} {sb} {int(isinstance(e, ZeroVal) or e.is_zero)}")
    for (wg, wv, ln, it, el), on, ak, wr, sr in reads:
        lines.append(f"R {wg} {wv} {ln} {it} {el} {on} {ak} {wr.a} {wr.b} {sr.a if sr is not None else '-'}")

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("loom_file"); ap.add_argument("func"); ap.add_argument("-o", "--out", required=True)
    for k, dv in [("N", None), ("K", None), ("TN", 64), ("TK", 32), ("tile-rows", 16), ("wave-rows", 1),
                  ("wave-cols", 4), ("split-scales", 0), ("pipeline-depth", 1), ("token", 0), ("GN", 0)]:
        ap.add_argument(f"--{k}", type=int, required=(dv is None), default=dv)
    a = ap.parse_args(); params, body = parse_func(pathlib.Path(a.loom_file).read_text(), a.func)
    blks = a.K // 32; rb = blks * 34; pbuf = (((a.N + 3) // 4) * 4 if a.split_scales else a.N) * rb
    gn = a.GN if a.GN > 0 else (a.N + a.TN - 1) // a.TN
    cfg = dict(capacity=max(16, a.tile_rows), inputs=a.K, outputs=a.N, streams=1, tile_rows=a.tile_rows,
               tile_columns=a.TN, wave_rows=a.wave_rows, wave_columns=a.wave_cols, pipeline_depth=a.pipeline_depth,
               fragment_count=(a.tile_rows // a.wave_rows // 16) * (a.TN // a.wave_cols // 16),
               first=0, end=2, split_scales=bool(a.split_scales), row_bytes=rb, weight_origin=0, tk=a.TK, phys_buf_bytes=pbuf)
    secs, gk_hi, max_p = [], 0, 0
    for name, gni, gki, act in [("interior", 0, 0, a.TN <= a.N and a.TK <= a.K),
                                ("tailN", a.N // a.TN, 0, a.N % a.TN != 0 and a.TK <= a.K),
                                ("tailK", 0, a.K // a.TK, a.TN <= a.N and a.K % a.TK != 0),
                                ("tailNK", a.N // a.TN, a.K // a.TK, a.N % a.TN != 0 and a.K % a.TK != 0)]:
        if not act: continue
        gk_hi, st, reads = extract_tile(params, body, cfg, gni, gki, a.token)
        max_p = max(max_p, st.max_phys)
        emit_tile(secs, name, st, reads, *_shift_delta(bool(a.split_scales), rb, gni * a.TN, gki * a.TK))
    ql = f"quant q8_split_scales {rb} {blks} 0" if a.split_scales else f"quant q8_interleaved {rb} 0"
    pathlib.Path(a.out).write_text("\n".join([f"grid {a.N} {a.K} {a.TN} {a.TK} {gn} {gk_hi} {pbuf} {max_p}", ql] + secs) + "\n")

if __name__ == "__main__":
    main()
