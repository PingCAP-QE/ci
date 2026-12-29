// REF: https://<your-jenkins-server>/plugin/job-dsl/api-viewer/index.html
final ciGroovyPath = "jenkins/jobs/pingcap-inc/tiflow/release-8.5/pull_cdc_integration_storage_test/Jenkinsfile"
pipelineJob('pingcap-inc/tiflow/release-8.5/pull_cdc_integration_storage_test') {
    // The repository is archived. Keep the job and its build history.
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
