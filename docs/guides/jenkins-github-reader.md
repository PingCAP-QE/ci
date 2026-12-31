# Tencent Jenkins private checkouts

Shared checkouts normalize GitHub SSH URLs to HTTPS. Public repositories
use anonymous access and private GitHub repositories use Broker credentials.
Use an anonymous HTTPS URL for other Git hosts. Do not pass `credentialsId`
to `prow.checkoutPeer` or rely on an SSH agent.

Use the reader identity only in a reviewed build template that needs private GitHub dependencies.
Keep separate test Pods and public jobs on their ordinary identity.

```yaml
metadata:
  annotations:
    ci.pingcap.net/sa-token-containers: golang
spec:
  serviceAccountName: github-reader
```

TiDB normally uses `golang` for checkout. The three TiDB PR integration
jobs below use `checkout`. TiFlash uses `runner` for private ticse submodules in `merged_build`,
`merged_build_next_gen` and `merged_unit_test`, as well as in integration
`pod-build.yaml` and unit `pod.yaml`. This includes both
`release-9.0-beta` checkout Pods. Jenkins redirects the legacy SSH submodule
URL to `pingcap/ticse` before Broker authentication. Leave `pod-test.yaml`, `jnlp`, and
`utils` without a reader token. Check all stages referencing a template
before opting in to avoid granting the same identity to later test Pods.

List existing regular container names separated by commas without spaces.
Do not set automount, add a token volume or derive this declaration from job
parameters. Keep templates on reviewed main and load them with readTrusted.
Production Kyverno mounts a rotating 600-second token only in the named
containers. All code in them can use the project's Broker grant. Check the
trust boundary before opting in. The annotation grants no repository access.

Staging receives default with automount disabled. It can exercise scheduling,
exec and cleanup. Private checkouts requiring a reader will not work there.
The CI Replay script rejects reader templates from PRs.

Run `bash .ci/test-jenkins-reader.sh` and
`bash .ci/verify-pod-privilege-policy.sh path/to/pod.yaml`.
Coordinate changes with the
[admission policies](https://github.com/PingCAP-QE/ee-ops/tree/main/apps/tencentcloud/jenkins/post/_base/github-reader).

### Private main repositories

In pingcap-inc, TiDB release-8.5 and enterprise-extensions use `golang`.
The BR, check2 and MySQL matrices unstash into ordinary `pod-test.yaml`
agents. Keep their images in sync with the corresponding main templates.
Both tiflash-scripts jobs run in jenkins-tiflow. Use the UID 1000
`checkout` container for Git, leaving the CentOS runner and inbound
agent without a reader mount. Verify read issuance for the private main
repository and confirm the test agents have no broker-token volume.

### TiDB PR integration jobs

On latest, `pull_integration_common_test`, `pull_integration_ddl_test` and
`pull_integration_mysql_test` share `pingcap/tidb/common/checkout/pod.yaml`.
The reader Pod only fetches `PingCAP-QE/tidb-test` in `checkout` and stashes
the source without Git metadata. Keep PR code, caches and build commands
out of this stage.

The next stage uses `pingcap/tidb/common/build/pod.yaml` to check out the
public TiDB PR and build it in `golang`, download components in `utils`,
and prepare the test stash. Each matrix uses its job-local `pod-test.yaml`.
Build and test Pods run under the default ServiceAccount with token
automount disabled. Each stage has a separate workspace.

### TiDB release-8.1 and release-9.0-beta enterprise checkouts

Only release-8.1 `ghpr_build` and `ghpr_unit_test`, and release-9.0-beta
`pull_build` and `pull_unit_test` need private sources. Both check jobs
and the beta DDL v1 unit job use the public checkout without submodules.

The [tidbRelease helper](../../libraries/tipipeline/vars/tidbRelease.groovy)
merges the PR with the normal isolated cache and validates the extension
gitlink on the build agent. Keep the checkout Pod declaration in the
Jenkinsfile so Replay can identify and exclude production reader jobs.
Inside that Pod, `stashDependencies` fetches the pinned extension from a
fixed repository and optionally the plugin for build jobs. Only source
files return to the regular agent. Verify a cold checkout and enterprise
tests on ordinary builds after merge.

### TiDB MySQL matrix jobs

For latest and release-7.5 `ghpr_mysql_test`, latest
`pull_mysql_test_next_gen` and release-8.5 `pull_mysql_test`, only the checkout agent needs `tidb-test`.
Use `pod.yaml` for checkout and `pod-test.yaml` for the matrix agents
that unstash the checkout. Keep their images in sync when upgrading.
On release-8.5, `pull_unit_test` and `pull_unit_test_ddlv1` use the reader
for private submodules in `golang`. On release-7.5, `ghpr_build`, `ghpr_check` and `ghpr_unit_test` use the
reader for private submodules. Verify Broker issuance against the checkout
Pod IP and check that matrix Pods retain the default SA.

### TiCSE realcluster

Only `pingcap/ticse` triggers the realcluster presubmit. Keep the
`tidbcloud/cloud-storage-engine` Jenkins job path for existing build links
and history. The job checks out `pingcap/ticse` in the
`checkout` container of `pod-main.yaml`. It uses the same image as `utils`
for modern Git support. The CentOS 7 builder has Git 1.8.3.1, which lacks
`--prune-tags` and `GIT_CONFIG_COUNT`. Keep the reader mount out of
`builder`, `utils`, `jnlp` and the separate matrix test Pods.

### TiDB merged jobs

For merged jobs that fetch `PingCAP-QE/tidb-test`, keep checkout and
preparation in `pod.yaml`. Only `golang` gets the reader mount. Use
`pod-test.yaml` for every matrix, including both SQLLogic groups.
The test workers unstash the checkout and run with the default SA.
Node.js uses the same image in both stages, with the image user for
checkout and the existing Node.js runtime settings for tests.

Verify one production build by matching its main Pod IP to a read-only
Broker issuance for `tidb-test`. Check that matrix Pods have neither
the reader annotation nor a `broker-token` volume.

## Private tidb-test pull requests

Across latest and releases 6.5, 7.1 and 8.5, the first agent uses
`jenkins/jobs/pingcap-qe/tidb-test/common/checkout/pod.yaml` for Go builds
or `pod-utils.yaml` when preparation also needs utilities. Only golang
receives the Broker token. The single-agent ghpr_build keeps that identity
through the build. Separate test agents use the job-local pod.yaml without
reader access. Check both agent specs and correlate checkout with a
jenkins-tidb/github-reader contents-read event for PingCAP-QE/tidb-test.

## TiProxy integration jobs

TiProxy matrix jobs use `pingcap/tiproxy/common/checkout/pod.yaml` for
checkout and preparation. Only `checkout` receives the reader token for
`PingCAP-QE/tidb-test`. The `golang` container builds TiProxy and `utils`
downloads binaries. Every matrix, including both SQLLogic groups, uses
the job-local `pod.yaml` to run tests from the stash without the reader.
The single-agent `pull_mysql_connector_test` keeps its own reader template.
Keep the two reader grants in `.ci/pod-privilege-policy-allowlist.txt`
anchored to those exact files. A directory wildcard could authorize a
test Pod to request the same identity.
