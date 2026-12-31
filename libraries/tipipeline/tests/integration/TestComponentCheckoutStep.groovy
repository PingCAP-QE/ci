import org.junit.After
import org.junit.Before
import org.junit.Test
import static org.junit.Assert.*

/**
 * Execute the broker checkout shell from prow.groovy against local Git
 * repositories. Only the credential scope is stubbed; Git itself is real.
 *
 * Usage: groovy libraries/tipipeline/tests/integration/TestComponentCheckoutStep.groovy
 */
class TestComponentCheckoutStep {
    private File root
    private File remote
    private File bin
    private def prow
    private Map lastEnv = [:]
    private String firstCommit
    private String secondCommit

    // Propagate assertion failures to the presubmit's shell exit status.
    static void main(String[] args) {
        org.junit.runner.JUnitCore.main(TestComponentCheckoutStep.name)
    }

    @Before
    void setUp() {
        root = File.createTempDir('component-checkout-', '')
        // The checkout shell wraps the fetch in `timeout`, which macOS does not
        // ship. Shim it so the test measures git behaviour, not coreutils.
        bin = new File(root, 'bin')
        bin.mkdirs()
        final timeout = new File(bin, 'timeout')
        timeout.text = '#!/bin/sh\nshift\nexec "$@"\n'
        timeout.setExecutable(true)

        remote = new File(root, 'remote.git')
        final seed = new File(root, 'seed')
        run(root, ['git', 'init', '--bare', remote.absolutePath])
        run(root, ['git', 'init', seed.absolutePath])
        git(seed, 'config', 'user.email', 'test@example.com')
        git(seed, 'config', 'user.name', 'Checkout Test')
        git(seed, 'symbolic-ref', 'HEAD', 'refs/heads/release-8.5')
        final version = new File(seed, 'version')
        version.text = 'A\n'
        git(seed, 'add', 'version')
        git(seed, 'commit', '-m', 'A')
        firstCommit = git(seed, 'rev-parse', 'HEAD')
        version.text = 'B\n'
        git(seed, 'commit', '-am', 'B')
        secondCommit = git(seed, 'rev-parse', 'HEAD')
        git(seed, 'push', remote.absolutePath, 'HEAD:refs/heads/release-8.5')
        git(remote, 'update-ref', 'refs/tags/stable', firstCommit)
        git(remote, 'update-ref', 'refs/pull/259/head', secondCommit)
        git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/release-8.5')

        final binding = new Binding()
        binding.setVariable('env', [:])
        prow = new GroovyShell(binding).parse(
            new File('libraries/tipipeline/vars/prow.groovy'))
    }

    @After
    void tearDown() {
        root?.deleteDir()
    }

    // Ignore host Git configuration/credentials and forbid network transports.
    private Map environment() {
        return [
            PATH              : "${bin.absolutePath}:${System.getenv('PATH') ?: '/usr/bin:/bin'}".toString(),
            HOME              : root.absolutePath,
            GIT_CONFIG_GLOBAL : '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_ALLOW_PROTOCOL: 'file',
            GIT_AUTHOR_NAME   : 'Checkout Test',
            GIT_AUTHOR_EMAIL  : 'test@example.com',
            GIT_COMMITTER_NAME : 'Checkout Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
        ]
    }

    private String run(File directory, List<String> command) {
        final builder = new ProcessBuilder(command)
        builder.directory(directory)
        builder.redirectErrorStream(true)
        builder.environment().clear()
        builder.environment().putAll(environment())
        final process = builder.start()
        final output = process.inputStream.text
        assertEquals("${command.join(' ')} failed in ${directory}:\n${output}",
            0, process.waitFor())
        return output.trim()
    }

    private String git(File directory, String... args) {
        return run(directory, ['git'] + args.toList())
    }

