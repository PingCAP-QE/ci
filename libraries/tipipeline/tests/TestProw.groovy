import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.experimental.runners.Enclosed
import static org.junit.Assert.*

/**
 * Table-driven unit tests for the Jenkins-independent parts of prow.groovy.
 *
 * Usage:
 *   groovy libraries/tipipeline/tests/TestProw.groovy
 */
@RunWith(Enclosed.class)
class TestProw {
    private static def loadProw(Map steps = [:]) {
        def binding = new Binding()
        // `env` is a Jenkins global; give the script a minimal one unless a test
        // wants specific values. Every real build carries a JOB_NAME, and the
        // checkout refuses to run without one, so the default is a job name whose
        // repository matches `refs()`.
        // A test asks for "this build has no job name" with `JOB_NAME: null`.
        def env = steps.containsKey('env') ? steps['env'] : [:]
        if (!env.containsKey('JOB_NAME')) {
            env = env + [JOB_NAME: 'pingcap/tidb/latest/pull_unit_test']
        }
        steps.each { name, value -> binding.setVariable(name, value) }
        binding.setVariable('env', env)
        // Every checkout hands its inputs to resources/scripts/git_checkout.sh
        // through withEnv and reads that resource. A test overrides either stub
        // when it wants to inspect them.
        if (!steps.containsKey('libraryResource')) {
            binding.setVariable('libraryResource', { String path -> "#!/usr/bin/env bash\n# ${path}\n" })
        }
        if (!steps.containsKey('withEnv')) {
            binding.setVariable('withEnv', { List environment, Closure body -> body() })
        }
        if (!steps.containsKey('sh')) {
            binding.setVariable('sh', { Map args -> })
        }
        new GroovyShell(binding).parse(
            new File("libraries/tipipeline/vars/prow.groovy"))
    }

    /** The environment a checkout hands to resources/scripts/git_checkout.sh. */
    private static List<String> checkoutEnvs(List events) {
        return events.findAll { it.toString().startsWith('TIPIPELINE_CHECKOUT_') }
    }

    /** The shell the checkout runs; its quoting and resolution live there. */
    private static String checkoutResource() {
        return new File('libraries/tipipeline/resources/scripts/git_checkout.sh').text
    }

    private static def refs() {
        [
            org: 'pingcap',
            repo: 'tidb',
            base_ref: 'main',
            base_sha: 'abcdef1234567890',
            pulls: [[number: 123, sha: '1234567890abcdef']],
        ]
    }

    static class Syntax {
        @Test
        void shouldLoadProwSharedLibrary() {
            loadProw()
        }

        @Test
        void shouldProvideGitAskPassAsLibraryResource() {
            assertTrue(
                'Git askpass helper must be under the Jenkins library resources directory',
                new File('libraries/tipipeline/resources/scripts/git_askpass.sh').isFile())
        }

        @Test
        void shouldProvideBrokerAskPassAsLibraryResource() {
            assertTrue(
                'Token broker askpass helper must be under the Jenkins library resources directory',
                new File('libraries/tipipeline/resources/scripts/git_askpass_broker.sh').isFile())
        }
    }

    static class CacheKeys {
        private def script

        @Before
        void setUp() {
            script = loadProw()
        }

        @Test
        void shouldBuildPullRequestCacheKeys() {
            def pullRefs = refs()

            assertEquals(
                'git/pingcap/tidb/pr-main-abcdef1-1234567',
                script.getCacheKey('git', pullRefs))
            assertEquals([
                'git/pingcap/tidb/branch-main-',
            ], script.getRestoreKeys('git', pullRefs))
        }

        @Test
        void shouldBuildBranchCacheKeysWithoutPullRequests() {
            def branchRefs = refs() + [pulls: []]

            assertEquals(
                'git/pingcap/tidb/branch-main-abcdef1',
                script.getCacheKey('git', branchRefs))
            assertEquals(
                ['git/pingcap/tidb/branch-main-'],
                script.getRestoreKeys('git', branchRefs))
        }

        @Test
        void shouldOnlyRestorePullRequestCachesFromBranchBuilds() {
            def pullRefs = refs()
            def restoreKeys = script.getRestoreKeys('git', pullRefs)
            def cacheKey = script.getCacheKey('git', pullRefs)

            assertTrue('restore keys must be scoped to branch builds',
                restoreKeys.every { it ==~ /.*\/branch-[^\/]+-$/ })
            assertFalse('a pull request cache must not start with its own restore prefix',
                cacheKey.startsWith(restoreKeys[0]))
        }

        @Test
        void shouldRestoreBranchCachesFromTheSameBranch() {
            def branchRefs = refs() + [pulls: []]

            assertTrue(script.getCacheKey('git', branchRefs)
                .startsWith(script.getRestoreKeys('git', branchRefs)[0]))
        }
    }

    static class PublicCheckout {
        @Test
        void shouldUsePublicHttpsCheckoutUrlAndPullRefspec() {
            def events = []
            def script = loadProw(
                withEnv: { List environment, Closure body ->
                    events.addAll(environment.collect { it.toString() })
                    body()
                })

            script.checkoutPublicRefs(refs(), 7, false, 'https://github.example')

            def env = checkoutEnvs(events)
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_REMOTE=https://github.example/pingcap/tidb.git'))
            assertTrue(env.contains(
                "TIPIPELINE_CHECKOUT_FETCH=+refs/heads/main:refs/remotes/origin/main\n" +
                    '+refs/pull/123/head:refs/remotes/origin/pr/123/head'))
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_REF=origin/main'))
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_SHA=abcdef1234567890'))
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_TIMEOUT=7'))
        }

        @Test
        void shouldKeepRefsDirNonEmptyForStashTransfer() {
            def checkoutScript = checkoutResource()

            assertTrue(
                'checkout must resolve the real git refs path for submodule/worktree checkouts',
                checkoutScript.contains('git rev-parse --git-path refs'))
            assertTrue(
                'checkout must leave a file under the resolved refs directory so it survives stash/unstash',
                checkoutScript.contains('mkdir -p "$refs_dir"'))
            assertTrue(
                'checkout must leave a file under the resolved refs directory so it survives stash/unstash',
                checkoutScript.contains('touch "$refs_dir/.keep"'))
        }

