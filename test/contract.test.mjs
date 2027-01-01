import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ALLOWED_HOSTS,
  assertAllowedUrl,
  calculateRelativeHumidity,
  createWeatherStations,
  haversineKm,
  openStationDatabase,
  parseDwdPoiCsv,
  parseMetNorwayForecast,
  parseMetarObservation,
  parseMetarText
} from "../src/index.mjs";
import { run as runCli } from "../src/cli.mjs";
import { createMcpHandler, MCP_PROTOCOL_VERSION } from "../src/mcp.mjs";
import { RateLimiter, buildOpenApiDocument, rateLimitKey, startServer } from "../src/server.mjs";

import { parseGhcnh, parseSwissMetNet } from "../tools/build-data.mjs";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(ROOT, "src", "cli.mjs");
const SEED = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "seed.json"), "utf8"));
const SOURCES = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "SOURCES.json"), "utf8"));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ows-test-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push(String(url));
    return handler(String(url), init);
  };
  impl.calls = calls;
  return impl;
}

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/* -------------------------------------------------------------------------- */
describe("package & data integrity", () => {
  test("zero runtime dependencies", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    assert.deepEqual(pkg.dependencies, {});
    assert.equal(pkg.devDependencies, undefined);
    assert.equal(pkg.name, "@shadojus/open-weather-stations");
  });

  test("seed catalog is consistent", () => {
    assert.equal(SEED.stationCount, SEED.stations.length);
    assert.ok(SEED.stations.length >= 100);
    const ids = new Set();
    const sourceIds = new Set(SOURCES.sources.map((s) => s.id));
    for (const st of SEED.stations) {
      assert.ok(!ids.has(st.stationId), `duplicate ${st.stationId}`);
      ids.add(st.stationId);
      assert.ok(st.lat >= -90 && st.lat <= 90 && st.lng >= -180 && st.lng <= 180, st.stationId);
      assert.ok(sourceIds.has(st.network), `${st.stationId}: unknown network ${st.network}`);
      assert.ok(st.name && st.country.length === 2 && st.license, st.stationId);
      assert.ok(st.sampleObservation?.observedAt, st.stationId);
    }
  });

  test("SOURCES.json hosts match the live allowlist", () => {
    assert.deepEqual([...SOURCES.allowlistedLiveHosts].sort(), [...ALLOWED_HOSTS].sort());
    for (const src of SOURCES.sources) {
      assert.ok(src.license && src.attribution && src.spdx, src.id);
      assert.equal(new URL(src.endpoint).hostname, src.host);
    }
  });

  test("docs/stations.json mirrors data/seed.json", () => {
    const docsPath = path.join(ROOT, "docs", "stations.json");
    if (!fs.existsSync(docsPath)) return;
    assert.deepEqual(JSON.parse(fs.readFileSync(docsPath, "utf8")), SEED);
  });

  test("project page loads only its own files and never shows bundled samples as weather", () => {
    const read = (name) => fs.readFileSync(path.join(ROOT, "docs", name), "utf8");
    const html = read("index.html");
    assert.match(html, /script-src 'self'; style-src 'self';/);
    assert.match(html, /connect-src 'self' https:\/\/api\.open-meteo\.com;/);
    assert.doesNotMatch(html, /<script(?![^>]*src=)|\son[a-z]+=|\sstyle=/i);
    for (const js of [read("explorer.js"), read("map.js")]) {
      assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|document\.write|sampleObservation/);
    }
    assert.ok(JSON.parse(read("land.json")).rings.length > 100);
  });

  test("python bundled seed mirrors data/seed.json", () => {
    const pyPath = path.join(ROOT, "python", "shadojus_weather_stations", "data", "seed.json");
    if (!fs.existsSync(pyPath)) return;
    assert.deepEqual(JSON.parse(fs.readFileSync(pyPath, "utf8")), SEED);
  });
});

