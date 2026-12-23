import { createMap } from "./map.js";

const $ = (id) => document.getElementById(id);
const T = {
  en: {
    skip: "Skip to search", title: "The weather right now, around the world",
    lead: "Current values for 131 weather stations and airports. Pick a station on the map or search for one. Free, without sign-up.",
    search: "Search station", searchPh: "Station, city or code, e.g. Oslo or EDDM", near: "Nearest to me", modes: "Map view",
    temp: "Temperature", wind: "Wind", press: "Pressure", cloud: "Clouds", mapLabel: "World map",
    mapHelp: "World map. Arrow keys move, plus and minus zoom, 0 shows the whole world. The table below lists the same stations.",
    zin: "Zoom in", zout: "Zoom out", world: "Whole world", reload: "Refresh",
    hintTouch: "Use two fingers to move the map", hintWheel: "Hold Ctrl and scroll to zoom the map", hintWheelMac: "Hold ⌘ and scroll to zoom the map",
    loading: "Loading current values…", ok: (n, t) => `${n} stations · as of ${t}`, fail: "Current values are not available right now. Please try again in a moment.",
    old: (t) => `Refresh failed. Showing values from ${t}.`, noList: "The station list could not be loaded. Please reload the page.",
    none: "No station found.", locating: "Finding your location…", locFail: "Your location is not available. Please search for a station instead.", away: (km) => `${km} km from you`,
    listTitle: "All stations", cStation: "Station", cCountry: "Country", cTemp: "Temperature", cWind: "Wind", cSky: "Sky", more: (n) => `Show all ${n} stations`,
    dew: "Dew point", hum: "Humidity", gust: "Gusts", elev: "Elevation", codes: "Codes", net: "Official network",
    from: (d) => `from ${d}`, calm: "calm", asof: (t) => `As of ${t} (your time)`, model: "Calculated by Open-Meteo weather models for this location, not read from the instrument. The library below fetches the official station reports.",
    devTitle: "Use the data yourself", devLead: "The open source library fetches official station reports as a command line tool, web API, MCP server or Python package.", copy: "Copy", copied: "Copied.", copyFail: "Press Ctrl+C to copy.",
    srcNote: "Values on this page are computed by weather models for the station's location. Your location, if you share it, never leaves your browser.", live: "Live version with station measurements", code: "Source code on GitHub",
    dirs: ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"],
    sky: { 0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Freezing fog", 51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle", 56: "Freezing drizzle", 57: "Freezing drizzle", 61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain", 71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow grains", 80: "Light showers", 81: "Showers", 82: "Heavy showers", 85: "Snow showers", 86: "Heavy snow showers", 95: "Thunderstorm", 96: "Thunderstorm with hail", 99: "Thunderstorm with hail" },
  },
  de: {
    skip: "Zur Suche springen", title: "Das Wetter gerade jetzt, weltweit",
    lead: "Aktuelle Werte für 131 Wetterstationen und Flughäfen. Wähle eine Station auf der Karte oder such nach ihr. Kostenlos und ohne Anmeldung.",
    search: "Station suchen", searchPh: "Station, Stadt oder Kennung, z. B. Oslo oder EDDM", near: "In meiner Nähe", modes: "Kartenansicht",
    temp: "Temperatur", wind: "Wind", press: "Luftdruck", cloud: "Wolken", mapLabel: "Weltkarte",
    mapHelp: "Weltkarte. Pfeiltasten verschieben, Plus und Minus zoomen, 0 zeigt die ganze Welt. Die Tabelle darunter enthält dieselben Stationen.",
    zin: "Hineinzoomen", zout: "Herauszoomen", world: "Ganze Welt", reload: "Aktualisieren",
    hintTouch: "Karte mit zwei Fingern verschieben", hintWheel: "Strg halten und scrollen, um zu zoomen", hintWheelMac: "⌘ halten und scrollen, um zu zoomen",
    loading: "Aktuelle Werte werden geladen…", ok: (n, t) => `${n} Stationen · Stand ${t} Uhr`, fail: "Aktuelle Werte sind gerade nicht verfügbar. Bitte versuch es gleich noch einmal.",
    old: (t) => `Aktualisieren hat nicht geklappt. Angezeigt werden die Werte von ${t} Uhr.`, noList: "Die Stationsliste konnte nicht geladen werden. Bitte lade die Seite neu.",
    none: "Keine Station gefunden.", locating: "Standort wird ermittelt…", locFail: "Dein Standort ist nicht verfügbar. Such bitte nach einer Station.", away: (km) => `${km} km von dir entfernt`,
    listTitle: "Alle Stationen", cStation: "Station", cCountry: "Land", cTemp: "Temperatur", cWind: "Wind", cSky: "Himmel", more: (n) => `Alle ${n} Stationen zeigen`,
    dew: "Taupunkt", hum: "Luftfeuchte", gust: "Böen", elev: "Höhe", codes: "Kennungen", net: "Offizielles Messnetz",
    from: (d) => `aus ${d}`, calm: "windstill", asof: (t) => `Stand ${t} Uhr (deine Zeit)`, model: "Von den Wettermodellen von Open-Meteo für diesen Ort berechnet, nicht am Messgerät abgelesen. Die Bibliothek weiter unten holt die offiziellen Stationsmeldungen.",
    devTitle: "Daten selbst nutzen", devLead: "Die offene Bibliothek holt die offiziellen Stationsmeldungen: als Kommandozeilenprogramm, Web-Schnittstelle, MCP-Server oder Python-Paket.", copy: "Kopieren", copied: "Kopiert.", copyFail: "Zum Kopieren Strg+C drücken.",
    srcNote: "Die Werte auf dieser Seite berechnen Wettermodelle für den Ort der Station. Dein Standort verlässt deinen Browser nicht.", live: "Live-Fassung mit Messwerten der Stationen", code: "Quellcode auf GitHub",
    dirs: ["Nord", "Nordost", "Ost", "Südost", "Süd", "Südwest", "West", "Nordwest"],
    sky: { 0: "Klar", 1: "Überwiegend klar", 2: "Teils bewölkt", 3: "Bedeckt", 45: "Nebel", 48: "Gefrierender Nebel", 51: "Leichter Nieselregen", 53: "Nieselregen", 55: "Starker Nieselregen", 56: "Gefrierender Nieselregen", 57: "Gefrierender Nieselregen", 61: "Leichter Regen", 63: "Regen", 65: "Starker Regen", 66: "Gefrierender Regen", 67: "Gefrierender Regen", 71: "Leichter Schneefall", 73: "Schneefall", 75: "Starker Schneefall", 77: "Schneegriesel", 80: "Leichte Schauer", 81: "Schauer", 82: "Kräftige Schauer", 85: "Schneeschauer", 86: "Kräftige Schneeschauer", 95: "Gewitter", 96: "Gewitter mit Hagel", 99: "Gewitter mit Hagel" },
  },
};
const param = new URLSearchParams(location.search);
let lang = T[param.get("lang")] ? param.get("lang") : (navigator.language || "en").toLowerCase().startsWith("de") ? "de" : "en";
let t = T[lang], stations = [], values = new Map(), asOf = null, mode = "temp", selected = null, map, allRows = false, tab = 0, note = "loading";

