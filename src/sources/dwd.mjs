import { fetchAllowed } from "./http.mjs";
import { calculateRelativeHumidity } from "./metar.mjs";

function parseLocalizedNumber(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === "---" || trimmed === "-" || trimmed.toLowerCase() === "nan") {
    return null;
  }
  const normalized = trimmed.replace(",", ".");
  const num = Number.parseFloat(normalized);
  return Number.isFinite(num) ? num : null;
}

function parseDwdDateTime(dateStr, timeStr) {
  const dm = /^(\d{2})\.(\d{2})\.(\d{2,4})$/.exec(String(dateStr ?? "").trim());
  const tm = /^(\d{2}):(\d{2})/.exec(String(timeStr ?? "").trim());
  if (!dm) return new Date().toISOString();

  const day = Number.parseInt(dm[1], 10);
  const month = Number.parseInt(dm[2], 10) - 1;
  let year = Number.parseInt(dm[3], 10);
  if (year < 100) {
    year += 2000;
  }
  const hour = tm ? Number.parseInt(tm[1], 10) : 0;
  const minute = tm ? Number.parseInt(tm[2], 10) : 0;
  return new Date(Date.UTC(year, month, day, hour, minute, 0)).toISOString();
}

function mapCloudOctasOrPercent(val) {
  if (!Number.isFinite(val)) return "SCT";
  // DWD POI reports total cloud cover in % (0-100) or octas (0-8)
  const pct = val <= 8 ? (val / 8) * 100 : val;
  if (pct <= 5) return "CLR";
  if (pct <= 25) return "FEW";
  if (pct <= 55) return "SCT";
  if (pct <= 87) return "BKN";
  return "OVC";
}

const CLOUD_DESC = {
  CLR: "Clear",
  FEW: "Fair",
  SCT: "Partly Cloudy",
  BKN: "Mostly Cloudy",
  OVC: "Overcast"
};

/**
 * Parses Deutscher Wetterdienst (DWD) Open Data POI semicolon CSVs as well as
 * GeoSphere Austria TAWES CSV exports into normalized Observation records.
 *
 * @param {string} csvText
 * @param {{ stationId?: string, source?: string }} [options]
 */
