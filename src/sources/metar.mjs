import { cleanUpstreamText, fetchAllowed } from "./http.mjs";

const WX_MAP = {
  __proto__: null,
  "-RA": "Light Rain",
  RA: "Rain",
  "+RA": "Heavy Rain",
  "-DZ": "Light Drizzle",
  DZ: "Drizzle",
  "+DZ": "Heavy Drizzle",
  "-SN": "Light Snow",
  SN: "Snow",
  "+SN": "Heavy Snow",
  "-SHRA": "Light Rain Showers",
  SHRA: "Rain Showers",
  "+SHRA": "Heavy Rain Showers",
  "-SHSN": "Snow Showers",
  SHSN: "Snow Showers",
  TS: "Thunderstorm",
  TSRA: "Thunderstorm with Rain",
  "+TSRA": "Heavy Thunderstorm",
  "-TSRA": "Light Thunderstorm",
  FG: "Fog",
  FZFG: "Freezing Fog",
  MIFG: "Shallow Fog",
  BR: "Mist",
  HZ: "Haze",
  FU: "Smoke",
  DU: "Widespread Dust",
  SA: "Sand",
  SQ: "Squalls",
  GR: "Hail",
  FZRA: "Freezing Rain",
  "-FZRA": "Light Freezing Rain"
};

const CLOUD_RANK = {
  __proto__: null,
  CLR: 1,
  SKC: 1,
  NSC: 1,
  NCD: 1,
  CAVOK: 1,
  FEW: 2,
  SCT: 3,
  BKN: 4,
  OVC: 5,
  VV: 6
};

const CLOUD_CONDITION = {
  __proto__: null,
  CAVOK: "Clear",
  CLR: "Clear",
  SKC: "Clear",
  NSC: "Clear",
  NCD: "Clear",
  FEW: "Fair",
  SCT: "Partly Cloudy",
  BKN: "Mostly Cloudy",
  OVC: "Overcast",
  VV: "Obscured Sky"
};

/**
 * Computes relative humidity (%) from temperature (°C) and dewpoint (°C)
 * via the Magnus-Tetens approximation.
 *
 * @param {number | null | undefined} tempC
 * @param {number | null | undefined} dewpointC
 * @returns {number | null}
 */
export function calculateRelativeHumidity(tempC, dewpointC) {
  if (!Number.isFinite(tempC) || !Number.isFinite(dewpointC)) {
    return null;
  }
  const a = 17.625;
  const b = 243.04;
  const es = Math.exp((a * tempC) / (b + tempC));
  const e = Math.exp((a * dewpointC) / (b + dewpointC));
  return Math.max(1, Math.min(100, Math.round((e / es) * 100)));
}

function parseSignedMetarInt(token) {
  if (!token) return null;
  if (token.startsWith("M")) {
    const val = Number.parseInt(token.slice(1), 10);
    return Number.isFinite(val) ? -val : null;
  }
  const val = Number.parseInt(token, 10);
  return Number.isFinite(val) ? val : null;
}

function resolveDayHourMinUtc(ddhhmm, now = new Date()) {
  const m = /^(\d{2})(\d{2})(\d{2})Z$/.exec(ddhhmm);
  if (!m) return now.toISOString();
  const day = Number.parseInt(m[1], 10);
  const hour = Number.parseInt(m[2], 10);
  const minute = Number.parseInt(m[3], 10);

  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  let candidate = new Date(Date.UTC(year, month, day, hour, minute, 0));
  if (candidate.getUTCDate() !== day || candidate.getTime() - now.getTime() > 36 * 3600 * 1000) {
    candidate = new Date(Date.UTC(year, month - 1, day, hour, minute, 0));
  }
  return Number.isNaN(candidate.getTime()) ? now.toISOString() : candidate.toISOString();
}

function parseVisibilityToken(tokens, idx) {
  const tok = tokens[idx];
  if (!tok) return null;
  if (tok === "CAVOK") {
    return { visibilityM: 9999, cavok: true, consumed: 1 };
  }
  if (/^\d{4}$/.test(tok)) {
    return { visibilityM: Number.parseInt(tok, 10), cavok: false, consumed: 1 };
  }
  if (/^P?\d+SM$/.test(tok)) {
    const miles = Number.parseFloat(tok.replace(/^P/, "").replace(/SM$/, ""));
    return {
      visibilityM: Math.round(miles * 1609.34),
      cavok: false,
      consumed: 1
    };
  }
  if (/^\d+\/\d+SM$/.test(tok)) {
    const [num, den] = tok.replace(/SM$/, "").split("/").map(Number);
    if (den > 0) {
      return {
        visibilityM: Math.round((num / den) * 1609.344),
        cavok: false,
        consumed: 1
      };
    }
  }
  if (/^\d+$/.test(tok) && tokens[idx + 1] && /^\d+\/\d+SM$/.test(tokens[idx + 1])) {
    const whole = Number.parseInt(tok, 10);
    const [num, den] = tokens[idx + 1].replace(/SM$/, "").split("/").map(Number);
    if (den > 0) {
      return {
        visibilityM: Math.round((whole + num / den) * 1609.344),
        cavok: false,
        consumed: 2
      };
    }
  }
  return null;
}

