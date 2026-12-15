# Manual build scenarios

Tibuild sends only `tibuild.scenario` in the HMAC-protected body, with effective
scene default dev and legacy hotfix compatibility. It does not select a GAR.
All nine manual routes validate the scene against the event type and resolve
its registry from CI deployment configuration. Body/header registry overrides
are rejected or ignored, never consumed.

The `ee-cd/tibuild-build-scenarios` ConfigMap provides `TIBUILD_REGISTRY_DEV`,
`TIBUILD_REGISTRY_HOTFIX` and `TIBUILD_REGISTRY_GSA`. The Trigger Kustomization
uses `postBuild.substituteFrom` to inject this trusted mapping. Missing or
malformed values reject requests; there are no address defaults in application
code or trigger expressions. Old senders without scene metadata still derive
dev/hotfix from their existing event type, using the same CI configuration.

Deploy the runtime ConfigMap and substitution wiring before these triggers.
This receiver accepts dev/hotfix only; GSA remains rejected until its separate
registered-source build adapter is connected. It adds no GSA boolean.

Validation uses an explicit CI deployment fixture in `tests/fixtures`; tests
change that fixture mapping independently from request metadata and verify
missing-config rejection.
