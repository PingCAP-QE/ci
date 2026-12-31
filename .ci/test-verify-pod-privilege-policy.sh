#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT_PATH="${ROOT_DIR}/.ci/verify-pod-privilege-policy.sh"

if ! command -v yq >/dev/null 2>&1; then
  echo "yq (mikefarah/yq v4) is required" >&2
  exit 1
fi


if ! command -v git >/dev/null 2>&1; then
  echo "git is required" >&2
  exit 1
fi

POD_PATH="jenkins/jobs/pingcap/demo/job/pod.yaml"
POD_REGEX='^jenkins/jobs/pingcap/demo/job/pod\.yaml$'
PROW_PATH="prow-jobs/pingcap/demo/presubmits.yaml"
PROW_REGEX='^prow-jobs/pingcap/demo/presubmits\.yaml$'

write_file() {
  local file="$1"
  local body="$2"
  mkdir -p "$(dirname "${file}")"
  printf '%s\n' "${body}" >"${file}"
}

# run_case <name> <expect> <path> <body> [allowlist-entry] [today]
#
# The first commit seeds a plain Pod template, the second commit writes the
# case under test, so the script sees exactly one changed file.
run_case() {
  local name="$1"
  local expect="$2"
  local path="$3"
  local body="$4"
  local allowlist_entry="${5:-}"
  local today="${6:-2028-02-29}"

  local tmp
  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN

  pushd "${tmp}" >/dev/null

  git init -q
  git config user.email "ci-bot@example.com"
  git config user.name "CI Bot"

  write_file "${POD_PATH}" 'apiVersion: v1
kind: Pod
spec:
  containers:
    - name: golang
      image: example.invalid/image:1'
  git add .
  git commit -q -m "seed"
  local base_sha
  base_sha="$(git rev-parse HEAD)"

  write_file "${path}" "${body}"
  if [[ -n "${allowlist_entry}" ]]; then
    mkdir -p .ci
    printf '# test allowlist\n%b\n' "${allowlist_entry}" >.ci/pod-privilege-policy-allowlist.txt
  fi
  git add .
  git commit -q -m "head"
  local head_sha
  head_sha="$(git rev-parse HEAD)"

  set +e
  PULL_BASE_SHA="${base_sha}" PULL_PULL_SHA="${head_sha}" bash "${SCRIPT_PATH}" --today "${today}" >/tmp/privilege_policy_test.out 2>&1
  local rc=$?
  set -e

  popd >/dev/null

  if [[ "${expect}" == "pass" && "${rc}" -eq 0 ]]; then
    echo "[PASS] ${name}"
    return 0
  fi
  if [[ "${expect}" == "fail" && "${rc}" -ne 0 ]]; then
    echo "[PASS] ${name}"
    return 0
  fi

  echo "[FAIL] ${name}: expected ${expect}, rc=${rc}" >&2
  sed 's/^/    /' /tmp/privilege_policy_test.out >&2
  return 1
}

SECRET_ENV_POD='apiVersion: v1
kind: Pod
spec:
  containers:
    - name: golang
      image: example.invalid/image:1
      env:
        - name: GITHUB_TOKEN
          valueFrom:
            secretKeyRef:
              name: github-token
              key: token'

SECRET_VOLUME_POD='apiVersion: v1
kind: Pod
spec:
  containers:
    - name: golang
      image: example.invalid/image:1
      volumeMounts:
        - name: creds
          mountPath: /creds
  volumes:
    - name: creds
      secret:
        secretName: ci-job-params-mono'

NON_DEFAULT_SA_POD='apiVersion: v1
kind: Pod
spec:
  serviceAccountName: prow-pusher
  containers:
    - name: golang
      image: example.invalid/image:1'

DEFAULT_SA_POD='apiVersion: v1
kind: Pod
spec:
  serviceAccountName: default
  containers:
    - name: golang
      image: example.invalid/image:1'

PLAIN_POD='apiVersion: v1
kind: Pod
spec:
  containers:
    - name: golang
      image: example.invalid/image:1'

# Privileged with the ServiceAccount token explicitly switched off: the shape
# every privileged Pod template is expected to take.
PRIVILEGED_POD='apiVersion: v1
kind: Pod
spec:
  automountServiceAccountToken: false
  containers:
    - name: dockerd
      image: docker:29.9.3-dind
      securityContext:
        privileged: true'

