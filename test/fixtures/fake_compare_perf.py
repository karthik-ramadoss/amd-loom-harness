#!/usr/bin/env python3
"""A perf command with the warm protocol of scripts/loom/perf_decode.py, on test/fixtures/fake_server.py: no GPU, no
model, no timing. The numbers are made up: each package folder has an m.txt with its metrics.

  fake_compare_perf.py PKG --serve      start the fake server for PKG, print {"url", "ready_s"}, keep it until stdin closes
  LOOM_PERF_URL=URL fake_compare_perf.py PKG
                                        one run on the server at URL: the m.txt of the folder the server has selected,
                                        and `answers`, what one request to the server got

FAKE_SERVE_LOG names a file to which a run appends "measure DIR" (the folder it measured).
"""
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request

here = os.path.dirname(os.path.abspath(__file__))
pkg = sys.argv[1]


def get(url):
    with urllib.request.urlopen(url, timeout=10) as r:
        return json.loads(r.read())


if "--serve" in sys.argv:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    srv = subprocess.Popen([sys.executable, os.path.join(here, "fake_server.py"), f"--listen=127.0.0.1:{port}", f"--model={pkg}"], stdout=subprocess.DEVNULL)
    url = f"http://127.0.0.1:{port}"
    for _ in range(100):
        try:
            if get(url + "/v1/models").get("data"):
                break
        except OSError:
            time.sleep(0.05)
    print(json.dumps({"url": url, "ready_s": 0}), flush=True)
    sys.stdin.read()
    srv.terminate()
    srv.wait()
else:
    url = os.environ["LOOM_PERF_URL"]
    v = get(url + "/v1/models/variants")
    folder = {x["id"]: x["base_directory"] for x in v["variants"]}[v["selected"]]
    body = json.dumps({"messages": [{"role": "user", "content": "Say hello."}], "max_tokens": 8, "stream": False}).encode()
    req = urllib.request.Request(url + "/v1/chat/completions", data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        answer = json.loads(r.read())["choices"][0]["message"]["content"]
    if os.environ.get("FAKE_SERVE_LOG"):
        with open(os.environ["FAKE_SERVE_LOG"], "a") as f:
            f.write(f"measure {folder}\n")
    with open(os.path.join(folder, "m.txt")) as f:
        print(json.dumps({**json.load(f), "answers": answer}))
