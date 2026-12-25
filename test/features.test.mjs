import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { delayMs, parseService, matchTrips, matchService } from '../rail.mjs';
import { cleanAlert, dueEvents, isActive, AlertStore } from '../web/alerts.js';
import { Patterns, dayType, ordinaryDay } from '../patterns.mjs';
import { applyDelays, timeAt, nearestOnPath } from '../web/motion.js';

const MIN = 60e3, T = Date.parse('2026-12-23T08:00:00Z'); // a Wednesday

test('National Rail times: on time, late, early, past midnight, no estimate', () => {
  assert.equal(delayMs('08:10', 'On time'), 0);
  assert.equal(delayMs('08:10', '08:16'), 6 * MIN);
  assert.equal(delayMs('08:10', '08:09'), -MIN);
  assert.equal(delayMs('23:58', '00:04'), 6 * MIN);
  assert.equal(delayMs('08:10', 'Delayed'), null);
  assert.equal(delayMs('08:10', '08:16', '08:18'), 8 * MIN);
});
const service = over => ({ std: '08:10', etd: '08:16', platform: '2', destination: [{ locationName: 'London Waterloo' }], subsequentCallingPoints: [{ callingPoint: [{ locationName: 'Pokesdown', st: '08:14', et: '08:21' }] }], ...over });
test('coach loading becomes a busyness level, and missing loading stays unknown', () => {
  const s = parseService(service({ formation: { coaches: [{ number: 'A', coachClass: 'Standard', loadingSpecified: true, loading: 90 }, { number: 'B', loadingSpecified: true, loading: 70 }] } }));
  assert.equal(s.busy.level, 2); assert.equal(s.busy.text, 'About 80% full');
  assert.equal(parseService(service({ formation: { coaches: [{ number: 'A', loadingSpecified: false, loading: 0 }] } })).busy, null);
  assert.equal(parseService(service()).busy, null);
});
const seg = { id: 't1', mode: 'train', from: ['Bournemouth'], to: ['Pokesdown'], dep: T + 10 * MIN, arr: T + 14 * MIN };
test('live service is matched by time and next stop, not the opposite direction', () => {
  const state = new Map();
  matchTrips(new Map([['BMH', [parseService(service())]]]), [seg, { ...seg, id: 't2', to: ['Branksome'] }], state, T);
  assert.deepEqual([...state.keys()], ['t1']);
  assert.deepEqual(state.get('t1').delays, { Bournemouth: 6 * MIN, Pokesdown: 7 * MIN });
  assert.equal(matchService([parseService(service())], T + 10 * MIN, 'London Waterloo').platform, '2');
  assert.equal(matchService([parseService(service())], T + 10 * MIN, 'Weymouth'), null);
});
test('a train delayed without an estimate is held at its station', () => {
  const state = new Map(), boards = new Map([['BMH', [parseService(service({ etd: 'Delayed' }))]]]);
  matchTrips(boards, [seg], state, T + 20 * MIN);
  assert.equal(state.get('t1').delays.Bournemouth, 11 * MIN);
});
test('delays shift the timetable and carry to unreported stops', () => {
  const s = (a, b, dep, arr) => ({ from: [a], to: [b], dep, arr });
  assert.deepEqual(applyDelays([s('A', 'B (X)', 0, 10), s('B (X)', 'C', 12, 20)], { B: 5 }).map(x => [x.dep, x.arr]), [[5, 15], [17, 25]]);
});
test('time at distance, and choosing the right pass of a repeated road', () => {
  assert.equal(timeAt({ knots: [[0, 0], [10, 100]] }, 40), 4);
  const loop = { pts: [[0, 0], [100, 0], [0, 0]], cum: [0, 100, 200] };
  assert.equal(nearestOnPath(loop, [20, 0], 170).d, 180);
  assert.equal(nearestOnPath(loop, [20, 0], 30).d, 20);
});

