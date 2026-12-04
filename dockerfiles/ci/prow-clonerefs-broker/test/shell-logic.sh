#!/bin/sh
# Off-cluster check of the wrapper's control flow, with stubs for the two
# binaries. Runs natively on macOS/Linux; the full broker round-trip is covered
# by test/smoke.sh (needs docker) and prow/smoke-job.yaml (needs the cluster).
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$here")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM

mkdir -p "$work/ko-app"

# Stub: renders the same fragment shape the real helper writes.
cat >"$work/ko-app/git-credential" <<'EOF'
#!/bin/sh
while [ $# -gt 0 ]; do
	case "$1" in
	-home) home=$2; shift 2 ;;
	-broker-url) url=$2; shift 2 ;;
	-token-file) token_file=$2; shift 2 ;;
	setup) mode=setup; shift ;;
	*) shift ;;
	esac
done
if [ "${mode:-}" = setup ]; then
	auth="$home/.git-auth"
	mkdir -p "$auth/bin"
	printf '[credential "https://github.com"]\n\thelper =\n\thelper = %s -config %s\n\tuseHttpPath = true\n' \
		"$auth/bin/git-credential" "$auth/config.json" >"$auth/gitconfig.fragment"
	printf 'stub: setup home=%s broker=%s token-file=%s\n' "$home" "$url" "$token_file"
	exit 0
fi
exit 1
EOF

# Stub: reports how it was invoked.
cat >"$work/ko-app/clonerefs" <<'EOF'
#!/bin/sh
printf 'clonerefs: home=%s args=%s\n' "${HOME:-unset}" "$*"
EOF

chmod 0755 "$work/ko-app/git-credential" "$work/ko-app/clonerefs"

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

echo "== 1. broker configured: helper installed, fragment included, args passed through"
out=$(KO_APP_DIR="$work/ko-app" \
	TOKEN_BROKER_URL=https://broker.invalid \
	CLONEREFS_BROKER_HOME="$work/home" \
	CLONEREFS_BROKER_TOKEN_FILE="$work/sa-token" \
	"$root/entrypoint.sh" --cookiefile=/tmp/x 2>"$work/err")
printf '%s\n' "$out"
[ -x "$work/home/.git-auth/bin/git-credential" ] || fail "helper not installed"
grep -q 'helper = .*git-credential -config .*config.json' "$work/home/.gitconfig" ||
	fail "gitconfig has no helper line"
grep -q 'useHttpPath = true' "$work/home/.gitconfig" || fail "gitconfig has no useHttpPath"
grep -q "home=$work/home" <<EOF || fail "clonerefs did not receive HOME"
$out
EOF
grep -q 'args=--cookiefile=/tmp/x' <<EOF || fail "args were not passed through"
$out
EOF
grep -q 'broker credentials configured' "$work/err" || fail "no success log"

echo
echo "== 2. no broker URL: delegate untouched"
out=$(KO_APP_DIR="$work/ko-app" TOKEN_BROKER_URL= "$root/entrypoint.sh" --src-root=/w 2>"$work/err2")
printf '%s\n' "$out"
grep -q 'args=--src-root=/w' <<EOF || fail "delegation dropped args"
$out
EOF
grep -q 'delegating to clonerefs without broker auth' "$work/err2" || fail "no delegation log"
[ ! -e "$work/home2" ] || fail "unexpected setup without broker URL"

echo
echo "== 3. standing token still configured: warn loudly"
CLONEREFS_OPTIONS='{"oauth_token_file":"/secrets/oauth/token"}' \
	KO_APP_DIR="$work/ko-app" \
	TOKEN_BROKER_URL=https://broker.invalid \
	CLONEREFS_BROKER_HOME="$work/home3" \
	"$root/entrypoint.sh" >/dev/null 2>"$work/err3"
grep -q 'oauth_token_secret is still set' "$work/err3" || fail "missing oauth_token_file warning"

echo
echo "PASS"
