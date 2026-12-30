"""Unit tests for scripts/loom/variantswap.py (CPU-only, zero sleep, no external tools)."""
import http.server, json, os, stat, sys, tempfile, threading, unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts", "loom"))


def _write(path, content):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb" if isinstance(content, bytes) else "w") as f:
        f.write(content)


def _make_pkg(root, name, *,
              kernel="kernel.def @k() {\n  %0 = arith.constant 1 : i32\n  return\n}\nfunc.def @after_k() {\n  return\n}\n",
              k_helper="func.def @k_helper() {\n  %0 = arith.constant 1 : i32\n  return %0\n}\nconfig.def @tile = 16 : i32\ntemplate.def @tpl() {\n  return\n}\n  func.def @indented() {\n  return\n}\n",
              prep_k="kernel.def @prep_weights() {\n  %0 = arith.constant 1 : i32\n  return\n}\n",
              cmd="kernel.decl @k()\ncommand.def @step(%x: i32) {\n  kernel.launch @k()\n  return\n}\n",
              prep="func.def public @text_prepare_v1() {\n  return\n}\n",
              config=None, weight=b"W" * 1024, cxx="int p(){return 1;}\n", hdr="#define P 1\n",
              deploy='{"devices":[0]}', extra_libs=None, include_cxx=True, missing_lib=False, drop_cmd=False):
    pkg = os.path.join(root, name)
    libs = ["program/k_main.loom", "program/helpers.loom", "program/prep_k.loom"]
    if not drop_cmd:
        libs.append("program/step.loom")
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
    _write(os.path.join(pkg, "program/prep_k.loom"), prep_k)
    if not drop_cmd:
        _write(os.path.join(pkg, "program/step.loom"), cmd)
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

    def tearDown(self):
        self.td.cleanup()

    def test_check_accepts_kernel_and_command_bodies_and_new_kernel(self):
        a = _make_pkg(self.root, "a")
        # 1. Kernel body edit (plus ignored .md/.log and comments) passes.
        b_kern = _make_pkg(
            self.root, "b_kern",
            kernel="// tuned\nkernel.def @k() {\n  %0 = arith.constant 2 : i32\n  return\n}\nfunc.def @after_k() {\n  return\n}\n",
        )
        _write(os.path.join(b_kern, "NOTES.md"), "different note\n")
        _write(os.path.join(b_kern, "run.log"), "different log\n")
        self.assertTrue(self.vs.check_swappable(a, b_kern)["ok"])
        # 2. Command body edit with unchanged header passes.
        b_cmd = _make_pkg(
            self.root, "b_cmd",
            cmd="kernel.decl @k()\ncommand.def @step(%x: i32) {\n  kernel.launch @k()\n  kernel.launch @k()\n  return\n}\n",
        )
        self.assertTrue(self.vs.check_swappable(a, b_cmd)["ok"])
        # 3. New kernel + kernel.decl + launch in unchanged-header command (plus new command) passes.
        b_newk = _make_pkg(
            self.root, "b_newk",
            extra_libs={"program/k2.loom": "kernel.def @k2() {\n  return\n}\ncommand.def @step2() {\n  kernel.launch @k2()\n  return\n}\n"},
            cmd="kernel.decl @k()\nkernel.decl @k2()\ncommand.def @step(%x: i32) {\n  kernel.launch @k()\n  kernel.launch @k2()\n  return\n}\n",
        )
        self.assertTrue(self.vs.check_swappable(a, b_newk)["ok"])

    def test_check_refuses_non_body_unsafe_and_non_kernel_changes(self):
        a = _make_pkg(self.root, "a")
        base_h = "func.def @k_helper() {\n  %0 = arith.constant 1 : i32\n  return %0\n}\nconfig.def @tile = 16 : i32\ntemplate.def @tpl() {\n  return\n}\n  func.def @indented() {\n  return\n}\n"
        cases = [
            ("helper_fn", {"k_helper": base_h.replace("constant 1", "constant 9")}, "other code"),
            ("constant", {"k_helper": base_h.replace("= 16", "= 32")}, "other code"),
            ("template", {"k_helper": base_h.replace("@tpl() {\n  return", "@tpl() {\n  %0 = arith.constant 2 : i32\n  return")}, "other code"),
            ("indented_fn", {"k_helper": base_h.replace("@indented() {\n  return", "@indented() {\n  %0 = arith.constant 2 : i32\n  return")}, "other code"),
            ("after_block_fn", {"kernel": "kernel.def @k() {\n  %0 = arith.constant 1 : i32\n  return\n}\nfunc.def @after_k() {\n  %0 = arith.constant 2 : i32\n  return\n}\n"}, "other code"),
            ("cmd_header", {"cmd": "kernel.decl @k()\ncommand.def @step(%x: i32, %y: i32) {\n  kernel.launch @k()\n  return\n}\n"}, "command"),
            ("cmd_removed", {"drop_cmd": True}, "command"),
            ("prep_kernel", {"prep_k": "kernel.def @prep_weights() {\n  %0 = arith.constant 9 : i32\n  return\n}\n"}, "prep"),
            ("pack_new_kernel", {"extra_libs": {"program/pk.loom": "kernel.def @pack_w() {\n  return\n}\n"}}, "pack"),
            ("vision_new_kernel", {"extra_libs": {"program/v.loom": "kernel.def @vision_enc() {\n  return\n}\n"}}, "vision"),
            ("vis_block_name", {"extra_libs": {"program/k3.loom": "kernel.def @nc_vis_resize_norm() {\n  return\n}\n"}}, "vis"),
            ("vis_file_name", {"extra_libs": {"program/kernel/nc_vision.loom": "kernel.def @k_enc() {\n  return\n}\n"}}, "vision"),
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
                r = self.vs.check_swappable(a, bad)
                self.assertFalse(r["ok"], f"{label} should be refused, got {r}")
                self.assertIn(expect, r["reason"].lower(), f"{label}: {r['reason']}")

    def test_strict_block_odd_cases(self):
        cases = [
            ("one line", "kernel.def @x() {}\nfunc.def @h() {\n  a %d\n}\n", False),
            ("comment after }", "kernel.def @x() {\n  k\n} // end\nfunc.def @h() {\n  a %d\n}\n", False),
            ("one line, indented", "command.def @x() {}\n  func.def @h() {\n    a %d\n  }\nkernel.def @y() {\n  k\n}\n", False),
            ("constant between", "kernel.def @x() {}\nconfig.def @c = %d : i32\nfunc.def @h() {\n  a\n}\n", False),
            ("launch in one line", "kernel.def @x() {\n  k\n} launch(%%a) {}\nfunc.def @h() {\n  a %d\n}\n", False),
            ("body (allowed)", "kernel.def @x() {\n  k %d\n}\nfunc.def @h() {\n  a\n}\n", True),
            ("args over lines (allowed)", "command.def @x(%%a: buffer,\n    %%b: buffer) {\n  k %d\n}\n", True),
            ("two parts (allowed)", "kernel.def @x() {\n  k\n} launch(%%a,\n    %%b) {\n  k %d\n}\n", True),
            ("indented func.def", "kernel.def @x() {\n  k\n  }\n  func.def @h() {\n    a %d\n}\n", False),
            ("indented config.def", "kernel.def @x() {\n  k\n  }\n  config.def @c = %d : i32\n}\n", False),
            ("indented template.def", "kernel.def @x() {\n  k\n  }\n  template.def<@f> @t() {\n    a %d\n}\n", False),
            ("indented global.def", "kernel.def @x() {\n  k\n  }\n  global.rodata.def @g = utf8(\"%d\")\n}\n", False),
            ("decl second op braces", "kernel.decl @k() launch(buffer) func.def public @ctrl() { return %d }\n", False),
            ("decl second op plain", "kernel.decl @k() launch(buffer) config.def @c = %d : i32\n", False),
            ("decl with {", "kernel.decl @k() { %d\n", False),
            ("decl with }", "kernel.decl @k() } %d\n", False),
            ("decl with comment (allowed)", "kernel.decl @k.v%d(%%x: index) // func.def {}\nkernel.def @x() {\n  k %d\n}\n", True),
        ]
        for label, tmpl, allow in cases:
            with self.subTest(label=label):
                n = tmpl.count("%d")
                err = self.vs._check_strict({"f": tmpl % ((1,) * n)}, {"f": tmpl % ((2,) * n)})
                if allow:
                    self.assertIsNone(err, f"{label} should pass, got {err}")
                else:
                    self.assertIsNotNone(err, f"{label} should be refused")
                    self.assertIn("other code", err.lower())
        # An inline function that only one side has can only be called by a kernel that changed.
        fn, k = "func.def inline @h2(%x: i32) -> (i32) {\n  a\n}\n", "kernel.def @x() {\n  k %s\n}\n"
        old = {"f": k % "1", "g": "kernel.def @y() {\n  k\n}\n"}
        for label, a, b, allow in [
            ("new helper for a changed kernel", old, {**old, "f": fn + k % "@h2"}, True),
            ("new helper in another file", old, {"f": k % "@h2", "g": old["g"] + fn}, True),
            ("its body changes", {**old, "f": fn + k % "@h2"}, {**old, "f": fn.replace("  a", "  b") + k % "@h2"}, False),
            ("the other side names it already", {**old, "g": "func.decl @h2(i32)\n" + old["g"]}, {"f": fn + k % "2", "g": "func.decl @h2(i32)\n" + old["g"]}, False),
            ("not inline", old, {**old, "f": fn.replace("inline ", "") + k % "@h2"}, False),
            ("public", old, {**old, "f": fn.replace("inline", "public") + k % "@h2"}, False),
            ("a constant hidden behind it", old, {**old, "f": fn + "config.def @c = 1 : i32\n" + k % "@h2"}, False),
            ("a constant hidden inside it", old, {**old, "f": fn.replace("  a", "  }\n  config.def @c = 1 : i32") + k % "@h2"}, False),
        ]:
            for x, y in ((a, b), (b, a)):
                with self.subTest(label=label):
                    err = self.vs._check_strict(x, y)
                    self.assertIsNone(err, label) if allow else self.assertIn("other code", (err or "").lower(), label)
        # Comment containing '{' must not truncate command.def header comparison.
        cmd_a = "command.def @step( // {\n    %a: buffer, %b: buffer) {\n  return\n}\n"
        cmd_b = "command.def @step( // {\n    %b: buffer, %a: buffer) {\n  return\n}\n"
        err = self.vs._check_strict({"f": cmd_a}, {"f": cmd_b})
        self.assertIsNotNone(err)
        self.assertIn("header changed", err.lower())
        self.assertIsNone(self.vs._check_strict(
            {"f": "command.def @step( // v1\n    %a: buffer) {\n  k 1\n}\n"},
            {"f": "command.def @step( // v2\n    %a: buffer) {\n  k 2\n}\n"},
        ))
        # _UNSAFE matches package-relative path, not the outer directory path.
        pa = _make_pkg(self.root, "vis_outer_a")
        pb = _make_pkg(self.root, "vis_outer_b", kernel="kernel.def @k() {\n  %0 = arith.constant 9 : i32\n  return\n}\nfunc.def @after_k() {\n  return\n}\n")
        self.assertTrue(self.vs.check_swappable(pa, pb)["ok"])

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
        b = _make_pkg(self.root, "hb", kernel="kernel.def @k() {\n  %0 = arith.constant 9 : i32\n  return\n}\nfunc.def @after_k() {\n  return\n}\n", include_cxx=False)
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
