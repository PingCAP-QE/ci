#!/usr/bin/env python3
"""Exercise the six Monitoring periodics offline with fake broker and Git commands."""

import json
import os
from pathlib import Path
import subprocess
import tempfile

CONFIG = Path(__file__).resolve().parents[1] / "prow-jobs/pingcap/monitoring/periodics.yaml"
JOBS = json.loads(subprocess.check_output(["yq", "-o=json", "explode(.)", CONFIG]))["periodics"]
TARGETS = {"master", "release-9.0-beta.2", "release-8.5", "release-8.1", "release-7.5", "release-7.1"}

STUB = r"""#!/usr/bin/env bash
set -eu
cmd=${0##*/}
echo "$cmd $*" >> calls
case "$cmd" in
  curl)
    [[ "$(cat)" == 'Authorization: Bearer test-identity' ]]
    if [[ "$MODE" == unavailable || ( "$MODE" == recovered && ! -f retried ) ]]; then
      touch retried
      echo '{"message":"repository-scoped App authorization is unavailable"}'
      echo 403
      exit 0
    elif [[ "$MODE" == denied-read || ( "$MODE" == denied-write && "$*" == *pull_requests* ) ]]; then
      echo '{"message":"forbidden"}'
      echo 403
      exit 0
    elif [[ "$*" == *pull_requests* ]]; then
      echo '{"token":"writer-credential"}'
    elif [[ "$MODE" == empty ]]; then
      echo '{}'
    else
      echo '{"token":"reader-credential"}'
    fi
    echo 200 ;;
  go)
    [[ -z "${GH_TOKEN:-}" && "$*" == *"--config /dev/stdin" ]]
    [[ "$(cat)" == $'token: "reader-credential"\ncomponents: []' ]]
    [[ "$MODE" != failed-build ]] ;;
  git)
    if [[ "$1" == diff ]]; then
      [[ "$MODE" != diff-error ]] || exit 2
      [[ "$MODE" == unchanged || "$MODE" == recovered ]] || exit 1
    fi
    if [[ "$1" == push ]]; then [[ "$GH_TOKEN" == writer-credential ]]; fi ;;
  gh)
    [[ "$GH_TOKEN" == writer-credential ]]
    if [[ "$*" == *"--method GET"* ]]; then
      [[ "$MODE" != lookup-error ]] || exit 1
      if [[ "$MODE" == existing ]]; then echo 321; fi
    elif [[ "$*" == *monitoring/pulls* ]]; then echo 123; fi ;;
  sleep) [[ "$1" == 120 || "$1" == 2 || "$1" == 4 ]] ;;
esac
"""


def run(script, target, mode):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        for tool in ("curl", "git", "go", "gh", "sleep"):
            (root / tool).write_text(STUB)
            (root / tool).chmod(0o755)
        (root / "identity").write_text("test-identity")
        (root / "monitoring.yaml").write_text('token: ""\ncomponents: []\n')
        result = subprocess.run(
            ["bash", "-c", script.replace("/var/run/prow-broker/token", "./identity")],
            env={"PATH": tmp + os.pathsep + os.environ["PATH"], "TARGET": target, "MODE": mode},
            cwd=tmp, text=True, capture_output=True, timeout=10,
        )
        calls = (root / "calls").read_text()
        assert (result.returncode == 0) == (mode in ("unchanged", "changed", "existing", "recovered")), (mode, result.stderr)
        for sentinel in ("test-identity", "reader-credential", "writer-credential"):
            assert sentinel not in calls + result.stdout + result.stderr
        requests = [json.loads(line.split("--data ")[1].split()[0])
                    for line in calls.splitlines() if line.startswith("curl ")]
        repo = "pingcap-inc/tici" if target == "master" else "pingcap/monitoring"
        expected = [{"repo": repo, "permissions": {"contents": "read"}}]
        expected *= {"unavailable": 3, "recovered": 2}.get(mode, 1)
        published = mode in ("changed", "existing", "lookup-error")
        if published or mode == "denied-write":
            expected.append({"repo": "pingcap/monitoring",
                             "permissions": {"contents": "write", "pull_requests": "write"}})
        assert requests == expected
        assert ("git push " in calls) == published
        assert ("gh api " in calls) == published
        if published:
            assert f"state=open -f base={target} -f head=pingcap:fix/{target}/update-snapshot-files" in calls
        assert ("--method POST" in calls) == (mode == "changed")
        assert ("sleep 120" in calls) == (mode == "changed")
        if mode == "existing":
            assert "Updated existing Monitoring PR #321" in result.stdout
        if mode == "changed":
            assert f"base={target} -f head=fix/{target}/update-snapshot-files" in calls
            assert "issues/123/labels" in calls and "labels[]=approved" in calls and "labels[]=lgtm" in calls


assert len(JOBS) == len(TARGETS)
for job in JOBS:
    spec = job["spec"]
    container, = spec["containers"]
    target = job["extra_refs"][0]["base_ref"]
    TARGETS.remove(target)
    assert container["env"] == [{"name": "TARGET", "value": target}]
    assert spec["serviceAccountName"] == "prow-monitoring-" + ("master" if target == "master" else "release")
    assert spec["automountServiceAccountToken"] is False and "github-token" not in json.dumps(spec["volumes"])
    volume, = spec["volumes"]
    assert volume["projected"]["sources"][0]["serviceAccountToken"]["path"] == "token"
    assert container["volumeMounts"] == [{"name": volume["name"], "mountPath": "/var/run/prow-broker", "readOnly": True}]
    for mode in ("unchanged", "changed", "denied-read", "empty", "failed-build", "diff-error", "denied-write", "existing", "lookup-error", "recovered", "unavailable"):
        run(container["args"][0], target, mode)
print("PASS: 6 profiles, 66 Monitoring scenarios")
