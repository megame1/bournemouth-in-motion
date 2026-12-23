// National Rail live departure boards (Rail Data Marketplace), matched to timetable trips.
import { london } from './public/motion.js';

export const STATIONS = { 'Wareham': 'WRM', 'Holton Heath': 'HOL', 'Hamworthy': 'HAM', 'Poole': 'POO', 'Parkstone': 'PKS', 'Branksome': 'BSM',
  'Bournemouth': 'BMH', 'Pokesdown': 'POK', 'Christchurch': 'CHR', 'Hinton Admiral': 'HNA', 'New Milton': 'NWM' };
const DEFAULT_URL = 'https://api1.raildata.org.uk/1010-live-departure-board-dep1_2/LDBWS/api/20220120';

export const plain = name => name.replace(/\s*\(.*?\)/g, '').trim();
export const crsOf = name => STATIONS[plain(name)] || null;
const mins = s => { const m = /^(\d\d):(\d\d)/.exec(s || ''); return m ? m[1] * 60 + +m[2] : null; };

// Difference between scheduled and estimated clock times in ms; null when there is no usable estimate.
export function delayMs(sched, est, actual) {
  const a = mins(sched), t = actual && actual !== 'On time' ? actual : est;
  if (a === null || !t) return null;
  if (t === 'On time') return 0;
  const b = mins(t);
  return b === null ? null : (((b - a + 720) % 1440 + 1440) % 1440 - 720) * 60e3;
}

export function parseFormation(f) {
  if (!f) return null;
  const coaches = (f.coaches || []).map(c => ({ number: String(c.number ?? ''), first: c.coachClass === 'First',
    loading: c.loadingSpecified === false || c.loading == null ? null : Number(c.loading) }));
  const known = coaches.filter(c => c.loading !== null), text = f.loadingCategory?.value || '';
  if (!known.length && !text) return null;
  const avg = known.length ? Math.round(known.reduce((s, c) => s + c.loading, 0) / known.length) : null;
  return { level: avg === null ? null : avg < 40 ? 0 : avg < 75 ? 1 : 2, text: text || `About ${avg}% full`, coaches: known.length ? coaches : [] };
}

export function parseService(s) {
  const calls = (s.subsequentCallingPoints || []).flatMap(g => g.callingPoint || []).map(c =>
    ({ name: plain(c.locationName), delay: delayMs(c.st, c.et, c.at), cancelled: !!c.isCancelled }));
  return { std: s.std, delay: delayMs(s.std, s.etd), unknown: s.etd === 'Delayed', cancelled: !!s.isCancelled || s.etd === 'Cancelled',
    reason: s.cancelReason || s.delayReason || '', platform: s.platform || '', to: (s.destination || []).map(d => plain(d.locationName)), calls, busy: parseFormation(s.formation) };
}

export async function fetchBoard(crs, key) {
  const base = process.env.NATIONAL_RAIL_URL || DEFAULT_URL;
  const r = await fetch(`${base}/GetDepBoardWithDetails/${crs}?numRows=10&timeWindow=120`, { headers: { 'x-apikey': key }, signal: AbortSignal.timeout(15e3) })
    .catch(() => { throw new Error('National Rail could not be reached'); });
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error('National Rail rejected the key'), { badKey: true });
  if (!r.ok) throw new Error('National Rail answered ' + r.status);
  const j = await r.json();
  return { services: (j.trainServices || []).map(parseService), messages: (j.nrccMessages || []).map(m => String(m.Value || m.value || '').replace(/<[^>]*>/g, '').trim()).filter(Boolean) };
}

export const matchService = (services, time, headsign) => {
  const same = services.filter(s => s.std === london(time).hhmm), to = plain(headsign || '');
  return same.find(s => s.to.includes(to)) || null;
};

// boards: Map crs -> services. Updates `state` (trip id -> live info) and keeps what is known about stops already passed.
export function matchTrips(boards, segments, state, now) {
  for (const seg of segments) {
    if (seg.mode !== 'train') continue;
    const services = boards.get(crsOf(seg.from[0]));
    if (!services || seg.dep < now - 3 * 3600e3) continue;
    const hhmm = london(seg.dep).hhmm, next = plain(seg.to[0]);
    const s = services.find(x => x.std === hhmm && x.calls[0]?.name === next);
    if (!s) continue;
    const old = state.get(seg.id), t = old || { delays: {}, dep: Infinity };
    // With no estimate, hold the train back until it is reported to have left.
    const delay = s.delay ?? (s.unknown ? Math.max(t.delays[plain(seg.from[0])] || 0, now - seg.dep + 60e3) : null);
    if (delay !== null) t.delays[plain(seg.from[0])] = delay;
    for (const c of s.calls) if (c.delay !== null) t.delays[c.name] = c.delay;
    // Headline details come from the first station the train has yet to leave.
    if (t.seen !== now || seg.dep < t.dep) Object.assign(t, { seen: now, dep: seg.dep, late: delay, unknown: s.unknown, cancelled: s.cancelled, reason: s.reason, busy: s.busy });
    state.set(seg.id, t);
  }
  for (const [id, t] of state) if (now - t.seen > 45 * 60e3) state.delete(id);
}
