"""Weather stations client (stdlib only)."""
from __future__ import annotations

import json
import math
import os
import re
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

EARTH_RADIUS_KM = 6371.0088
USER_AGENT = "Shadojus-OpenWeatherStations/1.0 (+https://github.com/Shadojus/open-weather-stations)"
ALLOWED_HOSTS = (
    "aviationweather.gov",
    "opendata.dwd.de",
    "dataset.api.hub.geosphere.at",
    "api.met.no",
    "data.geo.admin.ch",
)
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
METAR_URL = "https://aviationweather.gov/api/data/metar"
DWD_POI_BASE_URL = "https://opendata.dwd.de/weather/weather_reports/poi"
GEOSPHERE_TAWES_URL = "https://dataset.api.hub.geosphere.at/v1/station/current/tawes-v1-10min"
METNO_FORECAST_URL = "https://api.met.no/weatherapi/locationforecast/2.0/compact"

GEOSPHERE_WMO_TO_TAWES = {
    "11146": "11343",
}

WX_MAP = {
    "-RA": "Light Rain",
    "RA": "Rain",
    "+RA": "Heavy Rain",
    "-DZ": "Light Drizzle",
    "DZ": "Drizzle",
    "+DZ": "Heavy Drizzle",
    "-SN": "Light Snow",
    "SN": "Snow",
    "+SN": "Heavy Snow",
    "-SHRA": "Light Rain Showers",
    "SHRA": "Rain Showers",
    "+SHRA": "Heavy Rain Showers",
    "-SHSN": "Snow Showers",
    "SHSN": "Snow Showers",
    "TS": "Thunderstorm",
    "TSRA": "Thunderstorm with Rain",
    "+TSRA": "Heavy Thunderstorm",
    "-TSRA": "Light Thunderstorm",
    "FG": "Fog",
    "FZFG": "Freezing Fog",
    "MIFG": "Shallow Fog",
    "BR": "Mist",
    "HZ": "Haze",
    "FU": "Smoke",
    "DU": "Widespread Dust",
    "SA": "Sand",
    "SQ": "Squalls",
    "GR": "Hail",
    "FZRA": "Freezing Rain",
    "-FZRA": "Light Freezing Rain",
}

CLOUD_RANK = {
    "CLR": 1,
    "SKC": 1,
    "NSC": 1,
    "NCD": 1,
    "CAVOK": 1,
    "FEW": 2,
    "SCT": 3,
    "BKN": 4,
    "OVC": 5,
    "VV": 6,
}

CLOUD_CONDITION = {
    "CAVOK": "Clear",
    "CLR": "Clear",
    "SKC": "Clear",
    "NSC": "Clear",
    "NCD": "Clear",
    "FEW": "Fair",
    "SCT": "Partly Cloudy",
    "BKN": "Mostly Cloudy",
    "OVC": "Overcast",
    "VV": "Obscured Sky",
}

DWD_PRESENT_WEATHER = {
    1: "Clear",
    2: "Fair",
    3: "Partly Cloudy",
    4: "Overcast",
    5: "Fog",
    6: "Freezing Fog",
    7: "Light Rain",
    8: "Rain",
    9: "Heavy Rain",
    10: "Freezing Rain",
    11: "Heavy Freezing Rain",
    12: "Sleet",
    13: "Heavy Sleet",
    14: "Light Snow",
    15: "Snow",
    16: "Heavy Snow",
    17: "Ice Pellets",
    18: "Rain Showers",
    19: "Heavy Rain Showers",
    20: "Sleet Showers",
    21: "Heavy Sleet Showers",
    22: "Snow Showers",
    23: "Heavy Snow Showers",
    24: "Hail Showers",
    25: "Heavy Hail Showers",
    26: "Thunderstorm",
    27: "Heavy Thunderstorm",
    28: "Severe Thunderstorm",
    29: "Thunderstorm with Hail",
    30: "Heavy Thunderstorm with Hail",
    31: "Squalls",
}


def haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_KM * math.asin(min(1.0, math.sqrt(a)))


def calc_relative_humidity(temp_c: Optional[float], dewp_c: Optional[float]) -> Optional[int]:
    if temp_c is None or dewp_c is None or not math.isfinite(temp_c) or not math.isfinite(dewp_c):
        return None
    a = 17.625
    b = 243.04
    es = math.exp((a * temp_c) / (b + temp_c))
    e = math.exp((a * dewp_c) / (b + dewp_c))
    return max(1, min(100, int(round((e / es) * 100.0))))


