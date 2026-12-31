import org.junit.Test
import org.junit.runner.JUnitCore

class TidbReleaseTest {
    private final String sha = 'a' * 40
    private final Map refs = [repo: 'tidb', base_ref: 'release-8.1', pulls: [[title: 'test | plugin=pr/42']]]
    private final List calls = []
    private String path = ''
    private String entry = "160000 commit $sha\tpkg/extension/enterprise\n"

    private Script library() {
        def steps = [
            dir: { name, body ->
                def previous = path
                path = previous ? "$previous/$name" : name
                try { body() } finally { path = previous }
            },
            prow: [checkoutRefsWithCacheLock: { r -> assert r == refs; calls << "checkout $path" }],
            sh: { opts ->
                assert path == 'tidb'
                assert opts.returnStdout && opts.script == 'git ls-tree HEAD -- pkg/extension/enterprise'
                entry
            },
            error: { msg -> throw new IllegalArgumentException(msg) },
            retry: { count, body -> assert count == 2; body() },
            component: [
                checkoutSingle: { url, rev ->
                    assert url == 'https://github.com/pingcap-inc/enterprise-extensions.git'
                    assert rev == sha
                    calls << "fetch $path"
                },
                checkout: { url, name, branch, title ->
                    assert url == 'https://github.com/pingcap-inc/enterprise-plugin.git'
                    assert [name, branch, title] == ['plugin', refs.base_ref, refs.pulls[0].title]
                    calls << "fetch $path"
                }
            ],
            stash: { opts ->
                assert opts.excludes == '.git/**' && opts.includes == '**/*'
                calls << "stash $path ${opts.name}"
            },
            unstash: { name -> calls << "restore $path $name" },
            bazel: [prepareWorkspace: { -> calls << "bazel $path" }]
        ]
        new GroovyShell(new Binding(steps)).parse(new File('libraries/tipipeline/vars/tidbRelease.groovy'))
    }

    @Test
    void extensionOnly() {
        def lib = library()
        def rev = lib.checkout(refs)
        assert rev == sha
        lib.stashDependencies(rev, refs)
        lib.prepareWorkspace(refs)
        assert calls == ['checkout tidb', 'fetch enterprise-extensions',
                         'stash enterprise-extensions extension-source',
                         'restore tidb/pkg/extension/enterprise extension-source', 'bazel tidb']
    }

    @Test
    void pluginIsOptionalAndRestoredSeparately() {
        def lib = library()
        lib.stashDependencies(sha, refs, true)
        lib.restorePlugin()
        assert calls == ['fetch enterprise-extensions', 'stash enterprise-extensions extension-source',
                         'fetch enterprise-plugin', 'stash enterprise-plugin plugin-source',
                         'restore enterprise-plugin plugin-source']
    }

    @Test
    void rejectMissingOrInvalidGitlinks() {
        def lib = library()
        ['', "100644 blob $sha\tpkg/extension/enterprise", "160000 commit $sha\tother",
         "160000 commit abc\tpkg/extension/enterprise", entry + entry].each { invalid ->
            entry = invalid
            try {
                lib.checkout(refs)
                assert false : "Accepted invalid gitlink: $invalid"
            } catch (IllegalArgumentException e) {
                assert e.message.contains('pkg/extension/enterprise')
            }
        }
        assert calls == ['checkout tidb'] * 5
    }
}

def result = JUnitCore.runClasses(TidbReleaseTest)
result.failures.each { println it.trace }
assert result.wasSuccessful()
println "${result.runCount} TiDB release tests passed"
