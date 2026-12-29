import * as THREE from '/lib/three.module.js';
import { buildPath, decodePolyline, distanceAt, pointAt, nearestOnPath, london, fromLondon, Sharpness } from './motion.js';
import { Fleet, CAR_GAP } from './models.js';
import { $, LEVEL, el, api, initPanels, busyBadge, lateText } from './panels.js';

const maplibregl = window.maplibregl;
const COLOURS = { bus: '#0a6fd1', train: '#27357e', coach: '#c2410c', ferry: '#0f766e', unknown: '#66727a' };
const LINES = { bus: '#3d9df5', train: '#e8402f', coach: '#f08a4b', ferry: '#2fb5a6', unknown: '#8b979e' };
const NAMES = { bus: 'Buses', train: 'Trains', coach: 'Coaches', ferry: 'Ferries', unknown: 'Route not given' };
const ONE = { bus: 'Bus', train: 'Train', coach: 'Coach', ferry: 'Ferry', unknown: 'Route not given' }; // unknown: a live bus or coach whose route nobody has told us
const BUSY = ['#2fa866', '#f0b429', '#d93f3f'];
const LENGTH = { bus: 11, unknown: 11, coach: 12.4, train: CAR_GAP * 5, ferry: 130 };
const BUCKET = 600e3, MIN = 60e3;

// ---------- map ----------
const CENTRE = [-1.872, 50.7215];
let mapError = '';
// Without WebGL there is no map, but stops, journeys and alerts must still work, so stand in a map that does nothing.
function startMap(options) {
  try { return new maplibregl.Map(options); }
  catch (e) {
    console.warn('Map:', e.message.slice(0, 200));
    mapError = 'This browser can’t draw the 3D map. Turn on graphics acceleration in its settings, then restart it. Stops, journeys and alerts still work.';
    return new Proxy({}, { get: () => () => undefined });
  }
}
const map = window.map = startMap({ container: 'map', style: 'https://tiles.openfreemap.org/styles/positron', center: CENTRE, zoom: 14.6, pitch: 60, bearing: 18,
  maxPitch: 78, minZoom: 9.5, maxBounds: [[-2.6, 50.35], [-1.2, 51.05]], canvasContextAttributes: { antialias: true }, attributionControl: { compact: true, customAttribution: '' } });
