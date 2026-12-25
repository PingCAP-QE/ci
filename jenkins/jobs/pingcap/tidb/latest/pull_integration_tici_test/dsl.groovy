// REF: https://<your-jenkins-server>/plugin/job-dsl/api-viewer/index.html
final fullRepo = 'pingcap/tidb'
final branchAlias = 'latest' // For trunk and latest release branches.
final jobName = 'pull_integration_tici_test'
final ciGroovyPath = "jenkins/jobs/${fullRepo}/${branchAlias}/${jobName}/Jenkinsfile"

pipelineJob("${fullRepo}/${jobName}") {
    // TiCI is on hold. Preserve build history while preventing new Jenkins runs.
    // Removing this DSL would delete the job on the next seed pass.
    disabled(true)
    logRotator {
        daysToKeep(30)
    }
    parameters {
        // Ref: https://docs.prow.k8s.io/docs/jobs/#job-environment-variables
        stringParam("BUILD_ID")
        stringParam("PROW_JOB_ID")
        stringParam("JOB_SPEC")
    }

    definition {
        cpsScm {
            lightweight(true)
            scriptPath(ciGroovyPath)
            scm {
                git{
                    remote {
                        url('https://github.com/PingCAP-QE/ci.git')
                    }
                    branch('main')
                    extensions {
                        cloneOptions {
                            depth(1)
                            shallow(true)
                            timeout(5)
                        }
                    }
                }
            }
        }
    }
}