def _calc_dewpoint_c(temp_c: Optional[float], rh_pct: Optional[float]) -> Optional[float]:
    if temp_c is None or rh_pct is None or rh_pct <= 0:
        return None
    rh = max(1.0, min(100.0, rh_pct))
    a = 17.625
    b = 243.04
    gamma = math.log(rh / 100.0) + (a * temp_c) / (b + temp_c)
    return round((b * gamma) / (a - gamma), 1)


def parse_metar_visibility_m(raw_vis: Any, raw_metar: Optional[str] = None) -> Optional[int]:
    if raw_vis is not None and not isinstance(raw_vis, bool):
        if isinstance(raw_vis, (int, float)) and math.isfinite(raw_vis):
            val = float(raw_vis)
            return int(round(val * 1609.34)) if val <= 50 else int(round(val))
        s = str(raw_vis).strip().upper()
        if s:
            is_miles = False
            if s.endswith("SM"):
                is_miles = True
                s = s[:-2].strip()
            if s.startswith("P") or s.startswith("M"):
                is_miles = True
                s = s[1:].strip()
            if s.endswith("+"):
                is_miles = True
                s = s[:-1].strip()
            mixed = re.match(r"^(\d+)\s+(\d+)/(\d+)$", s)
            if mixed:
                den = float(mixed.group(3))
                if den > 0:
                    miles = float(mixed.group(1)) + float(mixed.group(2)) / den
                    return int(round(miles * 1609.34))
            frac = re.match(r"^(\d+)/(\d+)$", s)
            if frac:
                den = float(frac.group(2))
                if den > 0:
                    miles = float(frac.group(1)) / den
                    return int(round(miles * 1609.34))
            try:
                num = float(s)
                if math.isfinite(num):
                    if is_miles or num <= 50:
                        return int(round(num * 1609.34))
                    return int(round(num))
            except ValueError:
                pass

    if raw_metar:
        tokens = raw_metar.split("RMK")[0].split()
        for tok in tokens:
            if tok == "CAVOK":
                return 9999
            m_sm = re.match(r"^P?(\d+(?:\.\d+)?)SM$", tok)
            if m_sm:
                return int(round(float(m_sm.group(1)) * 1609.34))
            if re.match(r"^\d{4}$", tok):
                return int(tok)
    return None


def _parse_localized_num(raw: Any) -> Optional[float]:
    if raw is None or isinstance(raw, bool):
        return None
    s = str(raw).strip()
    if not s or s in ("---", "-") or s.lower() == "nan":
        return None
    try:
        val = float(s.replace(",", "."))
        return val if math.isfinite(val) else None
    except ValueError:
        return None


METNO_SYMBOL_MAP = {
    "clearsky": "Clear",
    "fair": "Fair",
    "partlycloudy": "Partly Cloudy",
    "cloudy": "Overcast",
    "fog": "Fog",
    "lightrain": "Light Rain",
    "rain": "Rain",
    "heavyrain": "Heavy Rain",
    "lightrainshowers": "Light Rain Showers",
    "rainshowers": "Rain Showers",
    "heavyrainshowers": "Heavy Rain Showers",
    "lightsleet": "Light Sleet",
    "sleet": "Sleet",
    "heavysleet": "Heavy Sleet",
    "lightsnow": "Light Snow",
    "snow": "Snow",
    "heavysnow": "Heavy Snow",
    "lightsnowshowers": "Light Snow Showers",
    "snowshowers": "Snow Showers",
    "heavysnowshowers": "Heavy Snow Showers",
    "rainandthunder": "Thunderstorm with Rain",
    "snowandthunder": "Thunderstorm with Snow",
}


def _map_cloud_pct(pct: Optional[float]) -> str:
    if pct is None or not math.isfinite(pct):
        return "SCT"
    if pct <= 5:
        return "CLR"
    if pct <= 25:
        return "FEW"
    if pct <= 55:
        return "SCT"
    if pct <= 87:
        return "BKN"
    return "OVC"


def _map_cloud_pct_or_octas(val: Optional[float]) -> str:
    if val is None or not math.isfinite(val):
        return "SCT"
    pct = (val / 8.0) * 100.0 if val <= 8 else val
    return _map_cloud_pct(pct)


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _iso_utc(value: Any) -> str:
    """Normalize an upstream timestamp (UTC unless it carries an offset). Unparseable input becomes now."""
    m = re.match(
        r"^\s*(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(:\d{2})?(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?\s*\Z",
        str(value)[:64],
        flags=re.IGNORECASE | re.ASCII,
    )
    if not m:
        return _now_iso()
    offset = (m.group(4) or "Z").upper()
    offset = "+00:00" if offset == "Z" else offset if ":" in offset else offset[:3] + ":" + offset[3:]
    try:
        dt = datetime.fromisoformat(f"{m.group(1)}T{m.group(2) or '00:00'}{m.group(3) or ':00'}{offset}")
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (ValueError, OverflowError):
        return _now_iso()


