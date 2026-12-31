// ============================================================
// TiDB release builds and enterprise unit tests
// ============================================================

// Merge on the regular agent. Only the gitlink SHA crosses into the reader
// checkout, never a repository URL from the PR's .gitmodules.
String checkout(refs) {
    String sha
    dir(refs.repo) {
        prow.checkoutRefsWithCacheLock(refs)
        def entry = sh(returnStdout: true, script: 'git ls-tree HEAD -- pkg/extension/enterprise').trim()
        if (!(entry ==~ /160000 commit [0-9a-f]{40}\tpkg\/extension\/enterprise/)) {
            error('Expected the enterprise extension submodule at pkg/extension/enterprise')
        }
        sha = entry.split()[2]
    }
    return sha
}

// The Jenkinsfile declares the reader agent so Replay can check its Pod policy.
void stashDependencies(String sha, refs, boolean includePlugin = false) {
    dir('enterprise-extensions') {
        retry(2) {
            component.checkoutSingle('https://github.com/pingcap-inc/enterprise-extensions.git', sha)
        }
        stash name: 'extension-source', includes: '**/*', excludes: '.git/**'
    }
    if (includePlugin) {
        dir('enterprise-plugin') {
            retry(2) {
                component.checkout('https://github.com/pingcap-inc/enterprise-plugin.git', 'plugin', refs.base_ref, refs.pulls[0].title)
            }
            stash name: 'plugin-source', includes: '**/*', excludes: '.git/**'
        }
    }
}

// Restore sources only on the original build agent.
void prepareWorkspace(refs) {
    dir(refs.repo) {
        dir('pkg/extension/enterprise') {
            unstash 'extension-source'
        }
        bazel.prepareWorkspace()
    }
}

void restorePlugin() {
    dir('enterprise-plugin') {
        unstash 'plugin-source'
    }
}
