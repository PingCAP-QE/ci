# Registered GSA builds

This is an operator-submitted, build-only extension of the existing Linux
Pipeline, initially TiDB on linux/amd64. The common fake-GitHub routes continue
to reject GSA: a registered-source resolver must independently validate current
bot/advisory/fork/PR access and generate a fixed commit/tree request.

The Pipeline takes the existing scene enum `scenario=dev|hotfix|gsa`; there is no
separate GSA mode boolean. Dev/hotfix keep their normal checkout/version/delivery
paths. For GSA, an inline preflight runs before checkout and requires:

- a full SHA, expected tree OID, opaque unique request ID, and a request expiry
  no more than 15 minutes in the future;
- a destination matching the trusted `ee-cd/tibuild-build-scenarios` ConfigMap's
  `gsa` key, with no hardcoded dev/hotfix fallback;
- TiDB/linux/amd64, no external fetch, no forced builder, no App credential path
  or fallback, and empty binary/image publisher endpoints.

Runtime preparation in ee-ops must provision the ConfigMap, `gsa-checkout`
ServiceAccount, and Opaque `gsa-source-token` Secret before use. The source token
workspace binds only to checkout. The dedicated branch uses an ephemeral askpass
helper, disables redirects/hooks/credential fallback, fetches the immutable SHA,
and verifies commit and tree before emitting results. It does not copy the PAT
into Git configuration or the source workspace. Submodules/external fetch are
not enabled by this branch. Compile/image tasks reuse existing runtime trust
and registry identity; no new namespace or sandbox is implied.

GSA versions use `v<core>-gsa.<opaque-request-id>.g<full-sha>` to avoid overwriting
official/hotfix tags, including when the candidate commit itself has a release
tag. Both public delivery Tasks are skipped. Pipeline results expose actual
commit/tree, version and uploaded binary/image references. The operator must
persist the run snapshot and verify artifact digests/checksums before completion.
No product CI tests or test gates run, and private records retain `tests=not_run`.

Read task details, API responses and logs through the existing OIDC-protected
Tekton Dashboard. Verify anonymous denial, logged-in reads and private artifact
retrieval on the actual canary. Never submit real advisory identifiers or source
metadata to public Prow jobs, PR examples, or public log storage.
