import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPath, distanceAt, pointAt, nearestOnPath, orderSegments, decodePolyline, fromLondon, london, Sharpness } from '../web/motion.js';
import { decodeVehicles, oncePerTrip, operatorId } from '../gtfsrt.mjs';
import { CoachMatcher } from '../coaches.mjs';

const enc = pts => { let o = '', a = 0, b = 0; const w = v => { v = v < 0 ? ~(v << 1) : v << 1; let s = ''; while (v >= 32) { s += String.fromCharCode((32 | v & 31) + 63); v >>= 5; } return s + String.fromCharCode(v + 63); };
  for (const [x, y] of pts) { const p = Math.round(y * 1e5), q = Math.round(x * 1e5); o += w(p - a) + w(q - b); a = p; b = q; } return o; };
const M = 60e3, seg = (a, b, dep, arr) => ({ from: [a, 0, a, 's' + a], to: [b, 0, b, 's' + b], dep: dep * M, arr: arr * M, poly: enc([[a, 0], [b, 0]]) });
const proj = ([x, y]) => [x * 100, y * 100];

test('polyline round trip', () => assert.deepEqual(decodePolyline(enc([[-1.86, 50.72], [-1.9, 50.7]])), [[-1.86, 50.72], [-1.9, 50.7]]));
test('same-minute stops are chained in travel order', () =>
  assert.deepEqual(orderSegments([seg(2, 3, 5, 5), seg(3, 4, 5, 6), seg(1, 2, 5, 5)]).map(s => s.from[0]), [1, 2, 3]));
test('motion is monotonic, dwells at stops, and ends at the terminus', () => {
  const p = buildPath([seg(0, 1, 0, 2), seg(1, 2, 4, 4), seg(2, 3, 4, 6)], proj);
  assert.equal(p.length, 300);
  assert.equal(distanceAt(p, 1 * M), 50);
  assert.equal(distanceAt(p, 3 * M), 100);
  assert.equal(distanceAt(p, 6 * M), 300);
  assert.equal(distanceAt(p, 7 * M), null);
  let last = -1; for (let t = 0; t <= 6; t += .1) { const d = distanceAt(p, t * M); assert.ok(d >= last); last = d; }
  assert.deepEqual(pointAt(p, 150), [150, 0, 0]);
  assert.deepEqual(nearestOnPath(p, [120, 30]), { off: 30, d: 120 });
});
test('trip whose times are all the same minute does not crash', () => {
  const p = buildPath([seg(0, 1, 3, 3)], proj); assert.ok(Number.isFinite(distanceAt(p, 3 * M))); });
test('UK clock conversion in winter and summer', () => {
  assert.equal(new Date(fromLondon('2026-12-23', 510)).toISOString(), '2026-12-23T08:30:00.000Z');
  assert.equal(new Date(fromLondon('2026-07-01', 510)).toISOString(), '2026-07-01T07:30:00.000Z');
  assert.equal(london(Date.parse('2026-07-01T07:30:00Z')).hhmm, '08:30');
});
test('GPS decoder reads a vehicle and applies the area filter', () => {
  const f = v => { const b = Buffer.alloc(4); b.writeFloatLE(v); return b; }, ld = (k, b) => Buffer.concat([Buffer.from([k << 3 | 2, b.length]), b]);
  const pos = Buffer.concat([Buffer.from([0x0d]), f(50.72), Buffer.from([0x15]), f(-1.87)]);
  const veh = Buffer.concat([ld(1, ld(1, Buffer.from('VJ1'))), ld(2, pos), Buffer.from([0x28, 0x64]), ld(8, ld(1, Buffer.from('BUS1')))]);
  const feed = ld(2, Buffer.concat([ld(1, Buffer.from('e')), ld(4, veh)]));
  const [v] = decodeVehicles(feed, [-2, 50, -1, 51]);
  assert.equal(v.id, 'BUS1'); assert.equal(v.tripId, 'VJ1'); assert.equal(v.time, 100);
  assert.equal(decodeVehicles(feed, [0, 50, 1, 51]).length, 0);
});
test('operator trip id is found whatever the timetable service calls the feed', () => {
  assert.equal(operatorId('20261223_18:45_gb-dft-bods_VJ56bb'), 'VJ56bb');
  assert.equal(operatorId('20261228_18:45_gb-dft-bods-south-west_VJ56bb'), 'VJ56bb');
  assert.equal(operatorId('20261228_18:08_gb-national-rail_Q50346_20261228_20261228'), null);
});
test('a coach is matched to a service only when it is seen twice and nothing else fits', () => {
  // 10 km east in 20 minutes, then the same road back.
  const road = (a, b, dep, arr) => buildPath([seg(a, b, dep, arr)], ([x, y]) => [x * 1e4, y * 1e4]);
  const at = (x, min, bearing = 90) => [{ id: 'BF21DBZ', pos: [x * 1e4, 20], bearing, time: min * 60 }];
  const out = new Map([['east', road(0, 1, 0, 20)], ['west', road(1, 0, 0, 20)]]);
  const m = new CoachMatcher();
  assert.equal(m.match(at(.4, 10), out).size, 0);               // one sighting is not enough
  assert.equal(m.match(at(.4, 10), out).size, 0);               // nor is the same one again
  assert.deepEqual(m.match(at(.5, 12), out).get('BF21DBZ'), { trip: 'east', late: 2 * M });
  const both = new Map([...out, ['rival', road(0, 1, 5, 25)]]);
  assert.equal(m.match(at(.6, 14), both).get('BF21DBZ').trip, 'east'); // a rival doesn't undo it
  const n = new CoachMatcher();
  n.match(at(.4, 10), both); assert.equal(n.match(at(.5, 12), both).size, 0); // two services fit
  const w = new CoachMatcher();
  w.match(at(.6, 10, 270), out); assert.equal(w.match(at(.5, 12, 270), out).get('BF21DBZ').trip, 'west');
  const p = new CoachMatcher(), pair = min => [...at(.4 + min / 100, 10 + min), { ...at(.4, 10 + min)[0], id: 'BF21DBX' }];
  p.match(pair(0), out); assert.equal(p.match(pair(2), out).size, 0); // two coaches can't be one service
});

