# Triggers Configuration Guide

This directory contains Tekton trigger configurations for various CI/CD workflows. The triggers handle different GitHub events and Harbor image push events to trigger appropriate pipeline runs.

## Directory Structure

```
triggers/
├── bindings/                  # Trigger bindings
├── templates/                 # Trigger templates
├── triggers/                  # Trigger definitions
│   ├── env-gcp/               # Active triggers for gcp + tencentcloud
│   │   ├── _/                 # Common triggers (incl. darwin macbuild)
│   │   ├── pingcap-inc/       # pingcap-inc org specific triggers
│   │   ├── tikv/              # TiKV org specific triggers
│   ├── env-prod2/             # Legacy prod2 triggers (being retired)
│   │   ├── _/                 # Common triggers for prod2
│   │   ├── PingCAP-QE/        # PingCAP-QE org specific triggers
│   │   ├── ctl/               # ctl TiUP PKG related triggers
│   │   ├── harbor/            # OCI registry related triggers, currently support for Harbor events.
│   │   ├── pingcap/           # PingCAP ORG repositories triggers
│   │   ├── pingcap-inc/       # pingcap-inc org specific triggers
```

> **Environment status (2026-10-21):** `env-gcp/` is the active environment for
> gcp and tencentcloud; darwin builds use the gcp macbuild path. `env-prod2/`
> is being retired — do not add new triggers there.

## Security model

The trigger plane creates PipelineRuns/TaskRuns that clone repositories with
CI credentials, so these invariants are not optional. They are enforced by the
files in this directory and covered by `tekton/tests/trigger-security.test.ts`.

### 1. Request headers are never a trust source

Values read with `header.canonical('ce-param...')` are set by whoever POSTs to
the EventListener. They may select between options that are **already**
authorized, but they must never admit a repository or replace its identity.

- The repository allowlist is always derived from `body.repository.full_name`
  (or `body.repository.owner.login` plus `body.repository.name`).
- Devbuild (fake-github) routes accept **only the allow-listed upstream
  repositories**, matched on the exact `body.repository.full_name`. A renamed
  or temporary fork is rejected: a repository name is not a unique key across
  organisations, so matching on it would let e.g. `attacker/tidb` through.
  Building renamed/temporary forks is intentionally disabled for now — see
  "Known regression" in item 4.
- `ce-paramProduct` never widens the repository allowlist, and it cannot pick
  the component either: every devbuild route derives `component` from the
  allow-listed `body.repository.full_name` (with the `tidbcloud/*` and
  `pingcap/ticse` overrides). The Serverless routes are the only exception —
  there the product *is* the component, so it must name the Serverless
  repository.
- Do **not** require `ce-paramProduct` to equal `body.repository.name`. A
  component legitimately lives in a repository with another name
  (`ticdc-newarch` in `pingcap/ticdc`, `br` / `dumpling` / `tidb-lightning` in
  `pingcap/tidb`, `drainer` / `pump` in `pingcap/tidb-binlog`, `dm` in
  `pingcap/tiflow`), and a caller may pair a component with an explicit
  repository. #5474 added that equality check while hardening the allowlist;
  it rejected those builds without changing what the route would have built,
  and because a rejected event produces no `PipelineRun` the devbuilds sat in
  `PENDING` silently (2026-11-06 .. 2026-11-13, five devbuilds including a
  `ticdc-newarch` hotfix).
- Do not re-introduce a "this repo is allowlisted" header such as
  `ce-paramGithubRepo`. That pattern let any non-allowlisted repository through
  (security finding `655d8930-bebf-4acc-9a20-2eddb0383c20`).

### 2. The clone URL is derived from the allowlisted full name

The `github-{branch-push,pr,tag-create,branch-create}` TriggerBindings build
`git-url` as `https://github.com/$(body.repository.full_name).git`. They never
bind `body.repository.clone_url`, so the repository that is cloned cannot
differ from the repository the CEL allowlist approved
(security finding `afe15663-40ae-4f4b-af1e-9aed7cfddadf`).

### 3. GitHub webhooks are authenticated by HMAC at the EventListener

GitHub App `214286` (`ti-chi-bot`) delivers to Prow, whose `prow-tekton`
external plugin forwards the original payload **and headers** (including
`X-Hub-Signature-256`) to the `github` EventListener. The EventListeners are
deployed from `PingCAP-QE/ee-ops`
(`apps/{gcp,tencentcloud}/tekton/configs/triggers/event-listeners/el-github.yaml`)
and verify the signature with the Tekton `github` interceptor and the
`el-github-webhook` secret (an `ExternalSecret` over the same Secret Manager
key Prow uses, `gcp_prow_github_app_webhook_hmac`).

