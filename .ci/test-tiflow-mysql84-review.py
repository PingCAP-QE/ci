#!/usr/bin/env python3
"""Regression tests for the trial's contracts and actual embedded shell snippets."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
JOB_DIR = Path("jenkins/jobs/pingcap/tiflow/staging/pull_dm_integration_test_mysql84")
PROW = Path("prow-jobs/pingcap/tiflow/latest-presubmits.yaml")
BASE_POD = Path("jenkins/jobs/pingcap/tiflow/latest/pull_dm_integration_test/pod.yaml")
PIPELINE = (ROOT / JOB_DIR / "Jenkinsfile").read_text()
SPEC = importlib.util.spec_from_file_location("contracts", ROOT / ".ci/test-tiflow-mysql84-job.py")
contracts = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(contracts)


def shell_step(label, quote='"""'):
    pattern = rf'sh label: "{re.escape(label)}", script: {quote}(.*?){quote}'
    match = re.search(pattern, PIPELINE, re.S)
    if not match:
        raise ValueError(f"missing shell step {label}")
    return match[1].replace('\\$', '$')


class ContractsTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for path in [PROW, BASE_POD, *(JOB_DIR / name for name in ["Jenkinsfile", "dsl.groovy", "pod.yaml"])]:
            target = self.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)

    def mutate_yaml(self, path, transform):
        value = contracts.yaml(self.root / path)
        transform(value)
        # JSON is a YAML subset; keep the real yq path exercised.
        (self.root / path).write_text(json.dumps(value))

    def trial(self, value):
        return next(job for job in value["presubmits"]["pingcap/tiflow"] if job["name"] == contracts.JOB)

    def test_valid_configuration(self):
        contracts.validate(self.root)

    def test_required_trial_rejected_with_field_name(self):
        self.mutate_yaml(PROW, lambda value: self.trial(value).update(optional=False))
        with self.assertRaisesRegex(ValueError, "optional: expected True, got False"):
            contracts.validate(self.root)

    def test_duplicate_job_rejected(self):
        self.mutate_yaml(PROW, lambda value: value["presubmits"]["pingcap/tiflow"].append(self.trial(value)))
        with self.assertRaisesRegex(ValueError, "expected exactly one.*found 2"):
            contracts.validate(self.root)

    def test_wrong_trigger_rejected(self):
        self.mutate_yaml(PROW, lambda value: self.trial(value).update(trigger=".*"))
        with self.assertRaisesRegex(ValueError, "trigger must reject '/test all'"):
            contracts.validate(self.root)

    def test_changed_baseline_container_rejected(self):
        def change(value):
            next(c for c in value["spec"]["containers"] if c["name"] == "mysql1")["image"] = "mysql:8.4"
        self.mutate_yaml(JOB_DIR / "pod.yaml", change)
        with self.assertRaisesRegex(ValueError, "unexpected change to baseline container mysql1"):
            contracts.validate(self.root)

    def test_removed_mysql_option_rejected(self):
        def change(value):
            next(c for c in value["spec"]["containers"] if c["name"] == "mysql2")["args"].append("--ssl=ON")
        self.mutate_yaml(JOB_DIR / "pod.yaml", change)
        with self.assertRaisesRegex(ValueError, "MySQL 8.4 removed --ssl"):
            contracts.validate(self.root)

    def test_missing_yq_is_actionable(self):
        with patch.object(contracts.subprocess, "check_output", side_effect=FileNotFoundError):
            with self.assertRaisesRegex(ValueError, "mikefarah/yq v4 is required"):
                contracts.yaml(Path("pod.yaml"))

    def test_invalid_yaml_names_file(self):
        error = subprocess.CalledProcessError(1, "yq", stderr="invalid input")
        with patch.object(contracts.subprocess, "check_output", side_effect=error):
            with self.assertRaisesRegex(ValueError, "cannot parse pod.yaml: invalid input"):
                contracts.yaml(Path("pod.yaml"))

    def test_wrong_yq_output_is_actionable(self):
        with patch.object(contracts.subprocess, "check_output", return_value="not JSON"):
            with self.assertRaisesRegex(ValueError, "use mikefarah/yq v4"):
                contracts.yaml(Path("pod.yaml"))

    def test_checks_not_disabled_by_python_optimization(self):
        with self.assertRaisesRegex(ValueError, "still checked"):
            contracts.check(False, "still checked")


