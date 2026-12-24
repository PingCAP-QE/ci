#!/usr/bin/env bash
set -euo pipefail
gate="$(cd "$(dirname "$0")" && pwd)/check-pr-content-policy.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
git init -q
git config user.name test
git config user.email test@example.invalid
git commit -qm baseline --allow-empty
base=$(git rev-parse HEAD)
domain=pingcap.net
key="ci.$domain/sa-token-containers"
printf '    %s: builder\n    (.metadata.annotations["%s"] | split(","))\n' "$key" "$key" > good
printf 'value: https://do.%s/jenkins\n' "$domain" >> good
git add good
git commit -qm good
bash "$gate" --base-sha "$base"
printf '%s\n' "https://$key" "$key: https://$key" "ci.$domain/other: x" \
    "url: ci.$domain" ".metadata.annotations[\"$key\"] | https://$key" > bad
printf '%s\n' "https://other.do.$domain/jenkins" "https://do2.$domain/jenkins" >> bad
git add bad
git commit -qm bad
if bash "$gate" --base-sha "$base" > report 2>&1; then exit 1; fi
for line in {1..5}; do grep -Fq "bad:$line: contains forbidden host ci.$domain" report; done
grep -Fq "bad:6: contains forbidden host other.do.$domain" report
grep -Fq "bad:7: contains forbidden host do2.$domain" report
