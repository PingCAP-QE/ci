// Execute the rendered update one directory below the workspace root.
import static org.junit.Assert.assertEquals
import static org.junit.Assert.assertTrue
import static org.junit.Assert.fail

import org.junit.Test

class TestProwCheckoutStep {
    private static final String STUB_GIT = '''#!/bin/sh
set -eu
test "$GIT_SSH_COMMAND" = false
test -x "$GIT_ASKPASS"
test "$*" = "submodule update --init --recursive"
echo "fake git: submodule update"
'''

    private static def loadProw(Map steps = [:]) {
        def binding = new Binding()
        def env = steps.containsKey('env') ? steps['env'] : [:]
        if (!env.containsKey('JOB_NAME')) {
            env = env + [JOB_NAME: 'pingcap/tidb/release-8.5/pull_build']
        }
        steps.each { name, value -> binding.setVariable(name, value) }
        binding.setVariable('env', env)
        new GroovyShell(binding).parse(new File('libraries/tipipeline/vars/prow.groovy'))
    }

    /**
     * A workspace shaped like a real build: `workspace/` is $WORKSPACE, the
     * checkout it hands to the pipeline is `workspace/tidb`, and the step runs
     * with the checkout as its working directory (`dir(REFS.repo)`).
     */
    private static class Workspace {
        File root
        File checkout
        File home
        File bin
        int lastExitCode = -1

        Workspace() {
            root = File.createTempDir('prow-step-ws', '')
            checkout = new File(root, 'tidb')
            checkout.mkdirs()
            home = new File(root, 'home')
            home.mkdirs()
            bin = new File(root, 'bin')
            bin.mkdirs()
            new File(bin, 'git').with {
                text = STUB_GIT
                setExecutable(true)
            }
        }

        Map<String, String> environment() {
            final inherited = System.getenv('PATH') ?: '/usr/bin:/bin'
            final values = [HOME             : home.absolutePath,
                            WORKSPACE        : root.absolutePath,
                            PATH             : "${bin.absolutePath}:${inherited}",
                            // Keep the stub `git` from inheriting a real credential setup.
                            GIT_CONFIG_GLOBAL: '/dev/null']
            values.collectEntries { key, value -> [key, value.toString()] }
        }

        /** Execute a script the way the pipeline would: from the checkout. */
        String run(String script, List scope) {
            final file = new File(root, 'step.sh')
            file.text = script
            final pb = new ProcessBuilder(['/bin/sh', file.absolutePath])
            pb.directory(checkout)
            pb.redirectErrorStream(true)
            pb.environment().clear()
            pb.environment().putAll(environment())
            scope.each { entry ->
                def pair = entry.split('=', 2)
                // Jenkins withEnv removes variables assigned an empty value.
                if (pair[1].isEmpty()) {
                    pb.environment().remove(pair[0])
                } else {
                    pb.environment().put(pair[0], pair[1])
                }
            }
            final process = pb.start()
            final output = process.inputStream.text
            process.waitFor()
            lastExitCode = process.exitValue()
            return output
        }
    }

