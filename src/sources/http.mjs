import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === "function") {
  try {
    net.setDefaultAutoSelectFamilyAttemptTimeout(500);
  } catch {
    // Ignore if unsupported by runtime
  }
}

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

function fetchHttpsIpv4(url, headers, timeoutMs, redirectsLeft = 3) {
  return new Promise((resolve, reject) => {
    const validUrl = assertAllowedUrl(url);
    const req = https.request(
      validUrl,
      {
        method: "GET",
        family: 4,
        headers: { ...headers, "Accept-Encoding": "gzip, deflate" },
        timeout: timeoutMs
      },
      (res) => {
        const status = res.statusCode ?? 500;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          try {
            const nextUrl = assertAllowedUrl(new URL(res.headers.location, validUrl));
            resolve(fetchHttpsIpv4(nextUrl, headers, timeoutMs, redirectsLeft - 1));
          } catch (redirErr) {
            reject(redirErr);
          }
          return;
        }

        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          try {
            let buf = Buffer.concat(chunks);
            const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
            if (enc.includes("gzip")) {
              buf = zlib.gunzipSync(buf);
            } else if (enc.includes("deflate")) {
              buf = zlib.inflateSync(buf);
            }
            const outHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (k.toLowerCase() === "content-encoding" || k.toLowerCase() === "content-length") continue;
              if (Array.isArray(v)) outHeaders.set(k, v.join(", "));
              else if (typeof v === "string") outHeaders.set(k, v);
            }
            resolve(new Response(buf, { status, headers: outHeaders }));
          } catch (decodeErr) {
            reject(decodeErr);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error(`IPv4 HTTPS request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Performs an allowlisted HTTPS GET request with a strict timeout (default 15000ms)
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
  const customFetch = options.fetchImpl !== undefined && options.fetchImpl !== globalThis.fetch;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("No fetch implementation available in this runtime");
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 15000;
  const reqHeaders = {
    Accept: "application/json, text/plain, text/csv;q=0.9, */*;q=0.5",
    "User-Agent": USER_AGENT,
    ...(options.headers ?? {})
  };

  let response;
  if (customFetch) {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: reqHeaders,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } else {
    try {
      response = await fetchHttpsIpv4(url, reqHeaders, timeoutMs);
    } catch {
      response = await fetchImpl(url.toString(), {
        method: "GET",
        headers: reqHeaders,
        signal: AbortSignal.timeout(timeoutMs)
      });
    }
  }

  if (!response.ok && response.status !== 204) {
    const err = new Error(`Upstream weather source HTTP ${response.status} for ${url.hostname}`);
    err.code = "ERR_UPSTREAM_HTTP";
    err.status = response.status;
    throw err;
  }

  return response;
}
