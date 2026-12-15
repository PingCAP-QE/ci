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
