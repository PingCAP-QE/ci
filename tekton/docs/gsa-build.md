# GSA builds through tibuild events

Tibuild resolves the private fork ref to a fixed SHA and sends its normal signed
synthetic GitHub event with `scenario=gsa`. The existing EventListener verifies
the HMAC; `fake-github-gsa` handles only pull-request events, validates the derived upstream
against the existing hotfix repository boundary, selects the configured
`TIBUILD_REGISTRY_GSA`, and invokes the
existing `pingcap-build-package-linux` Pipeline.

The small inline run template omits the legacy SSH/PAT workspace and selects the
existing `github-bot` ServiceAccount for checkout, after its old PAT/SSH Secret
associations are removed by ee-ops#3122. The same clone Task uses the published
GitHub token broker helper and default Kubernetes ServiceAccount token path.
The broker prefers App installation coverage, then delegates registered private
forks to GSA broker. GSA credentials are never cached or stored in a CI Secret.

Build Tasks and version generation are unchanged. The Pipeline receives the
existing repository/ref/SHA/registry inputs; it has no GSA request ID, tree,
request-expiry or scene-resolver Task. Empty publisher URLs retain the existing
manual-build behavior: TiUP publishing is skipped, while image delivery still
uses the legacy exact-source-repository rules. Those rules must not include the
private security GAR. Ordinary automatic build bindings keep their original
registries. Fixed-SHA fetching preserves reruns after a PR force-push.

Deploy the receiver and HMAC listener configuration before enabling tibuild GSA
requests. Keep task/API/log/artifact reads authenticated. Do not submit the old
operator-generated PipelineRun plans: tibuild is the submission/record entry point.

Repository/component/resource/profile mapping follows the existing hotfix Linux
route, including its aliases and amd64/arm64 targets. Tibuild uses its configured
product/edition/platform policy rather than a GSA-only TiDB catalogue. Darwin
MacBuild credential delegation is a separate receiver prerequisite; this change
does not claim that its private-source checkout is ready.

GSA submissions require `pull/<positive PR number>`; branch/tag/commit inputs
are rejected before source reads or build records. Only the pull-request listener
group admits GSA. Reruns retain the PR identity and recorded head SHA.

TiDB Enterprise checkout honors an explicit `pluginGitRef` first. Otherwise
it resolves the plugin from the PR target branch in `git-ref`, as for ordinary
PR builds. The refspec fetches the recorded SHA into a local
`refs/devbuild/pull/<number>` ref. The version Task reads the PR number from
that destination so artifact tags retain the original PR identity.

If tibuild omits the target branch on rerun, `git-ref` falls back to
`pull/<number>`. Checkout can recover the patch branch from a dated hotfix
tag on the pinned source. If that tag is unavailable, submit a new request
with an explicit plugin ref. Pin the plugin SHA for reproducible plugin builds.