const base = { stopId: 's', stopName: 'Bournemouth', from: '08:00', to: '08:30', days: [1, 2, 3, 4, 5], lead: 10, disruptions: true };
const dep = over => ({ trip: 'x', mode: 'train', route: 'SWR', headsign: 'London Waterloo', sched: T + 20 * MIN, expected: T + 20 * MIN, live: true, cancelled: false, platform: '2', reason: '', ...over });
const alert = { id: 'a', enabled: true, ...cleanAlert(base) };
test('alert fires once at the lead time, using the live time', () => {
  assert.equal(dueEvents(alert, [dep()], T + 9 * MIN, new Map()).length, 0);
  const [e] = dueEvents(alert, [dep()], T + 10 * MIN, new Map());
  assert.match(e.title, /08:20 train to London Waterloo in 10 min/);
  assert.equal(dueEvents(alert, [dep()], T + 11 * MIN, new Map([[e.key, 1]])).length, 0);
  assert.match(dueEvents(alert, [dep({ expected: T + 32 * MIN })], T + 10 * MIN, new Map())[0].title, /12 min late/);
});
test('cancellation, delay without estimate, wrong route, wrong time, wrong day', () => {
  assert.match(dueEvents(alert, [dep({ cancelled: true })], T, new Map())[0].title, /cancelled/);
  assert.match(dueEvents(alert, [dep({ delayed: true })], T + 15 * MIN, new Map())[0].title, /delayed/);
  assert.equal(dueEvents({ ...alert, route: 'm1' }, [dep()], T + 15 * MIN, new Map()).length, 0);
  assert.equal(dueEvents(alert, [dep({ sched: T + 40 * MIN, expected: T + 40 * MIN })], T + 35 * MIN, new Map()).length, 0);
  assert.equal(isActive({ ...alert, days: [0, 6] }, T), false);
  assert.equal(isActive(alert, T), true);
  assert.equal(isActive({ ...alert, enabled: false }, T), false);
});
test('invalid alerts are refused', () => {
  for (const bad of [{ days: [] }, { from: '9:00' }, { from: '09:00', to: '08:00' }, { lead: 500 }, { stopId: '' }, { lead: 0, disruptions: false }]) assert.throws(() => cleanAlert({ ...base, ...bad }), { status: 400 });
});
const memory = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };
test('alerts survive a reload, do not repeat, and finished one-off alerts are removed', async () => {
  const storage = memory(), a = new AlertStore(storage), sent = [], send = e => sent.push(e);
  a.add(base); a.add({ ...base, days: [], date: '2026-12-22' });
  await a.check(async () => [dep()], send, T + 12 * MIN);
  const b = new AlertStore(storage);
  assert.equal(b.alerts.length, 1);
  await b.check(async () => [dep()], send, T + 13 * MIN);
  assert.equal(sent.length, 1);
});
test('an alert deleted while its check is running stays deleted and silent; a failed check is reported', async () => {
  const a = new AlertStore(memory()), sent = [];
  a.add(base);
  await a.check(async () => { throw new Error('down'); }, e => sent.push(e), T + 12 * MIN);
  assert.equal(a.alerts[0].error, 'down');
  await a.check(async () => { a.remove(a.alerts[0].id); return [dep()]; }, e => sent.push(e), T + 12 * MIN);
  assert.deepEqual([a.alerts.length, sent.length], [0, 0]);
});

test('school calendar', () => {
  assert.deepEqual(['2026-12-23', '2027-01-05', '2027-01-09', '2027-01-10', '2027-05-03', '2027-02-17'].map(dayType), ['holiday', 'school', 'saturday', 'sunday', 'sunday', 'holiday']);
});
test('1A towards Bournemouth is busy and slow at the school run, only on school days and only that way', async () => {
  const p = new Patterns(pathToFileURL(tmpdir() + '/')), ask = (iso, headsign = 'Bournemouth') => p.usual({ mode: 'bus', route: '1A', headsign, t: Date.parse(iso) });
  const u = ask('2027-01-05T14:30:00Z');
  assert.equal(u.level, 2); assert.equal(u.basis, 'local knowledge'); assert.match(u.slow, /Christchurch/);
  assert.equal(ask('2026-12-23T14:30:00Z').slow, '');
  assert.equal(ask('2027-01-05T14:30:00Z', 'Somerford').slow, '');
  assert.equal(ask('2027-01-05T11:00:00Z').guess, true);
});
test('learned delays need several trips, count each trip once, and override local knowledge', () => {
  const p = new Patterns(pathToFileURL(tmpdir() + '/')), t = Date.parse('2027-01-05T14:30:00Z'), rec = (trip, m) => p.recordLate({ trip, route: '1A', headsign: 'Bournemouth', late: m * MIN, t });
  const ask = () => p.usual({ mode: 'bus', route: '1A', headsign: 'Bournemouth', t }).slow;
  rec('a', 8); rec('a', 8); rec('a', 8); assert.match(ask(), /Christchurch/);
  rec('b', 12); rec('c', 10); assert.match(ask(), /about 10 min late/);
});
test('reports made in the app set the usual busyness; one report per trip', () => {
  const p = new Patterns(pathToFileURL(tmpdir() + '/')), t = Date.parse('2027-01-05T11:00:00Z');
  p.report({ trip: 'a', route: 'm1', headsign: 'Poole', level: 0, t }); p.report({ trip: 'a', route: 'm1', headsign: 'Poole', level: 2, t });
  const u = p.usual({ mode: 'bus', route: 'm1', headsign: 'Poole', t });
  assert.equal(u.text, 'Usually busy'); assert.match(u.basis, /^1 report /);
});

test('the ordinary weekday used on quiet days skips weekends and Christmas', () => {
  assert.equal(ordinaryDay('2026-12-25'), '2026-12-29');
  assert.equal(ordinaryDay('2024-12-24'), '2024-12-31'); // 25 and 26 December fell midweek
  assert.equal(ordinaryDay('2024-12-31'), '2025-01-02');
});
