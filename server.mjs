import http from 'node:http';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { readFile } from 'node:fs/promises';
import { unzipFirst, decodeVehicles, oncePerTrip, operatorId } from './gtfsrt.mjs';
import { buildPath, distanceAt, nearestOnPath, timeAt } from './web/motion.js';
import { STATIONS, crsOf, fetchBoard, matchService, matchTrips } from './rail.mjs';
import { CoachMatcher } from './coaches.mjs';
import { Patterns, ordinaryDay } from './patterns.mjs';
import { loadJson, saveJson } from './store.mjs';

try { process.loadEnvFile(new URL('./.env', import.meta.url)); } catch (e) { if (e.code !== 'ENOENT') throw e; }

const PORT = process.env.PORT || 4173, HOST = process.env.HOST || '127.0.0.1';
const BBOX = [-2.15, 50.60, -1.60, 50.85]; // west, south, east, north
const TRANSITOUS = 'https://api.transitous.org/api', MOTIS = TRANSITOUS + '/v5';
const GPS_URL = 'https://data.bus-data.dft.gov.uk/avl/download/gtfsrt';
const HEADERS = { 'User-Agent': `bournemouth-in-motion/1.0 (${process.env.SITE_URL || 'local use'})` };
const gz = promisify(gzip);
const BUCKET = 10 * 60e3, GPS_TTL = 15e3, GPS_MAX_AGE = 5 * 60;

const MODES = { BUS: 'bus', COACH: 'coach', FERRY: 'ferry' };
const tidy = (name, mode) => (mode === 'train' && /^XC\d/.test(name || '') ? 'CrossCountry' : name || '');
const modeOf = m => MODES[m] || (/RAIL|LONG_DISTANCE|SUBURBAN/.test(m) ? 'train' : null);

// The timetable service is free and shared: at most three requests at once, and wait when it says so.
let active = 0;
const waiting = [];
async function get(url, limit = 30e3) {
  const shared = url.startsWith(TRANSITOUS);
  if (shared) { 
    if (waiting.length >= 60) throw Object.assign(new Error('Busy right now, please try again shortly.'), { status: 503 });
    if (active >= 3) await new Promise(go => waiting.push(go)); else active++;
  }
  try {
    for (let tries = 0; ; tries++) {
      const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(limit) });
      if (r.ok) return r;
      if (r.status !== 429 || tries === 3) throw new Error(`${new URL(url).host} answered ${r.status}`);
      const wait = Number(r.headers.get('retry-after')) || 2 ** tries;
      await new Promise(go => setTimeout(go, Math.min(wait, 15) * 1000));
    }
  } finally { if (shared) { const next = waiting.shift(); next ? next() : active--; } }
}

// Promise cache: concurrent callers share one request, failures are not kept.
function cached(max, ttl, load) {
  const m = new Map();
  const read = key => {
    const hit = m.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.p;
    const p = load(key);
    m.delete(key);
    m.set(key, { at: Date.now(), p });
    p.catch(() => { if (m.get(key)?.p === p) m.delete(key); });
    if (m.size > max) m.delete(m.keys().next().value);
    return p;
  };
  read.clear = () => m.clear();
  return read;
}

const tripInfo = new Map();  // operator trip id -> { id, name }, to put route numbers on GPS positions
const routeName = new Map(); // feed route id -> name, learned from matched trips

const bucket = cached(150, 30 * 60e3, async b => {
  const q = new URLSearchParams({ min: `${BBOX[1]},${BBOX[0]}`, max: `${BBOX[3]},${BBOX[2]}`, zoom: 14,
    startTime: new Date(b).toISOString(), endTime: new Date(b + BUCKET).toISOString() });
  const raw = await (await get(`${MOTIS}/map/trips?${q}`)).json();
  const stop = s => [s.name, +s.lat.toFixed(6), +s.lon.toFixed(6), s.stopId, s.parentId || s.stopId];
  const segs = [];
  for (const s of raw) {
    const mode = modeOf(s.mode), t = s.trips?.[0];
    if (!mode || !t) continue;
    segs.push({ id: t.tripId, name: tidy(t.displayName || t.routeShortName, mode), mode, from: stop(s.from), to: stop(s.to),
      dep: Date.parse(s.departure), arr: Date.parse(s.arrival), rt: !!s.realTime, poly: s.polyline });
    const vj = operatorId(t.tripId);
    if (vj) tripInfo.set(vj, { id: t.tripId, name: t.displayName || '' });
  }
  if (tripInfo.size > 20000) for (const k of [...tripInfo.keys()].slice(0, 10000)) tripInfo.delete(k);
  return segs;
});

