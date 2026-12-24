#!/bin/sh
# GIT_ASKPASS implementation backed by the in-cluster GitHub token broker.
#
# Git invokes this script as: <script> "Username for 'https://github.com/org/repo.git': "
# The script requests a GitHub App installation token for the
# repository in the prompt and prints the credential git asked for. The App
# private key never reaches the agent: the pod ServiceAccount is the identity.
#
# Environment:
#   TIPIPELINE_BROKER_URL          broker base URL (required)
#   TIPIPELINE_BROKER_PERMISSIONS  JSON permissions, default {"contents":"read"}
#   TIPIPELINE_BROKER_TOKEN_FILE   caller ServiceAccount token path
#
# The broker is always reached through the in-cluster gateway, which presents the
# public `*.pingcap.net` certificate the image already trusts, so no CA bundle is
# involved: curl uses the image's own roots and nothing here can replace them.
set -eu

prompt="${1-}"
case "${prompt}" in
    Username*) field=username ;;
    Password*) field=password ;;
    *) exit 1 ;;
esac

# Only GitHub is answered. The pod ServiceAccount is the identity the broker
# trusts, so a prompt for any other host would hand a freshly minted token to
# that host: a `.gitmodules` entry or a rewritten remote can point anywhere.
#
# The cache host names the cluster that serves it (`-qcloud`, `-gcp`): this
# library runs on both clusters, so both names are listed. A new cluster adds
# its own name here; there is no wildcard.
ALLOWED_HOSTS='github.com git-cdn-qcloud.pingcap.net git-cdn-gcp.pingcap.net'

# Extract the URL git quotes in the prompt: `... for '<url>': `. Strip exactly
# that wrapper and refuse any URL that still contains a quote. Matching the
# "last pair of quotes" instead is attacker controlled: a remote whose URL
# contains a `'` makes git print
#   Password for 'https://evil.example/'https://github.com':
# and a last-quote match would mint a github.com token for a request git sends
# to evil.example.
url=""
case "${prompt}" in
    *" for '"*"': "*)
        url="${prompt#* for \'}"
        url="${url%\': *}"
        ;;
esac
if [ -z "${url}" ]; then
    url="${prompt}"
fi

# A quote makes the URL boundary ambiguous; a query or a fragment can smuggle
# an `@` that would look like userinfo.
case "${url}" in
    *"'"* | *"?"* | *"#"* | *' '* | *"	"*)
        echo "git-askpass(broker): refusing a credential URL with a quote, query, fragment or whitespace: '${url}'" >&2
        exit 1
        ;;
esac

scheme=""
case "${url}" in
    *"://"*) scheme="${url%%://*}" ;;
esac
rest="${url#*://}"
authority="${rest%%/*}"
host="${authority##*@}" # anything before the last '@' is userinfo
case "${host}" in
    '' | *[!A-Za-z0-9.:-]*)
        echo "git-askpass(broker): refusing a malformed credential URL: '${url}'" >&2
        exit 1
        ;;
esac
host="${host%%:*}" # drop the port
host=$(printf '%s' "${host}" | tr '[:upper:]' '[:lower:]')

# Every allowed host must be reached over https (or ssh for the direct-GitHub
# path). The cache used to be exempt because it was only reachable as plain HTTP
# inside the cluster; it serves TLS now and its plaintext port is gone.
if [ -n "${scheme}" ] && [ "${scheme}" != "https" ] && [ "${scheme}" != "ssh" ]; then
    echo "git-askpass(broker): refusing to send the credential over '${scheme}' to '${host}'" >&2
    exit 1
fi

allowed=0
for candidate in ${ALLOWED_HOSTS}; do
    if [ "${host}" = "${candidate}" ]; then
        allowed=1
        break
    fi
done
if [ "${allowed}" -ne 1 ]; then
    echo "git-askpass(broker): refusing to mint a token for host '${host:-<unknown>}' (not an allow-listed Git host)" >&2
    exit 1
fi

broker_url="${TIPIPELINE_BROKER_URL:?TIPIPELINE_BROKER_URL is required}"
# Brace literals cannot be used inside ${VAR:-...} (the shell closes the
# expansion at the first '}'), so default them explicitly.
permissions="${TIPIPELINE_BROKER_PERMISSIONS-}"
[ -n "${permissions}" ] || permissions='{"contents":"read"}'
# The caller runs pull-request code, so it can set this variable. Cap it at the
# read-only set dependency fetching needs instead of forwarding whatever it asks
# for to the broker: "contents: write" would let PR code push to the repository.
normalized=$(printf '%s' "${permissions}" | tr -d '[:space:]')
if [ "${normalized}" != '{"contents":"read"}' ]; then
    echo "git-askpass(broker): refusing permissions '${permissions}'; only {\"contents\":\"read\"} is allowed" >&2
    exit 1
fi
permissions='{"contents":"read"}'
token_file="${TIPIPELINE_BROKER_TOKEN_FILE:-/var/run/secrets/kubernetes.io/serviceaccount/token}"

# Git supplies the actual repository via credential.useHttpPath. Authorize
# each request at the broker, including nested submodules.
repo=${rest#*/}
repo=${repo%/}
repo=${repo%.git}
case "$repo" in
    *[!A-Za-z0-9_./-]*|*/*/*|/*|*/|.|..|./*|../*|*/.|*/..) exit 1 ;;
esac
if [ "$rest" = "$authority" ] || [ "$repo" = "${repo#*/}" ]; then
    echo "git-askpass(broker): cannot determine owner/repository from '${prompt}'" >&2
    exit 1
fi

mint_token() {
    # The pod ServiceAccount token is the caller identity: without it the broker
    # has nothing to verify, and `cat` failing here would only reach the user as
    # "unable to read askpass response" plus git's "could not read Username".
    if [ ! -r "${token_file}" ]; then
        echo "git-askpass(broker): cannot read the caller ServiceAccount token at ${token_file}; a broker-authenticated checkout needs the Pod to mount it (check automountServiceAccountToken)" >&2
        exit 1
    fi
    caller=$(cat "${token_file}")
    response=$(curl -fsS --max-time 10 -X POST "${broker_url}/v1/token" \
        -H "Authorization: Bearer ${caller}" \
        -H 'Content-Type: application/json' \
        -d "{\"repo\":\"${repo}\",\"permissions\":${permissions}}") || exit 1
    token=$(printf '%s' "${response}" \
        | sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
    if [ -z "${token}" ]; then
        echo "git-askpass(broker): broker response has no token for ${repo}" >&2
        exit 1
    fi
    printf '%s' "${token}"
}

case "${field}" in
    username) printf '%s\n' 'x-access-token' ;;
    password) mint_token ;;
esac