/* -------------------------------------------------------------------------- */
describe("core client", () => {
  const ws = createWeatherStations({ seedPath: path.join(ROOT, "data", "seed.json") });

  test("backend + count", () => {
    assert.equal(ws.backend, "seed");
    assert.equal(ws.countStations(), SEED.stations.length);
  });

  test("haversine known distance (Munich - Berlin ~504 km)", () => {
    const d = haversineKm(48.1351, 11.582, 52.52, 13.405);
    assert.ok(d > 495 && d < 515, String(d));
    assert.equal(haversineKm(10, 10, 10, 10), 0);
  });

  test("stationsNear is sorted nearest-first and honours radius/limit/country", () => {
    const res = ws.stationsNear(48.35, 11.79, { radiusKm: 400, limit: 5 });
    assert.ok(res.length > 1 && res.length <= 5);
    assert.equal(res[0].stationId, "EDDM");
    for (let i = 1; i < res.length; i += 1) assert.ok(res[i].distanceKm >= res[i - 1].distanceKm);
    assert.ok(res.every((s) => s.distanceKm <= 400));
    const de = ws.stationsNear(48.35, 11.79, { radiusKm: 2000, country: "de" });
    assert.ok(de.length > 0 && de.every((s) => s.country === "DE"));
  });

  test("stationsNear validates coordinates", () => {
    assert.throws(() => ws.stationsNear(91, 0), RangeError);
    assert.throws(() => ws.stationsNear(0, 181), RangeError);
    assert.throws(() => ws.stationsNear("x", 0), RangeError);
  });

  test("getStation matches id/ICAO/WMO case-insensitively", () => {
    assert.equal(ws.getStation("eddm").stationId, "EDDM");
    assert.equal(ws.getStation("10865").stationId, "EDDM");
    assert.equal(ws.getStation("nope"), null);
    assert.equal(ws.getStation(""), null);
  });

  test("getStation returns defensive copies", () => {
    const a = ws.getStation("EDDM");
    a.name = "mutated";
    assert.notEqual(ws.getStation("EDDM").name, "mutated");
  });

  test("searchStations ranks exact > prefix > substring", () => {
    assert.equal(ws.searchStations("EDDM")[0].stationId, "EDDM");
    const munich = ws.searchStations("munich");
    assert.ok(munich.some((s) => s.stationId === "EDDM"));
    assert.equal(ws.searchStations("", { limit: 3 }).length, 3);
    assert.deepEqual(ws.searchStations("zzzz-no-such-station"), []);
  });

  test("latest observation: sample baseline", async () => {
    const obs = await ws.getLatestObservation("EDDM");
    assert.equal(obs.stationId, "EDDM");
    assert.equal(obs.isLive, false);
    assert.equal(obs.fallback, false);
    assert.equal(await ws.getLatestObservation("NOPE"), null);
  });

  test("latest observation: live success via injected fetch", async () => {
    const f = fakeFetch(() =>
      jsonResponse([{ icaoId: "EDDM", obsTime: 1768477800, temp: 5, dewp: 1, wdir: 90, wspd: 10, altim: 1010, visib: "6+", rawOb: "EDDM TEST" }])
    );
    const obs = await ws.getLatestObservation("EDDM", { live: true, fetchImpl: f });
    assert.equal(obs.isLive, true);
    assert.equal(obs.temperatureC, 5);
    assert.equal(obs.stationId, "EDDM");
    assert.match(f.calls[0], /^https:\/\/aviationweather\.gov\/api\/data\/metar\?/);
  });

  test("latest observation: live failure falls back to sample", async () => {
    const f = fakeFetch(() => jsonResponse({}, 503));
    const obs = await ws.getLatestObservation("EDDM", { live: true, fetchImpl: f });
    assert.equal(obs.isLive, false);
    assert.equal(obs.fallback, true);
    assert.ok(obs.fallbackReason);
  });

  test("ad-hoc live ICAO not in catalog", async () => {
    const f = fakeFetch(() => jsonResponse([{ icaoId: "ZZZZ", obsTime: 1768477800, temp: 1, dewp: 0, rawOb: "ZZZZ X" }]));
    const obs = await ws.getLatestObservation("ZZZZ", { live: true, fetchImpl: f });
    assert.equal(obs.isLive, true);
    assert.equal(await ws.getLatestObservation("ZZZZ", { live: false }), null);
  });

  test("listSources returns copies", () => {
    const list = ws.listSources();
    assert.equal(list.length, SOURCES.sources.length);
    list[0].formats.push("x");
    assert.ok(!ws.listSources()[0].formats.includes("x"));
  });
});

