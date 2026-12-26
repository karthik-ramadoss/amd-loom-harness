#!/usr/bin/env python3
"""Single-server kernel comparison helper via loom-serve's loom.variants API."""
import argparse, hashlib, json, os, re, shlex, shutil, subprocess, tempfile, time, urllib.error, urllib.request
from pathlib import Path

_WEIGHT_EXTS = (".gguf", ".safetensors", ".bin", ".irpa", ".hset")
_SKIP_EXTS = (".md", ".txt", ".log", ".jsonl")
_DEF = re.compile(r"^\s*func\.def\b(.*?)@([\w.$-]+)\s*\(", re.M)
_CMD = re.compile(r"^\s*command\.def[^{]*", re.M)

def _find_tool(name, override=None, env_key=None):
    if override is not None:
        return override if override and os.path.isfile(override) else None
    sb, venv = os.environ.get("LOOM_SERVE_BIN"), os.environ.get("LOOM_VENV")
    cands = (os.environ.get(env_key) if env_key else None, sb and os.path.join(os.path.dirname(sb), name),
             venv and os.path.join(venv, "bin", name), shutil.which(name), os.path.expanduser(f"~/loom/.venv/bin/{name}"))
    return next((c for c in cands if c and os.path.isfile(c)), None)

def _res(pkg_dir, rel, sub=None):
    p = os.path.join(pkg_dir, rel)
    return p if os.path.isfile(p) or not sub else os.path.join(pkg_dir, sub, rel)

def _paths(v):
    if isinstance(v, str):
        return [v]
    return [v["path"], *(d for d in v.get("data") or [] if isinstance(d, str))] if isinstance(v, dict) and isinstance(v.get("path"), str) else []

def _same_file(fa, fb, weight=False):
    if not (os.path.isfile(fa) and os.path.isfile(fb)):
        return False
    ra, rb = os.path.realpath(fa), os.path.realpath(fb)
    if ra == rb:
        return True
    sz = os.path.getsize(ra)
    if sz != os.path.getsize(rb):
        return False
    if not weight:
        return Path(ra).read_bytes() == Path(rb).read_bytes()
    def sig(p):
        with open(p, "rb") as f:
            h = f.read(65536)
            f.seek(max(0, sz - 65536))
            return hashlib.sha256(h + f.read(65536)).digest()
    return sig(ra) == sig(rb)

def _load_pkg(pkg, preset=None):
    cp = os.path.abspath(pkg) if os.path.isfile(pkg) else os.path.join(os.path.abspath(pkg), "model.json")
    card = json.loads(Path(cp).read_text(encoding="utf-8"))
    presets = card.get("presets") or {}
    if preset is not None and preset not in presets:
        raise ValueError(f"unknown preset: {preset}")
    pre = preset or card.get("default_preset") or (next(iter(presets)) if len(presets) == 1 else None)
    pr = (presets.get(pre) or {}).get("programs") if pre else None
    vals = [pr] if isinstance(pr, str) else pr.values() if isinstance(pr, dict) else pr
    progs = ([x for x in vals if isinstance(x, str)] if isinstance(pr, (str, list, dict))
             else list((card.get("programs") or {}).keys()))
    return os.path.dirname(cp), cp, card, pre, progs

def _strip_loom(card, prog):
    pv = (card.get("programs") or {}).get(prog) or {}
    if not isinstance(pv.get("libraries"), list):
        return card
    libs = [x for x in pv["libraries"] if not (isinstance(x, str) and x.endswith(".loom"))]
    return {**card, "programs": {**card["programs"], prog: {**pv, "libraries": libs}}}

def _roots_of(text):
    return list(dict.fromkeys(n for pre, n in _DEF.findall(text)
                              if re.search(r"_v\d+$", n) or re.search(r'export\(\s*"[^"]*_v\d+"\s*\)', pre)))