PRIVILEGED_INIT_POD='apiVersion: v1
kind: Pod
spec:
  automountServiceAccountToken: false
  initContainers:
    - name: dockerd
      image: docker:29.9.3-dind
      securityContext:
        privileged: true
  containers:
    - name: golang
      image: example.invalid/image:1'

PRIVILEGED_POD_TOKEN='apiVersion: v1
kind: Pod
spec:
  containers:
    - name: dockerd
      image: docker:29.9.3-dind
      securityContext:
        privileged: true'

PRIVILEGED_POD_TOKEN_TRUE='apiVersion: v1
kind: Pod
spec:
  automountServiceAccountToken: true
  containers:
    - name: dockerd
      image: docker:29.9.3-dind
      securityContext:
        privileged: true'

NOT_PRIVILEGED_POD='apiVersion: v1
kind: Pod
spec:
  containers:
    - name: dockerd
      image: docker:29.9.3-dind
      securityContext:
        privileged: false'

RUN_AS_ROOT_CONTAINER_POD='apiVersion: v1
kind: Pod
spec:
  containers:
    - name: golang
      image: example.invalid/image:1
      securityContext:
        runAsUser: 0'

RUN_AS_ROOT_POD_LEVEL='apiVersion: v1
kind: Pod
spec:
  securityContext:
    runAsUser: 0
  containers:
    - name: golang
      image: example.invalid/image:1'

HOSTPATH_POD='apiVersion: v1
kind: Pod
spec:
  containers:
    - name: golang
      image: example.invalid/image:1
  volumes:
    - name: modules
      hostPath:
        path: /lib/modules
        type: Directory'

HOST_NETWORK_POD='apiVersion: v1
kind: Pod
spec:
  hostNetwork: true
  containers:
    - name: golang
      image: example.invalid/image:1'

HOST_PID_POD='apiVersion: v1
kind: Pod
spec:
  hostPID: true
  containers:
    - name: golang
      image: example.invalid/image:1'

HOST_IPC_POD='apiVersion: v1
kind: Pod
spec:
  hostIPC: true
  containers:
    - name: golang
      image: example.invalid/image:1'

CAPABILITIES_POD='apiVersion: v1
kind: Pod
spec:
  containers:
    - name: golang
      image: example.invalid/image:1
      securityContext:
        capabilities:
          add: ["SYS_ADMIN"]'

ALLOW_PRIV_ESC_POD='apiVersion: v1
kind: Pod
spec:
  containers:
    - name: golang
      image: example.invalid/image:1
      securityContext:
        allowPrivilegeEscalation: true'

HOST_PORT_POD='apiVersion: v1
kind: Pod
spec:
  containers:
    - name: golang
      image: example.invalid/image:1
      ports:
        - containerPort: 8080
          hostPort: 8080'

SERVICE_ACCOUNT_ALIAS_POD='apiVersion: v1
kind: Pod
spec:
  serviceAccount: prow-pusher
  containers:
    - name: golang
      image: example.invalid/image:1'

NO_ESCALATION_FLAG_POD='apiVersion: v1
kind: Pod
spec:
  containers:
    - name: golang
      image: example.invalid/image:1
      securityContext:
        allowPrivilegeEscalation: false'

PROW_PRIVILEGED='presubmits:
  pingcap/demo:
    - name: pull-e2e
      spec:
        containers:
          - name: dind-daemon
            image: docker:29.9.3-dind
            securityContext:
              privileged: true
          - name: runner
            image: example.invalid/image:1'

PROW_PRIVILEGED_AUTOMOUNT='presubmits:
  pingcap/demo:
    - name: pull-e2e
      spec:
        automountServiceAccountToken: false
        containers:
          - name: dind-daemon
            image: docker:29.9.3-dind
            securityContext:
              privileged: true
          - name: runner
            image: example.invalid/image:1'

PROW_PLAIN='presubmits:
  pingcap/demo:
    - name: pull-unit
      spec:
        containers:
          - name: runner
            image: example.invalid/image:1'

