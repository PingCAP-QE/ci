#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
cd "$fixture"

mkdir -p prow-jobs/example/repo jenkins/jobs/example/repo/latest/{old,new}
printf 'pipeline {}\n' > jenkins/jobs/example/repo/latest/old/Jenkinsfile
printf 'pipeline {}\n' > jenkins/jobs/example/repo/latest/new/Jenkinsfile
cat > prow-jobs/example/repo/presubmits.yaml <<'YAML'
presubmits:
  example/repo:
    - name: example/repo/old
      agent: jenkins
      labels:
        master: "1"
    - name: example/repo/new
      agent: jenkins
      labels:
        master: "0"
YAML

# These tests run the replay locally, without a base revision; allow the
# checkout copies of the pod policy explicitly (CI always has a base).
export CI_ALLOW_UNFENCED_POD_POLICY=1
export JENKINS_MASTER_0_URL=https://new.example/jenkins
export JENKINS_MASTER_1_URL=https://old.example/jenkins

replay_dry_run() {
    "$repo_root/.ci/replay-jenkins-build.sh" \
        --script-file "jenkins/jobs/example/repo/latest/$1/Jenkinsfile" \
        --route-by-prow-master --dry-run --no-inline-pod-yaml 2>&1
}

old_output="$(replay_dry_run old)"
[[ "$old_output" == *'master=1 -> https://old.example/jenkins'* ]]
[[ "$old_output" == *'https://old.example/jenkins/job/example/job/repo/job/old/lastSuccessfulBuild'* ]]

new_output="$(replay_dry_run new)"
[[ "$new_output" == *'master=0 -> https://new.example/jenkins'* ]]
[[ "$new_output" == *'https://new.example/jenkins/job/example/job/repo/job/new/lastSuccessfulBuild'* ]]

# The GitHub repository moved, but replays must still use the existing Jenkins history.
ticse_job=pull_integration_realcluster_test_next_gen
mkdir -p "jenkins/jobs/tidbcloud/cloud-storage-engine/latest/$ticse_job" prow-jobs/pingcap/ticse
printf 'pipeline {}\n' > "jenkins/jobs/tidbcloud/cloud-storage-engine/latest/$ticse_job/Jenkinsfile"
cat > prow-jobs/pingcap/ticse/latest-presubmits-next-gen.yaml <<YAML
presubmits:
  pingcap/ticse:
    - name: tidbcloud/cloud-storage-engine/$ticse_job
      agent: jenkins
      labels:
        master: "0"
YAML
ticse_output="$("$repo_root/.ci/replay-jenkins-build.sh" \
    --script-file "jenkins/jobs/tidbcloud/cloud-storage-engine/latest/$ticse_job/Jenkinsfile" \
    --route-by-prow-master --dry-run --no-inline-pod-yaml 2>&1)"
[[ "$ticse_output" == *'https://new.example/jenkins/job/tidbcloud/job/cloud-storage-engine/job/pull_integration_realcluster_test_next_gen/lastSuccessfulBuild'* ]]

if env -u JENKINS_MASTER_0_URL "$repo_root/.ci/replay-jenkins-build.sh" \
    --script-file jenkins/jobs/example/repo/latest/new/Jenkinsfile \
    --route-by-prow-master --dry-run --no-inline-pod-yaml > output.log 2>&1; then
    echo 'expected missing Jenkins URL to fail' >&2
    exit 1
fi
rg -q 'JENKINS_MASTER_0_URL is required' output.log

if "$repo_root/.ci/replay-jenkins-build.sh" \
    --script-file jenkins/jobs/example/repo/latest/new/Jenkinsfile \
    --route-by-prow-master --no-inline-pod-yaml > output.log 2>&1; then
    echo 'expected missing Jenkins credentials to fail' >&2
    exit 1
fi
rg -q 'JENKINS_MASTER_0_USER and JENKINS_MASTER_0_TOKEN are required' output.log

# Pod policy: a PR-authored privileged template must be refused before replay,
# and a compliant template must still be accepted.
replay_pod_dry_run() {
    "$repo_root/.ci/replay-jenkins-build.sh" \
        --script-file "jenkins/jobs/example/repo/latest/$1/Jenkinsfile" \
        --job-url https://example.invalid/job/example/job/repo/job/$1 --dry-run 2>&1
}

mkdir -p jenkins/jobs/example/repo/latest/poddy
printf 'pipeline {}\n' > jenkins/jobs/example/repo/latest/poddy/Jenkinsfile
cat > jenkins/jobs/example/repo/latest/poddy/pod.yaml <<'YAML'
apiVersion: v1
kind: Pod
spec:
  containers:
    - name: main
      image: alpine:3.20
      securityContext:
        privileged: true
YAML

if replay_pod_dry_run poddy > output.log 2>&1; then
    echo 'expected a privileged pod template to be refused' >&2
    exit 1
