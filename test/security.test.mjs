import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

import { createWeatherStations, openStationDatabase, parseMetarObservation } from "../src/index.mjs";
import { createMcpHandler } from "../src/mcp.mjs";
import { LiveCache, RateLimiter, startServer } from "../src/server.mjs";
import { MAX_RESPONSE_BYTES, assertAllowedUrl, cleanUpstreamText, fetchAllowed } from "../src/sources/http.mjs";
import { buildStationDatabase } from "../tools/build-data.mjs";

const FEED = "https://aviationweather.gov/api/data/metar?ids=EDDM";
const redirect = (location) => new Response(null, { status: 302, headers: { location } });
const metar = (extra = {}) =>
  new Response(JSON.stringify([{ icaoId: "EDDM", temp: 9, dewp: 2, rawOb: "EDDM 281450Z 18010KT", ...extra }]));

describe("per-client budgets", () => {
  test("a full limiter evicts without scanning live buckets", () => {
    let now = 0;
    const rl = new RateLimiter({ limit: 1, windowMs: 100, maxKeys: 3, now: () => now });
    for (const ip of ["1.1.1.1", "2.2.2.2", "3.3.3.3"]) rl.consume(ip);
    now = 150;
    rl.consume("1.1.1.1"); // renewed, must move behind the expired buckets
    rl.consume("4.4.4.4");
    assert.equal(rl.consume("1.1.1.1").allowed, false, "a renewed bucket survives pruning");
    assert.ok(rl.buckets.size <= 3);

    const big = new RateLimiter({ limit: 1, maxKeys: 10_000 });
    const ip = (i) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
    for (let i = 0; i < 10_000; i++) big.consume(ip(i));
    let visited = 0;
    const iterate = big.buckets[Symbol.iterator].bind(big.buckets);
    big.buckets[Symbol.iterator] = function* () {
      for (const entry of iterate()) {
        visited += 1;
        yield entry;
      }
    };
    for (let i = 10_000; i < 10_100; i++) big.consume(ip(i));
    assert.ok(visited <= 300, `visited ${visited} buckets for 100 new clients`);
    assert.ok(big.buckets.size <= 10_000);
  });

  test("uncached live lookups have their own limit, cached ones stay free", async () => {
    const client = createWeatherStations({ fetchImpl: async () => metar() });
    const { server, url } = await startServer({ client, port: 0, liveRateLimiter: new RateLimiter({ limit: 2 }) });
    try {
      const status = async (id) => (await fetch(`${url}/v1/stations/${id}/latest?live=1`)).status;
      assert.equal(await status("EDDM"), 200);
      assert.equal(await status("EDDM"), 200);
      assert.equal(await status("EDDF"), 200);
      assert.equal(await status("EDDH"), 429);
      assert.equal(await status("EDDM"), 200);
      assert.equal((await fetch(`${url}/v1/stations/EDDH/latest`)).status, 200);
    } finally {
      server.close();
    }
  });
});

