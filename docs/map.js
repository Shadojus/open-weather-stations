// Canvas world map: equirectangular, zero dependencies. Drag, pinch, wheel, double click and keyboard.
const MAX_Z = 60;
const FONT = '600 12px system-ui,-apple-system,"Segoe UI",sans-serif';
const FONT_NAME = '11px system-ui,-apple-system,"Segoe UI",sans-serif';

/** pinOf(station) returns { text, color, ink } or null when there is no value. */
export function createMap(canvas, { pinOf, onSelect, onGestureHint }) {
  const ctx = canvas.getContext("2d");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const view = { cx: 10, cy: 20, z: 1 };
  let w = 1, h = 1, dpr = 1, land = null, items = [], sel = null, hover = null;
  let raf = 0, flight = 0, hits = [];

  const scale = () => Math.max(w / 360, h / 180) * view.z; // CSS px per degree; the map always fills its frame
  const toX = (lng) => (lng - view.cx) * scale() + w / 2;
  const toY = (lat) => (view.cy - lat) * scale() + h / 2;

  function clamp() {
    view.z = Number.isFinite(view.z) ? Math.min(MAX_Z, Math.max(1, view.z)) : 1;
    if (!Number.isFinite(view.cx)) view.cx = 10;
    if (!Number.isFinite(view.cy)) view.cy = 20;
    const hw = Math.min(180, w / scale() / 2), hh = Math.min(90, h / scale() / 2);
    view.cx = Math.min(180 - hw, Math.max(hw - 180, view.cx));
    view.cy = Math.min(90 - hh, Math.max(hh - 90, view.cy));
  }

  function pill(x, y, bw, pin, strong) {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x - bw / 2, y - 10, bw, 20, 7); else ctx.rect(x - bw / 2, y - 10, bw, 20);
    ctx.fillStyle = strong ? "#ffffff" : pin.color; ctx.fill();
    ctx.lineWidth = strong ? 2.5 : 1; ctx.strokeStyle = strong ? pin.color : "rgba(5,12,22,.75)"; ctx.stroke();
    ctx.fillStyle = strong ? "#08131f" : pin.ink; ctx.font = FONT; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(pin.text, x, y + 0.5);
  }

  function draw() {
    raf = 0; clamp();
    const s = scale();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#0b1a2b"; ctx.fillRect(0, 0, w, h);
    if (land) {
      ctx.setTransform(dpr * s, 0, 0, -dpr * s, dpr * toX(0), dpr * toY(0));
      ctx.fillStyle = "#1d3348"; ctx.fill(land);
      ctx.strokeStyle = "rgba(160,196,224,.36)"; ctx.lineWidth = 0.8 / s; ctx.stroke(land);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    // The selected station comes first, then catalog order; a value that would overlap another becomes a dot.
    const boxes = [], pills = [], dots = [];
    hits = [];
    const order = sel ? [sel, ...items.filter((i) => i !== sel)] : items;
    ctx.font = FONT;
    for (const st of order) {
      const x = toX(st.lng), y = toY(st.lat);
      if (x < -30 || x > w + 30 || y < -16 || y > h + 16) continue;
      const pin = pinOf(st);
      const bw = pin ? Math.max(30, ctx.measureText(pin.text).width + 14) : 0;
      const box = [x - bw / 2 - 3, y - 13, x + bw / 2 + 3, y + 13];
      const free = pin && !boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
      if (free) { boxes.push(box); pills.push({ x, y, bw, pin, st }); hits.push({ x, y, rx: bw / 2, ry: 10, st }); }
      else { dots.push({ x, y, pin, st }); hits.push({ x, y, rx: 5, ry: 5, st }); }
    }
    for (const d of dots) {
      ctx.beginPath(); ctx.arc(d.x, d.y, d.st === sel || d.st === hover ? 6 : 3.5, 0, 2 * Math.PI);
      ctx.fillStyle = d.pin ? d.pin.color : "#8fa6b8"; ctx.fill();
      ctx.lineWidth = d.st === sel ? 2.5 : 1; ctx.strokeStyle = d.st === sel ? "#fff" : "rgba(5,12,22,.8)"; ctx.stroke();
    }
    for (const p of pills) if (p.st !== sel) pill(p.x, p.y, p.bw, p.pin, p.st === hover);
    // Station names once there is room for them
    ctx.font = FONT_NAME; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    if (view.z > 3.2) for (const p of pills) {
      const name = p.st.short || p.st.name, tw = ctx.measureText(name).width;
      const box = [p.x - tw / 2 - 2, p.y + 12, p.x + tw / 2 + 2, p.y + 27];
      if (boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] + 2 < b[3] && box[3] > b[1] && b[3] !== p.y + 13)) continue;
      boxes.push(box);
      ctx.lineWidth = 3; ctx.strokeStyle = "rgba(8,18,30,.85)"; ctx.strokeText(name, p.x, p.y + 20);
      ctx.fillStyle = "#e6eef5"; ctx.fillText(name, p.x, p.y + 20);
    }
    for (const p of pills) if (p.st === sel) pill(p.x, p.y, p.bw, p.pin, true);
  }
  const redraw = () => { if (!raf) raf = requestAnimationFrame(draw); };

  function flyTo(lng, lat, z, ms = 420) {
    cancelAnimationFrame(flight);
    const a = { ...view }, b = { cx: lng, cy: lat, z: Math.min(MAX_Z, Math.max(1, z)) }, t0 = performance.now();
    if (reduce || document.hidden) { Object.assign(view, b); redraw(); return; }
    const tick = (now) => {
      const u = Math.min(1, Math.max(0, (now - t0) / ms)), e = 1 - (1 - u) ** 3;
      view.cx = a.cx + (b.cx - a.cx) * e; view.cy = a.cy + (b.cy - a.cy) * e;
      view.z = Math.exp(Math.log(a.z) + (Math.log(b.z) - Math.log(a.z)) * e);
      redraw();
      if (u < 1) flight = requestAnimationFrame(tick);
    };
    flight = requestAnimationFrame(tick);
  }
  function zoomAt(f, x = w / 2, y = h / 2) {
    cancelAnimationFrame(flight);
    const s0 = scale(), lng = view.cx + (x - w / 2) / s0, lat = view.cy - (y - h / 2) / s0;
    view.z = Math.min(MAX_Z, Math.max(1, view.z * f));
    const s1 = scale();
    view.cx = lng - (x - w / 2) / s1; view.cy = lat + (y - h / 2) / s1;
    redraw();
  }

  // ── input ──
  const pts = new Map();
  let moved = false, pinch = 0, mid = null, tap = null;
  const at = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  function grip() {
    const [a, b] = [...pts.values()];
    pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  }
  function hit(x, y, touch) {
    const pad = touch ? 12 : 3;
    let best = null, bestD = Infinity;
    for (const p of hits) {
      const dx = Math.abs(p.x - x), dy = Math.abs(p.y - y), d = Math.hypot(dx, dy);
      if (dx <= p.rx + pad && dy <= p.ry + pad && d < bestD) { bestD = d; best = p.st; }
    }
    return best;
  }
  canvas.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    cancelAnimationFrame(flight);
    try { canvas.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    if (!pts.size) moved = false;
    pts.set(e.pointerId, at(e));
    if (pts.size === 2) { moved = true; grip(); }
  });
  canvas.addEventListener("pointermove", (e) => {
    const p = at(e), old = pts.get(e.pointerId);
    if (!old) {
      const n = hit(p[0], p[1], false);
      if (n !== hover) { hover = n; canvas.style.cursor = n ? "pointer" : ""; canvas.title = n ? n.name : ""; redraw(); }
      return;
    }
    if (pts.size === 1) {
      const dx = p[0] - old[0], dy = p[1] - old[1];
      if (!moved && Math.hypot(dx, dy) < 6) return;
      moved = true; canvas.classList.add("drag");
      view.cx -= dx / scale(); view.cy += dy / scale();
      pts.set(e.pointerId, p); redraw();
    } else if (pts.size === 2) {
      const d0 = pinch, m0 = mid;
      pts.set(e.pointerId, p); grip();
      view.cx -= (mid[0] - m0[0]) / scale(); view.cy += (mid[1] - m0[1]) / scale();
      if (d0 > 8 && pinch > 8) zoomAt(pinch / d0, mid[0], mid[1]);
    }
  });
  function end(e) {
    if (!pts.delete(e.pointerId)) return;
    if (pts.size === 2) grip();
    if (pts.size) return;
    canvas.classList.remove("drag");
    if (e.type !== "pointerup") { if (e.pointerType === "touch") onGestureHint?.("touch"); return; } // the page took over and scrolls
    if (moved) return;
    const [x, y] = at(e), now = performance.now();
    if (tap && now - tap.t < 320 && Math.hypot(x - tap.x, y - tap.y) < 26) { tap = null; zoomAt(2, x, y); return; }
    tap = { t: now, x, y };
    const st = hit(x, y, e.pointerType !== "mouse");
    if (st) onSelect(st);
  }
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", () => { if (hover) { hover = null; redraw(); } });
  // One finger scrolls the page (touch-action: pan-y), two fingers always belong to the map.
  canvas.addEventListener("touchmove", (e) => { if (e.touches.length > 1 && e.cancelable) e.preventDefault(); }, { passive: false });
  canvas.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) { onGestureHint?.("wheel"); return; } // plain scrolling belongs to the page
    e.preventDefault();
    const [x, y] = at(e);
    zoomAt(Math.exp(-Math.max(-180, Math.min(180, e.deltaY)) * (Math.abs(e.deltaY) < 30 ? 0.01 : 0.0028)), x, y);
  }, { passive: false });
  canvas.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const d = 70 / scale();
    if (e.key === "+" || e.key === "=") zoomAt(1.6);
    else if (e.key === "-") zoomAt(1 / 1.6);
    else if (e.key === "0") flyTo(10, 20, 1);
    else if (e.key === "ArrowLeft") view.cx -= d;
    else if (e.key === "ArrowRight") view.cx += d;
    else if (e.key === "ArrowUp") view.cy += d;
    else if (e.key === "ArrowDown") view.cy -= d;
    else return;
    e.preventDefault(); redraw();
  });

  function resize() {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    w = r.width; h = r.height; dpr = Math.min(2.5, devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    draw();
  }
  new ResizeObserver(resize).observe(canvas);
  resize();

  return {
    setLand(rings) {
      land = new Path2D();
      for (const r of rings) {
        for (let i = 0; i < r.length; i += 2) land[i ? "lineTo" : "moveTo"](r[i], r[i + 1]);
        land.closePath();
      }
      redraw();
    },
    setStations(list) { items = list; hover = null; redraw(); },
    setSelected(st) { sel = st; redraw(); },
    show(st) { flyTo(st.lng, st.lat, Math.max(view.z, 5)); },
    reset() { flyTo(10, 20, 1); },
    zoomAt, redraw,
    state: () => ({ ...view, pins: hits.length }),
  };
}
