"""Command line interface."""
from __future__ import annotations

import argparse
import json
import sys
from typing import Any, Dict, List, Optional

from .client import WeatherStations


def _table(rows: List[Dict[str, Any]]) -> str:
    cols = ["stationId", "name", "country", "network", "distanceKm"]
    cols = [c for c in cols if any(c in r for r in rows)]
    data = [[str(r.get(c, "")) for c in cols] for r in rows]
    w = [max([len(c)] + [len(d[i]) for d in data]) for i, c in enumerate(cols)]
    lines = ["  ".join(c.ljust(w[i]) for i, c in enumerate(cols))]
    lines += ["  ".join(v.ljust(w[i]) for i, v in enumerate(d)) for d in data]
    return "\n".join(lines)


def _kv(d: Dict[str, Any]) -> str:
    return "\n".join("%s: %s" % (k, v) for k, v in d.items() if not isinstance(v, dict))


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="shadojus-weather-stations")
    p.add_argument("--json", action="store_true", help="output JSON")
    sub = p.add_subparsers(dest="cmd", required=True)
    n = sub.add_parser("near")
    n.add_argument("lat", type=float)
    n.add_argument("lng", type=float)
    n.add_argument("--radius", type=float, default=100)
    n.add_argument("--limit", type=int, default=20)
    n.add_argument("--country")
    n.add_argument("--network")
    s = sub.add_parser("station")
    s.add_argument("id")
    q = sub.add_parser("search")
    q.add_argument("query")
    q.add_argument("--limit", type=int, default=25)
    l = sub.add_parser("latest")
    l.add_argument("id")
    l.add_argument("--live", action="store_true")
    return p


def main(argv: Optional[List[str]] = None) -> int:
    try:
        a = _parser().parse_args(argv)
    except SystemExit as e:
        return int(e.code or 0)
    ws = WeatherStations()
    try:
        if a.cmd == "near":
            res: Any = ws.near(a.lat, a.lng, a.radius, a.limit, a.country, a.network)
            text = _table(res) if res else "No stations found."
        elif a.cmd == "search":
            res = ws.search(a.query, limit=a.limit)
            text = _table(res) if res else "No stations found."
        elif a.cmd == "station":
            res = ws.get(a.id)
            if res is None:
                raise LookupError("station not found: %s" % a.id)
            text = _kv(res)
        else:
            res = ws.latest(a.id, live=a.live)
            if res is None:
                raise LookupError("station not found: %s" % a.id)
            text = _kv(res)
    except (LookupError, ValueError) as e:
        sys.stderr.write("error: %s\n" % e)
        return 1
    print(json.dumps(res, indent=2) if a.json else text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
