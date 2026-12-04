#!/bin/sh
# Off-cluster smoke test for the clonerefs+broker image.
#
#   1. runs a fake broker on the host;
#   2. builds the image;
#   3. asks the credential helper in the image for a github.com credential and
#      asserts (a) the broker was asked for exactly one repository with
#      contents:read, and (b) git received the minted token.
#
# Requires: docker (daemon running), python3.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$here")
image=${IMAGE:-prow-clonerefs-broker:smoke}
port=${PORT:-18080}

cleanup() {
	[ -n "${broker_pid:-}" ] && kill "$broker_pid" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "== fake broker on 127.0.0.1:$port"
rm -f /tmp/fake-broker-last.json
python3 "$here/fake-broker.py" "$port" &
broker_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
	[ -f /tmp/fake-broker-last.json ] || sleep 0.3
done

if [ "${SMOKE_SKIP_BUILD:-0}" = "1" ]; then
	echo "== using prebuilt image $image"
else
	echo "== build $image"
	docker build --platform linux/amd64 -q -t "$image" "$root" >/dev/null
fi

echo "== credential helper end-to-end"
out=$(docker run --rm --platform linux/amd64 \
	--add-host=host.docker.internal:host-gateway \
	-e TOKEN_BROKER_URL="http://host.docker.internal:$port" \
	-e CLONEREFS_BROKER_SETUP_ONLY=1 \
	-e CLONEREFS_BROKER_TOKEN_FILE=/tmp/sa-token \
	-v "$here/fake-sa-token:/tmp/sa-token:ro" \
	"$image" -c '
		printf "protocol=https\nhost=github.com\npath=PingCAP-QE/ee-infra\n\n" | git credential fill
		echo "--- gitconfig ---"
		cat "$HOME/.gitconfig"
	')

printf '%s\n' "$out"

echo "== assertions"
printf '%s' "$out" | grep -q 'password=ghs_fake_token' ||
	{ echo "FAIL: git did not receive the minted token" >&2; exit 1; }
printf '%s' "$out" | grep -q 'helper = /tmp/clonerefs-broker/.git-auth/bin/git-credential' ||
	{ echo "FAIL: credential helper is not configured in gitconfig" >&2; exit 1; }

[ -f /tmp/fake-broker-last.json ] ||
	{ echo "FAIL: the broker was never called" >&2; exit 1; }
python3 - <<'PY'
import json, sys
body = json.load(open("/tmp/fake-broker-last.json"))
assert body.get("repo") == "PingCAP-QE/ee-infra", body
assert body.get("permissions") == {"contents": "read"}, body
print("broker request:", json.dumps(body))
PY

echo "PASS"
