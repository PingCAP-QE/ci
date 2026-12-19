#!/usr/bin/env python3
"""PD problem-case adapter (legacy Jenkins failure candidates, NOT proven flaky).

Inputs are per-invocation JUnit + retained Go JSON. Native console output is
never used to guess package ownership. Any incomplete input prevents delivery.
"""
import argparse
import json
from pathlib import Path
import re
import tempfile
import xml.etree.ElementTree as ET

MAX_INPUT = 128 << 20
PACKAGE = re.compile(r"^github\.com/tikv/pd(?:/[A-Za-z0-9_.-]+)*$")
RESULT = re.compile(r"^\s*--- (PASS|FAIL|SKIP):\s+(\S+)\s+\(")
START = re.compile(r"^\s*=== RUN\s+(\S+)\s*$")


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        json.dump(value, stream, indent=2, sort_keys=True)
        stream.write("\n")
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def leaves(names):
    names, ancestors = set(names), set()
    for name in names:
        while "/" in name:
            name = name.rsplit("/", 1)[0]
            ancestors.add(name)
    return names - ancestors


def identity(package, name):
    if not isinstance(package, str) or not PACKAGE.fullmatch(package) or len(package.encode()) > 255:
        raise ValueError("invalid package identity")
    if not isinstance(name, str) or not name or len(name) > 255 or any(c.isspace() or ord(c) < 32 for c in name):
        raise ValueError("invalid testcase identity")


def read_input(base, relative):
    if not isinstance(relative, str) or not relative:
        raise ValueError("missing input path")
    candidate = base / relative
    path = candidate.resolve()
    if not path.is_relative_to(base.resolve()) or candidate.is_symlink():
        raise ValueError("input escapes artifact directory")
    if not path.is_file():
        raise ValueError("input is not a regular file")
    if path.stat().st_size > MAX_INPUT:
        raise ValueError("input size limit exceeded")
    with path.open("rb") as stream:
        data = stream.read(MAX_INPUT + 1)
    if len(data) > MAX_INPUT:
        raise ValueError("input size limit exceeded")
    return data


def junit_records(raw):
    if b"<!DOCTYPE" in raw or b"<!ENTITY" in raw:
        raise ValueError("XML declarations are not supported")
    root = ET.fromstring(raw.decode("utf-8"))
    if root.tag not in ("testsuites", "testsuite"):
        raise ValueError("invalid JUnit root")
    records = set()
    for suite in ([root] if root.tag == "testsuite" else root):
        if suite.tag != "testsuite":
            raise ValueError("invalid JUnit suite")
        if int(suite.get("failures", "0")) > len(suite.findall("testcase/failure")):
            raise ValueError("missing declared JUnit failure")
        for case in suite.findall("testcase"):
            if case.find("error") is not None:
                raise ValueError("unsupported JUnit process error")
            package, owner = case.get("classname", suite.get("name")), case.get("name")
            identity(package, owner)
            failure = case.find("failure")
            if failure is None:
                continue
            if case.find("skipped") is not None:
                raise ValueError("JUnit failure/skip conflict")
            if PACKAGE.fullmatch(suite.get("name", "")) and suite.get("name") != package:
                raise ValueError("JUnit suite/classname conflict")
            failed, active = set(), set()
            timeout = False
            for line in (failure.text or "").splitlines():
                start, result = START.match(line), RESULT.match(line)
                if start:
                    identity(package, start[1])
                    active.add(start[1])
                if result:
                    status, name = result.groups()
                    identity(package, name)
                    if name != owner and not name.startswith(owner + "/"):
                        raise ValueError("JUnit failure buffer has a foreign test")
                    active.discard(name)
                    if status == "FAIL":
                        failed.add(name)
                timeout |= line.startswith("panic: test timed out after ")
            names = {name: "fail" for name in leaves(failed)}
            if timeout:
                timed = {name for name in active if name == owner or name.startswith(owner + "/")}
                names.update((name, "timeout") for name in leaves(timed or {owner}))
            if not names:
                raise ValueError("JUnit process failure has no explicit testcase result")
            for name in leaves(names):
                identity(package, name)
                records.add((package, name, names[name]))
    return records


