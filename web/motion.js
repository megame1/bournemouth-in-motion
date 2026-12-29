// Pure geometry and timing: turns timetable segments into a path a vehicle can be moved along.
export function decodePolyline(s, f = 1e5) {
  const out = []; let i = 0, lat = 0, lon = 0;
  const next = () => { let r = 0, sh = 0, b; do { b = s.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32); return r & 1 ? ~(r >> 1) : r >> 1; };
  while (i < s.length) { lat += next(); lon += next(); out.push([lon / f, lat / f]); }
  return out;
}

// Order a trip's segments. Many buses have several stops in the same minute, so ties are chained stop to stop.
export function orderSegments(segs) {
  const rest = [...segs].sort((a, b) => a.dep - b.dep || a.arr - b.arr), out = [];
  while (rest.length) {
    let n = 1;
    while (n < rest.length && rest[n].dep === rest[0].dep) n++;
    const tie = rest.slice(0, n), last = out.at(-1)?.to[3];
    let i = tie.findIndex(s => s.from[3] === last);
    if (i < 0) i = tie.findIndex(s => !tie.some(o => o !== s && o.to[3] === s.from[3]));
    out.push(rest.splice(Math.max(i, 0), 1)[0]);
  }
  return out;
}

// Shift timetable times by live delays (stop name -> ms). Stops without a report take the nearest earlier one, else the next.
const plainName = n => n.replace(/\s*\(.*?\)/g, '').trim();
export function applyDelays(ordered, delays) {
  const at = ordered.flatMap(s => [delays[plainName(s.from[0])], delays[plainName(s.to[0])]]);
  let last = at.find(d => d !== undefined) ?? 0;
  const full = at.map(d => last = d ?? last);
  return ordered.map((s, i) => ({ ...s, dep: s.dep + full[2 * i], arr: s.arr + full[2 * i + 1] }));
}

export function buildPath(segs, project, delays) {
  const pts = [], cum = [], raw = [];
  let d = 0;
  const ordered = orderSegments(segs);
  for (const s of delays ? applyDelays(ordered, delays) : ordered) {
    const line = decodePolyline(s.poly);
    if (line.length < 2) line.splice(0, line.length, [s.from[2], s.from[1]], [s.to[2], s.to[1]]);
    const d0 = d;
    for (const [i, c] of line.entries()) {
      const p = project(c), q = pts.at(-1);
      const step = q ? Math.hypot(p[0] - q[0], p[1] - q[1]) : 0;
      if (q && step < 0.5) continue;
      d += step; pts.push(p); cum.push(d);
      if (i === 0 && !raw.length) d = 0;
    }
    raw.push([s.dep, raw.length ? d0 : 0], [s.arr, d]);
  }
  // Times are rounded to the minute; keep knots with rising time so speed is spread evenly.
  const knots = [];
  raw.forEach(([t, dist], i) => {
    const k = knots.at(-1);
    if (!k || t > k[0]) knots.push([t, dist]);
    else if (i === raw.length - 1) k[1] = dist;
  });
  return { pts, cum, knots, length: d };
}

export function distanceAt({ knots }, t) {
  if (!knots.length || t < knots[0][0] || t > knots.at(-1)[0]) return null;
  let i = 1;
  while (i < knots.length - 1 && knots[i][0] < t) i++;
  const [t0, d0] = knots[i - 1] || knots[0], [t1, d1] = knots[i] || knots[0];
  return t1 > t0 ? d0 + (d1 - d0) * (t - t0) / (t1 - t0) : d1;
}

// When the timetable has a vehicle at this distance.
export function timeAt({ knots }, d) {
  const i = knots.findIndex(k => k[1] >= d);
  if (i < 0) return knots.at(-1)?.[0] ?? null;
  if (i === 0) return knots[0][0];
  const [t0, d0] = knots[i - 1], [t1, d1] = knots[i];
  return d1 > d0 ? t0 + (t1 - t0) * (d - d0) / (d1 - d0) : t0;
}

