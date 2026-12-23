import fs from "node:fs";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createWeatherStations } from "./index.mjs";
import { VERSION } from "./server.mjs";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = Object.freeze({ name: "open-weather-stations", version: VERSION });

const MAX_ARGUMENT_LENGTH = 200;
const MAX_BATCH_LENGTH = 50;

const ICAO_OR_ID = { type: "string", minLength: 1, maxLength: 64, description: "Station id, ICAO code or WMO id" };

export const TOOLS = Object.freeze([
  {
    name: "search_stations",
    description: "Search weather stations by name, id, ICAO, WMO id, country or network.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 200, description: "Free-text query (empty lists all)" },
        country: { type: "string", description: "ISO 3166-1 alpha-2 country filter" },
        network: { type: "string", description: "Source/network id filter" },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 25 }
      }
    }
  },
  {
    name: "stations_near",
    description: "Find weather stations near a WGS-84 coordinate, nearest first (with distanceKm).",
    inputSchema: {
      type: "object",
      required: ["lat", "lng"],
      properties: {
        lat: { type: "number", minimum: -90, maximum: 90 },
        lng: { type: "number", minimum: -180, maximum: 180 },
        radiusKm: { type: "number", exclusiveMinimum: 0, default: 100 },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 20 },
        country: { type: "string" },
        network: { type: "string" }
      }
    }
  },
  {
    name: "get_station",
    description: "Get metadata for one weather station.",
    inputSchema: { type: "object", required: ["id"], properties: { id: ICAO_OR_ID } }
  },
  {
    name: "latest_observation",
    description:
      "Latest observation for a station. Returns the bundled sample unless live=true, which queries the upstream public feed and falls back to the sample on failure.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: ICAO_OR_ID, live: { type: "boolean", default: false } }
    }
  },
  {
    name: "list_sources",
    description: "List upstream data sources with license and attribution requirements.",
    inputSchema: { type: "object", properties: {} }
  }
]);

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function textResult(value, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], isError };
}

/**
 * Creates a transport-independent JSON-RPC 2.0 handler for the MCP server.
 * @param {{ client?: ReturnType<typeof createWeatherStations> }} [options]
 */
export function createMcpHandler(options = {}) {
  const client = options.client ?? createWeatherStations();

  async function callTool(name, args = {}) {
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      throw new RpcError(-32602, "Tool arguments must be an object");
    }
    for (const [key, value] of Object.entries(args)) {
      if (typeof value === "string" && value.length > MAX_ARGUMENT_LENGTH) {
        throw new RpcError(-32602, `Tool argument "${key.slice(0, 64)}" is too long`);
      }
    }
    try {
      switch (name) {
        case "search_stations": {
          const stations = client.searchStations(args.query ?? "", {
            country: args.country,
            network: args.network,
            limit: args.limit
          });
          return textResult({ count: stations.length, stations });
        }
        case "stations_near": {
          if (args.lat === undefined || args.lng === undefined) {
            return textResult({ error: "lat and lng are required" }, true);
          }
          const stations = client.stationsNear(args.lat, args.lng, {
            radiusKm: args.radiusKm,
            limit: args.limit,
            country: args.country,
            network: args.network
          });
          return textResult({ count: stations.length, stations });
        }
        case "get_station": {
          const station = client.getStation(args.id);
          return station ? textResult(station) : textResult({ error: `Unknown station "${args.id}"` }, true);
        }
        case "latest_observation": {
          const obs = await client.getLatestObservation(args.id, { live: args.live === true });
          return obs ? textResult(obs) : textResult({ error: `Unknown station "${args.id}"` }, true);
        }
        case "list_sources": {
          const sources = client.listSources();
          return textResult({ count: sources.length, sources });
        }
        default:
          throw new RpcError(-32602, `Unknown tool: ${name}`);
      }
    } catch (err) {
      if (err instanceof RpcError) throw err;
      return textResult({ error: err instanceof Error ? err.message : String(err) }, true);
    }
  }

  async function dispatch(method, params) {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            "Public weather station directory. Use stations_near or search_stations to find a station, then latest_observation (live=true for upstream data)."
        };
      case "ping":
        return {};
      case "tools/list":
        return { tools: TOOLS };
      case "tools/call":
        if (!params || typeof params.name !== "string") {
          throw new RpcError(-32602, "tools/call requires a tool name");
        }
        return callTool(params.name, params.arguments ?? {});
      case "resources/list":
        return { resources: [] };
      case "prompts/list":
        return { prompts: [] };
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  /**
   * Handles one parsed JSON-RPC message. Returns a response object, or null for notifications.
   */
  async function handleMessage(msg) {
    if (msg === null || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const isNotification = !Object.hasOwn(msg, "id");
    if (typeof msg.method !== "string") {
      // A response from the client to a server request: ignore.
      return isNotification || "result" in msg || "error" in msg
        ? null
        : { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32600, message: "Invalid Request" } };
    }
    try {
      const result = await dispatch(msg.method, msg.params);
      return isNotification ? null : { jsonrpc: "2.0", id: msg.id, result };
    } catch (err) {
      if (isNotification) return null;
      const known = err instanceof RpcError;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: known ? err.code : -32603,
          message: known ? err.message : "Internal error",
          ...(known && err.data !== undefined ? { data: err.data } : {})
        }
      };
    }
  }

  /** Handles a raw line of text (single message or batch). Returns a serialised reply or null. */
  async function handleLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    if (Array.isArray(parsed)) {
      if (parsed.length === 0 || parsed.length > MAX_BATCH_LENGTH) {
        return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      }
      const replies = (await Promise.all(parsed.map(handleMessage))).filter(Boolean);
      return replies.length ? JSON.stringify(replies) : null;
    }
    const reply = await handleMessage(parsed);
    return reply ? JSON.stringify(reply) : null;
  }

  return { handleMessage, handleLine, client };
}

/**
 * Runs the MCP server over newline-delimited JSON-RPC on stdio (or any streams).
 * stdout carries protocol messages only; diagnostics go to stderr.
 * @returns {Promise<void>} resolves when input closes and pending work drains
 */
export function runStdioMcp(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const handler = createMcpHandler(options);
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const pending = new Set();

  rl.on("line", (line) => {
    if (!line.trim()) return;
    const task = handler
      .handleLine(line)
      .then((reply) => {
        if (reply) output.write(`${reply}\n`);
      })
      .catch((err) => {
        process.stderr.write(`[open-weather-stations] ${err?.stack ?? err}\n`);
      })
      .finally(() => pending.delete(task));
    pending.add(task);
  });

  return new Promise((resolve) => {
    rl.once("close", async () => {
      await Promise.allSettled([...pending]);
      resolve();
    });
  });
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
  runStdioMcp().catch((err) => {
    process.stderr.write(`Fatal: ${err?.stack ?? err}\n`);
    process.exitCode = 1;
  });
}
