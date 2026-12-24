"""One local supervisor, two fixed public APIs, one repo-free Plus Cloud analysis.
Never runs as part of the production workflow. Model output is advisory data only.
"""
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess as sp
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
QUEUE = ("HF-006-MD-WA",)
COUNTS = ("dogs", "profilePattern", "generalPage", "imageOnly", "fosterGeneral", "other")
KEYS = {"priority", "reason", "marylandTest", "washingtonTest", "withdrawalTest"}
LEGEND = "data provided by permission of King County"


def require(ok):
    if not ok:
        raise ValueError("research check failed")


def select(folder, archive=None):
    for task in QUEUE:
        if archive and (archive / (task + ".json")).exists():
            continue
        if (folder / (task + ".json")).exists():
            continue
        require(not (folder / (task + ".reserved")).exists())
        return task


def check_limits(limits):
    # Plus is not an API key. Refuse missing telemetry, low headroom or a paid balance.
    require(limits.get("planType") == "plus" and limits.get("rateLimitReachedType") is None)
    require((limits.get("credits") or {}).get("hasCredits") is False)
    for key in ("primary", "secondary"):
        used = limits[key]["usedPercent"]
        require(type(used) is int and 0 <= used < 80)


def preflight(cli, cwd, env):
    with sp.Popen([cli, "app-server"], cwd=cwd, env=env, stdin=sp.PIPE, stdout=sp.PIPE,
                  stderr=sp.DEVNULL, text=True) as proc:
        def request(method, params, number=None):
            msg = dict(method=method, params=params)
            if number:
                msg["id"] = number
            proc.stdin.write(json.dumps(msg) + "\n")
            proc.stdin.flush()
            if number:
                for line in proc.stdout:
                    response = json.loads(line)
                    if response.get("id") == number:
                        return response["result"]
                raise ValueError("missing limit response")
        try:
            request("initialize", {"clientInfo":{"name":"hf_research","title":"Research limits","version":"1"}}, 1)
            request("initialized", {})
            check_limits(request("account/rateLimits/read", {}, 2)["rateLimits"])
        finally:
            proc.kill()


def prompt(evidence):
    # Never include URLs, animal fields, user instructions, free text or provider responses.
    require(evidence["requests"] == 8 and len(evidence["sources"]) == 2)
    numeric = {}
    for state, source in zip(("MD", "WA"), evidence["sources"]):
        require(source["state"] == state and source["publishable"] == 0)
        counts = {key:source[key] for key in COUNTS}
        require(all(type(n) is int and 0 <= n <= 250 for n in counts.values()))
        require(0 < counts["dogs"] == sum(counts[k] for k in ("profilePattern","imageOnly","generalPage","other")))
        require(counts["fosterGeneral"] <= counts["generalPage"])
        numeric[state] = counts
    return """Return only one JSON object. No commands, tools, network, files, subagents or external actions.
You are evaluating two public county dog feeds for internal research. No publication is authorized.
The figures are aggregate observations. profilePattern means an exact individual HTTPS ID pattern,
never verified availability. generalPage is a generic agency page. fosterGeneral is a subset.
imageOnly is HTTP image retrieval. Current location need not equal placement. Timestamps represent
feed refresh, not adoption status. Rights to images and destinations are unconfirmed.
Select which state merits the next offline test first. Explain the tradeoff quantitatively and design
one synthetic regression test per state plus an interruption or withdrawal test. Do not repeat the
already tested lost/found, alias-view or cross-county ID tests. Use exactly these keys and string
values under 420 characters each, no formatting, URLs or instructions to contact anyone:
priority (MD or WA), reason, marylandTest, washingtonTest, withdrawalTest.
""" + LEGEND + "\n" + json.dumps(numeric)


def parse_events(raw):
    require(len(raw) <= 32768)
    events = [json.loads(line) for line in raw.splitlines()]
    require([e["type"] for e in events] ==
            ["thread.started","turn.started","item.completed","turn.completed"])
    item = events[2]["item"]
    require(item["type"] == "agent_message")
    proposal = json.loads(item["text"])
    require(set(proposal) == KEYS and proposal["priority"] in ("WA","MD"))
    for value in proposal.values():
        require(isinstance(value,str) and 0 < len(value) <= 420 and value.isprintable())
        require(all(t not in value.lower() for t in ("://","<",">","@","\u0060")))
    return proposal


def write(path, obj):
    temp = path.with_suffix(".tmp")
    with temp.open("x") as f:
        json.dump(obj, f, indent=2)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, path)


def execute(folder):
    require(not os.getenv("HF_WORKER_STOP") and not os.getenv("GITHUB_ACTIONS"))
    task = select(folder, ROOT/"operations/research")
    if not task:
        return "idle"
    cli = shutil.which("codex")
    node = shutil.which("node")
    require(cli and node)
    # No third-party packages, private inputs, repo mount or model API secrets in Cloud.
    env = {k:os.environ[k] for k in ("PATH","HOME","TMPDIR") if k in os.environ}
    with tempfile.TemporaryDirectory() as cwd:
        signal.alarm(20)
        preflight(cli,cwd,env)
        signal.alarm(0)
        result = sp.run([node, str(ROOT/"scripts/research/collect.mjs"), task], cwd=cwd,
                        env={"PATH":env["PATH"]}, timeout=65, capture_output=True, check=True)
        evidence = json.loads(result.stdout)
        question = prompt(evidence)
        record = dict(task=task, legend=LEGEND, evidence=evidence, started=dt.datetime.now(dt.timezone.utc).isoformat(),
                      provider="codex-exec-cloud-plus", paidBudgetCents=0, approval="research only")
        # Persist the snapshot before the one allowed submission. Ambiguous completion needs review.
        write(folder/(task+".reserved"), record)
        answer = sp.run([cli, "exec", "--cloud", "--ignore-user-config", "--skip-git-repo-check",
                         "--json", "-"], input=question.encode(), cwd=cwd, env=env,
                        timeout=165, capture_output=True, check=True)
        record.update(advisory=parse_events(answer.stdout), completed=dt.datetime.now(dt.timezone.utc).isoformat(),
                      publishable=0, submissions=1)
        write(folder/(task+".json"),record)
    return task + " completed"


def timeout(*_):
    raise TimeoutError()


if __name__ == "__main__":
    if sys.argv[1:] != ["--once"] or os.getenv("HF_WORKER_STOP") or os.getenv("GITHUB_ACTIONS"):
        sys.exit("Expected --once in an enabled isolated local research checkout")
    os.umask(0o077)
    signal.signal(signal.SIGALRM,timeout)
    folder = ROOT/".worker/research"
    folder.mkdir(parents=True,exist_ok=True)
    try:
        with (folder/"lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX|fcntl.LOCK_NB)
            print(execute(folder))
    except Exception as error:
        sys.exit("Stopped ("+type(error).__name__+"). Review the local reservation before any new submission.")
