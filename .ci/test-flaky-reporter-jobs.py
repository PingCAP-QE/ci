#!/usr/bin/env python3
"""Check all flaky reporter profiles and exercise CSE privacy with offline stubs."""

import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
CONFIG = os.environ.get(
    "PROW_FLAKY_REPORTER_CONFIG", str(ROOT / "prow-jobs/pingcap-qe/ci/periodics.yaml")
)
JOBS = json.loads(subprocess.check_output(
    ["yq", "-o=json", "explode(.)", CONFIG], text=True
))["periodics"]
BRANCHES = [
    ("", "master", ""),
    ("-v85", "release-8.5", ",affects-8.5"),
    ("-ng2609", "release-nextgen-202609", ",affects-26.9"),
    ("-ng2603", "release-nextgen-202603", ",affects-26.3"),
    ("-ng2510", "release-nextgen-20251011", ",affects-25.10"),
]
# Profile: job suffix, repository, branches, UTC crons, base issue labels.
PROFILES = [
    ("tidb", "pingcap/tidb", BRANCHES,
     ["5 0", "15 0", "25 0", "35 0", "45 0"], "component/test,flaky-test,type/enhancement"),
    ("pd", "tikv/pd", BRANCHES,
     ["10 0", "20 0", "30 0", "40 0", "50 0"], "flaky-test,type/enhancement"),
    ("cse", None, [("", "cloud-engine", ""), *BRANCHES[2:]],
     ["55 0", "5 1", "15 1", "25 1"], "component/test,flaky-test,type/enhancement"),
]
MAIL_VARS = ["PARAM_EMAIL_TO", "PARAM_EMAIL_CC", "SMTP_SECURE", "SMTP_HOST",
             "SMTP_PORT", "SMTP_USER", "SMTP_PASS"]
MARKER = "SYNTHETIC_PRIVATE_CASE_DO_NOT_PUBLISH"
PREFIX = "periodic-reporter-flaky-tests-"


def job(repo, suffix):
    matches = [j for j in JOBS if j["name"] == PREFIX + repo + suffix]
    assert len(matches) == 1, (repo, suffix, "missing or duplicate job")
    return matches[0]


def env(container):
    values = {item["name"]: {k: v for k, v in item.items() if k != "name"}
              for item in container["env"]}
    assert len(values) == len(container["env"]), "duplicate environment variable"
    return values


def flag(args, name):
    values = [args[i + 1] for i, arg in enumerate(args) if arg == name]
    values += [arg.split("=", 1)[1] for arg in args if arg.startswith(name + "=")]
    assert len(values) == 1, (name, "missing or duplicate option")
    return values[0]


def check_download_timeout(container, values):
    """Exercise stalled cache processes with real GNU timeout and scaled timers."""
    timeout = shutil.which("timeout") or shutil.which("gtimeout")
    assert timeout, "GNU timeout is required for stalled-download tests"
    for failures, ignore_term in [(1, False), (3, False), (1, True)]:
        with tempfile.TemporaryDirectory(prefix="flaky-timeout-test-") as directory:
            work = Path(directory)
            for name, body in {
                "date": "print('2026-12-08')",
                "sleep": "pass",  # Skip retry delays; production arguments are checked below.
                "timeout": f"""import os, sys
assert sys.argv[1:4] == ['--kill-after=5s', '60s', 'deno'], sys.argv
os.execv({timeout!r}, [{timeout!r}, '--kill-after=0.1s', '0.2s'] + sys.argv[3:])
""",
                "deno": """import json, os, pathlib, signal, sys, time
calls = pathlib.Path(os.environ['STUB_CALLS'])
with calls.open('a') as out:
    out.write(json.dumps(sys.argv[1:]) + '\\n')
if sys.argv[1] == 'cache':
    attempts = sum(json.loads(line)[0] == 'cache' for line in calls.read_text().splitlines())
    if attempts <= int(os.environ['STUB_FAILURES']):
        if os.environ['STUB_IGNORE_TERM'] == 'True':
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
        time.sleep(30)
else:
    assert sys.argv[1] == 'run', sys.argv
""",
            }.items():
                executable = work / name
                executable.write_text("#!/usr/bin/env python3\n" + body + "\n")
                executable.chmod(0o755)
            calls_file = work / "calls.jsonl"
            runtime_env = {name: item.get("value", "synthetic-secret")
                           for name, item in values.items()}
            runtime_env.update(PATH=str(work) + os.pathsep + os.environ["PATH"],
                               STUB_CALLS=str(calls_file), STUB_FAILURES=str(failures),
                               STUB_IGNORE_TERM=str(ignore_term))
            process = subprocess.Popen(container["command"] + [container["args"][0]],
                                       cwd=work, env=runtime_env, text=True,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                       start_new_session=True)
            try:
                stdout, stderr = process.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.communicate()
                raise AssertionError("stalled dependency prevented retries/report completion")
            context = (failures, ignore_term, stdout, stderr)
            calls = [json.loads(line) for line in calls_file.read_text().splitlines()]
            assert process.returncode == (1 if failures == 3 else 0), context
            assert sum(args[0] == "cache" for args in calls) == min(failures + 1, 3), context
            assert sum(args[0] == "run" for args in calls) == (0 if failures == 3 else 1), context


