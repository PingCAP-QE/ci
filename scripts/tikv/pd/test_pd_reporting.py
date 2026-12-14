"""Offline tests of actual PD adapter/collector/event code; no real services."""
import copy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import report
import test_results as results

HERE = Path(__file__).resolve().parent
XML = '''<testsuites><testsuite name="github.com/tikv/pd/tests/api"><testcase classname="github.com/tikv/pd/tests/api" name="TestSuite"><failure>--- FAIL: TestSuite (1s)
    --- FAIL: TestSuite/nested (1s)
        --- FAIL: TestSuite/nested/leaf (1s)
</failure></testcase></testsuite></testsuites>'''
PASS_XML = '<testsuites><testsuite name="github.com/tikv/pd/tests/api"><testcase classname="github.com/tikv/pd/tests/api" name="TestPass"/></testsuite></testsuites>'
SPEC = {"type": "presubmit", "job": "pull-unit-test-next-gen-2", "refs": {"org": "tikv", "repo": "pd", "base_ref": "release-nextgen-202609", "pulls": [{"number": 11798, "head_ref": "not-the-tested-branch"}]}}
ENV = {"JOB_SPEC": json.dumps(SPEC), "BUILD_ID": "2129755216084471808", "JOB_NAME": SPEC["job"], "PULL_BASE_REF": SPEC["refs"]["base_ref"], "PULL_NUMBER": "11798"}


def group(root, number="2", xml=XML, test_exit=1):
    directory = root / number
    (directory / "native").mkdir(parents=True)
    (directory / "console.log").write_text("pd-ut fixture\n")
    if xml is not None:
        (directory / "junit.xml").write_text(xml)
    value = {"id": number, "mode": "modern", "test_exit": test_exit, "log": number + "/console.log", "junit": number + "/junit.xml" if xml is not None else None, "expect_junit": True, "native_dir": number + "/native", "collection_errors": []}
    results.atomic_json(root / "manifest.json", {"version": 1, "groups": [value]})
    return value


def native(root, events, code=1, module="client", state="complete"):
    raw = ("\n".join(json.dumps(event) for event in events) + "\n").encode()
    path = root / "2/native"
    (path / (module + ".jsonl")).write_bytes(raw)
    results.atomic_json(path / (module + ".status.json"), {"version": 1, "module": module, "state": state, "test_exit": code, "bytes": len(raw), "error": None})
    return raw


def failure_events():
    # Explicit authoritative identities interleave BEFORE package summaries.
    return [{"Action": "start", "Package": "github.com/tikv/pd/client/a"}, {"Action": "start", "Package": "github.com/tikv/pd/client/b"}, {"Action": "run", "Package": "github.com/tikv/pd/client/a", "Test": "TestA"}, {"Action": "run", "Package": "github.com/tikv/pd/client/b", "Test": "TestB"}, {"Action": "fail", "Package": "github.com/tikv/pd/client/a", "Test": "TestA/leaf"}, {"Action": "fail", "Package": "github.com/tikv/pd/client/a", "Test": "TestA"}, {"Action": "fail", "Package": "github.com/tikv/pd/client/b", "Test": "TestB"}, {"Action": "fail", "Package": "github.com/tikv/pd/client/b"}, {"Action": "fail", "Package": "github.com/tikv/pd/client/a"}]


