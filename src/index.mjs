import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import {
  ALLOWED_HOSTS,
  USER_AGENT,
  assertAllowedUrl,
  fetchAllowed
} from "./sources/http.mjs";
import {
  calculateRelativeHumidity,
  fetchLiveMetar,
  parseMetarObservation,
  parseMetarText
} from "./sources/metar.mjs";
import {
  fetchLiveDwdPoi,
  fetchLiveGeoSphere,
  parseDwdPoiCsv
} from "./sources/dwd.mjs";
import {
  fetchLiveMetNorway,
  parseMetNorwayForecast
} from "./sources/metno.mjs";
import {
  haversineKm,
  openStationDatabase,
  validateCoordinates
} from "./sqlite.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SEED_PATH = path.resolve(__dirname, "../data/seed.json");
const DEFAULT_WORLD_GZ_PATH = path.resolve(__dirname, "./data/stations-world.json.gz");
const DEFAULT_SOURCES_PATH = path.resolve(__dirname, "../data/SOURCES.json");
const DEFAULT_DB_PATH = path.resolve(__dirname, "../data/stations.sqlite");

let cachedDefaultClient = null;
let cachedWorldStations = null;

function loadJsonFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

/**
 * Loads the bundled global 8,800+ station registry (`src/data/stations-world.json.gz`),
 * enriched with curated seed observations where available.
 */
export function loadWorldStations(worldPath = DEFAULT_WORLD_GZ_PATH) {
  if (worldPath === DEFAULT_WORLD_GZ_PATH && cachedWorldStations) {
    return cachedWorldStations.map((s) => structuredClone(s));
  }
  const seedDoc = loadJsonFile(DEFAULT_SEED_PATH);
  const seedList = Array.isArray(seedDoc) ? seedDoc : seedDoc.stations ?? [];
  const seedById = new Map(seedList.map((s) => [String(s.stationId).toUpperCase(), s]));
  const doc = JSON.parse(zlib.gunzipSync(fs.readFileSync(worldPath)).toString("utf8"));
  const stations = (doc.stations ?? []).map((row) => {
    const [stationId, icaoId, wmoId, name, country, continent, lat, lon, elevationM, net] = row;
    const hit = seedById.get(String(stationId).toUpperCase());
    return {
      stationId,
      icaoId: icaoId || null,
      wmoId: wmoId || null,
      name,
      country,
      continent: continent || "",
      lat,
      lng: lon,
      elevationM: elevationM ?? null,
      network: net || "aviationweather-metar",
      license: hit?.license ?? "Public Domain",
      sampleObservation: hit?.sampleObservation ?? null
    };
  });
  if (worldPath === DEFAULT_WORLD_GZ_PATH) cachedWorldStations = stations;
  return stations.map((s) => structuredClone(s));
}

function scoreStationMatch(station, queryLower, tokens) {
  const idLower = station.stationId.toLowerCase();
  const icaoLower = (station.icaoId ?? "").toLowerCase();
  const wmoLower = (station.wmoId ?? "").toLowerCase();
  const nameLower = station.name.toLowerCase();
  const countryLower = station.country.toLowerCase();
  const networkLower = station.network.toLowerCase();

  if (idLower === queryLower || icaoLower === queryLower || wmoLower === queryLower) {
    return 100;
  }
  if (idLower.startsWith(queryLower) || icaoLower.startsWith(queryLower)) {
    return 85;
  }
  if (nameLower.startsWith(queryLower)) {
    return 75;
  }
  if (nameLower.includes(queryLower)) {
    return 60;
  }

  const haystack = `${idLower} ${icaoLower} ${wmoLower} ${nameLower} ${countryLower} ${networkLower}`;
  for (const tok of tokens) {
    if (!haystack.includes(tok)) {
      return 0;
    }
  }
  return 40;
}

/**
 * Creates a WeatherStations client backed either by an optional `node:sqlite`
 * database (`dbPath`) or by the curated offline `seed.json` catalog.
 *
 * @param {{
 *   dbPath?: string,
 *   seedPath?: string,
 *   sourcesPath?: string,
 *   fetchImpl?: typeof fetch
 * }} [options]
 */
