#!/usr/bin/env python3
"""A deterministic stand-in for loom-serve, for testing the harness's scenario script without a GPU.

Answers /v1/status and streamed /v1/chat/completions. The reply is a function of the prompt only, so a correct
server gives the same text alone and concurrently. FAKE_SERVE_MODE injects the failures the scenarios must catch:
  ok                  correct
  corrupt-concurrent  a request that overlaps another is garbled from its first token
  hang-concurrent     a request that overlaps another stops sending (a GPU hang)
  late-tie            requests overlapping another differ only after 60 characters (a legitimate near-tie flip)
  die-after-cancel    the server exits when a client disconnects mid-stream
  crash-concurrent    a request arriving while another decodes logs a device failure and the server stops serving
                      (what the Inkling champion did on the Windows lab machine)
  failed-registration /v1/status reports the model's registration failed (the server keeps running: the qwen35 t68
                      audit's start_srv leaked such servers)
  slow-ready          /v1/status returns "preparing" for FAKE_SERVE_AFTER polls (default 3), then "ready"
  fail-after          /v1/status returns "preparing" for FAKE_SERVE_AFTER polls (default 1), then "failed" with error
  empty-models        /v1/models returns data: [] (and /v1/status data: [] if FAKE_SERVE_EMPTY_STATUS=1)
  cut-answer          the first /v1/status answer breaks off in the middle, then "ready"
  unknown-state       /v1/status returns registration "warming" (forever, or for FAKE_SERVE_AFTER polls then "ready")
  counter-failed      /v1/status is "ready" with a counters.failed field (must not look like a failure)
  no-states           /v1/status names no registration, only "status": "ready" per model
  exit-immediately    logs a fatal line and exits 1 without serving

It also knows the variants API of loom-serve (what lib/warm.ts and scripts/loom/variantswap.py use to swap kernels
inside one server): GET and POST /v1/models/variants (stage a package folder; it is ready at once), POST
/v1/models/variants/select (409 unless `expected` is the selected one) and /remove. The server starts with the folder
of --model= as variant 1. A reply's words also depend on the selected folder's salt.txt (a file: its text), so a
package can be made to answer differently. FAKE_SERVE_LOG names a file to which it appends "stage DIR" and
"select DIR" lines.
"""
import hashlib
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

listen = next(a.split("=", 1)[1] for a in sys.argv if a.startswith("--listen="))
host, port = listen.rsplit(":", 1)
mode = os.environ.get("FAKE_SERVE_MODE", "ok")
after = int(os.environ.get("FAKE_SERVE_AFTER", "3" if mode == "slow-ready" else ("1" if mode == "fail-after" else "0")))
if mode == "exit-immediately":
    print("fatal: device init aborted", flush=True)
    sys.exit(1)
model_dir = next((a.split("=", 1)[1] for a in sys.argv if a.startswith("--model=")), "")
variants = {1: model_dir}
selected = 1
active = 0
status_polls = 0
overlapped = set()
lock = threading.Lock()


def note(line):
    if os.environ.get("FAKE_SERVE_LOG"):
        with open(os.environ["FAKE_SERVE_LOG"], "a") as f:
            f.write(line + "\n")


def program(folder):
    """The text of a package's .loom files: a variant with the selected one's reuses its kernels."""
    out = []
    for d, _, files in sorted(os.walk(os.path.join(folder, "program"))):
        for name in sorted(files):
            if name.endswith(".loom"):
                with open(os.path.join(d, name)) as f:
                    out.append(f.read())
    return out


def salt():
    if not variants[selected]:
        return ""
    try:
        with open(os.path.join(variants[selected], "salt.txt")) as f:
            return f.read()
    except OSError:
        return ""


def words(prompt, n):
    h = hashlib.sha256(prompt.encode()).hexdigest()
    return [f"w{h[i % 60:i % 60 + 4]}" for i in range(n)]


