#!/usr/bin/env python3
"""Offline contract checks for the optional DM MySQL 8.4 staging job (needs yq v4)."""

import json
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
JOB = "pingcap/tiflow/staging/pull_dm_integration_test_mysql84"
CONTEXT = "pull-dm-integration-test-mysql84"


def check(condition, message):
    # Unlike assert, these checks also run under python -O.
    if not condition:
        raise ValueError(message)


def yaml(path):
    try:
        output = subprocess.check_output(
            ["yq", "-o=json", "explode(.)", str(path)], text=True,
            stderr=subprocess.PIPE,
        )
    except FileNotFoundError as error:
        raise ValueError("mikefarah/yq v4 is required; put yq on PATH") from error
    except subprocess.CalledProcessError as error:
        raise ValueError(f"cannot parse {path}: {error.stderr.strip()}") from error
    try:
        return json.loads(output)
    except json.JSONDecodeError as error:
        raise ValueError(f"invalid JSON from yq for {path}; use mikefarah/yq v4") from error


def validate(root=ROOT):
    job_dir = root / "jenkins/jobs" / JOB
    base_dir = root / "jenkins/jobs/pingcap/tiflow/latest/pull_dm_integration_test"
    jobs = yaml(root / "prow-jobs/pingcap/tiflow/latest-presubmits.yaml")["presubmits"]["pingcap/tiflow"]
    matches = [job for job in jobs if job["name"] == JOB]
    check(len(matches) == 1, f"expected exactly one {JOB}, found {len(matches)}")
    trial = matches[0]
    for field, expected in {
        "context": CONTEXT,
        "optional": True,
        "always_run": False,
        "run_before_merge": False,
        "branches": ["^master$"],
        "agent": "jenkins",
        "rerun_command": f"/test {CONTEXT}",
    }.items():
        actual = trial.get(field)
        check(type(actual) is type(expected) and actual == expected,
              f"{JOB}: {field}: expected {expected!r}, got {actual!r}")
    check(not trial.get("skip_report", False), "skip_report must be false: keep failures visible")
    check("run_if_changed" not in trial and "skip_if_only_changed" not in trial,
          "manual-only trial must not have file-change triggers")
    check(trial.get("labels", {}).get("master") == "0", "trial must route to Jenkins master 0")
    for command, expected in [
        (f"/test {CONTEXT}", True),
        (f"/test {CONTEXT}\n", True),
        ("/test all", False),
        ("/test pull-dm-integration-test", False),
        (f"/test {CONTEXT}-other", False),
    ]:
        check(bool(re.search(trial["trigger"], command)) == expected,
              f"trigger must {'match' if expected else 'reject'} {command!r}")
    check(sum(job.get("context") == CONTEXT for job in jobs) == 1,
          f"status context {CONTEXT} must be unique")
    required = [job for job in jobs if job["name"] == "pingcap/tiflow/pull_dm_integration_test"]
    check(len(required) == 1, "expected exactly one existing required DM integration job")
    check(not required[0].get("optional", False) and required[0].get("run_before_merge"),
          "existing DM integration job must remain required and run before merge")

    dsl = (job_dir / "dsl.groovy").read_text()
    pipeline = (job_dir / "Jenkinsfile").read_text()
    for text, content, description in [
        (f"pipelineJob('{JOB}')", dsl, "DSL job name"),
        (f"jenkins/jobs/{JOB}/Jenkinsfile", dsl, "DSL script path"),
        (f"jenkins/jobs/{JOB}/pod.yaml", pipeline, "pipeline pod template"),
        ("'dm-integration-test-mysql84'", pipeline, "isolated binary cache key"),
        ("VERSION_WITH_UPDATE()", pipeline, "MySQL update-release logging"),
        ('make dm_integration_test_in_group GROUP="${TEST_GROUP}"', pipeline, "DM group command"),
    ]:
        check(text in content, f"missing {description}: {text}")
    check('matrixCache.' not in pipeline, "manual trials must run every group without passed-stage caching")
    check('parallelsAlwaysFailFast()' not in pipeline, "one failure must not cancel sibling test groups")
    groups = re.findall(r"'(G\d\d|TLS_GROUP)'", pipeline)
    check(groups == [f"G{i:02d}" for i in range(12)] + ["TLS_GROUP"],
          f"expected G00–G11 and TLS_GROUP exactly once, got {groups!r}")

    pod = yaml(job_dir / "pod.yaml")
    baseline = yaml(base_dir / "pod.yaml")
    containers = {c["name"]: c for c in pod["spec"]["containers"]}
    original = {c["name"]: c for c in baseline["spec"]["containers"]}
    check(containers.keys() == original.keys(), "trial must retain the baseline container names")
    for name in original.keys() - {"mysql2"}:
        check(containers[name] == original[name], f"unexpected change to baseline container {name}")
    mysql2 = containers["mysql2"]
    expected_image = (
        "docker.io/library/mysql:8.4.13.1@sha256:"
        "8c233bad33d520a7aae1c1e619c3a9775f4a1ba2d463d692fada04ec7f40be00"
    )
    check(mysql2["image"] == expected_image, f"mysql2 must use pinned image {expected_image}")
    check(original["mysql2"]["image"] == "docker.io/library/mysql:8.0.21",
          "existing required mysql2 image must remain MySQL 8.0.21")
    check(mysql2["env"] == original["mysql2"]["env"], "mysql2 environment must match the baseline")
    check("--ssl=ON" not in mysql2["args"], "MySQL 8.4 removed --ssl; use --tls-version")
    check(not any(arg.startswith("--default-authentication-plugin") for arg in mysql2["args"]),
          "MySQL 8.4 removed --default-authentication-plugin")
    for arg in ["--log-bin", "--binlog-format=ROW", "--gtid-mode=ON",
                "--enforce-gtid-consistency=ON", "--tls-version=TLSv1.2,TLSv1.3",
                "--mysql-native-password=ON", "--authentication-policy=*:mysql_native_password,,"]:
        check(arg in mysql2["args"], f"mysql2 is missing required argument {arg}")
    for container in pod["spec"]["containers"] + pod["spec"]["initContainers"]:
        resources = container["resources"]
        check(resources["requests"] == resources["limits"],
              f"{container['name']}: resource requests must equal limits")


if __name__ == "__main__":
    try:
        validate()
    except (ValueError, KeyError, OSError) as error:
        sys.exit(f"DM MySQL 8.4 staging job: {error}")
    print("DM MySQL 8.4 staging job: all offline contract checks passed")
