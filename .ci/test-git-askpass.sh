#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
broker="$repo_root/libraries/tipipeline/resources/scripts/git_askpass_broker.sh"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

failures=0
pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1" >&2; failures=$((failures + 1)); }

# run_askpass <script> <prompt> [env assignments...]
run_askpass() {
    local script="$1" prompt="$2"
    shift 2
    # The pipelines write the helper to the workspace and run it with `sh`; do
    # the same so the test does not depend on the file mode in git.
    env -i PATH="$PATH" HOME="$tmp" "$@" sh "$script" "$prompt"
}

expect_reject() {
    local name="$1" script="$2" prompt="$3"
    shift 3
    local out
    if out="$(run_askpass "$script" "$prompt" "$@" 2>"$tmp/err")"; then
        fail "$name (accepted, printed '${out}')"
    else
        pass "$name"
    fi
}

# No broker environment is set: reaching the "TIPIPELINE_BROKER_URL is required"
# error proves the prompt passed the host checks.
broker_reaches_mint() {
    local name="$1" prompt="$2"
    if run_askpass "$broker" "$prompt" 2>"$tmp/err"; then
        fail "$name (unexpectedly succeeded)"
        return
    fi
    if grep -q 'TIPIPELINE_BROKER_URL is required' "$tmp/err"; then
        pass "$name"
    else
        fail "$name (failed before the host checks: $(head -1 "$tmp/err"))"
    fi
}
broker_reaches_mint "accepts github.com" \
    "Password for 'https://x-access-token@github.com/org/repo.git': "
expect_reject "rejects the retired plaintext git-cdn host" "$broker" \
    "Password for 'http://git-cdn.cache.svc:8000/org/repo.git': "
expect_reject "rejects the retired cluster-agnostic git-cdn host" "$broker" \
    "Password for 'https://git-cdn.pingcap.net/org/repo.git': "
broker_reaches_mint "accepts the cluster-scoped git-cdn TLS endpoint" \
    "Password for 'https://git-cdn-qcloud.pingcap.net/org/repo.git': "
expect_reject "rejects a foreign host" "$broker" \
    "Password for 'https://evil.example/org/repo.git': "
expect_reject "rejects plain http to an internet host" "$broker" \
    "Password for 'http://github.com/org/repo.git': "
expect_reject "rejects a fragment that hides the real host" "$broker" \
    "Password for 'https://evil.example#@github.com/org/repo.git': "
expect_reject "rejects a query that hides the real host" "$broker" \
    "Password for 'https://evil.example?x=@github.com/org/repo.git': "
expect_reject "rejects a quoted URL that hides the real host" "$broker" \
    "Password for 'https://evil.example/'https://github.com': "
expect_reject "rejects a quote that moves the allow-listed host into userinfo" "$broker" \
    "Password for 'https://github.com/x'@evil.example/': "
expect_reject "refuses a write-scoped permission request" "$broker" \
    "Password for 'https://github.com/org/repo.git': " \
    TIPIPELINE_BROKER_URL=https://broker.example TIPIPELINE_BROKER_PERMISSIONS='{"contents":"write"}'
broker_reaches_mint "accepts the read-only permission set" \
    "Password for 'https://github.com/org/repo.git': "
expect_reject "ignores non-credential prompts" "$broker" \
    "Enter passphrase for key '/root/.ssh/id_rsa': "

# The broker is always reached through the in-cluster gateway, which presents the
# public *.pingcap.net certificate, so the image's own roots are the trust
# anchor. The helper must never pass --cacert, and a stale
# TIPIPELINE_BROKER_CA_FILE in a caller's environment must not change that.
echo "git_askpass_broker.sh HTTPS trust"
mkdir -p "$tmp/bin"
cat > "$tmp/bin/curl" <<'CURL'
#!/bin/sh
printf '%s\n' "$@" > "$CURL_ARGS_FILE"
[ -z "$DENY" ] || exit 22
printf '{"token":"stub-token"}\n'
CURL
chmod +x "$tmp/bin/curl"

# The helper reads the caller ServiceAccount token before minting.
printf 'caller-token' > "$tmp/sa-token"

broker_mints_without_ca() {
    local name="$1" prompt="$2"
    shift 2
    : > "$tmp/args"
    local out
    if ! out="$(env -i PATH="$tmp/bin:$PATH" HOME="$tmp" CURL_ARGS_FILE="$tmp/args" \
        TIPIPELINE_BROKER_URL="https://broker.example" \
        TIPIPELINE_BROKER_TOKEN_FILE="$tmp/sa-token" \
        "$@" sh "$broker" "$prompt" 2>"$tmp/err")"; then
        fail "$name (unexpected failure: $(head -1 "$tmp/err"))"
        return
    fi
    if [ "$out" != "stub-token" ]; then
        fail "$name (got '$out')"
        return
    fi
    if grep -qx -- '--cacert' "$tmp/args"; then
        fail "$name (curl was given --cacert)"
        return
    fi
    pass "$name"
}

broker_mints_without_ca "trusts the image roots for an https broker" \
    "Password for 'https://x-access-token@github.com/pingcap/tidb.git': "
broker_mints_without_ca "ignores a stale CA file setting" \
    "Password for 'https://x-access-token@github.com/pingcap/tidb.git': " \
    TIPIPELINE_BROKER_CA_FILE="$tmp/stale.crt"

# Exercise real Git prompts in a single scope with a different dependency.
cp "$broker" "$tmp/helper"
chmod +x "$tmp/helper"
fill() {
    printf 'url=https://github.com/%s.git\n\n' "$1" |
        env -i HOME="$tmp" PATH="$tmp/bin:$PATH" GIT_CONFIG_NOSYSTEM=1 \
        GIT_ASKPASS="$tmp/helper" GIT_TERMINAL_PROMPT=0 DENY="${DENY:-}" \
        CURL_ARGS_FILE="$tmp/args" TIPIPELINE_BROKER_URL=https://broker.example \
        TIPIPELINE_BROKER_TOKEN_FILE="$tmp/sa-token" \
        git -c credential.helper= -c credential.useHttpPath=true credential fill
}
for repo in pingcap/tidb pingcap-inc/plugin; do
    fill "$repo" | grep -qx 'password=stub-token'
    grep -Fxq "{\"repo\":\"$repo\",\"permissions\":{\"contents\":\"read\"}}" "$tmp/args"
done
if DENY=yes fill private/denied > "$tmp/out" 2>/dev/null || [ -s "$tmp/out" ]; then
    fail "broker denial must not return a previous credential"
fi
expect_reject "rejects a missing repository" "$broker" "Password for 'https://github.com': " \
    TIPIPELINE_BROKER_URL=https://broker.example TIPIPELINE_BROKER_TOKEN_FILE="$tmp/sa-token" \
    PATH="$tmp/bin:$PATH" CURL_ARGS_FILE="$tmp/args"

[ "$failures" -eq 0 ] || exit 1
echo "git-askpass tests passed."
