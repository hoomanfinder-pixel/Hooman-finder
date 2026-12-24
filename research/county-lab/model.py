"""Disabled-by-default King County advisory. No commands, tools, arbitrary prompts or provider rows."""
import datetime as dt
import http.client
import json
import os
from pathlib import Path
import sys

from study import LEGEND, UTC, require

TASK = "HF-006-KING-01"
MODEL = "gpt-5-nano-2025-08-07"
INPUT, OUTPUT = 2048, 1024
# Integer nano-US dollars, $0.05/$0.40 per million input/output tokens.
IN_RATE, OUT_RATE = 50, 400
RESERVE = INPUT*IN_RATE + OUTPUT*OUT_RATE
MAX_NANO_USD = 1_000_000  # $0.001 per month. Strictly one task for this pilot.
REPOSITORY = "hoomanfinder-pixel/hf-county-lab"
CHOICES = {
    "priority": ["destination", "withdrawal", "rights", "identity"],
    "next_test": ["foster_route", "expired_listing", "inconsistent_id", "photo_license"],
    "evidence_gap": ["individual_url", "withdrawal_latency", "placement", "written_permission"],
    "recommendation": ["hold_for_review", "reject"]
}


def enabled(env):
    return (env.get("HF_MODEL_MODE") == "king-review-v1" and not env.get("HF_WORKER_STOP")
            and env.get("GITHUB_REPOSITORY") == REPOSITORY and env.get("HF_PRIVATE") == "true"
            and env.get("GITHUB_EVENT_NAME") == "workflow_dispatch" and env.get("GITHUB_REF") == "refs/heads/main"
            and env.get("GITHUB_RUN_ATTEMPT") == env.get("GITHUB_RUN_NUMBER") == "1"
            and env.get("GITHUB_RUN_ID","").isdigit())


def packet(summary):
    # Only validated aggregate numbers cross the model boundary. No provider strings.
    source = summary["WA"]
    current = source["latestValid"]
    fields = ("total","distinct_ids","profiles","general","foster_general")
    counts = {k:current[k] for k in fields}
    require(all(type(n) is int and 0 <= n <= 999999 for n in counts.values()))
    require(0 < counts["total"] == counts["distinct_ids"] and
            counts["foster_general"] <= counts["general"] and
            counts["general"] + counts["profiles"] <= counts["total"])
    require(current["status"]=="ok" and type(source["valid"]) is int and 1 <= source["valid"] <= 84)
    require(source["regressions"] == 0)
    counts["valid_samples"] = source["valid"]
    counts["exception_samples"] = len(source["exceptions"])
    require(counts["exception_samples"] + counts["valid_samples"] <= 84)
    question = ("Rank the single highest remaining blocker for King County animal listing qualification. "
                "Choose the next synthetic test and missing evidence. No publication is authorized. "
                "Profiles are ID patterns only. Generic links cannot establish placement or adoption. "
                "Image rights, withdrawal guarantees and live destinations are unverified. "
                "Never assume availability. "+LEGEND+"\n"+json.dumps(counts,sort_keys=True))
    schema = {"type":"object","additionalProperties":False,"required":list(CHOICES),
              "properties":{k:{"type":"string","enum":v} for k,v in CHOICES.items()}}
    return {"model":MODEL,"input":question,
            "text":{"format":{"type":"json_schema","name":"king_review","strict":True,"schema":schema}}}


def post(route, payload, key):
    require(route in ("responses/input_tokens","responses") and key and len(key)<=512)
    conn = http.client.HTTPSConnection("api.openai.com",timeout=20)
    try:
        conn.request("POST","/v1/"+route,json.dumps(payload),
                     {"Content-Type":"application/json","Authorization":"Bearer "+key})
        response = conn.getresponse()
        # Never retry, follow a redirect, log the raw response or reuse a failed allowance.
        require(response.status==200)
        body = response.read(65537)
        require(len(body)<=65536)
        return json.loads(body)
    finally:
        conn.close()


def reservation(run, now):
    return {"assignment":TASK,"run":run,"model":MODEL,"month":now.strftime("%Y-%m"),
            "tasks":1,"input_cap":INPUT,"output_cap":OUTPUT,"reserved_nano_usd":RESERVE}


def persist(path, value):
    with path.open("x") as file:
        json.dump(value,file,sort_keys=True)
        file.flush()
        os.fsync(file.fileno())


def reserve(folder, env, now):
    require(enabled(env) and RESERVE <= MAX_NANO_USD)
    # Hard lifetime cap of one unrepeatable assignment, stricter than a monthly reset.
    directory = folder/"meter"
    directory.mkdir(mode=0o700,exist_ok=False)
    persist(directory/"reservation.json",reservation(env["GITHUB_RUN_ID"],now))


def consume(folder, env, now, summary, transport=post):
    require(enabled(env) and env.get("HF_RESERVATION_UPLOADED")=="true")
    directory = folder/"meter"
    record = json.loads((directory/"reservation.json").read_text())
    require(record == reservation(env["GITHUB_RUN_ID"],now) and RESERVE<=MAX_NANO_USD)
    require(summary.get("windowElapsed") is True)
    payload = packet(summary)
    key = env.get("HF_OPENAI_KEY")
    require(key)
    persist(directory/"attempt.json",{"state":"spent_or_unknown","run":record["run"]})
    count = transport("responses/input_tokens",payload,key)
    tokens = count.get("input_tokens")
    require(count.get("object")=="response.input_tokens" and type(tokens) is int and 0 < tokens <= INPUT)
    result = transport("responses",dict(payload,max_output_tokens=OUTPUT,store=False,
                                         reasoning={"effort":"minimal"},tools=[],tool_choice="none"),key)
    usage = result["usage"]
    i,o = usage["input_tokens"],usage["output_tokens"]
    require(type(i) is int and type(o) is int and 0<i<=INPUT and 0<=o<=OUTPUT)
    cost = i*IN_RATE + o*OUT_RATE
    require(cost <= RESERVE)
    persist(directory/"usage.json",dict(record,input_tokens=i,output_tokens=o,upper_nano_usd=cost))
    require(result["model"]==MODEL and result["status"]=="completed")
    items = result["output"]
    require(all(x["type"] in ("reasoning","message") for x in items))
    message, = [x for x in items if x["type"]=="message"]
    part, = message["content"]
    require(message["role"]=="assistant" and part["type"]=="output_text")
    output = json.loads(part["text"])
    require(set(output)==set(CHOICES) and all(v in CHOICES[k] for k,v in output.items()))
    persist(directory/"advisory.json",{"task":TASK,"legend":LEGEND,"advisory":output,"publication":False})


if __name__=="__main__":
    if not enabled(os.environ):
        sys.exit("Disabled")
    try:
        now = dt.datetime.now(UTC)
        if sys.argv[1:]==["reserve"]:
            reserve(Path("."),os.environ,now)
        elif sys.argv[1:]==["consume"]:
            consume(Path("."),os.environ,now,json.loads(Path("report.json").read_text()))
        else:
            sys.exit("Unknown phase")
    except Exception:
        sys.exit("Stopped. Inspect the reservation. Do not retry uncertain charges.")
