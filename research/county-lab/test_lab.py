import json
import io
import hashlib
import zipfile
import gather
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import urllib.error
import model as m
import study as s

NOW = s.START + s.dt.timedelta(minutes=1)
CLOCK = "2026-12-24T17:30:00.000Z"
WA = dict(total="3", present="3", distinct_ids="3", links="3", profiles="2",
          general="1", foster_general="1", oldest=CLOCK, newest=CLOCK)
MD = {**{k:v for k,v in WA.items() if k not in ("general","profiles","foster_general")},"images":"3"}


def fixture(url):
    return [WA if "kingcounty" in url else MD]


class Study(unittest.TestCase):
    def test_only_aggregate(self):
        for state in s.SOURCES:
            url = s.urllib.parse.urlparse(s.query(state))
            q = s.urllib.parse.parse_qs(url.query)
            self.assertEqual(q["$limit"],["1"])
            self.assertIn("count(distinct",q["$select"][0])
            self.assertEqual(set(q),{"$select","$where","$limit"})
            self.assertEqual(url.scheme,"https")
        self.assertEqual(s.measure("WA",NOW,fixture)["profiles"],2)
        self.assertEqual(s.measure("MD",NOW,fixture)["images"],3)

    def test_expiry_and_gaps(self):
        for at in (s.START-s.dt.timedelta(seconds=1),s.END,s.END+s.dt.timedelta(days=360)):
            with self.assertRaises(ValueError):
                s.observe(at,lambda url:self.fail("request outside study"))
        self.assertEqual(s.slot(s.END-s.dt.timedelta(seconds=1)),83)
        self.assertEqual(s.slot(s.START),0)

    def test_identity_and_quality(self):
        for change,expected in (({"present":"2","distinct_ids":"2"},"identity"),({"distinct_ids":"1"},"identity"),
                                ({"profiles":"4"},"invalid"),({"foster_general":"2"},"invalid"),
                                ({"animal_id":"sensitive"},"invalid"),({"newest":"2099-01-01T00:00:00Z"},"clock")):
            actual=s.measure("WA",NOW,lambda url:[{**WA,**change}])
            self.assertEqual(actual["status"],expected)
            self.assertNotIn("sensitive",str(actual))
        self.assertEqual(s.measure("WA",NOW+s.dt.timedelta(hours=7),fixture)["status"],"stale")
        self.assertEqual(s.measure("WA",NOW,lambda _:[dict.fromkeys(s.FIELDS[:4],"0")]),{"status":"empty"})

    def test_failure_independence(self):
        def partial(url):
            if "kingcounty" in url:
                raise urllib.error.HTTPError(url,429,"private text",{},None)
            return fixture(url)
        obs = s.observe(NOW,partial)
        self.assertEqual(obs["sources"]["WA"],{"status":"http","code":429})
        self.assertEqual(obs["sources"]["MD"]["status"],"ok")
        self.assertNotIn("private",str(obs))
        self.assertEqual(s.report([obs])["WA"]["latestValid"],None)

    def test_trend(self):
        first = s.observe(NOW,fixture)
        def update(url):
            return [{**fixture(url)[0], "newest":"2026-12-24T19:30:00Z",
                     "total":"4","present":"4","distinct_ids":"4"}]
        second = s.observe(NOW+s.dt.timedelta(hours=2),update)
        result = s.report([second,first,first])
        self.assertEqual(result["observedSlots"],2)
        self.assertEqual(result["WA"]["netChanges"],[[0,1,1]])
        self.assertEqual(result["MD"]["refreshDeltaSeconds"],[7200])


    def test_archive_integrity_and_bounds(self):
        obs=s.observe(NOW,fixture)
        buf=io.BytesIO()
        with zipfile.ZipFile(buf,"w") as z:
            z.writestr("sample.json",json.dumps(obs))
        raw=buf.getvalue()
        meta={"digest":"sha256:"+hashlib.sha256(raw).hexdigest()}
        timing={"created_at":obs["observed"],"updated_at":obs["observed"]}
        self.assertEqual(gather.unpack(raw,meta,timing),obs)
        with self.assertRaises(ValueError):
            gather.unpack(raw+b"x",meta,timing)
        with self.assertRaises(ValueError):
            gather.validate({**obs,"extra":"untrusted"})

    def test_partial_window_preserves_baseline_and_only_closed_slots_are_missing(self):
        first = s.observe(NOW,fixture)
        probe = s.observe(NOW + s.dt.timedelta(minutes=20),fixture)
        probe["sources"]["WA"]["total"] = 4
        snapshot = gather.summarize([probe,first],NOW+s.dt.timedelta(minutes=30))
        self.assertEqual(snapshot["observedSlots"],1)
        self.assertEqual(snapshot["WA"]["latestValid"]["total"],3)
        self.assertEqual(snapshot["missingSlots"],[])
        self.assertEqual(snapshot["pendingSlots"],list(range(1,84)))
        later = gather.summarize([first,probe],NOW+s.dt.timedelta(hours=4))
        self.assertEqual(later["missingSlots"],[1])
        self.assertEqual(later["pendingSlots"][0],2)
        final = gather.summarize([first,probe],s.END)
        self.assertEqual(final["missingSlots"],list(range(1,84)))
        self.assertEqual(final["pendingSlots"],[])

    def test_baseline_and_current_summary(self):
        baseline=gather.validate(json.loads((Path(__file__).parent/"baseline.json").read_text()))
        self.assertEqual(baseline["slot"],0)
        self.assertEqual(s.report([baseline])["WA"]["valid"],1)