def _prog_files(pdir, card, prog):
    p = (card.get("programs") or {}).get(prog) or {}
    sub, libs_raw, inps_raw = p.get("directory"), p.get("libraries") or [], p.get("inputs") or []
    for rel in (r for ent in libs_raw + inps_raw for r in _paths(ent)):
        if not os.path.isfile(_res(pdir, rel, sub)):
            raise FileNotFoundError(rel)
    relp = lambda r: os.path.normpath(os.path.relpath(_res(pdir, r, sub), pdir))
    libs = [relp(r) for r in libs_raw if isinstance(r, str) and r.endswith(".loom")]
    inps = [(relp(ps[0]), [relp(d) for d in ps[1:] if d.endswith(".loom")])
            for ent in inps_raw for ps in (_paths(ent),) if ps and ps[0].endswith(".loom")]
    return libs, inps

def _commands(pdir, libs):
    rd = lambda r: Path(os.path.join(pdir, r)).read_text(encoding="utf-8", errors="replace")
    return {re.sub(r"\s+", " ", h).strip() for r in libs for h in _CMD.findall(rd(r))}

def _link_ctrl(pdir, libs, inps, tool):
    out = {}
    for f, data, own in [(f, d, True) for f, d in inps] + [(f, [], False) for f in libs]:
        roots = _roots_of(Path(os.path.join(pdir, f)).read_text(encoding="utf-8", errors="replace"))
        if not roots:
            continue
        cmd = [tool, "--mode=link", "--to=bc", "--strip-debug", "--allow-unresolved",
               *[f"--root=@{r}" for r in roots], *[f"--library={l}" for l in dict.fromkeys(libs + data)],
               *([f] if own else [])]
        r = subprocess.run(cmd, cwd=pdir, capture_output=True)
        if r.returncode != 0 or not r.stdout:
            msg = (r.stderr or r.stdout).decode(errors="replace").strip()[:240]
            raise RuntimeError(f"loom-link failed on {f} ({r.returncode}): {msg or 'empty output'}")
        out[f] = r.stdout
    if not out:
        raise RuntimeError("no control entry points found")
    return out

def _walk_pkg(root, skip_rels):
    files, seen = {}, set()
    for dp, dirs, fns in os.walk(root, followlinks=True):
        st = os.stat(dp)
        if (st.st_dev, st.st_ino) in seen:
            dirs[:] = []
            continue
        seen.add((st.st_dev, st.st_ino))
        for fn in sorted(fns):
            fp = os.path.join(dp, fn)
            rel = os.path.normpath(os.path.relpath(fp, root))
            if not fn.lower().endswith(_SKIP_EXTS) and rel not in skip_rels:
                files[rel] = fp
    return files

