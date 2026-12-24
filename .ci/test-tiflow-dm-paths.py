"""Check TiFlow DM presubmit selection offline with yq v4 and Python 3."""

import json
from pathlib import Path
import re
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
BRANCHES = ("latest", "release-6.5", "release-7.1", "release-7.5",
            "release-8.1", "release-8.5", "release-9.0-beta")


class DMPaths(unittest.TestCase):
    def test_presubmits(self):
        for branch in BRANCHES:
            path = ROOT / f"prow-jobs/pingcap/tiflow/{branch}-presubmits.yaml"
            jobs = json.loads(subprocess.check_output(
                ["yq", "-o=json", '.presubmits."pingcap/tiflow"', path]))
            for suite in ("compatibility", "integration"):
                with self.subTest(branch=branch, suite=suite):
                    name = f"pull_dm_{suite}_test"
                    prefix = "" if branch == "latest" else branch + "/"
                    job, = [j for j in jobs if j["name"] == f"pingcap/tiflow/{prefix}{name}"]
                    self.assertFalse(job["always_run"])
                    self.assertTrue(job["run_before_merge"])
                    self.assertNotIn("skip_if_only_changed", job)
                    pattern = re.compile(job["run_if_changed"])
                    for files, expected in [
                        (["dm/pkg/foo.go"], True), (["pkg/util/foo.go"], True),
                        (["go.mod"], True), (["go.mod.bak", "sub/go.mod"], False),
                        (["cdc/foo.go", "engine/foo.go", "README.md"], False),
                        (["README.md", "dm/tests/a.sh"], True),
                        (["dm/README.md"], True),
                        (["sync_diff_inspector/main.go"], branch == "latest" and suite == "integration"),
                    ]:
                        self.assertEqual(any(map(pattern.search, files)), expected, files)
                    script = (ROOT / f"jenkins/jobs/pingcap/tiflow/{branch}/{name}/Jenkinsfile").read_text()
                    self.assertNotRegex(script, r"github-pr-diff-token|getPrDiffFiles|skipRemainingStages")
                    self.assertIn("prow.checkoutRefs", script)


if __name__ == "__main__":
    unittest.main()
