import org.junit.Test
import org.junit.runner.JUnitCore

class KafkaIntegrationTest {
    @Test
    void shouldWaitForConnectOrFailAfterBoundedRetries() {
        [
            [lastFailure: 0, expectedAttempts: 1, exitCode: 0],
            [lastFailure: 2, expectedAttempts: 3, exitCode: 0],
            [lastFailure: 30, expectedAttempts: 30, exitCode: 1],
        ].each { testCase ->
            def dir = File.createTempDir()
            try {
                new File(dir, 'curl').with {
                    text = '''#!/bin/bash
test "${!#}" = http://127.0.0.1:8083/connectors || exit 1
echo attempt >> attempts
test "$(wc -l < attempts)" -gt "$LAST_FAILURE"
'''
                    assert setExecutable(true)
                }
                new File(dir, 'sleep').with {
                    text = '#!/bin/sh\nexit 0\n'
                    assert setExecutable(true)
                }
                def pipeline = loadScript(sh: { Map args ->
                    def command = new ProcessBuilder('sh', '-c', args.script)
                    command.directory(dir)
                    command.environment().PATH = "${dir}:${System.getenv('PATH')}".toString()
                    command.environment().LAST_FAILURE = testCase.lastFailure.toString()
                    def process = command.redirectErrorStream(true).start()
                    def output = process.inputStream.text
                    assert process.waitFor() == testCase.exitCode : output
                })
                pipeline.waitForConnect()
                assert new File(dir, 'attempts').readLines().size() == testCase.expectedAttempts : testCase
            } finally {
                dir.deleteDir()
            }
        }
    }

    @Test
    void shouldArchiveEachAvailableSidecarLog() {
        [null, 'kafka', 'connect'].each { unavailable ->
            def requested = []
            def written = [:]
            def archived = []
            def pipeline = loadScript(
                containerLog: { Map args ->
                    requested << args.name
                    assert args.returnLog && args.limitBytes > 0
                    if (args.name == unavailable) {
                        throw new IOException('container log unavailable')
                    }
                    return "${args.name} log".toString()
                },
                catchError: { Map args, Closure body ->
                    assert args.buildResult == 'SUCCESS' && !args.catchInterruptions
                    try {
                        body()
                    } catch (IOException ignored) {
                        assert unavailable
                    }
                },
                writeFile: { Map args -> written[args.file.toString()] = args.text },
                archiveArtifacts: { Map args -> archived << args.artifacts.toString() },
            )
            pipeline.archiveSidecarLogs('G13')
            assert requested == ['kafka', 'connect']
            def available = requested - unavailable
            assert written == available.collectEntries { [("${it}-G13.log".toString()): "${it} log".toString()] }
            assert archived == available.collect { "${it}-G13.log".toString() }
        }
    }

    private static Script loadScript(Map steps) {
        new GroovyShell(new Binding(steps)).parse(new File('libraries/tipipeline/vars/kafkaIntegration.groovy'))
    }
}

def result = JUnitCore.runClasses(KafkaIntegrationTest)
result.failures.each { println it.trace }
assert result.wasSuccessful()
println "${result.runCount} Kafka integration tests passed"
