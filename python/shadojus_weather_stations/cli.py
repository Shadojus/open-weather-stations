"""Command line interface."""
from __future__ import annotations

import json
import re
import sys
from typing import Any, Dict, List, Optional, Tuple

from .client import WeatherStations

HELP = """usage: shadojus-weather-stations [--json] [--live] <command> [args]

commands:
  near <lat> <lng> | <lat>,<lng> [--radius KM] [--limit N] [--country CC] [--network ID] [--live]
  station <id> [--live]
  latest <id> [--live]
  search [query...] [--country CC] [--network ID] [--limit N]
  sources
"""

BOOLEAN_FLAGS = {"--json", "--live", "-h", "--help"}
VALUE_FLAGS = {"--radius", "--limit", "--country", "--network"}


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


def _is_numeric_arg(tok: str) -> bool:
    return bool(re.match(r"^-[0-9]+(?:\.[0-9]+)?(?:,-?[0-9]+(?:\.[0-9]+)?)?$", tok))


def _parse_argv(argv: List[str]) -> Tuple[Dict[str, Any], List[str]]:
    opts: Dict[str, Any] = {
        "json": False,
        "live": False,
        "help": False,
        "radius": 100.0,
        "limit": None,
        "country": None,
        "network": None,
    }
    pos: List[str] = []
    i = 0
    while i < len(argv):
        arg = str(argv[i])
        if arg == "--":
            pos.extend(str(x) for x in argv[i + 1 :])
            break
        if arg in ("-h", "--help"):
            opts["help"] = True
            i += 1
            continue
        if arg == "--json":
            opts["json"] = True
            i += 1
            continue
        if arg == "--live":
            opts["live"] = True
            i += 1
            continue
        if arg.startswith("--") and "=" in arg:
            flag, val = arg.split("=", 1)
            if flag in VALUE_FLAGS:
                key = flag[2:]
                opts[key] = val
                i += 1
                continue
            if flag in ("--json", "--live"):
                opts[flag[2:]] = val.lower() in ("1", "true", "yes")
                i += 1
                continue
            raise ValueError("unknown option: %s" % arg)
        if arg in VALUE_FLAGS:
            if i + 1 >= len(argv):
                raise ValueError("option %s requires a value" % arg)
            opts[arg[2:]] = str(argv[i + 1])
            i += 2
            continue
        if arg.startswith("-") and len(arg) > 1 and not _is_numeric_arg(arg):
            raise ValueError("unknown option: %s" % arg)
        pos.append(arg)
        i += 1
    return opts, pos


def _parse_coords(args: List[str]) -> Tuple[float, float]:
    if len(args) == 1 and "," in args[0]:
        parts = [p.strip() for p in args[0].split(",")]
        if len(parts) != 2 or not parts[0] or not parts[1]:
            raise ValueError("near requires <lat> <lng> or <lat>,<lng>")
        return float(parts[0]), float(parts[1])
    if len(args) == 2:
        return float(args[0].rstrip(",").strip()), float(args[1].strip())
    raise ValueError("near requires <lat> <lng> or <lat>,<lng>")


def main(argv: Optional[List[str]] = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    try:
        opts, pos = _parse_argv(raw_argv)
    except ValueError as e:
        sys.stderr.write("error: %s\n" % e)
        return 2

    if opts["help"]:
        print(HELP.rstrip())
        return 0

    if not pos:
        sys.stderr.write(HELP)
        return 2

    cmd, args = pos[0], pos[1:]
    ws = WeatherStations()
    try:
        radius = float(opts["radius"]) if opts["radius"] is not None else 100.0
        limit_val = int(opts["limit"]) if opts["limit"] is not None else None
        if cmd == "near":
            lat, lng = _parse_coords(args)
            res: Any = ws.near(
                lat,
                lng,
                radius_km=radius,
                limit=limit_val if limit_val is not None else 20,
                country=opts["country"],
                network=opts["network"],
            )
            text = _table(res) if res else "No stations found."
        elif cmd == "search":
            res = ws.search(
                " ".join(args),
                country=opts["country"],
                network=opts["network"],
                limit=limit_val if limit_val is not None else 25,
            )
            text = _table(res) if res else "No stations found."
        elif cmd == "station":
            if len(args) != 1:
                raise ValueError("station requires <id>")
            res = ws.get(args[0])
            if res is None:
                raise LookupError("station not found: %s" % args[0])
            if opts["live"]:
                res = dict(res)
                res["latest"] = ws.latest(args[0], live=True)
            text = _kv(res)
        elif cmd == "latest":
            if len(args) != 1:
                raise ValueError("latest requires <id>")
            res = ws.latest(args[0], live=bool(opts["live"]))
            if res is None:
                raise LookupError("station not found: %s" % args[0])
            text = _kv(res)
        elif cmd == "sources":
            res = ws.sources()
            text = "\n".join("%s  %s  %s" % (s.get("id"), s.get("country"), s.get("license")) for s in res)
        else:
            sys.stderr.write("error: unknown command: %s\n" % cmd)
            return 2
    except (LookupError, ValueError) as e:
        sys.stderr.write("error: %s\n" % e)
        return 1
    print(json.dumps(res, indent=2) if opts["json"] else text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
