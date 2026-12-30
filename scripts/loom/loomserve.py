"""Start one loom-serve for one package, and stop exactly that server.

Shared by the harness's perf, gate and profile scripts. The server runs in its own process group on a free port,
and is stopped by signalling that group only: never by name, so another run's server on the same machine is never
touched (the Inkling session's bench_fast.py killed every loom-serve on the machine). On Windows the server gets its
own process group and is stopped with `taskkill /T` on its own pid, which ends only its own process tree.

Defaults follow the Inkling benchmarks: fixed pool backing, 8 workers, the active-wait device URI (a parked CPU
leaves the memory fabric clocks low on Strix Halo; see loom-setup/scripts/serve.sh).
"""
import argparse
import http.client
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

_LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_WAIT_STATES = frozenset({"", "declared", "registered", "preparing", "pending", "loading", "registering", "starting", "compiling", "initializing"})

def _fetch_json(url, timeout=2):
    h = (urllib.parse.urlparse(url).hostname or "").lower()
    fn = _LOCAL_OPENER.open if (h in ("localhost", "::1", "0.0.0.0") or h.startswith("127.")) else urllib.request.urlopen
    with fn(url, timeout=timeout) as r: return json.loads(r.read().decode("utf-8", errors="replace"))

def _models_state(url):
    try:
        j = _fetch_json(url)
        if isinstance(j, dict) and isinstance(j.get("data"), list): return "ready" if j["data"] else "empty"
    except (OSError, ValueError, http.client.HTTPException): pass
    return None

def _tail(path, n=1200):
    try:
        with open(path, errors="replace") as f: return f.read()[-n:]
    except (OSError, TypeError): return ""

def _pid_alive(pid):
    try: os.kill(pid, 0)
    except ProcessLookupError: return False
    except PermissionError: return True
    try:
        with open(f"/proc/{pid}/stat") as f: return f.read().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError: return True

def _parse_status(j):
    if not isinstance(j, dict): return "waiting", None, []
    data = j.get("data")
    if isinstance(data, list) and not data: return "empty", None, []
    regs, unk = [], []
    for m in (data if isinstance(data, list) else [j]):
        d = m.get("loom") if isinstance(m, dict) and isinstance(m.get("loom"), dict) else (m if isinstance(m, dict) else {})
        reg = d.get("registration") if isinstance(d.get("registration"), str) else (d.get("status") if not isinstance(data, list) and isinstance(d.get("status"), str) else "")
        if reg == "failed":
            e = d.get("error") if isinstance(d.get("error"), dict) else {}
            return "failed", (e.get("code"), e.get("message")), unk
        regs.append(reg)
        if reg != "ready" and reg not in _WAIT_STATES: unk.append(reg)
    if not any(regs) and '"ready"' in json.dumps(j): return "ready", None, unk  # a server that reports no registration states
    return ("ready" if all(r == "ready" for r in regs) else "waiting"), None, unk

def wait_ready(url, *, pid=None, proc=None, timeout=900.0, log_path=None, poll_s=1.0, clock=time.monotonic, sleep=time.sleep):
    base = url.rstrip("/")[:-10] if url.rstrip("/").endswith("/v1/status") else url.rstrip("/")
    status_url, models_url, t0, unknown, last = base + "/v1/status", base + "/v1/models", clock(), [], "no response"
    def fmt(msg, log=True):
        tail = _tail(log_path) if log else ""
        return "\n".join([msg] + ([f"unknown registration state(s) seen: {', '.join(unknown)}"] if unknown else []) + ([f"server log:\n{tail}"] if tail else []))
    while True:
        if proc is not None and proc.poll() is not None: return 4, fmt(f"loom-serve exited with {proc.returncode} before it was ready")
        if pid is not None and not _pid_alive(pid): return 4, fmt(f"server process {pid} is gone before it was ready")
        try:
            st, err, unk = _parse_status(_fetch_json(status_url))
            unknown.extend(u for u in unk if u not in unknown)
            if st == "failed":
                tag = f" [code={err[0]}: {err[1]}]" if err and (err[0] is not None or err[1]) else ""
                return 3, fmt(f"model registration failed{tag}")
            if st == "ready":
                if _models_state(models_url) != "empty": return 0, fmt(f"ready in {clock() - t0:.2f}s", log=False)
                last = "empty /v1/models"
            else: last = f"unknown state {unk[-1]!r}" if unk else ("empty model list" if st == "empty" else st)
        except urllib.error.HTTPError as e:
            ms = _models_state(models_url) if e.code == 404 else None
            if ms == "ready": return 0, fmt(f"ready in {clock() - t0:.2f}s", log=False)
            last = "empty /v1/models" if ms == "empty" else f"HTTP {e.code}"
        except (OSError, ValueError, http.client.HTTPException) as e: last = str(e) or type(e).__name__
        if clock() - t0 >= timeout: return 5, fmt(f"loom-serve was not ready after {timeout:g}s (last: {last})")
        sleep(min(poll_s, max(0.0, timeout - (clock() - t0))))

DEVICE = "amdgpu://?completion_spin_ns=4294967295"
DEFAULT_ARGS = ["--pool_backing=fixed"]
PROFILE_ARGS = [
    "--device_profiling_mode=dispatch-events,executable-metadata",
    "--device_profiling_flush_interval_ms=5",
    "--print_device_statistics",
]


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def model_id(pkg):
    with open(os.path.join(pkg, "llm_config.json")) as f:
        return json.load(f)["model_id"]


