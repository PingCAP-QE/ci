#!/usr/bin/env bash
# Keep test selection/fail-fast/exit independent of testcase reporting.
set -uo pipefail
# Only supported invocations below may request native capture, never a stale env.
unset PD_NATIVE_JSON_DIR
here=$(cd "$(dirname "$0")" && pwd)
runner=${1:?usage: run-unit-tests-with-report.sh 1|2|3}
case "$runner" in 1|2|3) ;; *) exit 2 ;; esac
reporting=0
artifacts=
if [[ -n ${ARTIFACTS:-} ]]; then
    if mkdir -p "$ARTIFACTS" && artifacts=$(mktemp -d "$ARTIFACTS/pd-test-report.XXXXXX"); then
        reporting=1
    fi
fi
if [[ $reporting == 0 ]]; then
    echo 'WARNING: PD testcase artifact directory unavailable; tests still run.' >&2
fi
capture_enabled=$reporting
if [[ $reporting == 1 ]]; then
    python3 "$here/report.py" scope --artifacts "$artifacts" || capture_enabled=0
fi
finish() {
    local code=$1
    trap - EXIT TERM INT
    if [[ $reporting == 1 ]]; then
        local extra=()
        if [[ ${PD_REPORT_EVENT_ONLY:-0} == 1 ]]; then extra+=(--event-only); fi
        python3 "$here/report.py" finish --artifacts "$artifacts" --test-exit "$code" \
            --endpoint "${PD_REPORT_ENDPOINT:-http://cloudevents-server.cs.svc/events}" "${extra[@]}" || \
            echo "WARNING: PD testcase report failed; original test exit=$code" >&2
    fi
    exit "$code"
}
trap 'finish $?' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
mode=legacy
if [[ -f scripts/ci-test-groups.json ]] &&
   jq -e '.layouts.nextgen | length == 3' scripts/ci-test-groups.json >/dev/null; then
    mode=modern
    groups=$runner
else
    first=$(( (runner - 1) * 3 + 1 ))
    last=$(( runner * 3 ))
    if [[ $runner == 3 ]]; then last=10; fi
    groups=$(seq "$first" "$last")
    echo "Using legacy job indices $first-$last: three-runner NextGen layout unavailable."
fi
test_exit=0
for group in $groups; do
    command=(make ci-test-job "JOB_INDEX=$group")
    if [[ $mode == modern ]]; then command+=(JOB_COUNT=3 JOB_LAYOUT=nextgen); fi
    if [[ $capture_enabled == 1 ]]; then
        directory="$artifacts/$group"
        mkdir -p "$directory/native" || echo 'WARNING: native capture directory unavailable' >&2
        # Never use a previous group's JUnit after an early/compile failure.
        snapshot_exit=0
        rm -f junitfile || snapshot_exit=$?
        python3 "$here/report.py" start --artifacts "$artifacts" --group "$group" --mode "$mode" || \
            echo 'WARNING: testcase invocation manifest unavailable' >&2
        PD_NATIVE_JSON_DIR="$directory/native" "${command[@]}" 2>&1 | tee "$directory/console.log"
        codes=("${PIPESTATUS[@]}")
        test_exit=${codes[0]}
        tee_exit=${codes[1]}
        if [[ -f junitfile ]]; then cp junitfile "$directory/junit.xml" || snapshot_exit=$?; fi
        python3 "$here/report.py" end --artifacts "$artifacts" --group "$group" \
            --test-exit "$test_exit" --tee-exit "$tee_exit" --snapshot-exit "$snapshot_exit" || \
            echo 'WARNING: testcase invocation status could not be saved' >&2
    else
        "${command[@]}"
        test_exit=$?
    fi
    if [[ $test_exit != 0 ]]; then break; fi
done
exit "$test_exit"
