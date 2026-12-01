import groovy.transform.Field

// GitHub URL forms this library rewrites to git-cdn or scopes a credential for:
//   git@github.com:owner/repo(.git)
//   https://github.com/owner/repo(.git)
//   ssh://git@github.com/owner/repo(.git)
@Field private static final String GITHUB_URL_PATTERN =
    /^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([^\/\s]+)\/([^\/\s]+?)(\.git)?$/

def checkoutRefsWithCacheLock(refs, timeout = 5, credentialsId = '', withSubmodule = false, gitBaseUrl = 'https://github.com') {
    final lockResource = getCacheKey('git', refs)
    lock(lockResource) {
        checkoutRefsWithCache(refs, timeout, credentialsId, withSubmodule, gitBaseUrl)
    }
}

def checkoutRefsWithCache(refs, timeout = 5, credentialsId = '', withSubmodule = false, gitBaseUrl = 'https://github.com') {
    final cacheKey = getCacheKey('git', refs)
    final restoreKeys = getRestoreKeys('git', refs)
    cache(path: "./", includes: '**/*', key: cacheKey, restoreKeys: restoreKeys) {
        retry(2) {
            checkoutRefs(refs, credentialsId, timeout, withSubmodule, gitBaseUrl)
        }
    }
}

def checkoutRefs(refs, credentialsId = '', timeout = 5, withSubmodule = false, gitBaseUrl = 'https://github.com') {
    checkoutSpec(refsToSpec(refs, credentialsId, timeout, withSubmodule, gitBaseUrl))
}

/*
 * Let Git try an anonymous request first and provide a GitHub App installation
 * token minted by the in-cluster token broker only after the server asks for
 * credentials. The App private key stays in the broker; the agent only proves
 * its identity with the pod ServiceAccount token.
 *
 * Works for both transports the library uses: direct HTTPS to GitHub, and the
 * TKE git-cdn rewrite, because git-cdn forwards the BasicAuth header to GitHub.
 *
 * cfg:
 *   repo        owner/repository used when the git prompt carries no path.
 *   permissions JSON permission set, default {"contents":"read"}.
 *   brokerUrl   overrides GIT_BROKER_URL.
 *   policyOnly  no client-side repository list: the broker policy for this
 *               caller is the only gate. Exported explicitly, because an
 *               enclosing checkout scope may have exported its own list.
 */
def withGitAskPassFromBroker(Map cfg = [:], Closure body) {
    final brokerUrl = cfg.brokerUrl?.toString()?.trim() ?: env.GIT_BROKER_URL?.toString()?.trim()
    if (!brokerUrl) {
        throw new IllegalArgumentException(
            'withGitAskPassFromBroker requires cfg.brokerUrl or the GIT_BROKER_URL environment variable')
    }
    // No CA plumbing: every broker endpoint this library talks to is fronted by
    // a gateway that presents the public `*.pingcap.net` certificate, which the
    // agent images already trust. The helper therefore never passes --cacert, so
    // it cannot accidentally replace the image's roots or fail on a missing
    // bundle. A future cluster-internal broker endpoint has to bring its own
    // trust story instead of relying on an implicit path here.
    final repo = cfg.repo?.toString()?.trim() ?: ''
    final allowedRepos = cfg.allowedRepos?.toString()?.trim() ?: ''
    final policyOnly = cfg.policyOnly?.toString()?.toBoolean() ?: false
    final permissions = cfg.permissions ?: '{"contents":"read"}'
    // The controllers already provide git configuration through GIT_CONFIG_*
    // (git-cdn insteadOf rewrites). Append to it instead of resetting the count.
    final baseConfigCount = (env.GIT_CONFIG_COUNT?.toString()?.trim() ?: '0') as int
    final suffix = UUID.randomUUID().toString()
    final askPassScript = "${env.WORKSPACE}/git-askpass-broker-${suffix}"
    final cacheFile = "${env.WORKSPACE}/git-broker-token-${suffix}"

    try {
        writeFile(file: askPassScript, text: libraryResource('scripts/git_askpass_broker.sh'))
        sh label: 'Prepare Git HTTP credential helper (token broker)', script: "chmod 700 '${askPassScript}'"
        withEnv([
            "GIT_ASKPASS=${askPassScript}",
            'GIT_TERMINAL_PROMPT=0',
            "TIPIPELINE_BROKER_URL=${brokerUrl}",
            "TIPIPELINE_BROKER_REPO=${repo}",
            "TIPIPELINE_BROKER_PERMISSIONS=${permissions}",
            "TIPIPELINE_BROKER_CACHE=${cacheFile}",
            // Rewrite SSH dependency URLs to HTTPS, which the token can
            // authenticate, and include the repository path in credential
            // prompts so the helper can mint a per-repository token.
            "GIT_CONFIG_COUNT=${baseConfigCount + 2}",
            "GIT_CONFIG_KEY_${baseConfigCount}=url.https://github.com/.insteadOf",
            "GIT_CONFIG_VALUE_${baseConfigCount}=git@github.com:",
            "GIT_CONFIG_KEY_${baseConfigCount + 1}=credential.useHttpPath",
            "GIT_CONFIG_VALUE_${baseConfigCount + 1}=true",
        ] + (allowedRepos ? ["GIT_CREDENTIAL_ALLOWED_REPOS=${allowedRepos}"] : []) +
            (policyOnly ? ['GIT_CREDENTIAL_ALLOWED_REPOS='] : [])) {
            body()
        }
    } finally {
        sh label: 'Remove Git HTTP credential helper (token broker)', script: "rm -f '${askPassScript}' '${cacheFile}'"
    }
}

