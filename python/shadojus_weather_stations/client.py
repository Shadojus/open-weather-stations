"""Weather stations client (stdlib only)."""
from __future__ import annotations

import json
import math
import os
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional

EARTH_RADIUS_KM = 6371.0088
ALLOWED_HOSTS = ("aviationweather.gov",)
METAR_URL = "https://aviationweather.gov/api/data/metar"


def haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_KM * math.asin(min(1.0, math.sqrt(a)))


def _check_url(url: str) -> None:
    p = urllib.parse.urlparse(url)
    if p.scheme != "https" or (p.hostname or "").lower() not in ALLOWED_HOSTS:
        raise ValueError("host not allowed: %s" % url)


def _default_opener(url: str, timeout: float) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "shadojus-weather-stations/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310
        return r.read()


def _num(v: Any) -> Optional[float]:
    if isinstance(v, bool) or v is None:
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


class WeatherStations:
    def __init__(self, seed_path: Optional[str] = None, base_url: Optional[str] = None,
                 timeout: float = 7.0, opener: Optional[Callable[..., Any]] = None) -> None:
        self.seed_path = seed_path or os.path.join(os.path.dirname(__file__), "data", "seed.json")
        self.base_url = base_url.rstrip("/") if base_url else None
        self.timeout = timeout
        self.opener = opener
        self._stations: Optional[List[Dict[str, Any]]] = None

    # -- data --
    def stations(self) -> List[Dict[str, Any]]:
        if self.base_url:
            return self._rest("/v1/stations")["stations"]
        if self._stations is None:
            with open(self.seed_path, "r", encoding="utf-8") as f:
                self._stations = json.load(f)["stations"]
        return list(self._stations)

    def sources(self) -> List[str]:
        return ["aviationweather-metar", "seed"]

    def _fetch(self, url: str) -> bytes:
        if self.opener is not None:
            data = self.opener(url, self.timeout)
        else:
            data = _default_opener(url, self.timeout)
        return data.encode("utf-8") if isinstance(data, str) else data

    def _rest(self, path: str, params: Optional[Dict[str, Any]] = None) -> Any:
        url = self.base_url + path
        if params:
            url += "?" + urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
        return json.loads(self._fetch(url).decode("utf-8"))

    # -- queries --
    def get(self, id: str) -> Optional[Dict[str, Any]]:
        if self.base_url:
            try:
                return self._rest("/v1/stations/" + urllib.parse.quote(str(id)))
            except Exception:
                return None
        q = str(id).strip().lower()
        for s in self.stations():
            for k in ("stationId", "icaoId", "wmoId"):
                if s.get(k) and str(s[k]).lower() == q:
                    return s
        return None

    def near(self, lat: float, lng: float, radius_km: float = 100, limit: int = 20,
             country: Optional[str] = None, network: Optional[str] = None) -> List[Dict[str, Any]]:
        lat, lng = float(lat), float(lng)
        if not (-90 <= lat <= 90):
            raise ValueError("lat must be within [-90, 90]")
        if not (-180 <= lng <= 180):
            raise ValueError("lng must be within [-180, 180]")
        if self.base_url:
            r = self._rest("/v1/stations/near", {"lat": lat, "lng": lng, "radiusKm": radius_km,
                                                 "limit": limit})
            return r["stations"]
        out = []
        for s in self.stations():
            if country and str(s.get("country", "")).lower() != country.lower():
                continue
            if network and s.get("network") != network:
                continue
            d = round(haversine_km(lat, lng, s["lat"], s["lng"]), 2)
            if d <= radius_km:
                e = dict(s)
                e["distanceKm"] = d
                out.append(e)
        out.sort(key=lambda s: (s["distanceKm"], s["stationId"]))
        return out[:max(0, int(limit))]

    def search(self, query: str = "", country: Optional[str] = None,
               network: Optional[str] = None, limit: int = 25) -> List[Dict[str, Any]]:
        if self.base_url:
            return self._rest("/v1/stations", {"q": query, "country": country,
                                               "network": network, "limit": limit})["stations"]
        q = (query or "").strip().lower()
        tokens = q.split()
        scored = []
        for s in self.stations():
            if country and str(s.get("country", "")).lower() != country.lower():
                continue
            if network and s.get("network") != network:
                continue
            sid = str(s.get("stationId") or "").lower()
            icao = str(s.get("icaoId") or "").lower()
            wmo = str(s.get("wmoId") or "").lower()
            name = str(s.get("name") or "").lower()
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
                hay = " ".join([sid, icao, wmo, name, str(s.get("country") or "").lower()])
                score = 40 if all(t in hay for t in tokens) else 0
            if score:
                scored.append((score, s))
        scored.sort(key=lambda t: (-t[0], t[1]["stationId"]))
        return [s for _, s in scored[:max(0, int(limit))]]

    def latest(self, id: str, live: bool = False) -> Optional[Dict[str, Any]]:
        if self.base_url:
            try:
                return self._rest("/v1/stations/%s/latest" % urllib.parse.quote(str(id)),
                                  {"live": 1 if live else None})
            except Exception:
                return None
        s = self.get(id)
        if s is None:
            return None
        base = dict(s.get("sampleObservation") or {})
        base["stationId"] = s["stationId"]
        base["isLive"] = False
        base["fallback"] = False
        if not live or not s.get("icaoId"):
            return base
        try:
            url = METAR_URL + "?" + urllib.parse.urlencode({"ids": s["icaoId"], "format": "json"})
            _check_url(url)
            data = json.loads(self._fetch(url).decode("utf-8"))
            if not isinstance(data, list) or not data:
                raise ValueError("empty METAR response")
            m = data[0]
            obs = dict(base)
            kt = _num(m.get("wspd"))
            gst = _num(m.get("wgst"))
            alt = _num(m.get("altim"))
            ot = m.get("obsTime")
            if isinstance(ot, (int, float)):
                ot = datetime.fromtimestamp(ot, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            obs.update({
                "observedAt": ot or base.get("observedAt"),
                "source": "aviationweather-metar",
                "isLive": True,
                "temperatureC": _num(m.get("temp")),
                "dewpointC": _num(m.get("dewp")),
                "pressureHpa": alt,
                "windDirectionDeg": _num(m.get("wdir")),
                "windSpeedKt": kt,
                "windSpeedKmh": round(kt * 1.852, 1) if kt is not None else None,
                "windGustKmh": round(gst * 1.852, 1) if gst is not None else None,
                "visibilityM": _num(m.get("visib")),
                "rawMetar": m.get("rawOb"),
                "fallback": False,
            })
            return obs
        except Exception as e:  # noqa: BLE001
            base["fallback"] = True
            base["fallbackReason"] = str(e) or e.__class__.__name__
            return base