/* -------------------------------------------------------------------------- */
describe("parsers & allowlist", () => {
  test("parseMetarText decodes wind, gust, temp, QNH", () => {
    const o = parseMetarText("EDDM 151150Z 25011G25KT 9999 SCT035 03/M01 Q1019 NOSIG", {
      referenceDate: new Date("2026-01-15T12:00:00Z")
    });
    assert.equal(o.stationId, "EDDM");
    assert.equal(o.observedAt, "2026-01-15T11:50:00.000Z");
    assert.equal(o.windDirectionDeg, 250);
    assert.equal(o.windSpeedKt, 11);
    assert.equal(o.windGustKmh, 46.3);
    assert.equal(o.temperatureC, 3);
    assert.equal(o.dewpointC, -1);
    assert.equal(o.pressureHpa, 1019);
    assert.equal(o.cloudCover, "SCT");
  });

  test("parseMetarText decodes altimeter inHg", () => {
    const o = parseMetarText("KJFK 281651Z 31012KT 10SM FEW250 07/M03 A3012", {
      referenceDate: new Date("2026-11-28T17:00:00Z")
    });
    assert.equal(o.pressureHpa, 1020);
    assert.equal(o.temperatureC, 7);
  });

  test("parseMetarObservation maps AWC JSON", () => {
    const o = parseMetarObservation({ icaoId: "EDDM", obsTime: 1768477800, temp: 3, dewp: -1, wdir: 250, wspd: 11, altim: 1019, visib: "6+", rawOb: "x" });
    assert.equal(o.stationId, "EDDM");
    assert.equal(o.visibilityM, 9656);
    assert.equal(o.windSpeedKmh, 20.4);
  });

  test("relative humidity", () => {
    assert.equal(calculateRelativeHumidity(20, 10), 53);
    assert.equal(calculateRelativeHumidity(null, 10), null);
  });

  test("DWD POI CSV parser (real -BEOB.csv headers, semicolon, decimal comma, km->m)", () => {
    const csv = [
      "surface observations;Parameter description;cloud_cover_total;dew_point_temperature_at_2_meter_above_ground;dry_bulb_temperature_at_2_meter_above_ground;horizontal_visibility;maximum_wind_speed_last_hour;mean_wind_direction_during_last_10 min_at_10_meters_above_ground;mean_wind_speed_during last_10_min_at_10_meters_above_ground;present_weather;pressure_reduced_to_mean_sea_level;relative_humidity",
      "10961;Unit;%;Grad C;Grad C;km;km/h;Grad;km/h;CODE_TABLE;hPa;%",
      "Datum;Uhrzeit (UTC);Wolkenbedeckung;Taupunkt;Temperatur;Sichtweite;Windboen;Windrichtung;Windgeschwindigkeit;Wetter;Druck;Feuchte",
      "28.11.26;13:00;0;-13,8;-3,4;75;9;170;5;1;---;44"
    ].join("\n");
    const o = parseDwdPoiCsv(csv);
    assert.equal(o.stationId, "DWD-10961");
    assert.equal(o.observedAt, "2026-11-28T13:00:00.000Z");
    assert.equal(o.source, "dwd-cdc-poi");
    assert.equal(o.temperatureC, -3.4);
    assert.equal(o.dewpointC, -13.8);
    assert.equal(o.humidityPct, 44);
    assert.equal(o.pressureHpa, null, "a missing reading stays null, never an estimate");
    assert.equal(o.windDirectionDeg, 170);
    assert.equal(o.windSpeedKmh, 5);
    assert.equal(o.windGustKmh, 9);
    assert.equal(o.visibilityM, 75000);
    assert.equal(o.cloudCover, "CLR");
    assert.equal(o.condition, "Clear");
    assert.throws(() => parseDwdPoiCsv("only-header"));
  });

  test("MET Norway compact forecast parser + live station routing + GSA-11146 mapping", async () => {
    const metPayload = {
      properties: {
        timeseries: [
          {
            time: "2026-11-28T14:00:00Z",
            data: {
              instant: {
                details: {
                  air_pressure_at_sea_level: 1036.6,
                  air_temperature: 1.2,
                  cloud_area_fraction: 100,
                  relative_humidity: 76.4,
                  wind_from_direction: 167,
                  wind_speed: 3.0
                }
              },
              next_1_hours: { summary: { symbol_code: "cloudy" } }
            }
          }
        ]
      }
    };
    const parsed = parseMetNorwayForecast(metPayload, { stationId: "METNO-01492" });
    assert.equal(parsed.stationId, "METNO-01492");
    assert.equal(parsed.temperatureC, 1.2);
    assert.ok(parsed.dewpointC !== null);
    assert.equal(parsed.humidityPct, 76);
    assert.equal(parsed.pressureHpa, 1036.6);
    assert.equal(parsed.windSpeedKmh, 10.8);

    const fMet = fakeFetch(() => jsonResponse(metPayload));
    const wsMet = createWeatherStations({ fetchImpl: fMet });
    const metObs = await wsMet.getLatestObservation("METNO-01492", { live: true });
    assert.equal(metObs.isLive, true);
    assert.equal(metObs.source, "met-norway");
    assert.match(fMet.calls[0], /^https:\/\/api\.met\.no\/weatherapi\/locationforecast\/2\.0\/compact\?/);

    const fGsa = fakeFetch(() =>
      new Response("time,station,TL,TP,RF,P,PRED,DD,FF,FFX\n2026-11-28T14:50+00:00,11343,-8.7,-14.9,61.0,696.4,707.4,27.0,4.9,5.7\n", { status: 200 })
    );
    const wsGsa = createWeatherStations({ fetchImpl: fGsa });
    const gsaObs = await wsGsa.getLatestObservation("GSA-11146", { live: true });
    assert.equal(gsaObs.isLive, true);
    assert.equal(gsaObs.temperatureC, -8.7);
    assert.match(fGsa.calls[0], /station_ids=11343/);

    const mswSource = SOURCES.sources.find((s) => s.id === "meteoswiss");
    assert.equal(mswSource.liveSupported, false);
  });

  test("assertAllowedUrl enforces https + allowlist", () => {
    assert.ok(assertAllowedUrl("https://aviationweather.gov/api/data/metar"));
    assert.throws(() => assertAllowedUrl("http://aviationweather.gov/"), { code: "ERR_INSECURE_PROTOCOL" });
    assert.throws(() => assertAllowedUrl("https://evil.example.com/"), { code: "ERR_DISALLOWED_HOST" });
    assert.throws(() => assertAllowedUrl("https://aviationweather.gov.evil.com/"), { code: "ERR_DISALLOWED_HOST" });
    assert.throws(() => assertAllowedUrl("not a url"), { code: "ERR_INVALID_URL" });
  });
});

