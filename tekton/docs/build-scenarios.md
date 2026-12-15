# Manual build scenario metadata

The tibuild EventListener validates the request-body HMAC before selecting
fake-GitHub triggers. New tibuild senders include this body metadata:

```json
{"tibuild":{"scenario":"hotfix","registry":"us-docker.pkg.dev/pingcap-testing-account/hotfix"}}
```

The sender resolves the GAR base from trusted server configuration. All nine
manual dev/hotfix routes validate the scene, event-type consistency, and GAR
base shape, then bind the signed destination to the existing `registry`
parameter. Headers cannot override that destination. Requests without metadata
keep their existing dev/hotfix defaults for a CI-first rollout.

This receiver migration accepts only `dev` and `hotfix`. GSA requires a separate
registered-source adapter and is rejected by these routes. No new build-control
boolean or destination-selection pipeline parameter is introduced.

Validation:

```sh
deno test --allow-read --allow-write --allow-run --allow-env tekton/tests
```
