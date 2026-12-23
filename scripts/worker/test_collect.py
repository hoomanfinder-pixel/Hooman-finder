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
        responses = [current, {"workflow_runs":[current, self.run]},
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


if __name__ == "__main__":
    unittest.main()