    /**
     * The checkout hands its inputs to resources/scripts/git_checkout.sh through
     * withEnv, so this binds the two steps to the real resource and to a bash
     * run that receives exactly that environment. The env plumbing is therefore
     * exercised, not only the shell.
     */
    private void bindCheckoutSteps(File directory, Closure onResult = null) {
        prow.binding.setVariable('libraryResource', { String path ->
            new File("libraries/tipipeline/resources/${path}").text
        })
        prow.binding.setVariable('withEnv', { List envs, Closure body ->
            lastEnv = envs.collectEntries { def pair = it.toString().split('=', 2); [(pair[0]): pair.length > 1 ? pair[1] : ''] }
            body()
        })
        prow.binding.setVariable('sh', { Map step ->
            final builder = new ProcessBuilder(['bash', '-c', step.script.toString()])
            builder.directory(directory)
            builder.redirectErrorStream(true)
            builder.environment().clear()
            builder.environment().putAll(environment())
            builder.environment().putAll(lastEnv)
            final process = builder.start()
            final output = process.inputStream.text
            final rc = process.waitFor()
            onResult?.call(rc, output)
            return output
        })
    }

    private void checkout(File directory, String branch,
                          String refspec = '+refs/heads/*:refs/remotes/origin/*') {
        directory.mkdirs()
        bindCheckoutSteps(directory) { int rc, String output ->
            assertEquals("checkout of '${branch}' failed:\n${output}", 0, rc)
        }
        prow.checkoutPeer([
            url    : remote.absolutePath,
            fetch  : [refspec],
            branch : branch,
            timeout: 1,
        ])
    }

    /**
     * Run the checkout expecting it to refuse, and return its output. Used for
     * the cases where `git checkout` must not guess.
     */
    private String checkoutExpectingFailure(File directory, String branch,
                                            String refspec = '+refs/heads/*:refs/remotes/origin/*') {
        directory.mkdirs()
        String captured = ''
        bindCheckoutSteps(directory) { int rc, String output ->
            captured = output
            assertNotEquals("the checkout must refuse '${branch}':\n${output}", 0, rc)
        }
        prow.checkoutPeer([
            url    : remote.absolutePath,
            fetch  : [refspec],
            branch : branch,
            timeout: 1,
        ])
        return captured
    }

    private void seedCachedSettings(File directory) {
        git(directory, 'init')
        git(directory, 'config', 'core.hooksPath', '.git/hooks')
        git(directory, 'config', 'core.fsmonitor', 'false')
        git(directory, 'config', 'include.path', 'stale')
        git(directory, 'config', 'filter.stale.clean', 'false')
        new File(directory, '.git/info/attributes').text = 'version filter=stale\n'
        ['post-checkout', 'post-merge'].each { name ->
            final hook = new File(directory, ".git/hooks/${name}")
            hook.text = '#!/bin/sh\ntouch ../unexpected-hook\n'
            hook.setExecutable(true)
        }
    }

    private void assertCleanCheckout(File directory) {
        assertFalse(new File(root, 'unexpected-hook').exists())
        assertFalse(new File(directory, '.git/info/attributes').exists())
        assertFalse(new File(directory, '.git/hooks').listFiles()?.any { !it.name.endsWith('.sample') } ?: false)
        assertFalse((git(directory, 'config', '--local', '--list') =~ /(?i)core[.](hookspath|fsmonitor)|include[.]|filter[.]/).find())
    }

    @Test
    void shouldRestoreOnlyGitPacksAndRefsForTheSamePullRequest() {
        prow.binding.env.JOB_NAME = 'tikv/copr-test/pull_integration_test'
        final refs = [org: 'tikv', repo: 'copr-test', base_ref: 'main', base_sha: firstCommit,
                          pulls: [[number: 1, sha: secondCommit]]]
        final peer = 'pingcap/tidb'
        final directory = new File(root, 'writer')
        checkout(directory, 'release-8.5')
        seedCachedSettings(directory)
        final key = prow.getCacheKey('git', refs, peer)
        final entry = new File(root, key)
        final patterns = prow.gitCacheIncludes().split(',').collect {
            java.nio.file.FileSystems.default.getPathMatcher("glob:${it}")
        }
        directory.eachFileRecurse { file ->
            final relative = directory.toPath().relativize(file.toPath())
            if (file.isFile() && patterns.any { it.matches(relative) }) {
                final target = entry.toPath().resolve(relative)
                target.parent.toFile().mkdirs()
                java.nio.file.Files.copy(file.toPath(), target)
            }
        }
        assertTrue(new File(entry, '.git/packed-refs').isFile())
        assertTrue(new File(entry, '.git/objects/pack').list().any { it.endsWith('.pack') })
        ['.git/config', '.git/info', '.git/hooks', 'version'].each { name ->
            assertFalse(name, new File(entry, name).exists())
        }
        final other = refs + [pulls: [[number: 2, sha: secondCommit]]]
        assertFalse(new File(root, prow.getCacheKey('git', other, peer)).exists())
        assertEquals([], prow.getRestoreKeys('git', other, peer))
        checkout(entry, 'release-8.5')
        assertEquals(secondCommit, git(entry, 'rev-parse', 'HEAD'))
        assertCleanCheckout(entry)
    }

