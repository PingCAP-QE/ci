#!/usr/bin/env bash
# Exercise the real diff, pinning and Pod checks without talking to Jenkins.
set -euo pipefail
runner="$(cd "$(dirname "$0")" && pwd)/replay-jenkins-build.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
export CI_ALLOW_UNFENCED_POD_POLICY=1 CRANE_BIN=absent
unset PULL_BASE_SHA
git init -q
git config user.name test
git config user.email test@example.org
git commit -qm base --allow-empty
base=$(git rev-parse HEAD)

job() {
    local dir=jenkins/jobs/$1
    mkdir -p "$dir"
    echo "@Library('tipipeline') _" > "$dir/Jenkinsfile"
}
job org/a/latest/z
job org/a/release-8.5/a
job org/b/release-8.5/b
job org/b/latest/y
job org/c/latest/x
git add .
git commit -qm jobs

run() {
    bash "$runner" --auto-changed --base-sha "$base" --head-sha HEAD --dry-run --max-replays "$@" 2>&1
}
run 5 >out
grep -q 'dry-run=5' out
run 3 >out
grep -q 'dry-run=3' out
grep 'sample replay:' out | cut -d' ' -f5- >samples
[[ $(grep -c /latest/ samples) == 3 ]]
run 3 >again
grep 'sample replay:' again | cut -d' ' -f5- | diff - samples
if run 2 --route-by-prow-master >out; then exit 1; fi
grep -q 'no sampled replay ran' out

mkdir -p libraries/tipipeline/vars .ci
echo 'def helper() {}' >libraries/tipipeline/vars/prow.groovy
echo jenkins/jobs/org/a/release-8.5/a/Jenkinsfile >.ci/replay-library-jobs.txt
git add libraries .ci
git commit -qm library
run 2 >out
grep -q 'sample replay: .*org/a/release-8.5/a/' out
grep -q 'sample replay: .*org/b/latest/y/' out
grep -q 'dry-run=2' out

# Approved reader Pod templates are checked but never scheduled. Other
# violations must fail before any sample is submitted, even on a reader.
job pingcap/tidb/latest/reader
reader=jenkins/jobs/pingcap/tidb/latest/reader
cat >"$reader/pod.yaml" <<'YAML'
apiVersion: v1
kind: Pod
spec:
  serviceAccountName: github-reader
  containers:
    - name: runner
      image: example/runner:v1
YAML
git add jenkins
git commit -qm reader
run 2 >out
grep -q "exclude production reader: $reader/" out
grep -q 'dry-run=2' out
run 20 >out
grep -q 'skipped=1, failed=0, dry-run=5' out
echo "$reader/Jenkinsfile" >required
if run 20 --library-jobs-file required >out; then exit 1; fi
grep -q 'ineligible library sample' out
run 20 --base-sha HEAD~1 >out
grep -q 'submitted=0, skipped=1, failed=0' out
# Reader-only changes skip even when the raw count exceeds the budget.
job pingcap/tidb/latest/other
cp "$reader/pod.yaml" jenkins/jobs/pingcap/tidb/latest/other/
git add jenkins
git commit -qm another-reader
run 1 --base-sha HEAD~2 >out
grep -q 'submitted=0, skipped=2, failed=0' out
cp "$reader/pod.yaml" jenkins/jobs/org/c/latest/x/
if run 20 >out; then exit 1; fi
grep -q 'serviceAccount.*github-reader' out
rm jenkins/jobs/org/c/latest/x/pod.yaml
sed -i.bak '/^spec:$/a\
  hostPID: true' "$reader/pod.yaml"
if run 2 >out; then exit 1; fi
grep -q 'hostPID' out
echo 'Replay sampling checks passed.'
