#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT_PATH="${ROOT_DIR}/.ci/verify-prow-job-credentials.sh"

run_case() {
  local name="$1"
  local expect="$2"
  local job_body="$3"
  local allowlist="${4:-}"
  local today="${5:-2026-12-07}"
  local pass=0
  local tmp

  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN
  pushd "${tmp}" >/dev/null

  git init -q
  git config user.email "ci-bot@example.com"
  git config user.name "CI Bot"
  mkdir -p .ci prow-jobs/example
  printf '%s\n' '# no credential keys' >prow-jobs/example/presubmits.yaml
  git add .
  git commit -q -m seed

  printf '%s\n' "${job_body}" >prow-jobs/example/presubmits.yaml
  if [[ -n "${allowlist}" ]]; then
    printf '%s\n' "${allowlist}" >.ci/prow-job-credential-allowlist.txt
  fi
  git add .
  git commit -q -m head

  if [[ "${expect}" == "pass" ]]; then
    if TODAY="${today}" bash "${SCRIPT_PATH}" >/tmp/prow_job_credentials_test.out 2>&1; then
      pass=1
    fi
  elif TODAY="${today}" bash "${SCRIPT_PATH}" >/tmp/prow_job_credentials_test.out 2>&1; then
    :
  else
    pass=1
  fi

  popd >/dev/null

  if [[ "${pass}" -eq 1 ]]; then
    echo "[PASS] ${name}"
    return 0
  fi
  echo "[FAIL] ${name}: expected ${expect}" >&2
  sed 's/^/    /' /tmp/prow_job_credentials_test.out >&2
  return 1
}

OAUTH_JOB='presubmits:
  example/repo:
    - name: pull-test
      decoration_config:
        oauth_token_secret:
          name: github-token'

SSH_JOB='presubmits:
  example/repo:
    - name: pull-test
      decoration_config:
        ssh_key_secrets:
          - github-ssh-secret'

ALLOWLIST='oauth_token_secret	^prow-jobs/example/presubmits\.yaml$	ci-security	2027-05-31	legacy migration'
EXPIRED_ALLOWLIST='oauth_token_secret	^prow-jobs/example/presubmits\.yaml$	ci-security	2026-01-01	expired'

failed=0
run_case "clean_job" "pass" "presubmits: {}" || failed=1
run_case "unallowlisted_oauth_token" "fail" "${OAUTH_JOB}" || failed=1
run_case "unallowlisted_ssh_key" "fail" "${SSH_JOB}" || failed=1
run_case "owned_allowlist" "pass" "${OAUTH_JOB}" "${ALLOWLIST}" || failed=1
run_case "expired_allowlist" "fail" "${OAUTH_JOB}" "${EXPIRED_ALLOWLIST}" || failed=1

rm -f /tmp/prow_job_credentials_test.out

if [[ "${failed}" -ne 0 ]]; then
  echo "Prow job credential policy tests FAILED" >&2
  exit 1
fi

echo "Prow job credential policy tests passed"