def native_records(raw, status):
    if status.get("version") != 1 or status.get("state") != "complete" or status.get("error") or status.get("bytes") != len(raw):
        raise ValueError("native capture incomplete or size mismatch")
    if type(status.get("test_exit")) is not int or status.get("module") not in ("client", "tools"):
        raise ValueError("invalid native capture status")
    if not raw.endswith(b"\n"):
        raise ValueError("truncated native JSON line")
    failed, active, packages, finished, bad_packages, timeouts = set(), set(), set(), set(), set(), set()
    for line in raw.splitlines():
        event = json.loads(line)
        if not isinstance(event, dict):
            raise ValueError("invalid native JSON event")
        package, name, action = event.get("Package"), event.get("Test"), event.get("Action")
        if action not in ("start", "run", "pause", "cont", "pass", "bench", "fail", "output", "skip"):
            raise ValueError("unsupported native event action")
        identity(package, name or "<package>")
        prefix = "github.com/tikv/pd/" + status["module"]
        if package != prefix and not package.startswith(prefix + "/"):
            raise ValueError("native package does not match module")
        packages.add(package)
        key = (package, name)
        if name and action == "run":
            active.add(key)
        if name and action in ("fail", "pass", "skip"):
            active.discard(key)
            if action == "fail":
                failed.add(key)
        if not name and action in ("fail", "pass", "skip"):
            finished.add(package)
            if action == "fail":
                bad_packages.add(package)
        output = event.get("Output", "")
        if not isinstance(output, str):
            raise ValueError("invalid native output")
        if output.startswith("panic: test timed out after "):
            timeouts.add(package)
    if not packages or packages != finished:
        raise ValueError("missing or truncated native package result")
    records = {(package, name, "fail") for package, name in failed}
    for package in timeouts:
        names = {name for pkg, name in active if pkg == package}
        if not names:
            raise ValueError("native timeout has no active testcase")
        records.update((package, name, "timeout") for name in leaves(names))
    if any(package not in timeouts for package, _ in active):
        raise ValueError("unfinished native testcase")
    if any(not any(pkg == package for pkg, _, _ in records) for package in bad_packages):
        raise ValueError("native package/process failed without testcase")
    if (status["test_exit"] != 0) != bool(bad_packages):
        raise ValueError("native exit/package result conflict")
    return records


def analyze(manifest_path):
    manifest_path = Path(manifest_path)
    base = manifest_path.parent.resolve()
    manifest = json.loads(read_input(base, manifest_path.name))
    if not isinstance(manifest, dict):
        raise ValueError("invalid group manifest")
    groups = manifest.get("groups")
    if manifest.get("version") != 1 or not isinstance(groups, list) or not 1 <= len(groups) <= 10:
        raise ValueError("invalid group manifest")
    errors, records, seen = [], set(), set()
    for group in groups:
        if not isinstance(group, dict):
            errors.append("invalid group record")
            continue
        try:
            group_id = group["id"]
            if group_id not in {str(i) for i in range(1, 11)} or group_id in seen:
                raise ValueError("invalid or duplicate group identity")
            seen.add(group_id)
            if group.get("mode") not in ("modern", "legacy"):
                raise ValueError("invalid group mode")
            if type(group.get("test_exit")) is not int or group.get("collection_errors"):
                raise ValueError("group collection interrupted or incomplete")
            log = read_input(base, group["log"]).decode("utf-8", errors="replace")
            xml_records = junit_records(read_input(base, group["junit"])) if group.get("junit") else set()
            if not group.get("junit") and group.get("expect_junit", True):
                raise ValueError("missing current-invocation JUnit")
            group_records = set(xml_records)
            expected = set(re.findall(r"^Running \d+ packages from (client|tools)$", log, re.M))
            expected.update(re.findall(r"native-go-test\.py (client|tools) --", log))
            if group.get("mode") == "legacy" and group_id == "6":
                expected.add("tools")
            if group.get("mode") == "legacy" and group_id == "7" and group.get("junit") and not xml_records:
                expected.add("client")
            native_dir = group["native_dir"]
            for module in ("client", "tools"):
                relative = native_dir + "/" + module
                raw_path, status_path = base / (relative + ".jsonl"), base / (relative + ".status.json")
                if module in expected or raw_path.exists() or status_path.exists():
                    status = json.loads(read_input(base, relative + ".status.json"))
                    if not isinstance(status, dict) or status.get("module") != module:
                        raise ValueError("native status/file module mismatch")
                    group_records.update(native_records(read_input(base, relative + ".jsonl"), status))
            if group["test_exit"] != 0 and not group_records:
                raise ValueError("failed invocation has no attributable testcase")
            records.update(group_records)
        except (KeyError, TypeError, ValueError, OSError, ET.ParseError) as error:
            errors.append(str(group.get("id", "?")) + ": " + str(error))
    by_case = {}
    for package, name, reason in records:
        key = (package, name)
        if key not in by_case or reason == "timeout":
            by_case[key] = reason
    payload = {}
    for package in sorted({pkg for pkg, _ in by_case}):
        names = leaves({name for pkg, name in by_case if pkg == package})
        payload[package] = {"new_flaky": [{"name": name, "reason": by_case[package, name]} for name in sorted(names)]}
    return payload, {"version": 1, "state": "incomplete" if errors else "complete", "errors": errors, "case_count": sum(len(value["new_flaky"]) for value in payload.values())}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--status", required=True)
    args = parser.parse_args()
    try:
        payload, status = analyze(args.manifest)
    except (OSError, ValueError, TypeError) as error:
        payload, status = {}, {"version": 1, "state": "incomplete", "errors": [str(error)], "case_count": 0}
    atomic_json(args.output, payload)
    atomic_json(args.status, status)
    return 0 if status["state"] == "complete" else 2


if __name__ == "__main__":
    raise SystemExit(main())
