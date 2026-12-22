// ============================================================
// Kafka Connect readiness
// ============================================================
def waitForConnect() {
    sh label: 'Wait for Kafka Connect /connectors', script: '''
        for attempt in $(seq 1 30); do
            if curl --fail --silent --max-time 3 --output /dev/null http://127.0.0.1:8083/connectors; then
                echo "Kafka Connect REST API is ready"
                exit 0
            fi
            sleep 2
        done
        echo "Kafka Connect REST API did not become ready at http://127.0.0.1:8083/connectors" >&2
        exit 1
    '''
}

// ============================================================
// Kafka sidecar diagnostics
// ============================================================
def archiveSidecarLogs(String testGroup) {
    ['kafka', 'connect'].each { name ->
        catchError(buildResult: 'SUCCESS', stageResult: 'SUCCESS', catchInterruptions: false,
                   message: "Could not archive ${name} container log for ${testGroup}") {
            def log = containerLog(name: name, returnLog: true, tailingLines: 2000, limitBytes: 262144)
            writeFile file: "${name}-${testGroup}.log", text: log
            archiveArtifacts artifacts: "${name}-${testGroup}.log"
        }
    }
}