export function parseDwdPoiCsv(csvText, options = {}) {
  const lines = String(csvText ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    throw new Error("CSV payload must contain at least a header row and one data row");
  }

  const delimiter = lines[0].includes(";") ? ";" : ",";
  const headers = lines[0]
    .split(delimiter)
    .map((h) => h.trim().replace(/^"|"$/g, "").toLowerCase());

  // DWD POI CSVs have 2 extra metadata/unit rows after the header (row 2: German label, row 3: unit)
  let dataStartIndex = 1;
  while (dataStartIndex < lines.length) {
    const probeCols = lines[dataStartIndex].split(delimiter).map((c) => c.trim());
    const first = probeCols[0] ?? "";
    // Starts with DD.MM.YY or ISO 2026-...
    if (/^\d{2}\.\d{2}\.\d{2,4}$/.test(first) || /^\d{4}-\d{2}-\d{2}/.test(first)) {
      break;
    }
    dataStartIndex += 1;
  }

  if (dataStartIndex >= lines.length) {
    throw new Error("No valid observation data rows found in CSV");
  }

  const idxOf = (...candidates) => {
    for (const name of candidates) {
      const i = headers.indexOf(name);
      if (i !== -1) return i;
    }
    return -1;
  };

  // Pick the most recent observation row (DWD POI lists newest row first right after headers;
  // GeoSphere/chronological CSVs list newest last — compare timestamps if multiple rows exist).
  const parsedRows = [];

  for (let r = dataStartIndex; r < lines.length; r += 1) {
    const cols = lines[r].split(delimiter).map((c) => c.trim().replace(/^"|"$/g, ""));
    if (cols.length < 3) continue;

    const iDate = idxOf("date", "datum");
    const iTime = idxOf("time", "zeit", "utc");
    const iIso = idxOf("timestamp", "observed_at");

    let observedAt;
    if (iIso !== -1 && cols[iIso]) {
      const dt = new Date(cols[iIso]);
      observedAt = Number.isNaN(dt.getTime()) ? new Date().toISOString() : dt.toISOString();
    } else if (iTime !== -1 && /^\d{4}-\d{2}-\d{2}/.test(cols[iTime])) {
      const dt = new Date(cols[iTime]);
      observedAt = Number.isNaN(dt.getTime()) ? new Date().toISOString() : dt.toISOString();
    } else if (iDate !== -1) {
      observedAt = parseDwdDateTime(cols[iDate], iTime !== -1 ? cols[iTime] : "00:00");
    } else if (/^\d{4}-\d{2}-\d{2}/.test(cols[0])) {
      observedAt = new Date(cols[0]).toISOString();
    } else {
      observedAt = parseDwdDateTime(cols[0], cols[1]);
    }

    const iStation = idxOf("station", "station_id", "stations_id", "wmo_id");
    const rowStationId =
      options.stationId ??
      (iStation !== -1 && cols[iStation] ? cols[iStation] : "UNKNOWN");

    const isGeoSphereFormat = idxOf("tl") !== -1 || options.source === "geosphere-austria";
    const source = options.source ?? (isGeoSphereFormat ? "geosphere-austria" : "dwd-cdc-poi");

    const temperatureC = parseLocalizedNumber(
      cols[idxOf("temperature_air_mean_200", "temperature_air_200", "tl", "tre200s0", "temp", "temperature")]
    );
    const dewpointC = parseLocalizedNumber(
      cols[idxOf("dew_point_temperature_200", "tp", "tde200s0", "dewpoint", "dewp")]
    );
    const rawHumidity = parseLocalizedNumber(
      cols[idxOf("relative_humidity", "rf", "ure200s0", "humidity")]
    );
    const pressureHpa = parseLocalizedNumber(
      cols[idxOf("pressure_air_sea_level", "pressure_air_site", "pred", "p", "prestas0", "pressure")]
    );
    const windDirectionDeg = parseLocalizedNumber(
      cols[idxOf("wind_direction", "dd", "dkl010z0", "wdir")]
    );

    // Note: DWD POI wind_speed is in km/h; GeoSphere `ff` is in m/s
    const iDwdWind = idxOf("wind_speed", "fkl010z0_kmh");
    const iMsWind = idxOf("ff", "wind_speed_ms", "fkl010z0");
    let windSpeedKmh = null;
    if (iDwdWind !== -1) {
      windSpeedKmh = parseLocalizedNumber(cols[iDwdWind]);
    } else if (iMsWind !== -1) {
      const ms = parseLocalizedNumber(cols[iMsWind]);
      windSpeedKmh = ms !== null ? Number((ms * 3.6).toFixed(1)) : null;
    }

    const iDwdGust = idxOf("maximum_wind_speed", "wind_gust");
    const iMsGust = idxOf("ffx", "fkl010z1");
    let windGustKmh = null;
    if (iDwdGust !== -1) {
      windGustKmh = parseLocalizedNumber(cols[iDwdGust]);
    } else if (iMsGust !== -1) {
      const ms = parseLocalizedNumber(cols[iMsGust]);
      windGustKmh = ms !== null ? Number((ms * 3.6).toFixed(1)) : null;
    }

    const windSpeedKt =
      windSpeedKmh !== null ? Number((windSpeedKmh / 1.852).toFixed(1)) : null;

    // DWD visibility is in km (e.g., 35,0 or 4,5), convert to meters if <= 100
    const rawVis = parseLocalizedNumber(cols[idxOf("visibility", "visibility_m")]);
    let visibilityM = null;
    if (rawVis !== null) {
      visibilityM = rawVis <= 120 ? Math.min(9999, Math.round(rawVis * 1000)) : Math.round(rawVis);
    }

    const rawCloud = parseLocalizedNumber(cols[idxOf("cloud_cover_total", "cloud_cover")]);
    const cloudCover = mapCloudOctasOrPercent(rawCloud);
    const humidityPct =
      rawHumidity !== null
        ? Math.round(rawHumidity)
        : calculateRelativeHumidity(temperatureC, dewpointC);

    parsedRows.push({
      stationId: String(rowStationId),
      observedAt,
      source,
      isLive: true,
      temperatureC,
      dewpointC,
      humidityPct,
      pressureHpa,
      windDirectionDeg: windDirectionDeg !== null ? Math.round(windDirectionDeg) : null,
      windSpeedKt,
      windSpeedKmh,
      windGustKmh,
      visibilityM,
      cloudCover,
      condition: CLOUD_DESC[cloudCover] ?? "Fair",
      rawMetar: null
    });
  }

  if (parsedRows.length === 0) {
    throw new Error("Could not parse any valid weather rows from CSV");
  }

  parsedRows.sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
  return parsedRows[0];
}

/**
 * Fetches live DWD Open Data POI CSV report for a 5-digit WMO station ID.
 *
 * @param {string} wmoId
 * @param {{ stationId?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function fetchLiveDwdPoi(wmoId, options = {}) {
  const cleanWmo = String(wmoId ?? "").trim();
  if (!/^[0-9A-Z]{4,6}$/.test(cleanWmo)) {
    throw new Error(`Invalid DWD WMO station ID: ${cleanWmo}`);
  }
  const url = `https://opendata.dwd.de/weather/weather_reports/poi/${cleanWmo}-BEOB.csv`;
  const response = await fetchAllowed(url, options);
  const csvText = await response.text();
  return parseDwdPoiCsv(csvText, {
    stationId: options.stationId ?? `DWD-${cleanWmo}`,
    source: "dwd-cdc-poi"
  });
}

/**
 * Fetches live GeoSphere Austria TAWES 10-minute telemetry in CSV format.
 *
 * @param {string} wmoOrTawesId
 * @param {{ stationId?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function fetchLiveGeoSphere(wmoOrTawesId, options = {}) {
  const cleanId = String(wmoOrTawesId ?? "").trim();
  if (!/^[0-9]{3,6}$/.test(cleanId)) {
    throw new Error(`Invalid GeoSphere station ID: ${cleanId}`);
  }
  const endpoint = new URL(
    "https://dataset.api.hub.geosphere.at/v1/station/current/tawes-v1-10min"
  );
  endpoint.searchParams.set("parameters", "TL,TP,RF,P,PRED,DD,FF,FFX");
  endpoint.searchParams.set("station_ids", cleanId);
  endpoint.searchParams.set("output_format", "csv");

  const response = await fetchAllowed(endpoint, options);
  const csvText = await response.text();
  return parseDwdPoiCsv(csvText, {
    stationId: options.stationId ?? `GSA-${cleanId}`,
    source: "geosphere-austria"
  });
}
