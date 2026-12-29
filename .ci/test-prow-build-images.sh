#!/usr/bin/env bash
# Validate the rendered public presubmit without running the PR build recipe.
set -euo pipefail
cd "$(dirname "$0")/.."

yq -o=json 'explode(.) | .presubmits."ti-community-infra/prow"' \
  prow-jobs/ti-community-infra/prow/presubmits.yaml |
  jq -er '
    map(select(.name == "pull-build-images"))
    | if length != 1 then error("expected one pull-build-images job") else .[0].spec end
    | if .automountServiceAccountToken != false or (.serviceAccountName // "default") != "default"
      then error("image validation must use the default identity without a token") else . end
    | if any(.containers[], .initContainers[]?;
             .securityContext.privileged or .securityContext.allowPrivilegeEscalation != false or
             (.securityContext.capabilities.drop | index("ALL") == null))
         or any(.volumes[]?; .emptyDir == null)
      then error("expected unprivileged containers and only Pod-local scratch volumes") else . end
    | if (.initContainers | length) != 1 or
         any(.initContainers[]?; .restartPolicy != "Always" or .startupProbe.exec == null)
      then error("Prow requires a native sidecar with a startup check for the Node tools") else . end
    | if any(.containers[].volumeMounts[]?; .mountPath == "/tools")
      then error("/tools is reserved for the Prow entrypoint") else . end
    | if (.containers | length) != 1 then error("expected a single build container") else .containers[0] end
    | if any(.env[]?; .name == "NO_DOCKER" and .value == "true")
      then .args[0] else error("Deck must build without Docker") end
    | if contains("make build-tarball") and contains("--platform=all") and
         contains("--oci-layout-path=") and contains("--push=false") and
         (test("--push=true|make (push|build-images)") | not)
      then . else error("expected local single-platform and multi-platform builds") end
  ' | bash -n
