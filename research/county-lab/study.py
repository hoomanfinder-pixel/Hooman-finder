"""One aggregate-only observation per two-hour slot. No feed rows or link probes."""
import datetime as dt
import json
import os
from pathlib import Path
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

UTC = dt.timezone.utc
START = dt.datetime(2026, 12, 24, 17, 55, tzinfo=UTC)
END = START + dt.timedelta(days=7)
SLOTS = 84
LEGEND = "data provided by permission of King County"
SOURCES = {
    "MD": ("data.montgomerycountymd.gov", "e54u-qx42", "animalid", "url", "animaltype='DOG'"),
    "WA": ("data.kingcounty.gov", "yaai-7frk", "animal_id", "link",
           "animal_type='Dog' AND record_type='ADOPTABLE'"),
}
FIELDS = ("total", "present", "distinct_ids", "links", "profiles", "images", "general", "foster_general")
FAILURES = {"http", "transport", "invalid", "clock", "expired"}


def require(value):
    if not value:
        raise ValueError("invalid evidence")


def slot(now):
    require(START <= now < END)
    return int((now - START).total_seconds() // 7200)


def query(state):
    host, table, key, link, where = SOURCES[state]
    fields = ["count(*) as total", f"count({key}) as present", f"count(distinct {key}) as distinct_ids",
              f"count({link}) as links", "min(:updated_at) as oldest", "max(:updated_at) as newest"]
    generic = "link.url='https://kingcounty.gov/en/dept/executive-services/animals-pets-pests/regional-animal-services/overview-about'"
    checks = ({"profiles":"link.url = 'https://petharbor.com/pet.asp?uaid=KING.' || animal_id",
               "general":generic, "foster_general":generic+" AND lower(current_location) like '%foster%'"}
              if state == "WA" else {"images":"starts_with(url.url, 'http://www.petharbor.com/get_image.asp?')"})
    fields.extend("sum(case("+expr+",1,true,0)) as "+name for name,expr in checks.items())
    return "https://"+host+"/resource/"+table+".json?"+urllib.parse.urlencode(
        {"$select":",".join(fields), "$where":where, "$limit":1})


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("unexpected redirect")


def read(url):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(urllib.request.Request(url, headers={"Accept":"application/json"}),timeout=12) as r:
        require(r.status == 200 and r.headers.get_content_type() == "application/json")
        data = r.read(4097)
        require(len(data) <= 4096)
        return json.loads(data)


def stamp(text):
    require(isinstance(text,str) and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z", text))
    return dt.datetime.fromisoformat(text[:-1]+"+00:00")


def measure(state, now, get=read):
    try:
        slot(now)
        result = get(query(state))
        require(type(result) is list and len(result)==1 and type(result[0]) is dict)
        row = result[0]
        wanted = set(FIELDS[:4]) | ({"images"} if state=="MD" else {"profiles","general","foster_general"})
        require(set(row) <= wanted | {"oldest","newest"})
        require(all(re.fullmatch(r"[0-9]{1,6}", row[k]) for k in FIELDS[:4]))
        n = int(row["total"])
        if not n:
            require(all(int(row[k])==0 for k in FIELDS[:4]))
            return {"status":"empty"}
        require(all(re.fullmatch(r"[0-9]{1,6}", row[k]) for k in wanted))
        a = {k:int(row[k]) for k in wanted}
        require(a["distinct_ids"] <= a["present"] <= n and
                a.get("foster_general",0) <= a.get("general",0) and
                sum(a.get(k,0) for k in ("profiles","general","images")) <= a["links"] <= n)
        oldest, newest = stamp(row["oldest"]), stamp(row["newest"])
        if not oldest <= newest <= now:
            return {"status":"clock"}
        status = ("identity" if a["distinct_ids"] != n else
                  "stale" if now-oldest > dt.timedelta(hours=6) else "ok")
        return dict(a,status=status,oldest=row["oldest"],newest=row["newest"])
    except urllib.error.HTTPError as exc:
        return {"status":"http","code":exc.code}
    except (OSError,TimeoutError):
        return {"status":"transport"}
    except (ValueError,TypeError,KeyError,OverflowError):
        return {"status":"invalid"}


def observe(now, get=read):
    index = slot(now)
    sources = {}
    for state in SOURCES:
        if get is read and not START <= dt.datetime.now(UTC) < END:
            sources[state] = {"status":"expired"}
        else:
            sources[state] = measure(state,now,get)
    return {"slot":index,"observed":now.isoformat().replace("+00:00","Z"),"legend":LEGEND,
            "sources":sources}


def report(samples):
    # Prefer the first observation in a slot. A missed execution is distinct from a source failure.
    slots = {}
    for item in sorted(samples,key=lambda x:x["observed"]):
        index = slot(stamp(item["observed"]))
        require(item["slot"]==index)
        slots.setdefault(index,item)
    out = {"observedSlots":len(slots),"plannedSlots":SLOTS,"legend":LEGEND}
    for state in SOURCES:
        rows = [(i,r["sources"][state]) for i,r in slots.items()]
        good = [(i,r) for i,r in rows if r["status"]=="ok"]
        gaps, moves = [], []
        regressions = 0
        for (left,a),(right,b) in zip(good,good[1:]):
            gap = int((stamp(b["newest"])-stamp(a["newest"])).total_seconds())
            if gap < 0:
                regressions += 1
            if gap > 0:
                gaps.append(gap)
            moves.append([left,right,b["total"]-a["total"]])
        out[state] = {"valid":len(good),"exceptions":[[i,r["status"]] for i,r in rows if r["status"]!="ok"],
                      "refreshDeltaSeconds":gaps,"regressions":regressions,"netChanges":moves,
                      "latestValid":good[-1][1] if good else None}
    return out


if __name__ == "__main__":
    if os.getenv("HF_WORKER_STOP") or sys.argv[1:] != ["--sample"]:
        sys.exit("disabled")
    now = dt.datetime.now(UTC)
    if not START <= now < END:
        sys.exit("study window closed")
    item = observe(now)
    with Path("sample.json").open("x") as f:
        json.dump(item,f,indent=2)
    print(LEGEND)
    print(json.dumps(item["sources"]))
