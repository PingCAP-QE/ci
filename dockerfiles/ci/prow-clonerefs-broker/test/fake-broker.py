#!/usr/bin/env python3
"""Stand-in for the broker's POST /v1/token, for off-cluster smoke tests.

Records the last request body to /tmp/fake-broker-last.json so a test can
assert what the credential helper actually asked for.
"""
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802 (http.server API)
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length).decode()
        sys.stderr.write("fake-broker: %s %s\n" % (self.path, body))
        sys.stderr.flush()
        with open("/tmp/fake-broker-last.json", "w", encoding="utf-8") as fh:
            fh.write(body)
        out = json.dumps(
            {
                "token": "ghs_fake_token",
                "expires_at": "2030-01-01T00:00:00Z",
                "installation_id": 1,
                "source": "app",
            }
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *args):  # silence access logs
        pass


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 18080
    # Bind all interfaces: the image reaches the host through
    # host.docker.internal / host-gateway, which is not 127.0.0.1 inside the
    # container's network namespace (this is how CI runs it on Linux).
    # Test-only listener, never exposed outside the CI job.
    bind = os.environ.get("FAKE_BROKER_BIND", "0.0.0.0")
    HTTPServer((bind, port), Handler).serve_forever()