    @Test
    void shouldRefreshCachedBranchesToTheFetchedRemoteCommit() {
        final cases = [
            [name: 'remote advances', branch: 'release-8.5',
             cached: firstCommit, fetched: secondCommit],
            [name: 'remote force-resets', branch: 'release-8.5',
             cached: secondCommit, fetched: firstCommit],
            [name: 'branch with slash', branch: 'feature/cache-refresh',
             cached: firstCommit, fetched: secondCommit],
        ]
        cases.eachWithIndex { c, index ->
            final directory = new File(root, "cached-${index}")
            final remoteRef = "refs/heads/${c.branch}".toString()
            git(remote, 'update-ref', remoteRef, c.cached)
            run(root, ['git', 'clone', '--branch', c.branch, remote.absolutePath, directory.absolutePath])
            assertEquals("${c.name}: cached checkout", c.cached, git(directory, 'rev-parse', 'HEAD'))

            git(remote, 'update-ref', remoteRef, c.fetched)
            seedCachedSettings(directory)
            checkout(directory, c.branch)
            assertCleanCheckout(directory)

            assertEquals("${c.name}: fetch must update the remote-tracking ref", c.fetched,
                git(directory, 'rev-parse', "refs/remotes/origin/${c.branch}".toString()))
            assertEquals("${c.name}: checkout must not reuse the cached commit", c.fetched,
                git(directory, 'rev-parse', 'HEAD'))
            assertEquals("${c.name}: local branch must also advance", c.fetched,
                git(directory, 'rev-parse', "refs/heads/${c.branch}".toString()))
        }
    }

    @Test
    void shouldCreateFreshLocalBranchesFromFetchedRefs() {
        git(remote, 'update-ref', 'refs/heads/feature/cache-refresh', secondCommit)
        ['release-8.5', 'feature/cache-refresh'].eachWithIndex { branch, index ->
            final directory = new File(root, "fresh-${index}")
            checkout(directory, branch)
            assertEquals("${branch}: fresh checkout must use the remote commit", secondCommit,
                git(directory, 'rev-parse', 'HEAD'))
            assertEquals("${branch}: fresh checkout must create the local branch", "refs/heads/${branch}".toString(),
                git(directory, 'symbolic-ref', 'HEAD'))
        }
    }

    @Test
    void shouldPreserveDetachedTagCommitAndPullRequestCheckouts() {
        final cases = [
            [name: 'tag', branch: 'stable', expected: firstCommit,
             refspec: '+refs/heads/*:refs/remotes/origin/*'],
            [name: 'commit', branch: firstCommit, expected: firstCommit,
             refspec: '+refs/heads/*:refs/remotes/origin/*'],
            [name: 'pull request', branch: 'origin/pr/259/head', expected: secondCommit,
             refspec: '+refs/pull/*:refs/remotes/origin/pr/*'],
        ]
        cases.eachWithIndex { c, index ->
            final directory = new File(root, "fallback-${index}")
            checkout(directory, c.branch, c.refspec)
            assertEquals("${c.name}: checkout must resolve the requested ref", c.expected,
                git(directory, 'rev-parse', 'HEAD'))
            assertEquals("${c.name}: checkout must stay detached", 'HEAD',
                git(directory, 'rev-parse', '--abbrev-ref', 'HEAD'))
        }
    }

