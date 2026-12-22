import org.junit.Test

import static org.junit.Assert.assertEquals

class TestCdc {
    @Test
    void shouldSelectConsumerBuildAndCache() {
        def ticdc = [org: 'pingcap', repo: 'ticdc', base_ref: 'release-8.5']
        def tiflow = [org: 'pingcap', repo: 'tiflow']
        def cases = [
            [sink: 'Kafka', refs: ticdc, legacy: true, unifiedTarget: true,
             commands: ['[ -f ./bin/cdc_kafka_consumer ] || make kafka_consumer'],
             caches: ['cdc_kafka_consumer']],
            [sink: 'Storage', refs: ticdc, legacy: true, unifiedTarget: false,
             commands: ['[ -f ./bin/cdc_storage_consumer ] || make storage_consumer'],
             caches: ['cdc_storage_consumer']],
            [sink: 'Pulsar', refs: ticdc, legacy: true, unifiedTarget: false,
             commands: ['[ -f ./bin/cdc_pulsar_consumer ] || make pulsar_consumer',
                        '[ -f ./bin/oauth2-server ] || make oauth2_server'],
             caches: ['cdc_pulsar_consumer,oauth2-server']],
            [sink: 'Pulsar', refs: ticdc, unifiedTarget: true,
             commands: ['[ -f ./bin/cdc_consumer ] || make consumer',
                        '[ -f ./bin/oauth2-server ] || make oauth2_server'],
             caches: ['cdc_consumer', 'oauth2-server']],
            [sink: 'Storage', refs: ticdc, unifiedTarget: false,
             commands: ['cp -f ./bin/cdc_consumer ./bin/cdc_storage_consumer'],
             caches: ['cdc_consumer']],
            [sink: 'Kafka', refs: tiflow, unifiedTarget: false,
             commands: ['[ -f ./bin/cdc_kafka_consumer ] || make kafka_consumer'],
             caches: ['cdc_kafka_consumer']],
        ]

        cases.each { testCase ->
            def commands = []
            def caches = []
            def binding = new Binding([
                env: [:],
                prow: new Expando(getCacheKey: { type, refs, suffix -> "${type}/${suffix}".toString() }),
                lock: { key, body -> body() },
                cache: { options, body -> caches << options.includes.toString(); body() },
                fileExists: { path -> path == 'Makefile' || path == './bin/cdc_consumer' },
                container: { name, body -> body() },
                echo: { message -> },
                sh: { step ->
                    if (step instanceof Map) {
                        return step.returnStatus ? (testCase.unifiedTarget ? 0 : 1) : 'sha256:abc'
                    }
                    commands << step.toString()
                },
            ])
            def cdc = new GroovyShell(binding).parse(new File('libraries/tipipeline/vars/cdc.groovy'))
            def arguments = [testCase.refs, 'binary']
            if (testCase.legacy) {
                arguments << true
            }
            cdc.invokeMethod("prepareIntegrationTest${testCase.sink}ConsumerBinariesWithCacheLock", arguments as Object[])

            def description = "${testCase.sink} ${testCase.refs} legacy=${testCase.legacy}".toString()
            assertEquals(description, testCase.commands, commands)
            assertEquals(description, testCase.caches, caches)
        }
    }
}