describe("outbound requests", () => {
  test("URLs with credentials, ports, other schemes or hosts are rejected", () => {
    for (const url of [
      "https://user:pw@aviationweather.gov/",
      "https://aviationweather.gov:8443/",
      "http://aviationweather.gov/",
      "file:///etc/passwd",
      "https://127.0.0.1/",
      "https://169.254.169.254/latest/meta-data/",
      "https://aviationweather.gov.evil.example/",
      "https://aviationweather.gov@evil.example/"
    ]) {
      assert.throws(() => assertAllowedUrl(url), undefined, url);
    }
  });

  test("a redirect cannot leave the allowlist", async () => {
    for (const target of ["https://evil.example/", "http://127.0.0.1:3000/admin", "https://192.168.0.1/", "http://aviationweather.gov/"]) {
      const calls = [];
      const fetchImpl = async (url) => {
        calls.push(url);
        return redirect(target);
      };
      await assert.rejects(fetchAllowed(FEED, { fetchImpl }), /allowlist|HTTPS|custom ports/);
      assert.equal(calls.length, 1, "the redirect target must never be requested");
    }
  });

  test("redirects inside the allowlist work, loops end", async () => {
    let n = 0;
    const ok = await fetchAllowed(FEED, {
      fetchImpl: async () => (n++ === 0 ? redirect("/api/data/moved") : new Response("fine"))
    });
    assert.equal(await ok.text(), "fine");
    await assert.rejects(fetchAllowed(FEED, { fetchImpl: async () => redirect(FEED) }), /Too many/);
  });

  test("oversized bodies are aborted", async () => {
    let sent = 0;
    const endless = new ReadableStream({
      pull(c) {
        sent += 1024 * 1024;
        c.enqueue(new Uint8Array(1024 * 1024));
      }
    });
    await assert.rejects(fetchAllowed(FEED, { fetchImpl: async () => new Response(endless) }), /size limit/);
    assert.ok(sent <= MAX_RESPONSE_BYTES + 4 * 1024 * 1024);
  });
});

describe("untrusted observation text", () => {
  test("control characters and terminal escapes are removed and length is capped", () => {
    assert.equal(cleanUpstreamText("A\u001b]0;x\u0007B\r\nC\u202e"), "A ]0;x B C");
    assert.equal(cleanUpstreamText("x".repeat(5000), 64).length, 64);
    const obs = parseMetarObservation({
      icaoId: "EDDM",
      rawOb: "EDDM 281450Z \u001b[2J 18010KT",
      wxString: `\u001b[31m${"y".repeat(500)}`
    });
    assert.doesNotMatch(JSON.stringify(obs), /\\u001b/);
    assert.ok(obs.condition.length <= 64);
  });

  test("prototype property names are not treated as weather codes", () => {
    const obs = parseMetarObservation({ icaoId: "EDDM", wxString: "constructor", clouds: [{ cover: "__proto__" }] });
    assert.equal(obs.condition, "constructor");
    assert.equal(obs.cloudCover, "CLR");
  });
});

describe("REST server under attack", async () => {
  let upstream = 0;
  const client = createWeatherStations({
    fetchImpl: async () => {
      upstream += 1;
      await new Promise((r) => setTimeout(r, 20));
      return metar();
    }
  });
  const { server, url, port } = await startServer({ client, port: 0 });
  after(() => new Promise((r) => server.close(r)));

  const raw = (requestPath, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ port, host: "127.0.0.1", path: requestPath, headers }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    });

  test("a forged Host header is never reflected", async () => {
    const res = await raw("/openapi.json", { Host: "evil.example" });
    assert.equal(res.status, 200);
    assert.doesNotMatch(res.body, /evil\.example/);
  });

  test("path traversal, malformed targets and injection strings yield clean 4xx", async () => {
    for (const p of [
      "/../../package.json",
      "/v1/stations/..%2f..%2fpackage.json",
      "/v1/stations/%00",
      "/v1/stations/%E0%A4%A",
      "/v1/stations/1'%20OR%20'1'='1",
      "/v1/stations/__proto__",
      "/v1/stations/near?lat=NaN&lng=1",
      `/v1/stations?q=${"a".repeat(5000)}`,
      "//"
    ]) {
      const res = await raw(p);
      assert.ok(res.status >= 400 && res.status < 500, `${p} -> ${res.status}`);
      assert.doesNotMatch(res.body, /node:|at .*\.mjs|[A-Z]:\\/);
    }
  });

  test("garbage on the socket does not take the server down", async () => {
    await new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1", () => s.end("\u0000\u0001 GARBAGE\r\n\r\n"));
      s.on("error", resolve);
      s.on("close", resolve);
      s.resume();
    });
    assert.equal((await raw("/health")).status, 200);
  });

  test("parallel live lookups share a single upstream request", async () => {
    upstream = 0;
    const all = await Promise.all(
      Array.from({ length: 20 }, (_, i) => fetch(`${url}/v1/stations/${i % 2 ? "eddm" : "EDDM"}/latest?live=1`))
    );
    assert.ok(all.every((r) => r.status === 200));
    assert.equal(upstream, 1);
  });

  test("responses carry a locked-down CSP", async () => {
    assert.match((await raw("/health")).headers["content-security-policy"], /default-src 'none'/);
  });

  test("forged X-Forwarded-For entries cannot bypass the rate limit", async () => {
    const limited = await startServer({ client, port: 0, trustProxy: true, rateLimiter: new RateLimiter({ limit: 2 }) });
    try {
      const codes = [];
      for (let i = 0; i < 4; i += 1) {
        const r = await fetch(`${limited.url}/health`, { headers: { "X-Forwarded-For": `10.0.0.${i}, 203.0.113.7` } });
        codes.push(r.status);
      }
      assert.deepEqual(codes, [200, 200, 429, 429]);
    } finally {
      await new Promise((r) => limited.server.close(r));
    }
  });

  test("failure reasons do not leak internals", async () => {
    const failing = createWeatherStations({
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED 10.1.2.3:443");
      }
    });
    const s = await startServer({ client: failing, port: 0 });
    try {
      const obs = await (await fetch(`${s.url}/v1/stations/EDDM/latest?live=1`)).json();
      assert.equal(obs.fallback, true);
      assert.equal(obs.fallbackReason, "Live upstream unavailable");
    } finally {
      await new Promise((r) => s.server.close(r));
    }
  });
});

