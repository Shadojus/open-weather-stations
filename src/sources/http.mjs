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

/** Hard limit for one upstream payload, applied before and after decompression. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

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

  if (parsed.username || parsed.password || parsed.port) {
    const err = new Error("Credentials and custom ports are not permitted in upstream URLs");
    err.code = "ERR_DISALLOWED_HOST";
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

function tooLargeError() {
  const err = new Error("Upstream response exceeds the size limit");
  err.code = "ERR_UPSTREAM_TOO_LARGE";
  return err;
}

/** Policy violations must surface as-is and never trigger a second attempt. */
function isPolicyError(err) {
  return ["ERR_INVALID_URL", "ERR_INSECURE_PROTOCOL", "ERR_DISALLOWED_HOST", "ERR_UPSTREAM_TOO_LARGE"].includes(err?.code);
}

/**
 * Strips control characters (terminal escapes, line breaks) from free text that
 * originates upstream and caps its length.
 *
 * @param {unknown} value
 * @param {number} [maxLength]
 */
export function cleanUpstreamText(value, maxLength = 512) {
  return String(value ?? "")
    .slice(0, maxLength * 4)
    .replace(/[^\x20-\x7E]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim()
    .slice(0, maxLength);
}

function fetchHttpsIpv4(url, headers, signal, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    const validUrl = assertAllowedUrl(url);
    const req = https.request(
      validUrl,
      {
        method: "GET",
        family: 4,
        headers: { ...headers, "Accept-Encoding": "gzip, deflate" },
        signal
      },
      (res) => {
        const status = res.statusCode ?? 500;
        res.on("error", reject);
        if (REDIRECT_STATUS.has(status) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          try {
            const nextUrl = assertAllowedUrl(new URL(res.headers.location, validUrl));
            resolve(fetchHttpsIpv4(nextUrl, headers, signal, redirectsLeft - 1));
          } catch (redirErr) {
            reject(redirErr);
          }
          return;
        }

        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            reject(tooLargeError());
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            let buf = Buffer.concat(chunks);
            const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
            const limits = { maxOutputLength: MAX_RESPONSE_BYTES };
            if (enc.includes("gzip")) {
              buf = zlib.gunzipSync(buf, limits);
            } else if (enc.includes("deflate")) {
              buf = zlib.inflateSync(buf, limits);
            }
            const outHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (k.toLowerCase() === "content-encoding" || k.toLowerCase() === "content-length") continue;
              if (Array.isArray(v)) outHeaders.set(k, v.join(", "));
              else if (typeof v === "string") outHeaders.set(k, v);
            }
            const nullBody = status === 204 || status === 205 || status === 304;
            resolve(new Response(nullBody ? null : buf, { status, headers: outHeaders }));
          } catch (decodeErr) {
            reject(decodeErr?.code === "ERR_BUFFER_TOO_LARGE" ? tooLargeError() : decodeErr);
          }
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

/** Reads a fetch Response into memory, aborting as soon as the size limit is exceeded. */
async function boundResponse(response) {
  const reader = response?.body?.getReader?.();
  if (!reader) return response;
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      reader.cancel().catch(() => {});
      throw tooLargeError();
    }
    chunks.push(value);
  }
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  return new Response(Buffer.concat(chunks), { status: response.status, headers });
}

/** Runs a fetch implementation while re-validating every redirect hop against the allowlist. */
async function fetchFollowingAllowlist(fetchImpl, url, headers, signal) {
  let current = url;
  for (let hop = 0; ; hop += 1) {
    const response = await fetchImpl(current.toString(), {
      method: "GET",
      headers,
      redirect: "manual",
      signal
    });
    const location = REDIRECT_STATUS.has(response.status) ? response.headers?.get?.("location") : null;
    if (!location) return boundResponse(response);
    response.body?.cancel?.().catch(() => {});
    if (hop >= MAX_REDIRECTS) throw new Error("Too many upstream redirects");
    current = assertAllowedUrl(new URL(location, current));
  }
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

  // One deadline covers connect, redirects and the complete body.
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  if (customFetch) {
    response = await fetchFollowingAllowlist(fetchImpl, url, reqHeaders, signal);
  } else {
    try {
      response = await fetchHttpsIpv4(url, reqHeaders, signal);
    } catch (err) {
      if (isPolicyError(err)) throw err;
      response = await fetchFollowingAllowlist(fetchImpl, url, reqHeaders, AbortSignal.timeout(timeoutMs));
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