# A template can spell its containers with an alias, or assemble `spec` with a
# merge key. A gate that only accepts a literal sequence node drops the file and
# passes, which is exactly the escape these cases cover.
ALIASED_CONTAINERS_POD='apiVersion: v1
kind: Pod
anchors:
  privileged_containers: &c
    - name: dockerd
      image: example.invalid/image:1
      securityContext:
        privileged: true
spec:
  containers: *c'

MERGED_SPEC_POD='apiVersion: v1
kind: Pod
base: &base
  containers:
    - name: dockerd
      image: example.invalid/image:1
      securityContext:
        privileged: true
spec:
  <<: *base'

UNPARSEABLE_POD='apiVersion: v1
kind: Pod
spec:
  containers: ['

PROW_PERIODIC_HOSTPATH='periodics:
  - name: e2e-kind
    spec:
      containers:
        - name: runner
          image: example.invalid/image:1
      volumes:
        - name: cgroup
          hostPath:
            path: /sys/fs/cgroup
            type: Directory'

# A job folder also holds files that are not Pod specs: the pipeline itself
# (`Jenkinsfile`), the Job DSL, and occasional values files. They carry no
# privilege surface, so the gate skips them — but it has to stay successful
# while doing so. Collecting a candidate used to return the status of "this is
# not a Prow job definition", which aborted the whole gate under `set -e` and
# failed the presubmit with no output at all.
JENKINSFILE_PATH="jenkins/jobs/pingcap/demo/job/Jenkinsfile"
JENKINSFILE_BODY='pipeline {
  agent none
  stages {
    stage("noop") {
      steps {
        echo "noop"
      }
    }
  }
}'

NON_POD_YAML_PATH="jenkins/jobs/pingcap/demo/job/values.yaml"
NON_POD_YAML_BODY='image:
  repository: example.invalid/demo
  tag: "1"'

failed=0
run_case "plain_pod" "pass" "${POD_PATH}" "${PLAIN_POD}" || failed=1
run_case "jenkinsfile_under_jenkins_jobs_is_skipped" "pass" "${JENKINSFILE_PATH}" "${JENKINSFILE_BODY}" || failed=1
run_case "non_pod_yaml_under_jenkins_jobs_is_skipped" "pass" "${NON_POD_YAML_PATH}" "${NON_POD_YAML_BODY}" || failed=1
run_case "secret_env_without_allowlist" "fail" "${POD_PATH}" "${SECRET_ENV_POD}" || failed=1
run_case "secret_env_allowlisted" "pass" "${POD_PATH}" "${SECRET_ENV_POD}" \
  "secret\t${POD_REGEX}\tgithub-token\t2999-12-31\ttest exemption" || failed=1
run_case "secret_volume_without_allowlist" "fail" "${POD_PATH}" "${SECRET_VOLUME_POD}" || failed=1
run_case "secret_volume_allowlisted" "pass" "${POD_PATH}" "${SECRET_VOLUME_POD}" \
  "secret\t${POD_REGEX}\tci-job-params-mono\t2999-12-31\ttest exemption" || failed=1
run_case "non_default_service_account_without_allowlist" "fail" "${POD_PATH}" "${NON_DEFAULT_SA_POD}" || failed=1
run_case "non_default_service_account_allowlisted" "pass" "${POD_PATH}" "${NON_DEFAULT_SA_POD}" \
  "serviceAccount\t${POD_REGEX}\tprow-pusher\t2999-12-31\ttest exemption" || failed=1
run_case "default_service_account_is_fine" "pass" "${POD_PATH}" "${DEFAULT_SA_POD}" || failed=1
run_case "privileged_container" "fail" "${POD_PATH}" "${PRIVILEGED_POD}" || failed=1
run_case "privileged_container_behind_an_alias" "fail" "${POD_PATH}" "${ALIASED_CONTAINERS_POD}" || failed=1
run_case "privileged_container_behind_a_merge_key" "fail" "${POD_PATH}" "${MERGED_SPEC_POD}" || failed=1
run_case "unparseable_template_fails_closed" "fail" "${POD_PATH}" "${UNPARSEABLE_POD}" || failed=1
run_case "privileged_init_container" "fail" "${POD_PATH}" "${PRIVILEGED_INIT_POD}" || failed=1
run_case "privileged_false_is_fine" "pass" "${POD_PATH}" "${NOT_PRIVILEGED_POD}" || failed=1
run_case "allowlisted_container" "pass" "${POD_PATH}" "${PRIVILEGED_POD}" \
  "privileged\t${POD_REGEX}\tdockerd\t2999-12-31\ttest exemption" || failed=1