/* -------------------------------------------------------------------------- */
describe("seed refresh parsers", () => {
  const st = { stationId: "X" };

  test("MeteoSwiss: latest row with a temperature, UTC time, km/h wind", () => {
    const csv =
      "station_abbr;reference_timestamp;tre200s0;ure200s0;tde200s0;prestas0;dkl010z0;fu3010z0;fu3010z1\n" +
      "JUN;28.12.2026 09:20;-8.6;96;-9.1;657.3;313;32.4;43.2\nJUN;28.12.2026 09:30;;;;;;;\n";
    const o = parseSwissMetNet(csv, st);
    assert.equal(o.observedAt, "2026-12-28T09:20:00.000Z");
    assert.deepEqual([o.temperatureC, o.pressureHpa, o.windSpeedKt, o.windGustKmh], [-8.6, 657.3, 17.5, 43.2]);
    assert.equal(parseSwissMetNet(csv.split("\n")[0], st), null);
  });

  test("GHCNh: wind in m/s, missing columns stay null", () => {
    const o = parseGhcnh("DATE|temperature|dew_point_temperature|wind_speed\n2026-12-25T01:00:00|11.3||3.32\n", st);
    assert.equal(o.observedAt, "2026-12-25T01:00:00.000Z");
    assert.deepEqual([o.temperatureC, o.humidityPct, o.windSpeedKmh, o.pressureHpa], [11.3, null, 12, null]);
  });
});

