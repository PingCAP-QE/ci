"""Exercise the merged ORM dependency preparation without installing packages."""
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

PIPELINE = (
    Path(__file__).resolve().parents[1]
    / "jenkins/jobs/pingcap/tidb/latest/merged_integration_python_orm_test/Jenkinsfile"
)
PREPARE = re.search(
    r"sh label: 'prepare python orm deps', script: '''(.*?)'''",
    PIPELINE.read_text(),
    re.S,
).group(1)


class SqlAlchemyDependencyDownload(unittest.TestCase):
    def run_case(self, scenario):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bindir = root / "bin"
            bindir.mkdir()
            for command in ("pytest", "mysql", "python3"):
                (bindir / command).write_text("#!/bin/sh\nexit 0\n")
            (bindir / "pip3").write_text(
                """#!/bin/sh
printf '%s\n' "$*" >> "$ATTEMPTS"
n=$(wc -l < "$ATTEMPTS" | tr -d ' ')
case "$SCENARIO:$n" in
    timeout-then-success:1|persistent-timeout:*)
        echo "pip._vendor.urllib3.exceptions.ReadTimeoutError: HTTPSConnectionPool(host='files.pythonhosted.org', port=443): Read timed out." >&2
        exit 2
        ;;
    bad-requirement:*)
        echo "ERROR: No matching distribution found" >&2
        exit 7
        ;;
    *) exit 0 ;;
esac
"""
            )
            for command in bindir.iterdir():
                command.chmod(0o755)
            env = dict(
                os.environ,
                PATH=f"{bindir}:{os.environ['PATH']}",
                TEST_PARAMS="sqlalchemy_test/sqlalchemy-test ./test.sh",
                ATTEMPTS=str(root / "attempts"),
                SCENARIO=scenario,
            )
            env.pop("BASH_ENV", None)
            result = subprocess.run(
                ["bash", "-c", PREPARE],
                cwd=root,
                env=env,
                text=True,
                capture_output=True,
            )
            attempts = (root / "attempts").read_text().splitlines()
            self.assertTrue(all(a == "install sqlalchemy>=1.4,<2 alembic" for a in attempts))
            return result, attempts

    def test_stream_read_timeout_retries_once_and_recovers(self):
        result, attempts = self.run_case("timeout-then-success")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(attempts), 2)

    def test_success_does_not_retry(self):
        result, attempts = self.run_case("success")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(attempts), 1)

    def test_persistent_timeout_fails_after_one_retry(self):
        result, attempts = self.run_case("persistent-timeout")
        self.assertEqual(result.returncode, 2)
        self.assertEqual(len(attempts), 2)

    def test_non_network_dependency_error_is_not_retried(self):
        result, attempts = self.run_case("bad-requirement")
        self.assertEqual(result.returncode, 7)
        self.assertEqual(len(attempts), 1)


if __name__ == "__main__":
    unittest.main()