class AdapterTests(unittest.TestCase):
    def test_explicit_xml_leaves_not_propagated_parent(self):
        self.assertEqual(results.junit_records(XML.encode()), {("github.com/tikv/pd/tests/api", "TestSuite/nested/leaf", "fail")})

    def test_parallel_native_packages_have_exact_owners(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            group(root, xml=PASS_XML)
            native(root, failure_events())
            payload, status = results.analyze(root / "manifest.json")
            self.assertEqual(status["state"], "complete")
            self.assertEqual(payload, {"github.com/tikv/pd/client/a": {"new_flaky": [{"name": "TestA/leaf", "reason": "fail"}]}, "github.com/tikv/pd/client/b": {"new_flaky": [{"name": "TestB", "reason": "fail"}]}})

    def test_native_pass_skip_cached_and_no_tests_do_not_create_cases(self):
        for action in ("pass", "skip"):
            events = [{"Package": "github.com/tikv/pd/client/a", "Action": "output", "Output": "ok (cached)"}, {"Package": "github.com/tikv/pd/client/a", "Test": "TestA", "Action": action}, {"Package": "github.com/tikv/pd/client/a", "Action": "pass"}]
            raw = ("\n".join(map(json.dumps, events)) + "\n").encode()
            self.assertEqual(results.native_records(raw, {"version": 1, "state": "complete", "bytes": len(raw), "module": "client", "test_exit": 0}), set())

    def test_timeout_is_grounded_in_active_raw_test(self):
        events = [{"Package": "github.com/tikv/pd/client/a", "Action": "run", "Test": "TestTimeout"}, {"Package": "github.com/tikv/pd/client/a", "Action": "output", "Output": "panic: test timed out after 1s\n"}, {"Package": "github.com/tikv/pd/client/a", "Action": "fail"}]
        raw = ("\n".join(map(json.dumps, events)) + "\n").encode()
        self.assertEqual(results.native_records(raw, {"version": 1, "state": "complete", "bytes": len(raw), "module": "client", "test_exit": 1}), {("github.com/tikv/pd/client/a", "TestTimeout", "timeout")})

    def test_process_failure_is_not_a_fake_testcase(self):
        raw = b'{"Package":"github.com/tikv/pd/client/a","Action":"fail"}\n'
        with self.assertRaisesRegex(ValueError, "without testcase"):
            results.native_records(raw, {"version": 1, "state": "complete", "bytes": len(raw), "module": "client", "test_exit": 1})
        with self.assertRaisesRegex(ValueError, "no explicit"):
            results.junit_records(XML.replace("--- FAIL: TestSuite (1s)\n    --- FAIL: TestSuite/nested (1s)\n        --- FAIL: TestSuite/nested/leaf (1s)", "fork/exec: permission denied").encode())

    def test_missing_malformed_truncated_and_incomplete_are_not_empty_success(self):
        for issue in ("missing", "malformed", "capture-error", "truncated", "tee"):
            with self.subTest(issue=issue), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                record = group(root)
                if issue == "missing":
                    (root / "2/junit.xml").unlink()
                elif issue == "malformed":
                    (root / "2/junit.xml").write_text("<testsuites>")
                elif issue == "capture-error":
                    native(root, failure_events(), state="incomplete")
                elif issue == "truncated":
                    native(root, failure_events()[:-2])
                else:
                    record["collection_errors"] = ["tee exit 74"]
                    results.atomic_json(root / "manifest.json", {"version": 1, "groups": [record]})
                _, status = results.analyze(root / "manifest.json")
                self.assertEqual(status["state"], "incomplete")
                self.assertTrue(status["errors"])

    def test_native_running_marker_requires_retained_json(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            group(root)
            (root / "2/console.log").write_text("Running 2 packages from client\n--- FAIL: TestWrong (1s)\nFAIL github.com/tikv/pd/client/unknown\n")
            payload, status = results.analyze(root / "manifest.json")
            self.assertEqual(payload, {})
            self.assertEqual(status["state"], "incomplete")

    def test_duplicate_groups_and_path_escape_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            value = group(root)
            results.atomic_json(root / "manifest.json", {"version": 1, "groups": [value, value]})
            self.assertEqual(results.analyze(root / "manifest.json")[1]["state"], "incomplete")
            value["log"] = "../escape"
            results.atomic_json(root / "manifest.json", {"version": 1, "groups": [value]})
            self.assertIn("escapes", results.analyze(root / "manifest.json")[1]["errors"][0])

    def test_malformed_data_and_nonregular_inputs_are_visible(self):
        with self.assertRaises(ValueError): results.native_records(b'[]\n', {"version": 1, "state": "complete", "module": "client", "test_exit": 0, "bytes": 3})
        with self.assertRaises(ValueError): results.junit_records(b'<!DOCTYPE x><testsuites/>')
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            with self.assertRaises(ValueError): results.read_input(root, ".")
            (root / "target").write_text("result")
            (root / "link").symlink_to(root / "target")
            with self.assertRaises(ValueError): results.read_input(root, "link")
            results.atomic_json(root / "manifest.json", [])
            with self.assertRaises(ValueError): results.analyze(root / "manifest.json")

    @unittest.skipUnless(os.getenv("PD_REPORT_EVIDENCE"), "set PD_REPORT_EVIDENCE to saved real-log artifact root")
    def test_original_seven_logs_source_derived_xml_match_manual_18_oracle(self):
        evidence = Path(os.environ["PD_REPORT_EVIDENCE"])
        prior = evidence / "implementation/developer-evidence/probe-v1"
        oracle = json.loads((prior / "oracle.json").read_text())
        provenance = json.loads((prior / "fixture-provenance.json").read_text())
        total = 0
        for item in provenance:
            with self.subTest(build=item["build"]), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                group(root, xml=Path(item["xml_path"]).read_text())
                # Originals are read, never rewritten or converted into fake package summaries.
                (root / "2/console.log").write_text(Path(item["log_path"]).read_text())
                # Saved master has passing native modules but no retained JSON;
                # validate pd-ut source-derived fixture independently, not claim full old-job coverage.
                actual = results.junit_records((root / "2/junit.xml").read_bytes())
                expected = {(pkg, name, "fail") for pkg, names in oracle["builds"][item["build"]].items() for name in names}
                self.assertEqual(actual, expected)
                total += len(actual)
        self.assertEqual(total, 18)


class Receiver(BaseHTTPRequestHandler):
    def do_POST(self):
        self.server.events.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self.send_response(self.server.reply)
        self.end_headers()
    def log_message(self, *args):
        pass


class EventTests(unittest.TestCase):
    def test_base_branch_build_url_and_batch_scope(self):
        value = report.metadata(ENV)
        self.assertEqual(value["branch"], "release-nextgen-202609")
        self.assertEqual(value["buildurl"], "https://prow.tidb.net/view/gs/prow-tidb-logs/pr-logs/pull/tikv_pd/11798/pull-unit-test-next-gen-2/2129755216084471808")
        for issue in ("batch", "feature", "conflict"):
            env, spec = dict(ENV), copy.deepcopy(SPEC)
            if issue == "batch": spec["refs"]["pulls"] *= 2
            if issue == "feature": spec["refs"]["base_ref"] = "feature/tidb-zero-x"
            if issue == "conflict": env["PULL_BASE_REF"] = "master"
            env["JOB_SPEC"] = json.dumps(spec)
            with self.assertRaises(ValueError): report.metadata(env)

    def test_actual_adapter_to_one_loopback_event_and_http_failure(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Receiver)
        server.events = []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for reply in (202, 302, 401, 500):
                server.reply = reply
                before = len(server.events)
                with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ, ENV):
                    root = Path(temporary)
                    group(root)
                    code = report.finish(root, 7, endpoint="http://127.0.0.1:%d/events" % server.server_port)
                    self.assertEqual(code, 0 if reply == 202 else 2)
                    self.assertEqual(len(server.events) - before, 1)
                    self.assertEqual(server.events[-1]["data"], {"github.com/tikv/pd/tests/api": {"new_flaky": [{"name": "TestSuite/nested/leaf", "reason": "fail"}]}})
                    self.assertEqual(json.loads((root / "report-status.json").read_text())["test_exit"], 7)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_sender_timeout_is_unknown_not_retried(self):
        with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ, ENV):
            root = Path(temporary)
            group(root)
            with patch.object(report.subprocess, "run", side_effect=subprocess.TimeoutExpired("curl", 12)) as run:
                self.assertEqual(report.finish(root, 7), 2)
            run.assert_called_once()
            state = json.loads((root / "report-status.json").read_text())
            self.assertEqual(state["delivery"], {"state": "failed_or_delivery_unknown", "attempts": 1})
            self.assertEqual(state["test_exit"], 7)

    def test_incomplete_never_sends_and_event_only_generates_wire_body(self):
        with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ, ENV):
            root = Path(temporary)
            group(root)
            self.assertEqual(report.finish(root, 1, event_only=True), 0)
            self.assertTrue((root / "test-case-run-report.event.json").exists())
            (root / "2/junit.xml").unlink()
            with patch.object(report, "send", side_effect=AssertionError("must not POST")):
                self.assertEqual(report.finish(root, 1), 2)


