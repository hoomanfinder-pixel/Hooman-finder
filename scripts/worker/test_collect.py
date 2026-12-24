import hashlib
import io
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import collect as c


class ArtifactTests(unittest.TestCase):
    def setUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        identity = {"id": c.POLICY["repositoryId"]}
        self.run = dict(id=17, workflow_id=2, head_sha="a"*40, head_branch=c.BRANCH, run_number=1,
                        path=".github/workflows/operations-worker.yml", event="push", repository=identity,
                        head_repository=identity, status="completed", conclusion="cancelled", run_attempt=1)
        stream = io.BytesIO()
        with ZipFile(stream, "w") as archive:
            archive.writestr("state.json", '{"run":"17"}')
            archive.writestr("../policy.json", "unauthorized")
        self.data = stream.getvalue()
        self.item = dict(id=3, name="worker-checkpoint-17-1", expired=False, size_in_bytes=len(self.data),
                         digest="sha256:" + hashlib.sha256(self.data).hexdigest(),
                         workflow_run=dict(id=17, head_sha="a"*40, head_branch=c.BRANCH,
                                           repository_id=identity["id"], head_repository_id=identity["id"]))

    def restore(self, branch=c.BRANCH, event="push"):
        current = {**self.run, "id":18, "run_number":2, "event":event}
        responses = [current, {"total_count":2, "workflow_runs":[current, self.run]},
                     {"total_count":1, "artifacts":[self.item]}, self.data]
        with patch.dict(os.environ, GITHUB_REF_NAME=branch, GITHUB_RUN_ID="18", GITHUB_RUN_ATTEMPT="1"), \
             patch.object(c, "ROOT", self.root), patch.object(c, "api", side_effect=responses):
            c.restore()

    def test_cancelled_checkpoint_recovered_without_archive_extraction(self):
        self.restore()
        self.assertEqual((self.root / "state.json").read_text(), '{"run": "17"}')
        self.assertEqual(len(list(self.root.iterdir())), 1)

    def test_wrong_digest_or_expired(self):
        for change in ({"digest":"bad"}, {"expired":True}, {"size_in_bytes":1048577}):
            with patch.dict(self.item, change), self.assertRaises(ValueError):
                self.restore()
        self.assertFalse((self.root / "state.json").exists())

    def test_untrusted_run(self):
        for change in ({"head_repository":{"id":99}}, {"event":"pull_request"}, {"head_branch":"main"}):
            with patch.dict(self.run, change), self.assertRaises(ValueError):
                self.restore()

    def test_success_without_state_must_not_restart(self):
        self.item["name"] = "unrelated"
        self.run["conclusion"] = "success"
        with self.assertRaises(ValueError):
            self.restore()

    def test_main_schedule_and_evidence_runs_share_one_checkpoint_chain(self):
        self.run.update(head_branch="main", event="schedule")
        self.item["workflow_run"]["head_branch"] = "main"
        self.restore("main", "workflow_run")
        self.assertTrue((self.root / "state.json").is_file())

    def test_missing_result_on_success_never_replays_checkpoint(self):
        self.run["conclusion"] = "success"
        with self.assertRaises(ValueError):
            self.restore()

    def test_duplicate_artifact_name_fails_closed(self):
        result = {"total_count":2, "artifacts":[self.item, self.item]}
        with patch.object(c, "api", return_value=result), self.assertRaises(ValueError):
            c.artifacts(self.run)


    def simulate_gap(self, failures, *, checkpoint=True, reserve="skipped", skipped=0, missing=0):
        # Exact reproducer: current 23, artifactless failures 22..18, checkpoint 17.
        first = 18 if checkpoint else 17
        current = dict(self.run, id=first+failures+skipped, run_number=first+failures+skipped-16)
        runs = [current]
        for rid in range(current["id"]-1, first-1, -1):
            runs.append(dict(self.run, id=rid, run_number=rid-16,
                             conclusion="skipped" if rid >= first+failures else "failure"))
        if checkpoint:
            runs.append(self.run)

        def response(path, binary=False):
            if path == f"runs/{current['id']}":
                return current
            if path.startswith("workflows/"):
                page = int(path.split("&page=")[1]) if "&page=" in path else 1
                return {"total_count":len(runs)+missing, "workflow_runs":runs[(page-1)*100:page*100]}
            if path == "artifacts/3/zip" and binary:
                return self.data
            rid = int(path.split("/")[1])
            if path.endswith("/artifacts"):
                items = [self.item] if rid == 17 and checkpoint else []
                return {"total_count":len(items), "artifacts":items}
            if path.endswith("/attempts/1/jobs"):
                steps = [{"name":"Reserve one task", "conclusion":reserve}]
                return {"total_count":1, "jobs":[{"name":"review", "run_id":rid,
                        "head_sha":self.run["head_sha"], "status":"completed",
                        "conclusion":"failure", "steps":steps}]}
            self.fail("Unexpected API request")

        with patch.dict(os.environ, GITHUB_REF_NAME=c.BRANCH, GITHUB_RUN_ID=str(current["id"]),
                        GITHUB_RUN_ATTEMPT="1"), patch.object(c, "ROOT", self.root), \
             patch.object(c, "api", side_effect=response):
            c.restore()
        return (self.root / "state.json").exists()

    def test_failed_first_collector_can_initialize_after_proved_skip(self):
        self.assertFalse(self.simulate_gap(1, checkpoint=False))

    def test_recover_beyond_previous_five_run_cutoff(self):
        for size in (4,5,6):
            with self.subTest(size=size):
                self.assertTrue(self.simulate_gap(size))
                self.assertEqual((self.root / "state.json").read_text(), '{"run": "17"}')

    def test_missing_reserved_artifact_is_never_skipped(self):
        for status in ("success", "failure", None):
            with self.subTest(status=status), self.assertRaises(ValueError):
                self.simulate_gap(1, reserve=status)

    def test_incomplete_history_cannot_initialize(self):
        with self.assertRaises(ValueError):
            self.simulate_gap(0, checkpoint=False, missing=1)

    def test_page_past_skipped_runs_to_recover_previous_checkpoint(self):
        self.assertTrue(self.simulate_gap(1, skipped=101))

    def test_over_budget_history_never_resets_the_ledger(self):
        for failures, skipped in [(20, 0), (0, 301)]:
            with self.subTest(failures=failures, skipped=skipped), self.assertRaises(ValueError):
                self.simulate_gap(failures, skipped=skipped)
            self.assertFalse((self.root / "state.json").exists())

    def test_true_first_run(self):
        self.assertFalse(self.simulate_gap(0, checkpoint=False))


if __name__ == "__main__":
    unittest.main()
