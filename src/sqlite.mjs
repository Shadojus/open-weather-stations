import { DatabaseSync } from "node:sqlite";

const EARTH_RADIUS_KM = 6371.0088;

/**
 * Computes great-circle distance in kilometers between two WGS-84 coordinates.
 *
 * @param {number} lat1
 * @param {number} lng1
 * @param {number} lat2
 * @param {number} lng2
 * @returns {number}
 */
export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const rLat1 = toRad(lat1);
  const rLat2 = toRad(lat2);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const a = sinDLat * sinDLat + Math.cos(rLat1) * Math.cos(rLat2) * sinDLng * sinDLng;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return EARTH_RADIUS_KM * c;
}

export function validateCoordinates(lat, lng) {
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (!Number.isFinite(nLat) || nLat < -90 || nLat > 90) {
    throw new RangeError(`Latitude must be between -90 and 90 (received ${lat})`);
  }
  if (!Number.isFinite(nLng) || nLng < -180 || nLng > 180) {
    throw new RangeError(`Longitude must be between -180 and 180 (received ${lng})`);
  }
  return { lat: nLat, lng: nLng };
}

export const SQLITE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stations (
  station_id TEXT PRIMARY KEY,
  icao_id TEXT,
  wmo_id TEXT,
  name TEXT NOT NULL,
  country TEXT NOT NULL,
  continent TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  elevation_m REAL NOT NULL,
  network TEXT NOT NULL,
  sensors_json TEXT NOT NULL,
  license TEXT NOT NULL,
  sample_observation_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_stations_lat_lng ON stations (lat, lng);
CREATE INDEX IF NOT EXISTS idx_stations_icao ON stations (icao_id);
CREATE INDEX IF NOT EXISTS idx_stations_wmo ON stations (wmo_id);
CREATE INDEX IF NOT EXISTS idx_stations_country ON stations (country);
CREATE INDEX IF NOT EXISTS idx_stations_network ON stations (network);
`;

export function deserializeStationRow(row) {
  if (!row) return null;
  return {
    stationId: row.station_id,
    icaoId: row.icao_id ?? null,
    wmoId: row.wmo_id ?? null,
    name: row.name,
    country: row.country,
    continent: row.continent,
    lat: Number(row.lat),
    lng: Number(row.lng),
    elevationM: Number(row.elevation_m),
    network: row.network,
    sensors: JSON.parse(row.sensors_json),
    license: row.license,
    sampleObservation: JSON.parse(row.sample_observation_json)
  };
}

/**
 * Opens a prebuilt `node:sqlite` weather station database for fast spatial
 * and identifier queries.
 *
 * @param {string} dbPath
 */
export function openStationDatabase(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });

  const stmtById = db.prepare(`
    SELECT * FROM stations
    WHERE UPPER(station_id) = ?
       OR UPPER(icao_id) = ?
       OR UPPER(wmo_id) = ?
    LIMIT 1
  `);

  const stmtAll = db.prepare(`SELECT * FROM stations ORDER BY station_id ASC`);
  const stmtLatBand = db.prepare(`
    SELECT * FROM stations
    WHERE lat BETWEEN ? AND ?
  `);
  const stmtMeta = db.prepare(`SELECT key, value FROM metadata`);

  return {
    dbPath,
    getMetadata() {
      const rows = stmtMeta.all();
      const out = {};
      for (const r of rows) {
        out[r.key] = r.value;
      }
      return out;
    },
    getAllStations() {
      return stmtAll.all().map(deserializeStationRow);
    },
    getStation(id) {
      const norm = String(id ?? "").trim().toUpperCase();
      if (!norm) return null;
      const direct = stmtById.get(norm, norm, norm);
      if (direct) return deserializeStationRow(direct);

      const stripped = norm.replace(/^(DWD|GSA|METNO|MSW|GHCN)-/, "");
      if (stripped !== norm) {
        const fallback = stmtById.get(stripped, stripped, stripped);
        if (fallback) return deserializeStationRow(fallback);
      }
      return null;
    },
    stationsWithinLatBand(minLat, maxLat) {
      return stmtLatBand.all(minLat, maxLat).map(deserializeStationRow);
    },
    close() {
      db.close();
    }
  };
}