class CollectorTests(unittest.TestCase):
    def run_collector(self, root, plan, modern=False, code=7, extra=None, interrupt=None, runner=2, tee_fails=False):
        (root / "bin").mkdir()
        (root / "scripts").mkdir()
        (root / "artifacts").mkdir()
        if modern:
            (root / "scripts/ci-test-groups.json").write_text('{"layouts":{"nextgen":[1,2,3]}}')
        fake = root / "bin/make"
        fake.write_text("#!" + sys.executable + "\n" + '''import json,os,pathlib,sys,time
root=pathlib.Path.cwd()
group=next(a.split('=',1)[1] for a in sys.argv[1:] if a.startswith('JOB_INDEX='))
plan=json.loads(os.environ['MAKE_PLAN'])[group]
with (root/'called').open('a') as out: out.write(group+'\\n')
with (root/'capture-env').open('a') as out: out.write(str(bool(os.getenv('PD_NATIVE_JSON_DIR')))+'\\n')
with (root/'argv').open('a') as out: out.write(json.dumps(sys.argv[1:])+'\\n')
if plan.get('sleep'): time.sleep(plan['sleep'])
if 'xml' in plan: (root/'junitfile').write_text(plan['xml'])
print('fake make '+group, flush=True)
raise SystemExit(plan.get('exit',0))
''')
        fake.chmod(0o700)
        if tee_fails:
            tee = root / "bin/tee"
            tee.write_text("#!/bin/bash\nwhile IFS= read -r line; do :; done\nexit 74\n")
            tee.chmod(0o700)
        env = dict(os.environ, **ENV)
        spec = copy.deepcopy(SPEC)
        spec["job"] = "pull-unit-test-next-gen-" + str(runner)
        env.update(JOB_SPEC=json.dumps(spec), JOB_NAME=spec["job"])
        env.update(PATH=str(root / "bin") + os.pathsep + os.environ["PATH"], ARTIFACTS=str(root / "artifacts"), MAKE_PLAN=json.dumps(plan), PD_REPORT_EVENT_ONLY="1")
        env.update(extra or {})
        process = subprocess.Popen(["bash", str(HERE / "run-unit-tests-with-report.sh"), str(runner)], cwd=root, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        timer = None
        if interrupt:
            timer = threading.Timer(0.3, lambda: process.send_signal(interrupt))
            timer.start()
        stdout, stderr = process.communicate(timeout=15)
        if timer: timer.join()
        self.assertEqual(process.returncode, code, (stdout, stderr))
        directory = next((root / "artifacts").glob("pd-test-report.*"))
        return directory, stdout, stderr

    def test_legacy_multi_group_failfast_snapshots_and_actual_parser(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            directory, _, _ = self.run_collector(root, {"4": {"xml": PASS_XML}, "5": {"xml": XML, "exit": 7}, "6": {} })
            self.assertEqual((root / "called").read_text().splitlines(), ["4", "5"])
            self.assertTrue((directory / "4/junit.xml").exists())
            self.assertTrue((directory / "5/junit.xml").exists())
            self.assertEqual(json.loads((directory / "report-status.json").read_text())["delivery"]["state"], "event_only")

    def test_stale_junit_removed_on_later_compile_failure(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            directory, _, warning = self.run_collector(root, {"4": {"xml": PASS_XML}, "5": {"exit": 7}})
            self.assertFalse((directory / "5/junit.xml").exists())
            self.assertIn("WARNING", warning)
            self.assertEqual(json.loads((directory / "report-status.json").read_text())["parse"]["state"], "incomplete")

    def test_exact_modern_test_exits_survive_reporting_failures(self):
        for code in (0, 1, 2, 7, 130, 143):
            with self.subTest(code=code), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                directory, _, _ = self.run_collector(root, {"2": {"exit": code}}, modern=True, code=code)
                self.assertEqual(json.loads((directory / "report-status.json").read_text())["test_exit"], code)

    def test_tee_failure_is_visible_without_changing_test_exit(self):
        for code in (0, 7):
            with self.subTest(code=code), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                directory, _, _ = self.run_collector(root, {"2": {"exit": code, "xml": XML}}, modern=True, code=code, tee_fails=True)
                manifest = json.loads((directory / "manifest.json").read_text())
                self.assertEqual(manifest["groups"][0]["collection_errors"], ["tee exit 74"])
                self.assertEqual(json.loads((directory / "report-status.json").read_text())["test_exit"], code)

    def test_all_three_modern_commands_keep_layout_flags_and_indices(self):
        for runner in (1, 2, 3):
            with self.subTest(runner=runner), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                self.run_collector(root, {str(runner): {"exit": 7}}, modern=True, runner=runner)
                self.assertEqual(json.loads((root / "argv").read_text()), ["ci-test-job", "JOB_INDEX=" + str(runner), "JOB_COUNT=3", "JOB_LAYOUT=nextgen"])

    def test_legacy_runner_one_and_three_keep_original_ranges(self):
        for runner, groups in ((1, (1, 2, 3)), (3, (7, 8, 9, 10))):
            with self.subTest(runner=runner), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                plan = {str(group): {"xml": PASS_XML, "exit": 7 if group == groups[-1] else 0} for group in groups}
                self.run_collector(root, plan, runner=runner)
                self.assertEqual((root / "called").read_text().splitlines(), [str(group) for group in groups])
                for args in (json.loads(line) for line in (root / "argv").read_text().splitlines()):
                    self.assertNotIn("JOB_COUNT=3", args)

    def test_feature_and_batch_skip_capture_but_preserve_test_execution(self):
        for kind in ("feature", "batch"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as temporary:
                spec, root = copy.deepcopy(SPEC), Path(temporary)
                extra = {}
                if kind == "feature":
                    spec["refs"]["base_ref"] = "feature/tidb-zero-x"
                    extra["PULL_BASE_REF"] = spec["refs"]["base_ref"]
                else:
                    spec["refs"]["pulls"] *= 2
                extra["JOB_SPEC"] = json.dumps(spec)
                directory, _, warning = self.run_collector(root, {"2": {"exit": 7}}, modern=True, extra=extra)
                self.assertEqual((root / "capture-env").read_text().strip(), "False")
                self.assertEqual(json.loads((directory / "scope-status.json").read_text())["state"], "skipped_incomplete")
                self.assertIn("WARNING", warning)

    def test_catchable_signal_leaves_group_incomplete_and_original_status(self):
        for sig, code in ((signal.SIGTERM, 143), (signal.SIGINT, 130)):
            with self.subTest(sig=sig), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                directory, _, _ = self.run_collector(root, {"2": {"sleep": 0.8}}, modern=True, code=code, interrupt=sig)
                manifest = json.loads((directory / "manifest.json").read_text())
                self.assertIsNone(manifest["groups"][0]["test_exit"])


if __name__ == "__main__":
    unittest.main()