test("LiveCache bounds concurrency and size and drops failures", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const cache = new LiveCache({ maxConcurrent: 2, maxEntries: 2 });
  const a = cache.get("a", () => gate);
  const b = cache.get("b", () => gate);
  assert.equal(cache.get("c", () => gate), null);
  release(1);
  await Promise.all([a, b]);
  await cache.get("c", async () => 3);
  assert.ok(cache.entries.size <= 2);
  await assert.rejects(cache.get("bad", async () => { throw new Error("x"); }));
  assert.equal(cache.entries.has("bad"), false);
  assert.equal(cache.active, 0);
});

test("SQLite catalogs are opened read-only", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ows-sec-"));
  try {
    const dbPath = path.join(dir, "s.sqlite");
    await buildStationDatabase({ outputPath: dbPath });
    const store = openStationDatabase(dbPath);
    assert.equal(store.getStation("x' OR '1'='1"), null);
    store.close();
    assert.throws(() => openStationDatabase(path.join(dir, "missing.sqlite")));
    assert.equal(fs.existsSync(path.join(dir, "missing.sqlite")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP exposes only read-only weather tools and rejects oversized input", async () => {
  const { handleLine } = createMcpHandler();
  const rpc = async (method, params) => JSON.parse(await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })));
  const { tools } = (await rpc("tools/list")).result;
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "get_station", "latest_observation", "list_sources", "search_stations", "stations_near"
  ]);
  const long = await rpc("tools/call", { name: "search_stations", arguments: { query: "a".repeat(10_000) } });
  assert.equal(long.error.code, -32602);
  const traversal = await rpc("tools/call", { name: "get_station", arguments: { id: "../../package.json" } });
  assert.equal(traversal.result.isError, true);
  const batch = JSON.parse(await handleLine(JSON.stringify(Array(51).fill({ jsonrpc: "2.0", id: 1, method: "ping" }))));
  assert.equal(batch.error.code, -32600);
});

test("source tree uses no process, eval or dynamic code APIs", () => {
  const dir = path.resolve(import.meta.dirname, "../src");
  for (const f of fs.readdirSync(dir, { recursive: true }).filter((n) => String(n).endsWith(".mjs"))) {
    const code = fs.readFileSync(path.join(dir, String(f)), "utf8");
    assert.doesNotMatch(code, /child_process|\beval\(|new Function|node:vm|worker_threads/, String(f));
  }
});