/**
 * Parses a raw ICAO METAR string into a normalized Observation object.
 *
 * @param {string} rawText
 * @param {{ stationId?: string, referenceDate?: Date }} [options]
 */
export function parseMetarText(rawText, options = {}) {
  const cleaned = cleanUpstreamText(rawText, 1024);
  if (!cleaned) {
    throw new Error("Empty METAR string");
  }

  const [mainPart, remarkPart = ""] = cleaned.split(/\bRMK\b/);
  const tokens = mainPart.trim().split(" ").filter(Boolean);
  let cursor = 0;

  if (tokens[cursor] === "METAR" || tokens[cursor] === "SPECI") {
    cursor += 1;
  }

  let icaoId = options.stationId ?? null;
  if (tokens[cursor] && /^[A-Z0-9]{4}$/.test(tokens[cursor])) {
    icaoId = tokens[cursor];
    cursor += 1;
  }

  let observedAt = (options.referenceDate ?? new Date()).toISOString();
  if (tokens[cursor] && /^\d{6}Z$/.test(tokens[cursor])) {
    observedAt = resolveDayHourMinUtc(tokens[cursor], options.referenceDate ?? new Date());
    cursor += 1;
  }

  if (tokens[cursor] === "AUTO" || tokens[cursor] === "COR") {
    cursor += 1;
  }

  let windDirectionDeg = null;
  let windSpeedKt = null;
  let windSpeedKmh = null;
  let windGustKmh = null;

  const windRe = /^(VRB|\d{3})(\d{2,3})(?:G(\d{2,3}))?(KT|MPS|KMH)$/;
  for (let i = cursor; i < tokens.length; i += 1) {
    const wm = windRe.exec(tokens[i]);
    if (wm) {
      windDirectionDeg = wm[1] === "VRB" ? null : Number.parseInt(wm[1], 10);
      const rawSpd = Number.parseInt(wm[2], 10);
      const rawGust = wm[3] ? Number.parseInt(wm[3], 10) : null;
      const unit = wm[4];

      if (unit === "KT") {
        windSpeedKt = rawSpd;
        windSpeedKmh = Number((rawSpd * 1.852).toFixed(1));
        windGustKmh = rawGust !== null ? Number((rawGust * 1.852).toFixed(1)) : null;
      } else if (unit === "MPS") {
        windSpeedKmh = Number((rawSpd * 3.6).toFixed(1));
        windSpeedKt = Number((rawSpd * 1.94384).toFixed(1));
        windGustKmh = rawGust !== null ? Number((rawGust * 3.6).toFixed(1)) : null;
      } else {
        windSpeedKmh = rawSpd;
        windSpeedKt = Number((rawSpd / 1.852).toFixed(1));
        windGustKmh = rawGust;
      }
      cursor = i + 1;
      break;
    }
  }

  // Skip optional variable wind direction token like 210V280
  if (tokens[cursor] && /^\d{3}V\d{3}$/.test(tokens[cursor])) {
    cursor += 1;
  }

  let visibilityM = null;
  let cloudCover = null;
  let wxCondition = null;
  let temperatureC = null;
  let dewpointC = null;
  let pressureHpa = null;

  for (let i = cursor; i < tokens.length; i += 1) {
    const tok = tokens[i];

    if (visibilityM === null) {
      const vis = parseVisibilityToken(tokens, i);
      if (vis) {
        visibilityM = vis.visibilityM;
        if (vis.cavok) {
          cloudCover = "CAVOK";
        }
        i += vis.consumed - 1;
        continue;
      }
    }

    if (WX_MAP[tok] && !wxCondition) {
      wxCondition = WX_MAP[tok];
      continue;
    }

    const cloudMatch = /^(FEW|SCT|BKN|OVC|CLR|SKC|NSC|NCD|VV)(?:\d{3}|\/\/\/)?(?:CB|TCU)?$/.exec(tok);
    if (cloudMatch) {
      const code = cloudMatch[1];
      if (!cloudCover || (CLOUD_RANK[code] ?? 0) > (CLOUD_RANK[cloudCover] ?? 0)) {
        cloudCover = code;
      }
      continue;
    }

    const tempMatch = /^(M?\d{2})\/(M?\d{2})?$/.exec(tok);
    if (tempMatch && temperatureC === null) {
      temperatureC = parseSignedMetarInt(tempMatch[1]);
      dewpointC = tempMatch[2] ? parseSignedMetarInt(tempMatch[2]) : null;
      continue;
    }

    const qnhMatch = /^Q(\d{4})$/.exec(tok);
    if (qnhMatch) {
      pressureHpa = Number.parseInt(qnhMatch[1], 10);
      continue;
    }

    const altimMatch = /^A(\d{4})$/.exec(tok);
    if (altimMatch) {
      const inHg = Number.parseInt(altimMatch[1], 10) / 100;
      pressureHpa = Number((inHg * 33.8638866667).toFixed(1));
    }
  }

  // Optional 0.1°C precision group in remarks: T00321008 -> +3.2°C / -0.8°C
  const rmkTemp = /\bT([01])(\d{3})(?:([01])(\d{3}))?\b/.exec(remarkPart);
  if (rmkTemp) {
    const tSign = rmkTemp[1] === "1" ? -1 : 1;
    temperatureC = Number(((tSign * Number.parseInt(rmkTemp[2], 10)) / 10).toFixed(1));
    if (rmkTemp[3] && rmkTemp[4]) {
      const dSign = rmkTemp[3] === "1" ? -1 : 1;
      dewpointC = Number(((dSign * Number.parseInt(rmkTemp[4], 10)) / 10).toFixed(1));
    }
  }

  const finalCloud = cloudCover ?? "CLR";
  const condition = wxCondition ?? CLOUD_CONDITION[finalCloud] ?? "Fair";

  return {
    stationId: icaoId ?? "UNKNOWN",
    observedAt,
    source: "aviationweather-metar",
    isLive: true,
    temperatureC,
    dewpointC,
    humidityPct: calculateRelativeHumidity(temperatureC, dewpointC),
    pressureHpa,
    windDirectionDeg,
    windSpeedKt,
    windSpeedKmh,
    windGustKmh,
    visibilityM,
    cloudCover: finalCloud,
    condition,
    rawMetar: cleaned
  };
}

