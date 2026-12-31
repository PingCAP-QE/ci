
# CI Guides

Welcome to PingCAP's CI guides! This section contains detailed documentation and tutorials to help you get the most out of our CI.

## Finding Pipelines for a Specific Repository

For any repository (e.g., TiDB, TiKV, TiFlash), pipelines are organized in the following locations:

- `/prow-jobs/<org>/<repo>/` - Contains trigger configurations
- `/jenkins/jobs/<org>/<repo>/` - Contains Jenkins job definitions and pipeline implementations, one folder per job

For example, TiDB jobs are located at:
- `/prow-jobs/pingcap/tidb/`
- `/jenkins/jobs/pingcap/tidb/`

## How to Modify and Test a Pipeline

### Workflow Diagram

```mermaid
flowchart TD
    A[Identify pipeline to modify] --> B[Copy to staging directory]
    B --> C[Make your changes]
    C --> D[Create PR with changes]
    D --> E[PR is reviewed and merged]
    E --> F[Seed job deploys to staging]
    F --> G[Test in staging environment]
    G --> H{Tests successful?}
    H -->|Yes| I[Create PR to move to production]
    H -->|No| C
    I --> J[Include test results/links in PR]
    J --> K[PR merged to production]

    style A fill:#f5f5f5,stroke:#333,stroke-width:1px
    style H fill:#ffdddd,stroke:#333,stroke-width:2px
    style K fill:#d5ffd5,stroke:#333,stroke-width:2px
```

### Step-by-Step Guide

1. **Locate the job files**:
   - Find the job folder in `/jenkins/jobs/<org>/<repo>/<branch-special>/<job>/`
     (it contains `dsl.groovy`, `Jenkinsfile`, and an optional `pod.yaml` / `pod-<purpose>.yaml`)
   - Identify the Prow job trigger in `/prow-jobs/<org>/<repo>/<branch-special>-<job-type>.yaml`

2. **Make your changes**:
   - Always place your modifications in the corresponding `/staging` directory first
   - Maintain the same directory structure in staging as in production
   - For example, if modifying `/jenkins/jobs/pingcap/tidb/latest/pull_integration_test/Jenkinsfile`,
     place your modified version in `/staging/jenkins/jobs/pingcap/tidb/latest/pull_integration_test/Jenkinsfile`

3. **Test your changes**:
   - After your PR is merged, the seed job (automatically triggered by Prow) will deploy it to the staging CI server
   - Test the pipeline in the staging environment at https://prow.tidb.net/jenkins-staging/
   - Navigate to the corresponding job in the staging environment
   - Trigger a test run manually to verify your changes work as expected

4. **Deploy to production**:
   - Once testing is successful, create a new PR that moves the code from `/staging` to the top-level directories
   - Include links to your successful test jobs in the PR comments
   - After review and approval, your changes will be merged to production

## Jenkins GitHub checkout

Pass the job refs to the shared library. For primary repositories the
optional arguments are timeout (minutes), submodules and Git base URL,
in that order. Use the same arguments with or without the cache lock.
For batch dependencies the library reads the base branch and pull titles
from `REFS`. Remove credential IDs and empty placeholders from old examples.

```groovy
prow.checkoutRefs(REFS, 10) // timeout in minutes
prow.checkoutRefsWithCacheLock(REFS, 5, true) // include submodules
component.checkoutSupportBatch('https://github.com/PingCAP-QE/tidb-test.git', 'tidb-test', REFS)
```

GitHub SSH URLs are normalized to HTTPS. Public repositories use anonymous
Git, including through the configured CDN. Use `checkoutRefs` for both
public and private repositories. The library selects authentication before
rewriting the URL.

For private checkout, configure the existing broker route and grant the
job's reader ServiceAccount read access to the repository. Run checkout in
the container with the projected token. Authentication failures never retry
with a static key or PAT.

## Submodules

Set the boolean after the timeout to `true` to fetch submodules.

- **With the Git token broker** (`GIT_BROKER_ENABLED=true` — the case on every
  Jenkins instance today): every SSH submodule URL is rewritten to HTTPS and the
  broker mints a token per repository. `.gitmodules` is not parsed, and the
  pipeline keeps no allowlist of its own.
- **Without a broker**: recursive checkout fails closed.

Which repositories a pull request may fetch is therefore decided by the broker
policy for the job's caller namespace (`jenkins-tidb`, `jenkins-tiflow`, …) —
not by the pipeline, and not by the contents of `.gitmodules`.

