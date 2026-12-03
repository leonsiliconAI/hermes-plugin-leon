import os
import unittest
import urllib.error
from unittest.mock import patch

from test_grok_box_browser import FakeOpener, NoForwarder, plugin


class WorkerRepairTests(unittest.TestCase):
    def config(self, **extra):
        with patch.dict(os.environ, {
            "BEEPER_REMOTE_MCP": "true",
            "SLACK22GROKBOT_REPAIR_URL": "https://relay.example/repair/request",
            "SLACK22GROKBOT_REPAIR_TOKEN": "repair-only",
            "GROK_BOX_SHARED_DIR": "/legacy-repair-files",
            **extra,
        }, clear=True):
            return plugin.Config()

    def test_lost_response_reuses_request_id_and_never_reads_legacy_files(self):
        config = self.config()
        status = {"repairAt": None, "failures": 0, "result": None, "detail": None}
        opener = FakeOpener([urllib.error.URLError("dropped reply"), status])
        broker = plugin.Broker(config, NoForwarder(), repair_opener=opener)
        self.assertEqual(broker.request_repair("healthy"), status)
        first, retry = opener.requests
        self.assertEqual(first, retry)
        self.assertEqual(first[0:2], ("POST", "https://relay.example/repair/request"))
        self.assertEqual(first[2]["Authorization"], "Bearer repair-only")
        self.assertEqual(first[3]["callerProbe"], "healthy")
        self.assertRegex(first[3]["id"], "^[a-f0-9]{32}$")
        self.assertEqual(config.shared, "")
        self.assertEqual(config.wake_token, "")

    def test_two_failed_verifications_tell_hermes_to_ask_leon(self):
        browser_http = FakeOpener([urllib.error.URLError("refused"), urllib.error.URLError("down")])
        repair_http = FakeOpener([{"result": "failed", "failures": 2, "detail": "missing heartbeat"}])
        broker = plugin.Broker(self.config(), NoForwarder(), opener=browser_http,
                               repair_opener=repair_http)
        with self.assertRaisesRegex(RuntimeError, "failed 2 times in a row, so tell Leon"):
            broker.request("POST", "/v1/sessions", {"task": "test"})
        self.assertEqual(repair_http.requests[0][3]["callerProbe"], "unreachable")

    def test_an_invalid_remote_origin_leaves_file_rollback_fenced(self):
        config = self.config(SLACK22GROKBOT_REPAIR_URL="https://example.invalid@another.invalid")
        self.assertEqual(config.repair_origin, "")
        self.assertEqual(config.shared, "")
