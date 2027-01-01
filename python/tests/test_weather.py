import contextlib
import io
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from shadojus_weather_stations import (  # noqa: E402
    WeatherStations,
    calc_relative_humidity,
    haversine_km,
    parse_dwd_poi_csv,
    parse_metar_visibility_m,
)
from shadojus_weather_stations.cli import main  # noqa: E402

METAR = [
    {
        "temp": 10,
        "dewp": 5,
        "wdir": 180,
        "wspd": 10,
        "wgst": 20,
        "visib": "10+",
        "altim": 1015,
        "clouds": [{"cover": "FEW"}],
        "wxString": "-RA",
        "rawOb": "EDDM 281450Z 18010G20KT 10SM -RA FEW030 10/05 Q1015",
        "obsTime": 1700000000,
    }
]

DWD_CSV = "\n".join(
    [
        "surface observations;Parameter description;cloud_cover_total;dew_point_temperature_at_2_meter_above_ground;dry_bulb_temperature_at_2_meter_above_ground;horizontal_visibility;maximum_wind_speed_last_hour;mean_wind_direction_during_last_10 min_at_10_meters_above_ground;mean_wind_speed_during last_10_min_at_10_meters_above_ground;present_weather;pressure_reduced_to_mean_sea_level;relative_humidity",
        "10961;Unit;%;Grad C;Grad C;km;km/h;Grad;km/h;CODE_TABLE;hPa;%",
        "Datum;Uhrzeit (UTC);Wolken;Taupunkt;Temperatur;Sicht;Boen;Richtung;Wind;Wetter;Druck;Feuchte",
        "28.11.26;13:00;0;-13,8;-3,4;75;9;170;5;1;---;44",
    ]
)


def fake_ok(url, timeout):
    if "opendata.dwd.de" in url:
        return DWD_CSV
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
        self.assertEqual(self.ws.get("10961")["stationId"], "DWD-10961")
        self.assertIsNone(self.ws.get("nope"))

    def test_latest_baseline(self):
        o = self.ws.latest("eddm")
        self.assertFalse(o["isLive"])
        self.assertFalse(o["fallback"])
        self.assertEqual(o["stationId"], "EDDM")

    def test_metar_visibility_and_magnus_rh(self):
        self.assertEqual(parse_metar_visibility_m("10SM"), 16093)
        self.assertEqual(parse_metar_visibility_m("10+"), 16093)
        self.assertEqual(parse_metar_visibility_m(10), 16093)
        self.assertEqual(parse_metar_visibility_m(6.0), 9656)
        self.assertEqual(parse_metar_visibility_m("1/2SM"), 805)
        self.assertEqual(calc_relative_humidity(20.0, 10.0), 53)

    def test_latest_live_success_no_sample_leak(self):
        o = self.ws.latest("EDDM", live=True)
        self.assertTrue(o["isLive"])
        self.assertEqual(o["temperatureC"], 10)
        self.assertEqual(o["humidityPct"], calc_relative_humidity(10, 5))
        self.assertNotEqual(o["humidityPct"], 75)  # not stale sample 75%
        self.assertEqual(o["visibilityM"], 16093)
        self.assertEqual(o["cloudCover"], "FEW")
        self.assertEqual(o["condition"], "Light Rain")
        self.assertEqual(o["windSpeedKmh"], 18.5)
        self.assertEqual(o["windGustKmh"], 37.0)

    def test_latest_live_dwd_poi(self):
        o = self.ws.latest("DWD-10961", live=True)
        self.assertTrue(o["isLive"])
        self.assertEqual(o["source"], "dwd-cdc-poi")
        self.assertEqual(o["temperatureC"], -3.4)
        self.assertEqual(o["dewpointC"], -13.8)
        self.assertEqual(o["visibilityM"], 75000)
        self.assertIsNone(o["pressureHpa"])
        parsed = parse_dwd_poi_csv(DWD_CSV)
        self.assertIsNone(parsed["pressureHpa"])
        self.assertEqual(parsed["stationId"], "DWD-10961")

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

    def test_cli_near_json_both_syntaxes(self):
        code, out, _ = run(["--json", "near", "48.35", "11.78", "--limit", "2"])
        self.assertEqual(code, 0)
        self.assertLessEqual(len(json.loads(out)), 2)

        code2, out2, _ = run(["near", "48.14,11.58", "--limit", "2", "--json"])
        self.assertEqual(code2, 0)
        self.assertEqual(json.loads(out2)[0]["stationId"], "EDDM")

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
        code, out, _ = run(["latest", "EDDM", "--json"])
        self.assertEqual(json.loads(out)["stationId"], "EDDM")

    def test_sources(self):
        srcs = self.ws.sources()
        self.assertTrue(srcs)
        msw = [s for s in srcs if s.get("id") == "meteoswiss"]
        self.assertEqual(msw[0]["liveSupported"], False)

    def test_seed_integrity(self):
        st = self.ws.stations()
        ids = [s["stationId"] for s in st]
        self.assertEqual(len(ids), len(set(ids)))
        for s in st:
            self.assertTrue(-90 <= s["lat"] <= 90)
            self.assertTrue(-180 <= s["lng"] <= 180)

    def test_metno_cloud_percent_and_symbol_parity(self):
        payload = {
            "properties": {
                "timeseries": [
                    {
                        "time": "2026-06-01T12:00:00Z",
                        "data": {
                            "instant": {"details": {"air_temperature": 12.3, "cloud_area_fraction": 7.5}},
                            "next_1_hours": {"summary": {"symbol_code": "partlycloudy_day"}},
                        },
                    }
                ]
            }
        }
        ws = WeatherStations(opener=lambda _u, _t: json.dumps(payload).encode("utf-8"))
        obs = ws._fetch_live_metno(59.9, 10.7, "METNO-OSLO")
        self.assertEqual(obs["cloudCover"], "FEW")
        self.assertEqual(obs["condition"], "Partly Cloudy")

        payload_clear = {
            "properties": {
                "timeseries": [
                    {
                        "time": "2026-06-01T12:00:00Z",
                        "data": {
                            "instant": {"details": {"air_temperature": 15.0, "cloud_area_fraction": 3.0}},
                            "next_1_hours": {"summary": {"symbol_code": "clearsky_day"}},
                        },
                    }
                ]
            }
        }
        ws_clear = WeatherStations(opener=lambda _u, _t: json.dumps(payload_clear).encode("utf-8"))
        obs_clear = ws_clear._fetch_live_metno(59.9, 10.7, "METNO-OSLO")
        self.assertEqual(obs_clear["cloudCover"], "CLR")
        self.assertEqual(obs_clear["condition"], "Clear")

    def test_dwd_csv_malformed_date_does_not_crash(self):
        from shadojus_weather_stations.client import parse_dwd_poi_csv

        obs = parse_dwd_poi_csv("Datum;Zeit;temperature\n32.01.26;12:00;4,5")
        self.assertEqual(obs["temperatureC"], 4.5)
        self.assertTrue(obs["observedAt"].endswith("Z"))


if __name__ == "__main__":
    unittest.main()
