#!/usr/bin/env python3
"""Single-server kernel comparison helper via loom-serve's loom.variants API."""
import argparse, hashlib, json, os, shlex, shutil, subprocess, tempfile, time
import urllib.error, urllib.request
from pathlib import Path

_WEIGHT_EXTS = (".gguf", ".safetensors", ".bin")

def _res(pkg_dir, rel, sub=None):
    p = os.path.join(pkg_dir, rel)
    return p if os.path.isfile(p) or not sub else os.path.join(pkg_dir, sub, rel)

def _same_file(fa, fb, *, weight=False):
    ea, eb = os.path.isfile(fa), os.path.isfile(fb)
    if ea != eb or not ea:
        return ea == eb
    if not weight:
        return Path(fa).read_bytes() == Path(fb).read_bytes()
    ra, rb = os.path.realpath(fa), os.path.realpath(fb)
    if ra == rb:
        return True
    def sig(p):
        sz = os.path.getsize(p)
        with open(p, "rb") as f:
            head = f.read(65536)
            f.seek(max(0, sz - 65536))
            return sz, hashlib.sha256(head + f.read(65536)).digest()
    return sig(ra) == sig(rb)

def _load_pkg(pkg, preset=None):
    card_path = os.path.abspath(pkg) if os.path.isfile(pkg) else os.path.join(os.path.abspath(pkg), "model.json")
    card = json.loads(Path(card_path).read_text(encoding="utf-8"))
    presets = card.get("presets") or {}
    pre = preset or card.get("default_preset") or (next(iter(presets)) if len(presets) == 1 else None)
    return os.path.dirname(card_path), card_path, card, pre

def _active_programs(card, preset):
    p = (card.get("presets") or {}).get(preset) if preset else None
    pr = p.get("programs") if isinstance(p, dict) else None
    if isinstance(pr, str):
        return [pr]
    if isinstance(pr, (list, dict)):
        return [x for x in (pr.values() if isinstance(pr, dict) else pr) if isinstance(x, str)]
    return list((card.get("programs") or {}).keys())

def _is_swappable_loom(ent):
    if not (isinstance(ent, str) and ent.endswith(".loom")):
        return False
    name = os.path.basename(ent.replace("\\", "/"))
    return name not in ("control.loom", "prepare.loom") and not name.endswith(("_control.loom", "_prepare.loom"))

def _strip_loom_libs(card):
    progs = card.get("programs")
    if not isinstance(progs, dict):
        return card
    keep = lambda v: (
        {**v, "libraries": [x for x in v["libraries"] if not _is_swappable_loom(x)]}
        if isinstance(v, dict) and isinstance(v.get("libraries"), list) else v
    )
    return {**card, "programs": {k: keep(v) for k, v in progs.items()}}

def _walk_strings(obj):
    if isinstance(obj, str) and obj and "\0" not in obj and "\n" not in obj:
        yield obj
    elif isinstance(obj, (dict, list)):
        for v in (obj.values() if isinstance(obj, dict) else obj):
            yield from _walk_strings(v)

def check_swappable(pkg_a, pkg_b, preset=None):
    try:
        pa, cpa, ca, pre_a = _load_pkg(pkg_a, preset)
        pb, cpb, cb, pre_b = _load_pkg(pkg_b, preset)
    except (OSError, ValueError) as e:
        return {"ok": False, "reason": f"package unreadable: {e}"}
    sa, sb = _strip_loom_libs(ca), _strip_loom_libs(cb)
    if sa != sb or pre_a != pre_b:
        return {"ok": False, "reason": "model.json differs outside program .loom libraries"}
    progs = _active_programs(ca, pre_a)
    if len(progs) != 1:
        return {"ok": False, "reason": f"expected 1 active program, got {len(progs)}"}
    subs = list(dict.fromkeys([
        None,
        *(v.get("directory") for v in (ca.get("programs") or {}).values()
          if isinstance(v, dict) and isinstance(v.get("directory"), str) and v.get("directory")),
    ]))
    rels = (set(_walk_strings(sa)) | {"llm_config.json", "tokenizer.json"}) - {"model.json"}
    for rel in sorted(rels):
        for sub in subs:
            fa = os.path.join(pa, sub, rel) if sub else os.path.join(pa, rel)
            fb = os.path.join(pb, sub, rel) if sub else os.path.join(pb, rel)
            if os.path.abspath(fa) == cpa or os.path.abspath(fb) == cpb:
                continue
            if os.path.isfile(fa) or os.path.isfile(fb):
                wt = rel.endswith(_WEIGHT_EXTS)
                if not _same_file(fa, fb, weight=wt):
                    return {"ok": False, "reason": f"{'weights' if wt else 'file'} differs: {rel}"}
    return {"ok": True, "reason": "", "preset": pre_a}

