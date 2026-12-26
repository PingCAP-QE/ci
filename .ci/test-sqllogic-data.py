"""Exercise both SQLLogic matrix data-preparation paths without a registry."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
PIPELINE = ROOT / "jenkins/jobs/pingcap/tidb/latest/merged_sqllogic_test/Jenkinsfile"
SELECTED = ("index/delete/100", "index/delete/1000")


class PrepareSQLLogicData(unittest.TestCase):
    def run_case(self, cached=(), downloaded=(), pull_fails=False, tar_fails_once=False):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data = root / "data"
            data.mkdir()
            for path in cached:
                (data / "sqllogictest/test" / path).mkdir(parents=True)
            source = root / "archive"
            source.mkdir()
            for path in downloaded:
                case_dir = source / "sqllogictest/test" / path
                case_dir.mkdir(parents=True)
                (case_dir / "fixture.test").write_text("fixture content\n")
            archive = root / "fixture.tar.gz"
            with tarfile.open(archive, "w:gz") as tar:
                tar.add(source, arcname="")
            bin_dir = root / "bin"
            bin_dir.mkdir()
            (bin_dir / "timeout").write_text('#!/bin/sh\nshift\nexec "$@"\n')
            (bin_dir / "oras").write_text(
                '#!/bin/sh\necho pull >> "$PULL_LOG"\n'
                '[ "$PULL_FAILS" = 0 ] || exit 17\n'
                'cp "$FIXTURE_ARCHIVE" sqllogictest_v20241212.tar.gz\n'
            )
            if tar_fails_once:
                (bin_dir / "tar").write_text(
                    '#!/bin/sh\n'
                    'if [ ! -e "$TAR_LOG" ]; then\n'
                    '  touch "$TAR_LOG"\n'
                    '  for path in $TEST_PATH_STRING; do mkdir -p "sqllogictest/test/$path"; done\n'
                    '  exit 17\n'
                    'fi\n'
                    'exec "$REAL_TAR" "$@"\n'
                )
            for path in bin_dir.iterdir():
                path.chmod(0o755)
            env = dict(os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}",
                       TEST_PATH_STRING=" ".join(SELECTED), OCI_ARTIFACT_HOST="example.invalid",
                       PULL_LOG=str(root / "pull.log"), PULL_FAILS=str(int(pull_fails)),
                       FIXTURE_ARCHIVE=str(archive), TAR_LOG=str(root / "tar.log"),
                       REAL_TAR=shutil.which("tar"))
            pipeline = PIPELINE.read_text()
            if "final PREPARE_SQLLOGIC_DATA" in pipeline:
                self.assertEqual(pipeline.count("script: PREPARE_SQLLOGIC_DATA"), 2)
                self.assertNotIn("missing sqllogictest data, skip this matrix branch", pipeline)
                script = pipeline.split("final PREPARE_SQLLOGIC_DATA = " + "'" * 3, 1)[1].split("'" * 3, 1)[0]
                cmd = ["bash", "-c", script.replace("/git", str(data))]
            else:
                # Characterize the original inline step so RED exercises the original bug.
                blocks = re.findall(r'sh label: "prepare sqllogictest data", script: """(.*?)"""', PIPELINE.read_text(), re.S)
                self.assertEqual(len(blocks), 2)
                self.assertEqual(blocks[0], blocks[1])
                cmd = ["bash", "-c", blocks[0].replace("/git", str(data))]
            completed = subprocess.run(cmd, env=env, text=True, capture_output=True)
            if tar_fails_once:
                self.assertEqual(completed.returncode, 17, completed.stderr)
                completed = subprocess.run(cmd, env=env, text=True, capture_output=True)
                self.assertEqual(completed.returncode, 0, completed.stderr)
                for path in SELECTED:
                    fixture = data / "sqllogictest/test" / path / "fixture.test"
                    self.assertTrue(fixture.is_file(), f"Retry reused incomplete extraction: {path}")
                    self.assertEqual(fixture.read_text(), "fixture content\n")
            pulls = (root / "pull.log").read_text().count("pull") if (root / "pull.log").exists() else 0
            return completed, pulls

    def test_failed_download_fails_matrix_preparation(self):
        result, pulls = self.run_case(pull_fails=True)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(pulls, 1)

    def test_success_has_no_failure_message(self):
        result, pulls = self.run_case(downloaded=SELECTED)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("failed to download", result.stdout)
        self.assertEqual(pulls, 1)

    def test_complete_cached_selection_needs_no_pull(self):
        result, pulls = self.run_case(cached=SELECTED, pull_fails=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(pulls, 0)

    def test_retry_does_not_reuse_partial_extraction(self):
        result, pulls = self.run_case(downloaded=SELECTED, tar_fails_once=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(pulls, 2)

    def test_partial_archive_fails_preparation(self):
        result, _ = self.run_case(downloaded=(SELECTED[0],))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(SELECTED[1], result.stdout + result.stderr)

    def test_incomplete_existing_data_is_replaced(self):
        result, pulls = self.run_case(cached=(SELECTED[0],), downloaded=SELECTED)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(pulls, 1)


if __name__ == "__main__":
    unittest.main()