/*
 * Repositories the checkout scope may spend its Git credential on.
 *
 * The askpass helpers have a host allowlist, which keeps the credential on
 * GitHub; it does not keep it off other people's repositories. The URLs a fetch
 * follows come from the pull request's own content (a rewritten remote), so the
 * scope is named here, before that content is read: the repository this job
 * belongs to, and its organization. Anything past that — a submodule, a plugin
 * checkout — is authorized by the token broker policy for this caller, not by a
 * second list maintained here.
 *
 * Entries are `owner/repo` or `owner/*`, the same vocabulary
 * GIT_CREDENTIAL_ALLOWED_REPOS understands in the askpass scripts.
 */
def credentialAllowedRepos(refs) {
    final org = refs?.org?.toString()?.trim()?.toLowerCase()
    final repo = refs?.repo?.toString()?.trim()?.toLowerCase()
    final entries = []
    if (org && repo) {
        entries << "${org}/${repo}"
    }
    if (org) {
        entries << "${org}/*"
    }
    return entries.unique().join(' ')
}

/*
 * Let Git try an anonymous HTTP request first and provide Jenkins' PAT only
 * after the server asks for credentials. The script is outside the workspace
 * because checkout cleanup and the pipeline cache operate on the workspace.
 *
 * The helper answers only for the hosts allow-listed inside
 * resources/scripts/git_askpass.sh (github.com and the in-cluster git-cdn);
 * every other host gets no credential, so a PR-controlled .gitmodules cannot
 * redirect the bot credential to an attacker host.
 */
def withGitAskPass(String credentialsId, Closure body, String allowedRepos = '') {
    // Keep the askpass script inside the shared workspace volume but outside
    // the Git worktree. Every caller clones into a workspace subdirectory via
    // dir(), so the workspace root is never touched by git clean/checkout.
    // Let writeFile create the file (it runs as the JNLP agent user); a file
    // pre-created by an sh step would be owned by the container's root user
    // and not writable by the agent, and a plain /tmp path would sit on a
    // different filesystem than the container that runs Git.
    final askPassScript = libraryResource 'scripts/git_askpass.sh'
    final tmpAskPassScript = "${env.WORKSPACE}/git-askpass-${UUID.randomUUID().toString()}"
    // Git asks its credential helper for a bare host unless the path is part of
    // the credential context, and the helper cannot tell which repository it is
    // answering for — it would have to refuse, which is a blocked checkout:
    //   Username for 'http://git-cdn.cache.svc:8000':
    // With credential.useHttpPath the same prompt names the repository:
    //   Username for 'http://git-cdn.cache.svc:8000/pingcap-inc/x.git':
    // The broker helper already sets this; a scoped helper cannot work without it.
    // Append to whatever GIT_CONFIG_* the controller provided instead of
    // resetting the count.
    final baseConfigCount = (env.GIT_CONFIG_COUNT?.toString()?.trim() ?: '0') as int

    try {
        writeFile(file: tmpAskPassScript, text: askPassScript)
        sh label: 'Prepare Git HTTP credential helper', script: "chmod 700 '${tmpAskPassScript}'"
        withCredentials([usernamePassword(credentialsId: credentialsId, usernameVariable: 'TIPIPELINE_GIT_USERNAME', passwordVariable: 'TIPIPELINE_GIT_PASSWORD')]) {
            final envs = ["GIT_ASKPASS=${tmpAskPassScript}", 'GIT_TERMINAL_PROMPT=0']
            if (allowedRepos?.trim()) {
                envs << "GIT_CREDENTIAL_ALLOWED_REPOS=${allowedRepos.trim()}"
                envs << "GIT_CONFIG_COUNT=${baseConfigCount + 1}".toString()
                envs << "GIT_CONFIG_KEY_${baseConfigCount}=credential.useHttpPath".toString()
                envs << "GIT_CONFIG_VALUE_${baseConfigCount}=true".toString()
            }
            withEnv(envs) {
                body()
            }
        }
    } finally {
        sh label: 'Remove Git HTTP credential helper', script: "rm -f '${tmpAskPassScript}'"
    }
}

def checkoutPublicRefs(refs, timeout = 5, withSubmodule = false, gitBaseUrl = 'https://github.com') {
    _checkoutSpecImpl(refsToSpec(refs, '', timeout, withSubmodule, gitBaseUrl)
        + [remoteUrl: publicRemoteUrl(refs, gitBaseUrl)])
}

// Whether the git base url param is a full URL or a hostname.
def publicRemoteUrl(refs, gitBaseUrl = 'https://github.com') {
    if (gitBaseUrl?.trim()?.startsWith('http')) {
        return "${gitBaseUrl}/${refs.org}/${refs.repo}.git"
    }
    return "https://${gitBaseUrl}/${refs.org}/${refs.repo}.git"
}

// ============================================================
// Git-cdn remote helpers
// ============================================================
// The git-cdn switch is process-wide, so the helpers live here and every
// checkout path (Prow's own refs and the peer components in component.groovy)
// reads it from one place:
//   GIT_CDN_ENABLED          route GitHub URLs through the in-cluster git-cdn
//   GIT_CDN_URL              git-cdn base URL, default http://git-cdn.cache.svc:8000
//   GIT_HTTP_CREDENTIALS_ID PAT that answers the git-cdn 401
// See ee-ops docs/git-cdn-jenkins-auth.md.
def isGitCdnEnabled() {
    return env.GIT_CDN_ENABLED?.trim()?.toBoolean()
}

def gitCdnHttpCredentialsId() {
    def id = env.GIT_HTTP_CREDENTIALS_ID?.trim()
    return isGitCdnEnabled() && id ? id : ''
}

// Rewrite a GitHub SSH/HTTPS URL to the in-cluster git-cdn HTTP URL when the
// Jenkins instance routes GitHub through git-cdn. Non-GitHub URLs and
// CDN-disabled instances are returned unchanged so the caller keeps its
// original transport.
def gitCdnRewriteUrl(String gitUrl) {
    if (!isGitCdnEnabled()) {
        return gitUrl
    }
    def matcher = (gitUrl =~ GITHUB_URL_PATTERN)
    if (!matcher) {
        return gitUrl
    }
    final cdnBase = env.GIT_CDN_URL?.trim() ?: 'http://git-cdn.cache.svc:8000'
    return "${cdnBase}/${matcher[0][1]}/${matcher[0][2]}.git".toString()
}

