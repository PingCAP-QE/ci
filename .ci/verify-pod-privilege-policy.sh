#!/usr/bin/env bash
set -euo pipefail

# Verify that Pod specs do not silently widen the privileged surface.
#
# A privileged container gets every capability and the host devices; a single
# container escape then becomes a node compromise. In CI there is usually a
# legitimate reason (a docker-in-docker sidecar, a kind cluster), but that is a
# decision to write down with an expiry date, not something a new Pod spec
# should be able to add silently.
#
# Two document shapes are covered:
#   * Jenkins agent Pod templates: `jenkins/jobs/**/pod*.yaml`
#     (a Kubernetes Pod manifest, `spec` at the top level)
#   * Prow job definitions: `prow-jobs/**/*.yaml`
#     (`.presubmits.<repo>[].spec`, `.postsubmits.<repo>[].spec`, `.periodics[].spec`)
#
# Twelve checks:
#   1. `securityContext.privileged: true` on a container   -> allowlist
#   2. a `hostPath` volume                                -> allowlist
#   3. UID 0: `runAsUser: 0` on a container or the Pod    -> allowlist
#   4. a Pod spec that runs a privileged container must set
#      `automountServiceAccountToken: false`              -> allowlist
#   5. a container or volume that binds a Secret           -> allowlist
#   6. a `serviceAccountName` other than `default`         -> allowlist
#   7. `hostNetwork: true` on the Pod                      -> allowlist
#   8. `hostPID: true` on the Pod                          -> allowlist
#   9. `hostIPC: true` on the Pod                          -> allowlist
#  10. `securityContext.capabilities.add` on a container   -> allowlist
#  11. `allowPrivilegeEscalation: true` on a container     -> allowlist
#  12. a container port with `hostPort`                    -> allowlist
#
# 7-12 are the same class of grant as 1: they hand over a node-level primitive
# that `privileged` is gated for. hostPID exposes every co-tenant Pod's /proc
# (those Pods hold the clone key and the org token); hostNetwork reaches the
# kubelet and the cloud metadata service; capabilities.add supplies the mount
# and escape primitives; hostPort binds a node port. `allowPrivilegeEscalation`
# is checked only when it is written as `true` — the field defaults to true, so
# flagging its absence would fire on every template and stop being a signal.
#
# Checks 5 and 6 exist because the merge ACL is delegated per OWNERS subtree
# while the Secrets and ServiceAccounts a pod may bind are namespace-wide: a
# SIG approver could otherwise add a job that mounts the Jenkins admin token or
# the org GitHub token without the central approvers seeing it.
#
# Check 4 exists because the projected ServiceAccount token turns a container
# escape into an API-server credential. A privileged container almost never
# needs it (our agents run as the namespace `default` ServiceAccount); a Pod
# that really does authenticate to the API records that in the allowlist.
#
# Scope: with no arguments the files changed between PULL_BASE_SHA and
# PULL_PULL_SHA are checked, so the pre-existing backlog does not block
# unrelated PRs. With file arguments (pre-commit) those files are checked.
#
# Allowlist format (.ci/pod-privilege-policy-allowlist.txt), tab separated:
#   <check>\t<path-regex>\t<subject>\t<review-date>\t<reason>
# <check> is privileged | hostPath | runAsUser | automount, or * for all four.
# <subject> is the container name (a volume name for hostPath, `<pod>` for a
# Pod-level securityContext), or * for any subject. An entry whose review date
# has passed is treated as expired and no longer exempts.

BASE_SHA="${PULL_BASE_SHA:-}"
HEAD_SHA="${PULL_PULL_SHA:-${PULL_HEAD_SHA:-HEAD}}"

