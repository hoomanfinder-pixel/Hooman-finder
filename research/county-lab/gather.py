"""Assemble validated same-repository aggregate observations without extracting archive paths."""
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import zipfile

from study import START, SLOTS, END, FAILURES, FIELDS, LEGEND, SOURCES, UTC, dt, measure, report, require, slot, stamp

LAB = "hoomanfinder-pixel/hf-county-lab"


def api(path, binary=False):
    raw = subprocess.check_output(["gh","api","--hostname","github.com","repos/"+LAB+"/actions/"+path],
                                  timeout=12,stderr=subprocess.DEVNULL)
    return raw if binary else json.loads(raw)


def validate(item):
    require(set(item)=={"slot","observed","sources","legend"} and item["legend"]==LEGEND)
    now = stamp(item["observed"])
    require(slot(now)==item["slot"] and set(item["sources"])==set(SOURCES))
    for state,source in item["sources"].items():
        status = source["status"]
        if status=="http":
            require(set(source)=={"status","code"} and type(source["code"]) is int and 300<=source["code"]<600)
        elif status in (FAILURES | {"empty"}) - {"http"}:
            require(set(source)=={"status"})
        else:
            require(all(type(source[k]) is int for k in FIELDS if k in source))
            row={k:str(v) for k,v in source.items() if k!="status"}
            require(measure(state,now,lambda url:[row])==source)
    return item


def unpack(data, obj, run):
    require(0 < len(data) <= 16384 and obj["digest"]=="sha256:"+hashlib.sha256(data).hexdigest())
    with zipfile.ZipFile(io.BytesIO(data)) as arc:
        require(arc.namelist()==["sample.json"] and arc.getinfo("sample.json").file_size <= 4096)
        item = validate(json.loads(arc.read("sample.json")))
        require(stamp(run["created_at"]) <= stamp(item["observed"]) <= stamp(run["updated_at"]))
        return item


def summarize(samples, now):
    # The initial hosted probe can share the baseline slot. Never count that slot twice.
    output = report(samples)
    seen = {o["slot"] for o in samples}
    closed = max(0, min(SLOTS, int((now - START).total_seconds() // 7200)))
    output["observations"] = samples
    output["asOf"] = now.isoformat()
    output["missingSlots"] = sorted(set(range(closed)) - seen)
    output["pendingSlots"] = sorted(set(range(closed, SLOTS)) - seen)
    output["windowElapsed"] = now >= END
    return output


def gather():
    require(os.environ["GITHUB_REPOSITORY"]==LAB and not os.getenv("HF_WORKER_STOP"))
    repo = int(os.environ["GITHUB_REPOSITORY_ID"])
    samples = [validate(json.loads(Path("baseline.json").read_text()))]
    listing = api("workflows/study.yml/runs?branch=main&per_page=100")
    require(listing["total_count"]==len(listing["workflow_runs"])<=100)
    for run in listing["workflow_runs"]:
        require(run["repository"]["id"]==run["head_repository"]["id"]==repo and
                run["path"]==".github/workflows/study.yml" and run["head_branch"]=="main")
        initial = run["event"] == "push" and run["run_number"] == 1
        if run["status"]!="completed" or run["conclusion"]!="success" or not (initial or run["event"]=="schedule"):
            continue
        if stamp(run["created_at"])>=END:
            continue
        require(run["run_attempt"]==1)
        rid=int(run["id"])
        objects=api(f"runs/{rid}/artifacts")
        require(objects["total_count"]<=1)
        if not objects["total_count"]:
            continue
        obj,=objects["artifacts"]
        require(obj["name"]==f"aggregate-{rid}" and obj["workflow_run"]["id"]==rid and
                obj["workflow_run"]["head_sha"]==run["head_sha"] and not obj["expired"] and
                0<obj["size_in_bytes"]<=16384)
        samples.append(unpack(api("artifacts/"+str(int(obj["id"]))+"/zip",True),obj,run))
    return summarize(samples, dt.datetime.now(UTC))


if __name__=="__main__":
    require(dt.datetime.now(UTC) < END + dt.timedelta(days=20))
    print(LEGEND)
    with Path("report.json").open("x") as f:
        json.dump(gather(),f,indent=2)
