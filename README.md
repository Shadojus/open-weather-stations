# Open Weather Stations

[![CI](https://github.com/Shadojus/open-weather-stations/actions/workflows/ci.yml/badge.svg)](https://github.com/Shadojus/open-weather-stations/actions/workflows/ci.yml)
![license](https://img.shields.io/badge/license-MIT-blue)
![deps](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)

A zero-dependency directory of **publicly licensed weather & METAR stations** with a typed JS API, CLI, REST/OpenAPI server, MCP server for AI agents, and a Python client. Station metadata ships offline; live observations come straight from official public feeds and always fall back gracefully to a bundled sample.

**Live Tool:** <https://open-weather-stations.shadojus.com> (part of [shadojus.com/open](https://shadojus.com/open)) — interactive world map, wind compass, live METAR.

**Project page:** <https://shadojus.github.io/open-weather-stations/> — the 131 catalog stations with current values. That page shows weather model values from Open-Meteo for each station's location, because the official station feeds cannot be read directly from a browser. The library itself returns official station reports; a reading the station did not send stays `null`.

- **Zero runtime dependencies** – Node ≥ 22.5 (`node:sqlite`, `node:http`, `node:test`), Python ≥ 3.9 stdlib only.
- **Offline-first** – a curated catalog (`data/seed.json`, ~130 stations) is bundled; build an indexed SQLite DB on demand.
- **Honest sourcing** – every source carries license + attribution (`data/SOURCES.json`); live fetches are HTTPS-only against a strict host allowlist.
- **Four surfaces** – library, CLI, HTTP/OpenAPI 3.1, MCP (stdio).

## Quick start

Install from this repository only.

```bash
git clone https://github.com/Shadojus/open-weather-stations
cd open-weather-stations
node src/cli.mjs near 48.35 11.79 --radius 50
node src/cli.mjs station EDDM --live
node src/cli.mjs search munich --json
node src/cli.mjs sources
node src/cli.mjs serve --port 8787
```

### CLI

| Command | Description |
| --- | --- |
| `near <lat> <lng> [--radius km] [--limit n] [--country CC] [--network id]` | Nearest stations first, with `distanceKm` |
| `station <id>` | Metadata + latest observation (id, ICAO or WMO) |
| `search [query…] [--country CC] [--network id] [--limit n]` | Ranked text search |
| `sources` | Upstream sources, licenses, attribution |
| `serve [--port 8787] [--host 127.0.0.1] [--trust-proxy]` | Start the REST server |
| `--mcp` | Start the MCP server on stdio |

Global flags: `--json` (machine output), `--live` (query upstream; falls back to sample), `--db <file>` (SQLite backend), `-h`, `-v`.
Exit codes: `0` ok, `1` not found / runtime error, `2` usage error.

### Library

```js
import { createWeatherStations, stationsNear, getLatestObservation } from "./src/index.mjs";

const near = stationsNear(48.35, 11.79, { radiusKm: 50 });          // [{ stationId: "EDDM", distanceKm: 0.51, … }]
const obs  = await getLatestObservation("EDDM", { live: true });    // { isLive: true, … } or { fallback: true, … }

const ws = createWeatherStations({ dbPath: "data/stations.sqlite" }); // optional SQLite backend
```

Types are included (`src/index.d.ts`). Parsers (`parseMetarText`, `parseMetarObservation`, `parseDwdPoiCsv`) are exported too.

### REST server

```bash
node src/cli.mjs serve
curl 'http://localhost:8787/v1/stations/near?lat=48.35&lng=11.79&radiusKm=50'
```

| Route | Description |
| --- | --- |
| `GET /health` | Liveness + backend + station count |
| `GET /openapi.json` | OpenAPI **3.1.0** document |
| `GET /v1/sources` | Sources, licenses, attribution |
| `GET /v1/stations?q=&country=&network=&limit=` | Search |
| `GET /v1/stations/near?lat=&lng=&radiusKm=&limit=&country=&network=` | Proximity |
| `GET /v1/stations/:id` | Station by id / ICAO / WMO |
| `GET /v1/stations/:id/latest[?live=1]` | Latest observation (sample, or live with fallback) |

Behaviour: CORS `*`, SHA-256 `ETag` with conditional `304`, `Cache-Control: public, max-age=60` (live responses `no-store`), per-client rate limiting (default 120 req/min, of which at most 30 uncached live lookups; IPv6 clients share a budget per **/64**) with `429` + `Retry-After`, errors as `{ "error": { "code", "message" } }`. Binds to `127.0.0.1` by default; use `--host 0.0.0.0` (and `--trust-proxy` behind a reverse proxy) to expose it.

### MCP (AI agents)

```json
{
  "mcpServers": {
    "weather-stations": { "command": "node", "args": ["/path/to/open-weather-stations/src/cli.mjs", "--mcp"] }
  }
}
```

JSON-RPC 2.0 over stdio (`protocolVersion: "2024-11-05"`). Tools: `search_stations`, `stations_near`, `get_station`, `latest_observation`, `list_sources`.

### Python

```bash
# stdlib only, Python >= 3.9
pip install "git+https://github.com/Shadojus/open-weather-stations#subdirectory=python"
```

```python
from shadojus_weather_stations import WeatherStations
ws = WeatherStations()
ws.near(48.35, 11.79, radius_km=50)
ws.latest("EDDM", live=True)
```

CLI: `shadojus-weather-stations near 48.35 11.79 --json`. See [`python/`](python/).

## Data sources & licensing

| Source | Coverage | License | Live |
| --- | --- | --- | --- |
| NOAA/NWS Aviation Weather Center (METAR) | Global | Public domain | yes |
| Deutscher Wetterdienst (DWD) Open Data | DE | CC BY 4.0 | yes |
| NOAA NCEI GHCNh / ISD | Global | Public domain | catalog only |
| GeoSphere Austria TAWES | AT | CC BY 4.0 | yes |
| MET Norway | NO | CC BY 4.0 | yes |
| MeteoSwiss SwissMetNet | CH | CC BY 4.0 | catalog only |

When you redistribute observations from CC BY sources, keep the attribution string from `GET /v1/sources`. Live requests identify themselves with a descriptive `User-Agent`; please be a good citizen and cache (the server already does).

The code is MIT licensed (see [LICENSE](LICENSE)); the data keeps its original licenses above.

## Building the SQLite database

```bash
npm run build:data                     # data/seed.json -> data/stations.sqlite (+ SHA-256 manifest)
node tools/build-data.mjs --dry-run    # validate only
node tools/build-data.mjs --refresh-live   # refresh sample observations from aviationweather.gov
node tools/build-data.mjs --refresh-seed   # renew the bundled samples in data/seed.json and its copies from all sources
```

When `data/stations.sqlite` exists it is picked up automatically.

## Development

```bash
npm test                                          # node --test (core, parsers, SQLite, HTTP, CLI, MCP, security)
python -m unittest discover -s python/tests       # Python client
```

No install step is needed – there is nothing to install.

## Security notes

- Outbound requests are HTTPS-only and restricted to the allowlisted hosts in `src/sources/http.mjs`, including every redirect hop, with one deadline and a size limit per response.
- Station ids are validated (`[A-Za-z0-9._:-]{1,64}`); query parameters are range-checked; the server is read-only.
- Live lookups over REST are cached for 60 s, shared between identical requests and capped in parallel.
- With `--trust-proxy` only the last `X-Forwarded-For` entry (written by your proxy) is used.
- The MCP server speaks stdio only: it opens no port, reads no user files and has no write or shell tools.
- Observation text comes from third parties. Control characters are stripped; agents should still treat it as data, not instructions.
- Report vulnerabilities as described in [SECURITY.md](SECURITY.md).
- The project page builds all content as text nodes, loads no third-party scripts, fonts or CDNs, and may only contact `api.open-meteo.com` (Content Security Policy).

## Contributing

Add stations to `data/seed.json` (verified coordinates, official id, source `network`, license) and mirror to `docs/stations.json`; `npm test` checks catalog consistency.
