# Manual build scenarios

The GCP TiBuild EventListener verifies the body HMAC, checks the exact
CloudEvent type and routes by the signed `body.tibuild.scenario`. It passes
the value as `extensions.scenario`. Missing or unknown scenarios are rejected
even when a scenario header is present. Ordinary PRs and GSA use separate
selectors, as do ordinary pushes and Refresh. Triggers retain repository,
branch, platform and publishing rules.

| Event type | Ordinary triggers | Dedicated trigger |
| --- | --- | --- |
| `net.pingcap.tibuild.devbuild.push` | dev, hotfix | refresh (branch only) |
| `net.pingcap.tibuild.devbuild.pull_request` | dev, hotfix | gsa (private fork only) |
| `net.pingcap.tibuild.devbuild.create` | dev, hotfix | none |

The nine ordinary routes and GSA resolve their registry from CI deployment
configuration. Refresh uses the official branch bindings. Request headers
cannot override destinations. A registry in the signed metadata is rejected.

The `ee-cd/tibuild-build-scenarios` ConfigMap provides `TIBUILD_REGISTRY_DEV`,
`TIBUILD_REGISTRY_HOTFIX` and `TIBUILD_REGISTRY_GSA`. The Trigger Kustomization
uses `postBuild.substituteFrom` to inject this trusted mapping. Missing or
malformed values reject requests; there are no address defaults in application
code or trigger expressions.

Deploy the runtime ConfigMap and substitution wiring before these triggers.
Verify all senders emit unified event types and signed scenario metadata.
Before downgrading to a legacy sender, restore compatible triggers and the
corresponding EventListener with signature verification enabled.

Validation uses an explicit CI deployment fixture in `tests/fixtures`; tests
change that fixture mapping independently from request metadata and verify
missing-config rejection.

## Linux source checkout

The single-platform Linux receivers use the same rules for all products,
including Serverless. GSA accepts only the PR case.

- Branch pushes fetch the signed `after` commit into the requested local branch.
- Direct commit pushes have `ref == after` and fetch that commit with tags for
  version discovery.
- PRs fetch the signed head SHA into `pull/<number>`. The base branch guides
  plugin selection. Reruns without a base fall back to `pull/<number>`.
  The artifact ref remains `pull/<number>` in either case.
- Tag creates use the tag name from the signed body for both fetch and checkout.
  If the tag moves before the fetch, the build uses its new target.

Native GitHub events, Darwin and legacy all-platform receivers keep their
existing bindings.