**Adding a submodule means adding it to the broker policy.** A repository that
the policy does not allow fails the fetch closed, with the broker's
`repository is not allowed` message. Update `github-token-broker-policy` (owned
by `PingCAP-QE/ee-ops`) in the same change train as the `.gitmodules` change,
for the caller namespace of every job that builds the repository. Public
submodules need no entry: git only asks for credentials after a `401`, so
anonymous fetches never reach the broker.

Prow presubmits get the same treatment through
[`dockerfiles/ci/prow-clonerefs-broker`](../../dockerfiles/ci/prow-clonerefs-broker/README.md):
the decorated `clonerefs` image mints a per-repository `contents: read` token
from the broker using the Pod's ServiceAccount, so no PAT, SSH key or App
private key has to be mounted into `prow-test-pods`. Its policy caller is that
namespace's ServiceAccount, and the same rule applies: a private repository or
submodule the policy does not list fails the clone at broker time.

## Rolling Out a Shared Library Change

A folder-scoped shared library (`tipipeline`, `tisys`) is cached on the
controller so that builds do not re-clone it every time. The cache lives in
`$JENKINS_HOME/global-libraries-cache/<digest>` with a `<digest>-name.txt`
sibling, is keyed by library name, version and source, and expires after
`refreshTimeMinutes` — 60 in `jenkins/jobs/<org>/aa_folder.groovy`. Only `main`
is cached; a pinned version such as `tipipeline@<sha>` is always fetched.

That window is why a merged library change does not show up immediately: until
the entry expires, builds log `Library tipipeline@main is cached. Copying from
cache.` A build that re-reads the library instead logs
`Caching library tipipeline@main`. Pull-request replays do not need a flush —
`.ci/replay-jenkins-build.sh` pins the library to the head revision, which is
never cached.

To verify a merged change without waiting, flush the entry by hand:

```bash
# what is cached right now
.ci/flush-jenkins-library-cache.sh --context tke-pingcap-cicd --list

# show what a flush would remove
.ci/flush-jenkins-library-cache.sh --context tke-pingcap-cicd \
    --library tipipeline --dry-run

# flush it
.ci/flush-jenkins-library-cache.sh --context tke-pingcap-cicd \
    --library tipipeline --yes
```

The script deletes `global-libraries-cache/<digest>` and its `-name.txt` inside
the controller pod — exactly what the plugin deletes when the window expires —
so the next build re-caches the library from its configured version. It does not
touch the git clone cache under `$JENKINS_HOME/caches`, which the retriever
refreshes on that next fetch.

It reaches the controller with `kubectl exec` and runs only `ls`, `cat` and `rm`
there: no shell, no path supplied by the operator, and the only variable path
segment is a cache digest that must be 64 hex characters. Deleting anything
outside `global-libraries-cache` is not expressible through its arguments.

| Controller | Invocation |
|---|---|
| TKE production (`tke-pingcap-cicd`) | `--context tke-pingcap-cicd` |
| TKE staging (`tke-pingcap-cicd`, same cluster) | `--context tke-pingcap-cicd --pod jenkins-staging-0` |
| GKE prow cluster (`gke_prow`) | `--context gke_prow` |

Notes:

- The digest is an HMAC of name, version and source, so entries cannot be
  selected per folder. Every folder loads `tipipeline@main` from the same
  repository, so flushing by name covers them all.
- A build copying from the cache at the moment of deletion fails, the same way
  an expiry mid-build does. Flush when the controller is quiet.
- Without `--yes` the script asks for confirmation and refuses to run in a
  non-interactive shell.

## Pre-PR Verification for Jenkins Pipeline Changes

When your PR modifies pipeline files under `jenkins/jobs/**` (`Jenkinsfile`), run both static validation and replay tests before requesting review.

### 1. Static Groovy/Jenkinsfile Validation

Run Jenkins pipeline model validation for all Groovy pipelines:

```bash
JENKINS_URL=https://do.pingcap.net/jenkins .ci/verify-jenkins-pipelines.sh
```

This checks syntax/model validity through Jenkins API and is the fastest baseline check.

### 2. Real Replay Test for One Pipeline

Export `JENKINS_USER` and `JENKINS_TOKEN` for the production controller through your credential manager.
Set the endpoint for the following examples and replay one historical build with your local pipeline script:

