(function () {
  'use strict';
  var NS = 'http://www.w3.org/2000/svg';
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, attrs, kids, svg) {
    var e = svg ? document.createElementNS(NS, tag) : document.createElement(tag);
    for (var k in (attrs || {})) {
      if (k === 'text') e.textContent = String(attrs[k]);
      else e.setAttribute(k, String(attrs[k]));
    }
    (kids || []).forEach(function (c) { e.appendChild(c); });
    return e;
  }
  function S(tag, attrs, kids) { return el(tag, attrs, kids, true); }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function num(v, u, d) {
    return (typeof v === 'number' && isFinite(v)) ? (d != null ? v.toFixed(d) : String(v)) + (u || '') : '—';
  }

  var stations = [], filtered = [], selected = null, liveObs = {};
  var markers = {};
  var map = $('map');
  var VB = { x: 0, y: 0, w: 360, h: 180 };
  var gMarks;

  // Coarse continent outlines [lng,lat]
  var LAND = [
    [[-168,66],[-162,70],[-141,70],[-125,70],[-95,72],[-82,68],[-62,60],[-56,52],[-66,45],[-71,41],[-76,35],[-81,31],[-80,25],[-83,29],[-90,29],[-97,26],[-97,21],[-90,21],[-87,21],[-83,10],[-78,8],[-85,11],[-92,15],[-105,20],[-110,24],[-113,31],[-117,32],[-124,40],[-124,48],[-135,58],[-150,60],[-165,55],[-158,58],[-166,62]],
    [[-78,8],[-72,12],[-62,10],[-52,5],[-35,-5],[-39,-15],[-48,-26],[-58,-35],[-65,-42],[-68,-52],[-74,-50],[-73,-37],[-71,-18],[-81,-6],[-80,0],[-77,4]],
    [[-10,36],[-9,43],[-2,44],[-4,48],[2,51],[8,54],[10,57],[12,55],[20,55],[24,60],[30,60],[28,70],[18,70],[5,62],[8,58],[14,66],[24,66],[30,70],[40,68],[40,56],[30,46],[28,41],[24,38],[18,40],[12,44],[16,38],[8,44],[3,43]],
    [[-17,21],[-10,30],[-6,36],[10,37],[11,33],[20,31],[32,31],[35,28],[43,12],[51,12],[40,-3],[40,-15],[33,-26],[20,-35],[14,-22],[12,-6],[9,4],[-8,4],[-17,14]],
    [[28,41],[36,37],[35,31],[43,13],[52,16],[58,22],[56,26],[48,30],[56,25],[62,25],[70,21],[77,8],[80,15],[88,22],[92,20],[98,10],[104,1],[108,12],[109,21],[122,30],[122,40],[130,43],[142,52],[160,60],[180,66],[180,69],[140,72],[110,77],[80,73],[60,69],[68,60],[50,50],[40,45]],
    [[114,-22],[122,-18],[131,-12],[137,-12],[142,-11],[146,-19],[153,-26],[150,-37],[141,-38],[130,-32],[115,-34]],
    [[-55,60],[-45,60],[-20,70],[-18,80],[-60,82],[-70,77],[-58,70]],
    [[130,31],[135,34],[141,38],[142,44],[137,37]],
    [[-6,50],[2,52],[-2,58],[-5,58]]
  ];

  function px(lng) { return lng + 180; }
  function py(lat) { return 90 - lat; }

  function buildBase() {
    clear(map);
    var g = S('g');
    for (var lo = -180; lo <= 180; lo += 30) g.appendChild(S('line', { 'class': 'grat', x1: px(lo), x2: px(lo), y1: 0, y2: 180 }));
    for (var la = -90; la <= 90; la += 30) g.appendChild(S('line', { 'class': 'grat' + (la === 0 ? ' eq' : ''), x1: 0, x2: 360, y1: py(la), y2: py(la) }));
    LAND.forEach(function (poly) {
      g.appendChild(S('polygon', { 'class': 'land', points: poly.map(function (p) { return px(p[0]) + ',' + py(p[1]); }).join(' ') }));
    });
    map.appendChild(g);
    gMarks = S('g');
    map.appendChild(gMarks);
  }

  function markerR() { return Math.max(0.5, 1.6 * VB.w / 360 + 0.4 * (VB.w / 360 < 0.3 ? 0 : 0)); }

  function drawMarkers() {
    clear(gMarks); markers = {};
    var r = markerR();
    filtered.forEach(function (s) {
      var c = S('circle', {
        'class': 'mk' + (selected && selected.stationId === s.stationId ? ' sel' : ''),
        cx: px(s.lng), cy: py(s.lat), r: r, tabindex: 0, role: 'button',
        'aria-label': s.name + ', ' + s.country + ' (' + (s.icaoId || s.stationId) + ')'
      });
      c.addEventListener('click', function (e) { e.stopPropagation(); select(s, true); });
      c.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(s, true); } });
      c.addEventListener('mouseenter', function (e) { showTip(s, e); });
      c.addEventListener('mousemove', function (e) { showTip(s, e); });
      c.addEventListener('mouseleave', hideTip);
      c.addEventListener('focus', function () { var b = c.getBoundingClientRect(), w = $('map').parentNode.getBoundingClientRect(); showTip(s, { clientX: b.left + b.width / 2, clientY: b.top }); });
      c.addEventListener('blur', hideTip);
      markers[s.stationId] = c;
      gMarks.appendChild(c);
    });
    if (selected && markers[selected.stationId]) {
      gMarks.appendChild(S('circle', { 'class': 'ring', cx: px(selected.lng), cy: py(selected.lat), r: r * 2.6 }));
    }
  }

  function showTip(s, e) {
    var t = $('tip'), wrap = t.parentNode.getBoundingClientRect();
    t.textContent = (s.icaoId || s.stationId) + ' · ' + s.name;
    t.hidden = false;
    t.style.left = Math.min(e.clientX - wrap.left + 12, wrap.width - 20) + 'px';
    t.style.top = (e.clientY - wrap.top - 30) + 'px';
  }
  function hideTip() { $('tip').hidden = true; }

  function setVB() { map.setAttribute('viewBox', VB.x + ' ' + VB.y + ' ' + VB.w + ' ' + VB.h); }
  function zoom(f, cx, cy) {
    var nw = Math.min(360, Math.max(6, VB.w * f)), k = nw / VB.w;
    cx = cx == null ? VB.x + VB.w / 2 : cx; cy = cy == null ? VB.y + VB.h / 2 : cy;
    VB.x = cx - (cx - VB.x) * k; VB.y = cy - (cy - VB.y) * k; VB.w = nw; VB.h = nw / 2;
    clampVB(); setVB(); drawMarkers();
  }
  function clampVB() {
    VB.x = Math.max(0, Math.min(360 - VB.w, VB.x));
    VB.y = Math.max(0, Math.min(180 - VB.h, VB.y));
  }
  function toSvg(e) {
    var r = map.getBoundingClientRect(), sc = Math.min(r.width / VB.w, r.height / VB.h);
    var ox = (r.width - VB.w * sc) / 2, oy = (r.height - VB.h * sc) / 2;
    return { x: VB.x + (e.clientX - r.left - ox) / sc, y: VB.y + (e.clientY - r.top - oy) / sc, sc: sc };
  }
  function initPan() {
    var drag = null;
    map.addEventListener('wheel', function (e) { e.preventDefault(); var p = toSvg(e); zoom(e.deltaY < 0 ? 0.8 : 1.25, p.x, p.y); }, { passive: false });
    map.addEventListener('pointerdown', function (e) {
      if (e.target.classList && e.target.classList.contains('mk')) return;
      drag = { sx: e.clientX, sy: e.clientY, vx: VB.x, vy: VB.y, sc: toSvg(e).sc };
      try { map.setPointerCapture(e.pointerId); } catch (x) { }
    });
    map.addEventListener('pointermove', function (e) {
      if (!drag) return;
      VB.x = drag.vx - (e.clientX - drag.sx) / drag.sc; VB.y = drag.vy - (e.clientY - drag.sy) / drag.sc;
      clampVB(); setVB();
    });
    function end() { drag = null; }
    map.addEventListener('pointerup', end); map.addEventListener('pointercancel', end);
    $('zin').onclick = function () { zoom(0.6); };
    $('zout').onclick = function () { zoom(1.6); };
    $('zreset').onclick = function () { VB = { x: 0, y: 0, w: 360, h: 180 }; setVB(); drawMarkers(); };
  }

  // ---- filters & list
  function fillSelect(sel, vals, all) {
    clear(sel);
    sel.appendChild(el('option', { value: '', text: all }));
    vals.forEach(function (v) { sel.appendChild(el('option', { value: v, text: v })); });
  }
  function uniq(key) {
    var m = {}; stations.forEach(function (s) { if (s[key]) m[s[key]] = 1; });
    return Object.keys(m).sort();
  }
  function applyFilters() {
    var q = $('q').value.trim().toLowerCase(), c = $('fc').value, n = $('fn').value;
    filtered = stations.filter(function (s) {
      if (c && s.country !== c) return false;
      if (n && s.network !== n) return false;
      if (!q) return true;
      return [s.name, s.icaoId, s.stationId, s.wmoId, s.country].some(function (v) { return v && String(v).toLowerCase().indexOf(q) >= 0; });
    });
    $('status').textContent = filtered.length + ' of ' + stations.length + ' stations shown';
    renderList(); drawMarkers();
  }
  function renderList() {
    var ul = $('list'); clear(ul);
    filtered.slice(0, 300).forEach(function (s) {
      var b = el('button', { type: 'button' }, [
        el('span', { 'class': 'ic', text: s.icaoId || s.stationId }),
        el('span', { 'class': 'nm', text: s.name }),
        el('span', { 'class': 'cc', text: s.country })
      ]);
      if (selected && selected.stationId === s.stationId) b.setAttribute('aria-current', 'true');
      b.addEventListener('click', function () { select(s, false); });
      ul.appendChild(el('li', {}, [b]));
    });
  }

  // ---- inspector
  function compass(deg, label) {
    var svg = S('svg', { 'class': 'compass', viewBox: '-60 -60 120 120', role: 'img', 'aria-label': 'Wind from ' + num(deg, '°') + ', ' + label });
    svg.appendChild(S('circle', { r: 50, fill: 'rgba(0,0,0,.4)', stroke: '#00F0FF', 'stroke-opacity': .4 }));
    for (var a = 0; a < 360; a += 30) {
      svg.appendChild(S('line', { x1: 0, y1: -50, x2: 0, y2: a % 90 ? -46 : -42, stroke: '#00F0FF', 'stroke-opacity': .6, transform: 'rotate(' + a + ')' }));
    }
    [['N', 0, -33], ['E', 33, 3], ['S', 0, 38], ['W', -33, 3]].forEach(function (d) { svg.appendChild(S('text', { x: d[1], y: d[2], text: d[0] })); });
    var g = S('g', { 'class': 'needle', transform: 'rotate(' + (typeof deg === 'number' ? deg + 180 : 0) + ')' });
    // points toward where wind blows to (from-direction + 180)
    if (typeof deg === 'number') {
      g.appendChild(S('polygon', { points: '0,-38 6,0 0,-6 -6,0', fill: '#10B981' }));
      g.appendChild(S('line', { x1: 0, y1: 0, x2: 0, y2: 28, stroke: '#00F0FF', 'stroke-width': 1.5 }));
    }
    svg.appendChild(g);
    svg.appendChild(S('circle', { r: 3, fill: '#00F0FF' }));
    svg.appendChild(S('text', { x: 0, y: 56, text: label, style: 'fill:#d6e4ea;font-size:8px' }));
    return svg;
  }

  function mapWmoCode(code, cloudPct) {
    var wmo = {
      0: 'Clear', 1: 'Fair', 2: 'Partly Cloudy', 3: 'Overcast',
      45: 'Fog', 48: 'Freezing Fog',
      51: 'Light Drizzle', 53: 'Drizzle', 55: 'Heavy Drizzle',
      61: 'Light Rain', 63: 'Rain', 65: 'Heavy Rain',
      66: 'Light Freezing Rain', 67: 'Freezing Rain',
      71: 'Light Snow', 73: 'Snow', 75: 'Heavy Snow', 77: 'Snow Grains',
      80: 'Light Rain Showers', 81: 'Rain Showers', 82: 'Heavy Rain Showers',
      85: 'Snow Showers', 86: 'Heavy Snow Showers',
      95: 'Thunderstorm', 96: 'Thunderstorm with Hail', 99: 'Heavy Thunderstorm'
    };
    if (typeof code === 'number' && wmo[code]) return wmo[code];
    if (typeof cloudPct === 'number') {
      if (cloudPct <= 5) return 'Clear';
      if (cloudPct <= 25) return 'Fair';
      if (cloudPct <= 55) return 'Partly Cloudy';
      if (cloudPct <= 87) return 'Mostly Cloudy';
      return 'Overcast';
    }
    return 'Live Telemetry';
  }

  function mapCloudPct(pct) {
    if (typeof pct !== 'number' || !isFinite(pct)) return null;
    if (pct <= 5) return 'CLR';
    if (pct <= 25) return 'FEW';
    if (pct <= 55) return 'SCT';
    if (pct <= 87) return 'BKN';
    return 'OVC';
  }

  function renderInspector(s, obs, mode, note) {
    var box = $('inspector'); clear(box);
    var o = obs || {};
    var badge = el('span', { 'class': 'badge ' + (mode === 'live' ? 'live' : 'off'), text: mode === 'live' ? 'LIVE TELEMETRY' : (mode === 'offline' ? 'OFFLINE · SAMPLE' : 'SAMPLE') });
    var btn = el('button', { type: 'button', id: 'fetchLive', text: 'Fetch Live' });
    btn.addEventListener('click', function () { fetchLive(s, btn); });
    box.appendChild(el('div', { 'class': 'ihead' }, [
      el('div', {}, [
        el('h2', { text: s.name }),
        el('p', { 'class': 'muted', text: [s.icaoId, s.wmoId && ('WMO ' + s.wmoId), s.country, s.continent, num(s.lat, '', 3) + ', ' + num(s.lng, '', 3), num(s.elevationM, ' m')].filter(Boolean).join(' · ') })
      ]),
      el('div', {}, [badge, document.createTextNode(' '), btn])
    ]));
    var speed = typeof o.windSpeedKt === 'number' ? o.windSpeedKt + ' kt' : (typeof o.windSpeedKmh === 'number' ? o.windSpeedKmh + ' km/h' : 'calm/—');
    var items = [
      ['Temperature', num(o.temperatureC, ' °C')], ['Dew point', num(o.dewpointC, ' °C')],
      ['Humidity', num(o.humidityPct, ' %')], ['Pressure', num(o.pressureHpa, ' hPa')],
      ['Wind', speed + (typeof o.windDirectionDeg === 'number' ? ' @ ' + o.windDirectionDeg + '°' : '')],
      ['Gust', num(o.windGustKmh, ' km/h')], ['Visibility', num(o.visibilityM, ' m')],
      ['Clouds', o.cloudCover || '—'], ['Condition', o.condition || '—'],
      ['Observed', o.observedAt || '—'], ['Network', s.network || '—'], ['License', s.license || '—']
    ];
    var dl = el('dl', { 'class': 'rd' });
    items.forEach(function (it) { dl.appendChild(el('div', {}, [el('dt', { text: it[0] }), el('dd', { text: it[1] })])); });
    box.appendChild(el('div', { 'class': 'igrid' }, [compass(o.windDirectionDeg, speed), dl]));
    if (s.sensors && s.sensors.length) box.appendChild(el('p', { 'class': 'muted', text: 'Sensors: ' + s.sensors.join(', ') }));
    if (note) box.appendChild(el('p', { 'class': 'muted', text: note }));
    if (o.rawMetar) box.appendChild(el('pre', { 'class': 'raw', text: o.rawMetar }));
  }

  function select(s, scroll) {
    selected = s;
    var live = liveObs[s.stationId];
    renderInspector(s, live || s.sampleObservation, live ? 'live' : 'sample');
    renderList(); drawMarkers();
    if (scroll) {
      var cur = $('list').querySelector('[aria-current]');
      if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
    }
    updateSnippets();
  }

  function fetchLive(s, btn) {
    var id = s.icaoId || s.stationId;
    var isBrowserHttp = typeof location !== 'undefined' && (location.protocol === 'https:' || location.protocol === 'http:');
    btn.disabled = true; btn.textContent = 'Fetching…';
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 15000);

    if (isBrowserHttp) {
      var omUrl = 'https://api.open-meteo.com/v1/forecast?latitude=' + encodeURIComponent(s.lat) +
        '&longitude=' + encodeURIComponent(s.lng) +
        '&current=temperature_2m,relative_humidity_2m,dew_point_2m,surface_pressure,wind_speed_10m,wind_direction_10m,wind_gusts_10m,cloud_cover,weather_code';
      var pOm;
      try {
        pOm = fetch(omUrl, ctl ? { signal: ctl.signal } : {});
      } catch (e) { pOm = Promise.reject(e); }
      pOm.then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (data) {
          clearTimeout(timer);
          var cur = data && data.current;
          if (!cur) throw new Error('no current observation');
          var kmh = typeof cur.wind_speed_10m === 'number' ? Math.round(cur.wind_speed_10m * 10) / 10 : null;
          var kt = kmh !== null ? Math.round((kmh / 1.852) * 10) / 10 : null;
          var rawTime = cur.time ? (cur.time.indexOf('Z') >= 0 ? cur.time : cur.time + 'Z') : new Date().toISOString();
          var obs = {
            observedAt: rawTime,
            temperatureC: typeof cur.temperature_2m === 'number' ? cur.temperature_2m : null,
            dewpointC: typeof cur.dew_point_2m === 'number' ? cur.dew_point_2m : null,
            humidityPct: typeof cur.relative_humidity_2m === 'number' ? Math.round(cur.relative_humidity_2m) : null,
            pressureHpa: typeof cur.surface_pressure === 'number' ? cur.surface_pressure : null,
            windDirectionDeg: typeof cur.wind_direction_10m === 'number' ? Math.round(cur.wind_direction_10m) : null,
            windSpeedKt: kt,
            windSpeedKmh: kmh,
            windGustKmh: typeof cur.wind_gusts_10m === 'number' ? Math.round(cur.wind_gusts_10m * 10) / 10 : null,
            visibilityM: null,
            cloudCover: mapCloudPct(cur.cloud_cover),
            condition: mapWmoCode(cur.weather_code, cur.cloud_cover),
            rawMetar: null
          };
          liveObs[s.stationId] = obs;
          if (selected === s) renderInspector(s, obs, 'live', 'Live current observation via Open-Meteo (CORS-enabled).');
        })
        .catch(function (err) {
          clearTimeout(timer);
          if (selected === s) renderInspector(s, s.sampleObservation, 'offline', 'Live fetch failed (' + (err && err.name === 'AbortError' ? 'timeout' : (err && err.message) || 'network') + '); showing bundled sample.');
        });
      return;
    }

    var p;
    try {
      p = fetch('https://aviationweather.gov/api/data/metar?ids=' + encodeURIComponent(id) + '&format=json', ctl ? { signal: ctl.signal } : {});
    } catch (e) { p = Promise.reject(e); }
    p.then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (arr) {
        clearTimeout(timer);
        if (!Array.isArray(arr) || !arr.length) throw new Error('no data');
        var m = arr[0], kt = m.wspd;
        var visM = null;
        if (m.visib != null) {
          var vs = String(m.visib).trim().replace(/\+$/, '').replace(/SM$/i, '');
          var vn = parseFloat(vs);
          if (isFinite(vn)) visM = vn <= 50 ? Math.round(vn * 1609.34) : Math.round(vn);
        }
        var obs = {
          observedAt: m.reportTime || (m.obsTime ? new Date(m.obsTime * 1000).toISOString() : null),
          temperatureC: m.temp, dewpointC: m.dewp, humidityPct: null,
          pressureHpa: m.altim, windDirectionDeg: typeof m.wdir === 'number' ? m.wdir : null,
          windSpeedKt: kt, windSpeedKmh: typeof kt === 'number' ? Math.round(kt * 1.852 * 10) / 10 : null,
          windGustKmh: typeof m.wgst === 'number' ? Math.round(m.wgst * 1.852 * 10) / 10 : null,
          visibilityM: visM,
          cloudCover: m.cover || (m.clouds && m.clouds[0] && m.clouds[0].cover) || null,
          condition: m.wxString || null, rawMetar: m.rawOb
        };
        if (typeof m.temp === 'number' && typeof m.dewp === 'number') {
          obs.humidityPct = Math.round(100 * Math.exp((17.625 * m.dewp) / (243.04 + m.dewp) - (17.625 * m.temp) / (243.04 + m.temp)));
        }
        liveObs[s.stationId] = obs;
        if (selected === s) renderInspector(s, obs, 'live');
      })
      .catch(function (err) {
        clearTimeout(timer);
        if (selected === s) renderInspector(s, s.sampleObservation, 'offline', 'Live fetch failed (' + (err && err.name === 'AbortError' ? 'timeout' : (err && err.message) || 'network') + '); showing bundled sample.');
      });
  }

  // ---- snippets
  var TABS = [
    ['CLI', function (la, ln) { return 'git clone https://github.com/Shadojus/open-weather-stations\ncd open-weather-stations\nnode src/cli.mjs near ' + la + ' ' + ln + ' --radius 50'; }],
    ['curl', function (la, ln) { return "curl 'http://localhost:8787/v1/stations/near?lat=" + la + '&lng=' + ln + "&radiusKm=50'"; }],
    ['MCP', function () { return JSON.stringify({ mcpServers: { 'weather-stations': { command: 'node', args: ['/path/to/open-weather-stations/src/cli.mjs', '--mcp'] } } }, null, 2); }],
    ['Python', function (la, ln) { return 'pip install "git+https://github.com/Shadojus/open-weather-stations#subdirectory=python"\n\nfrom shadojus_weather_stations import WeatherStations\nws = WeatherStations()\nws.near(' + la + ', ' + ln + ', radius_km=50)'; }]
  ];
  var tab = 0;
  function coords() {
    return selected ? [selected.lat.toFixed(2), selected.lng.toFixed(2)] : ['48.35', '11.79'];
  }
  function updateSnippets() {
    var c = coords();
    $('code').textContent = TABS[tab][1](c[0], c[1]);
    Array.prototype.forEach.call($('tabs').children, function (b, i) {
      b.setAttribute('aria-selected', i === tab ? 'true' : 'false'); b.tabIndex = i === tab ? 0 : -1;
    });
  }
  function initSnippets() {
    var t = $('tabs');
    TABS.forEach(function (d, i) {
      var b = el('button', { type: 'button', role: 'tab', text: d[0] });
      b.addEventListener('click', function () { tab = i; updateSnippets(); });
      b.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          tab = (tab + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length; updateSnippets(); t.children[tab].focus();
        }
      });
      t.appendChild(b);
    });
    $('copy').addEventListener('click', function () {
      var txt = $('code').textContent;
      function ok(m) { $('copied').textContent = m; setTimeout(function () { $('copied').textContent = ''; }, 2000); }
      function fallback() {
        var ta = el('textarea', { 'aria-hidden': 'true', style: 'position:fixed;left:-999px' }); ta.value = txt;
        document.body.appendChild(ta); ta.select();
        var done = false; try { done = document.execCommand('copy'); } catch (e) { }
        document.body.removeChild(ta); ok(done ? 'Copied to clipboard' : 'Press Ctrl+C to copy');
      }
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(function () { ok('Copied to clipboard'); }, fallback);
      else fallback();
    });
    updateSnippets();
  }

  function init(data) {
    stations = (data && data.stations) || [];
    $('count').textContent = stations.length;
    fillSelect($('fc'), uniq('country'), 'All countries');
    fillSelect($('fn'), uniq('network'), 'All networks');
    ['q', 'fc', 'fn'].forEach(function (id) { $(id).addEventListener('input', applyFilters); $(id).addEventListener('change', applyFilters); });
    buildBase(); initPan();
    applyFilters();
    var first = stations.filter(function (s) { return s.icaoId === 'EDDM'; })[0] || stations[0];
    if (first) select(first, false);
  }

  initSnippets();
  fetch('stations.json').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(init)
    .catch(function (e) {
      buildBase();
      $('status').textContent = 'Could not load stations.json (' + (e && e.message) + '). Serve docs/ over HTTP.';
    });
})();