class ShellTest(unittest.TestCase):
    binaries = ["sync_diff_inspector", "dm-master.test", "dm-syncer.test", "dm-worker.test", "dmctl.test",
                "dm-test-tools/check_master_online", "dm-test-tools/check_worker_online"]

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.tools = self.root / "tools"
        self.tools.mkdir()
        self.env = dict(os.environ, PATH=f"{self.tools}:{os.environ['PATH']}", TEST_GROUP="G00")
        self.executable(self.tools / "sleep", '#!/bin/sh\necho "$*" >> sleeps\n')
        self.executable(self.tools / "mysql", '''#!/usr/bin/env python3
import json, os, pathlib, sys
args = sys.argv[1:]
assert '--protocol=tcp' in args and '--connect-timeout=2' in args
assert args[args.index('-e') + 1] == 'SELECT 1'
assert os.environ['MYSQL_PWD'] == '123456'
port = args[args.index('-P') + 1]
path = pathlib.Path('attempts.json')
counts = json.loads(path.read_text()) if path.exists() else {}
counts[port] = counts.get(port, 0) + 1
path.write_text(json.dumps(counts))
sys.exit(1 if port == os.environ.get('FAIL_PORT') or counts[port] <= int(os.environ.get('FAIL_UNTIL', '0')) else 0)
''')

    def executable(self, path, text="#!/bin/sh\nexit 0\n"):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        path.chmod(0o700)

    def run_shell(self, script, **env):
        return subprocess.run(["sh", "-ec", script], cwd=self.root, env=dict(self.env, **env),
                              text=True, capture_output=True, timeout=10)

    def ghost_archive(self):
        source = self.root / "source"
        self.executable(source / "gh-ost", '#!/bin/sh\necho "fixture gh-ost $*"\n')
        archive = self.root / "fixture.tar.gz"
        subprocess.run(["tar", "-czf", str(archive), "-C", str(source), "gh-ost"], check=True)
        for name in ["tidb-server", "pd-server", "tikv-server"]:
            self.executable(self.root / "bin" / name)
        self.executable(self.tools / "wget", '#!/bin/sh\ncp "$ARCHIVE" gh-ost.tar.gz\n')
        return archive

    def test_ghost_release_is_pinned_and_verified_before_extraction(self):
        script = shell_step("download gh-ost")
        self.assertIn("/v1.1.11/gh-ost-linux-amd64.tar.gz", script)
        self.assertIn("d1b001f8468a74a7cca3006abb9b1d99af93de3978efe30ef3178c60bf6d2b4c  gh-ost.tar.gz", script)
        self.assertLess(script.index("sha256sum -c -"), script.index("tar -xzf"))
        self.assertIn("./gh-ost --version", script)

    def test_ghost_download_checksum_success(self):
        archive = self.ghost_archive()
        script = shell_step("download gh-ost")
        # Substitute only the digest for this local archive; execute the real shell step.
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        script = re.sub(r"[a-f0-9]{64}  gh-ost.tar.gz", digest + "  gh-ost.tar.gz", script)
        result = self.run_shell(script, ARCHIVE=str(archive))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("fixture gh-ost --version", result.stdout)
        self.assertFalse((self.root / "bin/gh-ost.tar.gz").exists())

    def test_ghost_download_checksum_mismatch_stops_before_extraction(self):
        archive = self.ghost_archive()
        result = self.run_shell(shell_step("download gh-ost"), ARCHIVE=str(archive))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("FAILED", result.stdout)
        self.assertFalse((self.root / "bin/gh-ost").exists())

    def metadata_instrumentation(self, **env):
        self.executable(self.tools / "mysql", '''#!/usr/bin/env python3
import os, pathlib, sys
args = sys.argv[1:]
port = args[args.index('-P') + 1]
with pathlib.Path('metadata-ports').open('a') as f:
    f.write(port + '\\n')
if args[-1].startswith('SELECT COUNT(*)'):
    print('0' if port == os.environ.get('MISSING_PORT') else '1')
else:
    assert args[-1] == "UPDATE performance_schema.setup_instruments SET ENABLED='YES', TIMED='YES' WHERE NAME='wait/lock/metadata/sql/mdl'"
''')
        return self.run_shell(shell_step("enable metadata lock instrumentation", "'''"), **env)

    def test_metadata_lock_instrument_enabled_for_both_upstreams(self):
        result = self.metadata_instrumentation()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "metadata-ports").read_text().splitlines(), ["3306", "3306", "3307", "3307"])
        self.assertLess(PIPELINE.index('sh label: "wait mysql ready"'),
                        PIPELINE.index('sh label: "enable metadata lock instrumentation"'))

    def test_missing_metadata_lock_instrument_fails_closed(self):
        result = self.metadata_instrumentation(MISSING_PORT="3306")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unavailable on port 3306", result.stderr)

    def readiness(self, **env):
        result = self.run_shell(shell_step("wait mysql ready", "'''"), **env)
        counts = json.loads((self.root / "attempts.json").read_text())
        return result, counts

    def test_ready_immediately(self):
        result, counts = self.readiness()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(counts, {"3306": 1, "3307": 1, "3308": 1})
        self.assertFalse((self.root / "sleeps").exists())

    def test_retry_then_success(self):
        result, counts = self.readiness(FAIL_UNTIL="2")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(counts, {"3306": 3, "3307": 3, "3308": 3})
        self.assertEqual((self.root / "sleeps").read_text().splitlines(), ["2"] * 6)

    def test_timeout_names_failed_port_and_stops(self):
        result, counts = self.readiness(FAIL_PORT="3307")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(counts, {"3306": 1, "3307": 90})
        self.assertIn("port 3307 is not ready after 90 attempts", result.stderr)
        self.assertEqual(len((self.root / "sleeps").read_text().splitlines()), 89)

    def test_readiness_precedes_tls_copy(self):
        self.assertLess(PIPELINE.index('sh label: "wait mysql ready"'),
                        PIPELINE.index('sh label: "copy mysql certs"'))

    def prepare_cache(self, missing=None):
        for name in self.binaries:
            if name != missing:
                self.executable(self.root / "bin" / name)
        make = '#!/bin/sh\ntouch rebuilt\n'
        for name in self.binaries:
            make += f'mkdir -p "$(dirname bin/{name})"; touch bin/{name}; chmod +x bin/{name}\n'
        make += 'mkdir -p dm/tests/bin; touch dm/tests/bin/tool\n'
        self.executable(self.tools / "make", make)
        return self.run_shell(shell_step("prepare"))

    def test_complete_binary_cache_reused(self):
        result = self.prepare_cache()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / "rebuilt").exists())

    def test_missing_syncer_binary_rebuilds(self):
        result = self.prepare_cache("dm-syncer.test")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.root / "rebuilt").exists())

    def test_non_executable_cached_binary_rebuilds(self):
        result = self.prepare_cache()
        self.assertEqual(result.returncode, 0, result.stderr)
        (self.root / "bin/dm-worker.test").chmod(0o600)
        result = self.run_shell(shell_step("prepare"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.root / "rebuilt").exists())

    def test_missing_log_directory_is_safe(self):
        result = self.run_shell(shell_step("collect logs").replace('/tmp/dm_test', str(self.root / 'logs')))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / "log-G00.tar.gz").exists())

    def test_empty_log_directory_is_safe(self):
        logs = self.root / "logs"
        logs.mkdir()
        result = self.run_shell(shell_step("collect logs").replace('/tmp/dm_test', str(logs)))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / "log-G00.tar.gz").exists())

    def test_log_archive_handles_spaces(self):
        logs = self.root / "logs"
        logs.mkdir()
        (logs / "worker log.log").write_text("test log\n")
        result = self.run_shell(shell_step("collect logs").replace('/tmp/dm_test', str(logs)))
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.run_shell("tar -tzf log-G00.tar.gz")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("worker log.log", result.stdout)


if __name__ == "__main__":
    unittest.main()
