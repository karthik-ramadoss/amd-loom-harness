#!/usr/bin/env python3
"""Where the LLM money went over a period, across every pi session on this machine (docs/cost-analysis-2026-12.md).

    python3 tools/cost-week.py [--since 2026-11-29] [--until 2026-12-06] [--root DIR ...] [--json]

Every request is repriced from its token counts at ~/.pi/agent/models.json's prices (pi's own recorded cost is only as
good as those prices were at the time). Reports: cost by model and day; input, cached input and output; why input was
uncached (new content, a re-send after an idle gap, a provider-side miss on a hot cache, a compaction); what preceded
the idle gaps; the top workspaces, with or without the harness; and the implementer (loom_implement): its spend, the
main agent's, and kept trials per workspace, for the A/B (an implementer on a track counts toward its main); and Claude
Code's spend (the overseers), estimated at list prices.

Idle time is measured from the end of one response to the start of the next (pi records the end of a response and its
duration). The gateway's implicit cache lives about 2 minutes, so an idle gap over IDLE_S re-sends the context.
"""

import argparse
import collections
import datetime as dt
import json
import os
import re

IDLE_S = 120
BIG_MISS = 30_000  # uncached input above this on a request that did hit the cache: a partial miss
HOME = os.path.expanduser("~")
DEFAULT_ROOTS = [os.path.join(HOME, ".pi", "agent", "sessions"), os.path.join(HOME, ".local", "share", "pi-subagent"), os.path.join(HOME, "Projects")]
CLAUDE_ROOT = os.path.join(HOME, ".claude", "projects")
DEFAULT_CLAUDE_PRICES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "config", "claude-prices.json")
CLAUDE_MODEL_RE = re.compile(r"^claude-([a-z0-9-]+?)(?:-\d{8})?$")


def load_claude_prices(path=DEFAULT_CLAUDE_PRICES):
    """Shared Claude list prices from config/claude-prices.json ($ per million tokens)."""
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def match_claude_price(model, prompt_tokens, table, allow_provider_prefix=False):
    """Exact Claude model match (optional -YYYYMMDD suffix); selects longPrompt tier when prompt > threshold."""
    s = (model or "").strip().lower()
    if allow_provider_prefix:
        s = re.sub(r"^[^/]+/", "", s)
        s = re.sub(r"(?<=\d)\.(?=\d)", "-", s)
    m = CLAUDE_MODEL_RE.match(s)
    if not m:
        return None
    entry = (table.get("models") or {}).get(m.group(1))
    if not entry:
        return None
    thresh = entry.get("longPromptThreshold")
    if thresh is not None and entry.get("longPrompt") and prompt_tokens > thresh:
        return entry["longPrompt"]
    return entry


def is_claude_model(model):
    s = re.sub(r"^[^/]+/", "", (model or "").strip().lower())
    return s.startswith("claude-")


def claude_requests(root, since, until, claude_prices=None):
    """Claude Code requests (overseers, supervisors): one per message id (streaming writes several lines per id)."""
    table = claude_prices if claude_prices is not None else load_claude_prices()
    by_id = {}
    for d, dirs, files in os.walk(root):
        for f in files:
            p = os.path.join(d, f)
            if not f.endswith(".jsonl") or os.path.getmtime(p) < since:
                continue
            for line in open(p, errors="replace"):
                if '"assistant"' not in line or '"usage"' not in line:
                    continue
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                m = r.get("message") or {}
                u = m.get("usage") or {}
                if r.get("type") != "assistant" or not u or not r.get("timestamp"):
                    continue
                t = ts(r["timestamp"])
                if not (since <= t < until):
                    continue
                key = m.get("id") or (p, r["timestamp"])
                cc = u.get("cache_creation")
                cw1h = int(cc.get("ephemeral_1h_input_tokens") or 0) if isinstance(cc, dict) else 0
                cw_raw = int(u.get("cache_creation_input_tokens") or 0)
                if isinstance(cc, dict) and cc.get("ephemeral_5m_input_tokens") is not None:
                    cw5m_raw = int(cc.get("ephemeral_5m_input_tokens") or 0)
                else:
                    cw5m_raw = max(0, cw_raw - cw1h)
                cw = max(cw_raw, cw5m_raw + cw1h)
                cw5m = max(cw5m_raw, cw - cw1h)
                q = dict(cwd=r.get("cwd"), model=m.get("model", "?"), input=int(u.get("input_tokens") or 0),
                         cacheRead=int(u.get("cache_read_input_tokens") or 0), cacheWrite=cw, cacheWrite5m=cw5m,
                         cacheWrite1h=cw1h, output=int(u.get("output_tokens") or 0))
                if key not in by_id or q["output"] > by_id[key]["output"]:
                    by_id[key] = q
    for q in by_id.values():
        prompt = q["input"] + q["cacheRead"] + q["cacheWrite5m"] + q["cacheWrite1h"]
        q["tokens"] = prompt + q["output"]
        rates = match_claude_price(q["model"], prompt, table)
        if rates:
            q["priced"] = True
            q["c"] = (
                q["input"] * rates["input"]
                + q["cacheWrite5m"] * rates["cacheWrite5m"]
                + q["cacheWrite1h"] * rates["cacheWrite1h"]
                + q["cacheRead"] * rates["cacheRead"]
                + q["output"] * rates["output"]
            ) / 1e6
        else:
            q["priced"] = False
            q["c"] = 0.0
    return list(by_id.values())


