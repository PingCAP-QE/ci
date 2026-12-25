#!/usr/bin/env python3
"""Offline contract test for the TiCI integration job's checkout preflight."""

from pathlib import Path
import re
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parent.parent
PIPELINE = ROOT / 'jenkins/jobs/pingcap/tidb/latest/pull_integration_tici_test/Jenkinsfile'


class TiCIHarnessPreflightTest(unittest.TestCase):
    def test_preflight_runs_after_checkout_before_preparation(self):
        pipeline = PIPELINE.read_text()
        self.assertIn("label: 'verify TiCI harness'", pipeline)
        self.assertLess(pipeline.index('prow.checkoutRefsWithCacheLock'), pipeline.index("label: 'verify TiCI harness'"))
        self.assertLess(pipeline.index("label: 'verify TiCI harness'"), pipeline.index("stage('Prepare')"))

    def test_preflight_rejects_unsupported_harness_and_accepts_supported_harness(self):
        match = re.search(r"label: 'verify TiCI harness', script: '''(.*?)'''", PIPELINE.read_text(), re.S)
        self.assertIsNotNone(match, 'TiCI preflight shell step is absent')
        for name, launcher, case in [
            ('old harness', False, False),
            ('test file only', False, True),
            ('launcher only', True, False),
            ('supported harness', True, True),
        ]:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / 'run-tests.sh').write_text('echo "$TICI_BIN"\n' if launcher else 'echo mysql-tester\n')
                if case:
                    (root / 't/tici').mkdir(parents=True)
                    (root / 't/tici/integration.test').write_text('select 1;\n')
                result = subprocess.run(['sh', '-e', '-c', match.group(1)], cwd=root, text=True, capture_output=True)
                self.assertEqual(result.returncode, 0 if launcher and case else 1, result.stderr)
                if not launcher or not case:
                    self.assertIn('TiCI integration harness unavailable', result.stderr)


if __name__ == '__main__':
    unittest.main()