def check_download_retry(container, values, branch, repository):
    scenarios = [
        (0, 0, 1),  # First download succeeds.
        (1, 0, 2),  # Recover on the second attempt.
        (2, 0, 3),  # Recover on the last attempt.
        (3, 0, 3),  # Exhaust downloads without running the reporter.
        (0, 19, 1),  # Never retry reporter side effects.
    ]
    for failures, report_exit, attempts in scenarios:
        with tempfile.TemporaryDirectory(prefix="flaky-retry-test-") as directory:
            work = Path(directory)
            for name, body in {
                "date": "import sys; print('2026-12-06' if '-d' in sys.argv else '2026-12-07')",
                "sleep": "import os, pathlib, sys; pathlib.Path(os.environ['STUB_SLEEP']).open('a').write(sys.argv[1] + '\\n')",
                "timeout": """import os, sys
assert sys.argv[1:4] == ['--kill-after=5s', '60s', 'deno'], sys.argv
os.execvp(sys.argv[3], sys.argv[3:])
""",
                "deno": """import json, os, pathlib, sys
calls = pathlib.Path(os.environ['STUB_CALLS'])
with calls.open('a') as out:
    out.write(json.dumps(sys.argv[1:]) + '\\n')
if sys.argv[1] == 'cache':
    attempts = sum(json.loads(line)[0] == 'cache' for line in calls.read_text().splitlines())
    sys.exit(1 if attempts <= int(os.environ['STUB_FAILURES']) else 0)
assert sys.argv[1] == 'run', sys.argv
sys.exit(int(os.environ['STUB_REPORT_EXIT']))
""",
            }.items():
                executable = work / name
                executable.write_text("#!/usr/bin/env python3\n" + body + "\n")
                executable.chmod(0o755)
            calls_file, sleep_file = work / "calls.jsonl", work / "sleep.txt"
            runtime_env = {name: item.get("value", "synthetic-secret")
                           for name, item in values.items()}
            runtime_env.update(PATH=str(work) + os.pathsep + os.environ["PATH"],
                               STUB_CALLS=str(calls_file), STUB_SLEEP=str(sleep_file),
                               STUB_FAILURES=str(failures), STUB_REPORT_EXIT=str(report_exit))
            result = subprocess.run(container["command"] + [container["args"][0]],
                                    cwd=work, env=runtime_env, text=True, capture_output=True)
            context = (repository, branch, failures, report_exit, result.stdout, result.stderr)
            assert result.returncode == (1 if failures == 3 else report_exit), context
            calls = [json.loads(line) for line in calls_file.read_text().splitlines()]
            downloads = [args for args in calls if args[0] == "cache"]
            reports = [args for args in calls if args[0] == "run"]
            assert len(downloads) == attempts, context
            assert calls[:attempts] == downloads, context
            assert all(args == ["cache", "--no-check",
                                "https://cdn.jsdelivr.net/gh/PingCAP-QE/ci@ec06e7e19dfd54ca5c725db805589acb74b07026/tools/reporters/ci/flaky-tests/prow.ts"]
                       for args in downloads), context
            assert len(reports) == (0 if failures == 3 else 1), context
            sleeps = sleep_file.read_text().splitlines() if sleep_file.exists() else []
            assert sleeps == ["5"] * (attempts - 1), context
            if reports:
                args = reports[0]
                for permission in ("--cached-only", "--allow-env", "--allow-net", "--allow-write"):
                    assert permission in args, context
                assert downloads[0][-1] in args, context
                assert "--repo" not in args and runtime_env["PARAM_REPO"] == repository, context
                assert flag(args, "--branch") == branch, context
                assert flag(args, "--from") == "2026-12-06", context
                assert flag(args, "--to") == "2026-12-07", context
                assert flag(args, "--threshold-ms") == values["PARAM_CASE_THRESHOLD_MS"]["value"], context
                assert flag(args, "--db-url") == runtime_env["PARAM_DSN"], context
                assert {arg for arg in args if arg in {
                    "--issue-create", "--issue-comment", "--issue-reopen"
                }} == set(values["PARAM_ISSUE_OPS_OPTIONS"]["value"].split()), context
                assert flag(args, "--issue-labels") == values["PARAM_ISSUE_LABELS"]["value"], context
                assert flag(args, "--email-to") == runtime_env["PARAM_EMAIL_TO"], context
                assert flag(args, "--email-cc") == runtime_env["PARAM_EMAIL_CC"], context
                assert flag(args, "--email-from") == runtime_env["SMTP_USER"], context
                assert flag(args, "--email-subject") == (
                    f"Flaky Tests Report of {repository} repository (branch: {branch}) "
                    "between 2026-12-06 and 2026-12-07"
                ), context


