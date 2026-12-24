def prepareIntegrationTestCommonBinariesWithCacheLock(refs, cacheType = 'binary') {
    final cacheKey = prow.getCacheKey(cacheType, refs, 'it-common')
    lock(cacheKey) {
        cache(path: "./bin", includes: 'cdc,cdc.test', key: cacheKey) {
            sh label: "build common binaries", script: """
                [ -f ./bin/cdc ] && [ -f ./bin/cdc.test ] || make integration_test_build
            """
        }
    }
}

// Build the unified consumer from the checked-out tree. Only branches with a
// `consumer:` Makefile target take this path, so a PR that changes
// `cmd/consumer` is exercised by the binary it produced.
def prepareIntegrationTestConsumerBinariesWithCacheLock(refs, cacheType = 'binary') {
    final cacheKey = prow.getCacheKey(cacheType, refs, 'it-consumer')
    if (env._CDC_IT_CONSUMER_PREPARED == cacheKey && fileExists('./bin/cdc_consumer')) {
        return
    }
    lock(cacheKey) {
        cache(path: "./bin", includes: 'cdc_consumer', key: cacheKey) {
            sh '[ -f ./bin/cdc_consumer ] || make consumer'
        }
    }
    env._CDC_IT_CONSUMER_PREPARED = cacheKey
}

def prepareIntegrationTestOAuth2ServerBinariesWithCacheLock(refs, cacheType = 'binary') {
    final cacheKey = prow.getCacheKey(cacheType, refs, 'it-oauth2-server')
    lock(cacheKey) {
        cache(path: "./bin", includes: 'oauth2-server', key: cacheKey) {
            sh '[ -f ./bin/oauth2-server ] || make oauth2_server'
        }
    }
}

def prepareIntegrationTestPulsarConsumerBinariesWithCacheLock(refs, cacheType = 'binary') {
    prepareConsumerBinary(refs, cacheType, 'cdc_pulsar_consumer', true)
}

def prepareIntegrationTestKafkaConsumerBinariesWithCacheLock(refs, cacheType = 'binary') {
    prepareConsumerBinary(refs, cacheType, 'cdc_kafka_consumer', false)
}

def prepareIntegrationTestStorageConsumerBinariesWithCacheLock(refs, cacheType = 'binary') {
    prepareConsumerBinary(refs, cacheType, 'cdc_storage_consumer', false)
}

// Resolve one consumer binary into ./bin, picking the source that keeps the
// build both correct and cheap:
//   * a branch that defines a `consumer:` target builds from its own tree;
//   * a legacy pingcap/ticdc branch (release-8.5, release-nextgen-*, hotfix
//     branches) has no `consumer:` target and reuses the unified consumer built
//     from master, exposed under the legacy name its tests invoke;
//   * any other repository (pingcap/tiflow) keeps building its legacy target.
private void prepareConsumerBinary(refs, cacheType, legacyBinaryName, boolean includeOAuth2) {
    if (hasConsumerTarget()) {
        echo "🧪 building cdc_consumer from the checked-out branch (Makefile has a consumer: target)"
        prepareIntegrationTestConsumerBinariesWithCacheLock(refs, cacheType)
        prepareOAuth2ServerIfNeeded(refs, cacheType, includeOAuth2)
        return
    }
    if (isPingcapTicdc(refs)) {
        echo "🧪 reusing the master cdc_consumer as ${legacyBinaryName} (no consumer: target on this branch)"
        prepareConsumerBinaryFromMasterImage(cacheType)
        prepareOAuth2ServerIfNeeded(refs, cacheType, includeOAuth2)
        sh "cp -f ./bin/cdc_consumer ./bin/${legacyBinaryName}"
        return
    }
    echo "🧪 building ${legacyBinaryName} from the checked-out branch"
    prepareLegacyConsumerBinary(refs, cacheType, legacyBinaryName, includeOAuth2)
}

private void prepareOAuth2ServerIfNeeded(refs, cacheType, boolean includeOAuth2) {
    if (includeOAuth2) {
        prepareIntegrationTestOAuth2ServerBinariesWithCacheLock(refs, cacheType)
    }
}

