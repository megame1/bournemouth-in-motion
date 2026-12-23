import { london, fromLondon } from './motion.js';

const MIN = 60e3, HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutes = s => +s.slice(0, 2) * 60 + +s.slice(3);
const text = (v, max) => typeof v === 'string' && v.length <= max;

export function cleanAlert(a) {
  const bad = m => { throw Object.assign(new Error(m), { status: 400 }); };
  if (!a || !text(a.stopId, 120) || !a.stopId || !text(a.stopName, 120) || !a.stopName) bad('Choose a stop first.');
  if (!text(a.route ?? '', 60) || !text(a.headsign ?? '', 120)) bad('That route is not valid.');
  if (!HHMM.test(a.from) || !HHMM.test(a.to) || a.from > a.to) bad('The end time must be after the start time.');
  const lead = Number(a.lead);
  if (!Number.isInteger(lead) || lead < 0 || lead > 90) bad('The reminder must be 0 to 90 minutes.');
  const date = a.date || null, days = date ? [] : [...new Set(a.days)].filter(d => Number.isInteger(d) && d >= 0 && d <= 6).sort();
  if (date ? !/^\d{4}-\d\d-\d\d$/.test(date) : !days.length) bad('Choose at least one day.');
  if (!lead && !a.disruptions) bad('Choose a reminder, delay warnings, or both.');
  return { stopId: a.stopId, stopName: a.stopName, station: !!a.station, route: a.route || '', headsign: a.headsign || '', date, days, from: a.from, to: a.to, lead, disruptions: !!a.disruptions };
}

// The time window an alert covers today, or null when it is not due to run today.
export function windowOf(a, now) {
  const { date } = london(now);
  if (a.date ? a.date !== date : !a.days.includes(new Date(date + 'T12:00:00Z').getUTCDay())) return null;
  return { start: fromLondon(date, minutes(a.from)), end: fromLondon(date, minutes(a.to)) + MIN - 1 };
}
export function isActive(a, now) {
  const w = a.enabled !== false && windowOf(a, now);
  return !!w && now >= w.start - Math.max(a.lead, a.disruptions ? 60 : 0) * MIN && now <= w.end + 40 * MIN;
}

export function dueEvents(a, departures, now, fired) {
  const w = windowOf(a, now), out = [];
  if (!w) return out;
  for (const d of departures) {
    if (d.sched < w.start || d.sched > w.end || (a.route && d.route !== a.route) || (a.headsign && d.headsign !== a.headsign)) continue;
    const key = `${a.id}|${d.trip}|`, name = d.mode === 'train' ? `The ${london(d.sched).hhmm} train to ${d.headsign}` : `${d.route} to ${d.headsign}`;
    const late = Math.round((d.expected - d.sched) / MIN), tell = (kind, title, body) => { if (!fired.has(key + kind)) out.push({ key: key + kind, title, body }); };
    if (d.cancelled) { if (d.expected > now - MIN) tell('cancel', `${name} is cancelled`, `From ${a.stopName}.${d.reason ? ' ' + d.reason : ''}`); continue; }
    if (a.disruptions && late >= 5 && d.expected > now) tell('late' + Math.floor(late / 10), `${name} is ${late} min late`, `Now expected ${london(d.expected).hhmm} at ${a.stopName}.${d.reason ? ' ' + d.reason : ''}`);
    if (d.delayed) { if (d.sched < now + 30 * MIN) tell('delayed', `${name} is delayed`, `No new time yet from ${a.stopName}.${d.reason ? ' ' + d.reason : ''}`); continue; }
    const left = Math.round((d.expected - now) / MIN);
    if (a.lead && d.expected - now <= a.lead * MIN && d.expected > now - 30e3)
      tell('soon', left < 1 ? `${name} is due now` : `${name} in ${left} min`, [`${london(d.expected).hhmm} from ${a.stopName}`, d.platform && `platform ${d.platform}`, d.live ? 'live' : 'timetable time', d.busy?.text || (d.usual && !d.usual.guess && d.usual.text.toLowerCase())].filter(Boolean).join(', ') + '.' + (d.usual?.slow ? ` ${d.usual.slow}.` : ''));
  }
  return out;
}

// Alerts live in this browser only. Storage is read afresh each time, so several open tabs agree.
export class AlertStore {
  constructor(storage) { this.storage = storage; this.errors = new Map(); }
  read() {
    try { const j = JSON.parse(this.storage.getItem('alerts')) || {}; return { alerts: j.alerts || [], fired: new Map(j.fired || []) }; }
    catch { return { alerts: [], fired: new Map() }; }
  }
  write({ alerts, fired }) { this.storage.setItem('alerts', JSON.stringify({ alerts, fired: [...fired] })); }
  get alerts() { return this.read().alerts.map(a => ({ ...a, error: this.errors.get(a.id) })); }
  add(a) {
    const clean = cleanAlert(a), s = this.read();
    if (s.alerts.length >= 30) throw new Error('You have 30 alerts already. Delete one first.');
    s.alerts.push({ id: crypto.randomUUID(), enabled: true, ...clean }); this.write(s);
  }
  toggle(id, enabled) { const s = this.read(), a = s.alerts.find(x => x.id === id); if (a) { a.enabled = !!enabled; this.write(s); } }
  remove(id) { const s = this.read(); s.alerts = s.alerts.filter(x => x.id !== id); this.write(s); }

  async check(getDepartures, send, now = Date.now()) {
    const s = this.read(), today = london(now).date, keep = s.alerts.filter(a => !a.date || a.date >= today), n = s.fired.size;
    for (const [k, t] of s.fired) if (now - t > 864e5) s.fired.delete(k);
    if (keep.length !== s.alerts.length || n !== s.fired.size) this.write({ alerts: keep, fired: s.fired });
    await Promise.all(keep.filter(a => isActive(a, now)).map(async a => {
      let list;
      try { list = await getDepartures(a, windowOf(a, now)); this.errors.delete(a.id); } catch (e) { this.errors.set(a.id, e.message); return; }
      const cur = this.read(); // it may have been changed or deleted while we waited
      if (!cur.alerts.some(x => x.id === a.id && x.enabled)) return;
      const due = dueEvents(a, list, now, cur.fired);
      if (!due.length) return;
      for (const e of due) cur.fired.set(e.key, now);
      this.write(cur);
      for (const e of due) send(e);
    }));
  }
}