// Flat metres around Bournemouth, close enough to place a bus on its route.
const project = ([lon, lat]) => [(lon + 1.87) * 70480, (lat - 50.72) * 111230];
const BUSY = { 0: [0, 'Nearly empty'], 1: [0, 'Seats available'], 2: [1, 'Few seats left'], 3: [2, 'Standing room only'], 4: [2, 'Very full'], 5: [2, 'Full'], 6: [2, 'Not picking up'] };
const DATA = new URL(process.env.DATA_DIR || './data/', import.meta.url);
const patterns = await new Patterns(DATA).load();
setInterval(() => patterns.flush().catch(e => console.error('History:', e.message)), 60e3);
const headsigns = new Map(); // trip id -> destination, looked up a few at a time to go easy on the free service
const coaches = new CoachMatcher();
const busLive = new Map(); // trip id -> { late, busy, at }

// This download sometimes stalls just after the server wakes, and a second try gets through.
const gpsFile = async () => {
  const load = async limit => (await get(GPS_URL, limit)).arrayBuffer();
  try { return await load(10e3); } catch (e) { if (e.name !== 'TimeoutError') throw e; return load(); }
};

const live = cached(1, GPS_TTL, async () => {
  const now = Date.now(), b = Math.floor(now / BUCKET) * BUCKET;
  // Late buses belong to trips scheduled earlier, so look back half an hour too.
  const [zip, ...near] = await Promise.all([
    gpsFile(),
    ...[-3, -2, -1, 0, 1].map(i => bucket(b + i * BUCKET).catch(() => null)),
  ]);
  const segsOf = new Map();
  for (const s of near.flat()) if (s && s.mode !== 'train') {
    if (!segsOf.has(s.id)) segsOf.set(s.id, new Map());
    segsOf.get(s.id).set(`${s.dep}|${s.from[3]}|${s.to[3]}`, s);
  }
  const lateness = (tripId, v) => {
    if (!segsOf.has(tripId)) return null;
    const path = buildPath(segsOf.get(tripId).values(), project), at = v.time * 1e3;
    const { off, d } = nearestOnPath(path, project([v.lon, v.lat]), distanceAt(path, at));
    if (off > 150) return null;
    const late = d < 50 && at < path.knots[0][0] ? 0 : at - timeAt(path, d);
    return Math.abs(late) < 40 * 60e3 ? Math.round(late) : null;
  };
  const seen = new Map();
  for (const v of decodeVehicles(unzipFirst(Buffer.from(zip)), BBOX)) {
    if (now / 1e3 - v.time > GPS_MAX_AGE) continue;
    const t = tripInfo.get(v.tripId);
    if (t && v.routeId) routeName.set(v.routeId, t.name);
    const old = seen.get(v.id);
    if (old && old.time >= v.time) continue;
    const late = t ? lateness(t.id, v) : null, b = BUSY[v.occupancy], busy = b ? { level: b[0], text: b[1] } : null;
    if (t) busLive.set(t.id, { late, busy, at: now });
    seen.set(v.id, { late, busy, id: v.id, lat: v.lat, lon: v.lon, bearing: v.bearing, time: v.time,
      trip: t?.id || null, name: t?.name || routeName.get(v.routeId) || '' });
  }
  const named = [...seen.values()].filter(v => v.trip);
  // Coaches go by their number plate in this feed; local buses go by a fleet number.
  const plates = [...seen.values()].filter(v => !v.name && /^[A-Z]{2}\d\d[A-Z]{3}$/.test(v.id)), services = new Map(), names = new Map();
  const live = new Set(named.map(v => v.trip));
  if (plates.length) for (const [id, segs] of segsOf) {
    const [first] = segs.values();
    if (first.mode === 'coach' && !live.has(id)) { services.set(id, buildPath(segs.values(), project)); names.set(id, first.name); }
  }
  for (const [id, { trip, late }] of coaches.match(plates.map(v => ({ ...v, pos: project([v.lon, v.lat]) })), services))
    Object.assign(seen.get(id), { trip, late, name: names.get(trip) });
  for (const v of named.filter(v => !headsigns.has(v.trip)).slice(0, 4)) trip(v.trip).then(t => headsigns.set(v.trip, t.headsign), () => {});
  if (headsigns.size > 5000) headsigns.clear();
  for (const v of named) if (v.late !== null && headsigns.has(v.trip)) patterns.recordLate({ trip: v.trip, route: v.name, headsign: headsigns.get(v.trip), late: v.late, t: now });
  for (const [id, b] of busLive) if (now - b.at > 3 * 60e3) busLive.delete(id);
  return { at: now, vehicles: [...seen.values()] };
});

