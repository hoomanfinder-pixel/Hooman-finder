import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import run as r


class ResearchTests(unittest.TestCase):
    def test_reserved_or_completed_never_repeats(self):
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d)
            task = r.select(folder)
            self.assertEqual(task, "HF-006-MD-WA")
            r.write(folder / (task + ".reserved"), {"status":"ambiguous"})
            with self.assertRaises(ValueError):
                r.select(folder)
            r.write(folder / (task + ".json"), {"status":"complete"})
            self.assertIsNone(r.select(folder))

    def test_reviewed_archive_prevents_replay_on_fresh_checkout(self):
        with tempfile.TemporaryDirectory() as d:
            archive = Path(d)/"archive"
            archive.mkdir()
            r.write(archive/"HF-006-MD-WA.json", {"status":"complete"})
            self.assertIsNone(r.select(Path(d), archive))

    def test_scope(self):
        for key in ["HF_WORKER_STOP", "GITHUB_ACTIONS"]:
            with patch.dict(os.environ,{key:"1"}), self.assertRaises(ValueError):
                r.execute(None)

    def test_usage_guard(self):
        good = dict(primary={"usedPercent":10}, secondary={"usedPercent":20},
                    planType="plus", credits={"hasCredits":False})
        r.check_limits(good)
        for change in (dict(credits=None),dict(credits={"hasCredits":True}),
                       dict(primary={"usedPercent":80}),dict(planType="api"),
                       dict(rateLimitReachedType="limited")):
            with self.assertRaises(ValueError):
                r.check_limits({**good,**change})

    def test_allowlisted_counts_only(self):
        rows = [dict(state=st,dogs=1,profilePattern=1,generalPage=0,imageOnly=0,
                     fosterGeneral=0,other=0,publishable=0,metadata="IGNORED") for st in ("MD","WA")]
        evidence = dict(requests=8,sources=rows)
        self.assertNotIn("IGNORED",r.prompt(evidence))
        for bad in ("execute",True,251,-1,2):
            rows[0]["dogs"] = bad
            with self.assertRaises(ValueError):
                r.prompt(evidence)

    def test_untrusted_model_output(self):
        proposal = dict.fromkeys(r.KEYS,"example")
        proposal["priority"] = "WA"
        events = [{"type":"thread.started"},{"type":"turn.started"},
                  {"type":"item.completed","item":{"type":"agent_message","text":json.dumps(proposal)}},
                  {"type":"turn.completed"}]
        def parse():
            return r.parse_events("\n".join(map(json.dumps,events)).encode())
        self.assertEqual(parse(),proposal)
        for invalid in ({"command":"write"},{"priority":"AZ"},{"reason":"https://example.org"},
                        {"reason":"x"*421}):
            events[2]["item"]["text"] = json.dumps({**proposal,**invalid})
            with self.assertRaises(ValueError):
                parse()
        events[2]["item"] = {"type":"command_execution","text":json.dumps(proposal)}
        with self.assertRaises(ValueError):
            parse()


if __name__ == "__main__":
    unittest.main()