usage() {
  cat <<'USAGE'
Check changed Pod specs for unrecorded privileged access.

Usage:
  .ci/verify-pod-privilege-policy.sh [--allowlist FILE] [--today YYYY-MM-DD] [file ...]

With file arguments only those files are checked. Otherwise the Pod templates
and Prow job definitions changed in PULL_BASE_SHA..PULL_PULL_SHA are checked
(PULL_BASE_SHA defaults to HEAD~1).

The allowlist and the expiry clock are command-line options, not environment
variables: this gate is the only thing that stops a delegated OWNERS subtree
from granting itself a namespace-wide Secret or ServiceAccount, so the inputs it
trusts must be visible in the reviewed job definition rather than set by
whatever invokes the script.
USAGE
}

ALLOWLIST_FILE=".ci/pod-privilege-policy-allowlist.txt"
TODAY="$(date -u +%Y-%m-%d)"
file_args=()
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --allowlist)
      ALLOWLIST_FILE="${2:?--allowlist needs a file}"
      shift 2
      ;;
    --today)
      TODAY="${2:?--today needs a date}"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      file_args+=("$1")
      shift
      ;;
  esac
done
set -- "${file_args[@]+"${file_args[@]}"}"

# Check the whole ledger even when only the allowlist changed. Bash read
# collapses adjacent tabs, so an empty date could otherwise become the reason.
# String comparison below requires real, zero-padded calendar dates.
ledger=/dev/null
if [[ -f "${ALLOWLIST_FILE}" ]]; then
  ledger="${ALLOWLIST_FILE}"
fi
LC_ALL=C TODAY="${TODAY}" awk -F '\t' '
  function valid_date(s, y, m, d) {
    if (s !~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/) return 0
    y = substr(s, 1, 4) + 0
    m = substr(s, 6, 2) + 0
    d = substr(s, 9, 2) + 0
    if (y < 1 || m < 1 || m > 12 || d < 1) return 0
    if (m == 2) return d <= 28 + (y % 4 == 0 && (y % 100 != 0 || y % 400 == 0))
    return d <= ((m == 4 || m == 6 || m == 9 || m == 11) ? 30 : 31)
  }
  BEGIN {
    if (!valid_date(ENVIRON["TODAY"])) {
      print "ERROR: --today must be a valid YYYY-MM-DD date"
      exit 2
    }
  }
  /^[[:space:]]*$/ || /^[[:space:]]*#/ { next }
  NF != 5 || $1 !~ /[^[:space:]]/ || $2 !~ /[^[:space:]]/ || $3 !~ /[^[:space:]]/ ||
    !valid_date($4) || $5 !~ /[^[:space:]]/ {
    printf "ERROR: %s:%d: expected 5 nonempty tab-separated fields with a valid YYYY-MM-DD review date in column 4\n", FILENAME, FNR
    exit 1
  }
' "${ledger}" >&2

if ! command -v yq >/dev/null 2>&1; then
  echo "ERROR: yq (mikefarah/yq v4) is required" >&2
  exit 1
fi