```bash
export JENKINS_URL=https://do.pingcap.net/jenkins
.ci/replay-jenkins-build.sh \
  --script-file jenkins/jobs/pingcap/tidb/release-8.5/pull_integration_e2e_test/Jenkinsfile \
  --selector lastSuccessfulBuild \
  --verbose
```

Default behavior:
- Waits until queue assignment is finished and prints the new replay build URL.
- Does not wait for final build result unless `--wait` is provided.

### 3. Replay All Changed Pipelines in Current Workspace

Use `--auto-changed` to replay Jenkinsfiles changed directly or through their sibling `pod.yaml` or `pod-<purpose>.yaml` files from git diff:

```bash
.ci/replay-jenkins-build.sh \
  --auto-changed \
  --selector lastSuccessfulBuild \
  --max-replays 20 \
  --verbose
```

Notes:
- If `--base-sha/--head-sha` are not provided, the script uses `origin/main..HEAD` (or `HEAD~1..HEAD` fallback).
- If `${job}/lastSuccessfulBuild` returns `404`, the script logs `skip replay (no historical build)` and continues with the next job.
- At the end, the script prints summary counts, for example:
  - `replay summary: submitted=3, skipped=2, failed=0`

#### Large Replay batches

Automatic Replay checks every candidate against the reviewed base policy.
It counts approved production `github-reader` jobs as skipped, even when
all candidates use that identity. An unapproved template, another policy
violation or a required library job using the reader still fails the run.
Replay runs all eligible jobs up to `--max-replays` (20 by default) and
samples larger eligible sets. Direct Replay still rejects reader jobs.

Required shared-library samples take the first slots. Remaining slots go to
one job per repository per round, preferring `latest`, then higher release
versions and stable path order. The log lists selected and excluded paths.
An oversized batch fails if no eligible sample exists or every sample skips.
A dry-run reports the selection without querying Jenkins build history.

#### Replaying a shared-library change

A change under `libraries/` carries no pipeline script, and a replay replaces the
pipeline script only: the build would still load the library at its default
version (`main`) and pass while running code the pull request never touched.
`--auto-changed` therefore handles library changes differently:

1. It reads the changed libraries from the diff and pins each one to the head
   commit, rewriting `@Library('tipipeline')` to
   `@Library('tipipeline@<head>')` in the replayed script.
2. It also replays the public checkout in `.ci/replay-library-jobs.txt`.
   Keep at least one successful job that loads the library without
   `github-reader`. Replay excludes that production grant. Cover private
   checkout routing in library tests and verify issuance after deployment.
3. While polling the build it reads the progressive log until it confirms
   `Loading library tipipeline@<head>`. Both a matching revision and a
   successful build are required. `--library-version` therefore requires `--wait`.

```bash
.ci/replay-jenkins-build.sh \
  --auto-changed \
  --wait --selector lastSuccessfulBuild \
  --dump-script /tmp/replayed-Jenkinsfile \
  --verbose
```

- The pin relies on the global library allowing its default version to be
  overridden. A pull request from a fork cannot be pinned by commit, because that
  commit is not in `PingCAP-QE/ci` — push the branch to this repository.
- `--dump-script` writes the script that would be submitted (after pod-yaml
  inlining and pinning), which is also how the tests assert the rewrite.
- `@Library([...])` lists with more than one library are refused rather than
  replayed unpinned: only `@Library('name')` and `@Library(['name'])` are
  rewritten.

### 4. PR-Level Automation in Prow

This repository has two related presubmit jobs for pipeline changes:

- `pull-verify-jenkins-pipelines`
  - Validates Jenkins pipeline syntax/model.
  - Triggered by pipeline file changes.
- `pull-verify-k8s-pod-yaml`
  - Verifies pipeline Pod YAML files stay structurally valid Kubernetes Pod manifests: valid YAML, `apiVersion: v1`, `kind: Pod`, a non-empty `spec.containers`, no explicit null nodes, and container images that resolve in their registry.
  - Does not run `kubectl --dry-run` schema validation: field validation is server-side and `--dry-run=server` needs `create pods` RBAC that the presubmit ServiceAccount does not have, so that call was dead code and was removed rather than left as a check that never runs.
  - Runs the gate from the base revision (`.ci/run-policy-gate.sh pod-yaml`) instead of from the pull request's checkout. This Pod runs as the `prow-test-pods/pod-yaml-reader` Kubernetes ServiceAccount so it can resolve images in the private `internal` repository, so a PR that rewrote `.ci/verify-k8s-pod-yaml.sh` would otherwise execute its own script with a Google identity in hand. The templates under test still come from the pull request.
  - `crane` only authenticates from a docker config (it does not read ADC), so the job writes one from the Pod's own metadata token, scoped to `us-docker.pkg.dev`, before running the gate. Without it every `internal` image is reported as `image not found`.
  - Triggered by `jenkins/jobs/**/pod*.yaml`, `.ci/verify-k8s-pod-yaml.sh` or `.ci/run-policy-gate.sh` changes. A PR that only rewrites the gate is checked against every Pod template, not just the changed ones.
