# Manual build scenarios

Tibuild sends only `tibuild.scenario` in the HMAC-protected body, with effective
scene default dev and legacy hotfix compatibility. It does not select a GAR.
All nine ordinary manual routes use a present signed body scene as the
authority, independently of the event type prefix, and resolve its registry
from CI deployment configuration. Body/header registry overrides
are rejected or ignored, never consumed.

The `ee-cd/tibuild-build-scenarios` ConfigMap provides `TIBUILD_REGISTRY_DEV`,
`TIBUILD_REGISTRY_HOTFIX` and `TIBUILD_REGISTRY_GSA`. The Trigger Kustomization
uses `postBuild.substituteFrom` to inject this trusted mapping. Missing or
malformed values reject requests; there are no address defaults in application
code or trigger expressions. Only old senders entirely lacking the tibuild object derive dev/hotfix from
their existing event type, using the same CI configuration. Present invalid
metadata is rejected, and legacy GSA types never imply a default dev scene.

Deploy the runtime ConfigMap and substitution wiring before these triggers.
The ordinary routes accept dev/hotfix only. The separate GSA receiver requires
explicit scene metadata, an allowed private fork and a PR event. Unified senders
use only net.pingcap.tibuild.devbuild.{push,pull_request,create}; legacy type
aliases remain until receiver-first rollout completes. No GSA boolean is added.

Validation uses an explicit CI deployment fixture in `tests/fixtures`; tests
change that fixture mapping independently from request metadata and verify
missing-config rejection.

## Linux source checkout

The single-platform Linux receivers use the same rules for all products,
including Serverless. GSA accepts only the PR case. Deploy the clone and
release-version Tasks before enabling the new Trigger expressions.

- Branch pushes fetch the signed `after` commit into the requested local branch.
- Direct commit pushes have `ref == after` and fetch that commit with tags for
  version discovery.
- PRs fetch the signed head SHA into `pull/<number>`. The base branch guides
  plugin selection. Reruns without a base fall back to `pull/<number>`.
  The artifact ref remains `pull/<number>` in either case.
- Tag creates fetch the tag named in the signed body. When present, the
  `ce-paramGitRevision` header must match the checked-out commit. A moved tag
  fails checkout before the build runs.

Native GitHub events, Darwin and legacy all-platform receivers keep their
existing bindings.