# A job folder may keep its agent template under any name — `pod.yaml` is the
# convention, not a constraint the gate can rely on: `pod_label.withCiLabels()`
# loads whatever path the Jenkinsfile names. Treat any YAML under `jenkins/jobs/`
# that parses as a Pod as a template.
#
# Returns 0 for a Pod template, 1 for anything else, and 2 for a file under
# `jenkins/jobs/` that yq cannot parse. 2 is not "not a template": a template
# the gate cannot read is a template whose privileges it cannot bound, so the
# caller must fail rather than skip it.
#
# `explode(.)` resolves anchors, aliases and merge keys first. Without it a
# template written as `containers: *c` does not look like a sequence node to a
# bare yq query, so the file was dropped and, when it was the only changed file,
# the gate printed "No changed Pod specs to check." and passed. Merge keys
# (`<<: *base`) are resolved by yq either way; they are pinned by a test so a
# future tightening of this function cannot regress them.
is_pod_template() {
  local f="$1"
  [[ "$f" == jenkins/jobs/*.yaml || "$f" == jenkins/jobs/*.yml ]] || return 1
  local containers
  if ! containers=$(yq e '(.spec.containers | explode(.)) | type' "${f}" 2>/dev/null); then
    return 2
  fi
  [[ "${containers}" == "!!seq" ]]
}

is_prow_jobs_file() {
  [[ "$1" == prow-jobs/*.yaml || "$1" == prow-jobs/*.yml ]]
}

changed_files=()
unparseable_files=()
collect_candidate() {
  local f="$1"
  [[ -n "${f}" ]] || return 0
  local state=0
  is_pod_template "${f}" || state=$?
  case "${state}" in
    0)
      changed_files+=("${f}")
      ;;
    2)
      unparseable_files+=("${f}")
      ;;
    *)
      # A changed path that is neither a Pod template nor a Prow job
      # definition — `Jenkinsfile`, `dsl.groovy`, `aa_folder.groovy`, a
      # `README.md` — has nothing to check. Collect it when it is a Prow job
      # definition and stay successful otherwise: this function is called from
      # the loops below, which run under `set -e`, so a non-zero status here
      # aborts the whole gate and reports nothing at all.
      if is_prow_jobs_file "${f}"; then
        changed_files+=("${f}")
      fi
      ;;
  esac
  return 0
}

if [[ "$#" -gt 0 ]]; then
  for f in "$@"; do
    collect_candidate "${f}"
  done
else
  [[ -n "${BASE_SHA}" ]] || BASE_SHA="HEAD~1"
  while IFS= read -r line; do
    collect_candidate "${line}"
  done < <(git diff --name-only --diff-filter=d "${BASE_SHA}..${HEAD_SHA}" -- 'jenkins/jobs/**' 'prow-jobs/**' || true)
fi

if [[ "${#unparseable_files[@]}" -gt 0 ]]; then
  for f in "${unparseable_files[@]}"; do
    echo "ERROR: ${f} is under jenkins/jobs/ but is not valid YAML (or not a Pod spec yq can read)" >&2
  done
  echo "ERROR: refusing to skip ${#unparseable_files[@]} unreadable template(s) — a template the gate cannot parse is a template whose privileges it cannot bound" >&2
  exit 1
fi

if [[ "${#changed_files[@]}" -eq 0 ]]; then
  echo "No changed Pod specs to check."
  exit 0
fi

# Print one line per finding: <unit>|<check>|<subject>
# <unit> names the Prow job, or is `<pod>` for a Pod template.
list_violations() {
  local file="$1"
  local document

  if is_pod_template "${file}"; then
    document='[{"unit": "<pod>", "spec": (.spec | explode(.))}]'
  else
    document='
      [
        ((.presubmits // {}) | to_entries[] | .key as $repo | .value[] | {"unit": "presubmit \($repo)/\(.name)", "spec": (.spec), "decoration": (.decoration_config // {})}),
        ((.postsubmits // {}) | to_entries[] | .key as $repo | .value[] | {"unit": "postsubmit \($repo)/\(.name)", "spec": (.spec), "decoration": (.decoration_config // {})}),
        ((.periodics // []) | .[] | {"unit": "periodic \(.name)", "spec": (.spec), "decoration": (.decoration_config // {})})
      ]
    '
  fi

  yq -o=json -I=0 e "${document}" "${file}" 2>/dev/null |
    yq -p=json -r e '
      .[] as $job |
      $job.spec as $spec |
      ((($spec.initContainers // []) + ($spec.containers // []))) as $containers |
      [
        ($containers[] | select((.securityContext.privileged // false) == true) | [$job.unit, "privileged", (.name // "<unnamed>")]),
        # `privileged` is not the only node-level grant. Each of the fields
        # below reaches the same class of primitive: shared kernel/namespace
        # views, extra capabilities, or a listener on the node network. A gate
        # that only reads `privileged` cannot bound what a template actually
        # gets, so they are checked with the same allowlist requirement.
        (($spec.hostNetwork // false) | select(. == true) | [$job.unit, "hostNetwork", "<pod>"]),
        (($spec.hostPID // false) | select(. == true) | [$job.unit, "hostPID", "<pod>"]),
        (($spec.hostIPC // false) | select(. == true) | [$job.unit, "hostIPC", "<pod>"]),
        ($containers[] | select(((.securityContext.capabilities.add // []) | length) > 0) | [$job.unit, "capabilities", (.name // "<unnamed>")]),
        # Only an explicit `true` is a finding: the field defaults to true when
        # it is absent, so flagging absence would fire on every template in the
        # repository and turn the check into noise. An explicit `true` is a
        # decision someone wrote down.
        ($containers[] | select((.securityContext.allowPrivilegeEscalation // false) == true) | [$job.unit, "allowPrivilegeEscalation", (.name // "<unnamed>")]),
        ($containers[] as $c | ($c.ports // [])[]? | select(.hostPort? != null) | [$job.unit, "hostPort", ($c.name // "<unnamed>")]),
        (($spec.volumes // [])[] | select(has("hostPath")) | [$job.unit, "hostPath", (.name // "<unnamed>")]),
        ($containers[] | select((.securityContext.runAsUser // null) == 0) | [$job.unit, "runAsUser", (.name // "<unnamed>")]),
        (select(($spec.securityContext.runAsUser // null) == 0) | [$job.unit, "runAsUser", "<pod>"]),
        (select((($containers | map(select((.securityContext.privileged // false) == true)) | length) > 0)
                and ($spec.automountServiceAccountToken != false))
          | [$job.unit, "automount", "<pod>"]),
        ($containers[] | (.env // [])[]? | select(.valueFrom.secretKeyRef.name? != null) | [$job.unit, "secret", .valueFrom.secretKeyRef.name]),
        ($containers[] | (.envFrom // [])[]? | select(.secretRef.name? != null) | [$job.unit, "secret", .secretRef.name]),
        (($spec.volumes // [])[] | select(.secret.secretName? != null) | [$job.unit, "secret", .secret.secretName]),
        (($spec.volumes // [])[] | (.projected.sources // [])[]? | select(.secret.name? != null) | [$job.unit, "secret", .secret.name]),
        ($spec.serviceAccountName // "" | select(. != "" and . != "default") | [$job.unit, "serviceAccount", .]),
        # `spec.serviceAccount` is the deprecated alias of `serviceAccountName`.
        # The API server still honours it, so a template could bind a
        # non-default identity under a key the gate did not read.
        ($spec.serviceAccount // "" | select(. != "" and . != "default") | [$job.unit, "serviceAccount", .]),
        # The Prow decoration injects its own credentials into the job pod: the
        # SSH key used for the clone, the OAuth token for the GitHub client and
        # the GCS writer key. They are namespace-wide Secrets like any other, so
        # they need the same review.
        ($job.decoration.ssh_key_secrets // [] | .[] | [$job.unit, "secret", .]),
        ($job.decoration.oauth_token_secret.name // "" | select(. != "") | [$job.unit, "secret", .]),
        ($job.decoration.gcs_credentials_secret // "" | select(. != "") | [$job.unit, "secret", .])
      ] | .[] | join("|")
    ' 2>/dev/null || true
}

# Return 0 when the (file, check, subject) triple is exempt, 2 when a matching
# entry has expired, and 1 otherwise. The exempt entry is echoed when it
# matches.
allowlist_status() {
  local file_path="$1"
  local check="$2"
  local subject="$3"

  [[ -f "${ALLOWLIST_FILE}" ]] || return 1

  local expired=0
  local entry_check path_regex allowed_subject review_date _reason
  while IFS=$'\t' read -r entry_check path_regex allowed_subject review_date _reason; do
    [[ -n "${entry_check:-}" ]] || continue
    [[ "${entry_check}" =~ ^[[:space:]]*# ]] && continue
    [[ -n "${path_regex:-}" && -n "${allowed_subject:-}" && -n "${review_date:-}" ]] || continue

    [[ "${entry_check}" == "*" || "${entry_check}" == "${check}" ]] || continue
    [[ "${file_path}" =~ ${path_regex} ]] || continue
    [[ "${allowed_subject}" == "*" || "${allowed_subject}" == "${subject}" ]] || continue

    if [[ "${review_date}" < "${TODAY}" ]]; then
      expired=1
      continue
    fi

    echo "[ALLOWLIST] ${file_path}: ${check} ${subject} exempt (review ${review_date})"
    return 0
  done <"${ALLOWLIST_FILE}"

  [[ "${expired}" -eq 1 ]] && return 2
  return 1
}

violation_message() {
  local check="$1"
  local subject="$2"
  case "${check}" in
    privileged)
      echo "container \"${subject}\": privileged: true without an allowlist entry"
      ;;
    hostPath)
      echo "volume \"${subject}\": hostPath without an allowlist entry"
      ;;
    runAsUser)
      echo "principal \"${subject}\": runAsUser: 0 (root) without an allowlist entry"
      ;;
    automount)
      echo "privileged container reaches the ServiceAccount token: set automountServiceAccountToken: false (or record why it is needed)"
      ;;
    secret)
      echo "secret \"${subject}\": pod binds this Secret without an allowlist entry"
      ;;
    serviceAccount)
      echo "serviceAccount \"${subject}\": pod binds this ServiceAccount without an allowlist entry"
      ;;
    hostNetwork)
      echo "pod \"${subject}\": hostNetwork: true shares the node's network namespace (kubelet, cloud metadata) without an allowlist entry"
      ;;
    hostPID)
      echo "pod \"${subject}\": hostPID: true exposes every co-tenant Pod's /proc without an allowlist entry"
      ;;
    hostIPC)
      echo "pod \"${subject}\": hostIPC: true shares the node's IPC namespace without an allowlist entry"
      ;;
    capabilities)
      echo "container \"${subject}\": securityContext.capabilities.add without an allowlist entry"
      ;;
    allowPrivilegeEscalation)
      echo "container \"${subject}\": allowPrivilegeEscalation: true without an allowlist entry"
      ;;
    hostPort)
      echo "container \"${subject}\": a port with hostPort binds a node port without an allowlist entry"
      ;;
  esac
}

echo "Checking pod privilege policy on ${#changed_files[@]} changed file(s)"

failed=0
allowlisted=0
for file in "${changed_files[@]}"; do
  [[ -f "${file}" ]] || continue

  if ! yq e '.' "${file}" >/dev/null 2>&1; then
    echo "[BLOCK] ${file}: invalid YAML" >&2
    failed=1
    continue
  fi

  while IFS='|' read -r unit check subject; do
    [[ -n "${check:-}" ]] || continue

    where="${file}"
    [[ "${unit}" != "<pod>" ]] && where="${file} (${unit})"

    rc=0
    allowlist_status "${file}" "${check}" "${subject}" || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
      allowlisted=$((allowlisted + 1))
    elif [[ "${rc}" -eq 2 ]]; then
      echo "[BLOCK] ${where}: $(violation_message "${check}" "${subject}") — allowlist entry expired, renew or remove it" >&2
      failed=1
    else
      echo "[BLOCK] ${where}: $(violation_message "${check}" "${subject}")" >&2
      echo "        add: ${check}\\t<path-regex>\\t${subject}\\t<review-date>\\t<reason> to ${ALLOWLIST_FILE}" >&2
      failed=1
    fi
  done < <(list_violations "${file}")
done

if [[ "${failed}" -ne 0 ]]; then
  echo "Pod privilege policy violations found. See ${ALLOWLIST_FILE} to record an exemption." >&2
  exit 1
fi

echo "Pod privilege policy check passed (${allowlisted} allowlisted finding(s))."