def status_state(poll_n):
    if mode == "failed-registration":
        return "failed", {"code": 12, "message": "view.load failed"}
    if mode == "slow-ready":
        return ("ready", None) if poll_n > after else ("preparing", None)
    if mode == "fail-after":
        if poll_n > after:
            print("compile error: out of registers", flush=True)
            return "failed", {"code": 12, "message": "view.load failed"}
        return "preparing", None
    if mode == "unknown-state":
        return ("ready", None) if (after > 0 and poll_n > after) else ("warming", None)
    return "ready", None


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def variants_post(self, req):
        global selected
        with lock:
            if self.path == "/v1/models/variants":
                vid = max(variants) + 1
                variants[vid] = req["base_directory"]
                note("stage " + req["base_directory"])
                same = program(variants[vid]) == program(variants[selected])
                return self.reply(200, {"variant": {"id": vid, "phase": "ready", "compilation": {"kernels": 1, "reused_kernels": int(same)}}})
            vid = req["variant"]
            if vid not in variants:
                return self.reply(404, {"error": {"message": f"no variant {vid}"}})
            if self.path == "/v1/models/variants/remove":
                del variants[vid]
                return self.reply(200, {})
            if req.get("expected") != selected:
                return self.reply(409, {"error": {"message": f"variant {selected} is selected, not {req.get('expected')}"}})
            selected = vid
            note("select " + variants[vid])
            return self.reply(200, {"selected": selected})

    def do_GET(self):
        global status_polls
        if self.path == "/v1/models/variants":
            with lock:
                return self.reply(200, {"selected": selected, "variants": [{"id": i, "base_directory": d} for i, d in variants.items()]})
        if self.path == "/v1/models":
            with lock:
                n = status_polls
            st, _ = status_state(max(n, 1))
            data = [] if (mode == "empty-models" or st != "ready") else [{"id": "fake-model"}]
            body = json.dumps({"object": "list", "data": data}).encode()
        else:
            with lock:
                status_polls += 1
                n = status_polls
            st, err = status_state(n)
            entry = {"id": "fake-model", "loom": {"registration": st, **({"error": err} if err else {})}}
            data = [] if (mode == "empty-models" and os.environ.get("FAKE_SERVE_EMPTY_STATUS") == "1") else [entry]
            payload = {"object": "list", "status": st, "data": data}
            if mode == "no-states":
                entry = {"id": "fake-model", "loom": {"kind": "llm", "status": "ready"}}
            if mode == "counter-failed":
                payload["counters"] = {"failed": 5, "requests_failed": 2}
            body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        if mode == "cut-answer" and status_polls == 1 and self.path != "/v1/models":
            self.send_header("Content-Length", str(len(body) + 100))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        global active
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path.startswith("/v1/models/variants"):
            return self.variants_post(req)
        if mode == "crash-concurrent" and active > 0:
            print("IREE HAL device event: type=driver_failure severity=error sequence=0", flush=True)
            print(' driver_failure: status=DATA_LOSS(15) backend_result=0x9 message="kernel_queue_refresh_status"', flush=True)
            os._exit(1)
        prompt = req["messages"][-1]["content"] + salt()
        if req.get("stream") is False:   # a plain JSON reply (the numeric gate's driver asks for one)
            out = " ".join(words(prompt, req.get("max_tokens", 16)))
            body = json.dumps({"choices": [{"message": {"content": out}, "finish_reason": "length"}], "usage": {"prompt_tokens": len(prompt.split())}}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        me = object()
        with lock:
            active += 1
            if active > 1:
                overlapped.update(t for t in list(overlapped) + [me])
                overlapped.add(me)
                overlapped.add("any")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        out = words(prompt, req.get("max_tokens", 16))
        try:
            for i, w in enumerate(out):
                time.sleep(0.02)
                together = active > 1 or me in overlapped
                if together and mode == "hang-concurrent":
                    time.sleep(3600)
                if together and mode == "corrupt-concurrent":
                    w = "XX"
                if together and mode == "late-tie" and i >= 12:
                    w = "tie"
                piece = (" " if i else "") + w
                self.wfile.write(b"data: " + json.dumps({"choices": [{"delta": {"content": piece}}]}).encode() + b"\n\n")
                self.wfile.flush()
            self.wfile.write(b"data: " + json.dumps({"choices": [{"delta": {}, "finish_reason": "length"}]}).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
        except (BrokenPipeError, ConnectionResetError):
            if mode == "die-after-cancel":
                os._exit(3)
        finally:
            with lock:
                active -= 1


ThreadingHTTPServer((host, int(port)), H).serve_forever()
