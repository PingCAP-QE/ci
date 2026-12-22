// Run from the repository root with groovy libraries/tisys/tests/TestReader.groovy.
import groovy.json.JsonOutput
import groovy.json.JsonSlurper

def labels = new GroovyShell().parse(new File('libraries/tisys/vars/pod_label.groovy'))
def production = 'https://do.pingcap.net/jenkins/'
def render = { job, path, root = production ->
    def file = new File(path)
    assert file.isFile()
    labels.binding = new Binding([
        currentBuild: [absoluteUrl: root + 'job/example/1/', fullProjectName: job],
        env: [JOB_NAME: 'pingcap-inc/tidb/release-8.5/pull_build'],
        readTrusted: { assert it == path; file.text },
        readYaml: {
            def cmd = ['yq', '-o=json', '.', path].execute()
            def json = cmd.text
            assert cmd.waitFor() == 0
            new JsonSlurper().parseText(json)
        },
        writeYaml: { JsonOutput.toJson(it.data) },
        error: { throw new IllegalStateException(it) }
    ])
    new JsonSlurper().parseText(labels.withCiLabels(path, [org: 'pingcap-inc', repo: 'tidb']))
}

def jobs = [
    'pingcap/tiflash/pull_integration_next_gen_columnar',
    'pingcap-inc/tidb/release-8.5/pull_build',
    'pingcap-inc/tidb/release-8.5/pull_unit_test',
    'pingcap/tidb/ghpr_unit_test',
    'pingcap/tidb/pull_integration_common_test',
    'pingcap/tidb/pull_integration_ddl_test',
    'pingcap/tidb/pull_integration_mysql_test'
]
['kafka', 'mysql', 'storage', 'pulsar'].each { kind ->
    jobs << "pingcap-inc/tiflow/release-8.5/pull_cdc_integration_${kind}_test".toString()
    jobs << "pingcap-inc/ticdc/pull_cdc_${kind}_integration_light".toString()
    if (kind != 'pulsar') jobs << "pingcap-inc/ticdc/pull_cdc_${kind}_integration_heavy".toString()
}
jobs.each { job ->
    def parts = job.tokenize('/')
    if (parts.size() == 3) parts.add(2, 'latest')
    def dir = "jenkins/jobs/${parts.join('/')}"
    def split = !job.contains('/tidb/')
    def path = "${dir}/${split ? 'pod-build' : 'pod'}.yaml".toString()
    def pod = render(job, path)
    def spec = pod.spec
    assert spec.serviceAccountName == 'github-reader'
    assert spec.automountServiceAccountToken == false
    assert spec.volumes.findAll { it.projected }*.name == ['broker-token']
    assert spec.containers.findAll { it.volumeMounts*.name?.contains('broker-token') }*.name ==
        [job.contains('/tiflash/') ? 'runner' : 'golang']
    assert !render(job, path, 'https://do.pingcap.net/jenkins-staging/').spec.serviceAccountName
    assert !render('other/job', path).spec.serviceAccountName
    if (split) assert !render(job, "${dir}/pod-test.yaml".toString()).spec.serviceAccountName
}
println "Verified ${jobs.size()} production reader templates and ordinary, staging and test Pod exclusions"