- `pull-verify-pod-resource-policy`
  - Fails when a changed `jenkins/jobs/**/pod*.yaml` container declares memory `requests != limits` (or only one of request/limit), enforcing Guaranteed QoS and preventing new OOM/eviction-prone templates.
  - CPU mismatches are reported as warnings only (the Pod stays Burstable).
  - Exemptions are registered in `.ci/pod-resource-policy-allowlist.txt` with format `<path-regex><TAB><container><TAB><review-date><TAB><reason>`; expired entries no longer exempt.
  - Runs `.ci/test-verify-pod-resource-policy.sh` (positive and negative fixtures including allowlist and expiry cases) before the check.
  - Triggered by `jenkins/jobs/**/pod*.yaml` or the policy script/allowlist changes.
- `pull-verify-secret-scan`
  - Triggered only when changed files are in the CI credentials-risk surface:
    `jenkins/**`, `libraries/**`, `prow-jobs/**`, `tekton/**`, `scripts/**` and
    `dockerfiles/**` (`*.groovy|*.yaml|*.yml|*.sh|*.bash`, `Jenkinsfile*`,
    `Dockerfile*`), which is exactly the set of trees
    `.ci/verify-jenkins-credential-policy.sh` scans.
  - Uses pinned scanner image digest and explicit timeout for predictable operations.
  - Runs two fail-fast checks:
    - Jenkins credential policy check (`bash .ci/verify-jenkins-credential-policy.sh`) to block obvious insecure patterns such as secret-like literal assignments, secret value echo, and secret-like env vars with direct `value:` in Prow YAML.
    - Incremental gitleaks check (`.ci/verify-secret-scan.sh`) on `${PULL_BASE_SHA}..${PULL_PULL_SHA}` instead of whole-repo scan.
  - Supports explicit exemptions via `.ci/security-policy-allowlist.txt`:
    - format: `<rule><TAB><path-regex>`
    - supported rules: `hardcoded_literal`, `secret_echo`, `secret_env_plain_value`
    - exemptions should be narrow and path-scoped to avoid broad bypasses.
    - The allowlist is resolved from the repository root and is **not** overridable through an environment variable, so code under check cannot redirect the gate at a permissive file.
- `pull-test-security-policy-scripts`
  - Runs regression tests for `.ci/verify-jenkins-credential-policy.sh` with both positive and negative fixtures.
  - Includes allowlist regression fixtures (allowlisted vs non-allowlisted secret echo).
  - Triggered when `.ci/verify-jenkins-credential-policy.sh`, `.ci/test-verify-jenkins-credential-policy.sh`, or `.ci/security-policy-allowlist.txt` changes.
- `pull-verify-prow-job-credentials`
  - Fails closed when a `prow-jobs/**` YAML file introduces
    `oauth_token_secret` or `ssh_key_secrets`.
  - Current exceptions are explicit, path-scoped, owned and expiring in
    `.ci/prow-job-credential-allowlist.txt`; the file records the remaining
    legacy SSH jobs, the inert `pingcap-inc/tidb` anchor and the postsubmit
    outside the org-token admission selector.
  - Run locally with `bash .ci/test-verify-prow-job-credentials.sh` followed by
    `bash .ci/verify-prow-job-credentials.sh`. A new private presubmit must use
    the digest-pinned broker clonerefs image, enable the Pod ServiceAccount
    token, and remove the old decoration credential.
- `pull-replay-jenkins-pipelines`
  - Optional replay validation using `--auto-changed`.
  - Triggered by changes to a job folder’s `Jenkinsfile`, `pod.yaml`, or `pod-<purpose>.yaml`; pod-only changes replay the sibling Jenkinsfile.
  - Trigger manually in PR comments:
    - `/test pull-replay-jenkins-pipelines`
  - Replays on the production controller and waits for the result. The dedicated Secret supplies only `JENKINS_USER` and `JENKINS_TOKEN`.
