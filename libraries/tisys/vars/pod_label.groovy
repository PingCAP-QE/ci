def withCiLabels(String podTemplateFile, def refs) {
    // Only the controller's Run and the exact SCM template select the identity.
    // JOB_SPEC, JOB_NAME, refs and Pod annotations are not authorization inputs.
    def worker = readerWorker(currentBuild, podTemplateFile)
    def podYaml = null
    try {
        podYaml = readTrusted(podTemplateFile)
    } catch (Exception e) {
        echo "[pod_label] ⚠️ failed to read pod template ${podTemplateFile}: ${e.message}"
        throw e
    }
    if (podYaml == null || !podYaml.toString().trim()) {
        if (worker) error('Missing reader Pod template')
        echo "[pod_label] ⚠️ empty pod template ${podTemplateFile}, skip label injection"
        return podYaml ?: ''
    }

    def podSpec = null
    try {
        podSpec = readYaml(text: podYaml)
    } catch (Exception e) {
        if (worker) throw e
        echo "[pod_label] ⚠️ invalid pod yaml in ${podTemplateFile}: ${e.message}, skip label injection"
        return podYaml
    }
    if (!(podSpec instanceof Map)) {
        if (worker) error('Expected a reader Pod template')
        echo "[pod_label] ⚠️ pod yaml in ${podTemplateFile} is not a map, skip label injection"
        return podYaml
    }

    if (worker) {
        configureReader(podSpec.spec, worker)
    }
    def annotations = buildCiAnnotations(refs)
    if (!worker && annotations.isEmpty()) {
        return podYaml.toString().trim()
    }

    def metadata = (podSpec.metadata instanceof Map) ? podSpec.metadata : [:]
    def existingAnnotations = (metadata.annotations instanceof Map) ? metadata.annotations : [:]
    metadata.annotations = existingAnnotations + annotations
    podSpec.metadata = metadata

    try {
        return writeYaml(returnText: true, data: podSpec).trim()
    } catch (Exception e) {
        if (worker) throw e
        echo "[pod_label] ⚠️ failed to render pod yaml in ${podTemplateFile}: ${e.message}, skip label injection"
        return podYaml.toString().trim()
    }
}

// For declarative pipelines: provide a YAML snippet with CI annotations.
def buildCiAnnotationsYaml(def refs) {
    def annotations = buildCiAnnotations(refs)
    if (annotations.isEmpty()) {
        return ''
    }
    def data = [
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: [
            annotations: annotations,
        ],
    ]
    try {
        return writeYaml(returnText: true, data: data).trim()
    } catch (Exception e) {
        echo "[pod_label] ⚠️ failed to build annotations yaml: ${e.message}"
        return ''
    }
}

// For declarative pipelines: build CI annotations map.
def buildCiAnnotations(def refs) {
    def rawAnnotations = [
        ci_job: env?.JOB_NAME,
        ci_refs: refs ? groovy.json.JsonOutput.toJson(refs) : null,
        ci_trigger_user: triggerUser(),
    ]

    def annotations = [:]
    rawAnnotations.each { key, value ->
        if (value != null && value.toString().trim()) {
            annotations[key] = value.toString()
        }
    }
    return annotations
}

// For scripted pipelines: convert CI annotations to podTemplate annotations list.
def buildCiAnnotationsList(def refs) {
    def annotations = buildCiAnnotations(refs)
    return annotations.collect { key, value ->
        [key: key, value: value]
    }
}

def triggerUser() {
    def user = env?.BUILD_USER_ID ?: env?.BUILD_USER
    return (user != null && user.toString().trim()) ? user.toString() : null
}

// Match the production RunWrapper, then the build template only. Test Pods
// in the same run must keep their original identity and volumes.
private String readerWorker(def run, String file) {
    if (!run.absoluteUrl?.startsWith('https://do.pingcap.net/jenkins/')) return null
    String job = run.fullProjectName
    String template = 'pod.yaml'
    String directory = job
    if (job == 'pingcap/tiflash/pull_integration_next_gen_columnar' ||
        job ==~ 'pingcap-inc/ticdc/pull_cdc_((kafka|mysql|storage)_integration_(heavy|light)|pulsar_integration_light)') {
        directory = job.replace('/pull_', '/latest/pull_')
        template = 'pod-build.yaml'
    } else if (job ==~ 'pingcap-inc/tiflow/release-8[.]5/pull_cdc_integration_(kafka|mysql|pulsar|storage)_test') {
        template = 'pod-build.yaml'
    } else if (job ==~ 'pingcap/tidb/(ghpr_unit_test|pull_integration_(common|ddl|mysql)_test)') {
        directory = job.replace('tidb/', 'tidb/latest/')
    } else if (!(job ==~ 'pingcap-inc/tidb/release-8[.]5/pull_(build|unit_test)')) {
        return null
    }
    if (file != "jenkins/jobs/${directory}/${template}") return null
    return job.startsWith('pingcap/tiflash/') ? 'runner' : 'golang'
}

private void configureReader(Map spec, String worker) {
    def target = spec.containers.find { it.name == worker }
    if (!target || spec.serviceAccountName || spec.serviceAccount ||
        spec.containsKey('automountServiceAccountToken') || spec.volumes?.any { it.name == 'broker-token' }) {
        error('Unexpected reader Pod template')
    }
    spec.serviceAccountName = 'github-reader'
    spec.automountServiceAccountToken = false
    // Broker TokenReview uses the API server default audience.
    spec.volumes = (spec.volumes ?: []) + [[name: 'broker-token', projected: [
        sources: [[serviceAccountToken: [path: 'token', expirationSeconds: 600]]]
    ]]]
    target.volumeMounts = (target.volumeMounts ?: []) + [[
        name: 'broker-token', readOnly: true, mountPath: '/var/run/secrets/kubernetes.io/serviceaccount'
    ]]
}