// ---------- National Rail ----------
const railKey = () => process.env.NATIONAL_RAIL_KEY || '';
const railState = new Map();
let railMessages = [], badKey = false;
const boards = cached(1, 60e3, async () => {
  const codes = Object.values(STATIONS), got = await Promise.allSettled(codes.map(c => fetchBoard(c, railKey())));
  const out = new Map(), messages = new Set();
  got.forEach((g, i) => { if (g.status === 'fulfilled') { out.set(codes[i], g.value.services); g.value.messages.forEach(m => messages.add(m)); } });
  const failed = got.find(g => g.status === 'rejected')?.reason;
  badKey = !!failed?.badKey;
  if (failed) console.error('National Rail:', failed.message);
  railMessages = [...messages];
  const now = Date.now(), b = Math.floor(now / BUCKET) * BUCKET;
  const near = await Promise.all([-3, -2, -1, 0, 1, 2, 3].map(i => bucket(b + i * BUCKET).catch(() => [])));
  matchTrips(out, near.flat(), railState, now);
  return out;
});
// A rejected key is not retried until the server restarts with a new one.
const railBoards = async () => (railKey() && !badKey ? boards('all') : new Map());
async function rail() {
  await railBoards();
  return { messages: railMessages, trips: Object.fromEntries(railState) };
}
// ---------- departures, search, journeys ----------
const stopTimes = cached(300, 60e3, async k => {
  const [stopId, time, n] = JSON.parse(k);
  const j = await (await get(`${MOTIS}/stoptimes?${new URLSearchParams({ stopId, n, time: new Date(time).toISOString() })}`)).json();
  return oncePerTrip((j.stopTimes || []).filter(s => modeOf(s.mode) && s.place.departure), stopId).map(s => ({ trip: s.tripId, mode: modeOf(s.mode), route: tidy(s.displayName || s.routeShortName, modeOf(s.mode)),
    headsign: s.headsign || s.tripTo?.name || '', operator: s.agencyName || '', stopName: s.place.name, sched: Date.parse(s.place.scheduledDeparture), rt: s.realTime ? Date.parse(s.place.departure) : null,
    platform: s.place.track || '', cancelled: !!(s.cancelled || s.tripCancelled) }));
});
async function departures(stopId, start, n, useLive) {
  const list = await stopTimes(JSON.stringify([stopId, Math.floor(start / 60e3) * 60e3, n]));
  const trains = list.some(d => d.mode === 'train'), buses = list.some(d => d.mode !== 'train');
  const [services] = useLive ? await Promise.all([trains ? railBoards().catch(() => new Map()) : new Map(), buses ? live('gps').catch(() => null) : null]) : [new Map()];
  return list.map(({ rt, ...d }) => {
    const out = { ...d, expected: rt ?? d.sched, live: rt !== null, busy: null, reason: '', usual: d.mode === 'ferry' ? null : patterns.usual({ ...d, t: d.sched }) };
    if (!useLive) return out;
    if (d.mode === 'train') {
      const s = matchService(services.get(crsOf(d.stopName)) || [], d.sched, d.headsign);
      if (s) Object.assign(out, { live: s.delay !== null || s.cancelled, expected: s.unknown ? Math.max(d.sched, Date.now()) : d.sched + (s.delay ?? 0), delayed: s.unknown, cancelled: s.cancelled, reason: s.reason, platform: s.platform || d.platform, busy: s.busy });
    } else {
      const b = busLive.get(d.trip);
      if (b && b.late !== null) Object.assign(out, { live: true, expected: d.sched + Math.max(b.late, -60e3), busy: b.busy });
    }
    return out;
  }).sort((a, b) => a.expected - b.expected);
}

