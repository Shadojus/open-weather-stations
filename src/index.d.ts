export interface Observation {
  stationId: string;
  observedAt: string;
  source: string;
  isLive: boolean;
  fallback?: boolean;
  fallbackReason?: string;
  temperatureC: number | null;
  dewpointC: number | null;
  humidityPct: number | null;
  pressureHpa: number | null;
  windDirectionDeg: number | null;
  windSpeedKt: number | null;
  windSpeedKmh: number | null;
  windGustKmh: number | null;
  visibilityM: number | null;
  cloudCover: string | null;
  condition: string | null;
  rawMetar: string | null;
}

export interface WeatherStation {
  stationId: string;
  icaoId: string | null;
  wmoId: string | null;
  name: string;
  country: string;
  continent: string;
  lat: number;
  lng: number;
  elevationM: number;
  network: string;
  sensors: string[];
  license: string;
  sampleObservation: Observation;
}

export interface NearbyWeatherStation extends WeatherStation {
  distanceKm: number;
}

export interface WeatherSource {
  id: string;
  name: string;
  provider: string;
  country: string;
  endpoint: string;
  host: string;
  liveSupported: boolean;
  license: string;
  spdx: string;
  attribution: string;
  attributionRequired: boolean;
  updateCadenceMinutes: number;
  formats: string[];
  documentationUrl: string;
}

export interface StationsNearOptions {
  radiusKm?: number;
  limit?: number;
  country?: string;
  network?: string;
}

export interface SearchStationsOptions {
  country?: string;
  network?: string;
  limit?: number;
}

export interface LatestObservationOptions {
  live?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface CreateWeatherStationsOptions {
  dbPath?: string;
  seedPath?: string;
  sourcesPath?: string;
  world?: boolean;
  fetchImpl?: typeof fetch;
}

export interface WeatherStationsClient {
  readonly backend: "sqlite" | "seed";
  listSources(): WeatherSource[];
  getStation(id: string): WeatherStation | null;
  stationsNear(lat: number, lng: number, options?: StationsNearOptions): NearbyWeatherStation[];
  searchStations(query?: string, options?: SearchStationsOptions): WeatherStation[];
  getLatestObservation(id: string, options?: LatestObservationOptions): Promise<Observation | null>;
  countStations(): number;
  close(): void;
}

export interface StationDatabase {
  readonly dbPath: string;
  getMetadata(): Record<string, string>;
  getAllStations(): WeatherStation[];
  getStation(id: string): WeatherStation | null;
  stationsWithinLatBand(minLat: number, maxLat: number): WeatherStation[];
  close(): void;
}

export declare const USER_AGENT: string;
export declare const ALLOWED_HOSTS: readonly string[];

export declare function assertAllowedUrl(rawUrl: string | URL): URL;
export declare function fetchAllowed(
  rawUrl: string | URL,
  options?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    headers?: Record<string, string>;
  }
): Promise<Response>;

export declare function calculateRelativeHumidity(
  tempC: number | null | undefined,
  dewpointC: number | null | undefined
): number | null;

export declare function parseMetarText(
  rawText: string,
  options?: { stationId?: string; referenceDate?: Date }
): Observation;

export declare function parseMetarObservation(
  input: string | Record<string, unknown>,
  fallbackStationId?: string
): Observation;

export declare function fetchLiveMetar(
  icaoIds: string | string[],
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<Observation[]>;

export declare function parseDwdPoiCsv(
  csvText: string,
  options?: { stationId?: string; source?: string; elevationM?: number }
): Observation;

export declare function fetchLiveDwdPoi(
  wmoId: string,
  options?: { stationId?: string; elevationM?: number; fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<Observation>;

export declare function fetchLiveGeoSphere(
  wmoOrTawesId: string,
  options?: { stationId?: string; fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<Observation>;

export declare function parseMetNorwayForecast(
  payload: Record<string, unknown>,
  options?: { stationId?: string; nowMs?: number }
): Observation;

export declare function fetchLiveMetNorway(
  lat: number,
  lng: number,
  options?: { stationId?: string; altitude?: number; fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<Observation>;

export declare function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number;
export declare function openStationDatabase(dbPath: string): StationDatabase;

export declare function createWeatherStations(
  options?: CreateWeatherStationsOptions
): WeatherStationsClient;

export declare function stationsNear(
  lat: number,
  lng: number,
  options?: StationsNearOptions
): NearbyWeatherStation[];

export declare function getStation(id: string): WeatherStation | null;

export declare function searchStations(
  query?: string,
  options?: SearchStationsOptions
): WeatherStation[];

export declare function getLatestObservation(
  id: string,
  options?: LatestObservationOptions
): Promise<Observation | null>;

export declare function listSources(): WeatherSource[];
export declare function loadWorldStations(worldPath?: string): WeatherStation[];
