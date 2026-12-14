#!/usr/bin/env python3
"""Per-invocation PD artifacts and one best-effort Jenkins-compatible event.

Uses the currently deployed internal unsigned transport. Future authenticated
receivers need a separately approved trusted producer, NOT a key in PR code.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import urlparse

from test_results import analyze, atomic_json

ENDPOINT = "http://cloudevents-server.cs.svc/events"
JOB = re.compile(r"pull-unit-test-next-gen-[123]")
BRANCH = re.compile(r"master|release-nextgen-(?:\d+|\d+\.\d+\.\d+-\d{8})")


def metadata(environment):
    spec = json.loads(environment["JOB_SPEC"])
    if not isinstance(spec, dict) or not isinstance(spec.get("refs"), dict):
        raise ValueError("invalid Prow metadata")
    refs = spec["refs"]
    if spec.get("type") != "presubmit" or len(refs.get("pulls", [])) != 1:
        raise ValueError("unsupported batch/non-presubmit identity")
    if (refs.get("org"), refs.get("repo")) != ("tikv", "pd"):
        raise ValueError("unexpected tested repository")
    branch, job = refs["base_ref"], spec["job"]
    if not BRANCH.fullmatch(branch) or len(branch) > 255 or not JOB.fullmatch(job):
        raise ValueError("testcase reporting is outside approved branch/job scope")
    build = environment.get("BUILD_ID", str(spec.get("buildid", "")))
    pull = str(refs["pulls"][0]["number"])
    if not re.fullmatch(r"[0-9]+", build) or not re.fullmatch(r"[0-9]+", pull) or int(pull) <= 0 or int(build) <= 0:
        raise ValueError("missing Prow build/pull identity")
    for key, value in (("PULL_BASE_REF", branch), ("JOB_NAME", job), ("PULL_NUMBER", pull)):
        if key in environment and environment[key] != value:
            raise ValueError("conflicting Prow metadata: " + key)
    if spec.get("buildid") is not None and str(spec["buildid"]) != build:
        raise ValueError("conflicting Prow build ID")
    # This job family uses explicit GCP pull paths; do not infer other controllers.
    url = "https://prow.tidb.net/view/gs/prow-tidb-logs/pr-logs/pull/tikv_pd/{}/{}/{}".format(pull, job, build)
    if len(url) > 1024:
        raise ValueError("Prow build URL exceeds storage limit")
    return {"specversion": "1.0", "type": "test-case-run-report", "source": "https://prow.tidb.net", "id": "pd-test-cases-" + build, "repo": "tikv/pd", "branch": branch, "buildurl": url, "datacontenttype": "application/json"}


def send(event_file, endpoint):
    address = urlparse(endpoint)
    loopback = address.scheme == "http" and address.hostname == "127.0.0.1" and address.path == "/events" and address.port is not None
    if endpoint != ENDPOINT and not loopback:
        raise ValueError("unsupported reporting endpoint")
    if address.username or address.password or address.query or address.fragment:
        raise ValueError("invalid reporting endpoint")
    # No retries: ingestion has no event-ID deduplication. 2xx means broker ACK,
    # not confirmed database insertion. --fail makes 401/5xx observable.
    result = subprocess.run([
        "curl", "--disable", "--silent", "--show-error", "--fail", "--max-time", "10",
        "--connect-timeout", "3", "--noproxy", "*", "--output", os.devnull,
        "--write-out", "%{http_code}", "--request", "POST", "--url", endpoint,
        "--header", "Content-Type: application/cloudevents+json",
        "--data-binary", "@" + str(event_file),
    ], capture_output=True, text=True, timeout=12)
    http_status = result.stdout.strip()
    accepted = result.returncode == 0 and http_status.isdecimal() and 200 <= int(http_status) < 300
    return {"state": "broker_accepted" if accepted else "failed_or_delivery_unknown", "curl_exit": result.returncode, "http_status": http_status, "attempts": 1}


def finish(directory, test_exit, event_only=False, endpoint=ENDPOINT):
    directory = Path(directory)
    status = {"version": 1, "test_exit": test_exit, "delivery": {"state": "not_attempted", "attempts": 0}}
    try:
        event = metadata(os.environ)
        payload, parsed = analyze(directory / "manifest.json")
        atomic_json(directory / "go-test-problem-cases.json", payload)
        atomic_json(directory / "parse-status.json", parsed)
        status["parse"] = parsed
        if parsed["state"] != "complete":
            raise ValueError("incomplete testcase artifacts; refusing partial delivery")
        if not payload:
            status["delivery"]["state"] = "no_problem_cases"
        else:
            event["data"] = payload
            event_file = directory / "test-case-run-report.event.json"
            atomic_json(event_file, event)
            if event_file.stat().st_size > 1 << 20:
                raise ValueError("testcase event exceeds 1 MiB")
            status["delivery"] = {"state": "event_only", "attempts": 0} if event_only else send(event_file, endpoint)
    except subprocess.TimeoutExpired as error:
        status["delivery"] = {"state": "failed_or_delivery_unknown", "attempts": 1}
        status["error"] = str(error)
    except (OSError, ValueError, TypeError, KeyError) as error:
        status["error"] = str(error)
    atomic_json(directory / "report-status.json", status)
    failed = "error" in status or status["delivery"]["state"] == "failed_or_delivery_unknown"
    if failed:
        print("WARNING: PD testcase reporting incomplete: " + json.dumps(status), file=sys.stderr)
    return 2 if failed else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("scope", "start", "end", "finish"))
    parser.add_argument("--artifacts", required=True)
    parser.add_argument("--group")
    parser.add_argument("--mode", choices=("modern", "legacy"))
    parser.add_argument("--test-exit", type=int)
    parser.add_argument("--tee-exit", type=int, default=0)
    parser.add_argument("--snapshot-exit", type=int, default=0)
    parser.add_argument("--event-only", action="store_true")
    parser.add_argument("--endpoint", default=ENDPOINT)
    args = parser.parse_args()
    directory = Path(args.artifacts)
    if args.action == "scope":
        try:
            metadata(os.environ)
            state = {"state": "supported"}
        except (ValueError, KeyError, TypeError) as error:
            state = {"state": "skipped_incomplete", "error": str(error)}
        atomic_json(directory / "scope-status.json", state)
        return 0 if state["state"] == "supported" else 2
    if args.action == "finish":
        return finish(directory, args.test_exit, args.event_only, args.endpoint)
    if args.group not in {str(i) for i in range(1, 11)}:
        parser.error("invalid group")
    manifest_path = directory / "manifest.json"
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {"version": 1, "groups": []}
    if args.action == "start":
        if any(group["id"] == args.group for group in manifest["groups"]):
            raise ValueError("duplicate attempted group")
        manifest["groups"].append({"id": args.group, "mode": args.mode, "test_exit": None, "log": args.group + "/console.log", "junit": None, "expect_junit": not (args.mode == "legacy" and args.group == "6"), "native_dir": args.group + "/native", "collection_errors": ["invocation not finished"]})
    else:
        group = manifest["groups"][-1]
        if group["id"] != args.group:
            raise ValueError("unexpected finished group")
        errors = []
        if args.tee_exit:
            errors.append("tee exit " + str(args.tee_exit))
        if args.snapshot_exit:
            errors.append("JUnit snapshot exit " + str(args.snapshot_exit))
        group.update(test_exit=args.test_exit, collection_errors=errors)
        if (directory / args.group / "junit.xml").is_file():
            group["junit"] = args.group + "/junit.xml"
    atomic_json(manifest_path, manifest)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
