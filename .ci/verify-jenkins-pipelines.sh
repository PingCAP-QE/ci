#!/usr/bin/env bash

set -eo pipefail

# Linting via HTTP POST using curl
# curl (REST API)
# Assuming "anonymous read access" has been enabled on your Jenkins instance.
# JENKINS_URL=[root URL of Jenkins controller]
# Keep the anonymous session cookie with its CSRF crumb for each validation.
JENKINS_URL="${JENKINS_URL%/}"
JENKINS_COOKIE_JAR="$(mktemp)"
trap 'rm -f "$JENKINS_COOKIE_JAR"' EXIT
JENKINS_CRUMB="$(curl -fsS -c "$JENKINS_COOKIE_JAR" "$JENKINS_URL/crumbIssuer/api/json" |
    jq -er '.crumbRequestField + ": " + .crumb')"
export JENKINS_URL JENKINS_CRUMB JENKINS_COOKIE_JAR
SCRIPT_DIR="$(realpath "$(dirname "${BASH_SOURCE[0]}")")"

discover_pipelines() {
    # Legacy layout: pipelines/**/*.groovy
    if [ -d pipelines ]; then
        find pipelines -name "*.groovy"
    fi
    # New layout: jenkins/jobs/**/Jenkinsfile
    if [ -d jenkins/jobs ]; then
        find jenkins/jobs -name "Jenkinsfile"
    fi
}

if command -v parallel > /dev/null; then
    discover_pipelines | parallel -j4 "$SCRIPT_DIR/verify-jenkins-pipeline-file.sh"
else
    discover_pipelines | xargs -P 4 -n 1 "$SCRIPT_DIR/verify-jenkins-pipeline-file.sh"
fi