/**
 * Parses either a raw METAR string or a NOAA AviationWeather.gov JSON record
 * into a unified Observation structure.
 *
 * @param {string | Record<string, any>} input
 * @param {string} [fallbackStationId]
 */
export function parseMetarObservation(input, fallbackStationId) {
  if (typeof input === "string") {
    return parseMetarText(input, { stationId: fallbackStationId });
  }

  if (!input || typeof input !== "object") {
    throw new Error("Expected METAR string or JSON observation object");
  }

  const rawOb = typeof input.rawOb === "string" ? cleanUpstreamText(input.rawOb, 1024) || null : null;
  const base = rawOb
    ? parseMetarText(rawOb, { stationId: input.icaoId ?? fallbackStationId })
    : {
        stationId: input.icaoId ?? input.stationId ?? fallbackStationId ?? "UNKNOWN",
        observedAt: new Date().toISOString(),
        source: "aviationweather-metar",
        isLive: true,
        temperatureC: null,
        dewpointC: null,
        humidityPct: null,
        pressureHpa: null,
        windDirectionDeg: null,
        windSpeedKt: null,
        windSpeedKmh: null,
        windGustKmh: null,
        visibilityM: null,
        cloudCover: "CLR",
        condition: "Fair",
        rawMetar: null
      };

  const stationId = cleanUpstreamText(input.icaoId ?? input.stationId ?? fallbackStationId ?? base.stationId, 64);
  let observedAt = base.observedAt;
  if (typeof input.obsTime === "number" && Number.isFinite(input.obsTime)) {
    observedAt = new Date(input.obsTime * 1000).toISOString();
  } else if (typeof input.reportTime === "string" && input.reportTime.trim()) {
    const isoCandidate = input.reportTime.includes("T")
      ? input.reportTime
      : `${input.reportTime.trim().replace(" ", "T")}Z`;
    const parsedTime = new Date(isoCandidate);
    if (!Number.isNaN(parsedTime.getTime())) {
      observedAt = parsedTime.toISOString();
    }
  }

  const temperatureC = Number.isFinite(input.temp) ? Number(input.temp) : base.temperatureC;
  const dewpointC = Number.isFinite(input.dewp) ? Number(input.dewp) : base.dewpointC;

  let pressureHpa = base.pressureHpa;
  if (Number.isFinite(input.altim)) {
    const alt = Number(input.altim);
    pressureHpa = alt < 60 ? Number((alt * 33.8638866667).toFixed(1)) : Number(alt.toFixed(1));
  } else if (Number.isFinite(input.slp)) {
    pressureHpa = Number(Number(input.slp).toFixed(1));
  }

  let windDirectionDeg = base.windDirectionDeg;
  if (input.wdir === "VRB") {
    windDirectionDeg = null;
  } else if (Number.isFinite(input.wdir)) {
    windDirectionDeg = Number(input.wdir);
  }

  const windSpeedKt = Number.isFinite(input.wspd) ? Number(input.wspd) : base.windSpeedKt;
  const windSpeedKmh =
    windSpeedKt !== null && Number.isFinite(windSpeedKt)
      ? Number((windSpeedKt * 1.852).toFixed(1))
      : base.windSpeedKmh;

  const windGustKmh = Number.isFinite(input.wgst)
    ? Number((Number(input.wgst) * 1.852).toFixed(1))
    : base.windGustKmh;

  let visibilityM = base.visibilityM;
  if (visibilityM === null && input.visib !== undefined && input.visib !== null) {
    const vStr = String(input.visib).trim();
    if (vStr.endsWith("+")) {
      const miles = Number.parseFloat(vStr.slice(0, -1));
      if (Number.isFinite(miles)) {
        visibilityM = Math.round(miles * 1609.34);
      }
    } else {
      const num = Number.parseFloat(vStr);
      if (Number.isFinite(num)) {
        visibilityM = num <= 50 ? Math.round(num * 1609.34) : Math.round(num);
      }
    }
  }

  let cloudCover = base.cloudCover;
  if (Array.isArray(input.clouds) && input.clouds.length > 0) {
    for (const layer of input.clouds) {
      const cover = layer?.cover;
      if (typeof cover === "string" && (CLOUD_RANK[cover] ?? 0) > (CLOUD_RANK[cloudCover] ?? 0)) {
        cloudCover = cover;
      }
    }
  }

  let condition = base.condition;
  if (typeof input.wxString === "string" && input.wxString.trim()) {
    const wx = cleanUpstreamText(input.wxString, 64);
    condition = WX_MAP[wx.split(" ")[0]] ?? (wx || condition);
  } else if (!rawOb && cloudCover) {
    condition = CLOUD_CONDITION[cloudCover] ?? condition;
  }

  return {
    stationId,
    observedAt,
    source: "aviationweather-metar",
    isLive: true,
    temperatureC,
    dewpointC,
    humidityPct: calculateRelativeHumidity(temperatureC, dewpointC),
    pressureHpa,
    windDirectionDeg,
    windSpeedKt,
    windSpeedKmh,
    windGustKmh,
    visibilityM,
    cloudCover,
    condition,
    rawMetar: rawOb
  };
}