def track_mains(cwds):
    """A main's tracks (loom-distro.json "tracks"): lane directory -> the main, where its implementer's spend belongs."""
    out = {}
    for cwd in cwds:
        try:
            tracks = json.load(open(os.path.join(cwd, "loom-distro.json"))).get("tracks") or {}
        except (OSError, ValueError, TypeError):
            continue
        for lane in tracks.values():
            out[os.path.realpath(os.path.join(cwd, lane))] = cwd
    return out


def ts(s):
    return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()


def prices(models_json):
    """{(provider, model): (input, cacheRead, cacheWrite, output)} in $ per token."""
    out = {}
    try:
        d = json.load(open(models_json))
    except OSError:
        return out
    for prov, v in d.get("providers", {}).items():
        for m in v.get("models", []):
            c = m.get("cost") or {}
            out[(prov, m["id"])] = tuple(float(c.get(k) or 0) / 1e6 for k in ("input", "cacheRead", "cacheWrite", "output"))
    return out


def session_files(roots, since):
    for root in roots:
        for d, dirs, files in os.walk(root):
            dirs[:] = [x for x in dirs if x not in ("node_modules", ".git", "trace", "results")]
            for f in files:
                if not f.endswith(".jsonl"):
                    continue
                p = os.path.join(d, f)
                try:
                    if os.path.getmtime(p) < since or os.path.getsize(p) < 2000:
                        continue
                    with open(p, errors="replace") as fh:
                        if '"type":"session"' not in fh.readline():
                            continue
                except OSError:
                    continue
                yield p


def requests(path, since, until, seen):
    """The assistant requests of one session file with what came before each (trigger) and its tool calls."""
    cwd, pending, out, calls = None, [], [], {}
    with open(path, errors="replace") as fh:
        for line in fh:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            t = r.get("type")
            if t == "session":
                cwd = r.get("cwd")
                continue
            if t == "compaction":
                pending.append("compaction")
                continue
            if t == "custom_message":
                pending.append("inj:" + str(r.get("customType", "")))
                continue
            m = r.get("message") or {}
            role = m.get("role")
            if role == "toolResult":
                pending.append("tool:" + calls.get(m.get("toolCallId"), "?"))
            elif role == "user":
                pending.append("user")
            elif role == "assistant":
                names = []
                for c in m.get("content") or []:
                    if c.get("type") == "toolCall":
                        calls[c.get("id")] = c.get("name", "?")
                        names.append(c.get("name", "?"))
                u = m.get("usage") or {}
                key = m.get("responseId") or (path, r.get("timestamp"))
                end = ts(r["timestamp"])
                trig, pending = pending, []
                if key in seen or not (since <= end < until) or not (u.get("input", 0) + u.get("cacheRead", 0)):
                    continue
                seen.add(key)
                cw1h = int(u.get("cacheWrite1h") or 0)
                cw_raw = int(u.get("cacheWrite") or 0)
                cw5m = int(u.get("cacheWrite5m") or 0) if u.get("cacheWrite5m") is not None else max(0, cw_raw - cw1h)
                cw = max(cw_raw, cw5m + cw1h)
                cw5m = max(cw5m, cw - cw1h)
                out.append(dict(file=path, cwd=cwd, end=end, start=end - (m.get("durationMs") or 0) / 1000, provider=m.get("provider"), model=m.get("model"),
                                input=int(u.get("input") or 0), cacheRead=int(u.get("cacheRead") or 0), cacheWrite=cw, cacheWrite5m=cw5m, cacheWrite1h=cw1h,
                                output=int(u.get("output") or 0), pi_cost=(u.get("cost") or {}).get("total", 0), trig=trig, calls=names))
    return out


