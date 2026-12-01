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

def prepareIntegrationTestConsumerBinariesWithCacheLock(refs, cacheType = 'binary') {
    final cacheKey = prow.getCacheKey(cacheType, refs, 'it-consumer')
    if (env._CDC_IT_CONSUMER_PREPARED == cacheKey && fileExists('./bin/cdc_consumer')) {
        return
    }
    final ociHost = env._JENKINS_OCI_ARTIFACT_HOST_HUB ?: 'us-docker.pkg.dev/pingcap-testing-account/hub'
    final consumerImage = "${ociHost}/pingcap/ticdc/test-images/consumer:master_linux_amd64"
    lock(cacheKey) {
        cache(path: "./bin", includes: 'cdc_consumer', key: cacheKey) {
            container('utils') {
                retry(2) {
                    sh label: "download cdc_consumer", script: """#!/usr/bin/env bash
                        set -euo pipefail
                        if [ ! -f ./bin/cdc_consumer ]; then
                            mkdir -p ./bin
                            crane export "${consumerImage}" - | tar -xOf - cdc_consumer > ./bin/cdc_consumer.tmp
                            test -s ./bin/cdc_consumer.tmp
                            chmod +x ./bin/cdc_consumer.tmp
                            mv ./bin/cdc_consumer.tmp ./bin/cdc_consumer
                        fi
                    """
                }
            }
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

private void prepareConsumerBinary(refs, cacheType, legacyBinaryName, boolean includeOAuth2) {
    if (refs?.repo == 'ticdc') {
        prepareIntegrationTestConsumerBinariesWithCacheLock(refs, cacheType)
        if (includeOAuth2) {
            prepareIntegrationTestOAuth2ServerBinariesWithCacheLock(refs, cacheType)
        }
        if (!hasConsumerTarget()) {
            sh "cp -f ./bin/cdc_consumer ./bin/${legacyBinaryName}"
        }
        return
    }
    if (hasConsumerTarget()) {
        prepareIntegrationTestConsumerBinariesWithCacheLock(refs, cacheType)
        if (includeOAuth2) {
            prepareIntegrationTestOAuth2ServerBinariesWithCacheLock(refs, cacheType)
        }
        return
    }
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

private boolean hasConsumerTarget() {
    return fileExists('Makefile') && sh(returnStatus: true, script: "grep -q '^consumer[[:space:]]*:' Makefile") == 0
}