/* -------------------------------------------------------------------------- */
describe("SQLite build", () => {
  const dbPath = path.join(TMP, "stations.sqlite");

  test("build-data compiles seed into an indexed database + manifest", () => {
    const res = spawnSync(process.execPath, [path.join(ROOT, "tools", "build-data.mjs"), "--output", dbPath], {
      encoding: "utf8"
    });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(fs.existsSync(dbPath));
  });

  test("sqlite-backed client agrees with seed-backed client", () => {
    const seedClient = createWeatherStations({ seedPath: path.join(ROOT, "data", "seed.json") });
    const sqlClient = createWeatherStations({ dbPath });
    try {
      assert.equal(sqlClient.backend, "sqlite");
      assert.equal(sqlClient.countStations(), SEED.stations.length);
      const a = seedClient.stationsNear(35.68, 139.77, { radiusKm: 1500 }).map((s) => s.stationId);
      const b = sqlClient.stationsNear(35.68, 139.77, { radiusKm: 1500 }).map((s) => s.stationId);
      assert.deepEqual(b, a);
      assert.equal(sqlClient.getStation("eddm").name, seedClient.getStation("EDDM").name);
      assert.equal(sqlClient.getStation("missing"), null);
    } finally {
      sqlClient.close();
    }
  });

  test("openStationDatabase exposes metadata", () => {
    const db = openStationDatabase(dbPath);
    try {
      assert.equal(typeof db.getMetadata(), "object");
      assert.equal(db.getAllStations().length, SEED.stations.length);
    } finally {
      db.close();
    }
  });

  test("build-data --dry-run writes nothing", () => {
    const out = path.join(TMP, "dry.sqlite");
    const res = spawnSync(process.execPath, [path.join(ROOT, "tools", "build-data.mjs"), "--dry-run", "--output", out], {
      encoding: "utf8"
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(out), false);
  });
});

/* -------------------------------------------------------------------------- */
describe("rate limiter", () => {
  test("IPv4, IPv4-mapped and IPv6 /64 bucketing", () => {
    assert.equal(rateLimitKey("203.0.113.9"), "v4:203.0.113.9");
    assert.equal(rateLimitKey("::ffff:203.0.113.9"), "v4:203.0.113.9");
    const a = rateLimitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
    const b = rateLimitKey("2001:0db8:0001:0002::1");
    const c = rateLimitKey("2001:db8:1:3::1");
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.match(a, /\/64$/);
    assert.equal(rateLimitKey("::1"), "v6:0:0:0:0::/64");
    assert.equal(rateLimitKey(undefined), "unknown");
  });

  test("fixed window with reset", () => {
    let now = 1_000;
    const rl = new RateLimiter({ limit: 2, windowMs: 1000, now: () => now });
    assert.equal(rl.consume("1.1.1.1").allowed, true);
    assert.equal(rl.consume("1.1.1.1").remaining, 0);
    const blocked = rl.consume("1.1.1.1");
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSec >= 1);
    // a whole IPv6 /64 shares one budget
    assert.equal(rl.consume("2001:db8::1").allowed, true);
    assert.equal(rl.consume("2001:db8::ffff").allowed, true);
    assert.equal(rl.consume("2001:db8:0:0:1::5").allowed, false);
    now += 1001;
    assert.equal(rl.consume("1.1.1.1").allowed, true);
  });

  test("bucket map stays bounded", () => {
    const rl = new RateLimiter({ limit: 1, maxKeys: 50 });
    for (let i = 0; i < 500; i += 1) rl.consume(`10.0.${i >> 8}.${i & 255}`);
    assert.ok(rl.buckets.size <= 50);
  });
});