// Runs the map for some seconds on a computer whose speed depends on the sharpness; returns every sharpness it tried.
const drive = (s, seconds, speed, clock = { t: 0 }) => {
  const tried = [], end = clock.t + seconds * 1000;
  while (clock.t < end) { clock.t += 1000 / speed(s.ratio); const r = s.frame(clock.t); if (r) tried.push(r); }
  return tried;
};
test('sharpness stays full when the map runs well enough', () => {
  for (const fps of [30, 60, 144]) assert.deepEqual(drive(new Sharpness(2), 60, () => fps), []);
});
test('sharpness drops when that makes a slow map faster, and settles', () => {
  const s = new Sharpness(2), clock = { t: 0 }, speed = r => Math.min(60, 60 / r ** 2); // 15 a second at full
  drive(s, 40, speed, clock);
  assert.ok(s.ratio < 1.6 && s.ratio >= .6); assert.ok(speed(s.ratio) >= 26);
  assert.deepEqual(drive(s, 120, speed, clock), []);
});
test('a very slow map is lowered within 15 seconds, never below the limit', () => {
  const s = new Sharpness(2); drive(s, 15, r => 8 / r ** 2);
  assert.ok(s.ratio <= 1); drive(s, 60, r => 8 / r ** 2); assert.ok(s.ratio >= .6);
});
test('sharpness goes back to full when lowering it does not help', () => {
  const s = new Sharpness(2); drive(s, 60, () => 10); assert.equal(s.ratio, 2);
});
test('sharpness returns after a passing slow spell', () => {
  const s = new Sharpness(2), clock = { t: 0 };
  drive(s, 12, r => 30 / r ** 2, clock); assert.ok(s.ratio < 2);
  drive(s, 90, () => 60, clock); assert.equal(s.ratio, 2);
});
test('time away from the tab does not count as slow', () => {
  const s = new Sharpness(2), clock = { t: 0 };
  for (let i = 0; i < 5; i++) { drive(s, 5, () => 60, clock); clock.t += 60e3; if (i % 2) s.pause(); }
  assert.equal(s.ratio, 2);
});
test('a minimised window, held to one frame a second, changes nothing', () => {
  const s = new Sharpness(2), clock = { t: 0 };
  assert.deepEqual(drive(s, 60, () => 1, clock), []);
  drive(s, 60, r => Math.min(60, 60 / r ** 2), clock); assert.ok(s.ratio < 1.6); // and it still adjusts afterwards
  const settled = s.ratio; drive(s, 60, () => 1, clock); assert.equal(s.ratio, settled);
});
test('sharpness tries again once a busy computer is freer', () => {
  const s = new Sharpness(2), clock = { t: 0 };
  drive(s, 60, () => 5, clock); assert.equal(s.ratio, 2);
  drive(s, 60, r => Math.min(60, 80 / r ** 2), clock); assert.ok(s.ratio < 2);
});
test('a stop board lists each bus once, at the stop that was asked for', () => {
  const call = (tripId, stopId, min, parentId) => ({ tripId, place: { stopId, parentId, scheduledDeparture: new Date(min * M).toISOString() } });
  const show = (l, id) => oncePerTrip(l, id).map(s => s.tripId + s.place.stopId + Date.parse(s.place.scheduledDeparture) / M);
  assert.deepEqual(show([call('a', 'X', 38), call('a', 'Y', 39), call('a', 'X', 43)], 'Y'), ['aY39']);
  assert.deepEqual(show([call('a', 'Y', 39), call('b', 'X', 40), call('b', 'Z', 41)], 'Y'), ['aY39', 'bX40']); // the other side of the road stays
  assert.deepEqual(show([call('a', 'Y', 10), call('a', 'Y', 50)], 'Y'), ['aY10', 'aY50']);                    // a circular really comes back
  assert.deepEqual(show([call('t', 'P2', 5, 'S'), call('u', 'P3', 6, 'S')], 'S'), ['tP25', 'uP36']);          // platforms of a station
});