    /** Render the submodule step for one `withSubmodule` checkout. */
    private static Map renderSubmoduleStep(Workspace ws, Map extraEnv = [:]) {
        final events = []
        final written = [:]
        final envScopes = []
        final script = loadProw(
            env: [JOB_NAME: 'pingcap/tidb/release-8.5/pull_build', WORKSPACE: ws.root.absolutePath] + extraEnv,
            readFile: { Map args -> '' },
            libraryResource: { String path -> '#!/bin/sh\nexit 0\n' },
            // Jenkins resolves a relative name against the step's current
            // directory, which is the checkout here — not $WORKSPACE.
            writeFile: { Map args ->
                final target = new File(args.file).absolute ? new File(args.file) : new File(ws.checkout, args.file)
                target.parentFile?.mkdirs()
                target.text = args.text
                written[args.file] = target.absolutePath
            },
            sshagent: { Map args, Closure body -> body() },
            withEnv: { List envs, Closure body ->
                envScopes << envs.collect { it.toString() }
                body()
            },
            sh: { Map args ->
                final script = args.script ?: ''
                events << script
                // The credential helpers are made executable by their own `sh`
                // step; carry that one effect over so the assertions here see
                // what the agent would see.
                final chmod = script =~ /chmod 700 '([^']+)'/
                if (chmod.find()) {
                    new File(chmod.group(1)).setExecutable(true)
                }
            })

        script.checkoutRefs([org: 'pingcap', repo: 'tidb', base_ref: 'release-8.5',
                             base_sha: 'abcdef1234567890',
                             pulls: [[number: 12, sha: '1234567890abcdef']]],
            'github-bot-ssh', 7, true)

        final update = events.find { it.contains('git submodule update') }
        if (update == null) {
            fail('the checkout did not render a submodule update step')
        }
        return [script: update, written: written, envScopes: envScopes]
    }

    @Test
    void shouldResetInheritedHelpersWithRealGitAfterJenkinsEnvExpansion() {
        final ws = new Workspace()
        final rendered = renderSubmoduleStep(ws, [
            GIT_BROKER_ENABLED: 'true', GIT_BROKER_URL: 'https://broker.example',
            GIT_CONFIG_COUNT: '3',
        ])
        final scope = rendered.envScopes.find { it.any { it.startsWith('TIPIPELINE_BROKER_URL=') } }
        final anonymous = rendered.envScopes.find { it.contains('GIT_ASKPASS=/bin/false') }
        assertTrue('the primary fetch must remain anonymous', anonymous != null)
        assertTrue(!anonymous.any { it.startsWith('TIPIPELINE_BROKER_URL=') })
        final controller = [
            'GIT_CONFIG_KEY_0=credential.helper', 'GIT_CONFIG_VALUE_0=store',
            'GIT_CONFIG_KEY_1=url.https://cdn.example/.insteadOf', 'GIT_CONFIG_VALUE_1=https://github.com/',
            'GIT_CONFIG_KEY_2=credential.useHttpPath', 'GIT_CONFIG_VALUE_2=false',
        ]
        final reset = ws.run("""PATH=\${PATH#*:}
            GIT_CONFIG_NOSYSTEM=1 git config --get-all credential.helper
        """, controller + ['GIT_CONFIG_COUNT=3'] + anonymous)
        assertEquals("store\n\n", reset)
        final output = ws.run('''
            set -e
            PATH=${PATH#*:} # bypass the stub for offline config parsing
            export GIT_CONFIG_NOSYSTEM=1
            git config --get url.https://cdn.example/.insteadOf
            git config --get credential.useHttpPath
            git config --get-all credential.helper
        ''', controller + scope)
        assertEquals(output, 0, ws.lastExitCode)
        assertEquals("https://github.com/\ntrue\nstore\n\n", output)
    }

    @Test
    void shouldRunTheSubmoduleUpdateFromInsideTheCheckoutDirectory() {
        final ws = new Workspace()
        final rendered = renderSubmoduleStep(ws, [GIT_BROKER_ENABLED: 'true', GIT_BROKER_URL: 'https://broker.example'])

        final output = ws.run(rendered.script, rendered.envScopes.find { it.any { it.startsWith('TIPIPELINE_BROKER_URL=') } })

        assertEquals("the step failed:\n${output}", 0, ws.lastExitCode)
        assertTrue("the step announced itself and fetched:\n${output}",
            output.contains('update submodules') && output.contains('fake git: submodule update'))
    }

    @Test
    void shouldFetchSubmodulesWithBrokerTokensWhenTheBrokerIsEnabled() {
        final ws = new Workspace()
        final rendered = renderSubmoduleStep(ws, [
            GIT_BROKER_ENABLED: 'true',
            GIT_BROKER_URL   : 'http://github-token-broker.github-token-broker.svc',
            GIT_BROKER_ORGS  : 'tidbcloud,pingcap-inc',
            // Shape of the TKE controllers: 3 git-cdn insteadOf entries already
            // occupy GIT_CONFIG_KEY_0..2.
            GIT_CONFIG_COUNT : '3',
        ])

        assertTrue("the broker path must not fall back to the SSH key:\n${rendered.script}",
            !rendered.script.contains('GIT_SSH_COMMAND'))
        assertTrue('the broker path must still run the recursive update',
            rendered.script.contains('git submodule update --init --recursive'))

        final scope = rendered.envScopes.find { envs -> envs.any { it.startsWith('TIPIPELINE_BROKER_URL=') } }
        if (scope == null) {
            fail("no credential helper was installed for the update:\n${rendered.envScopes}")
        }
        final askpass = scope.find { it.startsWith('GIT_ASKPASS=') }.split('=', 2)[1]
        assertTrue("the helper must be executable: ${askpass}", new File(askpass).canExecute())
        assertTrue("SSH submodule URLs must be rewritten to HTTPS:\n${scope}",
            scope.contains('GIT_CONFIG_KEY_3=url.https://github.com/.insteadOf') &&
                scope.contains('GIT_CONFIG_VALUE_3=git@github.com:'))
        assertTrue("the credential prompt must carry the repository path:\n${scope}",
            scope.contains('GIT_CONFIG_KEY_4=credential.useHttpPath') &&
                scope.contains('GIT_CONFIG_VALUE_4=true'))
        assertTrue("the controller's git config must be appended to, not replaced:\n${scope}",
            scope.contains('GIT_CONFIG_COUNT=6'))
        assertTrue(scope.contains('GIT_SSH_COMMAND=false'))
    }
}