const search = cached(200, 3600e3, async text => {
  const raw = await (await get(`${TRANSITOUS}/v1/geocode?${new URLSearchParams({ text, place: '50.72,-1.88', placeBias: 3 })}`)).json();
  return raw.filter(p => p.lon > BBOX[0] && p.lon < BBOX[2] && p.lat > BBOX[1] && p.lat < BBOX[3]).slice(0, 8).map(p =>
    ({ name: p.name, lat: p.lat, lon: p.lon, id: p.type === 'STOP' ? p.id : null, area: (p.areas || []).find(a => a.default)?.name || '' }));
});
const plan = cached(100, 60e3, async k => {
  const [fromPlace, toPlace, time, arriveBy] = JSON.parse(k);
  const j = await (await get(`${MOTIS}/plan?${new URLSearchParams({ fromPlace, toPlace, time: new Date(time).toISOString(), arriveBy, numItineraries: 4 })}`)).json();
  const at = p => ({ name: p.name, id: p.parentId || p.stopId || null, lat: p.lat, lon: p.lon });
  return [...(j.itineraries || []), ...(j.direct || [])].map(i => ({ start: Date.parse(i.startTime), end: Date.parse(i.endTime), transfers: i.transfers, legs: i.legs.map(l => ({
    mode: l.mode === 'WALK' ? 'walk' : modeOf(l.mode) || 'other', route: tidy(l.displayName || l.routeShortName, modeOf(l.mode)), headsign: l.headsign || '', from: at(l.from), to: at(l.to),
    start: Date.parse(l.startTime), end: Date.parse(l.endTime), poly: l.legGeometry.points, precision: l.legGeometry.precision })) }));
});

// Route lines and stops, gathered from trips at three busy times of the day.
// Kept on disk too, because the host stops this app when idle and every restart would gather them again.
const NETWORK = new URL('network.json', DATA);
const network = cached(2, 24 * 3600e3, async day => {
  const kept = await loadJson(NETWORK, null).catch(() => null);
  if (kept?.day === day) return kept;
  const lines = new Map(), stops = new Map();
  const on = async d => (await Promise.all([8.5, 12.5, 17.5].map(h => bucket(Date.parse(d) + h * 3600e3)))).flat();
  let parts = await on(day), typical = null;
  // On days like Christmas almost nothing runs, so draw an ordinary weekday's routes and stops as well.
  if (new Set(parts.filter(s => s.mode === 'bus').map(s => s.name)).size < 10) { typical = ordinaryDay(day); parts = [...parts, ...await on(typical)]; }
  for (const s of parts) {
    const k = s.mode + s.poly;
    if (!lines.has(k)) lines.set(k, { mode: s.mode, poly: s.poly, names: new Set() });
    lines.get(k).names.add(s.name);
    for (const [name, lat, lon, stopId, parent] of [s.from, s.to]) {
      if (lon < BBOX[0] || lon > BBOX[2] || lat < BBOX[1] || lat > BBOX[3]) continue;
      const sk = s.mode === 'train' ? 'train' + name : `${lat.toFixed(4)},${lon.toFixed(4)}`;
      if (!stops.has(sk)) stops.set(sk, { id: s.mode === 'train' ? parent : stopId, name, lat, lon, mode: s.mode });
    }
  }
  const out = { day, typical, lines: [...lines.values()].map(l => ({ ...l, names: [...l.names] })), stops: [...stops.values()] };
  if (out.lines.length) await saveJson(NETWORK, out).catch(e => console.error('Network:', e.message));
  return out;
});

