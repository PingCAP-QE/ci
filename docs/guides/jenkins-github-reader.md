# Tencent Jenkins private checkouts

Use this only in a reviewed build template that needs private GitHub dependencies.
Keep separate test Pods and public jobs on their ordinary identity.

```yaml
metadata:
  annotations:
    ci.pingcap.net/sa-token-containers: golang
spec:
  serviceAccountName: github-reader
```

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
