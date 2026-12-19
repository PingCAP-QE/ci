// REF: https://<your-jenkins-server>/plugin/job-dsl/api-viewer/index.html
// Keep the existing Jenkins item, build numbers and history across the GitHub transfer.
final jenkinsRepo = 'tidbcloud/cloud-storage-engine'
final jobName = 'pull_integration_realcluster_test_next_gen'
final ciGroovyPath = "jenkins/jobs/pingcap/ticse/latest/${jobName}/Jenkinsfile"

pipelineJob("${jenkinsRepo}/${jobName}") {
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
