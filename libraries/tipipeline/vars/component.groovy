import groovy.transform.Field

// Special branch -> peer-component source mappings, loaded from
// resources/configs/component-branch-mapping.yaml and cached per pipeline run.
@Field private Map componentBranchMapping

// Resource path of the special branch mapping, bundled with this shared library.
@Field private static final String COMPONENT_BRANCH_MAPPING_RESOURCE = 'configs/component-branch-mapping.yaml'

// Components published with patch-level branches (release-X.Y.Z) on hotfix /
// patch-version branches. Used when the config does not declare
// `patchAwareComponents`.
@Field private static final List<String> DEFAULT_PATCH_AWARE_COMPONENTS = ['tidb-test', 'plugin']

// ============================================================
// CI params parsing / pre-built validation
// ============================================================
// Parse all CI params from PR title.
//
// Supported inputs:
//   "feat: xxx | tidb=pr/123 pd=@v8.5.0"
//   "feat: xxx | tidb=pr/123"
//   "feat: xxx (#12467)| tidb=pr/123"
//   "feat: xxx (#12467) | tidb=pr/123 pd=@v8.5.0"
//   "feat: xxx | tidb=pr/123 (#12456) | tidb=pr/456 pd=@v8.5.0"  → match the last: tidb=pr/456 pd=@v8.5.0
//
// Rejected (cherry-pick suffix after the pipe — params are inherited, ignored):
//   "feat: xxx | tidb=pr/123 pd=@v8.5.0 (#1235)"
//   "feat: xxx | tidb=pr/123 (#12456)"
//
// Returns a map of component -> value pairs.
def parseCIParamsFromPRTitle(String prTitle) {
    def params = [:]
    // Use lastIndexOf to take the segment after the LAST '|'.
    // This handles cases like:
    //   "feat: xxx | tidb=pr/123 (#12456) | tidb=pr/456 pd=@v8.5.0"
    // where only the part after the second pipe is the actual CI params.
    def pipeIdx = prTitle.lastIndexOf('|')
    if (pipeIdx < 0) {
        return params
    }
    // Take everything after the last '|'
    def afterPipe = prTitle.substring(pipeIdx + 1)
    // If the segment after '|' ends with a PR number suffix like "(#12345)",
    // the params are likely inherited from a cherry-pick — skip them entirely.
    if (afterPipe =~ /\(#\d+\)\s*$/) {
        return params
    }
    // Match all "key=val" patterns in the segment after '|'
    def paramReg = /\b([a-zA-Z][a-zA-Z0-9_-]*)\s*=\s*([^\s]+)/
    def matcher = (afterPipe =~ paramReg)
    matcher.each { match ->
        params[match[1]] = match[2]
    }
    return params
}

// Validate pre-built component params in PR title and target branch.
// prTargetBranch is checked to REJECT pre-built mode on standard core branches
// (main/master/release-X.Y/release-nextgen-YYYYMM/release-nextgen-YYYYMMDD/release-nextgen-X.Y.Z-YYYYMMDD).
// This prevents workaround usage that could bypass standard CI and cause quality issues.
// Returns a list of error messages; empty list means no errors.
def validatePreBuiltComponentParams(String prTitle, String prTargetBranch) {
    // Supported components for pre-built binary download
    final List<String> supportedComponents = ['tidb', 'tikv', 'pd', 'tiflash', 'ticdc', 'tiflow', 'tiproxy']
    // Standard core branch patterns where pre-built mode is REJECTED
    final String deniedBranchReg = /^(main|master|release-\d+\.\d+(-beta\.\d+)?|release-nextgen-(\d{6,8}|\d+\.\d+\.\d+-\d{8}))$/

    def errors = []
    def params = parseCIParamsFromPRTitle(prTitle)
    def hasPreBuilt = false

    params.each { component, value ->
        if (value.startsWith('@')) {
            hasPreBuilt = true
            if (!supportedComponents.contains(component)) {
                errors.add("Error: component '${component}' does not support pre-built binary download. " +
                    "Supported components are: ${supportedComponents.join(', ')}. " +
                    "Please remove '${component}=${value}' from the PR title or use a supported component.")
            }
        }
    }

    if (hasPreBuilt && (prTargetBranch =~ deniedBranchReg)) {
        errors.add("Error: pre-built binary download is not allowed on branch '${prTargetBranch}'. " +
            "This feature is restricted to non-standard branches (feature/hotfix/dev branches) to avoid " +
            "bypassing the standard CI build pipeline on core branches and risking quality issues. " +
            "Please remove the pre-built parameters from the PR title or retarget this PR to a non-core branch.")
    }

    return errors
}

// ============================================================
// Artifact OCI tag
// ============================================================
def computeArtifactNextGenOciTagFromPR(String component, String prTargetBranch, String prTitle, String trunkBranch="master") {
    def ret = computeArtifactOciTagFromPR(component, prTargetBranch, prTitle, trunkBranch)
    return ret.contains("nextgen") ? ret : "${ret}-nextgen"
}

def computeArtifactOciTagFromPR(String component, String prTargetBranch, String prTitle, String trunkBranch="master") {
    // Validate pre-built component params before computing the tag.
    // This ensures unsupported component keys or core-branch usage are rejected early.
    def errors = validatePreBuiltComponentParams(prTitle, prTargetBranch)
    if (!errors.isEmpty()) {
        throw new Exception(errors.join('\n'))
    }

    def branchName = computeBranchFromPR(component, prTargetBranch, prTitle, trunkBranch)
    return branchName.replaceAll('/', '-')
}

// Compute the peer-component source branch for a nextgen release branch.
// Nextgen patch branches (release-nextgen-YY.M.N-YYYYMMDD) are hotfix-like branches where
// peer components are not built with the same branch name, so peer binaries/code should be
// fetched from the corresponding monthly release-nextgen branch instead:
//   - release-nextgen-25.10-YYYYMMDD  -> release-nextgen-20251011 (special case)
//   - release-nextgen-26.Y.Z-YYYYMMDD -> release-nextgen-20260Y (e.g. release-nextgen-26.3.9-20260817 -> release-nextgen-202603)
// Other release-nextgen-* branches are returned unchanged.
def computeNextgenPeerBranch(String branch) {
    if (branch ==~ /^release-nextgen-25\.10-\d{8}$/) {
        return 'release-nextgen-20251011'
    }
    def matcher = (branch =~ /^release-nextgen-(2[6-9])\.(\d+)\.\d+-\d{8}$/)
    if (matcher) {
        return String.format('release-nextgen-20%s%02d', matcher[0][1], Integer.parseInt(matcher[0][2]))
    }
    return branch
}

// ============================================================
// Branch name validation
// ============================================================
// Values resolved from the PR title are interpolated into shell scripts by the
// checkout and artifact steps. Restrict them to characters that can appear in a
// git ref, so a crafted title cannot inject shell syntax (`;`, `$()`, backticks,
// `|`, `&&`, newlines) or `..` path segments.
def validateBranchToken(String component, String value) {
    final String branchTokenReg = /^[@A-Za-z0-9][A-Za-z0-9._\/+@-]{0,127}$/
    if (value == null) {
        return value
    }
    if (!(value ==~ branchTokenReg) || value.contains('..') || value.contains('//')) {
        throw new IllegalArgumentException(
            "refusing unsafe branch value for component '${component}': ${value.inspect()}; " +
            "PR-title CI params may only contain letters, digits, '.', '_', '/', '+', '@' and '-'")
    }
    return value
}

// ============================================================
// Branch mapping
// ============================================================
// compute component branch from pr info.
def computeBranchFromPR(String component, String prTargetBranch, String prTitle, String trunkBranch="master") {
    // pr title xxx | dep1=release-x.y
    println("computeBranchFromPR component: ${component}, prTargetBranch: ${prTargetBranch}, prTitle: ${prTitle}, trunkBranch: ${trunkBranch}")

    // <main pr title> (#<main pr number>)
    final cherryPickTitleReg = /\s+\(#\d+\)$/
    if (prTitle =~ cherryPickTitleReg) {
        println("The CI params in title seem to be inherited from the master PR. To set CI params, add them as a suffix to the title after the PR number (e.g., 'Fix: ... (#123) | component=value').")
    }

    // - release-6.2
    // - release-9.0-beta.1, it's new style for beta release.
    final releaseBranchReg = /^release\-((\d+\.\d+)(-beta\.\d+)?)$/
    // - feature/release-8.1-abcdefg
    // - feature_release-8.1-abcdefg
    final wipReleaseFeatureBranchReg = /^feature[\/_]release\-(\d+\.\d+)-.+/
    // - release-6.2-20220801
    final oldHotfixBranchReg = /^release\-(\d+\.\d+)-(\d+)$/

    // - release-6.1-20230101-v6.1.2
    final newHotfixBranchReg = /^release\-\d+\.\d+\-\d+\-v((\d+\.\d+)\.\d+)/
    // - feature/release-8.1.1-abcdefg
    // - feature_release-8.1.1-abcdefg
    final historyReleaseFeatureBranchReg = /^feature[\/_]release\-((\d+\.\d+)\.\d+)-.+/

    // - release-nextgen-202603
    // - release-nextgen-20260301
    // - release-nextgen-25.10-20251123
    // - release-nextgen-26.3.9-20260817
    final nextgenReleaseBranchReg = /^release-nextgen-(\d{6,8}|(\d+\.\d+|\d+\.\d+\.\d+)-\d{8})$/

    // - feature/abcd
    // - feature_abcd
    final featureBranchReg = /^feature[\/_].*/

    // components published with patch-level branches on hotfix / patch-version branches.
    def componentsSupportPatchReleaseBranch = getPatchAwareComponents()

    // explicit component param in the PR title always wins.
    def ciParams = parseCIParamsFromPRTitle(prTitle)
    if (ciParams.containsKey(component)) {
        def resolved = ciParams[component]
        println("🎫 '${component}' on '${prTargetBranch}' resolved from PR title param '${component}=${resolved}' -> '${resolved}'")
        return validateBranchToken(component, resolved)
    }

    // Derive the release-X.Y / release-X.Y.Z branch implied by the target branch.
    def releaseBranch = null
    def patchBranch = null
    if (prTargetBranch =~ releaseBranchReg) {
        releaseBranch = String.format('release-%s', (prTargetBranch =~ releaseBranchReg)[0][1]) // => release-X.Y or release-X.Y-beta.M
    } else if (prTargetBranch =~ wipReleaseFeatureBranchReg) {
        releaseBranch = String.format('release-%s', (prTargetBranch =~ wipReleaseFeatureBranchReg)[0][1]) // => release-X.Y
    } else if (prTargetBranch =~ oldHotfixBranchReg) {
        releaseBranch = String.format('release-%s', (prTargetBranch =~ oldHotfixBranchReg)[0][1]) // => release-X.Y
    } else if (prTargetBranch =~ newHotfixBranchReg) {
        patchBranch = String.format('release-%s', (prTargetBranch =~ newHotfixBranchReg)[0][1]) // => release-X.Y.Z
        releaseBranch = String.format('release-%s', (prTargetBranch =~ newHotfixBranchReg)[0][2]) // => release-X.Y
    } else if (prTargetBranch =~ historyReleaseFeatureBranchReg) {
        patchBranch = String.format('release-%s', (prTargetBranch =~ historyReleaseFeatureBranchReg)[0][1]) // => release-X.Y.Z
        releaseBranch = String.format('release-%s', (prTargetBranch =~ historyReleaseFeatureBranchReg)[0][2]) // => release-X.Y
    }

    // Special mappings from resources/configs/component-branch-mapping.yaml take precedence
    // over the generic derivation below.
    def special = findComponentBranchMapping(prTargetBranch)
    if (special != null) {
        def components = special['components']
        def fromComponentMap = components instanceof Map && components.containsKey(component)
        def value = fromComponentMap ? components[component] : special['default']
        if (value != null) {
            def resolved = resolveBranchToken(value.toString(), prTargetBranch, releaseBranch, patchBranch, trunkBranch)
            def matchedBy = special['match'] != null ? "match='${special['match']}'" : "matchRegex='${special['matchRegex']}'"
            def valueSource = fromComponentMap ? "components.${component}" : 'default'
            println("🎯 '${component}' on '${prTargetBranch}' matched ${COMPONENT_BRANCH_MAPPING_RESOURCE} (${matchedBy}, ${valueSource}='${value}') -> '${resolved}'")
            return validateBranchToken(component, resolved)
        }
    }

    def componentBranch = prTargetBranch
    def resolvedBy
    if (prTargetBranch =~ releaseBranchReg) {
        componentBranch = releaseBranch
        resolvedBy = "release branch rule ('${prTargetBranch}' -> release-X.Y)"
    } else if (prTargetBranch =~ wipReleaseFeatureBranchReg) {
        componentBranch = releaseBranch
        resolvedBy = "feature branch on a release branch rule ('${prTargetBranch}' -> release-X.Y)"
    } else if (prTargetBranch =~ oldHotfixBranchReg) {
        componentBranch = releaseBranch
        resolvedBy = "old hotfix branch rule ('${prTargetBranch}' -> release-X.Y)"
    } else if (prTargetBranch =~ newHotfixBranchReg) {
        def patchAware = componentsSupportPatchReleaseBranch.contains(component)
        componentBranch = patchAware ? patchBranch : releaseBranch
        resolvedBy = "new hotfix branch rule (${patchAware ? 'patch-aware component -> release-X.Y.Z' : 'release-X.Y'})"
    } else if (prTargetBranch =~ historyReleaseFeatureBranchReg) {
        def patchAware = componentsSupportPatchReleaseBranch.contains(component)
        componentBranch = patchAware ? patchBranch : releaseBranch
        resolvedBy = "feature branch on a patch version rule (${patchAware ? 'patch-aware component -> release-X.Y.Z' : 'release-X.Y'})"
    } else if (prTargetBranch =~ nextgenReleaseBranchReg) {
        // peer components are fetched from the monthly release-nextgen branch.
        componentBranch = computeNextgenPeerBranch(prTargetBranch)
        resolvedBy = 'release-nextgen peer branch rule'
    } else if (prTargetBranch =~ featureBranchReg) {
        componentBranch = trunkBranch
        resolvedBy = "generic feature branch rule (trunk='${trunkBranch}')"
    } else {
        resolvedBy = 'no specific branch rule (keep the target branch)'
    }

    println("🧭 '${component}' on '${prTargetBranch}' resolved by ${resolvedBy} -> '${componentBranch}'")
    return validateBranchToken(component, componentBranch)
}

// Load and cache the special branch mapping config from
// resources/configs/component-branch-mapping.yaml. A missing or invalid config is
// treated as an empty config so a bad config never breaks every pipeline.
private Map loadComponentBranchMapping() {
    if (componentBranchMapping != null) {
        return componentBranchMapping
    }
    def config = [mappings: []]
    try {
        def text = libraryResource(COMPONENT_BRANCH_MAPPING_RESOURCE)
        def parsed = readYaml(text: text)
        if (parsed instanceof Map) {
            config = parsed
            if (!(config['mappings'] instanceof List)) {
                config['mappings'] = []
            }
        } else {
            println("⚠️ ${COMPONENT_BRANCH_MAPPING_RESOURCE} is not a map, ignore it.")
        }
    } catch (Exception e) {
        println("⚠️ failed to load ${COMPONENT_BRANCH_MAPPING_RESOURCE}: ${e.message}, ignore it.")
    }
    componentBranchMapping = config
    return componentBranchMapping
}

// Components published with patch-level branches (release-X.Y.Z) on hotfix /
// patch-version branches; other components use release-X.Y. Configured via the
// `patchAwareComponents` list in resources/configs/component-branch-mapping.yaml,
// falling back to DEFAULT_PATCH_AWARE_COMPONENTS when absent.
private List<String> getPatchAwareComponents() {
    def configured = loadComponentBranchMapping()['patchAwareComponents']
    if (configured instanceof List) {
        return configured.collect { it.toString() }
    }
    return DEFAULT_PATCH_AWARE_COMPONENTS
}

// Find the first special mapping matching the PR target branch, either by exact
// branch name (`match`) or by regex (`matchRegex`). Returns null when none match.
private Map findComponentBranchMapping(String prTargetBranch) {
    return loadComponentBranchMapping()['mappings'].find { m ->
        if (!(m instanceof Map)) {
            return false
        }
        def exact = m['match']
        if (exact != null && prTargetBranch == exact.toString()) {
            return true
        }
        def regex = m['matchRegex']
        if (regex != null && prTargetBranch ==~ regex.toString()) {
            return true
        }
        return false
    }
}

// Resolve a special mapping value into a concrete branch name.
//
// Tokens: $self -> target branch, $release -> release-X.Y, $patch -> release-X.Y.Z,
// $trunk -> caller trunk branch. Any other value is used verbatim.
private String resolveBranchToken(String value, String prTargetBranch, String releaseBranch, String patchBranch, String trunkBranch) {
    switch (value) {
        case '$self':
            return prTargetBranch
        case '$release':
            return releaseBranch ?: prTargetBranch
        case '$patch':
            return patchBranch ?: (releaseBranch ?: prTargetBranch)
        case '$trunk':
            return trunkBranch
        default:
            return value
    }
}

// ============================================================
// Git CDN
// ============================================================
// Route GitHub checkouts through the in-cluster git-cdn when the Jenkins
// instance enables it. git-cdn serves anonymous public requests first and
// returns 401 for private repositories, so Git must be able to answer with the
// github-bot-https credential after the URL is rewritten to git-cdn.
// See prow.withGitAskPass and ee-ops docs/git-cdn-jenkins-auth.md.

/*
 * Let Git try an anonymous HTTP request first and provide Jenkins' PAT only
 * after the server asks for credentials. Kept in sync with prow.withGitAskPass.
 *
 * The helper answers only for the hosts allow-listed inside
 * resources/scripts/git_askpass.sh (github.com and the in-cluster git-cdn);
 * every other host gets no credential, so a PR-controlled .gitmodules cannot
 * redirect the bot credential to an attacker host.
 */
def withGitAskPass(String credentialsId, Closure body) {
    final askPassScript = libraryResource 'scripts/git_askpass.sh'
    final tmpAskPassScript = "${env.WORKSPACE}/git-askpass-${UUID.randomUUID().toString()}"

    try {
        writeFile(file: tmpAskPassScript, text: askPassScript)
        sh label: 'Prepare Git HTTP credential helper', script: "chmod 700 '${tmpAskPassScript}'"
        withCredentials([usernamePassword(credentialsId: credentialsId, usernameVariable: 'TIPIPELINE_GIT_USERNAME', passwordVariable: 'TIPIPELINE_GIT_PASSWORD')]) {
            withEnv(["GIT_ASKPASS=${tmpAskPassScript}", 'GIT_TERMINAL_PROMPT=0']) {
                body()
            }
        }
    } finally {
        sh label: 'Remove Git HTTP credential helper', script: "rm -f '${tmpAskPassScript}'"
    }
}

// Run a git checkout body with the git-cdn HTTP credential helper installed
// when the Jenkins instance routes GitHub URLs through git-cdn.
def withGitCdnAskPass(Closure body) {
    final httpCredentialsId = gitCdnHttpCredentialsId()
    if (httpCredentialsId) {
        withGitAskPass(httpCredentialsId, body)
    } else {
        body()
    }
}

private Boolean isGitCdnEnabled() {
    return env.GIT_CDN_ENABLED?.trim()?.toBoolean()
}

private String gitCdnHttpCredentialsId() {
    def id = env.GIT_HTTP_CREDENTIALS_ID?.trim()
    return isGitCdnEnabled() && id ? id : ''
}

// Rewrite a GitHub SSH/HTTPS URL to the in-cluster git-cdn HTTP URL when the
// Jenkins instance routes GitHub through git-cdn. Non-GitHub URLs and CDN-disabled
// instances are returned unchanged so the caller keeps its original transport.
private String gitCdnRewriteUrl(String gitUrl) {
    if (!isGitCdnEnabled()) {
        return gitUrl
    }
    def matcher = (gitUrl =~ /^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([^\/\s]+)\/([^\/\s]+?)(\.git)?$/)
    if (!matcher) {
        return gitUrl
    }
    final cdnBase = env.GIT_CDN_URL?.trim() ?: 'http://git-cdn.cache.svc:8000'
    return "${cdnBase}/${matcher[0][1]}/${matcher[0][2]}.git"
}

// ============================================================
// Token broker
// ============================================================
/*
 * Extract `owner/repo` from a GitHub URL (SSH, ssh:// or HTTPS form).
 * Non-GitHub URLs return '' so callers keep their existing transport.
 */
private String githubRepoSlug(String gitUrl) {
    if (!gitUrl) {
        return ''
    }
    def matcher = (gitUrl.trim() =~ /^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([^\/\s]+)\/([^\/\s]+?)(\.git)?$/)
    return matcher ? "${matcher[0][1]}/${matcher[0][2]}".toString() : ''
}

/*
 * Repository to mint an installation token for when the token broker
 * authenticates this checkout, or '' to keep the SSH key / PAT path.
 * Enablement and the organization allowlist are shared with
 * prow.checkoutRefs, so one switch migrates both checkout paths.
 */
private String brokerRepoSlug(String gitUrl) {
    final slug = githubRepoSlug(gitUrl)
    if (!slug) {
        return ''
    }
    final parts = slug.split('/')
    return prow.useBrokerCredentials([org: parts[0], repo: parts[1]]) ? slug : ''
}

/*
 * Run a GitSCM checkout. Brokered repositories use plain git inside
 * prow.withGitAskPassFromBroker instead of the Jenkins `checkout` step: the
 * step always sends its own (empty) BasicAuth for an empty credentialsId and
 * never lets GIT_ASKPASS answer the 401, so the broker token never reaches
 * GitHub. Everything else keeps the SCM checkout.
 */
private Object checkoutWithAuth(Map scmArgs, String brokerRepo) {
    if (!brokerRepo) {
        return checkout(scmArgs)
    }
    final scm = scmArgs.scm
    final remote = scm.userRemoteConfigs[0]
    final branch = scm.branches[0].name
    final cloneOption = scm.extensions.find { it instanceof Map && it['$class'] == 'CloneOption' }
    final timeout = cloneOption?.timeout ?: 5
    // A commit checkout asks for two refspecs. The Jenkins `checkout` step splits
    // a refspec string, but this plain git fetch does not: each one is its own
    // argument or git refuses the whole line ("invalid refspec").
    final refspecs = (remote.refspec?.toString()?.trim() ?: '').split(/\s+/).findAll { it }
    refspecs.each { refspec ->
        if (refspec.contains("'")) {
            throw new IllegalArgumentException("refusing unsafe refspec '${refspec}'")
        }
    }
    final refspecArgs = refspecs.collect { "'${it}'".toString() }.join(' ')
    return prow.withGitAskPassFromBroker([repo: brokerRepo]) {
        sh label: 'Checkout with broker token', script: """#!/usr/bin/env bash
            set -e
            git --version
            git init
            git config user.email "ti-chi-bot@ci"
            git config user.name "TiChiBot"
            git config remote.origin.url '${remote.url}'
            git reset --hard || true
            git clean -ffdx || true
            git for-each-ref --format='%(refname)' 'refs/remotes/origin/pr/' | xargs -r -n 1 -I {} git update-ref -d "{}" || true
            timeout ${timeout}m git fetch --force --prune --tags -- '${remote.url}' ${refspecArgs}
            # Prefer the fetched remote branch over a stale cached local branch.
            if git show-ref --verify --quiet 'refs/remotes/origin/${branch}'; then
                git checkout -B '${branch}' 'refs/remotes/origin/${branch}'
            else
                git checkout -f '${branch}'
            fi
            echo "🧾 HEAD info:"
            git rev-parse HEAD^{commit}
            git log -n 3 --oneline
        """
    }
}

// ============================================================
// Checkout
// ============================================================
// checkout component src from git repo.
def checkout(gitUrl, component, prTargetBranch, prTitle, credentialsId="", trunkBranch="master", timeout=5) {
    def componentBranch = computeBranchFromPR(component, prTargetBranch, prTitle,  trunkBranch)
    def pluginSpec = "+refs/heads/*:refs/remotes/origin/*"
    // transfer plugin branch from pr/28 to origin/pr/28/head
    if (componentBranch.startsWith("pr/")) {
        pluginSpec = "+refs/pull/*:refs/remotes/origin/pr/*"
        componentBranch = "origin/${componentBranch}/head"
    }

    // When git-cdn is enabled the agent rewrites GitHub URLs to HTTP where the
    // SSH key cannot authenticate. Point the SCM at the git-cdn HTTP URL and bind
    // the git-cdn HTTP credential natively so the plugin manages basic auth.
    // Non-CDN instances keep the original SSH URL and credential.
    // Brokered organizations authenticate with an App installation token instead.
    final cdnUrl = gitCdnRewriteUrl(gitUrl)
    final brokerRepo = brokerRepoSlug(gitUrl)
    final scmCredentialsId = brokerRepo ? '' : ((cdnUrl != gitUrl) ? gitCdnHttpCredentialsId() : credentialsId)
    return checkoutWithAuth([
            changelog: false,
            poll: true,
            scm: [
                $class: 'GitSCM',
                branches: [[name: componentBranch]],
                doGenerateSubmoduleConfigurations: false,
                extensions: [
                    [$class: 'PruneStaleBranch'],
                    [$class: 'CleanBeforeCheckout'],
                    [$class: 'CloneOption', timeout: timeout],
                ],
                submoduleCfg: [],
                userRemoteConfigs: [[
                    credentialsId: scmCredentialsId,
                    refspec: pluginSpec,
                    url: cdnUrl,
                ]]
            ]
        ], brokerRepo)
}

def checkoutV2(gitUrl, component, prTargetBranch, prTitle, credentialsId="", trunkBranch="master", timeout=5) {
    def componentBranch = computeBranchFromPR(component, prTargetBranch, prTitle,  trunkBranch)
    def pluginSpec = "+refs/heads/$prTargetBranch:refs/remotes/origin/$prTargetBranch"
    // transfer plugin branch from pr/28 to origin/pr/28/head
    if (componentBranch.startsWith("pr/")) {
        def prId = componentBranch.substring(3)
        pluginSpec += " +refs/pull/$prId/head:refs/remotes/origin/pr/$prId/head"
        componentBranch = "origin/${componentBranch}/head"
    }
    println(gitUrl)
    println(pluginSpec)

    // When git-cdn is enabled the agent rewrites GitHub URLs to HTTP where the
    // SSH key cannot authenticate. Point the SCM at the git-cdn HTTP URL and bind
    // the git-cdn HTTP credential natively so the plugin manages basic auth.
    // Non-CDN instances keep the original SSH URL and credential.
    // Brokered organizations authenticate with an App installation token instead.
    final cdnUrl = gitCdnRewriteUrl(gitUrl)
    final brokerRepo = brokerRepoSlug(gitUrl)
    final scmCredentialsId = brokerRepo ? '' : ((cdnUrl != gitUrl) ? gitCdnHttpCredentialsId() : credentialsId)
    return checkoutWithAuth([
            changelog: false,
            poll: true,
            scm: [
                $class: 'GitSCM',
                branches: [[name: componentBranch]],
                doGenerateSubmoduleConfigurations: false,
                extensions: [
                    [$class: 'PruneStaleBranch'],
                    [$class: 'CleanBeforeCheckout'],
                    [$class: 'CloneOption', timeout: timeout],
                ],
                submoduleCfg: [],
                userRemoteConfigs: [[
                    credentialsId: scmCredentialsId,
                    refspec: pluginSpec,
                    url: cdnUrl,
                ]]
            ]
        ], brokerRepo)
}


// default fetch targetBranch
// if title contains | tidb-test=pr/xxx，fetch tidb-test from pr/xxx (with merge base branch)
// for single PR: support pr title specify tidb-test=release-x.y or tidb-test=commit-hash or tidb-test=pr/xxx
// for multi PR: support pr title specify tidb-test=pr/xxx or not specify tidb-test
def checkoutSupportBatch(gitUrl, component, prTargetBranch, prTitle, refs, credentialsId="", trunkBranch="master", timeout=5) {
    def tidbTestRefs = [] // List of tidb-test refs PR:123, PR:456
    boolean branchOrCommitSpecified = false // Flag to check if a branch or commit is specified in any PR title

    def componentBranch = prTargetBranch

    // compute the branch.
    refs.pulls.each { pull ->
        componentBranch = computeBranchFromPR(component, prTargetBranch, pull.title,  trunkBranch)
        if (componentBranch.startsWith("pr/")) {
            tidbTestRefs.add("PR:${componentBranch}") // Add as PR reference
        } else {
            // 1. some PR title contains a branch or commit
            // 2. hotfix branch or feature branch
            if (prTargetBranch != componentBranch) {
                tidbTestRefs.add("Branch:${componentBranch}")
            }
        }
    }
    def (valid, filteredRefs) = validateAndFilterRefs(tidbTestRefs)
    if (!valid) {
        echo "Error: invalid ${component} refs in multiple PRs: ${filteredRefs}"
        throw new Exception("Error: invalid ${component} refs in multiple PRs.")
    } else {
        if (filteredRefs.isEmpty()) {
            echo "No tidb-test refs specified in PR title, checkout the default branch ${componentBranch} of ${component}."
            checkoutSingle(gitUrl, componentBranch, componentBranch, credentialsId)
        } else if (filteredRefs.size() == 1 && filteredRefs[0].startsWith("Branch:")) {
            // 1. feature branch or hotfix branch
            // 2. Single PR with branch or commit sha specified
            def branch = filteredRefs[0].split(":")[1]
            println("Checkout the branch: ${branch} of ${component}")
            checkoutSingle(gitUrl, prTargetBranch, branch, credentialsId)
        } else if (filteredRefs.size() == 1 && filteredRefs[0].startsWith("PR:")) {
            // 1. single PR with PR specified
            // 2. multi PR with the same PR of tidb-test specified
            def componentPr = filteredRefs[0].split(":")[1]
            println("Checkout the PR: ${componentPr} of ${component}")
            println("Note: When specifying tidb-test=pr/xxx in the PR title, the base branch of tidb-test pr must be the same as the base branch of tidb pr.If not, please specify tidb-test=<branch> or tidb-test=<commit-hash>.")
            checkoutPRWithPreMerge(gitUrl, prTargetBranch, filteredRefs, credentialsId)
        } else {
            // multi PR specified component PR (notice: for batch merge with specific branch is not supported)
            println("Note: When specifying tidb-test=pr/xxx in the PR title, the base branch of tidb-test pr must be the same as the base branch of tidb pr.If not, please specify tidb-test=<branch> or tidb-test=<commit-hash>.")
            checkoutPRWithPreMerge(gitUrl, prTargetBranch, filteredRefs.collect { it.split(":")[1] } as List, credentialsId)
        }
    }
}

def checkoutSingle(gitUrl, prTargetBranch, branchOrCommit, credentialsId, timeout=5) {
    def refSpec = "+refs/heads/*:refs/remotes/origin/*"
    // if branchOrCommit is sha1, then use it as refSpec
    if (branchOrCommit.length() == 40) {
        println("branchOrCommit is sha1, fetch pr refs and use it as refSpec")
        refSpec += " +refs/pull/*/head:refs/remotes/origin/pr/*"
    }
    // When git-cdn is enabled the agent rewrites GitHub URLs to HTTP where the
    // SSH key cannot authenticate. Point the SCM at the git-cdn HTTP URL and bind
    // the git-cdn HTTP credential natively so the plugin manages basic auth.
    // Non-CDN instances keep the original SSH URL and credential.
    // Brokered organizations authenticate with an App installation token instead.
    final cdnUrl = gitCdnRewriteUrl(gitUrl)
    final brokerRepo = brokerRepoSlug(gitUrl)
    final scmCredentialsId = brokerRepo ? '' : ((cdnUrl != gitUrl) ? gitCdnHttpCredentialsId() : credentialsId)
    return checkoutWithAuth([
            changelog: false,
            poll: true,
            scm: [
                $class: 'GitSCM',
                branches: [[name: branchOrCommit]],
                doGenerateSubmoduleConfigurations: false,
                extensions: [
                    [$class: 'PruneStaleBranch'],
                    [$class: 'CleanBeforeCheckout'],
                    [$class: 'CloneOption', timeout: timeout],
                ],
                submoduleCfg: [],
                userRemoteConfigs: [[
                    credentialsId: scmCredentialsId,
                    refspec: refSpec,
                    url: cdnUrl,
                ]]
            ]
        ], brokerRepo)
}

def checkoutPRWithPreMerge(gitUrl, prTargetBranch, tidbTestRefsList, credentialsId) {
    // Same as checkoutWithMergeBase: the target branch is interpolated into the
    // shell (`git checkout -f origin/${prTargetBranch}`), so validate it first.
    validateBranchToken('prTargetBranch', prTargetBranch)
    // A private component pinned in a PR title used to authenticate with the
    // git-cdn PAT. Instances that retired that PAT set no HTTP credential, so
    // this path would fetch without any credential at all; a brokered
    // repository therefore mints its token the same way the other checkouts do.
    final brokerRepo = brokerRepoSlug(gitUrl)
    final checkoutPrs = {
        sh(label: 'checkout', script: """#!/usr/bin/env bash
            set -e
            git --version
            git init
            git rev-parse --resolve-git-dir .git

            # Configure git to enable non-interactive operation
            git config --global user.email "ti-chi-bot@ci" && git config --global user.name "TiChiBot"
            # Add the original repository as a remote if it hasn't been added
            git config remote.origin.url ${gitUrl}
            git config core.sparsecheckout true

            # reset & clean
            git reset --hard
            git clean -ffdx

            # fetch and checkout target branch
            refSpec="+refs/heads/${prTargetBranch}:refs/remotes/origin/${prTargetBranch}"
            git fetch --force --verbose --prune --prune-tags -- ${gitUrl} \${refSpec}
            git checkout -f origin/${prTargetBranch}
            echo "🧾 HEAD info:"
            git rev-parse HEAD^{commit}
            git log -n 3 --oneline

            # iterate over tidbTestRefsList, then checkout pr and merge into base branch
            for ref in ${tidbTestRefsList}; do
                echo "🔍 fetch \${ref} and merge into ${prTargetBranch} branch"
                prNumber=\$(echo "\${ref}" | sed 's/[^0-9]*//g')
                refSpec="+refs/pull/\${prNumber}/head:refs/remotes/origin/pr/\${prNumber}/head"
                git fetch --force --verbose --prune --prune-tags -- ${gitUrl} \${refSpec}

                # Merge the PR into the target branch
                # --no-edit uses the default commit message without launching an editor
                # If there is a merge conflict, the "||" part will execute
                echo "🔀 Merge \${ref} into ${prTargetBranch}"
                git merge  origin/pr/\${prNumber}/head --no-edit --no-ff || {
                    echo "ERROR: Merge conflict detected. Exiting with error."
                    exit 1
                }

                echo "🧾 Merge result:"
                git rev-parse HEAD^{commit}
                git log -n 3 --oneline
                echo "✅ Merge pr/\${prNumber} to base branch 🎉"
            done

            git clean -ffdx
            git rev-parse --show-toplevel
            git status -s .

            echo "✅ ~~~~~ All done. ~~~~~~"
            """
        )
    }
    if (brokerRepo) {
        return prow.withGitAskPassFromBroker([repo: brokerRepo]) {
            checkoutPrs()
        }
    }
    withGitCdnAskPass {
        sshagent(credentials: [credentialsId]) {
            sh label: 'Know hosts', script: """#!/usr/bin/env bash
                [ -d ~/.ssh ] || mkdir ~/.ssh && chmod 0700 ~/.ssh
                ssh-keyscan -t rsa,ecdsa,ed25519 github.com >> ~/.ssh/known_hosts
            """
            checkoutPrs()
        }
    }
}


// default fetch targetBranch
// if title contains | tidb=pr/xxx，fetch tidb from pr/xxx (with merge base branch)
def checkoutWithMergeBase(gitUrl, component, prTargetBranch, prTitle, trunkBranch="master", timeout=5, credentialsId="") {
    // `prTargetBranch` is REFS.base_ref and is interpolated into the shell below
    // (`git merge origin/${prTargetBranch}`), so apply the same grammar check the
    // shared checkout uses before it can reach bash.
    validateBranchToken(component, prTargetBranch)
    // example pr tilte : "feat: add new feature | tidb=pr/123"
    // componentBranch = pr/123
    // componentBranch = release-6.2
    // componentBranch = master
    def componentBranch = computeBranchFromPR(component, prTargetBranch, prTitle, trunkBranch)
    withGitCdnAskPass {
        sh(label: 'checkout', script: """#!/usr/bin/env bash
        set -e
        git --version
        git init
        git rev-parse --resolve-git-dir .git

        # Configure git to enable non-interactive operation
        git config --global user.email "ti-chi-bot@ci" && git config --global user.name "TiChiBot"
        # Add the original repository as a remote if it hasn't been added
        git config remote.origin.url ${gitUrl}
        git config core.sparsecheckout true

        # reset & clean
        git reset --hard
        git clean -ffdx

        refSpec="+refs/heads/${prTargetBranch}:refs/remotes/origin/${prTargetBranch}"

        ## checkout PR and merge base branch
        if [[ ${componentBranch} == pr/* ]]; then
            echo "🔍 fetch ${component} ${componentBranch} and merge ${prTargetBranch} branch"
            prNumber=\$(echo "${componentBranch}" | sed 's/[^0-9]*//g')
            refSpec="\${refSpec} +refs/pull/\${prNumber}/head:refs/remotes/origin/pr/\${prNumber}/head"
            git fetch --force --verbose --prune --prune-tags -- ${gitUrl} \${refSpec}
            git checkout -f origin/pr/\${prNumber}/head
            echo "🧾 HEAD info:"
            git rev-parse HEAD^{commit}
            git log -n 3 --oneline

            # Merge the latest target branch into the PR branch
            # --no-edit uses the default commit message without launching an editor
            # If there is a merge conflict, the "||" part will execute
            echo "🔀 Merge ${prTargetBranch} into ${componentBranch}"
            git merge  origin/${prTargetBranch} --no-edit --no-ff || {
                echo "ERROR: Merge conflict detected. Exiting with error."
                exit 1
            }
            echo "🧾 Merge result:"
            git rev-parse HEAD^{commit}
            git log -n 3 --oneline
            echo "✅ Merge base branch 🎉"
        else
            git fetch --force --verbose --prune --prune-tags -- ${gitUrl} \${refSpec}
            git checkout -f origin/${prTargetBranch}
            git rev-parse HEAD^{commit}
            git log -n 3 --oneline
            echo "✅ Checkout ${prTargetBranch} 🎉"
        fi

        git clean -ffdx
        git rev-parse --show-toplevel
        git status -s .

        echo "✅ ~~~~~ All done. ~~~~~~"
        """)
    }
}

// ============================================================
// Artifacts
// ============================================================
// fetch component artifact from artifactory(current http server)
// Note: useBranchInArtifactUrl is used for tiflash component, only support master branch and common release branch
def fetchAndExtractArtifact(serverUrl, component, prTargetBranch, prTitle, artifactPath, pathInArchive="", trunkBranch="master", artifactVerify=false, useBranchInArtifactUrl=false) {
    def componentBranch = computeBranchFromPR(component, prTargetBranch, prTitle, trunkBranch)
    sh(label: 'download and extract from server', script: """
        sha1=""

        if [[ "commit_${componentBranch}" =~ ^commit_[0-9a-f]{40}\$ ]]; then
            sha1="${componentBranch}"
        else
            refUrl="${serverUrl}/download/refs/pingcap/${component}/${componentBranch}/sha1"
            if [[ "${artifactVerify}" = "true" ]]; then
                refUrl="${serverUrl}/download/refs/pingcap/${component}/${componentBranch}/sha1.verify"
            fi
            echo "🔍 ref url: \${refUrl}"
            sha1="\$(curl --fail \"\${refUrl}\" | head -1)"
        fi

        artifactUrl="${serverUrl}/download/builds/pingcap/${component}/\${sha1}/${artifactPath}"
        if [[ "${useBranchInArtifactUrl}" = "true" ]]; then
            artifactUrl="${serverUrl}/download/builds/pingcap/${component}/${componentBranch}/\${sha1}/${artifactPath}"
        fi
        echo "⬇️📦 artifact url: \${artifactUrl}"
        saveFile=\$(basename \"\${artifactUrl}\")
        wget -q --retry-connrefused --waitretry=1 --read-timeout=20 --timeout=15 -t 3 -c -O \"\${saveFile}\" \"\${artifactUrl}\"
        echo "📂 extract ${pathInArchive} from \${saveFile} ..."
        tar -xzf \${saveFile} ${pathInArchive}
        rm \${saveFile}
        echo "✅ extracted ${pathInArchive} from \${saveFile} ."
    """)
}

// ============================================================
// Misc helpers
// ============================================================
def getPrDiffFiles(fullRepoName, prId, credentialsId) {
    withCredentials([string(credentialsId: "${credentialsId}", variable: 'token')]) {
        def apiUrl = "https://api.github.com/repos/${fullRepoName}/pulls/${prId}/files"
        def allFiles = []
        def page = 1
        while (true) {
            def pagedUrl = apiUrl + "?page=${page}&per_page=100"
            def response = httpRequest(url: pagedUrl, contentType: 'APPLICATION_JSON',
                httpMode: 'GET', customHeaders: [[name: 'Authorization', value: "token $token", maskValue: true]])
            if (response.status != 200) {
                error("Failed to retrieve diff files from GitHub API: ${response.status} ${response.content}")
                return []
            }
            def files = new groovy.json.JsonSlurper().parseText(response.content)
            if (files.size() == 0) {
                break
            }
            allFiles.addAll(files.collect { it.filename })
            page++
        }
        return allFiles
    }
}


/**
 * If all files matches the pattern, return true
 */
def patternMatchAllFiles(pattern, files_list) {
    for (file in files_list) {
        if (!file.matches(pattern)) {
            println "diff file not matched: ${file}"
            return false
        }
    }

    return true
}

/**
 * If all files matches the pattern, return true
 */
def patternMatchAnyFile(pattern, files_list) {
    for (file in files_list) {
        if (file.matches(pattern)) {
            println "diff file matched: ${file}"
            return true
        }
    }

    return false
}

def validateAndFilterRefs(componentRefs) {
    if (componentRefs.isEmpty()) {
        return [true, []]
    }

    def prRefs = componentRefs.findAll { it.startsWith("PR:") }
    def branchRefs = componentRefs.findAll { it.startsWith("Branch:") }

    // Check if all refs are PRs
    // if all refs are PRs, need to merge the PRs with the same base branch
    if (prRefs.size() == componentRefs.size()) {
        return [true, prRefs.unique()]
    }

    // Check if all refs are Branches and there's only one unique branch
    // 1. for hotfix branch batch merge, valid
    // 2. for feature branch batch merge, valid
    // 3. for multi PR with different branches, invalid
    if (branchRefs.size() == componentRefs.size()) {
        def uniqueBranches = branchRefs.unique()
        if (uniqueBranches.size() > 1) {
            // Multiple PR with different branches specified - not supported
            return [false, uniqueBranches]
        }
        return [true, uniqueBranches]
    }

    // Mixed refs is invalid - return false and the combined unique refs
    return [false, (prRefs + branchRefs).unique()]
}

// Extract hotfix version tag from branch name
// Returns a map containing:
//   - isHotfix: boolean indicating if this is a hotfix branch
//   - versionTag: the version tag (e.g. 'v7.1.1') if it's a hotfix branch, null otherwise
def extractHotfixInfo(String branchName) {
    def hotfixPattern = ~/^release-\d+\.\d+-\d{8}-(v\d+\.\d+\.\d+)(?:-.*)?$/
    def matcher = branchName =~ hotfixPattern
    def isHotfix = matcher.matches()
    def versionTag = isHotfix ? matcher[0][1] : null
    return [isHotfix: isHotfix, versionTag: versionTag]
}