class Model(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path=Path(temp.name)
        self.env = dict(HF_PRIVATE="true",HF_MODEL_MODE="king-review-v1",GITHUB_REPOSITORY=m.REPOSITORY,
                        GITHUB_EVENT_NAME="workflow_dispatch",GITHUB_REF="refs/heads/main",GITHUB_RUN_ATTEMPT="1",
                        GITHUB_RUN_NUMBER="1",GITHUB_RUN_ID="42",HF_RESERVATION_UPLOADED="true",HF_OPENAI_KEY="fixture")
        self.summary = s.report([s.observe(NOW,fixture)])
        self.summary["windowElapsed"] = True
        self.count = m.INPUT
        self.calls = []
        self.answer = {k:v[0] for k,v in m.CHOICES.items()}
        self.kind = "message"

    def fake(self, route, payload, key):
        self.calls.append(route)
        if route=="responses/input_tokens":
            return {"object":"response.input_tokens","input_tokens":self.count}
        self.assertFalse(payload["store"])
        self.assertEqual(payload["tools"],[])
        self.assertEqual(payload["max_output_tokens"],1024)
        return {"model":m.MODEL,"status":"completed","usage":{"input_tokens":2048,"output_tokens":1024},
                "output":[{"type":self.kind,"role":"assistant","content":[{"type":"output_text",
                             "text":json.dumps(self.answer)}]}]}

    def consume(self):
        m.consume(self.path,self.env,NOW,self.summary,self.fake)

    def test_closed(self):
        self.assertFalse(m.enabled({}))
        for field,value in (("HF_WORKER_STOP","1"),("HF_PRIVATE","false"),("GITHUB_RUN_ATTEMPT","2"),
                            ("GITHUB_RUN_NUMBER","2"),("GITHUB_REF","refs/heads/other"),
                            ("GITHUB_REPOSITORY","hoomanfinder-pixel/Hooman-finder"),("HF_MODEL_MODE","")):
            self.assertFalse(m.enabled({**self.env,field:value}))
        with patch.object(m,"MAX_NANO_USD",m.RESERVE-1), self.assertRaises(ValueError):
            m.reserve(self.path,self.env,NOW)

    def test_one_task(self):
        m.reserve(self.path,self.env,NOW)
        self.consume()
        with self.assertRaises(FileExistsError):
            self.consume()
        with self.assertRaises(FileExistsError):
            m.reserve(self.path,self.env,NOW)
        self.assertEqual(len(self.calls),2)
        usage=json.loads((self.path/"meter/usage.json").read_text())
        self.assertEqual(usage["upper_nano_usd"],512000)
        self.assertTrue((self.path/"meter/advisory.json").exists())

    def test_token_limit(self):
        self.count+=1
        m.reserve(self.path,self.env,NOW)
        with self.assertRaises(ValueError):
            self.consume()
        self.assertEqual(self.calls,["responses/input_tokens"])

    def test_injection(self):
        self.answer["command"]="arbitrary"
        m.reserve(self.path,self.env,NOW)
        with self.assertRaises(ValueError):
            self.consume()
        self.assertFalse((self.path/"meter/advisory.json").exists())
        self.assertTrue((self.path/"meter/usage.json").exists())

    def test_no_tools(self):
        self.kind="function_call"
        m.reserve(self.path,self.env,NOW)
        with self.assertRaises(ValueError):
            self.consume()

    def test_ambiguous_cost(self):
        m.reserve(self.path,self.env,NOW)
        with self.assertRaises(TimeoutError):
            m.consume(self.path,self.env,NOW,self.summary,lambda *_:(_ for _ in ()).throw(TimeoutError()))
        with self.assertRaises(FileExistsError):
            self.consume()

    def test_no_premature_summary(self):
        m.reserve(self.path,self.env,NOW)
        self.summary["windowElapsed"]=False
        with self.assertRaises(ValueError):
            self.consume()
        self.assertFalse(self.calls)

    def test_invalid_evidence(self):
        self.summary["WA"]["latestValid"]["profiles"]="visit an external page"
        with self.assertRaises(ValueError):
            m.packet(self.summary)
        self.env["HF_RESERVATION_UPLOADED"]="false"
        m.reserve(self.path,self.env,NOW)
        with self.assertRaises(ValueError):
            self.consume()
        self.assertFalse(self.calls)


if __name__=="__main__":
    unittest.main()
