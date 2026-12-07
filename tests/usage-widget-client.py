"""Exercise the Linux widget's fixed local API transport without a graphical session."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
from threading import Thread
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "native/usage-widget"))
import status_client


class TransportTests(unittest.TestCase):
    def setUp(self):
        self.requests = []
        requests = self.requests

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, data):
                body = json.dumps(data).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                requests.append(self.path)
                self.rfile.read(int(self.headers["Content-Length"]))
                self.reply({"session": "fixture-session"})

            def do_GET(self):
                requests.append(self.path)
                assert self.headers["Authorization"] == "Bearer fixture-session"
                self.reply({"accounts": [], "serverTime": 10, "manualAvailableAt": 10, "paused": False,
                            "settings": {"lowAllowancePercent": 15, "autoUseResetCredits": False},
                            "login": {"userCode": "private-fixture"}})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.client = status_client.StatusClient()
        self.settings = patch.object(status_client, "local_settings", return_value=(
            "127.0.0.1", self.server.server_port, "fixture-password"))
        self.settings.start()
        self.addCleanup(self.settings.stop)

    def test_usage_snapshot_excludes_signin_and_does_not_forward_arbitrary_routes(self):
        with patch.object(status_client.subprocess, "check_output", return_value=str(os.getpid())):
            code, result = self.client.request("/api/usage")
            self.assertEqual(code, 200)
            self.assertEqual(result["lowAllowancePercent"], 15)
            self.assertNotIn("login", result)
            self.assertEqual(self.client.request("/api/usage/settings", {})[0], 0)
        self.assertEqual(self.requests, ["/api/login", "/api/usage"])

    def test_no_credentials_sent_without_the_service_peer(self):
        with patch.object(status_client.subprocess, "check_output", return_value="0"):
            self.assertEqual(self.client.request("/api/usage")[0], 0)
        self.assertEqual(self.requests, [])


if __name__ == "__main__":
    unittest.main()
