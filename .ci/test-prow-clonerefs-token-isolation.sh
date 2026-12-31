#!/usr/bin/env bash
# Check job containers before Prow adds its own utility containers.
set -euo pipefail
cd "$(dirname "$0")/.."
shopt -s globstar nullglob

# Resolve the broker image inherited through aliases and merge keys.
yq --yaml-fix-merge-anchor-to-spec -o=json 'explode(.) | .presubmits // {}' \
  prow-jobs/**/*.yaml prow-jobs/**/*.yml |
  jq -ser '
    def masked($volumes):
      any(.volumeMounts[]?;
        .mountPath == "/var/run/secrets/kubernetes.io/serviceaccount" and
        .readOnly == true and
        (.name as $name | any($volumes[]; .name == $name and .emptyDir != null)));

    def violations:
      .id as $job
      | (.spec.volumes // []) as $volumes
      | (select(.spec.automountServiceAccountToken != true)
         | "\($job): clonerefs needs its token"),
        (select(any($volumes[].projected.sources[]?; has("serviceAccountToken")))
         | "\($job): unexpected projected token"),
        (select(.decoration_config | .oauth_token_secret or .ssh_key_secrets or .github_app_private_key_secret)
         | "\($job): unexpected standing clone credential"),
        ((.spec.containers[], .spec.initContainers[]?)
         | select(masked($volumes) | not)
         | "\($job)/\(.name): expected a read-only emptyDir at the ServiceAccount mount");

    [ .[] | to_entries[] | .key as $repo | .value[]
      | select((.agent // "kubernetes") == "kubernetes")
      | select(.decoration_config.utility_images.clonerefs // "" | contains("prow-clonerefs-broker"))
      | . + {id: "\($repo)/\(.name)"}
    ] as $jobs
    | [$jobs[] | violations]
    | if ($jobs | length) == 0 then error("No broker presubmits found")
      elif length > 0 then error(join("\n"))
      else "Checked \($jobs | length) broker presubmits" end
  '