Signature verification is owned by that deployment, not by this repository.
Every `type: github-*` Trigger here is selected by `el-github`, whose
triggerGroups run the `github` interceptor (`PingCAP-QE/ee-ops` PR #2619, merged
2026-11-04). This repository deliberately does **not** repeat the interceptor on
each Trigger: one place means no drift, and dozens of copies of a security
control make the diff harder to review rather than safer
(security findings `b85e5f9d-8a2d-4639-aad1-f1634f5c4563` and
`f3ff97ab-c1d8-401f-b2c3-6da9a090d0de`).

Invariant to keep: every `type: github-*` Trigger must be selected by
`el-github`. If a new EventListener ever selects these Triggers, it must verify
the GitHub signature too.

**Deployment requirement:** the `el-github-webhook` secret must exist in the
EventListener namespace (`ee-cd`); it is created by `PingCAP-QE/ee-ops`, not by
this repository. If it is missing every webhook Trigger fails closed (events
are dropped) and the EventListener logs `error getting secret`. Do not invent a
secret value and do not remove the `secretRef` to make a non-standard
deployment work.

### 4. Devbuild (fake-github) and other non-GitHub listeners

`fake-github-*` Triggers are selected by the `tibuild` EventListener
(`PingCAP-QE/ee-ops`), which receives CloudEvents from the in-cluster
`tibuild-v2` service. Those events are not GitHub webhooks, but `el-tibuild`
verifies an HMAC-SHA256 over the raw CloudEvent body with the
`el-tibuild-webhook` secret on every triggerGroup (`eventTypes` is deliberately
unset, so the interceptor only checks the signature; `PingCAP-QE/ee-ops` #2653,
merged 2026-11-06). `tibuild-v2` signs every devbuild and hotfix event with the
same secret. Compensating controls on top: the strict allow-listed
`body.repository.full_name` (item 1), the derived clone URL (item 2), and the
fact that the EventListener is a ClusterIP service.

### TiBuild PipelineRun correlation

TiBuild sends the decimal build ID as a string in the signed
`body.tibuild.buildId` field. Each TiBuild Trigger binds it to the
`tibuild.pingcap.net/build-id` label on every resulting PipelineRun, including
all architectures of a single event. The unsigned `ce-subject` header cannot
select a build. Shared templates default the label to an empty string for
ordinary GitHub triggers and older senders. TiBuild can still find historical
runs through their Tekton event IDs.

### Tibuild scene and event type migration

New tibuild senders use only `net.pingcap.tibuild.devbuild.push`,
`net.pingcap.tibuild.devbuild.pull_request`, and
`net.pingcap.tibuild.devbuild.create`. The signed JSON body carries
`tibuild.scenario=dev|hotfix|gsa`; the receiver uses this field to select its
configured GAR destination. Scene headers and scene-prefixed event types do
not override a present body field. A present but invalid scene is rejected.

During receiver-first rollout, old `hotfix.*`/`gsa.pull_request` types remain
accepted by the existing EventListener. Only events without a `tibuild` object
may use the legacy dev/hotfix type fallback. GSA always requires explicit body
metadata, an allowed private fork and a PR event; Serverless remains dev-only.
Deploy these receivers before a unified sender. Keep the old listener type
aliases until upgraded senders are observed healthy; remove them separately.
This changes neither GitHub HMAC verification nor the build Pipeline inputs.

**Known regression (accepted 2026-11-06).** tibuild regularly builds renamed or
temporary forks, and the pre-hardening filter allowed those through the
`ce-paramGithubRepo` escape hatch — i.e. only because of the vulnerability
itself. With the strict `body.repository.full_name` allowlist in place those
builds are now rejected by the triggers. Re-opening fork devbuild needs a
reviewed way to accept a renamed fork, which has not landed yet; the transport
itself is authenticated (see above). Do **not** restore it by matching on
`body.repository.name`.

Remaining work, owned outside this repository: a NetworkPolicy restricting
`el-tibuild` ingress to the tibuild namespace would add defence in depth on top
of the HMAC check.

The `harbor` (`type: image-push`) and `notify` triggers are not GitHub webhooks
either, and their listener authentication is owned by the EventListeners in
`PingCAP-QE/ee-ops`:

- `type: github-issue-comment` triggers are selected by `el-github`, which
  verifies the GitHub HMAC before any triggerGroup runs.
- `type: ce-notify` triggers are selected by `el-notify`. That EventListener
  performs no signature check; its callers are in-cluster delivery tasks
  (`pingcap-deliver-images`, posting to `http://el-notify.ee-cd.svc:8080`), so
  any pod in the cluster can reach it.

Two content controls compensate inside this repository:

