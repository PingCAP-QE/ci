# check=skip=SecretsUsedInArgOrEnv
#
# The only ENV below is the broker's endpoint; BuildKit's SecretsUsedInArgOrEnv
# check flags any ENV by name pattern, so skip that check here rather than leave
# a warning in every build log.
#
# clonerefs + github-token-broker git credential helper.
#
# The image replaces `decoration_config.utility_images.clonerefs` on Prow jobs
# that clone private repositories. clonerefs still performs the clone; only the
# credential comes from the broker, so no PAT / SSH key / App private key is
# mounted into the Pod that runs pull-request code.
#
# Both images are pinned by tag: bump the ARG, rebuild, and re-run
# test/smoke.sh. The upstream clonerefs image has no arm64 manifest, so this
# build is linux/amd64 only.
#
#   cd dockerfiles/ci && skaffold build --push=false \
#     --module ci-prow-clonerefs-broker --platform linux/amd64

ARG CLONEREFS_IMAGE=ghcr.io/ti-community-infra/prow/clonerefs:v20250901-6582ce2de
ARG BROKER_HELPER_IMAGE=ghcr.io/pingcap-qe/ee-apps/github-token-broker-git-credential:v2026.10.25-6-g9218dd0

FROM ${BROKER_HELPER_IMAGE} AS broker

FROM ${CLONEREFS_IMAGE}

LABEL org.opencontainers.image.description="clonerefs that authenticates git through github-token-broker instead of a standing credential"
LABEL org.opencontainers.image.licenses=MIT
LABEL org.opencontainers.image.source=https://github.com/PingCAP-QE/ci

COPY --from=broker /ko-app/git-credential /ko-app/git-credential
COPY entrypoint.sh /ko-app/entrypoint.sh
RUN chmod 0755 /ko-app/entrypoint.sh

# The in-cluster gateway route for the broker. It terminates TLS with the
# cluster's public `*.pingcap.net` certificate, so the base image's own CA
# bundle verifies it and no cluster CA has to be baked in. Prow decoration
# cannot inject env into utility containers, so the endpoint lives here.
#
# The host name carries the cluster: `-gcp` here, and the TKE gateway route of
# the same broker uses the `-qcloud` suffix. Until the TKE broker enables its
# TLS listener, a job that runs on `tke-pingcap-cicd` needs a build with that
# host, or the in-cluster service URL plus that cluster's CA.
ENV TOKEN_BROKER_URL=https://github-token-broker-gcp.pingcap.net

ENTRYPOINT ["/ko-app/entrypoint.sh"]
