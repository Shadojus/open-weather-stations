export const USER_AGENT =
  "Shadojus-OpenWeatherStations/1.0 (+https://github.com/Shadojus/open-weather-stations)";

export const ALLOWED_HOSTS = Object.freeze([
  "aviationweather.gov",
  "opendata.dwd.de",
  "dataset.api.hub.geosphere.at",
  "api.met.no",
  "data.geo.admin.ch"
]);

const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);

/**
 * Validates that a remote URL uses HTTPS and targets a strictly allowlisted
 * public meteorological data host.
 *
 * @param {string | URL} rawUrl
 * @returns {URL}
 */
export function assertAllowedUrl(rawUrl) {
  let parsed;
  try {
    parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
  } catch {
    const err = new Error(`Invalid URL: ${String(rawUrl)}`);
    err.code = "ERR_INVALID_URL";
    throw err;
  }

  if (parsed.protocol !== "https:") {
    const err = new Error(`Only HTTPS meteorological endpoints are permitted: ${parsed.protocol}`);
    err.code = "ERR_INSECURE_PROTOCOL";
    throw err;
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_HOST_SET.has(host)) {
    const err = new Error(
      `Host "${host}" is not in the Open Weather Stations allowlist (${ALLOWED_HOSTS.join(", ")})`
    );
    err.code = "ERR_DISALLOWED_HOST";
    throw err;
  }

  return parsed;
}

/**
 * Performs an allowlisted HTTPS GET request with a strict timeout (default 7000ms)
 * and transparent open-source User-Agent identification.
 *
 * @param {string | URL} rawUrl
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   headers?: Record<string, string>
 * }} [options]
 * @returns {Promise<Response>}
 */
export async function fetchAllowed(rawUrl, options = {}) {
  const url = assertAllowedUrl(rawUrl);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("No fetch implementation available in this runtime");
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 7000;
  const response = await fetchImpl(url.toString(), {
    method: "GET",
    headers: {
      Accept: "application/json, text/plain, text/csv;q=0.9, */*;q=0.5",
      "User-Agent": USER_AGENT,
      ...(options.headers ?? {})
    },
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!response.ok && response.status !== 204) {
    const err = new Error(`Upstream weather source HTTP ${response.status} for ${url.hostname}`);
    err.code = "ERR_UPSTREAM_HTTP";
    err.status = response.status;
    throw err;
  }

  return response;
}
