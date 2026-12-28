#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createWeatherStations } from "../src/index.mjs";
import { USER_AGENT, fetchAllowed } from "../src/sources/http.mjs";
import { calculateRelativeHumidity, fetchLiveMetar, parseMetarObservation } from "../src/sources/metar.mjs";
import { SQLITE_SCHEMA_SQL } from "../src/sqlite.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const DEFAULT_SEED_PATH = path.join(ROOT_DIR, "data", "seed.json");
const DEFAULT_OUTPUT_PATH = path.join(ROOT_DIR, "data", "stations.sqlite");

const HELP_TEXT = `Usage: node ./tools/build-data.mjs [options]

Compiles data/seed.json into an indexed node:sqlite station database with a
cryptographic SHA-256 build manifest (.manifest.json).

Options:
  --output <path>    Output SQLite file path (default: data/stations.sqlite)
  --seed <path>      Input seed JSON path (default: data/seed.json)
  --refresh-live     Refresh baseline METAR observations from aviationweather.gov
  --refresh-seed     Rewrite data/seed.json and its copies with current observations
                     from every source; fails without writing if a station has none
  --dry-run          Validate seed catalog and build in-memory without writing files
  --help, -h         Show this help message
`;

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function parseCliArgs(argv) {
  const opts = {
    outputPath: DEFAULT_OUTPUT_PATH,
    seedPath: DEFAULT_SEED_PATH,
    refreshLive: false,
    refreshSeed: false,
    dryRun: false,
    help: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--refresh-live") {
      opts.refreshLive = true;
    } else if (arg === "--refresh-seed") {
      opts.refreshSeed = true;
    } else if (arg === "--output" && argv[i + 1]) {
      opts.outputPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--output=")) {
      opts.outputPath = path.resolve(arg.slice("--output=".length));
    } else if (arg === "--seed" && argv[i + 1]) {
      opts.seedPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--seed=")) {
      opts.seedPath = path.resolve(arg.slice("--seed=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function validateStationRecord(st, idx) {
  if (!st || typeof st !== "object") {
    throw new Error(`Station at index ${idx} is not an object`);
  }
  if (!st.stationId || typeof st.stationId !== "string") {
    throw new Error(`Station at index ${idx} missing valid stationId`);
  }
  if (!Number.isFinite(st.lat) || st.lat < -90 || st.lat > 90) {
    throw new Error(`Station ${st.stationId} has out-of-range latitude: ${st.lat}`);
  }
  if (!Number.isFinite(st.lng) || st.lng < -180 || st.lng > 180) {
    throw new Error(`Station ${st.stationId} has out-of-range longitude: ${st.lng}`);
  }
  if (!st.country || typeof st.country !== "string" || st.country.length !== 2) {
    throw new Error(`Station ${st.stationId} missing ISO-2 country code`);
  }
  if (!st.sampleObservation || typeof st.sampleObservation !== "object") {
    throw new Error(`Station ${st.stationId} missing sampleObservation`);
  }
}

const num = (value) => (value === undefined || value.trim() === "" ? null : Number(value));
const kmhToKt = (kmh) => (kmh === null ? null : Number((kmh / 1.852).toFixed(1)));

function measuredObservation(station, source, observedAt, values) {
  return {
    stationId: station.stationId,
    observedAt: new Date(observedAt).toISOString(),
    source,
    isLive: false,
    temperatureC: values.temperatureC,
    dewpointC: values.dewpointC,
    humidityPct: values.humidityPct,
    pressureHpa: values.pressureHpa,
    windDirectionDeg: values.windDirectionDeg,
    windSpeedKt: kmhToKt(values.windSpeedKmh),
    windSpeedKmh: values.windSpeedKmh,
    windGustKmh: values.windGustKmh,
    visibilityM: null,
    cloudCover: null,
    condition: null,
    rawMetar: null
  };
}

/** Latest complete row of a MeteoSwiss SwissMetNet 10-minute CSV (times are UTC). */
export function parseSwissMetNet(csv, station) {
  const [head, ...rows] = csv.trim().split(/\r?\n/).map((line) => line.split(";"));
  const at = (row, name) => num(row[head.indexOf(name)]);
  const row = rows.reverse().find((r) => at(r, "tre200s0") !== null);
  if (!row) return null;
  const [, d, m, y, time] = /^(\d\d)\.(\d\d)\.(\d{4}) (\d\d:\d\d)$/.exec(row[1]);
  return measuredObservation(station, "meteoswiss", `${y}-${m}-${d}T${time}:00Z`, {
    temperatureC: at(row, "tre200s0"),
    dewpointC: at(row, "tde200s0"),
    humidityPct: at(row, "ure200s0"),
    pressureHpa: at(row, "prestas0"),
    windDirectionDeg: at(row, "dkl010z0"),
    windSpeedKmh: at(row, "fu3010z0"),
    windGustKmh: at(row, "fu3010z1")
  });
}

/** Latest row with a temperature of a NOAA GHCNh station file (times are UTC, wind in m/s). */
export function parseGhcnh(psv, station) {
  const [head, ...rows] = psv.trim().split(/\r?\n/).map((line) => line.split("|"));
  const at = (row, name) => num(row[head.indexOf(name)]);
  const kmh = (ms) => (ms === null ? null : Number((ms * 3.6).toFixed(1)));
  const row = rows.reverse().find((r) => at(r, "temperature") !== null);
  if (!row) return null;
  const temperatureC = at(row, "temperature");
  const dewpointC = at(row, "dew_point_temperature");
  return measuredObservation(station, "noaa-isd-ghcnh", `${row[head.indexOf("DATE")]}Z`, {
    temperatureC,
    dewpointC,
    humidityPct: at(row, "relative_humidity") ?? calculateRelativeHumidity(temperatureC, dewpointC),
    pressureHpa: at(row, "station_level_pressure"),
    windDirectionDeg: at(row, "wind_direction"),
    windSpeedKmh: kmh(at(row, "wind_speed")),
    windGustKmh: kmh(at(row, "wind_gust"))
  });
}

/** GHCNh ids of stations without METAR reports. */
const GHCNH_IDS = { "GHCN-MLO": "USW00021514" };

async function fetchText(url, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

/** Replaces every bundled sample by a current observation of the same station. */
export async function refreshSeed({ fetchImpl } = {}) {
  const seed = JSON.parse(fs.readFileSync(DEFAULT_SEED_PATH, "utf8"));
  const client = createWeatherStations();
  const fresh = new Map();

  const metar = seed.stations.filter((s) => s.icaoId && s.network !== "met-norway");
  const byIcao = new Map();
  for (let i = 0; i < metar.length; i += 40) {
    for (const o of await fetchLiveMetar(metar.slice(i, i + 40).map((s) => s.icaoId), { fetchImpl })) {
      byIcao.set(o.stationId, o);
    }
  }
  const late = metar.filter((s) => !byIcao.has(s.icaoId)).map((s) => s.icaoId);
  if (late.length > 0) {
    // Stations that skipped the current cycle: take their latest report of the last two days.
    const url = `https://aviationweather.gov/api/data/metar?ids=${late.join(",")}&format=json&hours=48`;
    const text = await (await fetchAllowed(url, { fetchImpl })).text();
    for (const o of (text.trim() ? JSON.parse(text) : []).map((item) => parseMetarObservation(item))) {
      if (!byIcao.has(o.stationId) || byIcao.get(o.stationId).observedAt < o.observedAt) byIcao.set(o.stationId, o);
    }
  }
  for (const s of metar) if (byIcao.has(s.icaoId)) fresh.set(s.stationId, byIcao.get(s.icaoId));

  for (const s of seed.stations.filter((x) => !metar.includes(x))) {
    if (s.network === "meteoswiss") {
      const code = s.stationId.replace("MSW-", "").toLowerCase();
      const url = `https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/${code}/ogd-smn_${code}_t_now.csv`;
      fresh.set(s.stationId, parseSwissMetNet(await fetchText(url, fetchImpl), s));
    } else if (GHCNH_IDS[s.stationId]) {
      const year = new Date().getUTCFullYear();
      const url = `https://www.ncei.noaa.gov/oa/global-historical-climatology-network/hourly/access/by-year/${year}/psv/GHCNh_${GHCNH_IDS[s.stationId]}_${year}.psv`;
      fresh.set(s.stationId, parseGhcnh(await fetchText(url, fetchImpl), s));
    } else {
      const { fallback, fallbackReason, ...o } = await client.getLatestObservation(s.stationId, { live: true, fetchImpl });
      if (!fallback) fresh.set(s.stationId, o);
    }
  }

  const missing = seed.stations.filter((s) => !fresh.get(s.stationId)).map((s) => s.stationId);
  if (missing.length > 0) throw new Error(`No current observation for ${missing.join(", ")}; nothing written`);

  for (const s of seed.stations) {
    s.sampleObservation = { ...fresh.get(s.stationId), stationId: s.stationId, isLive: false };
  }
  seed.generatedAt = new Date().toISOString();
  const seedText = `${JSON.stringify(seed, null, 2)}\n`;
  const sourcesPath = path.join(ROOT_DIR, "data", "SOURCES.json");
  const sourcesText = fs
    .readFileSync(sourcesPath, "utf8")
    .replace(/("generatedAt": ")[^"]*"/, `$1${seed.generatedAt}"`);
  const python = path.join(ROOT_DIR, "python", "shadojus_weather_stations", "data");
  for (const file of [DEFAULT_SEED_PATH, path.join(ROOT_DIR, "docs", "stations.json"), path.join(python, "seed.json")]) {
    fs.writeFileSync(file, seedText, "utf8");
  }
  for (const file of [sourcesPath, path.join(python, "SOURCES.json")]) fs.writeFileSync(file, sourcesText, "utf8");
  return { stationCount: seed.stations.length, generatedAt: seed.generatedAt };
}

export async function buildStationDatabase(options = {}) {
  const seedPath = options.seedPath ?? DEFAULT_SEED_PATH;
  const outputPath = options.outputPath ?? DEFAULT_OUTPUT_PATH;
  const dryRun = Boolean(options.dryRun);
  const refreshLive = Boolean(options.refreshLive);

  const seedRaw = fs.readFileSync(seedPath);
  const seedSha256 = sha256Buffer(seedRaw);
  const seedDoc = JSON.parse(seedRaw.toString("utf8"));
  const stations = Array.isArray(seedDoc) ? seedDoc : seedDoc.stations ?? [];

  if (stations.length === 0) {
    throw new Error("Seed catalog contains 0 stations");
  }

  const seenIds = new Set();
  for (let i = 0; i < stations.length; i += 1) {
    validateStationRecord(stations[i], i);
    if (seenIds.has(stations[i].stationId)) {
      throw new Error(`Duplicate stationId in seed catalog: ${stations[i].stationId}`);
    }
    seenIds.add(stations[i].stationId);
  }

  const enrichedStations = structuredClone(stations);
  if (refreshLive) {
    const icaoStations = enrichedStations.filter((s) => s.icaoId);
    const batchSize = 40;
    for (let i = 0; i < icaoStations.length; i += batchSize) {
      const batchIds = icaoStations.slice(i, i + batchSize).map((s) => s.icaoId);
      try {
        const liveList = await fetchLiveMetar(batchIds, { fetchImpl: options.fetchImpl });
        const byIcao = new Map(liveList.map((o) => [o.stationId.toUpperCase(), o]));
        for (const st of icaoStations.slice(i, i + batchSize)) {
          const hit = byIcao.get(st.icaoId.toUpperCase());
          if (hit) {
            st.sampleObservation = { ...hit, stationId: st.stationId, isLive: false };
          }
        }
      } catch {
        // Keep baseline sample observations if upstream unreachable
      }
    }
  }

  const targetDbTarget = dryRun ? ":memory:" : outputPath;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath);
    }
  }

  const db = new DatabaseSync(targetDbTarget);
  const builtAt = new Date().toISOString();

  try {
    db.exec("PRAGMA journal_mode = DELETE;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec(SQLITE_SCHEMA_SQL);

    const insertStation = db.prepare(`
      INSERT INTO stations (
        station_id, icao_id, wmo_id, name, country, continent,
        lat, lng, elevation_m, network, sensors_json, license, sample_observation_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertMeta = db.prepare(`
      INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)
    `);

    db.exec("BEGIN TRANSACTION;");
    try {
      for (const st of enrichedStations) {
        insertStation.run(
          st.stationId,
          st.icaoId ?? null,
          st.wmoId ?? null,
          st.name,
          st.country.toUpperCase(),
          st.continent ?? "UN",
          st.lat,
          st.lng,
          st.elevationM ?? 0,
          st.network,
          JSON.stringify(st.sensors ?? []),
          st.license,
          JSON.stringify(st.sampleObservation)
        );
      }

      insertMeta.run("schemaVersion", String(seedDoc.schemaVersion ?? "1.0.0"));
      insertMeta.run("generatedAt", builtAt);
      insertMeta.run("stationCount", String(enrichedStations.length));
      insertMeta.run("seedSha256", seedSha256);
      db.exec("COMMIT;");
    } catch (txErr) {
      db.exec("ROLLBACK;");
      throw txErr;
    }
  } finally {
    db.close();
  }

  if (dryRun) {
    return {
      dryRun: true,
      stationCount: enrichedStations.length,
      seedSha256,
      outputPath,
      manifestPath: `${outputPath}.manifest.json`,
      sqliteBytes: 0,
      sqliteSha256: null
    };
  }

  const dbBuffer = fs.readFileSync(outputPath);
  const sqliteSha256 = sha256Buffer(dbBuffer);
  const manifestPath = `${outputPath}.manifest.json`;
  const manifest = {
    schemaVersion: "1.0.0",
    builtAt,
    stationCount: enrichedStations.length,
    seedSha256,
    sqliteFile: path.basename(outputPath),
    sqliteBytes: dbBuffer.byteLength,
    sqliteSha256
  };

  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  return {
    dryRun: false,
    stationCount: enrichedStations.length,
    seedSha256,
    outputPath,
    manifestPath,
    sqliteBytes: dbBuffer.byteLength,
    sqliteSha256
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(fs.realpathSync(process.argv[1])).href ===
      pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help) {
      process.stdout.write(HELP_TEXT);
      process.exit(0);
    }

    if (args.refreshSeed) {
      const { stationCount, generatedAt } = await refreshSeed();
      process.stdout.write(`Refreshed ${stationCount} stations in data/seed.json and its copies (${generatedAt})\n`);
      process.exit(0);
    }

    const result = await buildStationDatabase(args);
    if (result.dryRun) {
      process.stdout.write(
        `[dry-run] Validated ${result.stationCount} stations (seed SHA-256: ${result.seedSha256.slice(0, 12)}...)\n`
      );
    } else {
      process.stdout.write(
        `Built ${result.outputPath} (${result.stationCount} stations, ${(result.sqliteBytes / 1024).toFixed(1)} KB, SHA-256: ${result.sqliteSha256.slice(0, 12)}...)\n`
      );
    }
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
