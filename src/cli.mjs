#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { createWeatherStations } from "./index.mjs";
import { runStdioMcp } from "./mcp.mjs";
import { startServer, VERSION } from "./server.mjs";

const HELP = `open-weather-stations ${VERSION}
Public weather & METAR station directory: CLI, REST server and MCP server.

Usage:
  open-weather-stations near <lat> <lng> [--radius <km>] [--limit <n>] [--country CC] [--network <id>] [--live]
  open-weather-stations station <id> [--live]
  open-weather-stations search [query...] [--country CC] [--network <id>] [--limit <n>]
  open-weather-stations sources
  open-weather-stations serve [--port 8787] [--host 127.0.0.1] [--trust-proxy]
  open-weather-stations --mcp            Start MCP server (JSON-RPC over stdio)

Options:
  --json         Machine-readable JSON output
  --live         Fetch live upstream observations (falls back to bundled sample)
  --db <path>    Use a SQLite database built with "npm run build:data"
  -h, --help     Show help
  -v, --version  Show version
`;

const OPTIONS = {
  json: { type: "boolean" },
  live: { type: "boolean" },
  mcp: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  radius: { type: "string" },
  limit: { type: "string" },
  country: { type: "string" },
  network: { type: "string" },
  port: { type: "string" },
  host: { type: "string" },
  db: { type: "string" },
  "trust-proxy": { type: "boolean" }
};

class UsageError extends Error {}

function num(value, name) {
  const n = Number(value);
  if (value === undefined || value === "" || !Number.isFinite(n)) {
    throw new UsageError(`${name} must be a number (received "${value ?? ""}")`);
  }
  return n;
}

function fmt(value, unit = "", digits = 1) {
  if (value === null || value === undefined) return "-";
  const n = typeof value === "number" && !Number.isInteger(value) ? value.toFixed(digits) : value;
  return `${n}${unit}`;
}

function pad(text, width) {
  const s = String(text);
  return s.length >= width ? s.slice(0, width) : s + " ".repeat(width - s.length);
}

function stationTable(stations) {
  if (stations.length === 0) return "No stations found.";
  const hasDist = stations.some((s) => s.distanceKm !== undefined);
  const header =
    pad("ID", 10) + pad("CC", 4) + pad("NAME", 38) + pad("LAT", 9) + pad("LNG", 10) + (hasDist ? pad("KM", 9) : "") + "NETWORK";
  const rows = stations.map(
    (s) =>
      pad(s.stationId, 10) +
      pad(s.country, 4) +
      pad(s.name, 38) +
      pad(s.lat.toFixed(3), 9) +
      pad(s.lng.toFixed(3), 10) +
      (hasDist ? pad(s.distanceKm ?? "", 9) : "") +
      s.network
  );
  return [header, ...rows].join("\n");
}

function observationLines(obs) {
  const tag = obs.isLive ? "LIVE" : obs.fallback ? "SAMPLE (live fetch failed)" : "SAMPLE";
  const lines = [
    `Observation [${tag}] ${obs.observedAt ?? ""}`,
    `  Temperature  ${fmt(obs.temperatureC, " °C")}   Dewpoint ${fmt(obs.dewpointC, " °C")}   Humidity ${fmt(obs.humidityPct, " %")}`,
    `  Pressure     ${fmt(obs.pressureHpa, " hPa")}   Visibility ${fmt(obs.visibilityM, " m")}`,
    `  Wind         ${fmt(obs.windDirectionDeg, "°")} @ ${fmt(obs.windSpeedKmh, " km/h")}  gust ${fmt(obs.windGustKmh, " km/h")}`,
    `  Sky          ${obs.cloudCover || "-"} · ${obs.condition || "-"}`
  ];
  if (obs.rawMetar) lines.push(`  METAR        ${obs.rawMetar}`);
  if (obs.fallbackReason) lines.push(`  Note         ${obs.fallbackReason}`);
  return lines;
}

function stationLines(st) {
  return [
    `${st.name}  (${st.stationId})`,
    `  Country    ${st.country} · ${st.continent}`,
    `  Location   ${st.lat}, ${st.lng} · ${st.elevationM} m`,
    `  IDs        ICAO ${st.icaoId ?? "-"} · WMO ${st.wmoId ?? "-"}`,
    `  Network    ${st.network} · License ${st.license}`,
    `  Sensors    ${st.sensors.join(", ")}`
  ];
}

