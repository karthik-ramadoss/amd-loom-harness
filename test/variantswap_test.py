"""Unit tests for scripts/loom/variantswap.py (fake loom-link & HTTP, CPU-only, zero sleep)."""
import http.server, json, os, stat, sys, tempfile, threading, unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts", "loom"))


def _write(path, content):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb" if isinstance(content, bytes) else "w") as f:
        f.write(content)


def _make_fake_link(root, name="loom-link", *, old=False, fail=False):
    p = os.path.join(root, name)
    _write(p, f"""#!/usr/bin/env python3
import re, sys
args = sys.argv[1:]
if {old!r} and "--strip-debug" in args:
    sys.stderr.write("unknown flag: --strip-debug\\n"); sys.exit(2)
if {fail!r}:
    sys.stderr.write("unresolved link failure\\n"); sys.exit(1)
roots = [a.split("=@", 1)[1] for a in args if a.startswith("--root=@")]
libs = [a.split("=", 1)[1] for a in args if a.startswith("--library=")]
pos = [a for a in args if not a.startswith("-")]
defs = {{}}
for f in libs + pos:
    txt = open(f, encoding="utf-8").read()
    at = [m.start() for m in re.finditer(r"^\\s*(?:func|kernel|command)\\.def\\b", txt, re.M)] + [len(txt)]
    for a, b in zip(at, at[1:]):
        blk = txt[a:b].strip()
        m = re.match(r"^\\s*func\\.def\\b.*?@([\\w.$-]+)\\s*\\(", blk)
        if m:
            defs[m.group(1)] = blk
seen, todo = set(), list(roots)
while todo:
    n = todo.pop()
    if n not in seen:
        seen.add(n)
        if n in defs:
            todo.extend(re.findall(r"@([\\w.$-]+)", defs[n]))
out = "\\n".join(defs[n] for n in sorted(seen) if n in defs)
sys.stdout.buffer.write(("BC:" + out).encode())
""")
    os.chmod(p, os.stat(p).st_mode | stat.S_IEXEC)
    return p


def _make_pkg(root, name, *, kernel="kernel.def @k() {\n  %0 = func.call @k_helper() : () -> i32\n  %1 = func.call @shared_entry() : () -> i32\n  return\n}\n",
              k_helper="func.def @k_helper() {\n  %0 = arith.constant 1 : i32\n  return %0\n}\n",
              cmd="command.def @step(%x: i32) {\n  kernel.launch @k()\n  return\n}\n",
              epoch="func.def public export(\"text_shared_v1\") @shared_entry() {\n  %0 = arith.constant 1 : i32\n  return %0\n}\nfunc.def @epoch_tick() {\n  func.call @ctrl_helper()\n  return\n}\nfunc.def @ctrl_helper() {\n  %0 = arith.constant 1 : i32\n  return\n}\n",
              prep="func.def public @text_prepare_v1() {\n  func.call @epoch_tick()\n  return\n}\n",
              config=None, weight=b"W" * 1024, cxx="int p(){return 1;}\n", hdr="#define P 1\n",
              deploy='{"devices":[0]}', extra_libs=None, include_cxx=True, missing_lib=False):
    pkg = os.path.join(root, name)
    libs = ["program/k_main.loom", "program/helpers.loom", "program/step.loom", "program/epoch.loom"]
    for rel, content in (extra_libs or {}).items():
        libs.append(rel)
        _write(os.path.join(pkg, rel), content)
    if missing_lib:
        libs.append("program/missing.loom")
    if include_cxx:
        libs.append({
            "format": "cxx",
            "path": "program/shared/program/text/publish.cxx",
            "options": ["cxx:'I=../../..'"],
            "data": ["program/shared/program/text/pub.h"],
        })
    card = {
        "schema_version": 1,
        "model": {"id": "test-model"},
        "services": {"chat": {"kind": "text", "tokenizer": {"path": "tokenizer.json"}}},
        "variants": {"v0": {"services": {"chat": {"parameters": {"model": {"files": [{"path": "weights/m.gguf"}]}}}}}},
        "presets": {"p0": {"service": "chat", "variant": "v0", "programs": "main-src"}},
        "programs": {
            "main-src": {
                "directory": "program",
                "config": config if config is not None else {"tile": 16},
                "inputs": [{"path": "program/main_prepare.loom"}],
                "libraries": libs,
            }
        },
    }
    _write(os.path.join(pkg, "model.json"), json.dumps(card))
    _write(os.path.join(pkg, "llm_config.json"), '{"model_id":"test-model"}')
    _write(os.path.join(pkg, "tokenizer.json"), "tok_v1")
    _write(os.path.join(pkg, "deploy_d1.json"), deploy)
    _write(os.path.join(pkg, "weights/m.gguf"), weight)
    _write(os.path.join(pkg, "program/k_main.loom"), kernel)
    _write(os.path.join(pkg, "program/helpers.loom"), k_helper)
    _write(os.path.join(pkg, "program/step.loom"), cmd)
    _write(os.path.join(pkg, "program/epoch.loom"), epoch)
    _write(os.path.join(pkg, "program/main_prepare.loom"), prep)
    _write(os.path.join(pkg, "program/shared/program/text/publish.cxx"), cxx)
    _write(os.path.join(pkg, "program/shared/program/text/pub.h"), hdr)
    return pkg