/* -------------------------------------------------------------------------- */
describe("HTTP server", async () => {
  const live = fakeFetch(() =>
    jsonResponse([{ icaoId: "EDDM", obsTime: 1768477800, temp: 9, dewp: 2, wdir: 180, wspd: 5, altim: 1000, rawOb: "EDDM LIVE" }])
  );
  const client = createWeatherStations({ seedPath: path.join(ROOT, "data", "seed.json"), fetchImpl: live });
  const { server, url } = await startServer({ client, port: 0 });
  after(() => new Promise((r) => server.close(r)));
  const get = (p, init) => fetch(url + p, init);

  test("GET /health", async () => {
    const res = await get("/health");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.equal(body.stations, SEED.stations.length);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.ok(res.headers.get("x-ratelimit-limit"));
  });

  test("GET /openapi.json is OpenAPI 3.1.0 covering every route", async () => {
    const res = await get("/openapi.json");
    const doc = await res.json();
    assert.equal(doc.openapi, "3.1.0");
    for (const p of ["/health", "/openapi.json", "/v1/sources", "/v1/stations", "/v1/stations/near", "/v1/stations/{id}", "/v1/stations/{id}/latest"]) {
      assert.ok(doc.paths[p]?.get, `missing ${p}`);
    }
    assert.deepEqual(buildOpenApiDocument(url).paths, doc.paths);
    // every $ref resolves
    const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/(\w+)"/g)].map((m) => m[1]);
    for (const r of refs) assert.ok(doc.components.schemas[r], `dangling $ref ${r}`);
  });

  test("conditional GET returns 304 with SHA-256 ETag", async () => {
    const first = await get("/v1/stations/EDDM");
    assert.equal(first.status, 200);
    const etag = first.headers.get("etag");
    assert.match(etag, /^"[0-9a-f]{32}"$/);
    const second = await get("/v1/stations/EDDM", { headers: { "If-None-Match": etag } });
    assert.equal(second.status, 304);
    assert.equal(await second.text(), "");
    assert.equal(second.headers.get("etag"), etag);
    const weak = await get("/v1/stations/EDDM", { headers: { "If-None-Match": `W/${etag}` } });
    assert.equal(weak.status, 304);
    const stale = await get("/v1/stations/EDDM", { headers: { "If-None-Match": '"stale"' } });
    assert.equal(stale.status, 200);
  });

  test("/v1/sources", async () => {
    const body = await (await get("/v1/sources")).json();
    assert.equal(body.count, SOURCES.sources.length);
  });

  test("/v1/stations search + filters", async () => {
    const body = await (await get("/v1/stations?q=munich&limit=5")).json();
    assert.equal(body.count, body.stations.length);
    assert.ok(body.stations.some((s) => s.stationId === "EDDM"));
    const de = await (await get("/v1/stations?country=de&limit=500")).json();
    assert.ok(de.count > 0 && de.stations.every((s) => s.country === "DE"));
  });

  test("/v1/stations/near", async () => {
    const body = await (await get("/v1/stations/near?lat=48.35&lng=11.79&radiusKm=50")).json();
    assert.equal(body.stations[0].stationId, "EDDM");
    assert.ok(typeof body.stations[0].distanceKm === "number");
  });

  test("/v1/stations/near validation errors", async () => {
    for (const q of ["", "?lat=48", "?lat=abc&lng=1", "?lat=95&lng=0", "?lat=0&lng=0&limit=0", "?lat=0&lng=0&radiusKm=-5"]) {
      const res = await get(`/v1/stations/near${q}`);
      assert.equal(res.status, 400, q);
      const body = await res.json();
      assert.ok(body.error.code && body.error.message);
    }
  });

  test("/v1/stations/:id + 404 + bad id", async () => {
    assert.equal((await (await get("/v1/stations/eddm")).json()).stationId, "EDDM");
    assert.equal((await get("/v1/stations/NOPE")).status, 404);
    assert.equal((await get("/v1/stations/%00bad")).status, 400);
    assert.equal((await get("/v1/stations/%E0%A4%A")).status, 400);
    assert.equal((await get(`/v1/stations/${"A".repeat(65)}`)).status, 400);
  });

  test("/v1/stations/:id/latest sample vs live", async () => {
    const sample = await (await get("/v1/stations/EDDM/latest")).json();
    assert.equal(sample.isLive, false);
    const res = await get("/v1/stations/EDDM/latest?live=1");
    const liveObs = await res.json();
    assert.equal(liveObs.isLive, true);
    assert.equal(liveObs.temperatureC, 9);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("etag"), null);
    assert.equal((await get("/v1/stations/NOPE/latest")).status, 404);
  });

  test("CORS preflight, 405, 404", async () => {
    const pre = await get("/v1/stations", { method: "OPTIONS" });
    assert.equal(pre.status, 204);
    assert.match(pre.headers.get("access-control-allow-methods"), /GET/);
    const post = await get("/v1/stations", { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal((await get("/nope")).status, 404);
    const head = await get("/v1/stations/EDDM", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  });

  test("rate limiter returns 429 with Retry-After", async () => {
    const limited = await startServer({ client, port: 0, rateLimiter: new RateLimiter({ limit: 2, windowMs: 60_000 }) });
    try {
      assert.equal((await fetch(`${limited.url}/health`)).status, 200);
      assert.equal((await fetch(`${limited.url}/health`)).status, 200);
      const res = await fetch(`${limited.url}/health`);
      assert.equal(res.status, 429);
      assert.ok(Number(res.headers.get("retry-after")) >= 1);
      assert.equal((await res.json()).error.code, "rate_limited");
    } finally {
      await new Promise((r) => limited.server.close(r));
    }
  });
});

/* -------------------------------------------------------------------------- */
describe("CLI", () => {
  function capture() {
    const buf = { out: "", err: "" };
    return {
      buf,
      io: {
        stdout: { write: (s) => (buf.out += s) },
        stderr: { write: (s) => (buf.err += s) }
      }
    };
  }

  test("near --json (space and comma syntax + flag order)", async () => {
    const { buf, io } = capture();
    const code = await runCli(["near", "48.35", "11.79", "--radius", "50", "--json"], io);
    assert.equal(code, 0);
    const body = JSON.parse(buf.out);
    assert.equal(body.stations[0].stationId, "EDDM");

    const cComma = capture();
    assert.equal(await runCli(["--json", "near", "48.14,11.58", "--radius", "50"], cComma.io), 0);
    assert.equal(JSON.parse(cComma.buf.out).stations[0].stationId, "EDDM");

    const cNeg = capture();
    assert.equal(await runCli(["near", "-33.94,151.18", "--json"], cNeg.io), 0);
    assert.ok(Array.isArray(JSON.parse(cNeg.buf.out).stations));
  });

  test("near human table", async () => {
    const { buf, io } = capture();
    assert.equal(await runCli(["near", "48.35", "11.79", "--radius", "50"], io), 0);
    assert.match(buf.out, /EDDM/);
    assert.match(buf.out, /NAME/);
  });

  test("station and station --json", async () => {
    let c = capture();
    assert.equal(await runCli(["station", "eddm"], c.io), 0);
    assert.match(c.buf.out, /Munich Airport/);
    assert.match(c.buf.out, /SAMPLE/);
    c = capture();
    assert.equal(await runCli(["station", "EDDM", "--json"], c.io), 0);
    const body = JSON.parse(c.buf.out);
    assert.equal(body.stationId, "EDDM");
    assert.equal(body.latest.stationId, "EDDM");
  });

  test("station --live falls back to sample when upstream fails", async () => {
    const c = capture();
    const f = fakeFetch(() => jsonResponse({}, 500));
    const client = createWeatherStations({ fetchImpl: f });
    assert.equal(await runCli(["station", "EDDM", "--live", "--json"], { ...c.io, client }), 0);
    const body = JSON.parse(c.buf.out);
    assert.equal(body.latest.fallback, true);
  });

  test("search + sources", async () => {
    let c = capture();
    assert.equal(await runCli(["search", "munich", "--json"], c.io), 0);
    assert.ok(JSON.parse(c.buf.out).stations.length >= 1);
    c = capture();
    assert.equal(await runCli(["sources", "--json"], c.io), 0);
    assert.equal(JSON.parse(c.buf.out).count, SOURCES.sources.length);
    c = capture();
    assert.equal(await runCli(["sources"], c.io), 0);
    assert.match(c.buf.out, /aviationweather-metar/);
  });

  test("error exit codes", async () => {
    let c = capture();
    assert.equal(await runCli(["station", "NOPE"], c.io), 1);
    assert.match(c.buf.err, /unknown station/);
    c = capture();
    assert.equal(await runCli(["near", "abc", "1"], c.io), 2);
    c = capture();
    assert.equal(await runCli(["near", "99", "1"], c.io), 2);
    c = capture();
    assert.equal(await runCli(["bogus"], c.io), 2);
    c = capture();
    assert.equal(await runCli(["--nope"], c.io), 2);
    c = capture();
    assert.equal(await runCli([], c.io), 2);
  });

  test("--help and --version", async () => {
    let c = capture();
    assert.equal(await runCli(["--help"], c.io), 0);
    assert.match(c.buf.out, /--mcp/);
    c = capture();
    assert.equal(await runCli(["--version"], c.io), 0);
    assert.match(c.buf.out.trim(), /^\d+\.\d+\.\d+$/);
  });

  test("executable entrypoint works as a subprocess", () => {
    const res = spawnSync(process.execPath, [CLI_PATH, "search", "EDDM", "--json"], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).stations[0].stationId, "EDDM");
  });

  test("serve subcommand listens and answers", async () => {
    const child = spawn(process.execPath, [CLI_PATH, "serve", "--port", "0"], { stdio: ["ignore", "ignore", "pipe"] });
    try {
      const url = await new Promise((resolve, reject) => {
        let err = "";
        const timer = setTimeout(() => reject(new Error(`serve did not start: ${err}`)), 8000);
        child.stderr.on("data", (d) => {
          err += d;
          const m = /listening on (http:\/\/[^\s]+)/.exec(err);
          if (m) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
        child.once("exit", () => reject(new Error(`serve exited early: ${err}`)));
      });
      const res = await fetch(`${url}/health`);
      assert.equal(res.status, 200);
    } finally {
      child.kill();
    }
  });
});

/* -------------------------------------------------------------------------- */
describe("MCP", () => {
  test("handler: initialize/tools/list/tools/call", async () => {
    const h = createMcpHandler();
    const init = await h.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(init.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.equal(init.result.protocolVersion, "2024-11-05");
    assert.ok(init.result.capabilities.tools);
    assert.equal(await h.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), null);

    const list = await h.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = list.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["get_station", "latest_observation", "list_sources", "search_stations", "stations_near"]);
    assert.ok(list.result.tools.every((t) => t.inputSchema.type === "object"));

    const near = await h.handleMessage({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "stations_near", arguments: { lat: 48.35, lng: 11.79, radiusKm: 50 } }
    });
    assert.equal(near.result.isError, false);
    assert.equal(JSON.parse(near.result.content[0].text).stations[0].stationId, "EDDM");

    const bad = await h.handleMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "stations_near", arguments: { lat: 99, lng: 0 } } });
    assert.equal(bad.result.isError, true);
    const miss = await h.handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_station", arguments: { id: "NOPE" } } });
    assert.equal(miss.result.isError, true);
    const unknownTool = await h.handleMessage({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nope" } });
    assert.equal(unknownTool.error.code, -32602);
    const unknownMethod = await h.handleMessage({ jsonrpc: "2.0", id: 7, method: "nope" });
    assert.equal(unknownMethod.error.code, -32601);
    assert.equal((await h.handleMessage({ id: 8 })).error.code, -32600);
    assert.deepEqual((await h.handleMessage({ jsonrpc: "2.0", id: 9, method: "ping" })).result, {});
  });

  test("handleLine: parse errors and batches", async () => {
    const h = createMcpHandler();
    assert.equal(JSON.parse(await h.handleLine("{not json")).error.code, -32700);
    const batch = JSON.parse(
      await h.handleLine(JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" }
      ]))
    );
    assert.equal(batch.length, 2);
    assert.equal(JSON.parse(await h.handleLine("[]")).error.code, -32600);
  });

  test("stdio transport end-to-end via `cli --mcp`", async () => {
    const child = spawn(process.execPath, [CLI_PATH, "--mcp"], { stdio: ["pipe", "pipe", "pipe"] });
    const replies = [];
    let stdout = "";
    child.stdout.on("data", (d) => {
      stdout += d;
      let i;
      while ((i = stdout.indexOf("\n")) >= 0) {
        replies.push(JSON.parse(stdout.slice(0, i)));
        stdout = stdout.slice(i + 1);
      }
    });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const waitFor = async (id) => {
      for (let i = 0; i < 200; i += 1) {
        const r = replies.find((x) => x.id === id);
        if (r) return r;
        await new Promise((r2) => setTimeout(r2, 25));
      }
      throw new Error(`no reply for id ${id}`);
    };
    try {
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      assert.equal((await waitFor(1)).result.protocolVersion, "2024-11-05");
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_stations", arguments: { query: "EDDM" } } });
      const r = await waitFor(2);
      assert.equal(JSON.parse(r.result.content[0].text).stations[0].stationId, "EDDM");
      assert.equal(replies.length, 2, "notifications must not produce replies");
    } finally {
      child.stdin.end();
      await new Promise((resolve) => child.once("exit", resolve));
    }
  });
});