/**
 * Runs the CLI. Returns the process exit code.
 * @param {string[]} argv arguments after the executable/script
 * @param {{ stdout?: {write(s:string):any}, stderr?: {write(s:string):any}, client?: any, stdin?: any }} [io]
 */
export async function run(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const out = (text = "") => stdout.write(`${text}\n`);

  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    stderr.write(`Error: ${err.message}\n\n${HELP}`);
    return 2;
  }
  const { values, positionals } = parsed;

  if (values.help) {
    out(HELP);
    return 0;
  }
  if (values.version) {
    out(VERSION);
    return 0;
  }

  if (values.mcp) {
    const client = io.client ?? createWeatherStations(values.db ? { dbPath: values.db } : {});
    await runStdioMcp({ client, input: io.stdin, output: io.stdout });
    return 0;
  }

  const [command, ...args] = positionals;
  if (!command) {
    stderr.write(HELP);
    return 2;
  }

  const ownsClient = !io.client;
  const client = io.client ?? createWeatherStations(values.db ? { dbPath: values.db } : {});
  const asJson = Boolean(values.json);
  const live = Boolean(values.live);

  try {
    switch (command) {
      case "near": {
        if (args.length !== 2) throw new UsageError("near requires <lat> <lng>");
        const stations = client.stationsNear(num(args[0], "lat"), num(args[1], "lng"), {
          radiusKm: values.radius !== undefined ? num(values.radius, "--radius") : undefined,
          limit: values.limit !== undefined ? num(values.limit, "--limit") : undefined,
          country: values.country,
          network: values.network
        });
        let observations;
        if (live) {
          const results = await Promise.all(
            stations.slice(0, 10).map((s) => client.getLatestObservation(s.stationId, { live: true }))
          );
          observations = Object.fromEntries(stations.slice(0, 10).map((s, i) => [s.stationId, results[i]]));
        }
        if (asJson) {
          out(JSON.stringify({
            count: stations.length,
            stations: observations ? stations.map((s) => ({ ...s, latest: observations[s.stationId] })) : stations
          }, null, 2));
        } else {
          out(stationTable(stations));
          if (observations) {
            for (const s of stations.slice(0, 10)) {
              out(`\n${s.stationId} ${s.name}`);
              if (observations[s.stationId]) observationLines(observations[s.stationId]).forEach(out);
            }
          }
        }
        return 0;
      }

      case "station": {
        if (args.length !== 1) throw new UsageError("station requires <id>");
        const station = client.getStation(args[0]);
        if (!station) {
          stderr.write(`Error: unknown station "${args[0]}"\n`);
          return 1;
        }
        const latest = await client.getLatestObservation(args[0], { live });
        if (asJson) {
          out(JSON.stringify({ ...station, latest }, null, 2));
        } else {
          stationLines(station).forEach(out);
          out();
          if (latest) observationLines(latest).forEach(out);
        }
        return 0;
      }

      case "search": {
        const stations = client.searchStations(args.join(" "), {
          country: values.country,
          network: values.network,
          limit: values.limit !== undefined ? num(values.limit, "--limit") : undefined
        });
        if (asJson) out(JSON.stringify({ count: stations.length, stations }, null, 2));
        else out(stationTable(stations));
        return 0;
      }

      case "sources": {
        const sources = client.listSources();
        if (asJson) {
          out(JSON.stringify({ count: sources.length, sources }, null, 2));
        } else {
          for (const s of sources) {
            out(`${pad(s.id, 24)}${pad(s.country, 8)}${pad(s.license, 14)}${s.liveSupported ? "live " : "     "}${s.attribution}`);
          }
        }
        return 0;
      }

      case "serve": {
        const port = values.port !== undefined ? num(values.port, "--port") : 8787;
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--port must be 0-65535");
        const { url, server } = await startServer({
          client,
          port,
          host: values.host ?? "127.0.0.1",
          trustProxy: Boolean(values["trust-proxy"])
        });
        stderr.write(`open-weather-stations ${VERSION} listening on ${url}  (OpenAPI: ${url}/openapi.json)\n`);
        await new Promise((resolve) => {
          const stop = () => server.close(() => resolve());
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
        return 0;
      }

      default:
        throw new UsageError(`unknown command "${command}"`);
    }
  } catch (err) {
    if (err instanceof UsageError || err instanceof RangeError) {
      stderr.write(`Error: ${err.message}\n`);
      return 2;
    }
    stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    if (ownsClient && command !== "serve") client.close();
  }
}

function isMain() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  run(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`Fatal: ${err?.stack ?? err}\n`);
      process.exitCode = 1;
    }
  );
}
