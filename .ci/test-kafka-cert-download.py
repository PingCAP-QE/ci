#!/usr/bin/env python3
"""Exercise the Kafka RACK_COMMAND from its Pod YAML against a local HTTP fixture."""
import hashlib
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import unittest

import yaml

POD_FILE = Path(__file__).resolve().parents[1] / 'jenkins/jobs/pingcap/ticdc/latest/pull_cdc_kafka_integration_heavy/pod-test.yaml'
BASE = 'https://cdn.jsdelivr.net/gh/pingcap/tiflow@6e62afcfecc4e3965d8818784327d4bf2600d9fa/tests/_certificates'
PAYLOADS = {
    'kafka.server.keystore.jks': b'test-only-keystore',
    'kafka.server.truststore.jks': b'test-only-truststore',
}


class DownloadTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.cert_dir = self.root / 'certs'
        self.cert_dir.mkdir()
        self.counts = {}
        counts = self.counts

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                mode, filename = self.path.strip('/').split('/')
                counts[self.path] = counts.get(self.path, 0) + 1
                count = counts[self.path]
                if mode == 'reset' and count < 3:
                    self.connection.shutdown(socket.SHUT_RDWR)
                    self.connection.close()
                    return
                status = 200
                body = PAYLOADS[filename]
                if mode == 'transient' and count < 3:
                    status, body = 503, b'try again'
                elif mode in {'permanent', 'retry-after'}:
                    status, body = 404, b'not found'
                elif mode == 'corrupt':
                    body = b'not the pinned certificate'
                self.send_response(status)
                if mode == 'retry-after':
                    self.send_header('Retry-After', '300')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.script = next(
            variable['value']
            for container in yaml.safe_load(POD_FILE.read_text())['spec']['containers']
            if container['name'] == 'kafka'
            for variable in container['env']
            if variable['name'] == 'RACK_COMMAND'
        )
        self.script = self.script.replace('target="/tmp/$name"', 'target="$TEST_CERT_DIR/$name"')
        for filename, payload in PAYLOADS.items():
            self.script, count = re.subn(
                r'(download_cert ' + re.escape(filename) + r' )[0-9a-f]{64}',
                lambda match: match[1] + hashlib.sha256(payload).hexdigest(), self.script,
            )
            self.assertEqual(count, 1)
        # macOS has no coreutils timeout; this test adapter enforces the same
        # process deadline. Live validation uses the image's GNU timeout.
        bindir = self.root / 'bin'
        bindir.mkdir()
        timeout = bindir / 'timeout'
        timeout.write_text('''#!/usr/bin/env python3
import subprocess, sys
try:
    sys.exit(subprocess.run(sys.argv[2:], timeout=float(sys.argv[1])).returncode)
except subprocess.TimeoutExpired:
    sys.exit(124)
''')
        timeout.chmod(0o755)
        self.env = {**os.environ, 'PATH': str(bindir) + os.pathsep + os.environ['PATH'],
                    'TEST_CERT_DIR': str(self.cert_dir)}

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.directory.cleanup()

    def run_download(self, mode, *, deadline=None):
        script = self.script.replace(BASE, f'http://127.0.0.1:{self.server.server_port}/{mode}')
        if deadline is not None:
            script = script.replace('timeout 160 ', f'timeout {deadline} ')
        # Match the image's command substitution: stdout must stay empty.
        return subprocess.run(
            ['bash', '-e', '-c', 'rack=$(eval "$RACK_COMMAND"); printf "%s" "$rack"'],
            env={**self.env, 'RACK_COMMAND': script}, capture_output=True, text=True, timeout=35,
        )

    def assert_valid_files(self):
        self.assertEqual({p.name for p in self.cert_dir.iterdir()}, set(PAYLOADS))
        for filename, payload in PAYLOADS.items():
            path = self.cert_dir / filename
            self.assertEqual(path.read_bytes(), payload)
            self.assertEqual(path.stat().st_mode & 0o777, 0o644)

    def test_recover_from_transient_http_errors_without_polluting_broker_rack(self):
        result = self.run_download('transient')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, '')
        self.assert_valid_files()
        for filename in PAYLOADS:
            self.assertEqual(self.counts[f'/transient/{filename}'], 3)
        self.assertIn('Verified kafka.server.truststore.jks', result.stderr)

    def test_recover_from_connection_resets(self):
        result = self.run_download('reset')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, '')
        self.assert_valid_files()
        for filename in PAYLOADS:
            self.assertEqual(self.counts[f'/reset/{filename}'], 3)

    def test_permanent_failure_is_bounded_and_removes_partial_files(self):
        result = self.run_download('permanent')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        self.assertEqual(self.counts['/permanent/kafka.server.keystore.jks'], 5)
        self.assertNotIn('/permanent/kafka.server.truststore.jks', self.counts)
        self.assertEqual(list(self.cert_dir.iterdir()), [])
        self.assertIn('Failed to download kafka.server.keystore.jks after retries', result.stderr)

    def test_checksum_failure_preserves_existing_certificates(self):
        for filename, payload in PAYLOADS.items():
            path = self.cert_dir / filename
            path.write_bytes(payload)
            path.chmod(0o644)
        result = self.run_download('corrupt')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        self.assert_valid_files()
        self.assertIn('Checksum mismatch for kafka.server.keystore.jks', result.stderr)

    def test_publish_failure_is_not_reported_as_verified(self):
        failing_mv = self.root / 'bin' / 'mv'
        failing_mv.write_text('#!/bin/sh\nexit 1\n')
        failing_mv.chmod(0o755)
        result = self.run_download('good')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        self.assertEqual(list(self.cert_dir.iterdir()), [])
        self.assertIn('Failed to install verified kafka.server.keystore.jks', result.stderr)
        self.assertNotIn('Verified kafka.server.keystore.jks', result.stderr)

    def test_retry_after_cannot_exceed_the_file_deadline(self):
        result = self.run_download('retry-after', deadline=2)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        self.assertEqual(list(self.cert_dir.iterdir()), [])
        self.assertIn('Failed to download kafka.server.keystore.jks after retries', result.stderr)


if __name__ == '__main__':
    unittest.main(verbosity=2)