def long_doc(doc, n):
    """A real-text document of about n tokens, for any n. bench_common.doc() serves 1000-32000 (prefixes of the
    shipped documents); a longer one is the 32k document repeated and cut to length. No nonce, so it is the same in
    both arms of an A/B; no prefix-cache reuse inside one request, so a repeat costs the same as fresh text."""
    if n <= 32000:
        return doc(n)
    base = doc(32000)
    reps = -(-n // 32000)
    text = "\n\n".join([base] * reps)
    return text[: int(len(base) * n / 32000)]


def skills_scripts():
    """The loom-benchmark scripts directory (bench_common, compare.py, c4_steady.py)."""
    d = os.environ.get("LOOM_BENCH_SCRIPTS") or os.path.join(os.environ.get("LOOM_SKILLS", ""), "loom-benchmark", "scripts")
    if not os.path.isfile(os.path.join(d, "bench_common.py")):
        sys.exit(f"loom-benchmark scripts not found at {d!r}: set LOOM_SKILLS (the .agents/skills directory) or LOOM_BENCH_SCRIPTS")
    return d


class Server:
    def __init__(self, pkg, log_path, extra_args=(), venv=None, ready_timeout=900, model_file=None):
        self.pkg = os.path.abspath(pkg)
        self.log_path = log_path
        self.port = free_port()
        self.url = f"http://127.0.0.1:{self.port}"
        venv = venv or os.environ.get("LOOM_VENV") or os.path.expanduser("~/loom/.venv")
        exe = os.path.join(venv, "Scripts", "loom-serve.exe") if os.name == "nt" else os.path.join(venv, "bin", "loom-serve")
        # A different server binary (tests use a fake; its name must not look like a real loom-serve to anyone
        # checking the process list for GPU work).
        exe = os.environ.get("LOOM_SERVE_BIN") or exe
        serve_args = os.environ.get("LOOM_SERVE_ARGS")
        args = serve_args.split() if serve_args else list(DEFAULT_ARGS)
        # model_file: a deployment file that points at the package's model.json (e.g. to pin the draft depth).
        self.cmd = [exe, f"--model={model_file or os.path.join(self.pkg, 'model.json')}", f"--listen=127.0.0.1:{self.port}",
                    "--workers=8", f"--device={DEVICE}", *args, *extra_args]
        self.ready_timeout = ready_timeout
        self.proc = None
        self.log = None

    def __enter__(self):
        # The server runs in its own process group, so a SIGTERM to this script (a stopped trial, a box command whose
        # connection closed) would leave it running: turn the signal into an exit, which stops it in __exit__.
        if threading.current_thread() is threading.main_thread() and signal.getsignal(signal.SIGTERM) is signal.SIG_DFL:
            signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
        self.log = open(self.log_path, "w")
        if os.name == "nt":
            self.proc = subprocess.Popen(self.cmd, stdout=self.log, stderr=subprocess.STDOUT, creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
        else:
            self.proc = subprocess.Popen(self.cmd, stdout=self.log, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            return self._wait_ready()
        except BaseException:
            # __exit__ does not run when __enter__ raises: stop the server here, or it outlives this script.
            self.__exit__(None, None, None)
            raise

    def _wait_ready(self):
        t0 = time.monotonic()
        code, msg = wait_ready(self.url, proc=self.proc, timeout=self.ready_timeout, log_path=self.log_path)
        if code != 0:
            raise RuntimeError(msg)
        self.ready_s = time.monotonic() - t0
        return self

    def tail(self, n=3000):
        return _tail(self.log_path, n)

    def __exit__(self, *exc):
        if self.proc and self.proc.poll() is None and os.name == "nt":
            # CTRL_BREAK first so loom-serve can shut down cleanly and print its statistics; then its own tree only.
            try:
                self.proc.send_signal(signal.CTRL_BREAK_EVENT)
                self.proc.wait(timeout=30)
            except (subprocess.TimeoutExpired, OSError, ValueError):
                subprocess.run(["taskkill", "/PID", str(self.proc.pid), "/T", "/F"], capture_output=True)
                self.proc.wait(timeout=10)
        elif self.proc and self.proc.poll() is None:
            pgid = os.getpgid(self.proc.pid)
            os.killpg(pgid, signal.SIGTERM)
            try:
                self.proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                os.killpg(pgid, signal.SIGKILL)
                self.proc.wait(timeout=10)
        if self.log:
            self.log.close()
        return False


def _cli(argv=None):
    p = argparse.ArgumentParser(prog="loom-pi wait-ready")
    p.add_argument("url")
    p.add_argument("--pid", type=int)
    p.add_argument("--timeout", type=float, default=900.0)
    p.add_argument("--log", dest="log_path")
    a, now = p.parse_args(argv), [0.0]
    kw = {"clock": lambda: now[0], "sleep": lambda d: now.__setitem__(0, now[0] + d)} if os.environ.get("LOOM_WAIT_FAKE_CLOCK") == "1" else {}
    code, msg = wait_ready(a.url, pid=a.pid, timeout=a.timeout, log_path=a.log_path, **kw)
    print(msg, file=sys.stdout if code == 0 else sys.stderr)
    return code

if __name__ == "__main__":
    sys.exit(_cli())
