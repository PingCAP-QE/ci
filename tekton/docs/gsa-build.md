# Registered GSA builds

This is an operator-submitted, build-only extension of the existing Linux
Pipeline, initially TiDB on linux/amd64. The common fake-GitHub routes continue
to reject GSA: a registered-source resolver must independently validate current
bot/advisory/fork/PR access and generate a fixed commit/tree request.

The source plan carries only the scene, never a GAR address. The Pipeline takes the existing scene enum `scenario=dev|hotfix|gsa`; there is no
separate GSA mode boolean. Dev/hotfix keep their normal checkout/version/delivery
paths. For GSA, an inline scene resolver runs before checkout and requires:

- a full SHA, expected tree OID, opaque unique request ID, and a request expiry
  no more than 15 minutes in the future;
- a destination resolved exclusively from the trusted `ee-cd/tibuild-build-scenarios`
  ConfigMap's `TIBUILD_REGISTRY_GSA` key; GSA requests omit registry overrides;
- TiDB/linux/amd64, no external fetch, no forced builder, broker authentication enabled and no local credential fallback, and empty binary/image publisher endpoints.

Runtime preparation in ee-ops must provision the ConfigMap and `gsa-checkout`
ServiceAccount, then deploy the GSA credential API and token broker delegation.
No source PAT Secret is mounted into CI. Checkout projects its own short-lived
Kubernetes identity, requests credentials from GitHub token broker, and uses
GSA broker only when App installation discovery returns not found. Its helper
must pass `check-gsa-support` before any credential request; update the helper
release pin after ee-apps publishes the delegation image. GSA PATs are not
cached. The dedicated branch disables redirects/hooks/local credential fallback,
fetches the immutable SHA, and verifies commit/tree before emitting results.
It does not copy the PAT into Git configuration or the source workspace. Submodules/external fetch are
not enabled by this branch. Compile/image tasks reuse existing runtime trust
and registry identity; no new namespace or sandbox is implied.

GSA versions use `v<core>-gsa.<opaque-request-id>.g<full-sha>` to avoid overwriting
official/hotfix tags, including when the candidate commit itself has a release
tag. Both public delivery Tasks are skipped. Pipeline results expose the CI-resolved destination, actual
commit/tree, version and uploaded binary/image references. The operator must
persist the run snapshot and verify artifact digests/checksums before completion.
No product CI tests or test gates run, and private records retain `tests=not_run`.

Read task details, API responses and logs through the existing OIDC-protected
Tekton Dashboard. Verify anonymous denial, logged-in reads and private artifact
retrieval on the actual canary. Never submit real advisory identifiers or source
metadata to public Prow jobs, PR examples, or public log storage.

The resolver runs for all Linux scenes: absent legacy registry inputs resolve
from the CI mapping; existing non-GSA formal callers keep their explicit
registry parameter. Both build Tasks consume the resolved result. Deploy the
ConfigMap before this Pipeline; tibuild has no registry configuration or defaults.