run_case "allowlist_wildcard_container" "pass" "${POD_PATH}" "${PRIVILEGED_INIT_POD}" \
  "privileged\t${POD_REGEX}\t*\t2999-12-31\ttest exemption" || failed=1
run_case "allowlist_wildcard_check" "pass" "${POD_PATH}" "${PRIVILEGED_POD}" \
  "*\t${POD_REGEX}\tdockerd\t2999-12-31\ttest exemption" || failed=1
run_case "allowlist_wrong_container" "fail" "${POD_PATH}" "${PRIVILEGED_POD}" \
  "privileged\t${POD_REGEX}\tother-container\t2999-12-31\tdoes not match" || failed=1
run_case "allowlist_wrong_path" "fail" "${POD_PATH}" "${PRIVILEGED_POD}" \
  'privileged\t^jenkins/jobs/pingcap/other/job/pod\.yaml$\tdockerd\t2999-12-31\tdoes not match' || failed=1
run_case "expired_allowlist_entry" "fail" "${POD_PATH}" "${PRIVILEGED_POD}" \
  "privileged\t${POD_REGEX}\tdockerd\t2000-01-01\texpired" || failed=1
run_case "valid_through_review_date" "pass" "${POD_PATH}" "${PRIVILEGED_POD}" \
  "privileged\t${POD_REGEX}\tdockerd\t2028-02-29\tleap day" || failed=1
for invalid in never 2999-1-01 2999-12-31extra 2999-13-01 2999-04-31 2100-02-29 ""; do
  run_case "invalid_review_date_${invalid:-empty}" "fail" "${POD_PATH}" "${PRIVILEGED_POD}" \
    "privileged\t${POD_REGEX}\tdockerd\t${invalid}\ttest exemption" || failed=1
done
run_case "invalid_unmatched_entry_without_pod_changes" "fail" "README.md" "docs" \
  "privileged\t${POD_REGEX}\tdockerd\tnever\tinvalid" || failed=1
run_case "invalid_today" "fail" "${POD_PATH}" "${PRIVILEGED_POD}" \
  "privileged\t${POD_REGEX}\tdockerd\t2999-12-31\ttest exemption" "2027-02-29" || failed=1
run_case "allowlist_wrong_check_name" "fail" "${POD_PATH}" "${PRIVILEGED_POD}" \
  "privleged\t${POD_REGEX}\tdockerd\t2999-12-31\ttypo" || failed=1
run_case "allowlist_legacy_four_columns" "fail" "${POD_PATH}" "${PRIVILEGED_POD}" \
  "${POD_REGEX}\tdockerd\t2999-12-31\tlegacy entry without a check column" || failed=1

# The ServiceAccount token is a separate rule: an allowlisted privileged
# container still must not mount it.
run_case "privileged_without_automount" "fail" "${POD_PATH}" "${PRIVILEGED_POD_TOKEN}" || failed=1
run_case "privileged_with_automount_true" "fail" "${POD_PATH}" "${PRIVILEGED_POD_TOKEN_TRUE}" || failed=1
run_case "privileged_allowlisted_without_automount" "fail" "${POD_PATH}" "${PRIVILEGED_POD_TOKEN}" \
  "privileged\t${POD_REGEX}\tdockerd\t2999-12-31\ttest exemption" || failed=1
run_case "automount_allowlisted" "pass" "${POD_PATH}" "${PRIVILEGED_POD_TOKEN}" \
  "privileged\t${POD_REGEX}\tdockerd\t2999-12-31\tdind sidecar\nautomount\t${POD_REGEX}\t*\t2999-12-31\tjob authenticates to the API with this token" || failed=1
run_case "plain_pod_without_automount" "pass" "${POD_PATH}" "${PLAIN_POD}" || failed=1

