#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createWeatherStations } from "./index.mjs";
import { runStdioMcp } from "./mcp.mjs";
import { startServer, VERSION } from "./server.mjs";

const HELP = `open-weather-stations ${VERSION}
Public weather & METAR station directory: CLI, REST server and MCP server.

Usage:
  open-weather-stations near <lat> <lng> | <lat>,<lng> [--radius <km>] [--limit <n>] [--country CC] [--network <id>] [--live]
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

const BOOLEAN_FLAGS = new Set([
  "json",
  "live",
  "mcp",
  "help",
  "version",
  "trust-proxy"
]);

const STRING_FLAGS = new Set([
  "radius",
  "limit",
  "country",
  "network",
  "port",
  "host",
  "db"
]);

const SHORT_FLAGS = Object.freeze({
  "-h": "help",
  "-v": "version"
});

class UsageError extends Error {}

function isNumericArg(token) {
  return /^-[0-9]+(?:\.[0-9]+)?(?:,-?[0-9]+(?:\.[0-9]+)?)?$/.test(token);
}

function parseCliArgv(argv) {
  const values = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);

    if (arg === "--") {
      for (let j = i + 1; j < argv.length; j += 1) {
        positionals.push(String(argv[j]));
      }
      break;
    }

    if (SHORT_FLAGS[arg]) {
      values[SHORT_FLAGS[arg]] = true;
      continue;
    }

    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      const rawName = eqIdx === -1 ? arg.slice(2) : arg.slice(2, eqIdx);
      const inlineVal = eqIdx === -1 ? undefined : arg.slice(eqIdx + 1);

      if (BOOLEAN_FLAGS.has(rawName)) {
        if (inlineVal === undefined) {
          values[rawName] = true;
        } else if (inlineVal === "true" || inlineVal === "1") {
          values[rawName] = true;
        } else if (inlineVal === "false" || inlineVal === "0") {
          values[rawName] = false;
        } else {
          throw new UsageError(`Flag --${rawName} does not take a value`);
        }
        continue;
      }

      if (STRING_FLAGS.has(rawName)) {
        if (inlineVal !== undefined) {
          values[rawName] = inlineVal;
        } else {
          if (i + 1 >= argv.length) {
            throw new UsageError(`Option --${rawName} requires a value`);
          }
          values[rawName] = String(argv[i + 1]);
          i += 1;
        }
        continue;
      }

      throw new UsageError(`Unknown option "${arg}"`);
    }

    if (arg.startsWith("-") && arg.length > 1 && !isNumericArg(arg)) {
      throw new UsageError(`Unknown option "${arg}"`);
    }

    positionals.push(arg);
  }

  return { values, positionals };
}

function parseNearCoords(args) {
  if (args.length === 1 && args[0].includes(",")) {
    const parts = args[0].split(",").map((s) => s.trim());
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new UsageError("near requires <lat> <lng> or <lat>,<lng>");
    }
    return [num(parts[0], "lat"), num(parts[1], "lng")];
  }
  if (args.length === 2) {
    const rawLat = args[0].replace(/,+$/, "").trim();
    const rawLng = args[1].trim();
    return [num(rawLat, "lat"), num(rawLng, "lng")];
  }
  throw new UsageError("near requires <lat> <lng> or <lat>,<lng>");
}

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
    parsed = parseCliArgv(argv);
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
        const [lat, lng] = parseNearCoords(args);
        const stations = client.stationsNear(lat, lng, {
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
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(fs.realpathSync(process.argv[1])).href ===
      pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href
    );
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