// Data licences require credits; keep them one tap away behind the small i.
map.on('sourcedata', function tuck() {
  const c = document.querySelector('.maplibregl-ctrl-attrib.maplibregl-compact');
  if (!c) return;
  c.classList.remove('maplibregl-compact-show'); c.removeAttribute('open');
  map.off('sourcedata', tuck);
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
map.addControl(new maplibregl.GeolocateControl({ trackUserLocation: true }), 'top-right');
map.on('error', e => { console.warn('Map:', e.error?.message); if (!styled) plainMap(); });
// Some networks block the map pictures. Show the vehicles, routes and stops on a plain background instead.
let styled = false;
const plainTimer = setTimeout(() => plainMap(), 12e3);
function plainMap() {
  if (styled || mapError) return;
  mapError = 'The background map is blocked on this connection. Vehicles, stops and journeys still work.';
  map.setStyle({ version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': PALETTE.day.land } }] });
}

const origin = maplibregl.MercatorCoordinate.fromLngLat(CENTRE), unit = origin.meterInMercatorCoordinateUnits();
const project = c => { const m = maplibregl.MercatorCoordinate.fromLngLat(c); return [(m.x - origin.x) / unit, (origin.y - m.y) / unit]; };
const AREA = [...project([-2.15, 50.6]), ...project([-1.6, 50.85])]; // same area the server covers
const lngLat = ([x, y]) => new maplibregl.MercatorCoordinate(origin.x + x * unit, origin.y - y * unit).toLngLat();

const PALETTE = {
  day:   { land: '#eee9dc', water: '#8cc8d4', green: '#cddcb6', built: '#e6e0d2', road: '#ffffff', building: '#dcd5c6', text: '#2e444c', halo: '#f7f4ec', sky: '#a9d3e6', horizon: '#eef4f2' },
  night: { land: '#1a2a33', water: '#0c1a26', green: '#1b3533', built: '#1e2f39', road: '#3a4d57', building: '#33464f', text: '#c3d2d6', halo: '#14222a', sky: '#070f1a', horizon: '#22384a' },
};
let theme = null;
function sunIsUp(t) { // solar elevation, good to a degree or so
  const d = t / 864e5 + 2440587.5 - 2451545, r = Math.PI / 180, g = (357.53 + .98560028 * d) * r;
  const L = (280.46 + .98564736 * d + 1.915 * Math.sin(g) + .02 * Math.sin(2 * g)) * r, dec = Math.asin(.39779 * Math.sin(L));
  const ra = Math.atan2(.9175 * Math.sin(L), Math.cos(L)), H = (280.46062 + 360.98564737 * d + CENTRE[0]) * r - ra, lat = CENTRE[1] * r;
  return Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(H) > -.05;
}
function paint(name) {
  if (theme === name) return;
  theme = name;
  const p = PALETTE[name], set = (id, k, v) => map.setPaintProperty(id, k, v);
  for (const { id, type } of map.getStyle().layers) {
    if (/^(tm-|vehicles)/.test(id)) continue;
    if (type === 'background') set(id, 'background-color', p.land);
    else if (type === 'fill') set(id, 'fill-color', /water/.test(id) ? p.water : /park|wood|grass/.test(id) ? p.green : /resid/.test(id) ? p.built : p.land);
    else if (type === 'line') set(id, 'line-color', /water/.test(id) ? p.water : p.road);
    else if (type === 'symbol') { set(id, 'text-color', p.text); set(id, 'text-halo-color', p.halo); }
  }
  if (map.getLayer('tm-buildings')) set('tm-buildings', 'fill-extrusion-color', p.building);
  if (map.getLayer('tm-stations')) { set('tm-stations', 'text-color', p.text); set('tm-stations', 'text-halo-color', p.halo); }
  map.setSky({ 'sky-color': p.sky, 'horizon-color': p.horizon, 'fog-color': p.horizon, 'sky-horizon-blend': .6, 'horizon-fog-blend': .6, 'fog-ground-blend': .85 });
  fleet.ambient.intensity = name === 'day' ? 4.2 : 3.2; fleet.sun.intensity = name === 'day' ? 3 : 1.6;
}

// ---------- state ----------
const fleet = new Fleet(COLOURS);
const trips = new Map(), gps = new Map(), loaded = new Map();
const shown = { unknown: true, bus: true, train: true, coach: true, ferry: true };
let isLive = true, simT = Date.now(), speed = 1, last = performance.now(), route = '', selected = null, following = false, drawn = [];
let rail = { configured: false, trips: {} };
let tripError = '', gpsError = '', gpsReady = false, epoch = 0, typical = null;

function addSegments(list) {
  const touched = new Set();
  for (const s of list) {
    let t = trips.get(s.id);
    if (!t) trips.set(s.id, t = { id: s.id, name: s.name, mode: s.mode, segs: new Map() });
    t.segs.set(s.dep + '|' + s.from[3] + '|' + s.to[3], s);
    t.rt = s.rt;
    touched.add(t);
  }
  for (const t of touched) rebuild(t);
}
function rebuild(t) {
  t.delays = isLive ? rail.trips[t.id]?.delays : undefined;
  t.delayKey = JSON.stringify(t.delays);
  t.path = buildPath(t.segs.values(), project, t.delays);
}
let railTimer;
async function pollRail() {
  clearTimeout(railTimer);
  if (isLive && !document.hidden) {
    try {
      rail = await api('/api/rail');
      if (isLive) for (const t of trips.values()) if (t.mode === 'train' && JSON.stringify(rail.trips[t.id]?.delays) !== t.delayKey) rebuild(t);
      panels.railNews(rail);
    } catch (e) { console.warn('Live trains:', e.message); }
  }
  railTimer = setTimeout(pollRail, 30e3);
}
function loadAround(t) {
  const b = Math.floor(t / BUCKET) * BUCKET;
  for (const i of isLive ? [0, -1, 1, -2] : [0, 1, -1]) {
    const k = b + i * BUCKET, retry = loaded.get(k);
    if (retry && (retry === Infinity || performance.now() < retry)) continue;
    loaded.set(k, Infinity);
    const mine = epoch;
    api('/api/trips?b=' + k).then(s => { if (mine === epoch) { addSegments(s); tripError = ''; } })
      .catch(() => { if (mine === epoch) { loaded.set(k, performance.now() + 10e3); tripError = 'Some services can’t be shown right now.'; } });
  }
  for (const [id, x] of trips) if (id !== selected?.trip && x.path.knots.at(-1)[0] < t - 40 * MIN) trips.delete(id);
  for (const k of loaded.keys()) if (k < t - 60 * MIN) loaded.delete(k);
}
function resetTrips() { epoch++; trips.clear(); loaded.clear(); loadAround(simT); }

async function pollGps() {
  if (isLive && !document.hidden) {
    const mine = epoch;
    try {
      const { vehicles } = await api('/api/live'), ids = new Set();
      if (mine !== epoch) return;
      for (const v of vehicles) {
        ids.add(v.id);
        const raw = project([v.lon, v.lat]), g = gps.get(v.id) || { id: v.id, angle: 0 };
        const fresh = !g.pos, path = trips.get(v.trip)?.path, near = path && nearestOnPath(path, raw, distanceAt(path, v.time * 1e3 - (v.late || 0)));
        if (near && near.off < 150) {
          // Ride the trip's real road; ignore small steps backwards, which are GPS noise.
          const from = g.path && !fresh ? nearestOnPath(path, g.pos, near.d).d : near.d;
          g.path = path; g.d0 = from; g.d1 = near.d < from && from - near.d < 150 ? from : near.d;
        } else {
          g.path = null; g.p0 = fresh ? raw : g.pos.slice(0, 2); g.p1 = raw;
          const dx = raw[0] - g.p0[0], dy = raw[1] - g.p0[1];
          if (Math.hypot(dx, dy) > 15) g.angle = Math.atan2(dy, dx);
          else if (fresh && v.bearing > 0) g.angle = (90 - v.bearing) * Math.PI / 180;
        }
        Object.assign(g, { trip: v.trip, name: v.name, time: v.time, late: v.late, busy: v.busy, t0: performance.now() });
        if (fresh) g.pos = near && g.path ? pointAt(path, near.d) : [...raw, g.angle];
        gps.set(v.id, g);
      }
      for (const id of gps.keys()) if (!ids.has(id)) gps.delete(id);
      gpsError = ''; gpsReady = true;
    } catch { gpsError = 'Live buses can’t be shown right now.'; }
  }
  clearTimeout(gpsTimer); gpsTimer = setTimeout(pollGps, 15e3);
}
let gpsTimer;
document.addEventListener('visibilitychange', () => { if (!document.hidden) { clearTimeout(gpsTimer); pollGps(); pollRail(); } });

// ---------- per-frame positions ----------
function vehicles() {
  const out = [], tracked = new Set();
  if (isLive) for (const g of gps.values()) {
    const f = Math.min(1, (performance.now() - g.t0) / 15e3);
    if (g.path) { g.pos = pointAt(g.path, g.d0 + (g.d1 - g.d0) * f); g.angle = g.pos[2]; }
    else if (g.p1) g.pos = [g.p0[0] + (g.p1[0] - g.p0[0]) * f, g.p0[1] + (g.p1[1] - g.p0[1]) * f, g.angle];
    if (g.trip) tracked.add(g.trip);
    out.push({ key: 'gps:' + g.id, mode: trips.get(g.trip)?.mode === 'coach' ? 'coach' : g.name ? 'bus' : 'unknown', name: g.name, trip: g.trip, pos: g.pos, gps: g, busy: g.busy });
  }
  for (const t of trips.values()) {
    if (isLive && (tracked.has(t.id) || (t.mode === 'bus' && !$('est').checked))) continue;
    const r = isLive ? rail.trips[t.id] : null;
    if (r?.cancelled) continue;
    const d = distanceAt(t.path, simT);
    const pos = d === null ? null : pointAt(t.path, d);
    if (pos) out.push({ key: t.id, mode: t.mode, name: t.name, trip: t.id, pos, d, path: t.path, rt: t.rt, rail: r, busy: r?.busy });
  }
  return out.filter(({ pos: [x, y] }) => x > AREA[0] && y > AREA[1] && x < AREA[2] && y < AREA[3]);
}

const layer = {
  id: 'vehicles', type: 'custom', renderingMode: '3d',
  onAdd(m, gl) {
    this.camera = new THREE.Camera();
    this.renderer = new THREE.WebGLRenderer({ canvas: m.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
    this.local = new THREE.Matrix4().makeTranslation(origin.x, origin.y, 0).scale(new THREE.Vector3(unit, -unit, unit));
  },
  render(gl, args) {
    const now = performance.now();
    simT = isLive ? Date.now() : simT + Math.min(now - last, 1000) * speed;
    last = now;
    const ratio = sharp.frame(now);
    if (ratio) setTimeout(() => map.setPixelRatio(ratio)); // not in the middle of drawing a frame
    // Real size up close; enlarged further out so vehicles stay visible.
    const scale = Math.max(1, 2 ** (16.3 - map.getZoom()));
    const all = vehicles(), counts = { bus: 0, train: 0, coach: 0, ferry: 0, unknown: 0 };
    drawn = [];
    fleet.begin();
    for (const v of all) {
      counts[v.mode]++;
      const isSel = v.key === selected?.key;
      if (!isSel && (!shown[v.mode] || (route && v.name !== route))) continue;
      const s = v.mode === 'ferry' ? Math.max(1, scale / 5) : v.mode === 'train' ? Math.max(1, scale / 2.2) : scale;
      if (v.mode === 'train' && v.path) for (let i = 0; i < 5; i++) {
        const back = v.d - i * CAR_GAP * s, a = pointAt(v.path, back);
        fleet.put('train', a, s);
      } else fleet.put(v.mode, v.pos, s);
      if (isSel) { fleet.select(v.pos, Math.min(LENGTH[v.mode], 30) * s * .85); selected.pos = v.pos; selected.seen = now; if (following) map.setCenter(lngLat(v.pos)); }
      drawn.push(v);
    }
    fleet.end();
    this.camera.projectionMatrix = new THREE.Matrix4().fromArray(args.defaultProjectionData.mainMatrix).multiply(this.local);
    this.renderer.resetState();
    this.renderer.render(fleet.scene, this.camera);
    drawLabels(new THREE.Matrix4().copy(this.camera.projectionMatrix));
    lastCounts = counts;
    map.triggerRepaint();
  },
};
let lastCounts = null, sharp = new Sharpness(devicePixelRatio);
document.addEventListener('visibilitychange', () => sharp.pause());
// Browser zoom, or a move to another screen, changes what full sharpness is.
let screenRatio = devicePixelRatio;
addEventListener('resize', () => { if (devicePixelRatio === screenRatio) return; screenRatio = devicePixelRatio; sharp = new Sharpness(screenRatio); map.setPixelRatio(screenRatio); });

const canvas = $('labels'), ctx = canvas.getContext('2d'), point = new THREE.Vector4();
function drawLabels(matrix) {
  const w = innerWidth, h = innerHeight, r = Math.min(devicePixelRatio, Math.max(1, sharp.ratio));
  if (canvas.width !== Math.round(w * r) || canvas.height !== Math.round(h * r)) { canvas.width = Math.round(w * r); canvas.height = Math.round(h * r); }
  ctx.setTransform(r, 0, 0, r, 0, 0); ctx.clearRect(0, 0, w, h);
  ctx.font = '600 12px Bahnschrift, "DIN Alternate", "Segoe UI", sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const labels = map.getZoom() > 12.4;
  for (const v of drawn) {
    point.set(v.pos[0], v.pos[1], 3, 1).applyMatrix4(matrix);
    v.sx = v.sy = -999;
    if (point.w <= 0) continue;
    v.sx = (point.x / point.w + 1) / 2 * w; v.sy = (1 - point.y / point.w) / 2 * h;
    const text = v.mode === 'ferry' ? 'Ferry' : v.name || (v.mode === 'unknown' ? ONE.unknown : '');
    if (!labels || !text || v.sx < 0 || v.sx > w || v.sy < 0 || v.sy > h) continue;
    const tw = ctx.measureText(text).width + 10, y = v.sy - 24;
    ctx.fillStyle = v.key === selected?.key ? '#ffcf4a' : COLOURS[v.mode];
    ctx.beginPath(); ctx.roundRect(v.sx - tw / 2, y - 8, tw, 16, 4); ctx.fill();
    ctx.fillStyle = v.key === selected?.key ? '#1b2a30' : '#fff'; ctx.fillText(text, v.sx, y + 1);
    if ($('busyOn').checked && v.busy?.level != null) {
      ctx.beginPath(); ctx.arc(v.sx + tw / 2 + 1, y - 7, 5, 0, 7); ctx.fillStyle = BUSY[v.busy.level]; ctx.fill(); ctx.lineWidth = 1.5; ctx.strokeStyle = '#fff'; ctx.stroke();
    }
  }
}

// ---------- selection ----------
function pick({ x, y }) {
  let best = null, dist = 26;
  for (const v of drawn) { const d = Math.min(Math.hypot(v.sx - x, v.sy - y), Math.hypot(v.sx - x, v.sy - 24 - y)); if (d < dist) { dist = d; best = v; } }
  return best;
}
function follow(on) { following = on; $('follow').setAttribute('aria-pressed', on); $('follow').textContent = on ? 'Following' : 'Follow'; }
const phone = matchMedia('(max-width:760px)');
// Keep the vehicle clear of the card, which covers the lower part of a phone screen.
const clearCard = on => map.setPadding({ top: 0, left: 0, right: 0, bottom: on && phone.matches ? innerHeight * .4 : 0 });
function deselect() { if (selected) clearCard(false); selected = null; follow(false); $('card').hidden = true; }
async function select(v) {
  const s = selected = { key: v.key, trip: v.trip, pos: v.pos, seen: performance.now(), stops: null, mode: v.mode, gpsTime: v.gps?.time, gpsId: v.gps?.id, rt: v.rt };
  follow(false);
  clearCard(true);
  $('card').hidden = false; $('card').style.setProperty('--c', COLOURS[v.mode]);
  $('cName').textContent = v.name || ONE[v.mode]; $('cDest').textContent = ''; $('cStops').replaceChildren();
  describe();
  if (!v.trip) { $('cStops').append(el('li', { textContent: '' }), v.mode === 'unknown' ? 'We only know where this vehicle is. Its route isn’t in the live data, so its stops can’t be shown.' : 'Stops aren’t available for this bus.'); return; }
  try {
    const t = await api('/api/trip?id=' + encodeURIComponent(v.trip));
    if (selected !== s) return;
    s.stops = t.stops; s.operator = t.operator; s.headsign = t.headsign; s.route = v.name;
    if (v.mode !== 'ferry') api('/api/usual?' + new URLSearchParams({ mode: v.mode, route: v.name, headsign: t.headsign, t: Math.round(simT) })).then(u => { s.usual = u; if (selected === s) describe(true); }, () => {});
    $('cDest').textContent = 'to ' + t.headsign;
    $('cStops').replaceChildren(...t.stops.map(x => el('li', {}, el('span', { textContent: london(x.time).hhmm }), el('button', { type: 'button', className: 'plain', title: 'Show departures', textContent: x.name + (x.track ? ` (platform ${x.track})` : ''), onclick: () => panels.openStop({ id: x.id, name: x.name, lat: x.lat, lon: x.lon, mode: s.mode }) }))));
    describe(true);
  } catch (e) { if (selected === s) $('cStops').textContent = 'Stops unavailable. ' + e.message; }
}
function reportButtons(s) {
  const send = level => async () => {
    try { s.usual = await api('/api/busy-report', { trip: s.trip, level }); s.reported = true; describe(); } catch (e) { console.warn('Report:', e.message); }
  };
  return el('div', { className: 'wrap' }, el('small', { textContent: s.reported ? 'Thanks, saved for next time. Change it:' : 'On this bus? How busy is it?' }), ...['Quiet', 'Filling up', 'Packed'].map((textContent, i) => el('button', { type: 'button', textContent, onclick: send(i) })));
}
function describe(scroll) {
  const s = selected;
  if (!s) return;
  if (performance.now() - s.seen > 20e3) return deselect();
  const g = s.gpsId && gps.get(s.gpsId), age = g && Math.max(0, Math.round((Date.now() / 1e3 - g.time)));
  // A route can become known, or change, while the card is open.
  const now = g && g.trip !== s.trip && drawn.find(v => v.key === s.key && v.trip === g.trip); // once the map has caught up
  if (now) { const was = following; select(now); return follow(was); }
  const r = isLive && s.mode === 'train' ? rail.trips[s.trip] : null, busy = g?.busy || r?.busy;
  const how = r ? `Live, ${r.unknown ? 'delayed, no new time yet' : r.late == null ? 'time not confirmed' : lateText(r.late)}${r.reason ? '. ' + r.reason.replace(/\.$/, '') : ''}` : g ? `Live${g.late != null ? ', ' + lateText(g.late) : ''}${age >= 90 ? `, last seen ${Math.round(age / 60)} min ago` : ''}` : s.rt && isLive ? 'Live' : 'Scheduled times';
  $('cSub').textContent = (s.operator ? s.operator + '. ' : '') + how + '.';
  const busyKey = JSON.stringify([busy, s.usual, s.reported]);
  if (busyKey !== s.busyKey) {
    s.busyKey = busyKey;
    $('cBusy').hidden = s.mode === 'ferry';
    $('cBusy').replaceChildren(...busyBadge(busy, s.usual), ...(busy?.coaches?.length ? [el('div', { className: 'coaches' }, ...busy.coaches.map(c => el('span', { className: c.loading === null ? '' : LEVEL[c.loading < 40 ? 0 : c.loading < 75 ? 1 : 2], title: `Coach ${c.number}${c.first ? ', first class' : ''}`, textContent: (c.first ? '1st ' : '') + (c.loading === null ? '?' : c.loading + '%') })))] : []), ...(s.gpsId && s.headsign && !busy ? [reportButtons(s)] : []));
  }
  if (!s.stops) return;
  // Late GPS buses are placed by where they are along the route, not by the clock.
  let t = simT;
  if (r?.late) t -= r.late;
  if (g?.path) { const { knots } = g.path, k = knots.findIndex(([, d]) => d >= g.d1); if (k >= 0) t = knots[k][0] - 1; }
  const next = s.stops.findIndex(x => x.time >= t);
  [...$('cStops').children].forEach((li, i) => { li.className = next < 0 || i < next ? 'past' : i === next ? 'next' : ''; });
  if (scroll && next > 1) { const c = $('cStops'); c.scrollTop = $('cStops').children[next].offsetTop - c.clientHeight / 2; }
}

// ---------- controls ----------
const countEl = {}, rowEl = {};
for (const m of Object.keys(NAMES)) {
  const box = el('input', { type: 'checkbox', checked: true }), n = countEl[m] = el('b', { textContent: '–' }), sw = el('span', { className: 'swatch' });
  sw.style.background = LINES[m];
  box.onchange = () => { shown[m] = box.checked; filterLines(); };
  $('modes').append(rowEl[m] = el('label', { className: 'mode', hidden: m === 'unknown' }, box, sw, NAMES[m], n));
}
const PLACES = { 'Town centre': [CENTRE, 15.4, 18], 'Train station': [[-1.8645, 50.7272], 16.3, -30], 'Pier': [[-1.8755, 50.7165], 16, -10], 'Poole': [[-1.983, 50.7185], 15, 30], 'Christchurch': [[-1.78, 50.736], 14.8, 0], 'Whole area': [[-1.87, 50.735], 11.9, 0] };
for (const [name, [center, zoom, bearing]] of Object.entries(PLACES))
  $('places').append(el('button', { textContent: name, onclick: () => { follow(false); map.flyTo({ center, zoom, bearing, pitch: zoom < 13 ? 45 : 62, duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 1800 }); } }));

function setSpeed(s) { speed = s; syncButtons(); }
function syncButtons() {
  $('live').setAttribute('aria-pressed', isLive);
  for (const b of $('speeds').children) { b.setAttribute('aria-pressed', !isLive && +b.dataset.s === speed); }
  $('estRow').hidden = !isLive;
}
function seek(t, s = speed || 1) { isLive = false; simT = t; deselect(); resetTrips(); setSpeed(s); tick(); panels.refreshBoard(); }
$('live').onclick = () => { isLive = true; simT = Date.now(); speed = 1; deselect(); gps.clear(); gpsReady = false; resetTrips(); syncButtons(); tick(); clearTimeout(gpsTimer); pollGps(); pollRail(); panels.refreshBoard(); };
$('speeds').onclick = e => { const s = e.target.dataset.s; if (s === undefined) return; if (isLive) seek(simT, +s); else setSpeed(+s); };
$('slider').oninput = () => { $('clock').textContent = String(Math.floor($('slider').value / 60)).padStart(2, '0') + ':' + String($('slider').value % 60).padStart(2, '0'); };
$('slider').onchange = () => { seek(fromLondon($('date').value, +$('slider').value)); $('slider').blur(); };
$('date').onchange = () => { if ($('date').value) seek(fromLondon($('date').value, +$('slider').value)); };
const day = 864e5; $('date').min = london(Date.now() - 7 * day).date; $('date').max = london(Date.now() + 30 * day).date;
$('route').onchange = () => { route = $('route').value; filterLines(); };
$('close').onclick = deselect;
$('timeMore').onclick = () => $('timeMore').setAttribute('aria-expanded', $('time').classList.toggle('open'));
$('follow').onclick = () => follow(!following);
addEventListener('keydown', e => { if (e.key === 'Escape') deselect(); });
map.on('dragstart', () => follow(false));
map.on('click', e => { const v = pick(e.point); if (v) return select(v); const s = stopAt(e.point); if (s) { deselect(); panels.openStop(s); } else { deselect(); if (phone.matches) panels.fold(true); } });
function stopAt({ x, y }) {
  const layers = ['tm-dots', 'tm-stations'].filter(l => map.getLayer(l)), f = layers.length && map.queryRenderedFeatures([[x - 7, y - 7], [x + 7, y + 7]], { layers })[0];
  return f ? { ...f.properties, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] } : null;
}
map.on('mousemove', e => { map.getCanvas().style.cursor = pick(e.point) || stopAt(e.point) ? 'pointer' : ''; });

function filterLines() {
  if (!map.getLayer('tm-routes')) return;
  const modes = ['in', ['get', 'mode'], ['literal', Object.keys(shown).filter(m => shown[m])]];
  const f = route ? ['all', modes, ['in', `|${route}|`, ['get', 'names']]] : modes;
  map.setFilter('tm-routes', f); map.setFilter('tm-rail', ['all', f, ['==', ['get', 'mode'], 'train']]);
  map.setPaintProperty('tm-routes', 'line-opacity', route ? .95 : .5);
}

let stateKey = '';
function tick() {
  if (isLive) simT = Date.now(); // the map also does this, when there is one
  loadAround(simT);
  const l = london(simT);
  if (document.activeElement !== $('slider')) { $('clock').textContent = l.hhmm; $('slider').value = l.h * 60 + l.m; }
  if (document.activeElement !== $('date')) $('date').value = l.date;
  if (map.getLayer('vehicles')) paint(sunIsUp(simT) ? 'day' : 'night');
  if (lastCounts) { for (const m in lastCounts) countEl[m].textContent = lastCounts[m]; rowEl.unknown.hidden = !lastCounts.unknown; }
  describe();
  const quiet = isLive && gpsReady && !gpsError && lastCounts && (typical || l.h < 6);
  const text = mapError || tripError || (isLive && (gpsError || (!gpsReady ? 'Loading live buses…' : net ? '' : 'Loading routes and stops…'))) || (isLive ? '' : 'Showing scheduled times.');
  if (stateKey !== text + quiet) {
    stateKey = text + quiet; $('state').textContent = text; $('state').hidden = !text && !quiet;
    if (quiet) $('state').append(text ? ' ' : '', typical ? 'Very few services run today. Routes and stops are from the normal timetable.' : 'Few services run at this hour.', el('button', { textContent: typical ? 'Watch a normal 08:30 rush' : 'Watch the 08:30 rush', onclick: () => seek(fromLondon(typical || london(Date.now()).date, 510), 1) }));
  }
}

// ---------- start ----------
map.once('style.load', () => {
  styled = true; clearTimeout(plainTimer);
  const full = !!map.getSource('openmaptiles');
  const first = map.getStyle().layers.find(l => l.type === 'symbol')?.id;
  for (const { id, type } of map.getStyle().layers) if ((type === 'fill' && /building/.test(id)) || /shield/.test(id)) map.setLayoutProperty(id, 'visibility', 'none');
  map.addSource('tm-net', { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, attribution: 'Bus GPS: <a href="https://www.bus-data.dft.gov.uk/">Bus Open Data Service</a> | Timetables: <a href="https://transitous.org/sources/">Transitous</a>' });
  map.addSource('tm-stops', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  const colour = ['match', ['get', 'mode'], ...Object.entries(LINES).flat(), '#888'];
  map.addLayer({ id: 'tm-routes', type: 'line', source: 'tm-net', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': colour, 'line-opacity': .5,
    'line-width': ['interpolate', ['linear'], ['zoom'], 10, ['match', ['get', 'mode'], 'train', 2.5, 1], 16, ['match', ['get', 'mode'], 'train', 7, 3.5]] } }, first);
  map.addLayer({ id: 'tm-rail', type: 'line', source: 'tm-net', filter: ['==', ['get', 'mode'], 'train'], paint: { 'line-color': '#fff', 'line-dasharray': [3, 3], 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 16, 3] } }, first);
  map.addSource('tm-journey', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'tm-journey', type: 'line', source: 'tm-journey', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': ['match', ['get', 'mode'], 'walk', '#f59e0b', '#ffcf4a'], 'line-width': ['match', ['get', 'mode'], 'walk', 4, 9] } }, first);
  map.addLayer({ id: 'tm-dots', type: 'circle', source: 'tm-stops', minzoom: 14.5, filter: ['!=', ['get', 'mode'], 'train'], paint: { 'circle-radius': 3, 'circle-color': '#fff', 'circle-stroke-width': 1.5, 'circle-stroke-color': colour, 'circle-pitch-alignment': 'map' } }, first);
  if (full) map.addLayer({ id: 'tm-buildings', type: 'fill-extrusion', source: 'openmaptiles', 'source-layer': 'building', minzoom: 13, paint: {
    'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 13, 0, 14, ['coalesce', ['get', 'render_height'], 6]], 'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0], 'fill-extrusion-opacity': .88 } });
  map.addLayer(layer);
  if (full) map.addLayer({ id: 'tm-stations', type: 'symbol', source: 'tm-stops', filter: ['==', ['get', 'mode'], 'train'], layout: { 'text-field': ['concat', ['get', 'name'], ' station'], 'text-font': ['Noto Sans Bold'], 'text-size': 13, 'text-offset': [0, 1.2] }, paint: { 'text-halo-width': 2 } });
  tick(); drawNetwork();
});
let net = null;
function drawNetwork() {
  if (!net || !map.getSource('tm-net')) return;
  const n = net, fc = features => ({ type: 'FeatureCollection', features });
  map.getSource('tm-net').setData(fc(n.lines.map(l => ({ type: 'Feature', properties: { mode: l.mode, names: `|${l.names.join('|')}|` }, geometry: { type: 'LineString', coordinates: decodePolyline(l.poly) } }))));
  map.getSource('tm-stops').setData(fc(n.stops.map(s => ({ type: 'Feature', properties: { id: s.id, name: s.name, mode: s.mode }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } }))));
}
async function loadNetwork() {
  try {
    const n = net = await api('/api/network');
    typical = n.typical; drawNetwork();
    panels.setStops(n.stops);
    const names = [...new Set(n.lines.filter(l => l.mode === 'bus').flatMap(l => l.names))].filter(Boolean).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    $('route').append(...names.map(x => el('option', { value: x, textContent: 'Bus ' + x })));
  } catch (e) { console.warn('Route lines:', e.message); setTimeout(loadNetwork, 15e3); }
}
const panels = initPanels({ map, colours: COLOURS, getTime: () => simT, isLive: () => isLive, onOpen: () => phone.matches && deselect() });
syncButtons(); tick(); setInterval(tick, 500); pollGps(); pollRail(); loadNetwork();