// Extract `owner/repo` from a GitHub URL (SSH, ssh:// or HTTPS form).
// Non-GitHub URLs return '' so callers keep their existing transport.
def githubRepoSlug(String gitUrl) {
    if (!gitUrl) {
        return ''
    }
    def matcher = (gitUrl.trim() =~ GITHUB_URL_PATTERN)
    return matcher ? "${matcher[0][1]}/${matcher[0][2]}".toString() : ''
}

// Repository to mint an installation token for when the token broker
// authenticates the checkout of `gitUrl`, or '' to keep the SSH key / PAT path.
def brokerRepoSlug(String gitUrl) {
    final slug = githubRepoSlug(gitUrl)
    if (!slug) {
        return ''
    }
    final parts = slug.split('/')
    return useBrokerCredentials([org: parts[0], repo: parts[1]]) ? slug : ''
}

// ============================================================
// Checkout spec
// ============================================================
// A spec is the transport-neutral description of one repository checkout: what
// to fetch, what to check out, and which merges to run on top. `refsToSpec`
// adapts Prow's JOB_SPEC refs; the peer-component checkouts in component.groovy
// build the same shape, so one validated shell script serves both instead of
// one copy per caller.
def refsToSpec(refs, credentialsId = '', timeout = 5, withSubmodule = false, gitBaseUrl = 'https://github.com') {
    return [
        org          : refs.org,
        repo         : refs.repo,
        base_ref     : refs.base_ref,
        base_sha     : refs.base_sha,
        pulls        : refs.pulls ?: [],
        credentialsId: credentialsId?.toString()?.trim() ?: '',
        timeout      : timeout,
        submodules   : withSubmodule,
        gitBaseUrl   : gitBaseUrl ?: 'https://github.com',
        // Only the job's own repository is bound to JOB_NAME. A peer repository
        // is authorised by the credential scope instead.
        bindToJob    : true,
    ]
}

// Run the checkout described by `spec`.
//
// Transport order, unchanged from the original `checkoutRefs`: token broker
// first, then an explicit SSH credential, then git-cdn HTTP, then anonymous
// HTTPS. A peer spec may carry its own `url`; the JOB_SPEC shape leaves it unset
// and lets the helpers build one from org/repo, so both end up at one place.
def checkoutSpec(Map spec) {
    final explicitCredentialsId = spec.credentialsId?.toString()?.trim() ?: ''
    final explicitUrl = spec.url?.toString()?.trim() ?: ''
    final cdnEnabled = isGitCdnEnabled()
    final httpCredentialsId = gitCdnHttpCredentialsId()
    // A job that only passes an empty credentialsId can still have private
    // SSH submodules. Use the cluster-provided default SSH credential for
    // the checkout scope without changing the public HTTPS main URL.
    final sshCredentialsId = explicitCredentialsId ?: (
        spec.submodules ? env.GIT_SSH_CREDENTIALS_ID?.trim() : ''
    )

    // Repositories owned by an App-installed organization can authenticate with
    // broker-minted installation tokens instead of the ti-chi-bot SSH key/PAT.
    // Keep the URL form unchanged (SSH on TKE so git-cdn still applies, HTTPS on
    // GCP where agents talk to GitHub directly) and only swap the credential
    // source, so the checkout cache keys and CDN behaviour stay identical.
    if (useBrokerCredentials(spec)) {
        final remoteUrl = explicitUrl ?: (cdnEnabled
            ? "git@github.com:${spec.org}/${spec.repo}.git".toString()
            : publicRemoteUrl(spec, spec.gitBaseUrl))
        withGitAskPassFromBroker([repo: "${spec.org}/${spec.repo}".toString(),
                                  allowedRepos: credentialAllowedRepos(spec)]) {
            _checkoutSpecImpl(spec + [remoteUrl: remoteUrl])
        }
        return
    }

    // Keep the existing URL selection: an explicit credential means that the
    // repository uses SSH. TKE can rewrite that URL to the CDN, while GCP
    // continues to use the SSH agent directly.
    def checkout = {
        if (explicitCredentialsId) {
            _checkoutSpecSsh(spec)
        } else {
            _checkoutSpecImpl(spec + [remoteUrl: explicitUrl ?: publicRemoteUrl(spec, spec.gitBaseUrl)])
        }
    }

    def checkoutWithHttpCredentials = {
        if (cdnEnabled && httpCredentialsId) {
            withGitAskPass(httpCredentialsId, checkout, credentialAllowedRepos(spec))
        } else {
            checkout()
        }
    }

    if (sshCredentialsId && !explicitCredentialsId) {
        sshagent(credentials: [sshCredentialsId]) {
            checkoutWithHttpCredentials()
        }
    } else {
        checkoutWithHttpCredentials()
    }
}

// SSH transport: load the credential into an agent and, except on TKE (where
// git-cdn serves the fetch over HTTPS), verify the host keys first.
private def _checkoutSpecSsh(Map spec) {
    def knownHost = spec.gitBaseUrl?.trim()
    if (knownHost?.startsWith('http')) {
        knownHost = knownHost.replaceFirst('^https?://', '')
        knownHost = knownHost.replaceFirst('/.*$', '')
    }
    knownHost = knownHost?.trim() ?: 'github.com'
    final remoteUrl = spec.url?.toString()?.trim() ?: "git@${knownHost}:${spec.org}/${spec.repo}.git"
    sshagent(credentials: [spec.credentialsId]) {
        if (!isGitCdnEnabled() || knownHost != 'github.com') {
            seedSshHostKeys(knownHost)
        }
        _checkoutSpecImpl(spec + [remoteUrl: remoteUrl])
    }
}

