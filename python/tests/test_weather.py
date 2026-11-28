import contextlib
import io
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from shadojus_weather_stations import WeatherStations, haversine_km  # noqa: E402
from shadojus_weather_stations.cli import main  # noqa: E402

METAR = [{"temp": 10, "dewp": 5, "wdir": 180, "wspd": 10, "wgst": 20, "visib": 9999,
          "altim": 1015, "rawOb": "EDDM TEST", "obsTime": 1700000000}]


def fake_ok(url, timeout):
    assert "aviationweather.gov" in url
    return json.dumps(METAR)


def fake_fail(url, timeout):
    raise OSError("boom")


def run(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = main(argv)
    return code, out.getvalue(), err.getvalue()


class T(unittest.TestCase):
    def setUp(self):
        self.ws = WeatherStations(opener=fake_ok)

    def test_haversine_zero(self):
        self.assertEqual(haversine_km(10, 10, 10, 10), 0)

    def test_haversine_known(self):
        self.assertAlmostEqual(haversine_km(0, 0, 0, 1), 111.195, places=2)

    def test_near_sorted(self):
        r = self.ws.near(48.35, 11.78, radius_km=300)
        self.assertTrue(r)
        d = [(s["distanceKm"], s["stationId"]) for s in r]
        self.assertEqual(d, sorted(d))
        self.assertEqual(r[0]["stationId"], "EDDM")

    def test_near_limit_country(self):
        r = self.ws.near(48.35, 11.78, radius_km=20000, limit=3, country="de")
        self.assertLessEqual(len(r), 3)
        self.assertTrue(all(s["country"] == "DE" for s in r))

    def test_near_bounds(self):
        for a in ((91, 0), (-91, 0), (0, 181), (0, -181)):
            with self.assertRaises(ValueError):
                self.ws.near(*a)

    def test_search_exact_first(self):
        r = self.ws.search("eddm")
        self.assertEqual(r[0]["stationId"], "EDDM")

    def test_search_name(self):
        r = self.ws.search("munich")
        self.assertTrue(any(s["stationId"] == "EDDM" for s in r))

    def test_search_limit_and_none(self):
        self.assertLessEqual(len(self.ws.search("", limit=5)), 5)
        self.assertEqual(self.ws.search("zzzzqqqq"), [])

    def test_get_case_insensitive(self):
        self.assertEqual(self.ws.get("eddm")["stationId"], "EDDM")
        self.assertEqual(self.ws.get("10865")["stationId"], "EDDM")
        self.assertIsNone(self.ws.get("nope"))

    def test_latest_baseline(self):
        o = self.ws.latest("eddm")
        self.assertFalse(o["isLive"])
        self.assertFalse(o["fallback"])
        self.assertEqual(o["stationId"], "EDDM")

    def test_latest_live_success(self):
        o = self.ws.latest("EDDM", live=True)
        self.assertTrue(o["isLive"])
        self.assertEqual(o["temperatureC"], 10)
        self.assertEqual(o["windSpeedKmh"], 18.5)
        self.assertEqual(o["windGustKmh"], 37.0)

    def test_latest_live_failure(self):
        o = WeatherStations(opener=fake_fail).latest("EDDM", live=True)
        self.assertFalse(o["isLive"])
        self.assertTrue(o["fallback"])
        self.assertIn("boom", o["fallbackReason"])

    def test_live_rejects_bad_host(self):
        import shadojus_weather_stations.client as c
        old = c.METAR_URL
        c.METAR_URL = "https://evil.example.com/metar"
        try:
            o = self.ws.latest("EDDM", live=True)
        finally:
            c.METAR_URL = old
        self.assertTrue(o["fallback"])
        self.assertIn("not allowed", o["fallbackReason"])

    def test_latest_missing(self):
        self.assertIsNone(self.ws.latest("nope"))

    def test_cli_near_json(self):
        code, out, _ = run(["--json", "near", "48.35", "11.78", "--limit", "2"])
        self.assertEqual(code, 0)
        self.assertLessEqual(len(json.loads(out)), 2)

    def test_cli_station_notfound(self):
        code, _, err = run(["station", "nope"])
        self.assertEqual(code, 1)
        self.assertIn("not found", err)

    def test_cli_invalid(self):
        code, _, err = run(["near", "95", "0"])
        self.assertEqual(code, 1)

    def test_cli_table_and_search(self):
        code, out, _ = run(["search", "EDDM"])
        self.assertEqual(code, 0)
        self.assertIn("EDDM", out)

    def test_cli_latest_json(self):
        code, out, _ = run(["--json", "latest", "EDDM"])
        self.assertEqual(json.loads(out)["stationId"], "EDDM")

    def test_sources(self):
        self.assertTrue(self.ws.sources())

    def test_seed_integrity(self):
        st = self.ws.stations()
        ids = [s["stationId"] for s in st]
        self.assertEqual(len(ids), len(set(ids)))
        for s in st:
            self.assertTrue(-90 <= s["lat"] <= 90)
            self.assertTrue(-180 <= s["lng"] <= 180)


if __name__ == "__main__":
    unittest.main()
