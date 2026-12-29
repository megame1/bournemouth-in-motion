// Minimal GTFS-Realtime VehiclePositions decoder (protobuf wire format), plus single-file unzip.
import { inflateRawSync } from 'node:zlib';

export function unzipFirst(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (eocd < 0) throw new Error('not a zip file');
  const cd = buf.readUInt32LE(eocd + 16);
  const method = buf.readUInt16LE(cd + 10), size = buf.readUInt32LE(cd + 20), loc = buf.readUInt32LE(cd + 42);
  const start = loc + 30 + buf.readUInt16LE(loc + 26) + buf.readUInt16LE(loc + 28);
  const data = buf.subarray(start, start + size);
  return method === 0 ? data : inflateRawSync(data, { maxOutputLength: 300e6 });
}

function* fields(b) {
  let p = 0;
  const varint = () => {
    let v = 0, m = 1, c;
    do { if (p >= b.length) throw new Error('truncated protobuf'); c = b[p++]; v += (c & 127) * m; m *= 128; } while (c & 128);
    return v;
  };
  while (p < b.length) {
    const tag = varint(), type = tag & 7;
    let v;
    if (type === 0) v = varint();
    else if (type === 1) { v = b.subarray(p, p + 8); p += 8; }
    else if (type === 2) { const n = varint(); v = b.subarray(p, p + n); p += n; }
    else if (type === 5) { v = b.readFloatLE(p); p += 4; }
    else throw new Error('bad protobuf wire type ' + type);
    yield [tag >>> 3, v];
  }
}
const msg = b => { const o = {}; if (b) for (const [k, v] of fields(b)) o[k] = v; return o; };
const str = v => (v ? v.toString('utf8') : '');

// The operator's own trip id inside a timetable trip id, such as VJ1 in 20261228_18:45_gb-dft-bods-south-west_VJ1.
// The feed name in the middle changes now and then, so only its start is relied on.
export const operatorId = id => /_gb-dft-bods[^_]*_(.+)$/.exec(id)?.[1] || null;

export function decodeVehicles(buf, [w, s, e, n]) {
  const out = [];
  for (const [k, ent] of fields(buf)) {
    if (k !== 2) continue;
    const entity = msg(ent), v = msg(entity[4]), pos = msg(v[2]);
    const lat = pos[1], lon = pos[2];
    if (!(lat >= s && lat <= n && lon >= w && lon <= e)) continue;
    const trip = msg(v[1]), veh = msg(v[8]);
    out.push({ id: str(veh[1]) || str(entity[1]), label: str(veh[2]), lat, lon, bearing: pos[3] ?? null,
      time: v[5] || 0, tripId: str(trip[1]), routeId: str(trip[5]), occupancy: v[9] ?? null });
  }
  return out;
}

// A stop's departures also include other stops nearby with the same name, so a bus calling at several of them comes back
// several times. Keep its call at the stop that was asked for, or else its first, and drop repeats close together.
export function oncePerTrip(stopTimes, stopId) {
  const here = s => s.place.stopId === stopId || s.place.parentId === stopId, time = s => Date.parse(s.place.scheduledDeparture);
  const calls = new Map();
  for (const s of [...stopTimes].sort((a, b) => time(a) - time(b))) calls.set(s.tripId, [...(calls.get(s.tripId) || []), s]);
  const keep = new Set();
  for (const all of calls.values()) {
    const at = all.filter(here);
    let last = -Infinity;
    for (const s of at.length ? at : all.slice(0, 1)) if (time(s) - last > 15 * 60e3) { keep.add(s); last = time(s); }
  }
  return stopTimes.filter(s => keep.has(s));
}