- **Issue-comment routes require a bot or a repository member.** `type:
  github-issue-comment` triggers update TCMS from a META block in a comment on
  `tidbcloud/docker-image-controller`. The comment must come from a bot
  (`body.comment.user.type == 'Bot'`) or from a repository `OWNER`/`MEMBER` (`body.comment.author_association`): only the
  image controller posts these results, but a maintainer comments by hand when
  the bot is down, and an arbitrary commenter must not be able to update TCMS.
- **The CloudEvent route has no image allowlist here.** The `images` list in
  `net.pingcap.tibuild.notify.delivery.images.success` holds delivery
  *destination* references (`result.copied` from the publish units, for example
  `gcr.io/pingcap-public/...`, `docker.io/pingcap/...`,
  `uhub.service.ucloud.cn/pingcap/...`, `us.gcr.io/...`). That set comes from
  `packages/delivery.yaml` in `PingCAP-QE/artifacts` and changes with the
  delivery rules, so a registry allowlist in the trigger would silently drop
  legitimate deliveries. The control for this route is listener authentication
  (`el-notify`), which is owned by `PingCAP-QE/ee-ops`.

## How to test CEL interceptors

## Testing CEL Interceptors

To test the CEL (Common Expression Language) interceptors locally:

1. Install the CEL evaluation tool:
```bash
go install github.com/tektoncd/triggers/cmd/cel-eval@v0.20.2
```

2. Test trigger filters using the provided HTTP files in each component directory

## Key Trigger Types

- **GitHub Events**
  - Branch Push (`github-branch-push`)
  - Pull Request (`github-pr`)
  - Tag Creation (`github-tag-create`)
  - Branch Creation (`github-branch-create`)

- **Harbor Events**
  - Image Push (`image-push`)
  - Artifact Push (`artifact-push`)

## Build Profiles

- `release` - Standard release build
- `enterprise` - Enterprise version build
- `enterprise-without-plugins` - Enterprise build without plugins
- `failpoint` - Build with failpoint enabled
- `community` - Community version build
- `fips` - FIPS compliant build
- `rust` - Standalone Rust SQL node (`tidb-server`) for `pingcap/tidb@hparser-integration`; linux amd64/arm64, publishes the `tidb` tiup package to the staging mirror only, builds no container images

## Common Parameters

- `timeout` - Build timeout duration
- `source-ws-size` - Workspace size for source code
- `builder-resources-cpu` - CPU resources for builder
- `builder-resources-memory` - Memory resources for builder
- `profile` - Build profile type
- `component` - Component name
- `os` - Target operating system
- `arch` - Target architecture

## Adding New Triggers

1. Create trigger YAML in appropriate directory
2. Add filter conditions using CEL expressions
3. Define appropriate bindings and template references
4. Add to `kustomization.yaml`
5. Create test HTTP file
6. Test locally before deployment

## Resources

- [Tekton Triggers Documentation](https://tekton.dev/docs/triggers/)
- [Tekton CEL expression extensions](https://tekton.dev/docs/triggers/cel_expressions/)
- [CEL Specification](https://github.com/google/cel-spec)

## TiBuild listener dependency

Deploy the GCP `ee-cd/tibuild` EventListener from ee-ops #3347 and verify
all five groups and the signed scenario overlay before syncing these
Triggers. The listener selects ordinary PR, GSA PR, ordinary push, tag
creation or Refresh. Restore Trigger-level checks before rolling the
listener back to a shared PR selector.

Offline tests run the listener CEL before Trigger filters. Compare the
fixture with the matching ee-ops checkout from the CI repository root.

```sh
deno run --frozen --lock=tekton/tests/deno.lock --allow-read tekton/tests/tibuild-listener.ts ../ee-ops/apps/gcp/tekton/configs/triggers/event-listeners/el-tibuild.yaml
```

For an intentional listener change, add `--allow-write` before the script
path and append `--write` after the YAML path. Review the fixture diff and
rerun the Trigger tests.

## Refresh builds

Dev, Hotfix and Refresh share `net.pingcap.tibuild.devbuild.push`. The GCP
TiBuild listener verifies the body signature before routing
`body.tibuild.scenario == 'refresh'` exclusively to `type: tibuild-refresh`.
Each signed
push specifies one product, edition and OS/architecture in `body.tibuild`.
The branch decides eligibility and `body.after` supplies the checkout SHA,
including on reruns. A product alias such as `br` runs the official component
build (`tidb`), which can publish multiple related artifacts.

The generator copies branch filters, overlays and publishing bindings from
selected GitHub push triggers. It uses the existing single-platform Linux
and MacBuild templates to create one PipelineRun per matching event. Update
the explicit route and product allowlists when adding support for a source.
After editing any selected trigger, regenerate and verify from the repo root.

```sh
deno run --frozen --lock=tekton/tests/deno.lock --allow-read --allow-write tekton/generate-refresh.ts
deno test --frozen --lock=tekton/tests/deno.lock --allow-read tekton/tests/refresh-build.test.ts
```
