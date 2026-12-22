#!/usr/bin/env bash
# Check the declarations in SCM. Kyverno tests cover actual admission.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
git grep -lE 'github-reader|ci\.pingcap\.net/sa-token-containers' -- 'jenkins/jobs/**/*.yaml' 'jenkins/jobs/**/*.yml' |
while IFS= read -r file; do
  [[ "$file" != */pod-test.yaml ]] || { echo "Test Pod must not use reader: $file" >&2; exit 1; }
  yq -o=json '.' "$file" | jq -e '
    (.metadata.annotations["ci.pingcap.net/sa-token-containers"] | split(",")) as $names |
    .spec.serviceAccountName == "github-reader" and
    (.spec | has("automountServiceAccountToken") | not) and
    (.spec.volumes // [] | all(.name != "broker-token" and (has("projected") | not))) and
    ($names | length > 0 and length == (unique | length)) and
    ($names | all(. != "jnlp" and . != "utils")) and
    ($names - [.spec.containers[].name] == [])
  ' >/dev/null || { echo "Invalid reader declaration in $file" >&2; exit 1; }
done