def check_swappable(pkg_a, pkg_b, preset=None, loom_link=None):
    fail = lambda r: {"ok": False, "reason": r}
    try:
        pa, cpa, ca, pre_a, progs_a = _load_pkg(pkg_a, preset)
        pb, cpb, cb, pre_b, progs_b = _load_pkg(pkg_b, preset)
    except (OSError, ValueError) as e:
        return fail(f"package unreadable: {e}")
    if pre_a != pre_b or progs_a != progs_b:
        return fail("model.json preset or active programs differ")
    if len(progs_a) != 1:
        return fail(f"expected 1 active program, got {len(progs_a)}")
    prog = progs_a[0]
    if _strip_loom(ca, prog) != _strip_loom(cb, prog):
        return fail("model.json differs outside program .loom libraries")
    try:
        la, ia = _prog_files(pa, ca, prog)
        lb, ib = _prog_files(pb, cb, prog)
    except FileNotFoundError as e:
        return fail(f"listed file missing: {e}")
    missing_cmds = _commands(pa, la) - _commands(pb, lb)
    if missing_cmds:
        return fail(f"command signature changed: {sorted(missing_cmds)[0][:120]}")
    fa = _walk_pkg(pa, {os.path.normpath(os.path.relpath(cpa, pa))} | set(la))
    fb = _walk_pkg(pb, {os.path.normpath(os.path.relpath(cpb, pb))} | set(lb))
    if set(fa) != set(fb):
        return fail(f"package files differ: {sorted(set(fa) ^ set(fb))[0]}")
    diff = next(((rel, rel.lower().endswith(_WEIGHT_EXTS)) for rel in sorted(fa)
                 if not _same_file(fa[rel], fb[rel], rel.lower().endswith(_WEIGHT_EXTS))), None)
    if diff:
        return fail(f"{'weights' if diff[1] else 'file'} differs: {diff[0]}")
    tool = _find_tool("loom-link", loom_link, "LOOM_LINK")
    if not tool:
        return fail("loom-link not found")
    try:
        oa, ob = _link_ctrl(pa, la, ia, tool), _link_ctrl(pb, lb, ib, tool)
    except RuntimeError as e:
        return fail(str(e))
    diffs = [f for f in sorted(set(oa) | set(ob)) if oa.get(f) != ob.get(f)]
    if diffs:
        return fail("control code differs: " + ", ".join(diffs[:4]) + (f" (+{len(diffs) - 4})" if len(diffs) > 4 else ""))
    return {"ok": True, "reason": "", "preset": pre_a}

def _import_cxx(ent, pkg_dir, sub, tmp_dir, idx, import_cxx):
    tool = _find_tool("loom-import-cxx", import_cxx, "LOOM_IMPORT_CXX")
    if not tool:
        raise RuntimeError("loom-import-cxx not found for cxx library entry")
    src = _res(pkg_dir, ent["path"], sub)
    sdir, flags = os.path.dirname(os.path.abspath(src)), []
    for raw in ent.get("options") or []:
        s = (raw[4:] if raw.startswith("cxx:") else raw).strip("'\"")
        for tok in shlex.split(s):
            if tok.startswith(("I=", "D=")):
                val = os.path.abspath(os.path.join(sdir, tok[2:])) if tok[0] == "I" else tok[2:]
                flags.append(f"--{tok[:2]}{val}")
            elif tok.startswith("-"):
                flags.append(tok)
    os.makedirs(tmp_dir, exist_ok=True)
    bc = os.path.join(tmp_dir, f"cxx_{idx}.loombc")
    r = subprocess.run([tool, "--to=bc", *flags, f"--output={bc}", src], capture_output=True, text=True)
    if r.returncode != 0:
        Path(bc).unlink(missing_ok=True)
        raise RuntimeError(f"loom-import-cxx failed ({r.returncode}): {(r.stderr or r.stdout)[-300:]}")
    return bc

def resolve_sources(pkg, preset=None, tmp_dir=None, import_cxx=None):
    pkg_dir, _, card, _, progs = _load_pkg(pkg, preset)
    prog = card["programs"][progs[0]]
    sub, tdir, out = prog.get("directory"), tmp_dir or tempfile.mkdtemp(prefix="loom-swap-"), []
    for idx, ent in enumerate(prog.get("libraries") or []):
        if isinstance(ent, str):
            out.append(ent if os.path.exists(os.path.join(pkg_dir, ent)) else _res(pkg_dir, ent, sub))
        elif isinstance(ent, dict) and ent.get("format") == "cxx":
            out.append(_import_cxx(ent, pkg_dir, sub, tdir, idx, import_cxx))
        else:
            raise RuntimeError(f"unsupported library entry: {ent!r}")
    return pkg_dir, out

