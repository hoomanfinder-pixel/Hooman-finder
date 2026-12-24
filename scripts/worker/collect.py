"""Read only named JSON members of GitHub artifacts. Never extract archive paths."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import zipfile

POLICY = json.loads(Path("operations/policy.json").read_text())
REPO = POLICY["repository"]
ROOT = Path(".worker")
BRANCH = "ops/isolated-worker-v1"
COVERAGE = "nationwide-coverage-audit.yml"
WORKER = "operations-worker.yml"


def require(ok):
    if not ok:
        raise ValueError("untrusted input")


def api(path, binary=False):
    data = subprocess.run(
        ["gh", "api", "--hostname", "github.com", f"repos/{REPO}/actions/{path}"],
        check=True, timeout=12, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
    ).stdout
    return data if binary else json.loads(data)


def trusted(run, workflow, workflow_id, branch, events):
    require(run["path"] == ".github/workflows/" + workflow)
    require(run["repository"]["id"] == run["head_repository"]["id"] == POLICY["repositoryId"])
    require(run["workflow_id"] == workflow_id and run["head_branch"] == branch)
    require(run["event"] in events and run["status"] == "completed")


def artifacts(run):
    result = api(f"runs/{int(run['id'])}/artifacts")
    require(result["total_count"] == len(result["artifacts"]) <= 10)
    items = {item["name"]: item for item in result["artifacts"]}
    require(len(items) == result["total_count"])
    return items


def member(item, run, name):
    origin = item["workflow_run"]
    require(origin["id"] == run["id"] and origin["head_sha"] == run["head_sha"])
    require(origin["repository_id"] == origin["head_repository_id"] == POLICY["repositoryId"])
    require(origin["head_branch"] == run["head_branch"])
    require(not item["expired"] and 0 < item["size_in_bytes"] <= 1048576)
    data = api(f"artifacts/{int(item['id'])}/zip", binary=True)
    require(len(data) <= 1048576 and item["digest"] == "sha256:" + hashlib.sha256(data).hexdigest())
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        require(archive.namelist().count(name) == 1 and archive.getinfo(name).file_size <= 1048576)
        return json.loads(archive.read(name))


def coverage():
    # Never fall back to an older successful audit after an unverified one.
    run = api(f"workflows/{COVERAGE}/runs?branch=main&per_page=1")["workflow_runs"][0]
    trusted(run, COVERAGE, POLICY["workflowId"], "main", {"schedule", "workflow_dispatch"})
    require(run["conclusion"] == "success")
    items = [v for k, v in artifacts(run).items() if k.startswith("nationwide-coverage-v")
             and k.endswith(f"-{run['id']}-{run['run_attempt']}")]
    require(len(items) == 1)
    item = items[0]
    meta = dict(workflow_file=COVERAGE, workflow_id=run["workflow_id"], repository=REPO,
                repository_id=run["repository"]["id"], head_repository_id=run["head_repository"]["id"],
                default_branch="main", head_branch=run["head_branch"], head_sha=run["head_sha"],
                event=run["event"], run_id=str(run["id"]), run_attempt=run["run_attempt"],
                run_created_at=run["created_at"], artifact_name=item["name"],
                artifact_created_at=item["created_at"], size_in_bytes=item["size_in_bytes"])
    return dict(metadata=meta, report=member(item, run, "report.json"))


def publication():
    # A fixed, public main-branch path. Never evaluate a branch, URL or command from evidence.
    path = "src/generated/platform-stats.json"
    result = subprocess.run(["gh", "api", "--hostname", "github.com",
                             f"repos/{REPO}/contents/{path}?ref=main"],
                            check=True, timeout=12, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    require(len(result.stdout) <= 16384)
    item = json.loads(result.stdout)
    require(item["path"] == path and item["type"] == "file" and item["encoding"] == "base64")
    raw = base64.b64decode(item["content"].replace("\n", ""), validate=True)
    require(len(raw) == item["size"] <= 1024)
    return json.loads(raw)


def never_reserved(run):
    # A missing archive alone cannot distinguish an outage from a deleted reservation.
    evidence = api(f"runs/{int(run['id'])}/attempts/1/jobs")
    require(evidence["total_count"] == len(evidence["jobs"]) == 1)
    job = evidence["jobs"][0]
    require(job["name"] == "review" and job["run_id"] == run["id"] and
            job["head_sha"] == run["head_sha"] and job["status"] == "completed" and
            job["conclusion"] in ("failure", "cancelled"))
    steps = [s for s in job["steps"] if s["name"] == "Reserve one task"]
    require(len(steps) == 1 and steps[0]["conclusion"] == "skipped")


def predecessors(current, branch):
    # Read in descending order. Reject pagination shifts instead of silently changing chains.
    workflow = int(current["workflow_id"])
    total = None
    seen = set()
    last_number = None
    for page in range(1, 4):
        listing = api(f"workflows/{workflow}/runs?branch={branch}&per_page=100&page={page}")
        if total is None:
            total = listing["total_count"]
        rows = listing["workflow_runs"]
        require(total == listing["total_count"] and len(rows) == min(100, total - len(seen)))
        for run in rows:
            require(run["workflow_id"] == workflow and run["head_branch"] == branch and
                    run["id"] not in seen and (last_number is None or run["run_number"] < last_number))
            seen.add(run["id"])
            last_number = run["run_number"]
            if run["run_number"] >= current["run_number"]:
                continue
            require(current["id"] in seen)
            yield run
        if len(seen) == total:
            require(current["id"] in seen)
            return
    raise ValueError("history review required")


def restore():
    branch = os.environ["GITHUB_REF_NAME"]
    require(branch in (BRANCH, "main") and os.environ["GITHUB_RUN_ATTEMPT"] == "1")
    events = {"push"} if branch == BRANCH else {"schedule", "workflow_run"}
    current = api("runs/" + str(int(os.environ["GITHUB_RUN_ID"])))
    require(current["event"] in events and current["head_branch"] == branch)
    reviewed = 0
    for run in predecessors(current, branch):
        trusted(run, WORKER, current["workflow_id"], branch, events)
        require(run["run_attempt"] >= 1)
        if run["conclusion"] == "skipped" and run["run_attempt"] == 1:
            continue
        reviewed += 1
        require(reviewed <= 20)
        items = artifacts(run)
        for phase in ("result", "checkpoint"):
            key = f"worker-{phase}-{run['id']}-1"
            if key in items:
                require(phase == "result" or run["conclusion"] != "success")
                state = member(items[key], run, "state.json")
                require(state["run"] == str(run["id"]))
                (ROOT / "state.json").write_text(json.dumps(state))
                print("Restored", phase, "from", int(run["id"]))
                return
        require(run["conclusion"] in ("failure", "cancelled"))
        never_reserved(run)
    # Only a complete chain without any prior reservation can bootstrap.


def main():
    ROOT.mkdir(mode=0o700, exist_ok=True)
    evidence = ROOT / "input.json"
    evidence.unlink(missing_ok=True)
    if os.getenv("GITHUB_ACTIONS"):
        restore()
    try:
        data = coverage()
        try:
            data["publication"] = publication()
        except Exception:
            print("Publication unavailable. Weekly audit remains independent.")
        evidence.write_text(json.dumps(data))
    except Exception:
        print("Coverage or publication unavailable. Record an unverified attempt.")
        if not os.getenv("GITHUB_ACTIONS"):
            sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("State provenance unavailable. Stopping before selection.")
