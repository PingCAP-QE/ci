# TiCDC integration test binaries

Every `jenkins/jobs/pingcap/ticdc/**` integration job runs its suites out of a prepared `./bin`. This guide records where each binary comes from, which branch gets which consumer, and what to check when a prepare stage fails.

Implementation: [`libraries/tipipeline/vars/cdc.groovy`](../../libraries/tipipeline/vars/cdc.groovy).

## What each job prepares

| Binary | Source | Cache key |
| --- | --- | --- |
| `cdc`, `cdc.test` | `make integration_test_build` in the checked-out tree | `binary/pingcap/ticdc/it-common/pr-…` |
| `cdc_consumer` | branch with a `consumer:` Makefile target: `make consumer`; legacy branch: the master test image (below) | `…/it-consumer/pr-…` or `…/it-consumer-oci/sha256-<digest>` |
| `cdc_kafka_consumer`, `cdc_storage_consumer`, `cdc_pulsar_consumer` | legacy branch only: a copy of the unified consumer; other repositories (for example `pingcap/tiflow`): `make <target>` | `…/it-<target>/pr-…` |
| `oauth2-server` | `make oauth2_server` (pulsar and legacy pulsar jobs) | `…/it-oauth2-server/pr-…` |
| third-party binaries (`tidb-server`, `pd-server`, `tikv-server`, `tiflash`, `sync_diff_inspector`, `minio`, …) | OCI packages via [`scripts/artifacts/download_pingcap_oci_artifact.sh`](../../scripts/artifacts/download_pingcap_oci_artifact.sh) | n/a |

## Which consumer a branch gets

| PR base | `consumer:` target | Consumer source |
| --- | --- | --- |
| `master`, `release-nextgen-*` | yes | `make consumer` from the checked-out tree, so a PR that changes `cmd/consumer` is exercised by its own binary |
| `release-8.5`, hotfix and other legacy branches | no | the master test image, copied to `cdc_kafka_consumer` / `cdc_storage_consumer` / `cdc_pulsar_consumer` |
| `pingcap-inc/ticdc`, `pingcap/tiflow` | — | unchanged: build from their own tree, so a divergence is never masked by an upstream binary |

Two helpers decide this at build time:

- `hasConsumerTarget()` — `grep -q '^consumer[[:space:]]*:' Makefile` on the checked-out tree;
- `isPingcapTicdc()` — `refs.org == 'pingcap' && refs.repo == 'ticdc'`.

## The master consumer image

- Built only from `pingcap/ticdc` `master`, `linux/amd64`, by `PingCAP-QE/artifacts` (see [PingCAP-QE/artifacts#1247](https://github.com/PingCAP-QE/artifacts/pull/1247)); the per-branch `kafka-consumer` / `pulsar-consumer` / `storage-consumer` images were removed there.
- Reference: `${_JENKINS_OCI_ARTIFACT_HOST_HUB}/pingcap/ticdc/test-images/consumer:master_linux_amd64` (`us-docker.pkg.dev/pingcap-testing-account/hub` by default). The `hub` repository allows anonymous reads, and `crane` ships in the `utils` container, so no extra credentials are needed.
- Contents: `COPY --chmod=755 cdc_consumer /cdc_consumer`, extracted with `crane export … | tar -xOf - cdc_consumer`.
- The tag floats with every master build. That is intentional: legacy branches test against the newest consumer. The binary cache is therefore keyed by the resolved image digest (`crane digest`), so a refreshed image always misses the cache while an unchanged one is shared by every branch and PR instead of being downloaded per commit. Every master refresh leaves one cache entry behind; the cache plugin's retention policy bounds how many survive.
- Flag compatibility is owned by the TiCDC team: `cdc_consumer` has to keep accepting the legacy standalone flags the release branches pass (`--upstream-uri`, `--downstream-uri`, `--config`, `--upstream-tidb-dsn`, `--schema-registry-uri`, `--log-file`, `--log-level`, `--tz`). They were restored in [pingcap/ticdc#7032](https://github.com/pingcap/ticdc/pull/7032).

## No fallback, by design

When the image cannot be resolved or exported, the prepare stage fails. There is no fallback to `make <legacy target>` on the branch: a registry or artifact problem has to be visible, not silently replaced by a locally built binary that tests something else. Fix the image (rebuild from `master`) or revert this behaviour in the library — do not add a silent fallback.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| prepare fails in `crane digest` / `crane export` | `crane manifest <image>` by hand; confirm `_JENKINS_OCI_ARTIFACT_HOST_HUB` points at `us-docker.pkg.dev/pingcap-testing-account/hub` |
| a legacy branch still runs an old consumer | compare the digest printed in the log with `crane digest …`; the image is only refreshed when a `master` build publishes it, so a stalled master build keeps the old digest (and the old cache entry) |
| tests fail with `unknown flag` or changed sink behaviour | the master consumer changed incompatibly; coordinate with TiCDC before merging that master change, then re-run the release branch job |
| a new consumer binary name is needed | add the caller next to `prepareIntegrationTest{Kafka,Storage,Pulsar}ConsumerBinariesWithCacheLock`; the legacy copy path is generated from `legacyBinaryName` |
| copying a branch's binary back into CI | revert the OCI path in `cdc.groovy`; no other file depends on it |

## Verifying locally

```bash
export IMG=us-docker.pkg.dev/pingcap-testing-account/hub/pingcap/ticdc/test-images/consumer:master_linux_amd64
crane digest "$IMG"
crane export "$IMG" - | tar -tvf - | grep cdc_consumer
```

## See also

- [PingCAP-QE/ci#5641](https://github.com/PingCAP-QE/ci/pull/5641) — dynamic `consumer:` routing in the integration cache
- [PingCAP-QE/ci#5652](https://github.com/PingCAP-QE/ci/pull/5652) — reuse the master test image on legacy branches
- The independent `test-tools` build profile publishes the same consumer image on TiCDC master pushes, separately from product release builds. The existing image path and tag are unchanged.
- [PingCAP-QE/artifacts#1247](https://github.com/PingCAP-QE/artifacts/pull/1247) — build `test-images/consumer` on `master` only
- [pingcap/ticdc#7012](https://github.com/pingcap/ticdc/pull/7012) and [#6466](https://github.com/pingcap/ticdc/pull/6466) — add the unified consumer, remove the legacy ones