const trip = cached(200, 60e3, async id => {
  const j = await (await get(`${MOTIS}/trip?${new URLSearchParams({ tripId: id })}`)).json();
  const leg = j.legs[0];
  const stops = [leg.from, ...(leg.intermediateStops || []), leg.to].map(s =>
    ({ id: s.parentId || s.stopId, name: s.name, lat: s.lat, lon: s.lon, time: Date.parse(s.departure || s.arrival), track: s.track || '' }));
  return { headsign: leg.headsign || leg.to.name, operator: leg.agencyName || '', stops };
});

// Not called "public": some hosts serve a folder of that name themselves, without these headers.
const NM = new URL('./node_modules/', import.meta.url), PUB = new URL('./web/', import.meta.url);
const FILES = {
  '/': [PUB, 'index.html'], '/app.js': [PUB, 'app.js'], '/motion.js': [PUB, 'motion.js'], '/models.js': [PUB, 'models.js'], '/style.css': [PUB, 'style.css'], '/panels.js': [PUB, 'panels.js'], '/alerts.js': [PUB, 'alerts.js'],
  '/sw.js': [PUB, 'sw.js'], '/icon.svg': [PUB, 'icon.svg'], '/manifest.webmanifest': [PUB, 'manifest.webmanifest'],
  '/lib/maplibre-gl.js': [NM, 'maplibre-gl/dist/maplibre-gl.js'], '/lib/maplibre-gl.css': [NM, 'maplibre-gl/dist/maplibre-gl.css'],
  '/lib/three.module.js': [NM, 'three/build/three.module.js'], '/lib/three.core.js': [NM, 'three/build/three.core.js'],
};
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', webmanifest: 'application/manifest+json' };