def classify(reqs):
    """Annotate each request with ctx, idle, and the cause of its uncached input."""
    prev = None
    for q in reqs:
        q["ctx"] = q["input"] + q["cacheRead"] + q["cacheWrite"]
        q["idle"] = None if prev is None else max(0.0, q["start"] - prev["end"])
        if prev is None:
            q["cause"] = "first request"
        elif q["ctx"] < 0.6 * prev["ctx"]:
            q["cause"] = "after a compaction"
        elif q["cacheRead"] == 0 or q["input"] > BIG_MISS:
            q["cause"] = "re-send after idle > 2 min" if q["idle"] > IDLE_S else "provider-side miss, hot cache"
        else:
            q["cause"] = "new content"
        prev = q


def waited_on(q):
    trig = q["trig"]
    if any(t in ("inj:loom-job", "inj:loom-trial") for t in trig):
        return "woken by a job or trial result"
    if "inj:loom-companion" in trig:
        return "woken by a companion (implementer) report"
    if "user" in trig:
        return "a user/overseer message"
    if any(t == "tool:bash" for t in trig):
        return "a blocking bash call"
    if any(t.startswith("tool:") for t in trig):
        return "another long tool call (" + ",".join(sorted({t[5:] for t in trig if t.startswith("tool:")}))[:40] + ")"
    return "other (" + ",".join(sorted(set(trig)))[:40] + ")"


def workspace_of(cwd):
    return (cwd or "?").replace(HOME, "~")