assert {j["name"] for j in JOBS if j["name"].startswith(PREFIX)} == {
    PREFIX + repo + suffix for repo, _, branches, _, _ in PROFILES for suffix, _, _ in branches
}, "unexpected reporter branch scope"
tidb_base = job("tidb", "")["spec"]["containers"][0]
shared_env = env(tidb_base)
check_download_timeout(tidb_base, shared_env)
for repo, repository, branches, crons, labels in PROFILES:
    base = job(repo, "")["spec"]["containers"][0]
    assert len(branches) == len(crons)
    for (suffix, branch, affects), cron in zip(branches, crons):
        reporter = job(repo, suffix)
        container = reporter["spec"]["containers"][0]
        values = env(container)
        assert reporter["cluster"] == "tke-pingcap-cicd" and reporter["decorate"]
        assert reporter["cron"] == cron + " * * *"
        assert reporter["spec"]["activeDeadlineSeconds"] == 300
        assert len(reporter["spec"]["containers"]) == 1
        assert {k: v for k, v in container.items() if k != "env"} == {
            k: v for k, v in base.items() if k != "env"
        }, (repo, branch, "runner differs across branches")
        assert container["image"] == tidb_base["image"]
        assert values["PARAM_BRANCH"]["value"] == branch
        operations = ["--issue-create", "--issue-comment"] + (["--issue-reopen"] if not suffix else [])
        assert sorted(values["PARAM_ISSUE_OPS_OPTIONS"]["value"].split()) == sorted(operations)
        assert sorted(values["PARAM_ISSUE_LABELS"]["value"].split(",")) == sorted((labels + affects).split(","))
        for name in MAIL_VARS:
            assert values[name] == shared_env[name], (repo, branch, name, "shared settings differ")
        assert values["PARAM_DSN"] == shared_env["PARAM_DSN"]
        assert reporter["spec"]["serviceAccountName"] == "prow-flaky-" + repo
        assert reporter["spec"]["automountServiceAccountToken"] is True
        assert values["TOKEN_BROKER_URL"]["valueFrom"]["configMapKeyRef"] == {
            "name": "flaky-reporter-broker", "key": "url"}
        assert "github-token" not in json.dumps(reporter) and "GITHUB_TOKEN" not in values
        script = container["args"][0]
        assert "--allow-read=/var/run/secrets/kubernetes.io/serviceaccount/token " in script
        assert "/flaky-tests/prow.ts" in script
        subprocess.run(["bash", "-n"], input=script, text=True, check=True)
        if repo != "cse":
            assert values["PARAM_REPO"]["value"] == repository
            assert values["PARAM_CASE_THRESHOLD_MS"]["value"] == "100000"
            assert values["ISSUE_MUTATION_LIMIT"]["value"] == "10000"
            tidb_container = job("tidb", suffix)["spec"]["containers"][0]
            assert {k: v for k, v in container.items() if k != "env"} == {
                k: v for k, v in tidb_container.items() if k != "env"
            }, "PD must reuse the TiDB runner"
            excluded = {"PARAM_REPO", "PARAM_ISSUE_LABELS"}
            assert {k: v for k, v in values.items() if k not in excluded} == {
                k: v for k, v in env(tidb_container).items() if k not in excluded
            }, "PD/TiDB environment mismatch"
            check_download_retry(container, values, branch, repository)
            continue
        assert values["CSE_ID"] == {"value": "492109999"}
        assert values["PARAM_REPO"]["valueFrom"]["secretKeyRef"] == {
            "name": "flaky-cse-repository", "key": "repository"}
        assert reporter["hidden"] and reporter["max_concurrency"] == 1
        assert ">/tmp/cse-flaky-reporter.log 2>&1" in script
        assert "--html /tmp/cse-flaky-report.html" in script
        for exit_code in (0, 19):
            with tempfile.TemporaryDirectory(prefix="cse-flaky-test-", dir="/tmp") as directory:
                work = Path(directory)
                for name, body in {
                    "date": "import sys; print('2026-11-18' if '-d' in sys.argv else '2026-11-19')",
                    "deno": """import json, os, pathlib, sys
assert sys.argv[1] == 'run'
assert os.environ['PARAM_REPO'] == 'example/renamed-private-repo'
args = sys.argv[1:]
pathlib.Path(os.environ['STUB_ARGS']).write_text(json.dumps(args))
pathlib.Path(args[args.index('--html') + 1]).write_text(os.environ['MARKER'])
print(os.environ['MARKER'])
print(os.environ['MARKER'], file=sys.stderr)
sys.exit(int(os.environ['STUB_EXIT']))
""",
                }.items():
                    executable = work / name
                    executable.write_text("#!/usr/bin/env python3\n" + body + "\n")
                    executable.chmod(0o755)
                runtime_env = {name: item.get("value", "synthetic-secret")
                               for name, item in values.items()}
                runtime_env.update(PATH=str(work) + os.pathsep + os.environ["PATH"],
                                   STUB_ARGS=str(work / "args.json"), STUB_EXIT=str(exit_code),
                                   PARAM_REPO="example/renamed-private-repo",
                                   MARKER=MARKER, PARAM_DSN="synthetic-dsn", PARAM_EMAIL_TO="to@example.invalid",
                                   PARAM_EMAIL_CC="cc@example.invalid", SMTP_USER="from@example.invalid")
                private_log, private_html = work / "reporter.log", work / "report.html"
                script_under_test = script.replace("/tmp/cse-flaky-reporter.log", str(private_log)).replace(
                    "/tmp/cse-flaky-report.html", str(private_html)
                )
                result = subprocess.run(container["command"] + [script_under_test],
                                        env=runtime_env, text=True, capture_output=True)
                assert result.returncode == (0 if exit_code == 0 else 1), result.stderr
                assert MARKER not in result.stdout + result.stderr, "private output leaked"
                assert private_log.read_text().count(MARKER) == 2
                assert private_html.read_text() == MARKER
                args = json.loads((work / "args.json").read_text())
                assert "--allow-write=/tmp" in args
                assert "--repo" not in args
                assert flag(args, "--branch") == branch
                assert flag(args, "--db-url") == "synthetic-dsn"
                assert flag(args, "--issue-labels") == values["PARAM_ISSUE_LABELS"]["value"]
                assert flag(args, "--html") == str(private_html)
                assert flag(args, "--email-to") == "to@example.invalid"
                assert flag(args, "--email-cc") == "cc@example.invalid"
                assert flag(args, "--email-from") == "from@example.invalid"
                assert branch in flag(args, "--email-subject")
                assert flag(args, "--from") == "2026-11-18" and flag(args, "--to") == "2026-11-19"
                assert flag(args, "--issue-mutation-limit") == "10000"
                assert {arg for arg in args if arg in {
                    "--issue-create", "--issue-comment", "--issue-reopen"
                }} == set(operations)
    print(f"PASS: {repo}: branch scope, runner, policy, and shared settings")
print("PASS: all 14 reporters; 50 TiDB/PD retry scenarios; 3 stalled-download scenarios; all 8 CSE success/failure runs keep private output pod-local")
