// What usually happens: local knowledge, delays this app has seen, and busyness people reported in it.
import { london } from './web/motion.js';
import { loadJson, saveJson } from './store.mjs';

// School holidays set by BCP Council, first to last day: bcpcouncil.gov.uk/schools-and-learning/school-term-and-holiday-dates
const HOLIDAYS = [['2026-07-23', '2026-08-31'], ['2026-10-26', '2026-10-30'], ['2026-12-19', '2027-01-03'], ['2027-02-15', '2027-02-19'], ['2027-03-26', '2027-04-11'], ['2027-05-31', '2027-06-04'],
  ['2027-07-22', '2027-08-31'], ['2027-10-25', '2027-10-29'], ['2027-12-18', '2028-01-03'], ['2028-02-14', '2028-02-18'], ['2028-04-01', '2028-04-17'], ['2028-05-29', '2028-06-02'], ['2028-07-22', '2028-08-31']];
// Bank holidays run a Sunday-like service: gov.uk/bank-holidays
const BANK = new Set(['2026-08-31', '2026-12-25', '2026-12-28', '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31', '2027-08-30', '2027-12-27', '2027-12-28', '2028-01-03', '2028-04-14', '2028-04-17', '2028-05-01', '2028-05-29', '2028-08-28']);

// Things local people know. Times are minutes after midnight; `headsign` is matched as part of the destination.
export const KNOWN = [
  { route: '1A', headsign: 'Bournemouth', from: 14 * 60 + 15, to: 15 * 60 + 30, days: ['school'], level: 2, text: 'Usually busy with the school run', slow: 'Traffic from Christchurch usually slows this bus around the school run' },
];

const SLOT = 30, MIN = 60e3, MAX_REPORTS = 5000;
const DAY_TEXT = { school: 'school days', holiday: 'weekdays in school holidays', saturday: 'Saturdays', sunday: 'Sundays and bank holidays' };
const LEVELS = ['quiet', 'fairly busy', 'busy'];

export function dayType(date) {
  const d = new Date(date + 'T12:00:00Z').getUTCDay();
  if (d === 0 || BANK.has(date)) return 'sunday';
  if (d === 6) return 'saturday';
  return HOLIDAYS.some(([a, b]) => date >= a && date <= b) ? 'holiday' : 'school';
}
const moment = t => { const l = london(t), m = l.h * 60 + l.m; return { type: dayType(l.date), m, slot: Math.floor(m / SLOT) }; };

function general(mode, type, m) {
  const between = (a, b) => m >= a * 60 && m < b * 60;
  if (type === 'saturday' || type === 'sunday') return between(11, 17) ? 1 : 0;
  if (between(7.5, 9.25)) return type === 'school' ? 2 : 1;
  if (between(16, 18)) return mode === 'train' ? 2 : 1;
  if (type === 'school' && mode === 'bus' && between(14.5, 16)) return 2;
  return between(9.25, 16) ? 1 : 0;
}

export class Patterns {
  constructor(dir) { this.file = new URL('history.json', dir); this.late = {}; this.reports = []; this.counted = new Set(); this.dirty = false; }
  async load() { const j = await loadJson(this.file, {}); this.late = j.late || {}; this.reports = j.reports || []; return this; }
  async flush() { if (this.dirty) { this.dirty = false; await saveJson(this.file, { late: this.late, reports: this.reports }); } }

  // One sample per trip per half hour, so a bus watched for longer does not count for more.
  recordLate({ trip, route, headsign, late, t }) {
    const { type, slot } = moment(t), once = trip + '|' + slot;
    if (!route || !headsign || this.counted.has(once)) return;
    if (this.counted.size > 20000) this.counted.clear();
    this.counted.add(once);
    const s = this.late[[type, route, headsign, slot].join('|')] ||= { n: 0, sum: 0 };
    s.n++; s.sum += Math.round(late / MIN); this.dirty = true;
  }
  report({ trip, route, headsign, level, t }) {
    const { type, slot } = moment(t);
    this.reports = this.reports.filter(r => r.trip !== trip || r.slot !== slot);
    this.reports.push({ trip, route, headsign, level, type, slot });
    if (this.reports.length > MAX_REPORTS) this.reports.shift();
    this.dirty = true;
  }

  usual({ mode, route, headsign, t }) {
    const { type, m, slot } = moment(t);
    const known = KNOWN.find(k => k.route.toLowerCase() === route.toLowerCase() && headsign.includes(k.headsign) && k.days.includes(type) && m >= k.from && m <= k.to);
    const seen = this.reports.filter(r => r.type === type && r.route === route && r.headsign === headsign && Math.abs(r.slot - slot) <= 1);
    let level, text, basis;
    if (seen.length && !(known && seen.length < 3)) {
      level = Math.round(seen.reduce((s, r) => s + r.level, 0) / seen.length);
      text = `Usually ${LEVELS[level]}`; basis = `${seen.length} report${seen.length > 1 ? 's' : ''} in this app on ${DAY_TEXT[type]}`;
    } else if (known) { level = known.level; text = known.text; basis = 'local knowledge'; }
    else { level = general(mode, type, m); text = `Probably ${LEVELS[level]}`; basis = `what is typical on ${DAY_TEXT[type]}, no reports yet`; }
    let n = 0, sum = 0;
    for (const s of [slot - 1, slot, slot + 1]) { const x = this.late[[type, route, headsign, s].join('|')]; if (x) { n += x.n; sum += x.sum; } }
    const avg = n ? Math.round(sum / n) : 0;
    const slow = n >= 3 && avg >= 4 ? `Usually about ${avg} min late around now` : n >= 6 ? '' : known?.slow || '';
    return { level, text, basis, slow, guess: !seen.length && !known };
  }
}

// The next Tuesday, Wednesday or Thursday that is not Christmas, Boxing Day or New Year's Day.
export function ordinaryDay(date) {
  const d = new Date(date + 'T12:00:00Z');
  do d.setUTCDate(d.getUTCDate() + 1); while (![2, 3, 4].includes(d.getUTCDay()) || /-(12-2[56]|01-01)$/.test(d.toISOString().slice(0, 10)));
  return d.toISOString().slice(0, 10);
}
