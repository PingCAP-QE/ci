"""Check the rendered Prow jobs, including aliases and the duplicate OWNERS name."""
import json
from pathlib import Path
import re
import subprocess

root = Path(__file__).resolve().parents[1] / "prow-jobs"
profiles = {
    "pingcap/community/postsubmits.yaml": ["prow-community-pingcap", "prow-community-85"],
    "tikv/community/postsubmits.yaml": ["prow-community-tikv"],
    "pingcap/ng-monitoring/postsubmits.yaml": ["prow-ng-main", "prow-ng-release"],
    "pingcap-inc/enterprise-extensions/postsubmits.yaml": ["prow-enterprise-submodule"],
    "pingcap/tidb/common-postsubmits.yaml": ["prow-tidb-test-merge"],
    "pingcap-qe/ci/periodics.yaml": ["prow-collect-cse"],
}

for file, accounts in profiles.items():
    doc = json.loads(subprocess.check_output(["yq", "-o=json", "explode(.)", root / file]))
    jobs = doc.get("periodics", []) + sum(doc.get("postsubmits", {}).values(), [])
    for account in accounts:
        spec, = [job["spec"] for job in jobs if job["spec"].get("serviceAccountName") == account]
        assert spec["automountServiceAccountToken"] is False
        assert '"github-token"' not in json.dumps(spec)
        volume, = spec["volumes"]
        assert volume["projected"]["sources"] == [{"serviceAccountToken": {"path": "token", "expirationSeconds": 3600}}]
        container, = spec["containers"]
        assert container["volumeMounts"] == [{"name": volume["name"], "mountPath": "/var/run/prow-broker", "readOnly": True}]
        assert re.search(r"PingCAP-QE/ci@[0-9a-f]{40}/", json.dumps(container))
        assert "--allow-all" not in container["command"]
        assert "github_private_token" not in json.dumps(container)