const fmt = (v, digits = 0) => (Number.isFinite(v) ? (Number(v.toFixed(digits)) + 0).toLocaleString(lang === "de" ? "de-DE" : "en-GB", { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false }).replace("-", "−") : "—");
const unit = (v, u, digits) => (Number.isFinite(v) ? `${fmt(v, digits)} ${u}` : "—");
const clock = (d) => d.toLocaleTimeString(lang === "de" ? "de-DE" : "en-GB", { hour: "2-digit", minute: "2-digit" });
const country = (code) => { try { return new Intl.DisplayNames([lang], { type: "region" }).of(code) || code; } catch { return code; } };
const plain = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const wind = (o) => (!o || !Number.isFinite(o.wind) ? "—" : o.wind < 1 ? t.calm : `${fmt(o.wind)} km/h${Number.isFinite(o.dir) ? ` ${t.from(t.dirs[Math.round(o.dir / 45) % 8])}` : ""}`);
function node(tag, props = {}, ...kids) { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; }

/* ── Map colours ── */
const RAMPS = {
  temp: [[-30, 120, 70, 200], [-10, 60, 120, 225], [5, 60, 180, 215], [15, 90, 195, 120], [25, 240, 200, 70], [35, 235, 110, 60], [45, 205, 45, 60]],
  wind: [[0, 70, 110, 140], [20, 80, 180, 200], [45, 240, 200, 70], [80, 230, 80, 70]],
  press: [[975, 150, 90, 210], [1000, 80, 140, 225], [1013, 90, 190, 180], [1030, 240, 200, 70], [1045, 235, 120, 60]],
  cloud: [[0, 245, 200, 80], [50, 160, 185, 205], [100, 110, 130, 150]],
};
function pinOf(st) {
  const o = values.get(st.stationId);
  const v = o && { temp: o.temp, wind: o.wind, press: o.press, cloud: o.cloud }[mode];
  if (!Number.isFinite(v)) return null;
  const ramp = RAMPS[mode];
  let i = 0;
  while (i < ramp.length - 2 && v > ramp[i + 1][0]) i += 1;
  const a = ramp[i], b = ramp[i + 1], u = Math.min(1, Math.max(0, (v - a[0]) / (b[0] - a[0])));
  const rgb = [1, 2, 3].map((k) => Math.round(a[k] + (b[k] - a[k]) * u));
  const light = rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114 > 125;
  return { text: fmt(v) + (mode === "temp" ? "°" : mode === "cloud" ? " %" : ""), color: `rgb(${rgb})`, ink: light ? "#08131f" : "#fff" };
}

