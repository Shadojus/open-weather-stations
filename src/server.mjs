import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createWeatherStations } from "./index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8"));

export const VERSION = PKG.version;
const MAX_ID_LENGTH = 64;
const ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const MAX_QUERY_LENGTH = 200;

/* -------------------------------------------------------------------------- */
/* Rate limiting (fixed window, IPv6 clients bucketed per /64)                 */
/* -------------------------------------------------------------------------- */

/**
 * Expands any textual IPv6 address into 8 hextets (numbers). Returns null if invalid.
 * @param {string} address
 * @returns {number[] | null}
 */
function expandIPv6(address) {
  let addr = address.split("%")[0].toLowerCase();
  if (net.isIPv6(addr) === false) return null;

  // Embedded IPv4 tail (e.g. ::ffff:1.2.3.4) -> two hextets
  const lastColon = addr.lastIndexOf(":");
  const tail = addr.slice(lastColon + 1);
  if (tail.includes(".")) {
    const o = tail.split(".").map(Number);
    const h1 = ((o[0] << 8) | o[1]).toString(16);
    const h2 = ((o[2] << 8) | o[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${h1}:${h2}`;
  }

  const [headRaw, tailRaw] = addr.split("::");
  const head = headRaw ? headRaw.split(":") : [];
  const rest = tailRaw === undefined ? [] : tailRaw ? tailRaw.split(":") : [];
  const missing = 8 - head.length - rest.length;
  const groups = tailRaw === undefined ? head : [...head, ...Array(Math.max(0, missing)).fill("0"), ...rest];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => parseInt(g, 16));
  return nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff) ? null : nums;
}

/**
 * Normalises a client address into a rate-limit bucket key.
 * IPv4 -> exact address; IPv4-mapped IPv6 -> the IPv4; IPv6 -> its /64 prefix.
 * @param {string | undefined} address
 */
export function rateLimitKey(address) {
  const raw = String(address ?? "").trim();
  if (!raw) return "unknown";
  if (net.isIPv4(raw)) return `v4:${raw}`;
  const h = expandIPv6(raw);
  if (!h) return `raw:${raw.slice(0, 64)}`;
  // ::ffff:a.b.c.d (IPv4-mapped)
  if (h.slice(0, 5).every((n) => n === 0) && h[5] === 0xffff) {
    return `v4:${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`;
  }
  return `v6:${h.slice(0, 4).map((n) => n.toString(16)).join(":")}::/64`;
}

export class RateLimiter {
  /**
   * @param {{ limit?: number, windowMs?: number, maxKeys?: number, now?: () => number }} [options]
   */
  constructor(options = {}) {
    this.limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.trunc(options.limit) : 120;
    this.windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0 ? options.windowMs : 60_000;
    this.maxKeys = options.maxKeys ?? 10_000;
    this.now = options.now ?? Date.now;
    /** @type {Map<string, { count: number, resetAt: number }>} */
    this.buckets = new Map();
  }

  /**
   * @param {string | undefined} address
   * @returns {{ allowed: boolean, limit: number, remaining: number, resetAt: number, retryAfterSec: number, key: string }}
   */
  consume(address) {
    const key = rateLimitKey(address);
    const t = this.now();
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= t) {
      if (this.buckets.size >= this.maxKeys) this.prune(t);
      bucket = { count: 0, resetAt: t + this.windowMs };
      // Re-insert so that map order equals expiry order, which prune() relies on.
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    const allowed = bucket.count <= this.limit;
    return {
      allowed,
      key,
      limit: this.limit,
      remaining: Math.max(0, this.limit - bucket.count),
      resetAt: bucket.resetAt,
      retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - t) / 1000))
    };
  }

  /** Drops expired buckets and, at the hard cap, the oldest live ones. Never scans live buckets. */
  prune(t = this.now()) {
    for (const [k, b] of this.buckets) {
      if (b.resetAt > t && this.buckets.size < this.maxKeys) break;
      this.buckets.delete(k);
    }
  }
}

/**
 * Shields the public upstream feeds: identical live lookups share one request and
 * its result for `ttlMs`, and only `maxConcurrent` lookups run at the same time.
 */
export class LiveCache {
  /** @param {{ ttlMs?: number, maxEntries?: number, maxConcurrent?: number, now?: () => number }} [options] */
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.maxEntries = options.maxEntries ?? 1000;
    this.maxConcurrent = options.maxConcurrent ?? 16;
    this.now = options.now ?? Date.now;
    /** @type {Map<string, { expiresAt: number, promise: Promise<any> }>} */
    this.entries = new Map();
    this.active = 0;
  }

  /** @param {string} key */
  has(key) {
    const hit = this.entries.get(key);
    return Boolean(hit && hit.expiresAt > this.now());
  }

  /**
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} load
   * @returns {Promise<T> | null} null when too many lookups are already running
   */
  get(key, load) {
    const t = this.now();
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > t) return hit.promise;
    if (this.active >= this.maxConcurrent) return null;
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
    this.active += 1;
    const promise = Promise.resolve()
      .then(load)
      .finally(() => {
        this.active -= 1;
      });
    promise.catch(() => {
      if (this.entries.get(key)?.promise === promise) this.entries.delete(key);
    });
    this.entries.set(key, { expiresAt: t + this.ttlMs, promise });
    return promise;
  }
}

/* -------------------------------------------------------------------------- */
/* OpenAPI                                                                     */
/* -------------------------------------------------------------------------- */

export function buildOpenApiDocument(serverUrl = "http://localhost:8787") {
  const errorResponse = (description) => ({
    description,
    content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } }
  });
  const stationList = (description) => ({
    description,
    content: { "application/json": { schema: { $ref: "#/components/schemas/StationList" } } }
  });
  const q = (name, schema, description, required = false) => ({
    name,
    in: "query",
    required,
    description,
    schema
  });
  const idParam = {
    name: "id",
    in: "path",
    required: true,
    description: "Station id, ICAO code or WMO id (case-insensitive).",
    schema: { type: "string", maxLength: MAX_ID_LENGTH }
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Open Weather Stations API",
      version: VERSION,
      summary: "Public weather & METAR station directory with latest observations.",
      description:
        "Read-only REST API over a curated catalog of publicly licensed weather stations. Responses carry SHA-256 ETags (conditional GET returns 304) and are rate limited per client (IPv6 per /64).",
      license: { name: "MIT", identifier: "MIT" }
    },
    servers: [{ url: serverUrl }],
    tags: [{ name: "stations" }, { name: "meta" }],
    paths: {
      "/health": {
        get: {
          tags: ["meta"],
          operationId: "getHealth",
          summary: "Liveness probe",
          responses: {
            200: {
              description: "Service is healthy",
              content: { "application/json": { schema: { $ref: "#/components/schemas/Health" } } }
            }
          }
        }
      },
      "/openapi.json": {
        get: {
          tags: ["meta"],
          operationId: "getOpenApi",
          summary: "This OpenAPI 3.1 document",
          responses: { 200: { description: "OpenAPI document" } }
        }
      },
      "/v1/sources": {
        get: {
          tags: ["meta"],
          operationId: "listSources",
          summary: "Upstream data sources, licenses and attribution",
          responses: {
            200: {
              description: "Source list",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["count", "sources"],
                    properties: {
                      count: { type: "integer" },
                      sources: { type: "array", items: { $ref: "#/components/schemas/Source" } }
                    }
                  }
                }
              }
            }
          }
        }
      },
      "/v1/stations": {
        get: {
          tags: ["stations"],
          operationId: "searchStations",
          summary: "Search stations by name, id, ICAO, WMO, country or network",
          parameters: [
            q("q", { type: "string", maxLength: MAX_QUERY_LENGTH }, "Free-text query"),
            q("country", { type: "string", minLength: 2, maxLength: 2 }, "ISO 3166-1 alpha-2 filter"),
            q("network", { type: "string" }, "Source/network id filter"),
            q("limit", { type: "integer", minimum: 1, maximum: 500, default: 25 }, "Max results")
          ],
          responses: { 200: stationList("Matching stations"), 400: errorResponse("Invalid parameter") }
        }
      },
      "/v1/stations/near": {
        get: {
          tags: ["stations"],
          operationId: "stationsNear",
          summary: "Stations within a radius of a coordinate, nearest first",
          parameters: [
            q("lat", { type: "number", minimum: -90, maximum: 90 }, "Latitude (WGS-84)", true),
            q("lng", { type: "number", minimum: -180, maximum: 180 }, "Longitude (WGS-84)", true),
            q("radiusKm", { type: "number", exclusiveMinimum: 0, maximum: 20040, default: 100 }, "Search radius"),
            q("limit", { type: "integer", minimum: 1, maximum: 500, default: 20 }, "Max results"),
            q("country", { type: "string", minLength: 2, maxLength: 2 }, "ISO country filter"),
            q("network", { type: "string" }, "Source/network id filter")
          ],
          responses: { 200: stationList("Nearby stations with distanceKm"), 400: errorResponse("Invalid parameter") }
        }
      },
      "/v1/stations/{id}": {
        get: {
          tags: ["stations"],
          operationId: "getStation",
          summary: "Station metadata",
          parameters: [idParam],
          responses: {
            200: {
              description: "Station",
              content: { "application/json": { schema: { $ref: "#/components/schemas/Station" } } }
            },
            404: errorResponse("Unknown station")
          }
        }
      },
      "/v1/stations/{id}/latest": {
        get: {
          tags: ["stations"],
          operationId: "getLatestObservation",
          summary: "Latest observation (bundled sample, or live upstream with ?live=1)",
          parameters: [idParam, q("live", { type: "boolean", default: false }, "Fetch from upstream (falls back to sample)")],
          responses: {
            200: {
              description: "Observation",
              content: { "application/json": { schema: { $ref: "#/components/schemas/Observation" } } }
            },
            404: errorResponse("Unknown station"),
            429: errorResponse("Too many requests or live lookups"),
            503: errorResponse("Too many live lookups in progress")
          }
        }
      }
    },
    components: {
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: { code: { type: "string" }, message: { type: "string" } }
            }
          }
        },
        Health: {
          type: "object",
          required: ["status", "version"],
          properties: {
            status: { type: "string", const: "ok" },
            version: { type: "string" },
            backend: { type: "string", enum: ["sqlite", "seed"] },
            stations: { type: "integer" }
          }
        },
        Source: {
          type: "object",
          required: ["id", "name", "license", "attribution"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            provider: { type: "string" },
            country: { type: "string" },
            endpoint: { type: "string", format: "uri" },
            host: { type: "string" },
            liveSupported: { type: "boolean" },
            license: { type: "string" },
            spdx: { type: "string" },
            attribution: { type: "string" },
            attributionRequired: { type: "boolean" },
            updateCadenceMinutes: { type: "integer" },
            formats: { type: "array", items: { type: "string" } },
            documentationUrl: { type: "string", format: "uri" }
          }
        },
        Observation: {
          type: "object",
          required: ["stationId", "observedAt", "isLive"],
          properties: {
            stationId: { type: "string" },
            observedAt: { type: "string", format: "date-time" },
            source: { type: "string" },
            isLive: { type: "boolean" },
            fallback: { type: "boolean" },
            fallbackReason: { type: "string" },
            temperatureC: { type: ["number", "null"] },
            dewpointC: { type: ["number", "null"] },
            humidityPct: { type: ["number", "null"] },
            pressureHpa: { type: ["number", "null"] },
            windDirectionDeg: { type: ["number", "null"] },
            windSpeedKt: { type: ["number", "null"] },
            windSpeedKmh: { type: ["number", "null"] },
            windGustKmh: { type: ["number", "null"] },
            visibilityM: { type: ["number", "null"] },
            cloudCover: { type: "string" },
            condition: { type: "string" },
            rawMetar: { type: ["string", "null"] }
          }
        },
        Station: {
          type: "object",
          required: ["stationId", "name", "country", "lat", "lng", "network"],
          properties: {
            stationId: { type: "string" },
            icaoId: { type: ["string", "null"] },
            wmoId: { type: ["string", "null"] },
            name: { type: "string" },
            country: { type: "string" },
            continent: { type: "string" },
            lat: { type: "number" },
            lng: { type: "number" },
            elevationM: { type: "number" },
            network: { type: "string" },
            sensors: { type: "array", items: { type: "string" } },
            license: { type: "string" },
            distanceKm: { type: "number", description: "Present on /near results" },
            sampleObservation: { $ref: "#/components/schemas/Observation" }
          }
        },
        StationList: {
          type: "object",
          required: ["count", "stations"],
          properties: {
            count: { type: "integer" },
            stations: { type: "array", items: { $ref: "#/components/schemas/Station" } }
          }
        }
      }
    }
  };
}

/* -------------------------------------------------------------------------- */
/* HTTP server                                                                 */
/* -------------------------------------------------------------------------- */

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function parseNumberParam(params, name, { required = false, min, max, integer = false } = {}) {
  const raw = params.get(name);
  if (raw === null || raw === "") {
    if (required) throw new HttpError(400, "missing_parameter", `Query parameter "${name}" is required`);
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n))) {
    throw new HttpError(400, "invalid_parameter", `Query parameter "${name}" must be ${integer ? "an integer" : "a number"}`);
  }
  if ((min !== undefined && n < min) || (max !== undefined && n > max)) {
    throw new HttpError(400, "invalid_parameter", `Query parameter "${name}" must be between ${min} and ${max}`);
  }
  return n;
}

function parseTextParam(params, name, maxLength = 64) {
  const raw = params.get(name);
  if (raw === null || raw === "") return undefined;
  if (raw.length > maxLength) {
    throw new HttpError(400, "invalid_parameter", `Query parameter "${name}" is too long`);
  }
  return raw;
}

function etagFor(body) {
  return `"${crypto.createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
}

function etagMatches(header, etag) {
  if (!header) return false;
  if (header.trim() === "*") return true;
  return header
    .split(",")
    .map((t) => t.trim().replace(/^W\//, ""))
    .includes(etag);
}

/**
 * Creates (but does not start) the HTTP server.
 *
 * @param {{
 *   client?: ReturnType<typeof createWeatherStations>,
 *   rateLimiter?: RateLimiter | null,
 *   trustProxy?: boolean,
 *   publicUrl?: string,
 *   cacheMaxAgeSec?: number,
 *   liveCache?: LiveCache,
 *   liveRateLimiter?: RateLimiter | null
 * }} [options]
 */
export function createServer(options = {}) {
  const client = options.client ?? createWeatherStations();
  const limiter = options.rateLimiter === undefined ? new RateLimiter() : options.rateLimiter;
  const liveCache = options.liveCache ?? new LiveCache();
  // Lookups that reach an upstream feed get their own, tighter budget per client.
  const liveLimiter =
    options.liveRateLimiter === undefined ? limiter && new RateLimiter({ limit: 30 }) : options.liveRateLimiter;
  const maxAge = options.cacheMaxAgeSec ?? 60;
  const baseHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, If-None-Match",
    "Access-Control-Expose-Headers": "ETag, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After",
    "Access-Control-Max-Age": "86400",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Cross-Origin-Resource-Policy": "cross-origin"
  };

  function clientAddress(req) {
    if (options.trustProxy) {
      const fwd = req.headers["x-forwarded-for"];
      // Only the last entry was written by our own proxy; earlier ones are client-supplied.
      const last = typeof fwd === "string" ? fwd.split(",").pop().trim() : "";
      if (net.isIP(last)) return last;
    }
    return req.socket.remoteAddress;
  }

  function send(req, res, status, payload, extra = {}) {
    const body = JSON.stringify(payload);
    const headers = {
      ...baseHeaders,
      "Content-Type": "application/json; charset=utf-8",
      ...extra
    };
    const cacheable = status === 200 && extra["Cache-Control"] === undefined;
    if (cacheable) {
      headers["Cache-Control"] = `public, max-age=${maxAge}`;
    }
    if (status === 200 && headers["Cache-Control"] !== "no-store") {
      const etag = etagFor(body);
      headers.ETag = etag;
      if (etagMatches(req.headers["if-none-match"], etag)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
    }
    headers["Content-Length"] = Buffer.byteLength(body);
    res.writeHead(status, headers);
    res.end(req.method === "HEAD" ? undefined : body);
  }

  async function route(req, res, url) {
    const { pathname, searchParams } = url;
    const segments = pathname.split("/").filter(Boolean);

    if (pathname === "/health") {
      const total = client.countStations();
      return send(req, res, 200, { status: "ok", version: VERSION, backend: client.backend, stations: total }, {
        "Cache-Control": "no-store"
      });
    }
    if (pathname === "/openapi.json") {
      // The Host header is client-controlled, so it is never echoed into this cacheable document.
      return send(req, res, 200, buildOpenApiDocument(options.publicUrl ?? "/"));
    }
    if (pathname === "/v1/sources") {
      const sources = client.listSources();
      return send(req, res, 200, { count: sources.length, sources });
    }
    if (segments[0] !== "v1" || segments[1] !== "stations") {
      throw new HttpError(404, "not_found", `No route for ${pathname}`);
    }

    if (segments.length === 2) {
      const stations = client.searchStations(parseTextParam(searchParams, "q", MAX_QUERY_LENGTH) ?? "", {
        country: parseTextParam(searchParams, "country", 2),
        network: parseTextParam(searchParams, "network"),
        limit: parseNumberParam(searchParams, "limit", { min: 1, max: 500, integer: true })
      });
      return send(req, res, 200, { count: stations.length, stations });
    }

    if (segments.length === 3 && segments[2] === "near") {
      const lat = parseNumberParam(searchParams, "lat", { required: true, min: -90, max: 90 });
      const lng = parseNumberParam(searchParams, "lng", { required: true, min: -180, max: 180 });
      const radiusKm = parseNumberParam(searchParams, "radiusKm", { min: 0.1, max: 20040 });
      const stations = client.stationsNear(lat, lng, {
        radiusKm,
        limit: parseNumberParam(searchParams, "limit", { min: 1, max: 500, integer: true }),
        country: parseTextParam(searchParams, "country", 2),
        network: parseTextParam(searchParams, "network")
      });
      return send(req, res, 200, { count: stations.length, stations });
    }

    if (segments.length === 3 || (segments.length === 4 && segments[3] === "latest")) {
      let id;
      try {
        id = decodeURIComponent(segments[2]);
      } catch {
        throw new HttpError(400, "invalid_parameter", "Malformed station id");
      }
      if (id.length > MAX_ID_LENGTH || !ID_PATTERN.test(id)) {
        throw new HttpError(400, "invalid_parameter", "Station id must be 1-64 characters of [A-Za-z0-9._:-]");
      }

      if (segments.length === 3) {
        const station = client.getStation(id);
        if (!station) throw new HttpError(404, "station_not_found", `Unknown station "${id}"`);
        return send(req, res, 200, station);
      }

      const liveRaw = (searchParams.get("live") ?? "").toLowerCase();
      const live = ["1", "true", "yes"].includes(liveRaw);
      const liveKey = id.toUpperCase();
      if (live && liveLimiter && !liveCache.has(liveKey)) {
        const verdict = liveLimiter.consume(clientAddress(req));
        if (!verdict.allowed) {
          res.setHeader("Retry-After", String(verdict.retryAfterSec));
          throw new HttpError(429, "rate_limited", "Too many live lookups");
        }
      }
      const lookup = live
        ? liveCache.get(liveKey, () => client.getLatestObservation(id, { live: true }))
        : client.getLatestObservation(id, { live: false });
      if (!lookup) {
        res.setHeader("Retry-After", "5");
        throw new HttpError(503, "live_busy", "Too many live lookups in progress");
      }
      let obs = await lookup;
      if (!obs) throw new HttpError(404, "station_not_found", `Unknown station "${id}"`);
      if (obs.fallbackReason) obs = { ...obs, fallbackReason: "Live upstream unavailable" };
      return send(req, res, 200, obs, live ? { "Cache-Control": "no-store" } : {});
    }

    throw new HttpError(404, "not_found", `No route for ${pathname}`);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, baseHeaders);
        res.end();
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        throw new HttpError(405, "method_not_allowed", "Only GET, HEAD and OPTIONS are supported");
      }

      if (limiter) {
        const verdict = limiter.consume(clientAddress(req));
        res.setHeader("X-RateLimit-Limit", String(verdict.limit));
        res.setHeader("X-RateLimit-Remaining", String(verdict.remaining));
        res.setHeader("X-RateLimit-Reset", String(Math.ceil(verdict.resetAt / 1000)));
        if (!verdict.allowed) {
          res.setHeader("Retry-After", String(verdict.retryAfterSec));
          throw new HttpError(429, "rate_limited", "Too many requests");
        }
      }

      let url;
      try {
        url = new URL(req.url ?? "/", "http://localhost");
      } catch {
        throw new HttpError(400, "invalid_request", "Malformed request target");
      }
      await route(req, res, url);
    } catch (err) {
      const known = err instanceof HttpError;
      const status = known ? err.status : err instanceof RangeError ? 400 : 500;
      const code = known ? err.code : status === 400 ? "invalid_parameter" : "internal_error";
      const message = known || status === 400 ? err.message : "Internal server error";
      if (!res.headersSent) {
        send(req, res, status, { error: { code, message } }, { "Cache-Control": "no-store" });
      } else {
        res.end();
      }
    }
  });

  server.keepAliveTimeout = 5000;
  server.headersTimeout = 10_000;
  server.requestTimeout = 25_000;
  server.maxConnections = 1024;
  return server;
}

/**
 * Creates and starts the server. Resolves with `{ server, port, host, url }`.
 * Pass `port: 0` for an ephemeral port.
 */
export function startServer(options = {}) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8787;
  const server = createServer(options);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({ server, host, port: actualPort, url: `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}` });
    });
  });
}