// ============================================================
// Peer checkout (a dependency repository)
// ============================================================
// The peer-component checkouts in component.groovy used to build the GitSCM map
// three times and the brokered plain-git script a fourth time. They describe
// what they need as a spec now:
//   url, branch, refspec (or fetch), credentialsId, timeout
// and the same renderer as the JOB_SPEC path checks it out.
def checkoutPeer(Map spec) {
    final gitUrl = spec.url?.toString()?.trim()
    if (!gitUrl) {
        error('refusing to check out: the peer checkout spec carries no url')
    }
    final branch = spec.branch?.toString()?.trim()
    if (!branch) {
        error('refusing to check out: the peer checkout spec carries no branch')
    }
    // A caller may pass the refspecs as one space-separated string or as a list;
    // the renderer needs each one as its own argument.
    final refspecs = spec.fetch
        ? spec.fetch.collect { it.toString().trim() }
        : (spec.refspec?.toString()?.trim() ?: '').split(/\s+/).findAll { it }
    if (!refspecs) {
        error('refusing to check out: the peer checkout spec carries no refspec')
    }
    final cdnUrl = gitCdnRewriteUrl(gitUrl)
    // A branch is checked out as a local branch so a cached workspace keeps
    // tracking it; a commit or an explicit remote ref (a pull request head) is
    // checked out detached, with an explicit resolution step in the shell.
    final isRemoteRef = branch.startsWith('origin/')
    final isCommit = branch ==~ /^[0-9a-f]{7,40}$/
    final localBranch = (isRemoteRef || isCommit) ? null : branch
    // git-cdn answers over HTTPS, so the credential that can answer its 401 is
    // the HTTP PAT, not the SSH key. A broker token (if the repository has one)
    // wins over both.
    final rewritten = cdnUrl != gitUrl
    final peer = peerSpec([
        url          : gitUrl,
        fetch        : refspecs,
        checkout     : branch,
        localBranch  : localBranch,
        credentialsId: rewritten ? '' : (spec.credentialsId ?: ''),
        timeout      : spec.timeout,
    ])
    // Derive org/repo from the repository URL (the broker policy and the
    // credential scope are keyed by them), then fetch the git-cdn URL.
    return checkoutSpec(peer + [url: cdnUrl])
}

// Normalise a peer checkout into the spec the checkout renderer understands.
// `url` may be any transport; org/repo are derived from it when it names a
// GitHub repository, and left empty otherwise (the credential authorises the
// fetch, and the caller already supplied the url).
def peerSpec(Map cfg) {
    final url = cfg.url?.toString()?.trim()
    if (!url) {
        error('refusing to check out: the peer checkout spec carries no url')
    }
    final slug = githubRepoSlug(url)
    final parts = slug ? slug.split('/') : []
    return [
        org          : parts.size() > 1 ? parts[0] : '',
        repo         : parts.size() > 1 ? parts[1] : '',
        url          : url,
        gitBaseUrl   : cfg.gitBaseUrl ?: 'https://github.com',
        credentialsId: cfg.credentialsId?.toString()?.trim() ?: '',
        timeout      : cfg.timeout ?: 5,
        fetch        : cfg.fetch ?: ['+refs/heads/*:refs/remotes/origin/*'],
        checkout     : cfg.checkout,
        localBranch  : cfg.localBranch,
        merges       : cfg.merges ?: [],
        submodules   : cfg.submodules ?: false,
        bindToJob    : false,
    ]
}

// Whether the repository should authenticate through the token broker.
//
// `GIT_BROKER_ORGS` is the organization allowlist (defaults to the
// SAML-enforcing tidbcloud org). `GIT_BROKER_REPOS` narrows the migration to
// single repositories of an organization that is not fully migrated, using
// `owner/repo` entries or `owner/*` wildcards. Everything else keeps the SSH
// key/PAT until it is migrated deliberately.
def useBrokerCredentials(refs) {
    if (!env.GIT_BROKER_ENABLED?.trim()?.toBoolean()) {
        return false
    }
    final org = refs?.org?.toString()?.trim()?.toLowerCase()
    if (!org) {
        return false
    }
    if (splitBrokerAllowlist(env.GIT_BROKER_ORGS ?: 'tidbcloud').contains(org)) {
        return true
    }
    final repo = refs?.repo?.toString()?.trim()?.toLowerCase()
    if (!repo) {
        return false
    }
    final slug = "${org}/${repo}"
    return splitBrokerAllowlist(env.GIT_BROKER_REPOS).any { entry ->
        entry == slug || entry == "${org}/*"
    }
}

def splitBrokerAllowlist(def value) {
    return (value ?: '')
        .toString()
        .split(',')
        .collect { it.trim().toLowerCase() }
        .findAll { it }
}

/*
* Checkout refs from private repository.
*
* depended on plugins:
*  - ssh-agent
*/
def checkoutPrivateRefs(refs, credentialsId, timeout = 5, withSubmodule = false, gitSshHost = 'github.com') {
    _checkoutSpecSsh(refsToSpec(refs, credentialsId, timeout, withSubmodule, gitSshHost))
}