/* ── Current values: one request for all stations ── */
let busy = false;
async function load() {
  if (busy || !stations.length) return;
  busy = true; $("reload").disabled = true; note = "loading"; renderStatus();
  const list = (k) => stations.map((s) => s[k].toFixed(3)).join(",");
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${list("lat")}&longitude=${list("lng")}&current=temperature_2m,relative_humidity_2m,dew_point_2m,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m,cloud_cover,weather_code`;
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 20000);
  try {
    const r = await fetch(url, { signal: stop.signal, referrerPolicy: "no-referrer" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const all = await r.json();
    if (!Array.isArray(all) || all.length !== stations.length) throw new Error("unexpected answer");
    const next = new Map();
    let newest = null;
    all.forEach(({ current: c } = {}, i) => {
      const time = c && new Date(`${c.time}Z`);
      if (!c || !Number.isFinite(c.temperature_2m) || Number.isNaN(time.getTime())) return;
      if (!newest || time > newest) newest = time;
      next.set(stations[i].stationId, { time, temp: c.temperature_2m, dew: c.dew_point_2m, hum: c.relative_humidity_2m, press: c.pressure_msl, wind: c.wind_speed_10m, dir: c.wind_direction_10m, gust: c.wind_gusts_10m, cloud: c.cloud_cover, code: c.weather_code });
    });
    if (!next.size) throw new Error("no values");
    values = next; asOf = newest; note = "ok";
  } catch { note = asOf ? "old" : "fail"; } finally { clearTimeout(timer); busy = false; $("reload").disabled = false; }
  render();
}

/* ── Views ── */
function renderStatus() {
  $("status").textContent = note === "ok" ? t.ok(values.size, clock(asOf)) : note === "old" ? t.old(clock(asOf)) : t[note] || note;
}
function renderNow() {
  const s = selected, box = $("now");
  box.hidden = !s;
  if (!s) return;
  const o = values.get(s.stationId);
  const dl = node("dl");
  for (const [k, v] of [[t.wind, wind(o)], [t.gust, unit(o?.gust, "km/h")], [t.hum, unit(o?.hum, "%")], [t.dew, unit(o?.dew, "°C", 1)], [t.press, unit(o?.press, "hPa")], [t.cloud, unit(o?.cloud, "%")], [t.elev, unit(s.elevationM, "m")], [t.codes, [s.icaoId, s.wmoId && `WMO ${s.wmoId}`].filter(Boolean).join(" · ") || s.stationId], [t.net, `${s.network} (${s.license})`]]) dl.append(node("div", {}, node("dt", { textContent: k }), node("dd", { textContent: v })));
  box.replaceChildren(
    node("div", { className: "now" },
      node("div", {}, node("h2", { textContent: s.name }), node("p", { className: "muted", textContent: [country(s.country), Number.isFinite(s.away) ? t.away(fmt(s.away)) : ""].filter(Boolean).join(" · ") })),
      node("div", {}, node("div", { className: "big", textContent: unit(o?.temp, "°C", 1) }), node("p", { className: "muted", textContent: t.sky[o?.code] || "" }))),
    dl,
    node("p", { className: "muted", textContent: o ? `${t.asof(clock(o.time))}. ${t.model}` : note === "loading" ? t.loading : t.fail }));
}
function renderRows() {
  const list = allRows ? stations : stations.slice(0, 12);
  $("rows").replaceChildren(...list.map((s) => {
    const o = values.get(s.stationId), b = node("button", { type: "button", textContent: s.name });
    b.addEventListener("click", () => { select(s, true); $("now").scrollIntoView({ block: "center" }); });
    const cell = (text, className = "") => node("td", { textContent: text, className });
    return node("tr", { className: s === selected ? "on" : "" }, node("td", {}, b), cell(country(s.country)), cell(unit(o?.temp, "°C", 1), "n"), cell(unit(o?.wind, "km/h"), "n"), cell(t.sky[o?.code] || "—"));
  }));
  $("more").hidden = allRows || stations.length <= 12;
  $("more").textContent = t.more(stations.length);
}
function renderModes() {
  $("modes").replaceChildren(...["temp", "wind", "press", "cloud"].map((id) => {
    const b = node("button", { type: "button", textContent: `${t[id]}${{ temp: " (°C)", wind: " (km/h)", press: " (hPa)", cloud: "" }[id]}` });
    b.setAttribute("aria-pressed", String(id === mode));
    b.addEventListener("click", () => { mode = id; renderModes(); $("modes").children[["temp", "wind", "press", "cloud"].indexOf(id)].focus(); map?.redraw(); });
    return b;
  }));
}
function render() { renderStatus(); renderNow(); renderRows(); map?.redraw(); }
function select(s, fly) {
  if (selected && selected !== s) delete selected.away;
  selected = s; map?.setSelected(s);
  if (fly) map?.show(s);
  const u = new URL(location.href); u.searchParams.set("station", s.stationId); history.replaceState(null, "", u);
  renderNow(); renderRows(); renderCode();
}

/* ── Search ── */
let found = [], active = -1;
function closeHits() { $("hits").hidden = true; $("q").setAttribute("aria-expanded", "false"); $("q").removeAttribute("aria-activedescendant"); active = -1; }
function search() {
  const q = plain($("q").value.trim());
  if (!q) { found = []; closeHits(); return; }
  const rank = (s) => { const ids = [s.icaoId, s.wmoId, s.stationId].map(plain), n = plain(s.name); return ids.includes(q) ? 0 : n.startsWith(q) ? 1 : n.includes(q) ? 2 : plain(country(s.country)).startsWith(q) ? 3 : 9; };
  found = stations.map((s) => [rank(s), s]).filter(([r]) => r < 9).sort((a, b) => a[0] - b[0]).slice(0, 8).map(([, s]) => s);
  active = found.length ? 0 : -1;
  $("hits").replaceChildren(...(found.length ? found.map((s, i) => {
    const li = node("li", { id: `hit-${i}` }, `${s.name} `, node("small", { textContent: country(s.country) }));
    li.setAttribute("role", "option"); li.setAttribute("aria-selected", String(i === active));
    li.addEventListener("pointerdown", (e) => e.preventDefault());
    li.addEventListener("click", () => pick(i));
    return li;
  }) : [node("li", { textContent: t.none })]));
  $("hits").hidden = false; $("q").setAttribute("aria-expanded", "true");
  if (found.length) $("q").setAttribute("aria-activedescendant", "hit-0");
}
function pick(i) { const s = found[i]; if (!s) return; $("q").value = s.name; closeHits(); select(s, true); }
function wireSearch() {
  $("q").addEventListener("input", search);
  $("q").addEventListener("focus", () => { if ($("q").value) $("q").select(); });
  $("q").addEventListener("blur", closeHits);
  $("q").addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeHits();
    else if (e.key === "Enter") { e.preventDefault(); if ($("hits").hidden) search(); pick(Math.max(0, active)); }
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && found.length && !$("hits").hidden) {
      e.preventDefault();
      active = (active + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length;
      [...$("hits").children].forEach((li, i) => { li.setAttribute("aria-selected", String(i === active)); if (i === active) li.scrollIntoView({ block: "nearest" }); });
      $("q").setAttribute("aria-activedescendant", `hit-${active}`);
    }
  });
}
function nearest() {
  const back = note;
  const say = (text) => { $("status").textContent = text; };
  if (!navigator.geolocation) { say(t.locFail); return; }
  say(t.locating);
  navigator.geolocation.getCurrentPosition(({ coords: c }) => {
    const rad = Math.PI / 180;
    const km = (s) => 12742 * Math.asin(Math.min(1, Math.sqrt(Math.sin((s.lat - c.latitude) * rad / 2) ** 2 + Math.cos(c.latitude * rad) * Math.cos(s.lat * rad) * Math.sin((s.lng - c.longitude) * rad / 2) ** 2)));
    const best = stations.reduce((a, s) => (!a || km(s) < km(a) ? s : a), null);
    note = back === "loading" && !busy ? "ok" : note; renderStatus();
    if (best) { select(best, true); best.away = km(best); renderNow(); }
  }, () => say(t.locFail), { timeout: 12000, maximumAge: 600000 });
}

/* ── Developer snippets ── */
const TABS = [
  ["CLI", (a, b) => `git clone https://github.com/Shadojus/open-weather-stations\ncd open-weather-stations\nnode src/cli.mjs near ${a} ${b} --radius 50`],
  ["Web API", (a, b) => `curl "http://localhost:8787/v1/stations/near?lat=${a}&lng=${b}&radiusKm=50"`],
  ["MCP", () => JSON.stringify({ mcpServers: { "weather-stations": { command: "node", args: ["/path/to/open-weather-stations/src/cli.mjs", "--mcp"] } } }, null, 2)],
  ["Python", (a, b) => `pip install "git+https://github.com/Shadojus/open-weather-stations#subdirectory=python"\n\nfrom shadojus_weather_stations import WeatherStations\nws = WeatherStations()\nws.near(${a}, ${b}, radius_km=50)`],
];
function renderCode() {
  const s = selected || { lat: 48.35, lng: 11.79 };
  $("code").textContent = TABS[tab][1](s.lat.toFixed(2), s.lng.toFixed(2));
  [...$("tabs").children].forEach((b, i) => { b.setAttribute("aria-selected", String(i === tab)); b.tabIndex = i === tab ? 0 : -1; });
}
function wireCode() {
  TABS.forEach(([name], i) => {
    const b = node("button", { type: "button", textContent: name });
    b.setAttribute("role", "tab"); b.setAttribute("aria-controls", "panel");
    b.addEventListener("click", () => { tab = i; renderCode(); });
    b.addEventListener("keydown", (e) => { const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? TABS.length - 1 : 0; if (d) { tab = (tab + d) % TABS.length; renderCode(); $("tabs").children[tab].focus(); } });
    $("tabs").append(b);
  });
  $("copy").addEventListener("click", async () => {
    let done = true;
    try { await navigator.clipboard.writeText($("code").textContent); } catch { done = false; getSelection().selectAllChildren($("code")); }
    $("copied").textContent = done ? t.copied : t.copyFail; setTimeout(() => { $("copied").textContent = ""; }, 2500);
  });
}

