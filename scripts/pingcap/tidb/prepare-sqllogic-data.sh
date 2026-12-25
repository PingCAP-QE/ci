#!/usr/bin/env bash
# Prepare the selected SQLLogic corpus paths or fail the matrix cell.
set -euo pipefail

cd "${1:-/git}"
read -r -a paths <<< "${TEST_PATH_STRING:?TEST_PATH_STRING is required}"

have_all_paths() {
    local path
    for path in "${paths[@]}"; do
        if [[ ! -d "sqllogictest/test/${path}" ]]; then
            echo "Missing SQLLogic dataset path: ${path}" >&2
            return 1
        fi
    done
}

if have_all_paths; then
    exit 0
fi

rm -rf -- sqllogictest sqllogictest_v20241212.tar.gz
timeout 60 oras pull "${OCI_ARTIFACT_HOST:?OCI_ARTIFACT_HOST is required}/pingcap/case-data/sqllogic:v20241212"
tar xzf sqllogictest_v20241212.tar.gz
rm -f sqllogictest_v20241212.tar.gz
have_all_paths
