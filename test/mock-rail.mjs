// Stand-in for National Rail's service: builds boards from today's timetable, 6 minutes late, with coach loading.
// Try it: node test/mock-rail.mjs   then start the app with NATIONAL_RAIL_URL=http://localhost:4199 and NATIONAL_RAIL_KEY=mock-key-for-testing
import http from 'node:http';
import { STATIONS, plain } from '../rail.mjs';
import { london } from '../public/motion.js';
const H = { headers: { 'User-Agent': 'bournemouth-live-3d/1.0 (test)' } }, IDS = { BMH: 'BOMO', POO: 'POOLE', CHR: 'CHRISTC' };
http.createServer(async (req, res) => {
  const crs = req.url.match(/\/(\w{3})\?/)?.[1];
  if (req.headers['x-apikey'] !== 'mock-key-for-testing') return res.writeHead(401).end('{}');
  let trainServices = [];
  if (Object.values(STATIONS).includes(crs) && IDS[crs]) {
    const q = new URLSearchParams({ stopId: 'gb-national-rail_910G' + IDS[crs], n: 10, time: new Date().toISOString() });
    const j = await (await fetch('https://api.transitous.org/api/v5/stoptimes?' + q, H)).json();
    trainServices = await Promise.all((j.stopTimes || []).filter(s => s.place.scheduledDeparture).map(async (s, i) => {
      const at = t => london(Date.parse(t)).hhmm, late = t => london(Date.parse(t) + 6 * 60e3).hhmm, leg = (await (await fetch('https://api.transitous.org/api/v5/trip?tripId=' + encodeURIComponent(s.tripId), H)).json()).legs[0];
      const all = [leg.from, ...leg.intermediateStops, leg.to], here = all.findIndex(x => x.name === s.place.name);
      return { std: at(s.place.scheduledDeparture), etd: i === 2 ? 'Cancelled' : late(s.place.scheduledDeparture), isCancelled: i === 2, delayReason: 'This train has been delayed by a late running train', platform: '9',
        destination: [{ locationName: plain(leg.to.name) }], subsequentCallingPoints: [{ callingPoint: all.slice(here + 1).filter(c => c.scheduledArrival).map(c => ({ locationName: plain(c.name), st: at(c.scheduledArrival), et: late(c.scheduledArrival) })) }],
        formation: { coaches: [30, 55, 80, 95, 60].map((loading, n) => ({ number: String(n + 1), coachClass: n ? 'Standard' : 'First', loadingSpecified: true, loading })) } };
    }));
  }
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ trainServices, nrccMessages: [{ Value: 'Test message <a href="x">details</a>.' }] }));
}).listen(4199, '127.0.0.1');