/* ── Language, start ── */
function applyLang() {
  t = T[lang]; document.documentElement.lang = lang;
  for (const e of document.querySelectorAll("[data-t]")) e.textContent = t[e.dataset.t];
  for (const e of document.querySelectorAll("[data-al]")) e.setAttribute("aria-label", t[e.dataset.al]);
  for (const e of document.querySelectorAll("[data-ph]")) e.placeholder = t[e.dataset.ph];
  for (const b of document.querySelectorAll("[data-lang]")) b.setAttribute("aria-pressed", String(b.dataset.lang === lang));
  document.title = `${t.title} · Open Weather Stations`;
  renderModes(); render();
}
let hintTimer = 0;
function hint(kind) {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform || "");
  $("hint").textContent = kind === "touch" ? t.hintTouch : mac ? t.hintWheelMac : t.hintWheel;
  $("hint").classList.add("on"); clearTimeout(hintTimer); hintTimer = setTimeout(() => $("hint").classList.remove("on"), 1200);
}

map = createMap($("map"), { pinOf, onSelect: (s) => select(s, false), onGestureHint: hint });
$("zin").addEventListener("click", () => map.zoomAt(1.8));
$("zout").addEventListener("click", () => map.zoomAt(1 / 1.8));
$("zreset").addEventListener("click", () => map.reset());
$("reload").addEventListener("click", load);
$("near").addEventListener("click", nearest);
$("more").addEventListener("click", () => { allRows = true; renderRows(); });
for (const b of document.querySelectorAll("[data-lang]")) b.addEventListener("click", () => { lang = b.dataset.lang; const u = new URL(location.href); u.searchParams.set("lang", lang); history.replaceState(null, "", u); applyLang(); });
wireSearch(); wireCode(); applyLang(); renderCode();

fetch("land.json").then((r) => r.json()).then((j) => map.setLand(j.rings)).catch(() => {});
fetch("stations.json").then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json(); }).then((j) => {
  stations = j.stations.filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng));
  for (const s of stations) s.short = s.name.replace(/\s*\(.*\)|\s+(International\s+)?Airport.*$/g, "").trim() || s.name;
  map.setStations(stations);
  const want = param.get("station"), first = stations.find((s) => s.stationId === want);
  select(first || stations.find((s) => s.icaoId === "EDDF") || stations[0], Boolean(first));
  load();
  setInterval(() => { if (!document.hidden) load(); }, 15 * 60 * 1000);
}).catch(() => { note = "noList"; renderStatus(); });
window.openWeatherMap = map;