/**
 * Fetches live METAR observations from NOAA AviationWeather.gov (`aviationweather.gov`)
 * for one or more 4-letter ICAO station identifiers.
 *
 * @param {string | string[]} icaoIds
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 * @returns {Promise<Array<ReturnType<typeof parseMetarObservation>>>}
 */
export async function fetchLiveMetar(icaoIds, options = {}) {
  const rawList = Array.isArray(icaoIds) ? icaoIds : String(icaoIds ?? "").split(",");
  const ids = [...new Set(rawList.map((s) => String(s).trim().toUpperCase()).filter(Boolean))];
  const validIds = ids.filter((id) => /^[A-Z0-9]{4}$/.test(id));
  if (validIds.length === 0) {
    return [];
  }

  const endpoint = new URL("https://aviationweather.gov/api/data/metar");
  endpoint.searchParams.set("ids", validIds.join(","));
  endpoint.searchParams.set("format", "json");

  const response = await fetchAllowed(endpoint, options);
  if (response.status === 204) {
    return [];
  }

  const text = await response.text();
  if (!text.trim()) {
    return [];
  }

  const trimmed = text.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const payload = JSON.parse(trimmed);
    const items = Array.isArray(payload) ? payload : [payload];
    return items.map((item) => parseMetarObservation(item));
  }

  // Fallback if upstream returned newline-delimited raw METAR text
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => parseMetarObservation(line));
}