def _parse_dwd_datetime(date_str: str, time_str: str) -> str:
    dm = re.match(r"^(\d{2})\.(\d{2})\.(\d{2,4})$", (date_str or "").strip())
    tm = re.match(r"^(\d{2}):(\d{2})", (time_str or "").strip())
    if not dm:
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    day = int(dm.group(1))
    month = int(dm.group(2))
    year = int(dm.group(3))
    if year < 100:
        year += 2000
    hour = int(tm.group(1)) if tm else 0
    minute = int(tm.group(2)) if tm else 0
    try:
        return datetime(year, month, day, hour, minute, 0, tzinfo=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return _now_iso()


def parse_dwd_poi_csv(
    csv_text: str,
    station_id: Optional[str] = None,
    source: Optional[str] = None,
) -> Dict[str, Any]:
    lines = [ln.strip() for ln in (csv_text or "").splitlines() if ln.strip()]
    if len(lines) < 2:
        raise ValueError("CSV payload must contain at least a header row and one data row")

    delim = ";" if ";" in lines[0] else ","
    headers = [re.sub(r"\s+", " ", h.strip().strip('"').lower()) for h in lines[0].split(delim)]

    inferred_wmo: Optional[str] = None
    units_row: Optional[List[str]] = None
    data_start = 1
    while data_start < len(lines):
        probe = [c.strip().strip('"') for c in lines[data_start].split(delim)]
        first = probe[0] if probe else ""
        if re.match(r"^\d{2}\.\d{2}\.\d{2,4}$", first) or re.match(r"^\d{4}-\d{2}-\d{2}", first):
            break
        if inferred_wmo is None and re.match(r"^\d{5}$", first):
            inferred_wmo = first
        if len(probe) > 1 and probe[1].lower() == "unit":
            units_row = [u.lower() for u in probe]
        data_start += 1

    if data_start >= len(lines):
        raise ValueError("No valid observation data rows found in CSV")

    def idx_of(*candidates: str) -> int:
        for name in candidates:
            norm = re.sub(r"\s+", " ", name.lower())
            if norm in headers:
                return headers.index(norm)
        return -1

    def first_num(cols: List[str], *candidates: str) -> Tuple[Optional[float], int, Optional[str]]:
        for name in candidates:
            norm = re.sub(r"\s+", " ", name.lower())
            if norm in headers:
                idx = headers.index(norm)
                if idx < len(cols):
                    v = _parse_localized_num(cols[idx])
                    if v is not None:
                        return v, idx, norm
        return None, -1, None

    parsed_rows: List[Tuple[str, Dict[str, Any]]] = []
    for raw_line in lines[data_start:]:
        cols = [c.strip().strip('"') for c in raw_line.split(delim)]
        if len(cols) < 3:
            continue

        i_date = idx_of("date", "datum", "surface observations")
        i_time = idx_of("time", "zeit", "utc", "parameter description")
        i_iso = idx_of("timestamp", "observed_at")

        if i_iso != -1 and i_iso < len(cols) and cols[i_iso]:
            observed_at = _iso_utc(cols[i_iso])
        elif i_time != -1 and i_time < len(cols) and re.match(r"^\d{4}-\d{2}-\d{2}", cols[i_time]):
            observed_at = _iso_utc(cols[i_time])
        elif i_date != -1 and i_date < len(cols):
            observed_at = _parse_dwd_datetime(cols[i_date], cols[i_time] if i_time != -1 and i_time < len(cols) else "00:00")
        elif re.match(r"^\d{4}-\d{2}-\d{2}", cols[0]):
            observed_at = _iso_utc(cols[0])
        else:
            observed_at = _parse_dwd_datetime(cols[0], cols[1])

        i_station = idx_of("station", "station_id", "stations_id", "wmo_id")
        row_sid = (
            station_id
            or (_clean_text(cols[i_station], 64) if i_station != -1 and i_station < len(cols) and cols[i_station] else None)
            or (f"DWD-{inferred_wmo}" if inferred_wmo else "UNKNOWN")
        )
        is_gsa = idx_of("tl") != -1 or source == "geosphere-austria"
        row_source = source or ("geosphere-austria" if is_gsa else "dwd-cdc-poi")

        temp_c, _, _ = first_num(
            cols,
            "dry_bulb_temperature_at_2_meter_above_ground",
            "temperature_at_2_meter_above_ground",
            "temperature_air_mean_200",
            "temperature_air_200",
            "tl",
            "tre200s0",
            "temp",
            "temperature",
        )
        dewp_c, _, _ = first_num(
            cols,
            "dew_point_temperature_at_2_meter_above_ground",
            "dew_point_temperature_200",
            "tp",
            "tde200s0",
            "dewpoint",
            "dewp",
        )
        raw_rh, _, _ = first_num(cols, "relative_humidity", "rf", "ure200s0", "humidity")
        pressure_hpa, _, _ = first_num(
            cols,
            "pressure_reduced_to_mean_sea_level",
            "pressure_air_sea_level",
            "pressure_air_site",
            "pred",
            "p",
            "prestas0",
            "pressure",
        )

        wdir, _, _ = first_num(
            cols,
            "mean_wind_direction_during_last_10 min_at_10_meters_above_ground",
            "mean_wind_direction_during_last_10_min_at_10_meters_above_ground",
            "wind_direction",
            "dd",
            "dkl010z0",
            "wdir",
        )
        dwd_wspd, _, _ = first_num(
            cols,
            "mean_wind_speed_during last_10_min_at_10_meters_above_ground",
            "mean_wind_speed_during_last_10_min_at_10_meters_above_ground",
            "maximum_wind_speed_as_10_minutes_mean_during_last_hour",
            "wind_speed",
            "fkl010z0_kmh",
        )
        ms_wspd, _, _ = first_num(cols, "ff", "wind_speed_ms", "fkl010z0")
        wind_kmh: Optional[float] = None
        if dwd_wspd is not None:
            wind_kmh = dwd_wspd
        elif ms_wspd is not None:
            wind_kmh = round(ms_wspd * 3.6, 1)

        dwd_gust, _, _ = first_num(
            cols,
            "maximum_wind_speed_last_hour",
            "maximum_wind_speed_during_last_6_hours",
            "maximum_wind_speed",
            "wind_gust",
        )
        ms_gust, _, _ = first_num(cols, "ffx", "fkl010z1")
        gust_kmh: Optional[float] = None
        if dwd_gust is not None:
            gust_kmh = dwd_gust
        elif ms_gust is not None:
            gust_kmh = round(ms_gust * 3.6, 1)

        wind_kt = round(wind_kmh / 1.852, 1) if wind_kmh is not None else None

        vis_val, vis_idx, vis_hdr = first_num(cols, "horizontal_visibility", "visibility", "visibility_m")
        vis_m: Optional[int] = None
        if vis_val is not None:
            unit_s = units_row[vis_idx] if units_row and 0 <= vis_idx < len(units_row) else ""
            if vis_hdr == "visibility_m" or unit_s == "m":
                vis_m = int(round(vis_val))
            elif vis_hdr == "horizontal_visibility" or unit_s == "km" or vis_val <= 200:
                vis_m = int(round(vis_val * 1000.0))
            else:
                vis_m = int(round(vis_val))

        raw_cloud, _, _ = first_num(cols, "cloud_cover_total", "cloud_cover")
        cloud_cover = _map_cloud_pct_or_octas(raw_cloud)
        pw_val, _, _ = first_num(cols, "present_weather")
        wx_cond = DWD_PRESENT_WEATHER.get(int(pw_val)) if pw_val is not None else None
        rh_pct = int(round(raw_rh)) if raw_rh is not None else calc_relative_humidity(temp_c, dewp_c)

        obs = {
            "stationId": str(row_sid),
            "observedAt": observed_at,
            "source": row_source,
            "isLive": True,
            "fallback": False,
            "temperatureC": temp_c,
            "dewpointC": dewp_c,
            "humidityPct": rh_pct,
            "pressureHpa": pressure_hpa,
            "windDirectionDeg": int(round(wdir)) if wdir is not None else None,
            "windSpeedKt": wind_kt,
            "windSpeedKmh": wind_kmh,
            "windGustKmh": gust_kmh,
            "visibilityM": vis_m,
            "cloudCover": cloud_cover,
            "condition": wx_cond or CLOUD_CONDITION.get(cloud_cover, "Fair"),
            "rawMetar": None,
        }
        parsed_rows.append((observed_at, obs))

    if not parsed_rows:
        raise ValueError("Could not parse any valid weather rows from CSV")
    parsed_rows.sort(key=lambda item: item[0], reverse=True)
    return parsed_rows[0][1]


def _check_url(url: str) -> None:
    p = urllib.parse.urlparse(url)
    if (
        p.scheme != "https"
        or (p.hostname or "").lower() not in ALLOWED_HOSTS
        or p.port is not None
        or p.username is not None
        or p.password is not None
    ):
        raise ValueError("host not allowed: %s" % url)


def _origin(url: str) -> Tuple[str, str, Optional[int]]:
    p = urllib.parse.urlparse(url)
    return p.scheme, (p.hostname or "").lower(), p.port


class _GuardedRedirects(urllib.request.HTTPRedirectHandler):
    """Upstream feeds may only redirect inside the allowlist, a custom base_url only to itself."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        if _origin(newurl) != _origin(req.full_url):
            _check_url(req.full_url)
            _check_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _clean_text(value: Any, max_length: int = 512) -> str:
    """Strip control characters from upstream free text and cap its length."""
    text = re.sub(r"[^\x20-\x7E]+", " ", str(value)[: max_length * 4])
    return re.sub(r" {2,}", " ", text).strip()[:max_length]


def _default_opener(url: str, timeout: float) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json, text/plain, text/csv;q=0.9, */*;q=0.5",
        },
    )
    opener = urllib.request.build_opener(_GuardedRedirects())
    # The socket timeout only covers a single read, so a slowly dripping body needs its own deadline.
    deadline = time.monotonic() + timeout
    data = bytearray()
    with opener.open(req, timeout=timeout) as r:
        while True:
            chunk = r.read1(65536)
            if not chunk:
                return bytes(data)
            data += chunk
            if len(data) > MAX_RESPONSE_BYTES:
                raise ValueError("upstream response exceeds the size limit")
            if time.monotonic() > deadline:
                raise TimeoutError("upstream response exceeds the time limit")


def _num(v: Any) -> Optional[float]:
    if isinstance(v, bool) or v is None:
        return None
    try:
        val = float(v)
        return val if math.isfinite(val) else None
    except (TypeError, ValueError):
        return None


def _extract_metar_clouds_and_wx(m: Dict[str, Any], raw_ob: Optional[str]) -> Tuple[str, str]:
    cloud_cover: Optional[str] = None
    clouds_list = m.get("clouds")
    if isinstance(clouds_list, list):
        for layer in clouds_list:
            if isinstance(layer, dict):
                cov = str(layer.get("cover") or "").upper()
                if cov and CLOUD_RANK.get(cov, 0) > CLOUD_RANK.get(cloud_cover or "", 0):
                    cloud_cover = cov
    if not cloud_cover and isinstance(m.get("cover"), str) and m["cover"].strip():
        cloud_cover = _clean_text(m["cover"], 16).upper()
    wx_cond: Optional[str] = None
    wx_str = m.get("wxString")
    if isinstance(wx_str, str) and wx_str.strip():
        wx_clean = _clean_text(wx_str, 64)
        if wx_clean:
            wx_cond = WX_MAP.get(wx_clean.split()[0], wx_clean)

    if raw_ob:
        main_tokens = raw_ob.split("RMK")[0].split()
        for tok in main_tokens:
            if tok == "CAVOK" and not cloud_cover:
                cloud_cover = "CAVOK"
            cm = re.match(r"^(FEW|SCT|BKN|OVC|CLR|SKC|NSC|NCD|VV)(?:\d{3}|///)?(?:CB|TCU)?$", tok)
            if cm:
                code = cm.group(1)
                if CLOUD_RANK.get(code, 0) > CLOUD_RANK.get(cloud_cover or "", 0):
                    cloud_cover = code
            if not wx_cond and tok in WX_MAP:
                wx_cond = WX_MAP[tok]

    final_cloud = cloud_cover or "CLR"
    final_cond = wx_cond or CLOUD_CONDITION.get(final_cloud, "Fair")
    return final_cloud, final_cond


class WeatherStations:
    def __init__(
        self,
        seed_path: Optional[str] = None,
        base_url: Optional[str] = None,
        timeout: float = 15.0,
        opener: Optional[Callable[..., Any]] = None,
        sources_path: Optional[str] = None,
    ) -> None:
        pkg_data = os.path.join(os.path.dirname(__file__), "data")
        self.seed_path = seed_path or os.path.join(pkg_data, "seed.json")
        self.sources_path = sources_path or os.path.join(pkg_data, "SOURCES.json")
        self.base_url = base_url.rstrip("/") if base_url else None
        self.timeout = timeout
        self.opener = opener
        self._stations: Optional[List[Dict[str, Any]]] = None
        self._sources: Optional[List[Dict[str, Any]]] = None

    # -- data --
    def stations(self) -> List[Dict[str, Any]]:
        if self.base_url:
            return self._rest("/v1/stations")["stations"]
        if self._stations is None:
            with open(self.seed_path, "r", encoding="utf-8") as f:
                self._stations = json.load(f)["stations"]
        return list(self._stations)

    def sources(self) -> List[Dict[str, Any]]:
        if self.base_url:
            return self._rest("/v1/sources")["sources"]
        if self._sources is None:
            if os.path.exists(self.sources_path):
                with open(self.sources_path, "r", encoding="utf-8") as f:
                    self._sources = json.load(f).get("sources", [])
            else:
                self._sources = [{"id": "aviationweather-metar"}, {"id": "dwd-cdc-poi"}]
        return list(self._sources)

    def _fetch(self, url: str) -> bytes:
        if self.opener is not None:
            data = self.opener(url, self.timeout)
        else:
            data = _default_opener(url, self.timeout)
        return data.encode("utf-8") if isinstance(data, str) else data

    def _rest(self, path: str, params: Optional[Dict[str, Any]] = None) -> Any:
        assert self.base_url is not None
        url = self.base_url + path
        if params:
            url += "?" + urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
        return json.loads(self._fetch(url).decode("utf-8"))

    # -- queries --
    def get(self, id: str) -> Optional[Dict[str, Any]]:
        if self.base_url:
            try:
                return self._rest("/v1/stations/" + urllib.parse.quote(str(id), safe=""))
            except Exception:
                return None
        q = str(id or "").strip().lower()
        if not q:
            return None
        stripped = re.sub(r"^(dwd|gsa|metno|msw|ghcn)-", "", q)
        alias_wmo = "11146" if stripped == "11343" else None
        for s in self.stations():
            for k in ("stationId", "icaoId", "wmoId"):
                val = str(s.get(k) or "").lower()
                if val and (val == q or (stripped != q and val == stripped) or (alias_wmo and k == "wmoId" and val == alias_wmo)):
                    return dict(s)
        return None

    def near(
        self,
        lat: float,
        lng: float,
        radius_km: float = 100,
        limit: int = 20,
        country: Optional[str] = None,
        network: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        lat, lng = float(lat), float(lng)
        if not math.isfinite(lat) or not (-90 <= lat <= 90):
            raise ValueError("lat must be within [-90, 90]")
        if not math.isfinite(lng) or not (-180 <= lng <= 180):
            raise ValueError("lng must be within [-180, 180]")
        if self.base_url:
            r = self._rest(
                "/v1/stations/near",
                {"lat": lat, "lng": lng, "radiusKm": radius_km, "limit": limit, "country": country, "network": network},
            )
            return r["stations"]
        out = []
        for s in self.stations():
            if country and str(s.get("country", "")).lower() != country.lower():
                continue
            if network and str(s.get("network", "")).lower() != network.lower():
                continue
            d = round(haversine_km(lat, lng, s["lat"], s["lng"]), 2)
            if d <= radius_km:
                e = dict(s)
                e["distanceKm"] = d
                out.append(e)
        out.sort(key=lambda s: (s["distanceKm"], s["stationId"]))
        return out[: max(0, int(limit))]

    def search(
        self,
        query: str = "",
        country: Optional[str] = None,
        network: Optional[str] = None,
        limit: int = 25,
    ) -> List[Dict[str, Any]]:
        if self.base_url:
            return self._rest(
                "/v1/stations",
                {"q": query, "country": country, "network": network, "limit": limit},
            )["stations"]
        q = (query or "").strip().lower()
        tokens = q.split()
        scored = []
        for s in self.stations():
            if country and str(s.get("country", "")).lower() != country.lower():
                continue
            if network and str(s.get("network", "")).lower() != network.lower():
                continue
            sid = str(s.get("stationId") or "").lower()
            icao = str(s.get("icaoId") or "").lower()
            wmo = str(s.get("wmoId") or "").lower()
            name = str(s.get("name") or "").lower()
            net = str(s.get("network") or "").lower()
            if not q:
                score = 1
            elif q in (sid, icao, wmo):
                score = 100
            elif sid.startswith(q) or icao.startswith(q):
                score = 85
            elif name.startswith(q):
                score = 75
            elif q in name:
                score = 60
            else:
                hay = " ".join([sid, icao, wmo, name, str(s.get("country") or "").lower(), net])
                score = 40 if all(t in hay for t in tokens) else 0
            if score:
                scored.append((score, s))
        scored.sort(key=lambda t: (-t[0], t[1]["stationId"]))
        return [dict(s) for _, s in scored[: max(0, int(limit))]]

    def _fetch_live_metar(self, icao_id: str, station_id: str) -> Dict[str, Any]:
        url = METAR_URL + "?" + urllib.parse.urlencode({"ids": icao_id, "format": "json"})
        _check_url(url)
        data = json.loads(self._fetch(url).decode("utf-8"))
        if not isinstance(data, list) or not data:
            raise ValueError("empty METAR response")
        m = data[0]
        temp_c = _num(m.get("temp"))
        dewp_c = _num(m.get("dewp"))
        kt = _num(m.get("wspd"))
        gst = _num(m.get("wgst"))
        alt = _num(m.get("altim"))
        slp = _num(m.get("slp"))
        pressure_hpa: Optional[float] = None
        if alt is not None:
            pressure_hpa = round(alt * 33.8638866667, 1) if alt < 60 else round(alt, 1)
        elif slp is not None:
            pressure_hpa = round(slp, 1)

        ot = m.get("obsTime")
        if isinstance(ot, (int, float)):
            observed_at = datetime.fromtimestamp(ot, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        elif isinstance(m.get("reportTime"), str) and m["reportTime"].strip():
            observed_at = _iso_utc(m["reportTime"])
        else:
            observed_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        raw_ob = _clean_text(m["rawOb"], 1024) or None if isinstance(m.get("rawOb"), str) else None
        wdir_raw = m.get("wdir")
        wdir = None if wdir_raw == "VRB" else _num(wdir_raw)
        cloud_cover, condition = _extract_metar_clouds_and_wx(m, raw_ob)

        return {
            "stationId": station_id,
            "observedAt": observed_at,
            "source": "aviationweather-metar",
            "isLive": True,
            "fallback": False,
            "temperatureC": temp_c,
            "dewpointC": dewp_c,
            "humidityPct": calc_relative_humidity(temp_c, dewp_c),
            "pressureHpa": pressure_hpa,
            "windDirectionDeg": int(round(wdir)) if wdir is not None else None,
            "windSpeedKt": kt,
            "windSpeedKmh": round(kt * 1.852, 1) if kt is not None else None,
            "windGustKmh": round(gst * 1.852, 1) if gst is not None else None,
            "visibilityM": parse_metar_visibility_m(m.get("visib"), raw_ob),
            "cloudCover": cloud_cover,
            "condition": condition,
            "rawMetar": raw_ob,
        }

    def _fetch_live_dwd(self, wmo_id: str, station_id: str) -> Dict[str, Any]:
        clean_wmo = str(wmo_id).strip()
        if not re.match(r"^[0-9A-Z]{4,6}\Z", clean_wmo):
            raise ValueError("invalid DWD station id")
        url = f"{DWD_POI_BASE_URL}/{clean_wmo}-BEOB.csv"
        _check_url(url)
        raw_bytes = self._fetch(url)
        try:
            csv_text = raw_bytes.decode("utf-8")
        except UnicodeDecodeError:
            csv_text = raw_bytes.decode("latin-1")
        return parse_dwd_poi_csv(csv_text, station_id=station_id, source="dwd-cdc-poi")

    def _fetch_live_geosphere(self, wmo_or_tawes_id: str, station_id: str) -> Dict[str, Any]:
        raw_clean = re.sub(r"^GSA-", "", str(wmo_or_tawes_id).strip(), flags=re.IGNORECASE)
        tawes_id = GEOSPHERE_WMO_TO_TAWES.get(raw_clean, raw_clean)
        url = (
            GEOSPHERE_TAWES_URL
            + "?"
            + urllib.parse.urlencode(
                {"parameters": "TL,TP,RF,P,PRED,DD,FF,FFX", "station_ids": tawes_id, "output_format": "csv"}
            )
        )
        _check_url(url)
        csv_text = self._fetch(url).decode("utf-8", errors="replace")
        return parse_dwd_poi_csv(csv_text, station_id=station_id, source="geosphere-austria")

    def _fetch_live_metno(self, lat: float, lng: float, station_id: str, elevation_m: Optional[float] = None) -> Dict[str, Any]:
        params: Dict[str, Any] = {"lat": f"{float(lat):.4f}", "lon": f"{float(lng):.4f}"}
        if elevation_m is not None:
            params["altitude"] = int(round(elevation_m))
        url = METNO_FORECAST_URL + "?" + urllib.parse.urlencode(params)
        _check_url(url)
        payload = json.loads(self._fetch(url).decode("utf-8"))
        series = (payload.get("properties") or {}).get("timeseries") or []
        if not series:
            raise ValueError("empty MET Norway timeseries")
        entry = series[0]
        details = ((entry.get("data") or {}).get("instant") or {}).get("details") or {}
        temp_c = _num(details.get("air_temperature"))
        raw_rh = _num(details.get("relative_humidity"))
        dewp_c = _num(details.get("dew_point_temperature"))
        if dewp_c is None:
            dewp_c = _calc_dewpoint_c(temp_c, raw_rh)
        rh_pct = int(round(raw_rh)) if raw_rh is not None else calc_relative_humidity(temp_c, dewp_c)
        pres = _num(details.get("air_pressure_at_sea_level"))
        wdir = _num(details.get("wind_from_direction"))
        wms = _num(details.get("wind_speed"))
        gms = _num(details.get("wind_speed_of_gust"))
        cloud_cover = _map_cloud_pct(_num(details.get("cloud_area_fraction")))
        sym = (
            (((entry.get("data") or {}).get("next_1_hours") or {}).get("summary") or {}).get("symbol_code")
            or (((entry.get("data") or {}).get("next_6_hours") or {}).get("summary") or {}).get("symbol_code")
            or (((entry.get("data") or {}).get("next_12_hours") or {}).get("summary") or {}).get("symbol_code")
        )
        cond = CLOUD_CONDITION.get(cloud_cover, "Fair")
        if isinstance(sym, str) and sym.strip():
            base_sym = re.sub(r"_(day|night|polartwilight)$", "", _clean_text(sym, 64).lower())
            cond = METNO_SYMBOL_MAP.get(base_sym) or base_sym.replace("_", " ").title()
        return {
            "stationId": station_id,
            "observedAt": _iso_utc(entry.get("time")),
            "source": "met-norway",
            "isLive": True,
            "fallback": False,
            "temperatureC": temp_c,
            "dewpointC": dewp_c,
            "humidityPct": rh_pct,
            "pressureHpa": round(pres, 1) if pres is not None else None,
            "windDirectionDeg": int(round(wdir)) if wdir is not None else None,
            "windSpeedKt": round(wms * 1.94384, 1) if wms is not None else None,
            "windSpeedKmh": round(wms * 3.6, 1) if wms is not None else None,
            "windGustKmh": round(gms * 3.6, 1) if gms is not None else None,
            "visibilityM": None,
            "cloudCover": cloud_cover,
            "condition": cond,
            "rawMetar": None,
        }

    def latest(self, id: str, live: bool = False) -> Optional[Dict[str, Any]]:
        if self.base_url:
            try:
                return self._rest(
                    "/v1/stations/%s/latest" % urllib.parse.quote(str(id), safe=""),
                    {"live": 1 if live else None},
                )
            except Exception:
                return None
        s = self.get(id)
        if s is None:
            cand = str(id or "").strip().upper()
            if live and re.match(r"^[A-Z0-9]{4}$", cand):
                try:
                    return self._fetch_live_metar(cand, cand)
                except Exception:
                    return None
            return None
        base = dict(s.get("sampleObservation") or {})
        base["stationId"] = s["stationId"]
        base["isLive"] = False
        base["fallback"] = False
        if not live:
            return base
        try:
            net = s.get("network")
            if net == "met-norway":
                return self._fetch_live_metno(s["lat"], s["lng"], s["stationId"], _num(s.get("elevationM")))
            if s.get("icaoId"):
                return self._fetch_live_metar(s["icaoId"], s["stationId"])
            if net == "dwd-cdc-poi" and s.get("wmoId"):
                return self._fetch_live_dwd(s["wmoId"], s["stationId"])
            if net == "geosphere-austria" and (s.get("wmoId") or s.get("stationId")):
                return self._fetch_live_geosphere(s.get("wmoId") or s["stationId"], s["stationId"])
            raise ValueError("No live telemetry feed configured for network %s" % net)
        except Exception as e:  # noqa: BLE001
            base["fallback"] = True
            base["fallbackReason"] = str(e) or e.__class__.__name__
            return base