def _import_cxx(ent, pkg_dir, sub, cache_dir, import_cxx):
    sb, venv = os.environ.get("LOOM_SERVE_BIN"), os.environ.get("LOOM_VENV")
    cands = (
        import_cxx, os.environ.get("LOOM_IMPORT_CXX"),
        os.path.join(os.path.dirname(sb), "loom-import-cxx") if sb else None,
        os.path.join(venv, "bin", "loom-import-cxx") if venv else None,
        shutil.which("loom-import-cxx"), os.path.expanduser("~/loom/.venv/bin/loom-import-cxx"),
    )
    tool = next((c for c in cands if c and os.path.isfile(c)), None)
    if not tool:
        raise RuntimeError("loom-import-cxx not found for cxx library entry")
    src = _res(pkg_dir, ent["path"], sub)
    sdir, flags = os.path.dirname(os.path.abspath(src)), []
    for raw in ent.get("options") or []:
        s = raw[4:] if raw.startswith("cxx:") else raw
        s = s[1:-1] if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"') else s
        for tok in shlex.split(s):
            if tok.startswith("I="):
                flags.append("--I=" + os.path.abspath(os.path.join(sdir, tok[2:])))
            elif tok.startswith("D="):
                flags.append("--D=" + tok[2:])
            elif tok.startswith("-"):
                flags.append(tok)
    h, st = hashlib.sha256(), os.stat(tool)
    h.update(f"{tool}:{st.st_size}:{st.st_mtime_ns}:{' '.join(flags)}".encode() + Path(src).read_bytes())
    for d in ent.get("data") or []:
        dp = _res(pkg_dir, d, sub)
        h.update(d.encode() + b"\0" + (Path(dp).read_bytes() if os.path.isfile(dp) else b""))
    os.makedirs(cache_dir, exist_ok=True)
    bc = os.path.join(cache_dir, f"{h.hexdigest()[:24]}.loombc")
    if not os.path.isfile(bc):
        tmp = f"{bc}.{os.getpid()}.tmp"
        r = subprocess.run([tool, "--to=bc", *flags, f"--output={tmp}", src], capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError(f"loom-import-cxx failed ({r.returncode}): {(r.stderr or r.stdout)[-300:]}")
        os.replace(tmp, bc)
    return bc

def resolve_sources(pkg, preset=None, cache_dir=None, import_cxx=None):
    pkg_dir, _, card, pre = _load_pkg(pkg, preset)
    prog = card["programs"][_active_programs(card, pre)[0]]
    sub = prog.get("directory")
    cdir = cache_dir or os.path.join(os.environ.get("TMPDIR") or tempfile.gettempdir(), "loom-swap-cache")
    out = []
    for ent in prog.get("libraries") or []:
        if isinstance(ent, str):
            out.append(ent if os.path.exists(os.path.join(pkg_dir, ent)) else _res(pkg_dir, ent, sub))
        elif isinstance(ent, dict) and ent.get("format") == "cxx":
            out.append(_import_cxx(ent, pkg_dir, sub, cdir, import_cxx))
        else:
            raise RuntimeError(f"unsupported library entry: {ent!r}")
    return pkg_dir, out

class SwapSession:
    def __init__(self, url, model, ids, current, stage_s=0.0, clock=time.monotonic, timeout=600):
        self.url, self.model, self.ids, self.current = url.rstrip("/"), model, dict(ids), current
        self.stage_s, self.clock, self.timeout = stage_s, clock, timeout

    def _http(self, path, body=None, headers=None, timeout=None):
        req = urllib.request.Request(
            self.url + path,
            data=None if body is None else json.dumps(body).encode(),
            headers={"Content-Type": "application/json", **(headers or {})},
        )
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

    def remove(self, vid):
        self._http("/v1/models/variants/remove", {"model": self.model, "variant": vid}, timeout=30)

    def cleanup(self):
        if "B" not in self.ids:
            return []
        self.remove(self.ids["B"])
        return [self.ids["B"]]

def prepare_session(url, pkg_a, pkg_b, *, preset=None, cache_dir=None, import_cxx=None,
                    clock=time.monotonic, timeout=600):
    sess = SwapSession(url, "", {}, None, clock=clock, timeout=timeout)
    c, d = sess._http("/v1/models", timeout=30)
    if c != 200 or not isinstance(d, dict) or not (d.get("data") or []):
        raise RuntimeError(f"GET /v1/models failed ({c}): {d}")
    sess.model = d["data"][0]["id"]
    c, d = sess._http("/v1/models/variants", headers={"X-Loom-Model": sess.model}, timeout=30)
    if c != 200 or not isinstance(d, dict) or d.get("selected") is None:
        raise RuntimeError(f"GET /v1/models/variants failed ({c}): {d}")
    base_id = sess.ids["A"] = sess.current = d["selected"]
    bdir, srcs = resolve_sources(pkg_b, preset=preset, cache_dir=cache_dir, import_cxx=import_cxx)
    t0 = clock()
    req = {"model": sess.model, "base": base_id, "base_directory": bdir, "sources": srcs, "wait": True}
    sc, sd = sess._http("/v1/models/variants", req)
    var = sd.get("variant") if isinstance(sd, dict) else None
    if sc != 200 or not isinstance(var, dict) or var.get("phase") != "ready":
        if isinstance(var, dict) and var.get("id") is not None:
            sess.remove(var["id"])
        err = (var.get("error") if isinstance(var, dict) else None) or (
            sd.get("error") if isinstance(sd, dict) else None
        )
        msg = err.get("message") if isinstance(err, dict) and err.get("message") else sd
        raise RuntimeError(f"stage B failed ({sc}): {msg}")
    sess.ids["B"], sess.stage_s = var["id"], round(clock() - t0, 3)
    return sess

def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("op", choices=("check", "prepare", "select", "cleanup"))
    for k in ("--a", "--b", "--url", "--state", "--arm", "--preset", "--cache-dir", "--import-cxx"):
        ap.add_argument(k)
    ns = ap.parse_args(argv)
    try:
        if ns.op == "check":
            res = check_swappable(ns.a, ns.b, preset=ns.preset)
        elif ns.op == "prepare":
            s = prepare_session(
                ns.url, ns.a, ns.b, preset=ns.preset, cache_dir=ns.cache_dir, import_cxx=ns.import_cxx
            )
            st = {"url": s.url, "model": s.model, "ids": s.ids, "current": s.current, "stage_s": s.stage_s}
            Path(ns.state).write_text(json.dumps(st), encoding="utf-8")
            res = {"ok": True, **st}
        else:
            st = json.loads(Path(ns.state).read_text(encoding="utf-8"))
            s = SwapSession(st["url"], st["model"], st["ids"], st["current"])
            if ns.op == "select":
                res = s.select(ns.arm)
                Path(ns.state).write_text(json.dumps({**st, "current": s.current}), encoding="utf-8")
            else:
                res = {"ok": True, "removed": s.cleanup()}
    except Exception as e:
        res = {"ok": False, "reason": str(e)}
    print(json.dumps(res))

if __name__ == "__main__":
    main()
