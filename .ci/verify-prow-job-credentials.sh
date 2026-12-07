#!/usr/bin/env bash
set -euo pipefail

# Prow decoration credential policy.
#
# A Prow job that runs pull-request code must not introduce a standing clone
# credential through decoration_config. The broker-based clonerefs image is the
# default path. Narrow, owned exceptions are recorded in the reviewed
# allowlist, with an expiry date and a reason.

if ! git rev-parse --show-toplevel >/dev/null 2>&1; then
  echo "ERROR: not inside a git work tree" >&2
  exit 1
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "${REPO_ROOT}"

ALLOWLIST_FILE="${REPO_ROOT}/.ci/prow-job-credential-allowlist.txt"
TODAY="${TODAY:-$(date -u +%F)}"

usage() {
  echo "usage: .ci/verify-prow-job-credentials.sh [--today YYYY-MM-DD] [prow-jobs/*.yaml ...]" >&2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --today)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      TODAY="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --*)
      usage
      exit 2
      ;;
    *)
      break
      ;;
  esac
done

if [[ ! "${TODAY}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  echo "ERROR: invalid review date: ${TODAY}" >&2
  exit 2
fi

if [[ -f "${ALLOWLIST_FILE}" ]]; then
  # Fail closed on malformed entries. In particular, every exception must have
  # an owner, an expiry date and a human-readable reason.
  if ! awk -F '\t' '
    /^[[:space:]]*$/ || /^[[:space:]]*#/ { next }
    NF != 5 || ($1 != "oauth_token_secret" && $1 != "ssh_key_secrets") ||
      $2 == "" || $3 == "" || $4 !~ /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/ || $5 == "" {
      printf "invalid allowlist entry at line %d (expected 5 tab-separated columns)\n", NR
      bad = 1
    }
    END { exit bad }
  ' "${ALLOWLIST_FILE}"; then
    echo "ERROR: malformed Prow job credential allowlist: ${ALLOWLIST_FILE}" >&2
    exit 1
  fi
fi

is_allowlisted() {
  local rule="$1"
  local path="$2"

  [[ -f "${ALLOWLIST_FILE}" ]] || return 1

  while IFS=$'\t' read -r allow_rule path_regex owner expiry reason; do
    [[ -n "${allow_rule}" && "${allow_rule}" != \#* ]] || continue
    [[ "${allow_rule}" == "${rule}" ]] || continue
    [[ -n "${owner}" && -n "${reason}" ]] || continue
    [[ "${expiry}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || continue
    [[ "${expiry}" < "${TODAY}" ]] && continue
    [[ "${path}" =~ ${path_regex} ]] || continue
    return 0
  done < "${ALLOWLIST_FILE}"

  return 1
}

files=()
if [[ $# -gt 0 ]]; then
  for file in "$@"; do
    file="${file#./}"
    [[ "${file}" == prow-jobs/*.yaml || "${file}" == prow-jobs/*.yml ]] || continue
    [[ -f "${file}" ]] || continue
    files+=("${file}")
  done
else
  while IFS= read -r -d '' file; do
    files+=("${file}")
  done < <(find prow-jobs -type f \( -name '*.yaml' -o -name '*.yml' \) -print0)
fi

if [[ ${#files[@]} -eq 0 ]]; then
  echo "No Prow job YAML files to check."
  exit 0
fi

failed=0
findings=0
for file in "${files[@]}"; do
  while IFS= read -r match; do
    [[ -n "${match}" ]] || continue
    line_number="${match%%:*}"
    content="${match#*:}"
    if [[ "${content}" == *oauth_token_secret* ]]; then
      rule="oauth_token_secret"
    else
      rule="ssh_key_secrets"
    fi
    findings=$((findings + 1))

    if is_allowlisted "${rule}" "${file}"; then
      echo "[ALLOWLIST] ${file}:${line_number}: ${rule}"
    else
      echo "[BLOCK] ${file}:${line_number}: ${rule} requires an owned, unexpired exception" >&2
      failed=1
    fi
  done < <(
    rg -n --no-heading --color never \
      '^[[:space:]]*(oauth_token_secret|ssh_key_secrets):[[:space:]]*' "${file}" || true
  )
done

if [[ "${failed}" -ne 0 ]]; then
  echo "Prow job credential policy failed (${findings} finding(s))." >&2
  exit 1
fi

echo "Prow job credential policy passed (${findings} finding(s), all allowlisted)."