class SwapSession:
    def __init__(self, url, model, ids, current, stage_s=0.0, clock=time.monotonic, timeout=600):
        self.url, self.model, self.ids, self.current = url.rstrip("/"), model, dict(ids), current
        self.stage_s, self.clock, self.timeout = stage_s, clock, timeout

    def _http(self, path, body=None, headers=None, timeout=None):
        req = urllib.request.Request(self.url + path, data=None if body is None else json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode(errors="replace")[:4000]
            try:
                return exc.code, json.loads(raw)
            except ValueError:
                return exc.code, raw
        except Exception as exc:
            return 0, str(exc)

    def select(self, arm):
        target = self.ids[{"champ": "A", "trial": "B"}.get(arm, arm)]
        if target == self.current:
            return {"ok": True, "switched": False, "variant": target}
        body = {"model": self.model, "variant": target, "expected": self.current}
        code, data = self._http("/v1/models/variants/select", body, timeout=60)
        if code != 200:
            raise RuntimeError(f"variant select failed ({code}): {data}")
        self.current = target
        return {"ok": True, "switched": True, "variant": target}

def prepare_session(url, pkg_a, pkg_b, *, preset=None, tmp_dir=None, import_cxx=None, clock=time.monotonic, timeout=600):
    sess = SwapSession(url, "", {}, None, clock=clock, timeout=timeout)
    def must(path, check, label, **kw):
        c, d = sess._http(path, **kw)
        if c != 200 or not isinstance(d, dict) or not check(d):
            raise RuntimeError(f"{label} failed ({c}): {d}")
        return d
    sess.model = must("/v1/models", lambda d: d.get("data"), "GET /v1/models", timeout=30)["data"][0]["id"]
    v = must("/v1/models/variants", lambda d: d.get("selected") is not None, "GET /v1/models/variants",
             headers={"X-Loom-Model": sess.model}, timeout=30)
    sess.ids["A"] = sess.current = v["selected"]
    bdir, srcs = resolve_sources(pkg_b, preset=preset, tmp_dir=tmp_dir, import_cxx=import_cxx)
    t0 = clock()
    req = {"model": sess.model, "base": sess.current, "base_directory": bdir, "sources": srcs, "wait": True}
    sc, sd = sess._http("/v1/models/variants", req)
    var = sd.get("variant") if isinstance(sd, dict) else None
    if sc != 200 or not isinstance(var, dict) or var.get("phase") != "ready":
        if isinstance(var, dict) and var.get("id") is not None:
            sess._http("/v1/models/variants/remove", {"model": sess.model, "variant": var["id"]}, timeout=30)
        err = (var.get("error") if isinstance(var, dict) else None) or (sd.get("error") if isinstance(sd, dict) else None)
        raise RuntimeError(f"stage B failed ({sc}): {err.get('message') if isinstance(err, dict) and err.get('message') else sd}")
    sess.ids["B"], sess.stage_s = var["id"], round(clock() - t0, 3)
    return sess

def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("op", choices=("check", "prepare", "select"))
    for k in ("--a", "--b", "--url", "--state", "--arm", "--preset", "--tmp-dir", "--import-cxx", "--loom-link"):
        ap.add_argument(k)
    ns = ap.parse_args(argv)
    try:
        if ns.op == "check":
            res = check_swappable(ns.a, ns.b, preset=ns.preset, loom_link=ns.loom_link)
        elif ns.op == "prepare":
            s = prepare_session(ns.url, ns.a, ns.b, preset=ns.preset, tmp_dir=ns.tmp_dir, import_cxx=ns.import_cxx)
            st = {"url": s.url, "model": s.model, "ids": s.ids, "current": s.current, "stage_s": s.stage_s}
            Path(ns.state).write_text(json.dumps(st), encoding="utf-8")
            res = {"ok": True, **st}
        else:
            st = json.loads(Path(ns.state).read_text(encoding="utf-8"))
            s = SwapSession(st["url"], st["model"], st["ids"], st["current"])
            res = s.select(ns.arm)
            Path(ns.state).write_text(json.dumps({**st, "current": s.current}), encoding="utf-8")
    except Exception as e:
        res = {"ok": False, "reason": str(e)}
    print(json.dumps(res))

if __name__ == "__main__":
    main()