def kept_trials(cwd, since, until):
    try:
        n = 0
        for line in open(os.path.join(cwd, ".loom-distro", "experiments.jsonl"), errors="replace"):
            if '"kept"' not in line:
                continue
            r = json.loads(line)
            if r.get("kind") == "lever" and r.get("outcome") == "kept" and r.get("ts") and since <= ts(r["ts"]) < until:
                n += 1
        return n
    except (OSError, ValueError):
        return None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    today = dt.datetime.now(dt.timezone.utc).date()
    ap.add_argument("--since", default=str(today - dt.timedelta(days=7)), help="UTC date, inclusive (default: 7 days ago)")
    ap.add_argument("--until", default=str(today + dt.timedelta(days=1)), help="UTC date, exclusive (default: tomorrow)")
    ap.add_argument("--root", action="append", help="directories to search for pi session files (default: ~/.pi/agent/sessions, ~/.local/share/pi-subagent, ~/Projects)")
    ap.add_argument("--models", default=os.path.join(HOME, ".pi", "agent", "models.json"))
    ap.add_argument("--claude-root", default=CLAUDE_ROOT, help="Claude Code session files (default: ~/.claude/projects); a separate, estimated table")
    ap.add_argument("--claude-prices", default=DEFAULT_CLAUDE_PRICES, help="Claude list price table JSON (default: config/claude-prices.json)")
    ap.add_argument("--top", type=int, default=15)
    ap.add_argument("--json", action="store_true", help="print the tables as JSON")
    a = ap.parse_args()
    since = dt.datetime.fromisoformat(a.since).replace(tzinfo=dt.timezone.utc).timestamp()
    until = dt.datetime.fromisoformat(a.until).replace(tzinfo=dt.timezone.utc).timestamp()
    price = prices(a.models)

    claude_table = load_claude_prices(a.claude_prices)
    seen, by_file = set(), {}
    for f in session_files(a.root or DEFAULT_ROOTS, since):
        rs = requests(f, since, until, seen)
        if rs:
            by_file[f] = rs
    unpriced = collections.Counter()
    claude_priced_pi = collections.Counter()
    rows = []
    for f, rs in by_file.items():
        classify(rs)
        harness = any(t.startswith("inj:loom-") for q in rs for t in q["trig"])
        implementer = "/companion/sessions/" in f
        for q in rs:
            full_model = f"{q['provider']}/{q['model']}"
            p = price.get((q["provider"], q["model"]))
            missing_cache = p is not None and ((q["cacheRead"] > 0 and p[1] <= 0) or (q["cacheWrite"] > 0 and p[2] <= 0))
            prompt = q["input"] + q["cacheRead"] + q["cacheWrite5m"] + q["cacheWrite1h"]
            if (p is None or not any(p) or missing_cache) and is_claude_model(full_model):
                cr = match_claude_price(full_model, prompt, claude_table, allow_provider_prefix=True)
                if cr:
                    claude_priced_pi[full_model] += 1
                    q["c_in"] = q["input"] * cr["input"] / 1e6
                    q["c_cr"] = q["cacheRead"] * cr["cacheRead"] / 1e6
                    q["c_cw"] = (q["cacheWrite5m"] * cr["cacheWrite5m"] + q["cacheWrite1h"] * cr["cacheWrite1h"]) / 1e6
                    q["c_out"] = q["output"] * cr["output"] / 1e6
                else:
                    unpriced[full_model] += 1
                    q["c_in"] = q["c_cr"] = q["c_cw"] = q["c_out"] = 0.0
            else:
                if p is None or not any(p):
                    unpriced[full_model] += 1
                    p = None
                q["c_in"] = q["input"] * p[0] if p else q["pi_cost"]
                q["c_cr"] = q["cacheRead"] * p[1] if p else 0.0
                q["c_cw"] = q["cacheWrite"] * p[2] if p else 0.0
                q["c_out"] = q["output"] * p[3] if p else 0.0
            q["c"] = q["c_in"] + q["c_cr"] + q["c_cw"] + q["c_out"]
            q["harness"] = harness
            q["implementer"] = implementer
            rows.append(q)
    if not rows:
        print("no requests in the period")
        return

    def table(key, filt=lambda q: True):
        t = collections.defaultdict(lambda: collections.Counter())
        for q in rows:
            if filt(q):
                k = key(q)
                c = t[k]
                c["requests"] += 1
                for f in ("input", "cacheRead", "cacheWrite", "output", "c_in", "c_cr", "c_cw", "c_out", "c"):
                    c[f] += q[f]
        return t

    total = sum(q["c"] for q in rows)
    day = lambda q: dt.datetime.fromtimestamp(q["end"], dt.timezone.utc).strftime("%m-%d")
    tables = {
        "model": table(lambda q: f"{q['provider']}/{q['model']}"),
        "day": table(day),
        "cause": table(lambda q: q["cause"]),
        "idle": table(lambda q: waited_on(q), lambda q: q["idle"] is not None and q["idle"] > IDLE_S and q["cause"] == "re-send after idle > 2 min"),
        "workspace": table(lambda q: workspace_of(q["cwd"]) + (" [implementer]" if q["implementer"] else "")),
        "population": table(lambda q: "implementer" if q["implementer"] else "harness" if q["harness"] else "plain pi"),
    }
    # An implementer on a track runs in the lane's clone; its spend and the A/B belong to the main that called it.
    mains = track_mains({q["cwd"] for q in rows if q["cwd"] and not q["implementer"]})
    impl = collections.defaultdict(lambda: collections.Counter())
    for q in rows:
        w = workspace_of(mains.get(os.path.realpath(q["cwd"]), q["cwd"]) if q["implementer"] and q["cwd"] else q["cwd"])
        impl[w]["implementer $" if q["implementer"] else "main $"] += q["c"]
        impl[w]["loom_implement calls"] += q["calls"].count("loom_implement")
    impl = {w: c for w, c in impl.items() if c["implementer $"] or c["loom_implement calls"]}
    for w, c in impl.items():
        k = kept_trials(w.replace("~", HOME, 1), since, until)
        c["kept trials"] = k if k is not None else -1

    claude = collections.defaultdict(collections.Counter)
    claude_unpriced = collections.Counter()
    for q in claude_requests(a.claude_root, since, until, claude_table) if os.path.isdir(a.claude_root) else []:
        if not q["priced"] and q["tokens"] > 0:
            claude_unpriced[q["model"]] += q["tokens"]
        for k in (f"model {q['model']}", f"dir {workspace_of(q['cwd'])}"):
            claude[k]["requests"] += 1
            claude[k]["c"] += q["c"]
            claude[k]["cacheRead"] += q["cacheRead"]
            claude[k]["tokens"] += q["tokens"]

    if a.json:
        print(json.dumps({"total": total, "unpriced": unpriced, "claude_priced_pi": dict(claude_priced_pi), **{k: {kk: dict(vv) for kk, vv in v.items()} for k, v in tables.items()}, "implementer": {w: dict(c) for w, c in impl.items()}, "claude": {k: dict(v) for k, v in claude.items()}, "claude_unpriced": dict(claude_unpriced), "claude_price_date": claude_table.get("date")}, indent=1, default=str))
        return

    M = lambda n: f"{n / 1e6:9.1f}M"
    print(f"{a.since} .. {a.until} (UTC): {len(rows)} requests in {len(by_file)} session files, ${total:,.0f} at {a.models} prices")
    if claude_priced_pi:
        print(f"  priced from config/claude-prices.json ({claude_table.get('date', '')}; models.json had 0 cache rate): " + ", ".join(f"{m} ({n} req)" for m, n in claude_priced_pi.most_common()))
    if unpriced:
        print(f"  no price for {dict(unpriced)}: pi's recorded cost used (0 for unlisted Claude models)")
    c_in, c_cr, c_cw, c_out = (sum(q[k] for q in rows) for k in ("c_in", "c_cr", "c_cw", "c_out"))
    print(f"  uncached input ${c_in:,.0f} ({c_in / total:.0%})  cached input ${c_cr:,.0f} ({c_cr / total:.0%})  cache writes ${c_cw:,.0f}  output ${c_out:,.0f} ({c_out / total:.0%})")

    def show(title, t, n=None, sort="c"):
        print(f"\n{title}")
        items = sorted(t.items(), key=lambda kv: (-kv[1][sort]) if sort else kv[0])
        for k, c in items[:n]:
            print(f"  {str(k)[:60]:60s} {c['requests']:7d} req {M(c['input'])} unc {M(c['cacheRead'])} cached {M(c['output'])} out  ${c['c']:9,.0f}  {c['c'] / total:5.1%}")

    show("By model", tables["model"])
    show("By day (UTC)", tables["day"], sort=None)
    show("Uncached input by cause (cost is the whole request's)", tables["cause"])
    print("  (a re-send is the context sent again uncached; a provider-side miss happens with no idle gap and is not ours to fix)")
    show(f"Re-sends after an idle gap > {IDLE_S} s: what the agent was waiting on", tables["idle"])
    show("By population", tables["population"])
    show(f"Top {a.top} workspaces", tables["workspace"], n=a.top)
    if impl:
        print("\nImplementer (loom_implement) by workspace: compare kept trials and $ with implement.enabled on and off")
        for w, c in sorted(impl.items(), key=lambda kv: -kv[1]["main $"]):
            k = c["kept trials"]
            print(f"  {w[:60]:60s} main ${c['main $']:8,.0f}  implementer ${c['implementer $']:7,.0f}  calls {c['loom_implement calls']:4d}  kept {'?' if k < 0 else k}")
    if claude:
        print(f"\nClaude Code (overseers; not in the total above; estimated at list prices {claude_table.get('date', '')}: {a.claude_root})")
        if claude_unpriced:
            print("  unpriced Claude models (not in config/claude-prices.json): " + ", ".join(f"{m} {tok / 1e6:.2f}M tok" for m, tok in claude_unpriced.most_common()))
        for k, c in sorted(claude.items(), key=lambda kv: (not kv[0].startswith("model"), -kv[1]["c"]))[: 2 * a.top]:
            print(f"  {k[:60]:60s} {c['requests']:7d} req {M(c['cacheRead'])} cached  ${c['c']:9,.0f}")


if __name__ == "__main__":
    main()