export function createWeatherStations(options = {}) {
  const sourcesPath = options.sourcesPath ?? DEFAULT_SOURCES_PATH;
  const sourcesDoc = loadJsonFile(sourcesPath);
  const sourcesList = Array.isArray(sourcesDoc.sources) ? sourcesDoc.sources : [];

  const resolvedDbPath =
    options.dbPath ??
    (!options.seedPath && fs.existsSync(DEFAULT_DB_PATH) ? DEFAULT_DB_PATH : null);

  const sqliteStore = resolvedDbPath && fs.existsSync(resolvedDbPath)
    ? openStationDatabase(resolvedDbPath)
    : null;

  let memoryStations = null;
  const ensureMemoryStations = () => {
    if (!memoryStations) {
      if (options.world && fs.existsSync(DEFAULT_WORLD_GZ_PATH)) {
        memoryStations = loadWorldStations();
      } else if (sqliteStore) {
        memoryStations = sqliteStore.getAllStations();
      } else {
        const seedDoc = loadJsonFile(options.seedPath ?? DEFAULT_SEED_PATH);
        memoryStations = Array.isArray(seedDoc) ? seedDoc : seedDoc.stations ?? [];
      }
    }
    return memoryStations;
  };

  function listSources() {
    return sourcesList.map((src) => ({ ...src, formats: [...(src.formats ?? [])] }));
  }

  function getStation(id) {
    const rawId = String(id ?? "").trim();
    if (!rawId) return null;

    if (sqliteStore) {
      const hit = sqliteStore.getStation(rawId);
      if (hit) return hit;
      if (rawId.toUpperCase().replace(/^GSA-/, "") === "11343") {
        return sqliteStore.getStation("GSA-11146");
      }
      return null;
    }

    const upper = rawId.toUpperCase();
    const stripped = upper.replace(/^(DWD|GSA|METNO|MSW|GHCN)-/, "");
    const aliasWmo = stripped === "11343" ? "11146" : null;
    const stations = ensureMemoryStations();

    for (const st of stations) {
      if (
        st.stationId.toUpperCase() === upper ||
        (st.icaoId && st.icaoId.toUpperCase() === upper) ||
        (st.wmoId && st.wmoId.toUpperCase() === upper) ||
        (aliasWmo && st.wmoId && st.wmoId.toUpperCase() === aliasWmo)
      ) {
        return structuredClone(st);
      }
    }

    if (stripped !== upper) {
      for (const st of stations) {
        if (
          st.stationId.toUpperCase() === stripped ||
          (st.wmoId && st.wmoId.toUpperCase() === stripped)
        ) {
          return structuredClone(st);
        }
      }
    }

    return null;
  }

  function stationsNear(lat, lng, queryOptions = {}) {
    const coords = validateCoordinates(lat, lng);
    const radiusKm = Number.isFinite(Number(queryOptions.radiusKm))
      ? Math.max(0.1, Number(queryOptions.radiusKm))
      : 100;
    const limit = Number.isFinite(Number(queryOptions.limit))
      ? Math.max(1, Math.min(500, Math.trunc(Number(queryOptions.limit))))
      : 20;
    const countryFilter = queryOptions.country
      ? String(queryOptions.country).trim().toUpperCase()
      : null;
    const networkFilter = queryOptions.network
      ? String(queryOptions.network).trim().toLowerCase()
      : null;

    const latDelta = Math.min(180, radiusKm / 110.574 + 0.5);
    const candidates = sqliteStore
      ? sqliteStore.stationsWithinLatBand(coords.lat - latDelta, coords.lat + latDelta)
      : ensureMemoryStations();

    const matches = [];
    for (const st of candidates) {
      if (countryFilter && st.country.toUpperCase() !== countryFilter) continue;
      if (networkFilter && st.network.toLowerCase() !== networkFilter) continue;

      const dist = haversineKm(coords.lat, coords.lng, st.lat, st.lng);
      if (dist <= radiusKm) {
        matches.push({
          ...structuredClone(st),
          distanceKm: Number(dist.toFixed(2))
        });
      }
    }

    matches.sort((a, b) => a.distanceKm - b.distanceKm || a.stationId.localeCompare(b.stationId));
    return matches.slice(0, limit);
  }

  function searchStations(query = "", queryOptions = {}) {
    const qNorm = String(query ?? "").trim().toLowerCase();
    const tokens = qNorm.split(/\s+/).filter(Boolean);
    const countryFilter = queryOptions.country
      ? String(queryOptions.country).trim().toUpperCase()
      : null;
    const networkFilter = queryOptions.network
      ? String(queryOptions.network).trim().toLowerCase()
      : null;
    const limit = Number.isFinite(Number(queryOptions.limit))
      ? Math.max(1, Math.min(500, Math.trunc(Number(queryOptions.limit))))
      : 25;

    const stations = ensureMemoryStations();
    const scored = [];

    for (const st of stations) {
      if (countryFilter && st.country.toUpperCase() !== countryFilter) continue;
      if (networkFilter && st.network.toLowerCase() !== networkFilter) continue;

      if (!qNorm) {
        scored.push({ score: 1, station: st });
        continue;
      }

      const score = scoreStationMatch(st, qNorm, tokens);
      if (score > 0) {
        scored.push({ score, station: st });
      }
    }

    scored.sort(
      (a, b) => b.score - a.score || a.station.stationId.localeCompare(b.station.stationId)
    );
    return scored.slice(0, limit).map((entry) => structuredClone(entry.station));
  }

  async function getLatestObservation(id, obsOptions = {}) {
    const live = Boolean(obsOptions.live);
    const fetchImpl = obsOptions.fetchImpl ?? options.fetchImpl ?? globalThis.fetch;
    const timeoutMs = obsOptions.timeoutMs ?? 15000;
    const station = getStation(id);

    if (!station) {
      // Allow ad-hoc live METAR fetch for valid 4-letter ICAO codes not in seed catalog
      const candidateIcao = String(id ?? "").trim().toUpperCase();
      if (live && /^[A-Z0-9]{4}$/.test(candidateIcao)) {
        try {
          const liveObs = await fetchLiveMetar([candidateIcao], { fetchImpl, timeoutMs });
          if (liveObs.length > 0) {
            return { ...liveObs[0], isLive: true, fallback: false };
          }
        } catch {
          return null;
        }
      }
      return null;
    }

    const baseline = {
      ...structuredClone(station.sampleObservation),
      stationId: station.stationId,
      isLive: false,
      fallback: false
    };

    if (!live) {
      return baseline;
    }

    try {
      if (station.network === "met-norway") {
        const metObs = await fetchLiveMetNorway(station.lat, station.lng, {
          stationId: station.stationId,
          altitude: station.elevationM,
          fetchImpl,
          timeoutMs
        });
        return { ...metObs, stationId: station.stationId, isLive: true, fallback: false };
      }
      if (station.icaoId) {
        const liveList = await fetchLiveMetar([station.icaoId], { fetchImpl, timeoutMs });
        if (liveList.length > 0) {
          return {
            ...liveList[0],
            stationId: station.stationId,
            isLive: true,
            fallback: false
          };
        }
      } else if (station.network === "dwd-cdc-poi" && station.wmoId) {
        const dwdObs = await fetchLiveDwdPoi(station.wmoId, {
          stationId: station.stationId,
          elevationM: station.elevationM,
          fetchImpl,
          timeoutMs
        });
        return { ...dwdObs, stationId: station.stationId, isLive: true, fallback: false };
      } else if (station.network === "geosphere-austria" && (station.wmoId || station.stationId)) {
        const gsaObs = await fetchLiveGeoSphere(station.wmoId ?? station.stationId, {
          stationId: station.stationId,
          fetchImpl,
          timeoutMs
        });
        return { ...gsaObs, stationId: station.stationId, isLive: true, fallback: false };
      }
    } catch (err) {
      return {
        ...baseline,
        fallback: true,
        fallbackReason: err instanceof Error ? err.message : String(err)
      };
    }

    return {
      ...baseline,
      fallback: true,
      fallbackReason: "No live telemetry feed returned an observation"
    };
  }

  function countStations() {
    return ensureMemoryStations().length;
  }

  function close() {
    if (sqliteStore) {
      sqliteStore.close();
    }
  }

  return {
    backend: sqliteStore ? "sqlite" : "seed",
    listSources,
    getStation,
    stationsNear,
    searchStations,
    getLatestObservation,
    countStations,
    close
  };
}

function getDefaultClient() {
  if (!cachedDefaultClient) {
    cachedDefaultClient = createWeatherStations();
  }
  return cachedDefaultClient;
}

export function stationsNear(lat, lng, options) {
  return getDefaultClient().stationsNear(lat, lng, options);
}

export function getStation(id) {
  return getDefaultClient().getStation(id);
}

export function searchStations(query, options) {
  return getDefaultClient().searchStations(query, options);
}

export function getLatestObservation(id, options) {
  return getDefaultClient().getLatestObservation(id, options);
}

export function listSources() {
  return getDefaultClient().listSources();
}

export {
  ALLOWED_HOSTS,
  USER_AGENT,
  assertAllowedUrl,
  calculateRelativeHumidity,
  fetchAllowed,
  fetchLiveDwdPoi,
  fetchLiveGeoSphere,
  fetchLiveMetNorway,
  fetchLiveMetar,
  haversineKm,
  openStationDatabase,
  parseDwdPoiCsv,
  parseMetNorwayForecast,
  parseMetarObservation,
  parseMetarText
};
