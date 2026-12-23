import { cleanUpstreamText, fetchAllowed } from "./http.mjs";
import { calculateRelativeHumidity } from "./metar.mjs";

const SYMBOL_MAP = Object.freeze({
  __proto__: null,
  clearsky: "Clear",
  fair: "Fair",
  partlycloudy: "Partly Cloudy",
  cloudy: "Overcast",
  fog: "Fog",
  lightrain: "Light Rain",
  rain: "Rain",
  heavyrain: "Heavy Rain",
  lightrainshowers: "Light Rain Showers",
  rainshowers: "Rain Showers",
  heavyrainshowers: "Heavy Rain Showers",
  lightsleet: "Light Sleet",
  sleet: "Sleet",
  heavysleet: "Heavy Sleet",
  lightsnow: "Light Snow",
  snow: "Snow",
  heavysnow: "Heavy Snow",
  lightsnowshowers: "Light Snow Showers",
  snowshowers: "Snow Showers",
  heavysnowshowers: "Heavy Snow Showers",
  rainandthunder: "Thunderstorm with Rain",
  snowandthunder: "Thunderstorm with Snow"
});

function calculateDewpointC(tempC, humidityPct) {
  if (!Number.isFinite(tempC) || !Number.isFinite(humidityPct) || humidityPct <= 0) {
    return null;
  }
  const rh = Math.max(1, Math.min(100, humidityPct));
  const a = 17.625;
  const b = 243.04;
  const gamma = Math.log(rh / 100) + (a * tempC) / (b + tempC);
  return Number(((b * gamma) / (a - gamma)).toFixed(1));
}

function mapCloudPercent(pct) {
  if (!Number.isFinite(pct)) return "SCT";
  if (pct <= 5) return "CLR";
  if (pct <= 25) return "FEW";
  if (pct <= 55) return "SCT";
  if (pct <= 87) return "BKN";
  return "OVC";
}

function humanizeSymbol(symbolCode, cloudCover) {
  if (typeof symbolCode === "string" && symbolCode.trim()) {
    const base = cleanUpstreamText(symbolCode, 64).toLowerCase().replace(/_(day|night|polartwilight)$/, "");
    if (SYMBOL_MAP[base]) return SYMBOL_MAP[base];
    return base.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
  }
  const fallbackMap = {
    CLR: "Clear",
    FEW: "Fair",
    SCT: "Partly Cloudy",
    BKN: "Mostly Cloudy",
    OVC: "Overcast"
  };
  return fallbackMap[cloudCover] ?? "Fair";
}

/**
 * Parses a MET Norway Locationforecast 2.0 compact JSON document into an Observation.
 *
 * @param {Record<string, any>} payload
 * @param {{ stationId?: string, nowMs?: number }} [options]
 */
export function parseMetNorwayForecast(payload, options = {}) {
  const series = payload?.properties?.timeseries;
  if (!Array.isArray(series) || series.length === 0) {
    throw new Error("MET Norway response contains no timeseries entries");
  }

  const nowMs = options.nowMs ?? Date.now();
  let chosen = series[0];
  let bestDelta = Math.abs(Date.parse(series[0]?.time ?? "") - nowMs);
  for (let i = 1; i < Math.min(series.length, 12); i += 1) {
    const delta = Math.abs(Date.parse(series[i]?.time ?? "") - nowMs);
    if (Number.isFinite(delta) && delta < bestDelta) {
      bestDelta = delta;
      chosen = series[i];
    }
  }

  const details = chosen?.data?.instant?.details ?? {};
  const temperatureC = Number.isFinite(details.air_temperature)
    ? Number(details.air_temperature)
    : null;
  const rawRh = Number.isFinite(details.relative_humidity)
    ? Number(details.relative_humidity)
    : null;
  const dewpointC = Number.isFinite(details.dew_point_temperature)
    ? Number(details.dew_point_temperature)
    : calculateDewpointC(temperatureC, rawRh);
  const humidityPct =
    rawRh !== null
      ? Math.round(rawRh)
      : calculateRelativeHumidity(temperatureC, dewpointC);
  const pressureHpa = Number.isFinite(details.air_pressure_at_sea_level)
    ? Number(Number(details.air_pressure_at_sea_level).toFixed(1))
    : null;
  const windDirectionDeg = Number.isFinite(details.wind_from_direction)
    ? Math.round(Number(details.wind_from_direction))
    : null;

  const windMs = Number.isFinite(details.wind_speed) ? Number(details.wind_speed) : null;
  const windSpeedKmh = windMs !== null ? Number((windMs * 3.6).toFixed(1)) : null;
  const windSpeedKt = windMs !== null ? Number((windMs * 1.94384).toFixed(1)) : null;
  const gustMs = Number.isFinite(details.wind_speed_of_gust)
    ? Number(details.wind_speed_of_gust)
    : null;
  const windGustKmh = gustMs !== null ? Number((gustMs * 3.6).toFixed(1)) : null;

  const cloudCover = mapCloudPercent(
    Number.isFinite(details.cloud_area_fraction) ? Number(details.cloud_area_fraction) : NaN
  );
  const symbolCode =
    chosen?.data?.next_1_hours?.summary?.symbol_code ??
    chosen?.data?.next_6_hours?.summary?.symbol_code ??
    chosen?.data?.next_12_hours?.summary?.symbol_code ??
    null;

  const dt = new Date(chosen?.time ?? Date.now());
  const observedAt = Number.isNaN(dt.getTime()) ? new Date().toISOString() : dt.toISOString();

  return {
    stationId: String(options.stationId ?? "UNKNOWN"),
    observedAt,
    source: "met-norway",
    isLive: true,
    temperatureC,
    dewpointC,
    humidityPct,
    pressureHpa,
    windDirectionDeg,
    windSpeedKt,
    windSpeedKmh,
    windGustKmh,
    visibilityM: null,
    cloudCover,
    condition: humanizeSymbol(symbolCode, cloudCover),
    rawMetar: null
  };
}

/**
 * Fetches live telemetry for a MET Norway station via Locationforecast 2.0 compact
 * (`https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=...&lon=...`)
 * using the mandatory descriptive `User-Agent`.
 *
 * @param {number} lat
 * @param {number} lng
 * @param {{ stationId?: string, altitude?: number, fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function fetchLiveMetNorway(lat, lng, options = {}) {
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (!Number.isFinite(nLat) || !Number.isFinite(nLng)) {
    throw new Error(`Invalid coordinates for MET Norway: ${lat}, ${lng}`);
  }
  const endpoint = new URL("https://api.met.no/weatherapi/locationforecast/2.0/compact");
  endpoint.searchParams.set("lat", nLat.toFixed(4));
  endpoint.searchParams.set("lon", nLng.toFixed(4));
  if (Number.isFinite(options.altitude)) {
    endpoint.searchParams.set("altitude", String(Math.round(options.altitude)));
  }

  const response = await fetchAllowed(endpoint, options);
  const payload = await response.json();
  return parseMetNorwayForecast(payload, { stationId: options.stationId });
}
