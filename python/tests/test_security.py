import json
import os
import sys
import unittest
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from shadojus_weather_stations import WeatherStations  # noqa: E402
from shadojus_weather_stations import client as c  # noqa: E402

FEED = "https://aviationweather.gov/api/data/metar"


class SecurityTest(unittest.TestCase):
    def redirect(self, src, dst):
        return c._GuardedRedirects().redirect_request(urllib.request.Request(src), None, 302, "Found", {}, dst)

    def test_url_allowlist(self):
        for url in (
            "http://aviationweather.gov/",
            "file:///etc/passwd",
            "https://127.0.0.1/",
            "https://aviationweather.gov:8443/",
            "https://u:p@aviationweather.gov/",
            "https://aviationweather.gov@evil.example/",
        ):
            with self.assertRaises(ValueError, msg=url):
                c._check_url(url)

    def test_redirects_stay_inside_allowlist(self):
        for dst in ("https://evil.example/", "http://127.0.0.1:3000/", "http://aviationweather.gov/"):
            with self.assertRaises(ValueError, msg=dst):
                self.redirect(FEED, dst)
        self.assertIsNotNone(self.redirect(FEED, "https://aviationweather.gov/moved"))

    def test_custom_base_url_may_only_redirect_to_itself(self):
        self.assertIsNotNone(self.redirect("http://localhost:8787/a", "http://localhost:8787/b"))
        with self.assertRaises(ValueError):
            self.redirect("http://localhost:8787/a", "http://localhost:9999/b")

    def test_response_size_limit(self):
        response = mock.MagicMock()
        response.__enter__.return_value.read1.side_effect = lambda n: b"x" * n
        with mock.patch.object(urllib.request.OpenerDirector, "open", return_value=response):
            with self.assertRaises(ValueError):
                c._default_opener(FEED, 1)

    def test_dripping_response_hits_the_deadline(self):
        class Drip(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                try:
                    for _ in range(100):
                        self.wfile.write(b"x")
                        time.sleep(0.05)
                except OSError:
                    pass

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Drip)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        started = time.monotonic()
        with self.assertRaises(TimeoutError):
            c._default_opener("http://127.0.0.1:%d/" % server.server_port, 0.4)
        self.assertLess(time.monotonic() - started, 2)

    def test_timestamps_are_normalized(self):
        self.assertEqual(c._iso_utc("2026-12-23 10:20"), "2026-12-23T10:20:00Z")
        self.assertEqual(c._iso_utc("2026-12-23T10:20:30.123Z"), "2026-12-23T10:20:30Z")
        self.assertEqual(c._iso_utc("2026-12-23T10:20+0200"), "2026-12-23T08:20:00Z")
        for bad in (None, "", "\x1b[2J2026-12-23", "2026-12-23T10:20Z\x1b[2J", "2026-99-99", "0001-01-01T00:00+14:00"):
            self.assertRegex(c._iso_utc(bad), r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$", msg=repr(bad))
        payload = [{"rawOb": "EDDM", "reportTime": "\x1b[2J evil", "temp": 1, "dewp": 0}]
        obs = WeatherStations(opener=lambda url, timeout: json.dumps(payload)).latest("EDDM", live=True)
        self.assertNotIn("\x1b", obs["observedAt"])

    def test_upstream_text_is_cleaned(self):
        payload = [{"rawOb": "EDDM \x1b[2J 18010KT", "wxString": "\x1b[31m" + "y" * 500, "temp": 1, "dewp": 0}]
        obs = WeatherStations(opener=lambda url, timeout: json.dumps(payload)).latest("EDDM", live=True)
        self.assertTrue(obs["isLive"])
        self.assertNotIn("\x1b", obs["rawMetar"] + obs["condition"])
        self.assertLessEqual(len(obs["condition"]), 64)


if __name__ == "__main__":
    unittest.main()