// Record a host's SSH host keys before the checkout loads the deploy key.
//
// `ssh-keyscan` answers from the network: the first answer is trusted without
// any proof, so a party on the path can supply its own key and then read
// everything the agent signs with the bot's key. GitHub publishes its host keys
// over TLS at https://api.github.com/meta; fetch them from there instead and
// let ssh require a match.
def seedSshHostKeys(String host) {
    final safeHost = host?.trim() ?: ''
    if (!(safeHost ==~ /^[A-Za-z0-9.-]+$/)) {
        error("refusing to seed SSH host keys for '${host}': not a plain host name")
    }
    sh label: "Seed SSH host keys for ${safeHost}", script: """#!/usr/bin/env bash
        set -eu
        mkdir -p ~/.ssh && chmod 0700 ~/.ssh
        keys="\$(mktemp)"
        curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 5 --max-time 30 \
            https://api.github.com/meta \
            | tr ',' '\\n' \
            | grep -oE '"(ssh-[a-z0-9]|ecdsa-sha2)[^"]*"' \
            | tr -d '"' \
            | sed 's/^/${safeHost} /' > "\${keys}"
        if [ ! -s "\${keys}" ]; then
            echo "ERROR: could not read GitHub's published SSH host keys for ${safeHost}" >&2
            exit 1
        fi
        cat "\${keys}" >> ~/.ssh/known_hosts
        rm -f "\${keys}"
    """
}

// Every job in this repository lives in `<org>/<repo>/<job>` (a `latest` alias)
// or `<org>/<repo>/<branch>/<job>`, and is bound to that repository's credential,
// but the repository actually cloned comes from JOB_SPEC. Refuse a JOB_SPEC that
// names a different repository: otherwise a job could be pointed at another
// repository while still holding this one's credential.
//
// Both shapes start with the repository, so the check is the same for either.
// A job whose name cannot name a repository — or no name at all — is refused
// rather than skipped: skipping is what made this control inert for the alias
// jobs, which are exactly the ones holding the credentials.
def assertRefsMatchJob(refs) {
    final jobName = env.JOB_NAME?.trim()
    if (!jobName) {
        error("refusing to check out ${refs?.org}/${refs?.repo}: JOB_NAME is not set, so the repository this job is bound to cannot be verified")
    }
    final parts = jobName.split('/')
    if (parts.length < 3) {
        error("refusing to check out ${refs?.org}/${refs?.repo}: job name '${jobName}' does not have the <org>/<repo>[/<branch>]/<job> shape, so the repository it is bound to cannot be verified")
    }
    final expected = "${parts[0]}/${parts[1]}"
    final actual = "${refs?.org}/${refs?.repo}"
    if (!expected.equalsIgnoreCase(actual)) {
        error("refusing to check out ${actual}: job ${jobName} is bound to ${expected}")
    }
}

