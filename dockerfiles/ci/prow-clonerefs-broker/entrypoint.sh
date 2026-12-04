#!/bin/sh
# clonerefs entrypoint that authenticates git through github-token-broker.
#
# Prow's pod decoration can hand clonerefs one of three credentials: a PAT
# (oauth_token_secret), SSH keys (ssh_key_secrets), or a GitHub App private key
# (github_app_private_key_secret). All three are standing credentials living in
# the namespace that executes pull-request code.
#
# This wrapper uses none of them. The pod's own ServiceAccount token is
# exchanged for one repository-scoped, `contents: read` installation token
# (~1h) by the broker, and git only ever sees it through a credential helper:
# it is never written into the clone's remote URL.
set -eu

# Overridable so the shell logic can be exercised off-cluster with stubs.
ko_dir="${KO_APP_DIR:-/ko-app}"

log() { printf 'clonerefs-broker: %s\n' "$*" >&2; }

broker_url="${TOKEN_BROKER_URL:-}"
if [ -z "$broker_url" ]; then
	log "TOKEN_BROKER_URL is unset, delegating to clonerefs without broker auth"
	exec "$ko_dir/clonerefs" "$@"
fi

case "${CLONEREFS_OPTIONS:-}" in
*oauth_token_file*)
	log "WARNING: decoration_config.oauth_token_secret is still set; remove it so no standing token reaches the pod"
	;;
esac

home="${CLONEREFS_BROKER_HOME:-/tmp/clonerefs-broker}"
auth_dir="$home/.git-auth"
mkdir -p "$auth_dir/bin"
cp "$ko_dir/git-credential" "$auth_dir/bin/git-credential"
chmod 0755 "$auth_dir/bin/git-credential"

if "$auth_dir/bin/git-credential" setup \
	-home "$home" \
	-broker-url "$broker_url" \
	-permissions "${CLONEREFS_BROKER_PERMISSIONS:-contents=read}" \
	-hosts "${CLONEREFS_BROKER_HOSTS:-github.com}" \
	-token-file "${CLONEREFS_BROKER_TOKEN_FILE:-/var/run/secrets/kubernetes.io/serviceaccount/token}"; then
	# The helper renders a fragment; git has to include it.
	cat "$auth_dir/gitconfig.fragment" >>"$home/.gitconfig"
	export HOME="$home"
	log "broker credentials configured for $broker_url"
else
	log "broker setup failed, continuing without broker auth (public repositories only)"
fi

# Test hook: hand over to a shell with the broker environment already in place,
# so a smoke test can run `git credential fill` / `git clone` against the same
# setup the real clone would get.
if [ "${CLONEREFS_BROKER_SETUP_ONLY:-0}" = "1" ]; then
	exec /bin/sh "$@"
fi

exec "$ko_dir/clonerefs" "$@"