const bad = msg => Object.assign(new Error(msg), { status: 400 });
const API = {
  '/api/trips': q => {
    const b = Number(q.get('b'));
    if (!Number.isInteger(b) || b % BUCKET || Math.abs(b - Date.now()) > 60 * 864e5) throw bad('bad time');
    return bucket(b);
  },
  '/api/live': () => live('gps'),
  '/api/network': () => network(new Date().toISOString().slice(0, 10)),
  '/api/trip': q => {
    const id = q.get('id') || '';
    if (!id || id.length > 200) throw bad('bad trip id');
    return trip(id);
  },
  '/api/rail': rail,
  '/api/departures': async q => {
    const id = q.get('stop') || '', t = Number(q.get('t')) || Date.now(), now = Date.now(), isLive = !q.get('t');
    if (!id || id.length > 200 || Math.abs(t - now) > 60 * 864e5) throw bad('bad stop');
    if (q.get('from')) { // the whole window of an alert, with live times
      const from = Number(q.get('from'));
      if (!(Math.abs(from - now) < 864e5)) throw bad('bad time');
      return departures(id, Math.max(from, now - 25 * 60e3), 60, true);
    }
    const list = await departures(id, isLive ? t - 20 * 60e3 : t, isLive ? 50 : 25, isLive);
    return list.filter(d => d.expected > t - 60e3).slice(0, 25);
  },
  '/api/search': q => {
    const s = (q.get('q') || '').trim();
    if (s.length < 2 || s.length > 100) throw bad('bad search');
    return search(s.toLowerCase());
  },
  '/api/plan': q => {
    const t = Number(q.get('t')), ends = [q.get('from'), q.get('to')];
    if (!ends.every(p => /^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(p || '')) || !t || Math.abs(t - Date.now()) > 60 * 864e5) throw bad('bad journey');
    return plan(JSON.stringify([...ends, Math.floor(t / 60e3) * 60e3, q.get('arrive') === '1']));
  },
  '/api/usual': q => {
    const [mode, route, headsign, t] = ['mode', 'route', 'headsign', 't'].map(k => q.get(k) || '');
    if (!['bus', 'coach', 'train'].includes(mode) || route.length > 60 || headsign.length > 120 || !(Math.abs(t - Date.now()) < 400 * 864e5)) throw bad('bad request');
    return patterns.usual({ mode, route, headsign, t: Number(t) });
  },
};
const POST = {
  '/api/busy-report': async ({ trip: id, level }) => {
    // Route and destination come from the live bus itself, so visitors cannot store text of their own.
    const v = [0, 1, 2].includes(level) && (await live('gps')).vehicles.find(v => v.trip && v.trip === id);
    if (!v) throw bad('That bus is no longer live.');
    const about = { route: v.name, headsign: headsigns.get(id) || (await trip(id)).headsign };
    patterns.report({ trip: id, level, ...about, t: Date.now() });
    return patterns.usual({ mode: 'bus', ...about, t: Date.now() });
  },
};
async function readJson(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 10e3) throw bad('request too large'); }
  let j;
  try { j = JSON.parse(s); } catch { /* refused below */ }
  if (!j || typeof j !== 'object') throw bad('bad request');
  return j;
}
// Fair use per visitor each minute; the counts are only kept in memory.
const LIMIT = { GET: 300, HEAD: 300, POST: 10 };
let used = new Map();
setInterval(() => { used = new Map(); }, 60e3).unref();
function allow(req) {
  const who = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), k = req.method + who, n = (used.get(k) || 0) + 1;
  used.set(k, n);
  if (n > LIMIT[req.method]) throw Object.assign(new Error('Too many requests. Please wait a minute.'), { status: 429 });
}
const SECURE = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; worker-src 'self' blob:; connect-src 'self' https://tiles.openfreemap.org; img-src 'self' data: blob: https://tiles.openfreemap.org; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()',
};
const reply = async (req, res, data) => {
  let body = Buffer.from(JSON.stringify(data));
  const head = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' };
  if (body.length > 2000 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) { body = await gz(body); head['Content-Encoding'] = 'gzip'; }
  res.writeHead(200, head).end(body);
};

http.createServer(async (req, res) => {
  let path = '';
  for (const k in SECURE) res.setHeader(k, SECURE[k]);
  try {
    if (!LIMIT[req.method]) throw Object.assign(new Error('not allowed'), { status: 405 });
    const url = new URL(req.url, 'http://localhost');
    path = url.pathname;
    if (path.startsWith('/api/')) allow(req);
    if (req.method === 'POST') {
      // Only this site's own page may send reports.
      if ((req.headers.origin || '').replace(/^https?:\/\//, '') !== req.headers.host || !/^application\/json/.test(req.headers['content-type'] || '')) throw Object.assign(new Error('forbidden'), { status: 403 });
      if (!Object.hasOwn(POST, path)) throw Object.assign(new Error('not found'), { status: 404 });
      await reply(req, res, await POST[path](await readJson(req)));
    } else if (Object.hasOwn(API, path)) await reply(req, res, await API[path](url.searchParams));
    else if (Object.hasOwn(FILES, path)) {
      const [base, file] = FILES[path], body = await readFile(new URL(file, base));
      res.writeHead(200, { 'Content-Type': TYPES[file.split('.').pop()], 'Cache-Control': base === NM ? 'public, max-age=86400' : 'no-cache' }).end(body);
    } else res.writeHead(404).end('Not found');
  } catch (e) {
    if (!e.status) console.error(path, e.message);
    res.writeHead(e.status || 502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.status ? e.message : 'Please try again shortly.' }));
  }
}).listen(PORT, HOST, () => console.log(`Bournemouth in motion: http://localhost:${PORT}`));