// Render and run one repository checkout.
//
// Two shapes share this renderer, so the shell, the validation and the cache
// maintenance exist once:
//   refs — `refsToSpec` adapts JOB_SPEC: fetch the target branch and the pull
//          request heads, check out the base commit, then pre-merge the pull
//          request commits by sha.
//   peer — `peerSpec` describes a dependency repository: fetch the requested
//          refspecs, check out one reference, then merge what the caller listed
//          (a pull request head, or the target branch of this job).
def _checkoutSpecImpl(Map spec) {
    // These values come from JOB_SPEC or from the PR title and end up in a shell
    // script. Reject anything that is not a git object name, a plain ref or a
    // plain refspec so a crafted value cannot turn into shell syntax.
    final shaPattern = /^[0-9a-f]{7,40}$/
    final refPattern = /^[A-Za-z0-9._\/-]+$/
    // The organization and repository are interpolated into the remote URL and
    // then into the shell, and the checkout runs with a credential scoped to
    // this repository. Neither name may contain a separator, whitespace or any
    // other character that could point the fetch somewhere else.
    final namePattern = /^[A-Za-z0-9._-]+$/
    // A refspec may carry the force '+', a wildcard and the ':' separator.
    final refspecPattern = /^[A-Za-z0-9._\/*:+-]+$/

    final remoteUrl = spec.remoteUrl?.toString()?.trim()
    if (!remoteUrl) {
        error('refusing to check out: the checkout spec carries no remote url')
    }
    // A peer spec whose url does not name a GitHub repository carries no
    // org/repo; it is authorised by its credential instead, so only validate
    // what is present.
    final org = spec.org?.toString()?.trim()
    if (org && !(org ==~ namePattern)) {
        error("refusing to check out: org '${spec.org}' is not a plain GitHub organization name")
    }
    final repo = spec.repo?.toString()?.trim()
    if (repo && !(repo ==~ namePattern)) {
        error("refusing to check out: repo '${spec.repo}' is not a plain GitHub repository name")
    }

    final baseSha = spec.base_sha?.toString()?.trim()
    if (baseSha && !(baseSha ==~ shaPattern)) {
        error("refusing to check out: base sha '${spec.base_sha}' is not a git object name")
    }
    final baseRef = spec.base_ref?.toString()?.trim()
    if (baseRef && !(baseRef ==~ refPattern)) {
        error("refusing to check out: base ref '${spec.base_ref}' is not a plain branch name")
    }
    final pulls = spec.pulls ?: []
    pulls.each { pull ->
        if (!(pull.sha?.trim() ==~ shaPattern)) {
            error("refusing to merge pull request #${pull.number}: '${pull.sha}' is not a git object name")
        }
    }
    // The names are plain, but that does not make them *this job's* repository:
    // bind them to the job before anything is fetched with its credential. A
    // peer component belongs to another repository on purpose, and is
    // authorised by the credential scope instead.
    if (spec.bindToJob != false) {
        assertRefsMatchJob(spec)
    }

    // What to fetch: explicit refspecs when the caller supplied them, otherwise
    // the JOB_SPEC shape (target branch plus the pull request heads).
    final refSpecs = (spec.fetch ?: _defaultFetchRefSpecs(spec)).collect { it.toString().trim() }
    refSpecs.each { refspec ->
        if (!(refspec ==~ refspecPattern)) {
            error("refusing to fetch '${refspec}': not a plain refspec")
        }
    }

    // What to check out. The JOB_SPEC shape checks out the base branch and then
    // the base commit; a peer checks out exactly one reference, optionally as a
    // local branch so a cached workspace keeps tracking it.
    final checkout = (spec.checkout ?: (baseRef ? "origin/${baseRef}".toString() : ''))?.toString()?.trim()
    final checkoutSha = (spec.checkoutSha ?: baseSha)?.toString()?.trim()
    final localBranch = spec.localBranch?.toString()?.trim()
    [checkout, localBranch].findAll { it }.each { ref ->
        if (!(ref ==~ refPattern)) {
            error("refusing to check out '${ref}': not a plain branch or ref name")
        }
    }
    if (checkoutSha && !(checkoutSha ==~ shaPattern)) {
        error("refusing to check out: '${checkoutSha}' is not a git object name")
    }
    if (!checkout && !localBranch) {
        error('refusing to check out: the checkout spec carries no checkout target')
    }

    // Merges, in order. A `merges` entry carries the ref to merge and, when it
    // was not fetched above, the refspec to fetch it with — from this remote, or
    // from `remote` for a merge of another repository's branch. `mergeShas` are
    // commits the fetch above already brought in (the JOB_SPEC pre-merge).
    final merges = (spec.merges ?: []).collect { entry ->
        final ref = entry.ref?.toString()?.trim()
        if (!ref || !(ref ==~ refPattern)) {
            error("refusing to merge '${entry.ref}': not a plain branch or ref name")
        }
        final refspec = entry.refspec?.toString()?.trim() ?: ''
        if (refspec && !(refspec ==~ refspecPattern)) {
            error("refusing to fetch '${refspec}': not a plain refspec")
        }
        [remote: entry.remote?.toString()?.trim() ?: '', refspec: refspec, ref: ref]
    }
    final mergeShas = (spec.mergeShas ?: pulls.collect { it.sha }).collect { it.toString().trim() }
    mergeShas.each { sha ->
        if (!(sha ==~ shaPattern)) {
            error("refusing to merge '${sha}': not a git object name")
        }
    }
    final timeout = spec.timeout ?: 5

    // Resolve the checkout target explicitly. `git checkout <name>` is not
    // allowed to guess: a stale local branch, a tag and a tracked file can all
    // carry the requested name, and the first two would check out the wrong
    // commit while the third would silently keep HEAD unchanged.
    final checkoutLines = []
    if (localBranch) {
        checkoutLines << '# Resolve the requested branch from what the fetch just brought in.'
        checkoutLines << '# A stale local branch, a tag or a file with the same name must never be'
        checkoutLines << '# selected silently: the remote branch is the only branch source, then an'
        checkoutLines << '# explicit tag, and otherwise this fails.'
        checkoutLines << 'ref=""'
        checkoutLines << "if git show-ref --verify --quiet \"refs/remotes/origin/${localBranch}\"; then"
        checkoutLines << "    ref=\"refs/remotes/origin/${localBranch}\""
        checkoutLines << "elif git rev-parse --verify --quiet \"refs/tags/${localBranch}^{commit}\" >/dev/null; then"
        checkoutLines << "    ref=\"refs/tags/${localBranch}\""
        checkoutLines << 'fi'
        checkoutLines << 'if [ -z "$ref" ]; then'
        checkoutLines << "    echo \"ERROR: '${localBranch}' is not a branch or tag that was fetched\" >&2"
        checkoutLines << '    exit 1'
        checkoutLines << 'fi'
        checkoutLines << "if [ \"\$ref\" = \"refs/remotes/origin/${localBranch}\" ]; then"
        checkoutLines << "    git checkout -B \"${localBranch}\" \"\$ref\""
        checkoutLines << 'else'
        checkoutLines << '    git checkout -f "$ref"'
        checkoutLines << 'fi'
    } else if (checkout ==~ shaPattern) {
        checkoutLines << "if ! git cat-file -e \"${checkout}^{commit}\" 2>/dev/null; then"
        checkoutLines << "    echo \"ERROR: '${checkout}' is not in the fetched history\" >&2"
        checkoutLines << '    exit 1'
        checkoutLines << 'fi'
        checkoutLines << "git checkout -f \"${checkout}\""
    } else {
        checkoutLines << "if ! git rev-parse --verify --quiet \"${checkout}^{commit}\" >/dev/null; then"
        checkoutLines << "    echo \"ERROR: '${checkout}' was not fetched\" >&2"
        checkoutLines << '    exit 1'
        checkoutLines << 'fi'
        checkoutLines << "git checkout -f \"${checkout}\""
    }
    if (checkoutSha) {
        checkoutLines << ''
        checkoutLines << "echo \"🚧 Checkouting to base SHA:${checkoutSha}...\""
        checkoutLines << "if ! git cat-file -e \"${checkoutSha}^{commit}\" 2>/dev/null; then"
        checkoutLines << "    echo \"ERROR: '${checkoutSha}' is not in the fetched history\" >&2"
        checkoutLines << '    exit 1'
        checkoutLines << 'fi'
        checkoutLines << "git checkout \"${checkoutSha}\""
        checkoutLines << 'echo "✅ Checked. 🎉"'
    }
    final checkoutBlock = checkoutLines.collect { '        ' + it }.join('\n')

    final mergeLines = []
    if (mergeShas) {
        final shas = mergeShas.join(' ')
        mergeLines << '# merge the pull request commits onto the checked out base.'
        mergeLines << "if [ -n \"${shas}\" ]; then"
        mergeLines << "    echo \"🚧 Pre-merge heads of pull requests to base SHA:${checkoutSha ?: ''} ...\""
        mergeLines << "    git merge --no-edit ${shas}"
        mergeLines << ''
        mergeLines << '    echo "🧾 Pre-merged result:"'
        mergeLines << '    git rev-parse HEAD^{commit}'
        mergeLines << '    git log -n 3 --oneline'
        mergeLines << ''
        mergeLines << '    echo "✅ Pre merged 🎉"'
        mergeLines << 'fi'
    }
    merges.each { merge ->
        if (merge.refspec) {
            final remote = merge.remote ?: remoteUrl
            mergeLines << "timeout \"${timeout}m\" git fetch --force --prune --prune-tags -- \"${remote}\" '${merge.refspec}'"
        }
        mergeLines << "echo \"🔀 Merge ${merge.ref}\""
        mergeLines << "git merge ${merge.ref} --no-edit --no-ff || {"
        mergeLines << '    echo "ERROR: Merge conflict detected. Exiting with error."'
        mergeLines << '    exit 1'
        mergeLines << '}'
        mergeLines << 'echo "🧾 Merge result:"'
        mergeLines << 'git rev-parse HEAD^{commit}'
        mergeLines << 'git log -n 3 --oneline'
    }
    final mergeBlock = mergeLines.collect { '        ' + it }.join('\n')

    sh label: 'Checkout and merge pull request(s) to target if exist', script: """#!/usr/bin/env bash
        set -e
        git --version
        git init
        git rev-parse --resolve-git-dir .git

        git config --global user.email "ti-chi-bot@ci" && git config --global user.name "TiChiBot"
        git config remote.origin.url "${remoteUrl}"
        git config core.sparsecheckout true

        # reset & clean (worktree only)
        git reset --hard
        git clean -ffdx

        # Prune stale PR refs from previous cached runs.
        # These refs keep old PR commits reachable and make the cached .git grow run by run.
        git for-each-ref --format='%(refname)' 'refs/remotes/origin/pr/' | xargs -r -n 1 -I {} git update-ref -d "{}" || true

        # fetch the requested refspecs. Each one is quoted: an unquoted wildcard
        # would be expanded by the shell against the workspace.
        timeout "${timeout}m" git fetch --force --verbose --prune --prune-tags -- "${remoteUrl}" ${refSpecs.collect { "'${it}'" }.join(' ')}

${checkoutBlock}

        echo "🧾 HEAD info:"
        git rev-parse HEAD^{commit}
        git log -n 3 --oneline

${mergeBlock}

        git clean -ffdx

        # Git maintenance to keep cached workspaces bounded in size.
        # Also run gc in submodules if present (workspace cache includes them).
        (
            git reflog expire --expire=now --all || true
            git gc --prune=now || true
            if [ -f .gitmodules ]; then
                git submodule foreach --recursive '
                    git reflog expire --expire=now --all || true
                    git gc --prune=now || true
                ' || true
            fi
        ) >/dev/null 2>&1 || true

        # Jenkins `stash` archives only files, so an empty directory is dropped.
        # `git gc` packs all refs and leaves the refs directory empty; without
        # any file in it, a workspace restored via `unstash` is not recognized
        # as a valid git repository, and git commands fall back to an ancestor
        # repository (e.g. the CI checkout at the workspace root). Keep a
        # sentinel so a transferred git directory stays valid. Resolve the real
        # git dir because `.git` is a file for submodule/worktree checkouts
        # (e.g. tidb/pkg/extension/enterprise).
        refs_dir="\$(git rev-parse --git-path refs)"
        mkdir -p "\$refs_dir"
        touch "\$refs_dir/.keep"

        echo "✅ ~~~~~All done.~~~~~~"
    """

    if (spec.submodules) {
        updateSubmodules(spec)
    }
}

private List _defaultFetchRefSpecs(Map spec) {
    return ["+refs/heads/${spec.base_ref}:refs/remotes/origin/${spec.base_ref}".toString()] +
        (spec.pulls ?: []).collect {
            "+refs/pull/${it.number}/head:refs/remotes/origin/pr/${it.number}/head".toString()
        }
}

/*
 * Recursive submodule update.
 *
 * With the Git token broker enabled there is exactly one transport: every SSH
 * submodule URL is rewritten to HTTPS and the broker mints a token per
 * repository, so which repositories a pull request may fetch is decided by the
 * broker policy for this caller. `.gitmodules` needs no client-side allowlist —
 * dropping that parser also drops the check that could be bypassed by a
 * case-variant `url`, a non-`url` line or a nested `.gitmodules`.
 *
 * Instances without a broker keep the inherited SSH credential, and say so in
 * the log, so a job that silently relies on the old path is easy to spot.
 */
def updateSubmodules(refs) {
    if (env.GIT_BROKER_ENABLED?.trim()?.toBoolean()) {
        withGitAskPassFromBroker([repo: "${refs.org}/${refs.repo}".toString(), policyOnly: true]) {
            sh label: 'Update submodules', script: '''#!/usr/bin/env bash
                set -e
                echo "📁 update submodules ..."
                git submodule update --init --recursive
                echo "✅ update submodules done"
            '''
        }
        return
    }

    sh label: 'Update submodules', script: """#!/usr/bin/env bash
            set -e
            echo "📁 update submodules ..."
            echo "this instance has no Git token broker: submodules use the inherited credential"
            # Submodule URLs come from the pull request's tree, and the fetch runs
            # with the bot's SSH credential. Verify the host key instead of
            # disabling the check: seed it once, then require a match, so a
            # rewritten URL cannot be served by an impostor.
            # The CDN path skips the seeding above, but submodules still resolve
            # to github.com, so seed the published keys here as well.
            mkdir -p ~/.ssh && chmod 0700 ~/.ssh
            {
                curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 5 --max-time 30 \
                    https://api.github.com/meta \
                    | tr ',' '\\n' \
                    | grep -oE '"(ssh-[a-z0-9]|ecdsa-sha2)[^"]*"' \
                    | tr -d '"' \
                    | sed 's/^/github.com /'
            } >> ~/.ssh/known_hosts || true
            GIT_SSH_COMMAND="ssh -o StrictHostKeyChecking=yes" git submodule update --init --recursive
            echo "✅ update submodules done"
    """
}

// Unique cache save key by refs.
//
// The key encodes the build kind, the target branch and the shas, so a pull
// request never shares a key with the branch it targets or with another pull
// request.
def getCacheKey(prefixFolder, refs, part = '') {
    final prefix = ([prefixFolder, refs.org, refs.repo, part] - '').join('/')
    final baseSha = refs.base_sha[0..<7]
    if (refs.pulls && refs.pulls.size() > 0) {
        // pr-<base ref>-<base sha>-<p1>_<p2>_...<pN>
        final pulls = refs.pulls.collect { it.sha[0..<7] }.join('_')
        return "${prefix}/pr-${refs.base_ref}-${baseSha}-${pulls}".toString()
    }
    return "${prefix}/branch-${refs.base_ref}-${baseSha}".toString()
}

// Restore only from branch builds of the same target branch.
//
// The workspace cache holds `**/*`, including `.git`, so restoring a cache
// written by a different pull request would hand that pull request's workspace
// (and its git state) to this build. Branch builds are the reviewed, merged
// content, so they are the only restore source.
def getRestoreKeys(prefixFolder, refs, part = '') {
    final prefix = ([prefixFolder, refs.org, refs.repo, part] - '').join('/')
    return ["${prefix}/branch-${refs.base_ref}-".toString()]
}

/**
 * Run the body only when the cache identified by `key` is missing.
 *
 * The `cache` step always executes its body (restore -> body -> save), so an
 * exact-key hit would still rerun the body. This wrapper stores a marker file
 * inside the cached path and skips the body when the marker for the same key is
 * restored, so expensive steps can be skipped on a retest.
 *
 * Args:
 *   - path        (required) directory to cache, absolute or relative to the current dir
 *   - key         (required) exact cache key
 *   - restoreKeys (optional) fallback keys; a fallback restore still runs the body
 *   - includes    (optional) Ant-style include pattern inside path, default '**\/*'
 *   - name        (optional) label used in log messages, default the key
 *   - marker      (optional) marker file name inside path, default '.cache-complete'
 */
def withCache(Map args, Closure body) {
    final path = args.path
    final key = args.key
    final name = args.name ?: key
    final marker = args.marker ?: '.cache-complete'
    final markerFile = path + '/' + marker
    final includes = [args.includes ?: '**/*', marker].join(',')

    cache(path: path, key: key, includes: includes, restoreKeys: args.restoreKeys ?: []) {
        if (fileExists(file: markerFile) && readFile(file: markerFile).trim() == key) {
            echo "[cache] hit '${name}' (key=${key}), skip the body"
            return
        }
        echo "[cache] miss '${name}' (key=${key}), run the body"
        body()
        writeFile(file: markerFile, text: key)
    }
}

def uploadCoverageToCodecov(refs, flags = "", file = "", credentialsId = 'codecov-token-tidb') {
    // The token is bound only for the upload step. Pipelines used to put it in
    // the `environment` block of the stage that runs the pull request's own
    // build/test scripts, so any contributor could read it (and Codecov upload
    // tokens allow uploading coverage, and therefore appear as the repository).

    // Skip for batch build.
    if (refs.pulls && refs.pulls.size() > 1) {
        return
    }

    final codecovGitOptions = (refs.pulls ?
         "--branch origin/pr/${refs.pulls[0].number} --sha ${refs.pulls[0].sha} --pr ${refs.pulls[0].number}" :
         "--branch origin/${refs.base_ref} --sha ${refs.base_sha}"
    )

    withCredentials([string(credentialsId: credentialsId, variable: 'CODECOV_TOKEN')]) {
        sh label: "upload coverage to codecov", script: """#!/usr/bin/env bash
        coverageFile=${file}
        if [ -f \$coverageFile ]; then
            # Prefer the codecov binary bundled in the CI base image; download from
            # the public uploader.codecov.io only when it is not available.
            if command -v codecov >/dev/null 2>&1; then
                codecov_bin="codecov"
            else
                echo "INFO: codecov not found in image; downloading from uploader.codecov.io."
                curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 5 --max-time 120 \
                    -o codecov "https://uploader.codecov.io/v0.8.0/linux/codecov"
                # The uploader is executed with the coverage token in its environment
                # and with the workspace in reach, so pin it to the digest the release
                # publishes instead of trusting whatever the URL returned.
                echo "b37359013b48fbc3b0790d59fc474a52a260fb96e28e1b2c2ae001dc9b9cc996  codecov" | sha256sum -c - || {
                    echo "ERROR: codecov uploader digest mismatch; refusing to execute it"
                    exit 1
                }
                chmod +x codecov
                codecov_bin="./codecov"
            fi
            \${codecov_bin} --rootDir . --flags ${flags} --file \${coverageFile} ${codecovGitOptions}
            fi
        """
    }
}

// send test case run report to cloudevents server
def sendTestCaseRunReport(repo, branch, dataFile = 'bazel-go-test-problem-cases.json') {
    sh label: 'Send event to cloudevents server', script: """timeout 10 \
        curl --verbose --request POST --url http://cloudevents-server.cs.svc/events \
        --header "ce-id: \$(uuidgen)" \
        --header "ce-source: \${JENKINS_URL}" \
        --header 'ce-type: test-case-run-report' \
        --header 'ce-repo: ${repo}' \
        --header 'ce-branch: ${branch}' \
        --header "ce-buildurl: \${BUILD_URL}" \
        --header 'ce-specversion: 1.0' \
        --header 'content-type: application/json; charset=UTF-8' \
        --data @${dataFile} || true
    """
}

// print PR info on pipeline run description.
def setPRDescription(refs) {
    try {
        if (refs.pulls && refs.pulls.size() > 0) {
            currentBuild.description = "PR #${refs.pulls[0].number}: ${refs.pulls[0].title} ${refs.pulls[0].link}"
        } else {
            println("No pull request information available.")
        }
    } catch (Exception e) {
        println("Failed to set PR description: ${e.message}. Please ignore it. 🤷")
    }
}
