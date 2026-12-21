"""Check the rendered Prow jobs, including aliases and the duplicate OWNERS name."""
import json
from pathlib import Path
import re
import subprocess
import tempfile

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

# The tools read files. Only the issuer mounts the Kubernetes identity.
for file in ("configs/postsubmits.yaml", "periodics.yaml"):
    doc = json.loads(subprocess.check_output(["yq", "-o=json", ".", root / "ti-community-infra" / file]))
    for job in doc.get("periodics", []) + doc.get("postsubmits", {}).get("ti-community-infra/configs", []):
        spec = job["spec"]
        assert spec["automountServiceAccountToken"] is False
        assert '"github-token"' not in json.dumps(spec)
        issuer, = spec["initContainers"]
        assert issuer["restartPolicy"] == "Always" and "startupProbe" in issuer
        assert "touch /tokens/.ready" in issuer["command"][2]
        # Exercise the post-issuance path without network or real credentials.
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, ".ready").touch()
            script = issuer["command"][2].replace("/tokens/", directory + "/")
            assert "wait " in script
            script = script.replace('wait "$child"', 'echo waiting; wait "$child"')
            with subprocess.Popen(["/bin/sh", "-ec", script], stdout=subprocess.PIPE) as process:
                assert process.stdout.readline() == b"waiting\n"
                process.terminate()
                assert process.wait(timeout=5) == 0
        assert {mount["name"] for mount in issuer["volumeMounts"]} == {"broker", "tokens"}
        assert any(v.get("emptyDir", {}).get("medium") == "Memory" for v in spec["volumes"])
        groups = json.loads(issuer["args"][0]) if "args" in issuer else {}
        if groups:
            assert set(groups) == {"ti-community-infra", "pingcap", "tikv"}
            assert sum(map(len, groups.values())) == 12
        else:
            assert issuer["env"][0]["valueFrom"]["secretKeyRef"]["name"] == "community-lifecycle-repositories"
            assert len(spec["containers"]) == 1
        for container in spec["containers"]:
            mount, = container["volumeMounts"]
            assert mount["name"] == "tokens" and mount["readOnly"]
            assert "--token=" + mount["mountPath"] in container["args"]
            owner = mount["subPath"]
            if "args" in issuer:
                assert "--only=" + ",".join(owner + "/" + r for r in groups.pop(owner)) in container["args"]
            else:
                assert owner == "ti-community-infra" and "--ceiling=10" in container["args"]
        assert not groups
