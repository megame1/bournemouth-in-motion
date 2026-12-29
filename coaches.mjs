// National coaches send their position but not which service they are, so the map would show each one twice:
// once live without a route, once from the timetable. This works out which service a coach is on,
// and says nothing unless exactly one fits.
import { distanceAt, nearestOnPath, pointAt, timeAt } from './web/motion.js';

const MIN = 60e3, EARLY = 10 * MIN, LATE = 30 * MIN;
const turned = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));

// How late this vehicle would be on this service, or null when it can't be on it.
export function fit(path, [x, y], bearing, at) {
  if (!path.knots.length) return null;
  const { off, d } = nearestOnPath(path, [x, y], distanceAt(path, at)), start = path.knots[0][0];
  if (off > 80) return null;
  if (d < 150 && at < start) return start - at < 20 * MIN ? 0 : null; // waiting to leave, facing any way
  if (d >= 150 && bearing > 0 && turned(pointAt(path, d)[2], (90 - bearing) * Math.PI / 180) > Math.PI / 3) return null;
  const late = at - timeAt(path, d);
  return late > -EARLY && late < LATE ? late : null;
}

export class CoachMatcher {
  seen = new Map(); // vehicle id -> { trip, times, at }

  // vehicles: [{ id, pos, bearing, time }], services: Map(trip id -> path). Returns Map(vehicle id -> { trip, late }).
  match(vehicles, services) {
    const out = new Map(), taken = new Map();
    for (const v of vehicles) {
      const at = v.time * 1e3, fits = new Map();
      for (const [trip, path] of services) { const late = fit(path, v.pos, v.bearing, at); if (late !== null) fits.set(trip, late); }
      const old = this.seen.get(v.id);
      // A rival service resets the count, but doesn't undo a match already made.
      const keep = old?.times >= 2 && fits.has(old.trip), trip = keep ? old.trip : fits.size === 1 ? [...fits.keys()][0] : null;
      if (!trip) { this.seen.delete(v.id); continue; }
      const same = old?.trip === trip, times = same ? old.times + (old.at !== at) : 1;
      this.seen.set(v.id, { trip, times, at });
      if (times >= 2) { out.set(v.id, { trip, late: Math.round(fits.get(trip)) }); taken.set(trip, (taken.get(trip) || 0) + 1); }
    }
    for (const [id, { trip }] of out) if (taken.get(trip) > 1) out.delete(id);
    const now = new Set(vehicles.map(v => v.id));
    for (const id of this.seen.keys()) if (!now.has(id)) this.seen.delete(id);
    return out;
  }
}
