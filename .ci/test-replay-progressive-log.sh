#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/replay-jenkins-build.sh"

fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
sha=ece86e3fcb67eeafa5ec5c2756380c1e7dcf8b7e
LIBRARY_PINS=("tipipeline=$sha")
api_get() {
    case "$1" in
        */api/json\?*)
            if [[ -e "$fixture/loaded" ]]; then
                echo "{\"building\":false,\"result\":\"$result_code\"}"
            else
                echo '{"building":true}'
            fi ;;
        */logText/progressiveText\?start=0)
            echo read >>"$fixture/reads"
            [[ -e "$fixture/ready" ]] || { touch "$fixture/ready"; return 0; }
            touch "$fixture/loaded"
            [[ "$revision" != unavailable ]] || return 1
            printf 'Loading library tipipeline@%s:libraries/tipipeline/\r\n' "$revision" ;;
        *) exit 1 ;;
    esac
}

run() (
    local revision="$1" result_code="$2"
    rm -f "$fixture"/{reads,ready,loaded}
    wait_build_result https://jenkins.example/1 5 0
)

run "$sha" SUCCESS
[[ "$(wc -l <"$fixture/reads")" -eq 2 ]]
if run "${sha}0" SUCCESS; then exit 1; fi
if run unavailable SUCCESS; then exit 1; fi
if run "$sha" FAILURE; then exit 1; fi
echo "Replay progressive log checks passed."