class _FakeServer:
    def __init__(self, mode="ok"):
        self.mode, self.selected, self.counter, self.requests, self.removed = mode, 1, 1, [], []
        ref = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass
            def _send(self, code, obj):
                raw = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            def do_GET(self):
                ref.requests.append(("GET", self.path, dict(self.headers), None))
                if self.path == "/v1/models":
                    return self._send(200, {"data": [{"id": "test-model"}]})
                if self.path == "/v1/models/variants":
                    if ref.mode == "404":
                        return self._send(404, {"error": {"message": "not found"}})
                    return self._send(200, {"selected": ref.selected, "variants": []})
                self._send(404, {})
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
                ref.requests.append(("POST", self.path, dict(self.headers), body))
                if self.path == "/v1/models/variants":
                    if ref.mode == "422":
                        return self._send(422, {"variant": {"id": 9, "phase": "failed", "error": {"message": "bad"}}})
                    ref.counter += 1
                    return self._send(200, {"variant": {"id": ref.counter, "phase": "ready"}})
                if self.path == "/v1/models/variants/select":
                    if body.get("expected") != ref.selected:
                        return self._send(409, {"error": {"message": "cas"}})
                    ref.selected = body["variant"]
                    return self._send(200, {"selected": ref.selected})
                if self.path == "/v1/models/variants/remove":
                    ref.removed.append(body["variant"])
                    return self._send(200, {"removed": body["variant"]})
                self._send(404, {})

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class VariantSwapTests(unittest.TestCase):
    def setUp(self):
        import variantswap as vs
        self.vs = vs
        self.td = tempfile.TemporaryDirectory()
        self.root = self.td.name
        self.link = _make_fake_link(self.root)

    def tearDown(self):
        self.td.cleanup()

    def test_check_accepts_native_and_kernel_helpers_only(self):
        a = _make_pkg(self.root, "a")
        # 1. Pure kernel body edit passes.
        b_kern = _make_pkg(self.root, "b_kern", kernel="kernel.def @k() {\n  %0 = func.call @k_helper() : () -> i32\n  %1 = func.call @shared_entry() : () -> i32\n  %2 = arith.constant 2 : i32\n  return\n}\n")
        self.assertTrue(self.vs.check_swappable(a, b_kern, loom_link=self.link)["ok"])
        # 2. Helper that only kernels use passes (plus ignored .md/.log files pass).
        b_help = _make_pkg(self.root, "b_help", k_helper="func.def @k_helper() {\n  %0 = arith.constant 9 : i32\n  return %0\n}\n")
        _write(os.path.join(b_help, "NOTES.md"), "different note\n")
        _write(os.path.join(b_help, "run.log"), "different log\n")
        self.assertTrue(self.vs.check_swappable(a, b_help, loom_link=self.link)["ok"])
        # 3. New kernel plus its launch in an unchanged-signature command.def (and a new command.def) passes.
        b_newk = _make_pkg(
            self.root, "b_newk",
            extra_libs={"program/k2.loom": "kernel.def @k2() {\n  return\n}\ncommand.def @step2() {\n  kernel.launch @k2()\n  return\n}\n"},
            cmd="command.def @step(%x: i32) {\n  kernel.launch @k()\n  kernel.launch @k2()\n  return\n}\n",
        )
        self.assertTrue(self.vs.check_swappable(a, b_newk, loom_link=self.link)["ok"])

    def test_check_refuses_control_cmd_sig_deploy_missing_tool_and_non_kernel_changes(self):
        a = _make_pkg(self.root, "a")
        cases = [
            ("ctrl_only_fn", {"epoch": "func.def public export(\"text_shared_v1\") @shared_entry() {\n  %0 = arith.constant 1 : i32\n  return %0\n}\nfunc.def @epoch_tick() {\n  func.call @ctrl_helper()\n  return\n}\nfunc.def @ctrl_helper() {\n  %0 = arith.constant 9 : i32\n  return\n}\n"}, "control code"),
            ("exported_entry_called_by_kernel", {"epoch": "func.def public export(\"text_shared_v1\") @shared_entry() {\n  %0 = arith.constant 9 : i32\n  return %0\n}\nfunc.def @epoch_tick() {\n  func.call @ctrl_helper()\n  return\n}\nfunc.def @ctrl_helper() {\n  %0 = arith.constant 1 : i32\n  return\n}\n"}, "control code"),
            ("cmd_sig", {"cmd": "command.def @step(%x: i32, %y: i32) {\n  kernel.launch @k()\n  return\n}\n"}, "command"),
            ("deploy_diff", {"deploy": '{"devices":[0,1]}'}, "deploy_d1.json"),
            ("missing_lib", {"missing_lib": True}, "missing"),
            ("weights", {"weight": b"Z" * 1024}, "m.gguf"),
            ("config", {"config": {"tile": 32}}, "model.json"),
            ("inputs", {"prep": "func.def public @text_prepare_v1() {\n  %0 = arith.constant 2 : i32\n  return\n}\n"}, "main_prepare.loom"),
            ("cxx", {"cxx": "int p(){return 2;}\n"}, "publish.cxx"),
            ("cxx_hdr", {"hdr": "#define P 2\n"}, "pub.h"),
        ]
        for label, kw, expect in cases:
            with self.subTest(label=label):
                bad = _make_pkg(self.root, f"bad_{label}", **kw)
                r = self.vs.check_swappable(a, bad, loom_link=self.link)
                self.assertFalse(r["ok"], f"{label} should be refused, got {r}")
                self.assertIn(expect, r["reason"].lower(), f"{label}: {r['reason']}")

        # No _v<n> entry points, missing loom-link, old loom-link (no --strip-debug), failing loom-link -> all refuse.
        no_ep_a = _make_pkg(self.root, "no_ep_a", epoch="func.def @helper() {\n  return\n}\n", prep="func.def @prepare() {\n  return\n}\n")
        no_ep_b = _make_pkg(self.root, "no_ep_b", epoch="func.def @helper() {\n  return\n}\n", prep="func.def @prepare() {\n  return\n}\n")
        r_ep = self.vs.check_swappable(no_ep_a, no_ep_b, loom_link=self.link)
        self.assertFalse(r_ep["ok"])
        self.assertIn("entry point", r_ep["reason"].lower())

        b_ok = _make_pkg(self.root, "b_ok")
        r_none = self.vs.check_swappable(a, b_ok, loom_link="")
        self.assertFalse(r_none["ok"])
        self.assertIn("loom-link", r_none["reason"].lower())

        old_link = _make_fake_link(self.root, "loom-link-old", old=True)
        r_old = self.vs.check_swappable(a, b_ok, loom_link=old_link)
        self.assertFalse(r_old["ok"])
        self.assertIn("strip-debug", r_old["reason"].lower())

        bad_link = _make_fake_link(self.root, "loom-link-fail", fail=True)
        r_fail = self.vs.check_swappable(a, b_ok, loom_link=bad_link)
        self.assertFalse(r_fail["ok"])
        self.assertIn("loom-link", r_fail["reason"].lower())

    def test_resolve_sources_converts_cxx_fresh_into_tmp_dir(self):
        pkg = _make_pkg(self.root, "cxx_pkg")
        calls = os.path.join(self.root, "calls.log")
        stub = os.path.join(self.root, "loom-import-cxx")
        _write(stub, f"""#!/usr/bin/env python3
import sys
with open({calls!r}, "a") as f: f.write(" ".join(sys.argv[1:]) + "\\n")
out = [a.split("=", 1)[1] for a in sys.argv[1:] if a.startswith("--output=")][0]
with open(out, "wb") as f: f.write(b"BC")
""")
        os.chmod(stub, os.stat(stub).st_mode | stat.S_IEXEC)
        t1, t2 = os.path.join(self.root, "t1"), os.path.join(self.root, "t2")
        _, s1 = self.vs.resolve_sources(pkg, preset="p0", tmp_dir=t1, import_cxx=stub)
        _, s2 = self.vs.resolve_sources(pkg, preset="p0", tmp_dir=t2, import_cxx=stub)
        self.assertTrue(s1[-1].startswith(t1) and s1[-1].endswith(".loombc"))
        self.assertTrue(s2[-1].startswith(t2) and s2[-1].endswith(".loombc"))
        with open(calls) as f:
            self.assertEqual(len(f.read().splitlines()), 2)

    def test_http_abba_selects_and_failure_cleanup(self):
        a = _make_pkg(self.root, "ha", include_cxx=False)
        b = _make_pkg(self.root, "hb", kernel="kernel.def @k() {\n  %0 = arith.constant 9 : i32\n  return\n}\n", include_cxx=False)
        srv = _FakeServer("ok")
        try:
            sess = self.vs.prepare_session(srv.url, a, b, preset="p0")
            for arm in ("champ", "trial", "trial", "champ"):
                sess.select(arm)
            sels = [r[3] for r in srv.requests if r[1].endswith("/select")]
            self.assertEqual(len(sels), 2)
            self.assertEqual(sels[0], {"model": "test-model", "variant": 2, "expected": 1})
            self.assertEqual(sels[1], {"model": "test-model", "variant": 1, "expected": 2})
        finally:
            srv.close()

        for mode in ("404", "422"):
            srv = _FakeServer(mode)
            try:
                with self.assertRaises(RuntimeError):
                    self.vs.prepare_session(srv.url, a, b, preset="p0")
                if mode == "422":
                    self.assertEqual(srv.removed, [9])
            finally:
                srv.close()


if __name__ == "__main__":
    unittest.main()
