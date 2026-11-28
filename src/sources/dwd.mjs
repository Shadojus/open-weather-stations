import { fetchAllowed } from "./http.mjs";
import { calculateRelativeHumidity } from "./metar.mjs";

const DWD_MOUNTAIN_ELEVATION_M = Object.freeze({
  "10961": 2964, // Zugspitze
  "10453": 1134, // Brocken
  "10962": 977,  // Hohenpeissenberg
  "10908": 1493, // Feldberg/Schwarzwald
  "10791": 1436, // Grosser Arber
  "10578": 1215  // Fichtelberg
});

const GEOSPHERE_WMO_TO_TAWES = Object.freeze({
  "11146": "11343" // Hoher Sonnblick WMO 11146 -> GeoSphere TAWES 11343
});

const DWD_PRESENT_WEATHER = Object.freeze({
  1: "Clear",
  2: "Fair",
  3: "Partly Cloudy",
  4: "Overcast",
  5: "Fog",
  6: "Freezing Fog",
  7: "Light Rain",
  8: "Rain",
  9: "Heavy Rain",
  10: "Freezing Rain",
  11: "Heavy Freezing Rain",
  12: "Sleet",
  13: "Heavy Sleet",
  14: "Light Snow",
  15: "Snow",
  16: "Heavy Snow",
  17: "Ice Pellets",
  18: "Rain Showers",
  19: "Heavy Rain Showers",
  20: "Sleet Showers",
  21: "Heavy Sleet Showers",
  22: "Snow Showers",
  23: "Heavy Snow Showers",
  24: "Hail Showers",
  25: "Heavy Hail Showers",
  26: "Thunderstorm",
  27: "Heavy Thunderstorm",
  28: "Severe Thunderstorm",
  29: "Thunderstorm with Hail",
  30: "Heavy Thunderstorm with Hail",
  31: "Squalls"
});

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

