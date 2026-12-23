import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPath, distanceAt, pointAt, nearestOnPath, orderSegments, decodePolyline, fromLondon, london } from '../public/motion.js';
import { decodeVehicles } from '../gtfsrt.mjs';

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
