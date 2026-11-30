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
    if (env._CDC_IT_CONSUMER_PREPARED == cacheKey) {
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
    if (hasUnifiedConsumerTarget()) {
        prepareIntegrationTestConsumerBinariesWithCacheLock(refs, cacheType)
        prepareIntegrationTestOAuth2ServerBinariesWithCacheLock(refs, cacheType)
        return
    }
    final cacheKey = prow.getCacheKey(cacheType, refs, 'it-pulsar-consumer')
    lock(cacheKey) {
        cache(path: "./bin", includes: 'cdc_pulsar_consumer,oauth2_server', key: cacheKey) {
            sh '[ -f ./bin/cdc_pulsar_consumer ] || make pulsar_consumer'
            sh '[ -f ./bin/oauth2-server ] || make oauth2_server'
        }
    }
}

def prepareIntegrationTestKafkaConsumerBinariesWithCacheLock(refs, cacheType = 'binary') {
    if (hasUnifiedConsumerTarget()) {
        prepareIntegrationTestConsumerBinariesWithCacheLock(refs, cacheType)
        return
    }
    final cacheKey = prow.getCacheKey(cacheType, refs, 'it-kafka-consumer')
    lock(cacheKey) {
        cache(path: "./bin", includes: 'cdc_kafka_consumer', key: cacheKey) {
            sh '[ -f ./bin/cdc_kafka_consumer ] || make kafka_consumer'
        }
    }
}

def prepareIntegrationTestStorageConsumerBinariesWithCacheLock(refs, cacheType = 'binary') {
    if (hasUnifiedConsumerTarget()) {
        prepareIntegrationTestConsumerBinariesWithCacheLock(refs, cacheType)
        return
    }
    final cacheKey = prow.getCacheKey(cacheType, refs, 'it-storage-consumer')
    lock(cacheKey) {
        cache(path: "./bin", includes: 'cdc_storage_consumer', key: cacheKey) {
            sh '[ -f ./bin/cdc_storage_consumer ] || make storage_consumer'
        }
    }
}

private boolean hasUnifiedConsumerTarget() {
    return fileExists('Makefile') && sh(returnStatus: true, script: "grep -q '^consumer:' Makefile") == 0
}