describe("parser edge cases & malformed upstream dates", () => {
  test("parseMetarText resolves month rollovers into shorter months accurately", () => {
    const cases = [
      ["2026-04-01T00:10:00Z", "312350Z", "2026-03-31T23:50:00.000Z"],
      ["2026-02-01T00:10:00Z", "312350Z", "2026-01-31T23:50:00.000Z"],
      ["2026-02-01T00:10:00Z", "302350Z", "2026-01-30T23:50:00.000Z"],
      ["2026-01-01T00:10:00Z", "312350Z", "2025-12-31T23:50:00.000Z"],
    ];
    for (const [refIso, token, expected] of cases) {
      const obs = parseMetarText(`EDDM ${token} 27010KT 9999 FEW030 10/05 Q1015`, {
        referenceDate: new Date(refIso),
      });
      assert.equal(obs.observedAt, expected, `${refIso} + ${token}`);
    }
  });

  test("parseMetNorwayForecast skips a malformed first timestamp and picks the closest valid entry", () => {
    const obs = parseMetNorwayForecast(
      {
        properties: {
          timeseries: [
            { time: "not-a-date", data: { instant: { details: { air_temperature: 99 } } } },
            { time: "2026-06-01T12:00:00Z", data: { instant: { details: { air_temperature: 12.3, cloud_area_fraction: 7.5 } } } },
          ],
        },
      },
      { stationId: "METNO-OSLO", nowMs: Date.parse("2026-06-01T12:00:00Z") }
    );
    assert.equal(obs.observedAt, "2026-06-01T12:00:00.000Z");
    assert.equal(obs.temperatureC, 12.3);
    assert.equal(obs.cloudCover, "FEW");
  });

  test("parseDwdPoiCsv handles malformed ISO-like date in column 0 without throwing", () => {
    const obs = parseDwdPoiCsv("col0;col1;temperature\n2026-99-99T00:00:00Z;x;10.5");
    assert.equal(obs.temperatureC, 10.5);
    assert.ok(!Number.isNaN(Date.parse(obs.observedAt)));
  });
});
