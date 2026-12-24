#!/usr/bin/env bash

set -eo pipefail

# Linting via HTTP POST using curl
# curl (REST API)
# Assuming "anonymous read access" has been enabled on your Jenkins instance.
# JENKINS_URL=[root URL of Jenkins controller]
# JENKINS_CRUMB is the CSRF header, with its session in JENKINS_COOKIE_JAR.

function main() {
    local f="$1"
    local -a cookie_args=()
    if [[ -n "${JENKINS_COOKIE_JAR:-}" ]]; then
        cookie_args=(-b "$JENKINS_COOKIE_JAR")
    fi
    printf "validating %s:\t" "$f"
    local result
    result="$(curl -fsS "${cookie_args[@]}" -H "$JENKINS_CRUMB" -F "jenkinsfile=<${f}" "$JENKINS_URL/pipeline-model-converter/validate")"
    echo "$result"
    echo "$result" | grep "successfully validated" >/dev/null || exit 1
}

main "$@"