    @Test
    void shouldPreferTheRemoteBranchWhenATagHasTheSameName() {
        git(remote, 'update-ref', 'refs/heads/stable', secondCommit)
        final directory = new File(root, 'same-name')

        checkout(directory, 'stable')

        assertEquals('the remote branch must take priority over the older tag', secondCommit,
            git(directory, 'rev-parse', 'HEAD'))
        assertEquals('the checkout must create the local branch', 'refs/heads/stable',
            git(directory, 'symbolic-ref', 'HEAD'))
        assertEquals('the tag itself must not move', firstCommit,
            git(directory, 'rev-parse', 'refs/tags/stable'))
    }

    /**
     * The remote deletes the branch a cached workspace still has locally.
     * `fetch --prune` drops the remote-tracking ref, and the stale local branch
     * must not be checked out silently.
     */
    @Test
    void shouldRefuseAStaleCachedBranchThatTheRemoteDeleted() {
        final directory = new File(root, 'stale-branch')
        run(root, ['git', 'clone', '--branch', 'release-8.5',
                   remote.absolutePath, directory.absolutePath])
        final head = git(directory, 'rev-parse', 'HEAD')
        assertEquals('the branch is present before it is deleted', 'refs/heads/release-8.5',
            git(directory, 'symbolic-ref', 'HEAD'))

        git(remote, 'update-ref', '-d', 'refs/heads/release-8.5')

        final output = checkoutExpectingFailure(directory, 'release-8.5')

        assertTrue("the refusal must say why:\n${output}",
            output.contains("is not a branch or tag that was fetched"))
        assertEquals('the stale local branch must not become HEAD', head,
            git(directory, 'rev-parse', 'HEAD'))
    }

    /**
     * A tracked file whose name matches the pin used to satisfy
     * `git checkout -f <name>` without moving HEAD.
     */
    @Test
    void shouldNotCheckOutAFileThatSharesThePinnedName() {
        final directory = new File(root, 'name-collision')
        run(root, ['git', 'clone', remote.absolutePath, directory.absolutePath])
        // The harness clears the identity, so give the clone one before it commits.
        git(directory, 'config', 'user.email', 'test@example.com')
        git(directory, 'config', 'user.name', 'Checkout Test')
        new File(directory, 'release-9.9').text = 'not a ref\n'
        git(directory, 'add', 'release-9.9')
        git(directory, 'commit', '-m', 'add a file named like a branch')
        final head = git(directory, 'rev-parse', 'HEAD')

        final output = checkoutExpectingFailure(directory, 'release-9.9')

        assertTrue("the refusal must say why:\n${output}",
            output.contains("is not a branch or tag that was fetched"))
        assertEquals('a file with the pinned name must not satisfy the checkout', head,
            git(directory, 'rev-parse', 'HEAD'))
    }

    @Test
    void shouldMergePullRequestWhenOptionalMergeFieldsAreEmpty() {
        git(remote, 'update-ref', 'refs/heads/release-8.5', firstCommit)
        final baseFetch = '+refs/heads/release-8.5:refs/remotes/origin/release-8.5'
        final pullFetch = '+refs/pull/259/head:refs/remotes/origin/pr/259/head'
        final cases = [
            [name: 'fetch during merge', fetch: [baseFetch],
             merge: [refspec: pullFetch, ref: 'origin/pr/259/head']],
            [name: 'merge an already fetched ref', fetch: [baseFetch, pullFetch],
             merge: [ref: 'origin/pr/259/head']],
        ]

        cases.eachWithIndex { c, index ->
            final directory = new File(root, "pr-merge-${index}")
            directory.mkdirs()
            seedCachedSettings(directory)
            bindCheckoutSteps(directory) { int rc, String output ->
                assertEquals("${c.name}: checkout failed:\n${output}", 0, rc)
            }

            prow.checkoutSpec(prow.peerSpec([
                url     : remote.absolutePath,
                fetch   : c.fetch,
                checkout: 'origin/release-8.5',
                merges  : [c.merge],
                timeout : 1,
            ]))

            assertCleanCheckout(directory)
            assertEquals("${c.name}: PR head must be the merge's second parent",
                secondCommit, git(directory, 'rev-parse', 'HEAD^2'))
        }
    }
}