private void prepareLegacyConsumerBinary(refs, cacheType, legacyBinaryName, boolean includeOAuth2) {
    final legacyTarget = legacyBinaryName.replaceFirst('^cdc_', '')
    final cacheSubKey = 'it-' + legacyTarget.replace('_', '-')
    final includes = includeOAuth2 ? "${legacyBinaryName},oauth2_server" : legacyBinaryName
    final cacheKey = prow.getCacheKey(cacheType, refs, cacheSubKey)
    lock(cacheKey) {
        cache(path: "./bin", includes: includes, key: cacheKey) {
            sh "[ -f ./bin/${legacyBinaryName} ] || make ${legacyTarget}"
            if (includeOAuth2) {
                sh '[ -f ./bin/oauth2-server ] || make oauth2_server'
            }
        }
    }
}

// Fetch the unified consumer built from `pingcap/ticdc` master, so legacy
// branches never compile or maintain a consumer of their own. `master_linux_amd64`
// floats with every master build, which is the intent: legacy branches always
// test against the newest consumer. Because of that the cache is keyed by the
// resolved image digest, so a new image always misses while an unchanged one is
// shared by every branch and every PR instead of being downloaded per commit.
//
// There is deliberately no fallback to a local build: a registry problem has to
// fail the job loudly instead of silently testing a different binary.
private void prepareConsumerBinaryFromMasterImage(cacheType) {
    if (env._CDC_IT_CONSUMER_OCI_PREPARED && fileExists('./bin/cdc_consumer')) {
        return
    }
    final ociHost = env._JENKINS_OCI_ARTIFACT_HOST_HUB ?: 'us-docker.pkg.dev/pingcap-testing-account/hub'
    final consumerImage = "${ociHost}/pingcap/ticdc/test-images/consumer:master_linux_amd64"
    final digest = resolveImageDigest(consumerImage)
    echo "🐳 cdc_consumer image: ${consumerImage} (${digest})"
    final cacheKey = "${cacheType}/pingcap/ticdc/it-consumer-oci/${digest.replace(':', '-')}".toString()
    lock(cacheKey) {
        cache(path: "./bin", includes: 'cdc_consumer', key: cacheKey) {
            if (!fileExists('./bin/cdc_consumer')) {
                container('utils') {
                    retry(2) {
                        sh label: "download cdc_consumer", script: """#!/usr/bin/env bash
                            set -euo pipefail
                            mkdir -p ./bin
                            crane export "${consumerImage}" - | tar -xOf - cdc_consumer > ./bin/cdc_consumer.tmp
                            test -s ./bin/cdc_consumer.tmp
                            chmod +x ./bin/cdc_consumer.tmp
                            mv ./bin/cdc_consumer.tmp ./bin/cdc_consumer
                        """
                    }
                }
            }
        }
    }
    env._CDC_IT_CONSUMER_OCI_PREPARED = cacheKey
}

// `crane` lives in the `utils` container and resolves `us-docker.pkg.dev` without
// extra credentials, because the `hub` repository allows anonymous reads.
private String resolveImageDigest(String image) {
    return container('utils') {
        sh(returnStdout: true, script: "crane digest ${image}").trim()
    }
}

// Only `pingcap/ticdc` branches consume the master consumer image: forks such as
// `pingcap-inc/ticdc` keep building from their own tree so a divergence is never
// silently papered over by an upstream binary.
private boolean isPingcapTicdc(refs) {
    return refs?.org == 'pingcap' && refs?.repo == 'ticdc'
}

private boolean hasConsumerTarget() {
    return fileExists('Makefile') && sh(returnStatus: true, script: "grep -q '^consumer[[:space:]]*:' Makefile") == 0
}

// ============================================================
// Kafka Connect integration tests
// ============================================================
def waitForKafkaConnect() {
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

def archiveKafkaContainerLogs(String testGroup) {
    ['kafka', 'connect'].each { name ->
        catchError(buildResult: 'SUCCESS', stageResult: 'SUCCESS', catchInterruptions: false,
                   message: "Could not archive ${name} container log for ${testGroup}") {
            def log = containerLog(name: name, returnLog: true, tailingLines: 2000, limitBytes: 262144)
            writeFile file: "${name}-${testGroup}.log", text: log
            archiveArtifacts artifacts: "${name}-${testGroup}.log"
        }
    }
}