run_case "run_as_root_container" "fail" "${POD_PATH}" "${RUN_AS_ROOT_CONTAINER_POD}" || failed=1
run_case "run_as_root_pod_level" "fail" "${POD_PATH}" "${RUN_AS_ROOT_POD_LEVEL}" || failed=1
run_case "run_as_root_allowlisted" "pass" "${POD_PATH}" "${RUN_AS_ROOT_POD_LEVEL}" \
  "runAsUser\t${POD_REGEX}\t<pod>\t2999-12-31\tnodejs tooling needs to write root-owned paths" || failed=1

run_case "hostpath_volume" "fail" "${POD_PATH}" "${HOSTPATH_POD}" || failed=1
run_case "hostpath_volume_allowlisted" "pass" "${POD_PATH}" "${HOSTPATH_POD}" \
  "hostPath\t${POD_REGEX}\tmodules\t2999-12-31\tkind needs /lib/modules" || failed=1

# Namespace and node-level grants that are not spelled `privileged`.
run_case "host_network" "fail" "${POD_PATH}" "${HOST_NETWORK_POD}" || failed=1
run_case "host_network_allowlisted" "pass" "${POD_PATH}" "${HOST_NETWORK_POD}" \
  "hostNetwork\t${POD_REGEX}\t<pod>\t2999-12-31\tjob must reach the node itself" || failed=1
run_case "host_pid" "fail" "${POD_PATH}" "${HOST_PID_POD}" || failed=1
run_case "host_pid_allowlisted" "pass" "${POD_PATH}" "${HOST_PID_POD}" \
  "hostPID\t${POD_REGEX}\t<pod>\t2999-12-31\tnode exporter needs the host PID namespace" || failed=1
run_case "host_ipc" "fail" "${POD_PATH}" "${HOST_IPC_POD}" || failed=1
run_case "capabilities_added" "fail" "${POD_PATH}" "${CAPABILITIES_POD}" || failed=1
run_case "capabilities_allowlisted" "pass" "${POD_PATH}" "${CAPABILITIES_POD}" \
  "capabilities\t${POD_REGEX}\tgolang\t2999-12-31\tneeds SYS_ADMIN to mount a loop device" || failed=1
run_case "allow_privilege_escalation_true" "fail" "${POD_PATH}" "${ALLOW_PRIV_ESC_POD}" || failed=1
run_case "allow_privilege_escalation_false_is_fine" "pass" "${POD_PATH}" "${NO_ESCALATION_FLAG_POD}" || failed=1
run_case "host_port" "fail" "${POD_PATH}" "${HOST_PORT_POD}" || failed=1
run_case "service_account_alias" "fail" "${POD_PATH}" "${SERVICE_ACCOUNT_ALIAS_POD}" || failed=1
run_case "service_account_alias_allowlisted" "pass" "${POD_PATH}" "${SERVICE_ACCOUNT_ALIAS_POD}" \
  "serviceAccount\t${POD_REGEX}\tprow-pusher\t2999-12-31\ttest exemption" || failed=1

run_case "prow_privileged" "fail" "${PROW_PATH}" "${PROW_PRIVILEGED}" || failed=1
run_case "prow_privileged_with_automount_only" "fail" "${PROW_PATH}" "${PROW_PRIVILEGED_AUTOMOUNT}" || failed=1
run_case "prow_plain" "pass" "${PROW_PATH}" "${PROW_PLAIN}" || failed=1
run_case "prow_privileged_allowlisted" "pass" "${PROW_PATH}" "${PROW_PRIVILEGED_AUTOMOUNT}" \
  "privileged\t${PROW_REGEX}\tdind-daemon\t2999-12-31\tdind sidecar" || failed=1
run_case "prow_periodic_hostpath" "fail" "${PROW_PATH}" "${PROW_PERIODIC_HOSTPATH}" || failed=1
run_case "prow_periodic_hostpath_allowlisted" "pass" "${PROW_PATH}" "${PROW_PERIODIC_HOSTPATH}" \
  "hostPath\t${PROW_REGEX}\tcgroup\t2999-12-31\tkind needs cgroup" || failed=1

rm -f /tmp/privilege_policy_test.out

if [[ "${failed}" -ne 0 ]]; then
  echo "pod privilege policy tests FAILED" >&2
  exit 1
fi

echo "pod privilege policy tests passed"