fi
rg -q 'violate the pod' output.log

cat > jenkins/jobs/example/repo/latest/poddy/pod.yaml <<'YAML'
apiVersion: v1
kind: Pod
spec:
  automountServiceAccountToken: false
  containers:
    - name: main
      image: alpine:3.20
YAML
replay_pod_dry_run poddy > output.log 2>&1
rg -q 'replay summary' output.log

# The pod-policy fence must use the reviewed base revision, not the pull
# request checkout: a PR that weakens .ci/ together with its pod template has to
# be refused anyway.
fence_repo="$fixture/fence-repo"
mkdir -p "$fence_repo/.ci" "$fence_repo/jenkins/jobs/example/repo/latest/fency"
cp "$repo_root/.ci/verify-pod-privilege-policy.sh" "$fence_repo/.ci/"
cp "$repo_root/.ci/verify-k8s-pod-yaml.sh" "$fence_repo/.ci/"
cp "$repo_root/.ci/pod-privilege-policy-allowlist.txt" "$fence_repo/.ci/"
printf 'pipeline {}\n' > "$fence_repo/jenkins/jobs/example/repo/latest/fency/Jenkinsfile"
cat > "$fence_repo/jenkins/jobs/example/repo/latest/fency/pod.yaml" <<'YAML'
apiVersion: v1
kind: Pod
spec:
  containers:
    - name: main
      image: alpine:3.20
      securityContext:
        privileged: true
YAML
(
    cd "$fence_repo"
    git init -q .
    git add -A
    git -c user.name=test -c user.email=test@example.com commit -q -m base
    base_sha="$(git rev-parse HEAD)"

    # The pull request weakens the fence in its own tree.
    printf '#!/bin/sh\nexit 0\n' > .ci/verify-pod-privilege-policy.sh

    if PULL_BASE_SHA="$base_sha" "$repo_root/.ci/replay-jenkins-build.sh" \
        --script-file jenkins/jobs/example/repo/latest/fency/Jenkinsfile \
        --job-url https://example.invalid/job/example/job/repo/job/fency --dry-run \
        > "$fixture/fence-out.log" 2>&1; then
        echo 'expected the fence to use the base policy and refuse the privileged template' >&2
        exit 1
    fi
    rg -q 'violate the pod' "$fixture/fence-out.log"
)

cat > prow-jobs/example/repo/conflict.yaml <<'YAML'
postsubmits:
  example/repo:
    - name: example/repo/new
      agent: jenkins
      labels:
        master: "1"
YAML
if replay_dry_run new > output.log 2>&1; then
    echo 'expected conflicting master labels to fail' >&2
    exit 1
fi
rg -q 'conflicting Prow labels.master' output.log
rg -q 'presubmits.yaml: 0' output.log
rg -q 'conflict.yaml: 1' output.log

rm prow-jobs/example/repo/conflict.yaml
yq -i 'del(.presubmits."example/repo"[1].labels.master)' prow-jobs/example/repo/presubmits.yaml
if replay_dry_run new > output.log 2>&1; then
    echo 'expected missing master label to fail' >&2
    exit 1
fi
rg -q 'missing Prow labels.master' output.log
rg -Fq 'presubmits.yaml: (missing)' output.log

# Jobs that Prow does not manage cannot be routed; they are skipped by default.
mkdir -p jenkins/jobs/example/repo/latest/unmanaged jenkins/jobs/unmanaged/repo/latest/job1
printf 'pipeline {}\n' > jenkins/jobs/example/repo/latest/unmanaged/Jenkinsfile
printf 'pipeline {}\n' > jenkins/jobs/unmanaged/repo/latest/job1/Jenkinsfile

unmanaged_output="$(replay_dry_run unmanaged)"
[[ "$unmanaged_output" == *'skip replay (no Jenkins Prow job definition found for example/repo/unmanaged'* ]]

no_config_output="$("$repo_root/.ci/replay-jenkins-build.sh" \
    --script-file jenkins/jobs/unmanaged/repo/latest/job1/Jenkinsfile \
    --route-by-prow-master --dry-run --no-inline-pod-yaml 2>&1)"
[[ "$no_config_output" == *'skip replay (Prow config directory not found for unmanaged/repo/job1'* ]]

if "$repo_root/.ci/replay-jenkins-build.sh" \
    --script-file jenkins/jobs/example/repo/latest/unmanaged/Jenkinsfile \
    --route-by-prow-master --dry-run --no-inline-pod-yaml --strict-prow-jobs > output.log 2>&1; then
    echo 'expected --strict-prow-jobs to fail for an unmanaged job' >&2
    exit 1
fi
rg -q 'no Jenkins Prow job definition found for example/repo/unmanaged' output.log

echo 'Jenkins replay routing tests passed.'