function estimateBarometricPressureHpa(elevationM, tempC) {
  if (!Number.isFinite(elevationM) || elevationM <= 0) return null;
  const tKelvin = (Number.isFinite(tempC) ? tempC : 0) + 273.15;
  const ratio = 1 - (0.0065 * elevationM) / (tKelvin + 0.0065 * elevationM);
  if (ratio <= 0) return null;
  return Number((1013.25 * Math.pow(ratio, 5.255)).toFixed(1));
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
 * @param {{ stationId?: string, source?: string, elevationM?: number }} [options]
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
  const normalizeHeader = (h) =>
    h
      .trim()
      .replace(/^"|"$/g, "")
      .toLowerCase()
      .replace(/\s+/g, " ");
  const headers = lines[0].split(delimiter).map(normalizeHeader);

  // DWD POI CSVs have 2 extra metadata/unit rows after the header (row 1: WMO ID + units, row 2: German labels)
  let inferredWmoId = null;
  let unitsRow = null;
  let dataStartIndex = 1;
  while (dataStartIndex < lines.length) {
    const probeCols = lines[dataStartIndex].split(delimiter).map((c) => c.trim().replace(/^"|"$/g, ""));
    const first = probeCols[0] ?? "";
    // Starts with DD.MM.YY or ISO 2026-...
    if (/^\d{2}\.\d{2}\.\d{2,4}$/.test(first) || /^\d{4}-\d{2}-\d{2}/.test(first)) {
      break;
    }
    if (!inferredWmoId && /^\d{5}$/.test(first)) {
      inferredWmoId = first;
    }
    if ((probeCols[1] ?? "").toLowerCase() === "unit") {
      unitsRow = probeCols.map((u) => u.toLowerCase());
    }
    dataStartIndex += 1;
  }

  if (dataStartIndex >= lines.length) {
    throw new Error("No valid observation data rows found in CSV");
  }

  const idxOf = (...candidates) => {
    for (const name of candidates) {
      const target = name.toLowerCase().replace(/\s+/g, " ");
      const i = headers.indexOf(target);
      if (i !== -1) return i;
    }
    return -1;
  };

  const firstNumberFrom = (cols, ...candidates) => {
    for (const name of candidates) {
      const target = name.toLowerCase().replace(/\s+/g, " ");
      const i = headers.indexOf(target);
      if (i !== -1 && i < cols.length) {
        const val = parseLocalizedNumber(cols[i]);
        if (val !== null) return { value: val, index: i, header: target };
      }
    }
    return { value: null, index: -1, header: null };
  };

  const parsedRows = [];

  for (let r = dataStartIndex; r < lines.length; r += 1) {
    const cols = lines[r].split(delimiter).map((c) => c.trim().replace(/^"|"$/g, ""));
    if (cols.length < 3) continue;

    const iDate = idxOf("date", "datum", "surface observations");
    const iTime = idxOf("time", "zeit", "utc", "parameter description");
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
      (iStation !== -1 && cols[iStation]
        ? cols[iStation]
        : inferredWmoId
          ? `DWD-${inferredWmoId}`
          : "UNKNOWN");

    const isGeoSphereFormat = idxOf("tl") !== -1 || options.source === "geosphere-austria";
    const source = options.source ?? (isGeoSphereFormat ? "geosphere-austria" : "dwd-cdc-poi");

    const temperatureC = firstNumberFrom(
      cols,
      "dry_bulb_temperature_at_2_meter_above_ground",
      "temperature_at_2_meter_above_ground",
      "temperature_air_mean_200",
      "temperature_air_200",
      "tl",
      "tre200s0",
      "temp",
      "temperature"
    ).value;

    const dewpointC = firstNumberFrom(
      cols,
      "dew_point_temperature_at_2_meter_above_ground",
      "dew_point_temperature_200",
      "tp",
      "tde200s0",
      "dewpoint",
      "dewp"
    ).value;

    const rawHumidity = firstNumberFrom(
      cols,
      "relative_humidity",
      "rf",
      "ure200s0",
      "humidity"
    ).value;

    let pressureHpa = firstNumberFrom(
      cols,
      "pressure_reduced_to_mean_sea_level",
      "pressure_air_sea_level",
      "pressure_air_site",
      "pred",
      "p",
      "prestas0",
      "pressure"
    ).value;

    if (pressureHpa === null && source === "dwd-cdc-poi") {
      const strippedWmo = String(inferredWmoId ?? String(rowStationId).replace(/^DWD-/i, ""));
      const elevM = Number.isFinite(options.elevationM)
        ? options.elevationM
        : DWD_MOUNTAIN_ELEVATION_M[strippedWmo];
      if (Number.isFinite(elevM)) {
        pressureHpa = estimateBarometricPressureHpa(elevM, temperatureC);
      }
    }

    const windDirectionDeg = firstNumberFrom(
      cols,
      "mean_wind_direction_during_last_10 min_at_10_meters_above_ground",
      "mean_wind_direction_during_last_10_min_at_10_meters_above_ground",
      "wind_direction",
      "dd",
      "dkl010z0",
      "wdir"
    ).value;

    // DWD POI wind speeds are in km/h; GeoSphere `ff` is in m/s
    const dwdWind = firstNumberFrom(
      cols,
      "mean_wind_speed_during last_10_min_at_10_meters_above_ground",
      "mean_wind_speed_during_last_10_min_at_10_meters_above_ground",
      "maximum_wind_speed_as_10_minutes_mean_during_last_hour",
      "wind_speed",
      "fkl010z0_kmh"
    );
    const msWind = firstNumberFrom(cols, "ff", "wind_speed_ms", "fkl010z0");
    let windSpeedKmh = null;
    if (dwdWind.value !== null) {
      windSpeedKmh = dwdWind.value;
    } else if (msWind.value !== null) {
      windSpeedKmh = Number((msWind.value * 3.6).toFixed(1));
    }

    const dwdGust = firstNumberFrom(
      cols,
      "maximum_wind_speed_last_hour",
      "maximum_wind_speed_during_last_6_hours",
      "maximum_wind_speed",
      "wind_gust"
    );
    const msGust = firstNumberFrom(cols, "ffx", "fkl010z1");
    let windGustKmh = null;
    if (dwdGust.value !== null) {
      windGustKmh = dwdGust.value;
    } else if (msGust.value !== null) {
      windGustKmh = Number((msGust.value * 3.6).toFixed(1));
    }

    const windSpeedKt =
      windSpeedKmh !== null ? Number((windSpeedKmh / 1.852).toFixed(1)) : null;

    // DWD `horizontal_visibility` is in km (e.g. 75 -> 75000 m, 4,5 -> 4500 m, 0,6 -> 600 m)
    const visHit = firstNumberFrom(cols, "horizontal_visibility", "visibility", "visibility_m");
    let visibilityM = null;
    if (visHit.value !== null) {
      const unitStr = unitsRow && visHit.index !== -1 ? unitsRow[visHit.index] : "";
      if (visHit.header === "visibility_m" || unitStr === "m") {
        visibilityM = Math.round(visHit.value);
      } else if (visHit.header === "horizontal_visibility" || unitStr === "km" || visHit.value <= 200) {
        visibilityM = Math.round(visHit.value * 1000);
      } else {
        visibilityM = Math.round(visHit.value);
      }
    }

    const rawCloud = firstNumberFrom(cols, "cloud_cover_total", "cloud_cover").value;
    const cloudCover = mapCloudOctasOrPercent(rawCloud);

    const presentWx = firstNumberFrom(cols, "present_weather").value;
    const wxCondition =
      presentWx !== null ? DWD_PRESENT_WEATHER[Math.trunc(presentWx)] ?? null : null;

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
      condition: wxCondition ?? CLOUD_DESC[cloudCover] ?? "Fair",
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
 * @param {{ stationId?: string, elevationM?: number, fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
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
    source: "dwd-cdc-poi",
    elevationM: options.elevationM
  });
}

/**
 * Fetches live GeoSphere Austria TAWES 10-minute telemetry in CSV format.
 * Maps WMO station IDs (such as Hoher Sonnblick 11146 -> TAWES 11343) automatically.
 *
 * @param {string} wmoOrTawesId
 * @param {{ stationId?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function fetchLiveGeoSphere(wmoOrTawesId, options = {}) {
  const rawClean = String(wmoOrTawesId ?? "").trim().replace(/^GSA-/i, "");
  const cleanId = GEOSPHERE_WMO_TO_TAWES[rawClean] ?? rawClean;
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
    stationId: options.stationId ?? `GSA-${rawClean}`,
    source: "geosphere-austria"
  });
}