// Position and heading (radians, anticlockwise from east) at a distance; runs straight on past either end.
export function pointAt({ pts, cum }, d) {
  if (pts.length < 2) return pts.length ? [...pts[0], 0] : null;
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= d) lo = m; else hi = m; }
  const a = pts[lo], b = pts[hi], f = (d - cum[lo]) / (cum[hi] - cum[lo] || 1);
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, Math.atan2(b[1] - a[1], b[0] - a[0])];
}

// `hint` is the expected distance; it settles routes that use the same road twice.
export function nearestOnPath({ pts, cum }, [x, y], hint = null) {
  let best = { off: Infinity, d: 0 }, bestScore = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1], dx = pts[i][0] - ax, dy = pts[i][1] - ay, L = dx * dx + dy * dy;
    const f = L ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L)) : 0;
    const off = Math.hypot(x - ax - dx * f, y - ay - dy * f);
    const d = cum[i - 1] + f * (cum[i] - cum[i - 1]), score = off + (hint === null ? 0 : Math.abs(d - hint) * .01);
    if (score < bestScore) { bestScore = score; best = { off, d }; }
  }
  return best;
}

const LONDON = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
export function london(t) {
  const p = Object.fromEntries(LONDON.formatToParts(t).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, h: +p.hour, m: +p.minute, s: +p.second, hhmm: `${p.hour}:${p.minute}` };
}
// UK wall-clock time to a timestamp, whatever zone the computer is in.
export function fromLondon(date, minutes) {
  const guess = Date.parse(date + 'T00:00:00Z') + minutes * 60e3, l = london(guess);
  return guess - (Date.parse(`${l.date}T${l.hhmm}:00Z`) - guess);
}

// Picks how sharply to draw the map: full sharpness, unless frames come slowly and fewer pixels really help.
// frame() takes the time of each drawn frame and returns a new pixel ratio when it should change, otherwise null.
const SLOW = 26, FAST = 50, WINDOW = 2000, LOWEST = .6; // below 30, so a browser saving battery at 30 frames a second isn't slow
export class Sharpness {
  constructor(full) { this.full = this.ratio = this.ceiling = full; this.floor = this.lowest = Math.min(LOWEST, full); this.slow = this.fast = this.stuck = 0; this.trial = null; this.pause(3000); }
  // Loading, or coming back to the tab, says nothing about speed.
  pause(ms = 1000) { this.wait = ms; this.start = null; }
  set(ratio, fps) { this.trial = { from: this.ratio, fps }; this.ratio = ratio; this.slow = this.fast = 0; this.pause(500); return ratio; }
  frame(now) {
    if (now - this.last > 5000) this.pause(); // some browsers stop drawing a covered window without saying so
    this.last = now;
    if (this.start === null) { this.start = now + this.wait; this.count = 0; return null; }
    if (now < this.start) return null;
    if (!this.count++) { this.start = now; return null; }
    const took = now - this.start;
    if (took < WINDOW) return null;
    const fps = (this.count - 1) * 1000 / took, { trial } = this;
    this.start = now; this.count = 1;
    // Browsers hold a minimised or covered window to one frame a second, often without saying it's hidden.
    if (fps < 1.5) return null;
    // Lowering didn't help before, but the computer is much freer now, so it may next time.
    if (this.stuck && fps > this.stuck * 1.5) { this.floor = this.lowest; this.stuck = 0; }
    if (trial) {
      this.trial = null;
      const up = this.ratio > trial.from;
      // Fewer pixels didn't help, or more were too many: go back, and don't try that again.
      if (up ? fps < 40 : fps < trial.fps * 1.15) {
        if (up) this.ceiling = trial.from; else { this.floor = trial.from; this.stuck = fps; }
        this.ratio = trial.from; this.slow = this.fast = 0; this.pause(500);
        return this.ratio;
      }
    }
    this.slow = fps < SLOW ? this.slow + 1 : 0;
    this.fast = fps > FAST ? this.fast + 1 : 0;
    if (this.slow >= 2 && this.ratio > this.floor) return this.set(Math.max(this.floor, this.ratio * Math.max(.5, Math.min(.85, Math.sqrt(fps / 35)))), fps);
    if (this.fast >= 5 && this.ratio < this.ceiling) return this.set(Math.min(this.ceiling, this.ratio * 1.25), fps);
    return null;
  }
}
