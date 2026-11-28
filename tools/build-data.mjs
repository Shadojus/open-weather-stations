#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

import { fetchLiveMetar } from "../src/sources/metar.mjs";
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