        @Test
        void shouldRefuseAShellInjectionInTheBaseSha() {
            def script = loadProw(
                sh: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script.checkoutPublicRefs(
                    refs() + [base_sha: 'abcdef1; rm -rf /'], 7, false, 'https://github.example')
                fail('expected the base sha to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('not a git object name'))
            }
        }

        @Test
        void shouldRefuseARefsRepoThatDiffersFromTheJobFolder() {
            def script = loadProw(
                env: [JOB_NAME: 'pingcap/tidb/latest/ghpr_build'],
                sh: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script.checkoutPublicRefs(refs() + [repo: 'tiflow'], 7, false, 'https://github.example')
                fail('expected the mismatched repository to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('is bound to pingcap/tidb'))
            }
        }

        @Test
        void shouldRefuseARefsRepoThatDiffersFromAThreeSegmentAliasJob() {
            // `latest` alias jobs are registered as `<org>/<repo>/<job>`: the
            // repository is still the first two segments.
            def script = loadProw(
                env: [JOB_NAME: 'pingcap/tidb/ghpr_build'],
                sh: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script.checkoutPublicRefs(refs() + [repo: 'tiflow'], 7, false, 'https://github.example')
                fail('expected the mismatched repository to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('is bound to pingcap/tidb'))
            }
        }

        @Test
        void shouldAcceptAThreeSegmentAliasJobName() {
            def events = []
            def script = loadProw(
                env: [JOB_NAME: 'pingcap/tidb/ghpr_build'],
                sh: { Map args -> events << args })

            script.checkoutPublicRefs(refs(), 7, false, 'https://github.example')

            assertEquals('one checkout shell call', 1, events.size())
        }

        @Test
        void shouldRefuseAJobNameThatCannotNameARepository() {
            def script = loadProw(
                env: [JOB_NAME: 'ghpr_build'],
                sh: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script.checkoutPublicRefs(refs(), 7, false, 'https://github.example')
                fail('expected a job name with no repository to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('cannot be verified'))
            }
        }

        @Test
        void shouldRefuseWhenTheBuildHasNoJobName() {
            def script = loadProw(
                env: [JOB_NAME: null],
                sh: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script.checkoutPublicRefs(refs(), 7, false, 'https://github.example')
                fail('expected the missing job name to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('JOB_NAME is not set'))
            }
        }

        @Test
        void shouldAcceptARefsRepoThatMatchesTheJobFolderIgnoringCase() {
            def events = []
            def script = loadProw(
                env: [JOB_NAME: 'pingcap-qe/tidb-test/latest/pull_unit_test'],
                sh: { Map args -> events << args })

            script.checkoutPublicRefs(
                refs() + [org: 'PingCAP-QE', repo: 'tidb-test'], 7, false, 'https://github.example')

            assertEquals('one checkout shell call', 1, events.size())
        }

        @Test
        void shouldRefuseANonBranchBaseRef() {
            def script = loadProw(
                sh: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script.checkoutPublicRefs(
                    refs() + [base_ref: 'main$(id)'], 7, false, 'https://github.example')
                fail('expected the base ref to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('not a plain branch name'))
            }
        }

        @Test
        void shouldRefuseAnOrgNameThatIsNotPlain() {
            def script = loadProw(
                sh: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script.checkoutPublicRefs(
                    refs() + [org: 'pingcap/../evil'], 7, false, 'https://github.example')
                fail('expected the org name to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('not a plain GitHub organization name'))
            }
        }

        @Test
        void shouldRefuseARepoNameThatIsNotPlain() {
            def script = loadProw(
                sh: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script.checkoutPublicRefs(
                    refs() + [repo: 'tidb$(id)'], 7, false, 'https://github.example')
                fail('expected the repo name to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('not a plain GitHub repository name'))
            }
        }
    }

    static class TicseJobBinding {
        @Test
        void shouldKeepTheLegacyJobIdentityAndCheckoutTheRequestedRepository() {
            def cases = [
                [job: 'tidbcloud/cloud-storage-engine/pull_integration_realcluster_test_next_gen',
                 org: 'pingcap', repo: 'ticse'],
                [job: 'tidbcloud/cloud-storage-engine/pull_integration_realcluster_test_next_gen',
                 org: 'tidbcloud', repo: 'cloud-storage-engine'],
                [job: 'tidbcloud/cloud-storage-engine/pull_unit_test',
                 org: 'tidbcloud', repo: 'cloud-storage-engine'],
                [job: 'pingcap/ticse/pull_integration_realcluster_test_next_gen',
                 org: 'pingcap', repo: 'ticse'],
            ]
            cases.each { c ->
                def events = []
                def jobEnv = [JOB_NAME: c.job, GIT_CDN_ENABLED: 'true']
                def requested = refs() + [org: c.org, repo: c.repo]
                def originalRefs = requested.toString()
                def script = loadProw(
                    env: jobEnv,
                    sshagent: { Map args, Closure body ->
                        events << args.credentials
                        body()
                    },
                    withEnv: { List environment, Closure body ->
                        events.addAll(environment.collect { it.toString() })
                        body()
                    },
                    sh: { Map args -> events << args.label },
                    error: { String message -> throw new IllegalStateException(message) })

                script.checkoutRefs(requested, 'github-bot-ssh', 5)

                assertTrue("${c}: retain the explicit credential", events.contains(['github-bot-ssh']))
                assertTrue("${c}: checkout the requested repository", events.contains(
                    "TIPIPELINE_CHECKOUT_REMOTE=git@github.com:${c.org}/${c.repo}.git".toString()))
                assertTrue("${c}: retain the base SHA", events.contains('TIPIPELINE_CHECKOUT_SHA=abcdef1234567890'))
                assertTrue("${c}: retain the pull SHA", events.contains('TIPIPELINE_CHECKOUT_MERGE_SHAS=1234567890abcdef'))
                assertTrue("${c}: reach the checkout step", events.contains('Checkout and merge pull request(s) to target if exist'))
                assertEquals("${c}: do not rewrite REFS", originalRefs, requested.toString())
                assertEquals("${c}: retain the job identity", c.job, jobEnv.JOB_NAME)
            }
        }

        @Test
        void shouldRejectOtherJobsAndOtherRepositoriesForTheMigrationException() {
            def legacyJob = 'tidbcloud/cloud-storage-engine/pull_integration_realcluster_test_next_gen'
            def cases = [
                [job: legacyJob, org: 'pingcap', repo: 'tidb'],
                [job: legacyJob, org: 'pingcap', repo: 'ticse-other'],
                [job: legacyJob, org: 'tikv', repo: 'ticse'],
                [job: legacyJob, org: 'tidbcloud', repo: 'ticse'],
                [job: legacyJob, org: 'third-party', repo: 'cloud-storage-engine'],
            ] + [
                'tidbcloud/cloud-storage-engine/pull_unit_test',
                'tidbcloud/cloud-storage-engine/latest/pull_integration_realcluster_test_next_gen',
                'tidbcloud/cloud-storage-engine/dedicated/pull_integration_realcluster_test_next_gen',
                "${legacyJob}_extra".toString(),
                "${legacyJob}/1".toString(),
                "folder/${legacyJob}".toString(),
                'tidbcloud/cloud-storage-engine/prefix_pull_integration_realcluster_test_next_gen',
                'tidbcloud/cloud-storage-engine-other/pull_integration_realcluster_test_next_gen',
                'pingcap/tidb/pull_integration_realcluster_test_next_gen',
            ].collect { [job: it, org: 'pingcap', repo: 'ticse'] }
            cases.each { c ->
                def events = []
                def script = loadProw(
                    env: [JOB_NAME: c.job],
                    sh: { Map args -> events << args },
                    error: { String message -> throw new IllegalStateException(message) })
                try {
                    script.checkoutPublicRefs(refs() + [org: c.org, repo: c.repo])
                    fail("${c}: expected the repository mismatch to be refused")
                } catch (IllegalStateException expected) {
                    assertTrue("${c}: reject at the job binding", expected.message.contains('is bound to'))
                }
                assertTrue("${c}: refuse before checkout shell execution", events.isEmpty())
            }
        }
    }

    /**
     * The submodule transport has exactly two shapes, chosen by whether the
     * instance has a token broker. There is no client-side `.gitmodules` check
     * any more: the broker policy decides which repositories a pull request may
     * reach, so `.gitmodules` is no longer a control that can be bypassed.
     */
    static class SubmoduleTransport {
        private static List renderUpdate(Map env, String jobName = 'pingcap/tidb/release-8.5/pull_build') {
            final events = []
            def script = loadProw(
                env: [JOB_NAME: jobName, WORKSPACE: '/tmp/ws'] + env,
                libraryResource: { String path -> '#!/bin/sh\nexit 0\n' },
                writeFile: { Map args -> events << "write:${args.file}".toString() },
                readFile: { Map args -> "url = git@github.com:pingcap-inc/enterprise-extensions.git\n" },
                sshagent: { Map args, Closure body -> body() },
                withEnv: { List envs, Closure body ->
                    events << ('env:' + envs.collect { it.toString() }.join(' '))
                    body()
                },
                sh: { Map args -> events << (args.script ?: '').toString() })

            script.checkoutRefs([org: 'pingcap', repo: 'tidb', base_ref: 'release-8.5',
                                 base_sha: 'abcdef1234567890',
                                 pulls: [[number: 12, sha: '1234567890abcdef']]],
                'github-bot-ssh', 7, true)
            return events
        }

        @Test
        void shouldFetchSubmodulesThroughTheBrokerWhenItIsEnabled() {
            final events = renderUpdate([GIT_BROKER_ENABLED: 'true',
                                         GIT_BROKER_URL   : 'http://broker.example'])

            final update = events.find { it.contains('git submodule update') }
            assertTrue("the update still runs:\n${events}", update != null)
            assertFalse("the broker path must not fall back to the SSH key:\n${update}",
                update.contains('GIT_SSH_COMMAND'))

            final scope = events.find { it.startsWith('env:') && it.contains('GIT_ASKPASS=') }
            assertTrue("a broker credential helper must be installed: ${events}", scope != null)
            // `withEnv` only overrides what it names, and the main checkout wraps
            // this step with its own repository list. Naming the variable with an
            // empty value is what keeps the broker policy (not that list) the
            // gate for `.gitmodules` content.
            assertTrue("the update must clear any inherited allowlist:\n${scope}",
                scope.contains('GIT_CREDENTIAL_ALLOWED_REPOS='))
            assertFalse("it must not install a list of its own:\n${scope}",
                scope.matches('.*GIT_CREDENTIAL_ALLOWED_REPOS=\\S+.*'))
        }

        @Test
        void shouldNotRefuseASubmoduleForBeingOutsideAClientSideAllowlist() {
            // The `.gitmodules` above names pingcap-inc, which is not the job's
            // own organization. That used to be a refusal; the decision now
            // belongs to the broker policy.
            final events = renderUpdate([GIT_BROKER_ENABLED: 'true',
                                         GIT_BROKER_URL   : 'http://broker.example'])
            assertTrue('the update must run instead of being refused',
                events.any { it.contains('git submodule update') })
        }

        @Test
        void shouldFallBackToTheInheritedCredentialWithoutABroker() {
            final events = renderUpdate([:])

            final update = events.find { it.contains('git submodule update') }
            assertTrue("the legacy transport is kept:\n${update}",
                update.contains('GIT_SSH_COMMAND="ssh -o StrictHostKeyChecking=yes"'))
            assertTrue("and the log says why:\n${update}",
                update.contains('has no Git token broker'))
        }
    }

    static class PrivateCheckout {
        @Test
        void shouldSkipGithubHostKeyScanWhenCdnIsEnabled() {
            def events = []
            def script = loadProw(
                env: [GIT_CDN_ENABLED: 'true'],
                sshagent: { Map args, Closure body ->
                    events << "sshagent:${args.credentials}".toString()
                    body()
                },
                withEnv: { List environment, Closure body ->
                    events.addAll(environment.collect { it.toString() })
                    body()
                },
                sh: { Map args -> events << (args.script ?: '').toString() },
            )

            script.checkoutPrivateRefs(
                refs(), 'github-sre-bot-ssh', 7, false, 'github.com')

            assertEquals('sshagent:[github-sre-bot-ssh]', events[0])
            assertTrue(checkoutEnvs(events).contains(
                'TIPIPELINE_CHECKOUT_REMOTE=git@github.com:pingcap/tidb.git'))
            assertFalse('no host key scan on the cdn path',
                events.any { it.contains('Seed SSH host keys') })
        }

        @Test
        void shouldSeedGithubHostKeysFromThePublishedList() {
            def events = []
            def script = loadProw(
                env: [:],
                sshagent: { Map args, Closure body -> body() },
                sh: { Map args -> events << (args.script ?: '').toString() },
            )

            script.checkoutPrivateRefs(refs(), 'github-bot-ssh', 7, false, 'github.com')

            def seed = events.find { it.contains('api.github.com/meta') }
            assertNotNull('host keys must come from the published list', seed)
            assertTrue('every key is recorded for the host', seed.contains("sed 's/^/github.com /'"))
            assertFalse('no trust-on-first-use scan', events.any { it.contains('ssh-keyscan') })
        }

        @Test
        void shouldRefuseANonPlainHostName() {
            def script = loadProw(
                env: [:],
                sshagent: { Map args, Closure body -> body() },
                sh: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script.seedSshHostKeys('github.com; rm -rf /')
                fail('expected the host name to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('not a plain host name'))
            }
        }
    }

    static class AskPass {
        @Test
        void shouldScopeCredentialsAndCleanUpAskPassScript() {
            def events = []
            def script = loadProw(
                env: [WORKSPACE: '/tmp/ws'],
                sh: { Map args -> events << "sh:${args.script}".toString() },
                libraryResource: { String path ->
                    events << "resource:${path}".toString()
                    'askpass helper'
                },
                writeFile: { Map args ->
                    events << "write:${args.file}:${args.text}".toString()
                },
                usernamePassword: { Map args -> args },
                withCredentials: { List credentials, Closure body ->
                    events << "credentials:${credentials[0].credentialsId}".toString()
                    body()
                },
                withEnv: { List environment, Closure body ->
                    events << "env:${environment}".toString()
                    body()
                },
            )

            script.withGitAskPass('github-bot-https') {
                events << 'checkout'
            }

            assertEquals('resource loaded', 'resource:scripts/git_askpass.sh', events[0])
            assertTrue('helper written from resource',
                events[1] ==~ /write:\/tmp\/ws\/git-askpass-.*:askpass helper/)
            assertTrue('helper made executable',
                events[2] ==~ /sh:chmod 700 '\/tmp\/ws\/git-askpass-.*'/)
            assertEquals('credentials scoped', 'credentials:github-bot-https', events[3])
            assertTrue('askpass env scoped',
                events[4] ==~ /env:\[GIT_ASKPASS=\/tmp\/ws\/git-askpass-.*, GIT_TERMINAL_PROMPT=0\]/)
            assertEquals('checkout runs inside scope', 'checkout', events[5])
            assertTrue('helper removed',
                events[6] ==~ /sh:rm -f '\/tmp\/ws\/git-askpass-.*'/)
        }

        @Test
        void shouldPreserveAskPassCreationFailureWithoutCleanup() {
            def events = []
            def failure = new RuntimeException('temporary directory is unavailable')
            def script = loadProw(
                env: [WORKSPACE: '/tmp/ws'],
                libraryResource: { String path -> throw failure },
                sh: { Map args -> events << "sh:${args.script}".toString() },
            )

            try {
                script.withGitAskPass('github-bot-https') {
                    fail('checkout should not run when askpass creation fails')
                }
                fail('askpass creation should fail')
            } catch (RuntimeException actual) {
                assertSame(failure, actual)
            }

            assertTrue('cleanup must not run without a temporary path', events.isEmpty())
        }
    }

    static class AskPassBroker {
        @Test
        void shouldScopeBrokerEnvironmentAndCleanUp() {
            def events = []
            def script = loadProw(
                env: [WORKSPACE: '/tmp/ws', GIT_BROKER_URL: 'http://broker.example'],
                libraryResource: { String path ->
                    events << "resource:${path}".toString()
                    'broker askpass'
                },
                writeFile: { Map args -> events << "write:${args.file}".toString() },
                sh: { Map args -> events << "sh:${args.script}".toString() },
                withEnv: { List environment, Closure body ->
                    events << "env:${environment.collect { it.toString() }}".toString()
                    body()
                },
            )

            script.withGitAskPassFromBroker([repo: 'tidbcloud/cloud-storage-engine']) {
                events << 'checkout'
            }

            assertEquals('resource loaded', 'resource:scripts/git_askpass_broker.sh', events[0])
            assertTrue('helper written from resource',
                events[1] ==~ /write:\/tmp\/ws\/git-askpass-broker-.*/)
            assertTrue('helper made executable',
                events[2] ==~ /sh:chmod 700 '\/tmp\/ws\/git-askpass-broker-.*'/)
            def env = events[3]
            assertTrue('askpass scoped', env.contains('GIT_ASKPASS=/tmp/ws/git-askpass-broker-'))
            assertTrue('terminal prompts disabled', env.contains('GIT_TERMINAL_PROMPT=0'))
            assertTrue('broker url passed', env.contains('TIPIPELINE_BROKER_URL=http://broker.example'))
            assertTrue('repo pinned', env.contains('TIPIPELINE_BROKER_REPO=tidbcloud/cloud-storage-engine'))
            assertTrue('default permissions',
                env.contains('TIPIPELINE_BROKER_PERMISSIONS={"contents":"read"}'))
            assertTrue('token cache scoped', env.contains('TIPIPELINE_BROKER_CACHE=/tmp/ws/git-broker-token-'))
            assertTrue('ssh urls rewritten',
                env.contains('GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf'))
            assertTrue('repository path included in credential prompts',
                env.contains('GIT_CONFIG_KEY_1=credential.useHttpPath'))
            assertTrue('git config count set', env.contains('GIT_CONFIG_COUNT=2'))
            assertEquals('body runs inside scope', 'checkout', events[4])
            assertTrue('helper and cache removed',
                events[5] ==~ /sh:rm -f '\/tmp\/ws\/git-askpass-broker-.*' '\/tmp\/ws\/git-broker-token-.*'/)
        }

        @Test
        void shouldNeverExportACaFile() {
            // Every broker endpoint is fronted by a gateway that presents the
            // public *.pingcap.net certificate, so the image's own roots are the
            // trust anchor. No CA must be passed, and a stale setting left in an
            // environment or a caller must not reintroduce one.
            def run = { Map env, Map cfg ->
                def events = []
                def script = loadProw(
                    env: [WORKSPACE: '/tmp/ws'] + env,
                    libraryResource: { String path -> 'broker askpass' },
                    writeFile: { Map args -> },
                    sh: { Map args -> },
                    withEnv: { List environment, Closure body ->
                        events << environment.collect { it.toString() }
                        body()
                    },
                )
                script.withGitAskPassFromBroker(cfg) {}
                return events[0]
            }

            def httpsDefault = run([GIT_BROKER_URL: 'https://broker.example'],
                [repo: 'pingcap/tidb'])
            assertFalse('https broker passes no CA bundle',
                httpsDefault.any { it.toString().startsWith('TIPIPELINE_BROKER_CA_FILE=') })

            def plaintext = run([GIT_BROKER_URL: 'http://broker.example'],
                [repo: 'pingcap/tidb'])
            assertFalse('plaintext broker passes no CA bundle',
                plaintext.any { it.toString().startsWith('TIPIPELINE_BROKER_CA_FILE=') })

            def staleEnv = run([GIT_BROKER_URL: 'https://broker.example',
                                GIT_BROKER_CA_FILE: '/cluster/ca.crt'],
                [repo: 'pingcap/tidb'])
            assertFalse('a stale GIT_BROKER_CA_FILE is ignored',
                staleEnv.any { it.toString().startsWith('TIPIPELINE_BROKER_CA_FILE=') })

            def staleCaller = run([GIT_BROKER_URL: 'https://broker.example'],
                [caFile: '/custom/ca.crt', repo: 'pingcap/tidb'])
            assertFalse('a caller supplied caFile is ignored',
                staleCaller.any { it.toString().startsWith('TIPIPELINE_BROKER_CA_FILE=') })
        }

        @Test
        void shouldAppendToExistingGitConfigEntries() {
            def events = []
            def script = loadProw(
                env: [WORKSPACE: '/tmp/ws', GIT_BROKER_URL: 'http://broker.example',
                      GIT_CONFIG_COUNT: '3'],
                libraryResource: { String path -> 'broker askpass' },
                writeFile: { Map args -> },
                sh: { Map args -> },
                withEnv: { List environment, Closure body ->
                    events << environment.collect { it.toString() }
                    body()
                },
            )

            script.withGitAskPassFromBroker { }

            def env = events[0]
            assertTrue('count grows instead of resetting',
                env.contains('GIT_CONFIG_COUNT=5'))
            assertTrue('rewrite appended at the first free slot',
                env.contains('GIT_CONFIG_KEY_3=url.https://github.com/.insteadOf'))
            assertTrue('useHttpPath appended at the next slot',
                env.contains('GIT_CONFIG_KEY_4=credential.useHttpPath'))
            assertTrue('existing entries preserved',
                !env.any { it == 'GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf' })
        }

        @Test
        void shouldRequireBrokerUrl() {
            def script = loadProw(env: [WORKSPACE: '/tmp/ws'])

            try {
                script.withGitAskPassFromBroker { fail('body must not run') }
                fail('missing broker url should fail')
            } catch (IllegalArgumentException expected) {
                assertTrue(expected.message.contains('GIT_BROKER_URL'))
            }
        }
    }

    static class CredentialScope {
        private def loadWithEnvCapture(Map env, List envs) {
            return loadProw(
                env: [WORKSPACE: '/tmp/ws', JOB_NAME: 'pingcap/tidb/release-8.5/pull_build'] + env,
                libraryResource: { String path -> 'askpass' },
                writeFile: { Map args -> },
                readFile: { Map args -> '' },
                sh: { Map args -> },
                usernamePassword: { Map args -> 'credentials' },
                withCredentials: { List args, Closure body -> body() },
                withEnv: { List environment, Closure body ->
                    envs << environment.collect { it.toString() }
                    body()
                },
                sshagent: { Map args, Closure body -> body() },
            )
        }

        private static def scopeOf(List envs) {
            return envs.flatten().find { it.toString().startsWith('GIT_CREDENTIAL_ALLOWED_REPOS=') }
        }

        @Test
        void shouldScopeTheHttpCredentialToTheJobRepositoryAndOrganization() {
            def envs = []
            def script = loadWithEnvCapture(
                [GIT_CDN_ENABLED: 'true', GIT_HTTP_CREDENTIALS_ID: 'github-bot-https'], envs)

            script.checkoutRefs([org: 'pingcap', repo: 'tidb', base_ref: 'release-8.5',
                                 base_sha: 'abcdef1234567890', pulls: []],
                'github-bot-ssh', 7, true)

            final scope = scopeOf(envs)
            assertTrue('the checkout names the repositories its credential may be spent on',
                scope != null)
            assertTrue("this repository: ${scope}", scope.contains('pingcap/tidb'))
            assertTrue("its organization: ${scope}", scope.contains('pingcap/*'))
            assertFalse("submodule organizations are the broker policy's call now: ${scope}",
                scope.contains('pingcap-inc/*') || scope.contains('tidbcloud/*'))
        }

        @Test
        void shouldAskGitForTheRepositoryPathWhenTheCredentialIsScoped() {
            def envs = []
            def script = loadWithEnvCapture(
                [GIT_CDN_ENABLED: 'true', GIT_HTTP_CREDENTIALS_ID: 'github-bot-https'], envs)

            script.checkoutRefs([org: 'pingcap', repo: 'tidb', base_ref: 'release-8.5',
                                 base_sha: 'abcdef1234567890', pulls: []],
                'github-bot-ssh', 7, true)

            final flat = envs.flatten().collect { it.toString() }
            assertTrue("the helper is told the repository, so git must put it in the prompt: ${flat}",
                flat.contains('GIT_CONFIG_KEY_0=credential.useHttpPath') &&
                    flat.contains('GIT_CONFIG_VALUE_0=true'))
            assertTrue("and it must append to the controller's config: ${flat}",
                flat.contains('GIT_CONFIG_COUNT=1'))
        }

        @Test
        void shouldScopeTheBrokerCredentialTheSameWay() {
            def envs = []
            def script = loadWithEnvCapture(
                [GIT_BROKER_ENABLED: 'true', GIT_BROKER_URL: 'http://broker.example',
                 GIT_BROKER_ORGS: 'tidbcloud',
                 JOB_NAME: 'tidbcloud/cloud-storage-engine/cloud-engine/pull_integration_test'], envs)

            script.checkoutRefs([org: 'tidbcloud', repo: 'cloud-storage-engine',
                                 base_ref: 'cloud-engine', base_sha: 'abcdef1234567890', pulls: []],
                'github-bot-ssh', 7, false)

            final scope = scopeOf(envs)
            assertTrue('the broker path is scoped too', scope != null)
            assertTrue("this repository: ${scope}", scope.contains('tidbcloud/cloud-storage-engine'))
            assertFalse("no implicit submodule organizations: ${scope}", scope.contains('pingcap-inc/*'))
        }

        @Test
        void shouldIgnoreSubmoduleSettingsWhenScopingTheMainCheckout() {
            // GIT_SUBMODULE_SSH_ORGS was the client-side submodule allowlist.
            // It must not widen the main checkout scope either, or deleting the
            // allowlist would leave a second, quieter one behind.
            def envs = []
            def script = loadWithEnvCapture(
                [GIT_CDN_ENABLED: 'true', GIT_HTTP_CREDENTIALS_ID: 'github-bot-https',
                 GIT_SUBMODULE_SSH_ORGS: 'acme, other'], envs)

            script.checkoutRefs([org: 'pingcap', repo: 'tidb', base_ref: 'release-8.5',
                                 base_sha: 'abcdef1234567890', pulls: []],
                'github-bot-ssh', 7, true)

            final scope = scopeOf(envs)
            assertEquals('pingcap/tidb pingcap/*', scope.split('=')[1])
        }

        @Test
        void shouldNotNameARepositoryItDoesNotHave() {
            assertEquals('', loadProw().credentialAllowedRepos([:]))
        }
    }

    static class BrokerCheckout {
        private def loadWithBroker(Map extraEnv, List events,
                                   String jobName = 'pingcap/tidb/latest/pull_unit_test') {
            return loadProw(
                env: [WORKSPACE: '/tmp/ws', GIT_BROKER_ENABLED: 'true',
                      GIT_BROKER_URL: 'http://broker.example', JOB_NAME: jobName] + extraEnv,
                libraryResource: { String path -> 'broker askpass' },
                writeFile: { Map args -> },
                sh: { Map args -> },
                withEnv: { List environment, Closure body ->
                    events.addAll(environment.collect { it.toString() })
                    body()
                },
                sshagent: { Map args, Closure body ->
                    events << "sshagent:${args.credentials}".toString()
                    body()
                },
            )
        }

        @Test
        void shouldUseHttpsAndBrokerForAllowlistedOrgWithoutCdn() {
            def events = []
            def script = loadWithBroker([GIT_BROKER_ORGS: 'tidbcloud'], events,
                'tidbcloud/cloud-storage-engine/cloud-engine/pull_integration_test')

            script.checkoutRefs([org: 'tidbcloud', repo: 'cloud-storage-engine',
                                 base_ref: 'cloud-engine', base_sha: 'abcdef1234567890',
                                 pulls: []], 'github-bot-ssh', 7)

            assertTrue('no ssh agent on the broker path', events.every { !it.startsWith('sshagent:') })
            assertTrue('https remote used', checkoutEnvs(events).contains(
                'TIPIPELINE_CHECKOUT_REMOTE=https://github.com/tidbcloud/cloud-storage-engine.git'))
        }

        @Test
        void shouldKeepSshUrlForCdnInstances() {
            def events = []
            def script = loadWithBroker([GIT_BROKER_ORGS: 'tidbcloud', GIT_CDN_ENABLED: 'true'], events,
                'tidbcloud/cloud-storage-engine/cloud-engine/pull_integration_test')

            script.checkoutRefs([org: 'tidbcloud', repo: 'cloud-storage-engine',
                                 base_ref: 'cloud-engine', base_sha: 'abcdef1234567890',
                                 pulls: []], 'github-bot-ssh', 7)

            assertTrue('cdn rewrite stays available', checkoutEnvs(events).contains(
                'TIPIPELINE_CHECKOUT_REMOTE=git@github.com:tidbcloud/cloud-storage-engine.git'))
        }

        @Test
        void shouldKeepLegacyCredentialsForOtherOrgs() {
            def events = []
            def script = loadWithBroker([GIT_BROKER_ORGS: 'tidbcloud'], events)

            script.checkoutRefs([org: 'pingcap', repo: 'tidb', base_ref: 'main',
                                 base_sha: 'abcdef1234567890', pulls: []],
                'github-bot-ssh', 7)

            assertTrue('ssh agent still used for non-allowlisted orgs',
                events.any { it == 'sshagent:[github-bot-ssh]' })
            assertTrue('ssh remote kept', checkoutEnvs(events).contains(
                'TIPIPELINE_CHECKOUT_REMOTE=git@github.com:pingcap/tidb.git'))
        }

        @Test
        void shouldReportBrokerEnablementPerOrg() {
            def script = loadProw(env: [GIT_BROKER_ENABLED: 'true', GIT_BROKER_ORGS: ' tidbcloud , PingCAP-INC '])

            assertTrue(script.useBrokerCredentials([org: 'tidbcloud', repo: 'x']))
            assertTrue(script.useBrokerCredentials([org: 'PingCAP-INC', repo: 'x']))
            assertFalse(script.useBrokerCredentials([org: 'pingcap', repo: 'x']))
            assertFalse(script.useBrokerCredentials([org: '', repo: 'x']))
            assertFalse(script.useBrokerCredentials(null))

            def disabled = loadProw(env: [GIT_BROKER_ENABLED: 'false'])
            assertFalse(disabled.useBrokerCredentials([org: 'tidbcloud', repo: 'x']))
        }

        @Test
        void shouldReportBrokerEnablementPerRepo() {
            def script = loadProw(env: [
                GIT_BROKER_ENABLED: 'true',
                GIT_BROKER_REPOS: ' pingcap-inc/enterprise-plugin , PingCAP-INC/Tiflow ',
            ])

            // Repository allowlist narrows the migration without opening the org.
            assertTrue(script.useBrokerCredentials([org: 'pingcap-inc', repo: 'enterprise-plugin']))
            assertTrue(script.useBrokerCredentials([org: 'pingcap-inc', repo: 'tiflow']))
            assertFalse(script.useBrokerCredentials([org: 'pingcap-inc', repo: 'tidb']))
            assertFalse(script.useBrokerCredentials([org: 'pingcap', repo: 'enterprise-plugin']))

            def wildcard = loadProw(env: [
                GIT_BROKER_ENABLED: 'true',
                GIT_BROKER_REPOS: 'pingcap-inc/*',
            ])
            assertTrue(wildcard.useBrokerCredentials([org: 'pingcap-inc', repo: 'anything']))
            assertFalse(wildcard.useBrokerCredentials([org: 'pingcap', repo: 'anything']))
        }
    }

    static class WithCache {
        private List events
        private boolean markerExists = false
        private String markerContent = ''

        private def load(Map overrides = [:]) {
            events = []
            def steps = [
                cache: { Map args, Closure body ->
                    events << ['cache', args]
                    body()
                },
                fileExists: { Map a ->
                    events << ['fileExists', a.file]
                    return markerExists
                },
                readFile: { Map a ->
                    events << ['readFile', a.file]
                    return markerContent
                },
                writeFile: { Map a -> events << ['writeFile', a.file, a.text] },
                echo: { String message -> events << ['echo', message] },
            ]
            steps.putAll(overrides)
            return loadProw(steps)
        }

        @Test
        void shouldRunBodyAndWriteMarkerOnMiss() {
            def script = load()
            def ran = false

            script.withCache(path: './archives', key: 'k1') { ran = true }

            assertTrue('body runs on a cache miss', ran)
            def cacheArgs = events.find { it[0] == 'cache' }[1]
            assertEquals('cache path forwarded', './archives', cacheArgs.path)
            assertEquals('cache key forwarded', 'k1', cacheArgs.key)
            assertEquals('marker force-included', '**/*,.cache-complete', cacheArgs.includes)
            assertEquals('restoreKeys defaults to empty', [], cacheArgs.restoreKeys)
            def write = events.find { it[0] == 'writeFile' }
            assertEquals('marker written inside path', './archives/.cache-complete', write[1])
            assertEquals('marker content is the exact key', 'k1', write[2])
        }

        @Test
        void shouldSkipBodyWhenMarkerMatchesKey() {
            markerExists = true
            markerContent = 'k1\n'
            def script = load()
            def ran = false

            script.withCache(path: './archives', key: 'k1') { ran = true }

            assertFalse('body skipped on an exact-key hit', ran)
            assertNull('marker not rewritten on a hit', events.find { it[0] == 'writeFile' })
        }

        @Test
        void shouldRunBodyWhenRestoredMarkerIsFromAnotherKey() {
            markerExists = true
            markerContent = 'fallback-key\n'
            def script = load()
            def ran = false

            script.withCache(path: './archives', key: 'k1') { ran = true }

            assertTrue('body runs when a fallback cache was restored', ran)
            def write = events.find { it[0] == 'writeFile' }
            assertEquals('marker rewritten with the exact key', 'k1', write[2])
        }

        @Test
        void shouldForwardIncludesRestoreKeysNameAndMarker() {
            def script = load()

            script.withCache(
                path: './bin',
                key: 'k1',
                includes: 'tidb-server',
                restoreKeys: ['a', 'b'],
                name: 'my-cache',
                marker: 'done') { }

            def cacheArgs = events.find { it[0] == 'cache' }[1]
            assertEquals('includes forwarded and marker appended', 'tidb-server,done', cacheArgs.includes)
            assertEquals('restoreKeys forwarded', ['a', 'b'], cacheArgs.restoreKeys)
            assertEquals('marker file uses the custom name', './bin/done',
                events.find { it[0] == 'fileExists' }[1])
            assertTrue('name used in log messages',
                events.any { it[0] == 'echo' && it[1].contains('my-cache') })
        }
    }

    // ============================================================
    // Git askpass credential host policy
    // ============================================================
    // The helper is a shell script (a library resource), so these cases execute
    // the real script with the prompts git actually passes. Both allowed hosts
    // must keep their credentials; every other host must get nothing.
    static class AskPassCredentialHostPolicy {
        private static final File ASKPASS_SCRIPT =
            new File('libraries/tipipeline/resources/scripts/git_askpass.sh').absoluteFile

        private static Map run(String prompt) {
            def builder = new ProcessBuilder(['sh', ASKPASS_SCRIPT.path, prompt])
            builder.environment().put('TIPIPELINE_GIT_USERNAME', 'bot-user')
            builder.environment().put('TIPIPELINE_GIT_PASSWORD', 'bot-password')
            def process = builder.start()
            def out = process.inputStream.text
            def err = process.errorStream.text
            int rc = process.waitFor()
            return [rc: rc, out: out, err: err]
        }

        @Test
        void shouldAnswerCredentialPromptsOnlyForAllowlistedHosts() {
            // Table: prompt exactly as git formats it, expected exit status and
            // expected stdout (empty means the credential must not be printed).
            def cases = [
                [prompt: "Username for 'https://github.com': ",
                 rc: 0, out: 'bot-user\n'],
                [prompt: "Password for 'https://x-access-token@github.com/org/repo.git': ",
                 rc: 0, out: 'bot-password\n'],
                [prompt: "Username for 'https://git-cdn-qcloud.pingcap.net': ",
                 rc: 0, out: 'bot-user\n'],
                [prompt: "Password for 'https://x-access-token@git-cdn-qcloud.pingcap.net/org/repo.git': ",
                 rc: 0, out: 'bot-password\n'],
                // The library is shared by both clusters; each cluster serves
                // the cache under its own name.
                [prompt: "Username for 'https://git-cdn-gcp.pingcap.net': ",
                 rc: 0, out: 'bot-user\n'],
                [prompt: "Password for 'https://x-access-token@git-cdn-gcp.pingcap.net/org/repo.git': ",
                 rc: 0, out: 'bot-password\n'],
                [prompt: "Password for 'ssh://git@github.com/org/repo.git': ",
                 rc: 0, out: 'bot-password\n'],
                [prompt: "Password for 'git@github.com:org/repo.git': ",
                 rc: 0, out: 'bot-password\n'],
                [prompt: "Password for 'https://GitHub.com/org/repo.git': ",
                 rc: 0, out: 'bot-password\n'],
                // The plaintext git-cdn host and any plaintext scheme are
                // retired: the credential must not go out over HTTP again.
                [prompt: "Username for 'http://git-cdn.cache.svc:8000': ",
                 rc: 1, out: ''],
                [prompt: "Password for 'http://x-access-token@git-cdn-qcloud.pingcap.net/org/repo.git': ",
                 rc: 1, out: ''],
                // A PR-controlled .gitmodules can point a submodule at any of
                // these hosts; none of them may receive the bot credential.
                [prompt: "Password for 'https://evil.example/org/repo.git': ",
                 rc: 1, out: ''],
                [prompt: "Username for 'https://github.com.evil.example': ",
                 rc: 1, out: ''],
                [prompt: "Password for 'https://127.0.0.1:18099/org/repo.git': ",
                 rc: 1, out: ''],
                [prompt: "Password for 'ssh://git@evil.example/org/repo.git': ",
                 rc: 1, out: ''],
                [prompt: "Password for 'git@evil.example:org/repo.git': ",
                 rc: 1, out: ''],
                // Not a credential prompt at all.
                [prompt: "git@github.com's password: ",
                 rc: 1, out: ''],
            ]

            cases.each { testCase ->
                def actual = run(testCase.prompt)
                assertEquals("exit status for prompt [${testCase.prompt}]",
                    testCase.rc, actual.rc)
                assertEquals("stdout for prompt [${testCase.prompt}]",
                    testCase.out, actual.out)
            }
        }

        @Test
        void shouldNotExposeCredentialEnvironmentForRejectedHosts() {
            def actual = run("Password for 'https://evil.example/org/repo.git': ")

            assertFalse('rejected host must not receive the password',
                actual.out.contains('bot-password'))
            assertTrue('rejection should be explained on stderr',
                actual.err.contains('evil.example'))
        }
    }

    /**
     * The broker helper answers only for the Git hosts it can safely spend a
     * freshly minted App token on: GitHub itself and each cluster's git-cdn
     * gateway. A prompt for anything else must exit before a token is minted.
     *
     * The token comes from a seeded cache file, so the helper never reaches the
     * network: the cases are about the host decision, not about minting.
     */
    static class BrokerAskPassHostPolicy {
        private static final File SCRIPT =
            new File('libraries/tipipeline/resources/scripts/git_askpass_broker.sh').absoluteFile

        private static Map run(String prompt, File cache, Map extraEnv = [:]) {
            def builder = new ProcessBuilder(['sh', SCRIPT.path, prompt])
            def env = builder.environment()
            env.put('TIPIPELINE_BROKER_URL', 'https://broker.invalid')
            env.put('TIPIPELINE_BROKER_CACHE', cache.path)
            extraEnv.each { key, value -> env.put(key.toString(), value.toString()) }
            def process = builder.start()
            def out = process.inputStream.text
            def err = process.errorStream.text
            int rc = process.waitFor()
            return [rc: rc, out: out, err: err]
        }

        @Test
        void shouldAnswerOnlyTheGitHubAndClusterCdnHosts() {
            File cache = File.createTempFile('broker-token', '.cache')
            long expiry = (System.currentTimeMillis() / 1000L) + 3600L
            cache.write("${expiry}\nghs_cached\n")
            try {
                def cases = [
                    [prompt: "Password for 'https://github.com/org/repo.git': ",
                     rc: 0, out: 'ghs_cached\n'],
                    [prompt: "Password for 'https://git-cdn-qcloud.pingcap.net/org/repo.git': ",
                     rc: 0, out: 'ghs_cached\n'],
                    [prompt: "Password for 'https://git-cdn-gcp.pingcap.net/org/repo.git': ",
                     rc: 0, out: 'ghs_cached\n'],
                    // Plaintext and unlisted hosts never receive the token.
                    [prompt: "Password for 'https://git-cdn.cache.svc:8000/org/repo.git': ",
                     rc: 1, out: ''],
                    [prompt: "Password for 'https://evil.example/org/repo.git': ",
                     rc: 1, out: ''],
                ]

                cases.each { testCase ->
                    def actual = run(testCase.prompt, cache)
                    assertEquals("exit status for prompt [${testCase.prompt}]",
                        testCase.rc, actual.rc)
                    assertEquals("stdout for prompt [${testCase.prompt}]",
                        testCase.out, actual.out)
                }
            } finally {
                cache.delete()
            }
        }

        /**
         * A Pod that does not mount its ServiceAccount token has no caller
         * identity to give the broker. That is a misconfiguration, so the helper
         * must say which file is missing instead of leaving the user with git's
         * "unable to read askpass response" and an unexplained exit code 128.
         */
        @Test
        void shouldExplainAMissingCallerToken() {
            File cache = File.createTempFile('broker-token', '.cache')
            // No cached token, so the helper has to mint one.
            cache.delete()
            File missing = new File(cache.parentFile, 'no-such-serviceaccount-token')
            missing.delete()
            try {
                def actual = run("Password for 'https://github.com/org/repo.git': ", cache,
                    [TIPIPELINE_BROKER_TOKEN_FILE: missing.path])

                assertEquals('a missing caller token fails the helper', 1, actual.rc)
                assertEquals('no credential is printed', '', actual.out)
                assertTrue("the message names the missing token file [${actual.err}]",
                    actual.err.contains(missing.path))
                assertTrue('the message points at the mount switch',
                    actual.err.contains('automountServiceAccountToken'))
            } finally {
                cache.delete()
            }
        }
    }

    /**
     * The checkout spec is the shared description of one repository checkout:
     * Prow's own refs (JOB_SPEC) and the peer components in component.groovy both
     * build it, so they run one validated shell instead of one copy per caller.
     * These tests pin the parts the peer path relies on — no JOB_NAME binding and
     * an explicit remote URL — and that the main path still renders the same
     * shell as before the extraction.
     */
    static class CheckoutSpec {
        @Test
        void shouldAdaptRefsToASpec() {
            def script = loadProw()

            def spec = script.refsToSpec(refs(), ' github-bot-ssh ', 7, false, 'https://github.example')

            assertEquals('pingcap', spec.org)
            assertEquals('tidb', spec.repo)
            assertEquals('main', spec.base_ref)
            assertEquals('abcdef1234567890', spec.base_sha)
            assertEquals([[number: 123, sha: '1234567890abcdef']], spec.pulls)
            assertEquals('github-bot-ssh', spec.credentialsId)
            assertEquals(7, spec.timeout)
            assertEquals(false, spec.submodules)
            assertEquals('https://github.example', spec.gitBaseUrl)
            assertTrue("the job's own repository is bound to JOB_NAME", spec.bindToJob)
        }

        @Test
        void shouldCheckOutAPeerRepositoryThatTheJobDoesNotOwn() {
            def events = []
            def script = loadProw(
                env: [JOB_NAME: 'pingcap/tidb/latest/pull_common_test'],
                withEnv: { List environment, Closure body ->
                    events.addAll(environment.collect { it.toString() })
                    body()
                })

            script.checkoutSpec(script.refsToSpec(
                [org: 'PingCAP-QE', repo: 'tidb-test', base_ref: 'release-8.5',
                 base_sha: 'abcdef1234567890', pulls: []], '', 7, false, 'https://github.com')
                + [bindToJob: false])

            def env = checkoutEnvs(events)
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_REMOTE=https://github.com/PingCAP-QE/tidb-test.git'))
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_REF=origin/release-8.5'))
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_SHA=abcdef1234567890'))
        }

        @Test
        void shouldRefuseAPeerRepositoryWhileTheSpecIsStillBoundToTheJob() {
            def script = loadProw(
                sh: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script.checkoutSpec(script.refsToSpec(
                    [org: 'PingCAP-QE', repo: 'tidb-test', base_ref: 'release-8.5',
                     base_sha: 'abcdef1234567890', pulls: []], '', 7, false, 'https://github.com'))
                fail('expected the peer repository to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('is bound to pingcap/tidb'))
            }
        }

        @Test
        void shouldRefuseASpecWithoutARemoteUrl() {
            def script = loadProw(
                sh: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script._checkoutSpecImpl(script.refsToSpec(refs()))
                fail('expected a spec without a remote url to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('no remote url'))
            }
        }

        @Test
        void shouldPassTheSameInputsForRefsAndPublicCheckout() {
            def viaRefs = []
            def viaPublic = []
            def refsScript = loadProw(
                withEnv: { List environment, Closure body ->
                    viaRefs.addAll(environment.collect { it.toString() })
                    body()
                })
            def publicScript = loadProw(
                withEnv: { List environment, Closure body ->
                    viaPublic.addAll(environment.collect { it.toString() })
                    body()
                })

            refsScript.checkoutRefs(refs(), '', 7, false, 'https://github.example')
            publicScript.checkoutPublicRefs(refs(), 7, false, 'https://github.example')

            assertEquals('both entry points must drive one implementation',
                checkoutEnvs(viaPublic), checkoutEnvs(viaRefs))
        }
    }

    /**
     * The git-cdn switch and the broker allowlist are process-wide, so the
     * peer-component checkouts read them from here instead of keeping a copy.
     */
    static class GitCdnHelpers {
        @Test
        void shouldRewriteGithubUrlsToTheCdn() {
            def script = loadProw(env: [GIT_CDN_ENABLED: 'true', GIT_CDN_URL: 'http://cdn.example'])

            assertEquals('http://cdn.example/pingcap/tidb.git',
                script.gitCdnRewriteUrl('git@github.com:pingcap/tidb.git'))
            assertEquals('http://cdn.example/pingcap/tidb.git',
                script.gitCdnRewriteUrl('https://github.com/pingcap/tidb.git'))
            assertEquals('http://cdn.example/pingcap/tidb.git',
                script.gitCdnRewriteUrl('ssh://git@github.com/pingcap/tidb.git'))
        }

        @Test
        void shouldKeepNonGithubUrlsAndDisabledInstances() {
            def disabled = loadProw(env: [:])
            def enabled = loadProw(env: [GIT_CDN_ENABLED: 'true'])

            assertEquals('git@gitlab.example.com:org/repo.git',
                disabled.gitCdnRewriteUrl('git@gitlab.example.com:org/repo.git'))
            assertEquals('https://gitlab.example.com/org/repo.git',
                enabled.gitCdnRewriteUrl('https://gitlab.example.com/org/repo.git'))
            assertEquals('https://github.com/pingcap/tidb.git',
                disabled.gitCdnRewriteUrl('https://github.com/pingcap/tidb.git'))
        }

        @Test
        void shouldExtractTheGithubRepositorySlug() {
            def script = loadProw()

            assertEquals('pingcap/tidb', script.githubRepoSlug('git@github.com:pingcap/tidb.git'))
            assertEquals('pingcap/tidb', script.githubRepoSlug('https://github.com/pingcap/tidb'))
            assertEquals('', script.githubRepoSlug('git@gitlab.example.com:org/repo.git'))
            assertEquals('', script.githubRepoSlug(null))
        }

        @Test
        void shouldMintOnlyForBrokerAllowedRepositories() {
            def script = loadProw(env: [
                GIT_BROKER_ENABLED: 'true',
                GIT_BROKER_ORGS   : 'tidbcloud',
                GIT_BROKER_REPOS  : 'pingcap-inc/enterprise-plugin',
            ])

            assertEquals('tidbcloud/cloud-storage-engine',
                script.brokerRepoSlug('git@github.com:tidbcloud/cloud-storage-engine.git'))
            assertEquals('pingcap-inc/enterprise-plugin',
                script.brokerRepoSlug('https://github.com/pingcap-inc/enterprise-plugin.git'))
            assertEquals('', script.brokerRepoSlug('git@github.com:pingcap/tidb.git'))
            assertEquals('', script.brokerRepoSlug('git@gitlab.example.com:org/repo.git'))
        }
    }

    /**
     * The renderer must resolve the checkout target explicitly. `git checkout
     * -f <name>` picks a stale local branch, a tag or a tracked file with that
     * name, and the last one leaves HEAD unchanged.
     */
    static class CheckoutResolution {
        private static List<String> env(String branch) {
            def events = []
            def script = loadProw(
                withEnv: { List environment, Closure body ->
                    events.addAll(environment.collect { it.toString() })
                    body()
                })

            script.checkoutPeer([url          : 'git@github.com:PingCAP-QE/tidb-test.git',
                                 fetch        : ['+refs/heads/*:refs/remotes/origin/*'],
                                 branch       : branch,
                                 credentialsId: '',
                                 timeout      : 5])
            return checkoutEnvs(events)
        }

        @Test
        void shouldAskForABranchOnlyWhenThePinIsABranch() {
            assertTrue(env('release-8.5').contains('TIPIPELINE_CHECKOUT_BRANCH=release-8.5'))
            assertTrue(env('release-8.5').contains('TIPIPELINE_CHECKOUT_REF='))

            assertTrue(env('origin/pr/259/head').contains('TIPIPELINE_CHECKOUT_BRANCH='))
            assertTrue(env('origin/pr/259/head').contains(
                'TIPIPELINE_CHECKOUT_REF=origin/pr/259/head'))

            final sha = '4b492c4e16f1a647742f2e0e2ad7033246f8df10'
            assertTrue(env(sha).contains('TIPIPELINE_CHECKOUT_BRANCH='))
            assertTrue(env(sha).contains("TIPIPELINE_CHECKOUT_REF=${sha}".toString()))
        }

        @Test
        void shouldResolveABranchFromTheFetchAndRefuseOtherwise() {
            final shell = checkoutResource()

            assertTrue(shell.contains(
                'if git show-ref --verify --quiet "refs/remotes/origin/$branch"; then'))
            assertTrue(shell.contains(
                'elif git rev-parse --verify --quiet "refs/tags/$branch^{commit}"'))
            assertTrue(shell.contains('is not a branch or tag that was fetched'))
            assertTrue(shell.contains('git checkout -B "$branch" "refs/remotes/origin/$branch"'))
            assertFalse('git must not be asked to guess a branch name',
                shell.contains('git checkout -f "$branch"'))
        }

        @Test
        void shouldVerifyARefAndABaseCommitBeforeCheckingThemOut() {
            final shell = checkoutResource()

            assertTrue(shell.contains('git rev-parse --verify --quiet "$ref^{commit}"'))
            assertTrue(shell.contains('git cat-file -e "$base_sha^{commit}"'))
            assertTrue('an unresolved ref must fail, not fall through',
                shell.contains('was not fetched' + '\" >&2'))
        }
    }

    /**
     * The peer checkout is the one reference of a dependency repository that
     * component.groovy checks out: through the Git plugin, or through plain git
     * with a minted App token when the repository is brokered.
     */
    static class PeerCheckout {
        private static Map spec(Map overrides = [:]) {
            return [
                url          : 'git@github.com:PingCAP-QE/tidb-test.git',
                branch       : 'release-8.5',
                refspec      : '+refs/heads/*:refs/remotes/origin/*',
                credentialsId: 'github-sre-bot-ssh',
                timeout      : 7,
            ] + overrides
        }

        @Test
        void shouldCheckOutOneReferenceWithTheSharedShell() {
            def events = []
            def script = loadProw(
                env     : [:],
                sshagent: { Map args, Closure body ->
                    events << "sshagent:${args.credentials}".toString()
                    body()
                },
                withEnv : { List environment, Closure body ->
                    events.addAll(environment.collect { it.toString() })
                    body()
                })

            script.checkoutPeer(spec())

            assertTrue(events.contains('sshagent:[github-sre-bot-ssh]'))
            final env = checkoutEnvs(events)
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_REMOTE=git@github.com:PingCAP-QE/tidb-test.git'))
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_FETCH=+refs/heads/*:refs/remotes/origin/*'))
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_BRANCH=release-8.5'))
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_TIMEOUT=7'))
        }

        @Test
        void shouldUseTheCdnCredentialWhenTheUrlIsRewritten() {
            def events = []
            def shCalls = []
            def script = loadProw(
                env             : [GIT_CDN_ENABLED        : 'true',
                                   GIT_HTTP_CREDENTIALS_ID: 'github-bot-https',
                                   WORKSPACE              : '/ws'],
                libraryResource : { String path -> '#!/bin/sh\nexit 0\n' },
                writeFile       : { Map args -> events << "write:${args.file}".toString() },
                usernamePassword: { Map args -> args },
                withCredentials : { List creds, Closure body ->
                    events << "credentials:${creds[0].credentialsId}".toString()
                    body()
                },
                withEnv         : { List environment, Closure body ->
                    events.addAll(environment.collect { it.toString() })
                    body()
                },
                sh              : { Map args -> shCalls << args })

            script.checkoutPeer(spec())

            assertTrue(events.contains('credentials:github-bot-https'))
            assertTrue(checkoutEnvs(events).contains(
                'TIPIPELINE_CHECKOUT_REMOTE=http://git-cdn.cache.svc:8000/PingCAP-QE/tidb-test.git'))
        }

        @Test
        void shouldFetchBrokeredRepositoriesWithPlainGit() {
            def events = []
            def shCalls = []
            def script = loadProw(
                env: [GIT_CDN_ENABLED  : 'true',
                      GIT_BROKER_ENABLED: 'true',
                      GIT_BROKER_REPOS : 'PingCAP-QE/tidb-test',
                      GIT_BROKER_URL   : 'http://broker.example',
                      WORKSPACE        : '/ws'],
                libraryResource: { String path -> '#!/bin/sh\nexit 0\n' },
                writeFile: { Map args -> events << "write:${args.file}".toString() },
                withEnv: { List environment, Closure body ->
                    events.addAll(environment.collect { it.toString() })
                    body()
                },
                checkout: { Map args -> events << 'checkout' },
                sh: { Map args -> shCalls << args })

            script.checkoutPeer(spec(branch: 'origin/pr/259/head',
                refspec: '+refs/pull/*:refs/remotes/origin/pr/*'))

            assertFalse('the checkout step must be bypassed for brokered repositories',
                events.contains('checkout'))
            final env = checkoutEnvs(events)
            assertTrue(env.contains(
                'TIPIPELINE_CHECKOUT_REMOTE=http://git-cdn.cache.svc:8000/PingCAP-QE/tidb-test.git'))
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_REF=origin/pr/259/head'))
        }

        @Test
        void shouldRefuseAShellInjectionInTheBrokeredCheckout() {
            def cases = [
                [name: 'refspec', spec: [checkout: 'origin/main',
                                         fetch: ["+refs/heads/*:refs/remotes/o'; id; '"]]],
                [name: 'branch', spec: [checkout: "main'; id; '",
                                        fetch: ['+refs/heads/*:refs/remotes/origin/*']]],
            ]
            cases.each { testCase ->
                def ranShell = false
                def script = loadProw(
                    sh: { Map args -> ranShell = true },
                    error: { String message -> throw new IllegalStateException(message) })

                try {
                    script._checkoutSpecImpl(testCase.spec + [remoteUrl: 'http://git-cdn.example/o/r.git'])
                    fail("expected the ${testCase.name} to be refused")
                } catch (IllegalStateException expected) {
                    assertTrue("${testCase.name}: ${expected.message}",
                        expected.message.contains('refusing'))
                }
                assertFalse("${testCase.name}: no shell may run", ranShell)
            }
        }

        @Test
        void shouldAcceptAFetchList() {
            def events = []
            def script = loadProw(
                withEnv: { List environment, Closure body ->
                    events.addAll(environment.collect { it.toString() })
                    body()
                })

            script.checkoutPeer([url          : 'git@github.com:PingCAP-QE/tidb-test.git',
                                 fetch        : ['+refs/heads/*:refs/remotes/origin/*',
                                                 '+refs/pull/*/head:refs/remotes/origin/pr/*'],
                                 branch       : '4b492c4e16f1a647742f2e0e2ad7033246f8df10',
                                 credentialsId: '',
                                 timeout      : 5])

            final env = checkoutEnvs(events)
            assertTrue(env.contains(
                "TIPIPELINE_CHECKOUT_FETCH=+refs/heads/*:refs/remotes/origin/*\n" +
                    '+refs/pull/*/head:refs/remotes/origin/pr/*'))
            assertTrue(env.contains(
                'TIPIPELINE_CHECKOUT_REF=4b492c4e16f1a647742f2e0e2ad7033246f8df10'))
        }

        @Test
        void shouldRefuseAPeerSpecWithoutARefspec() {
            def script = loadProw(
                checkout: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script.checkoutPeer([url: 'git@github.com:o/r.git', branch: 'main'])
                fail('expected a spec without a refspec to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('carries no refspec'))
            }
        }

        @Test
        void shouldRefuseASpecWithoutUrlOrBranch() {
            def script = loadProw(
                checkout: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            ['url', 'branch'].each { key ->
                try {
                    script.checkoutPeer(spec() + [(key): ' '])
                    fail("expected a spec without ${key} to be refused")
                } catch (IllegalStateException expected) {
                    assertTrue("${key}: ${expected.message}",
                        expected.message.contains("carries no ${key}"))
                }
            }
        }

        @Test
        void shouldHandTheMergeRefsToTheShellInOrder() {
            def events = []
            def script = loadProw(
                withEnv: { List environment, Closure body ->
                    events.addAll(environment.collect { it.toString() })
                    body()
                })

            script.checkoutSpec(script.peerSpec([
                url     : 'https://github.com/pingcap/tidb.git',
                fetch   : ['+refs/heads/release-8.5:refs/remotes/origin/release-8.5',
                           '+refs/pull/123/head:refs/remotes/origin/pr/123/head'],
                checkout: 'origin/pr/123/head',
                merges  : [[ref: 'origin/release-8.5']],
            ]))

            final env = checkoutEnvs(events)
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_REF=origin/pr/123/head'))
            assertTrue(env.contains('TIPIPELINE_CHECKOUT_MERGES=\t\torigin/release-8.5'))
            assertTrue('the fetched refspecs reach the shell', env.contains(
                "TIPIPELINE_CHECKOUT_FETCH=+refs/heads/release-8.5:refs/remotes/origin/release-8.5\n" +
                    '+refs/pull/123/head:refs/remotes/origin/pr/123/head'))
        }

        @Test
        void shouldFetchAMergeRefThatTheMainFetchDidNotBring() {
            def events = []
            def script = loadProw(
                withEnv: { List environment, Closure body ->
                    events.addAll(environment.collect { it.toString() })
                    body()
                })

            script.checkoutSpec(script.peerSpec([
                url     : 'https://github.com/pingcap/tidb.git',
                fetch   : ['+refs/heads/master:refs/remotes/origin/master'],
                checkout: 'origin/master',
                merges  : [[refspec: '+refs/pull/9/head:refs/remotes/origin/pr/9/head',
                            ref    : 'origin/pr/9/head']],
            ]))

            assertTrue('the merge entry carries its own fetch', checkoutEnvs(events).contains(
                'TIPIPELINE_CHECKOUT_MERGES=\t+refs/pull/9/head:refs/remotes/origin/pr/9/head\torigin/pr/9/head'))
        }

        @Test
        void shouldRefuseAMergeTargetThatIsNotAPlainRef() {
            def script = loadProw(
                sh: { Map args -> },
                error: { String message -> throw new IllegalStateException(message) })

            try {
                script.checkoutSpec(script.peerSpec([
                    url     : 'https://github.com/pingcap/tidb.git',
                    checkout: 'origin/master',
                    merges  : [[ref: 'origin/master; id']],
                ]))
                fail('expected the merge target to be refused')
            } catch (IllegalStateException expected) {
                assertTrue(expected.message.contains('refusing to merge'))
            }
        }
    }

}
