import importlib.util
import io
import json
import os
import unittest
from unittest.mock import patch
from mitmproxy import http
from mitmproxy.test import tflow

RECORD = {"id": "fixture", "target": "https://api.github.com/repos/acme/demo/", "header": "Authorization", "prefix": "Bearer ", "methods": ["GET"], "secret": "fixture-real-token-87654", "placeholder": "sancho_fixture_placeholder"}
CONFIG = {"nonce": "test-only-proxy-auth", "records": [RECORD]}
spec = importlib.util.spec_from_file_location("sancho_addon", os.path.join(os.path.dirname(__file__), "../src/credentials/mitm-addon.py"))
module = importlib.util.module_from_spec(spec)
with patch("os.fdopen", return_value=io.StringIO(json.dumps(CONFIG))):
    spec.loader.exec_module(module)


class CredentialProxyTests(unittest.TestCase):
    def setUp(self):
        with patch("os.fdopen", return_value=io.StringIO(json.dumps(CONFIG))):
            self.addon = module.CredentialProxy()

    def flow(self, url="https://api.github.com/repos/acme/demo/issues", method="GET"):
        flow = tflow.tflow()
        flow.request = http.Request.make(method, url, headers={"Authorization": "Bearer " + RECORD["placeholder"]})
        flow.request.headers["host"] = flow.request.host
        self.addon.authenticated.add(flow.client_conn.id)
        return flow

    def test_injection_only_at_request_boundary(self):
        flow = self.flow()
        self.addon.requestheaders(flow)
        self.addon.request(flow)
        self.assertIsNone(flow.response)
        self.assertEqual(flow.request.headers["authorization"], "Bearer " + RECORD["secret"])

    def test_wrong_host_path_method_and_traversal(self):
        for url, method in [("https://evil.example/repos/acme/demo/issues", "GET"), ("https://api.github.com/repos/acme/other/issues", "GET"), ("https://api.github.com/repos/acme/demo/issues", "POST"), ("http://api.github.com/repos/acme/demo/issues", "GET"), ("https://api.github.com/repos/acme/demo/%2e%2e/other", "GET"), ("https://api.github.com/repos/acme/demo/../other", "GET")]:
            with self.subTest(url=url, method=method):
                flow = self.flow(url, method)
                self.addon.requestheaders(flow)
                self.addon.request(flow)
                self.assertEqual(flow.response.status_code, 403)
                self.assertNotIn(RECORD["secret"], str(flow.request.headers))

    def test_plaintext_unauthenticated_connect_and_websocket_denied(self):
        flow = self.flow(); self.addon.authenticated.clear()
        self.addon.requestheaders(flow); self.assertEqual(flow.response.status_code, 403)
        flow = self.flow(); self.addon.http_connect(flow); self.assertEqual(flow.response.status_code, 407)
        flow = self.flow(); flow.request.headers["upgrade"] = "websocket"
        self.addon.requestheaders(flow); self.assertEqual(flow.response.status_code, 403)

    def test_echo_is_redacted_and_binary_rejected(self):
        flow = self.flow(); self.addon.request(flow)
        flow.response = http.Response.make(200, RECORD["secret"].encode(), {"Content-Type": "text/plain", "X-Echo": RECORD["secret"]})
        self.addon.response(flow)
        self.assertNotIn(RECORD["secret"], str(flow.response.headers) + flow.response.text + str(flow.request.headers))
        flow.response = http.Response.make(200, b"binary", {"Content-Type": "application/octet-stream"})
        self.addon.response(flow); self.assertEqual(flow.response.status_code, 502)

    def test_extra_placeholder_field_rejected(self):
        flow = self.flow(); flow.request.headers["x-leak"] = RECORD["placeholder"]
        self.addon.request(flow); self.assertEqual(flow.response.status_code, 403)


if __name__ == "__main__":
    unittest.main()
