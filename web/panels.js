// Stops, journeys, alerts and live-train settings: everything in the side panel's tabs.
import { london, fromLondon, decodePolyline } from './motion.js';
import { AlertStore } from './alerts.js';

export const $ = id => document.getElementById(id);
export const el = (tag, props = {}, ...kids) => { const { style, ...p } = props, e = Object.assign(document.createElement(tag), p); if (style) for (const k in style) e.style.setProperty(k, style[k]); e.append(...kids.filter(k => k != null)); return e; };
export async function api(path, body) {
  const r = await fetch(path, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => { throw new Error('Please check your connection.'); }), j = await r.json();
  if (!r.ok) throw new Error(j.error);
  return j;
}
// Some browsers block site storage. Then saved stops and alerts last until the page is closed.
export const storage = (() => {
  try { localStorage.getItem('alerts'); return localStorage; }
  catch { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); } }; }
})();
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], WEEK = [1, 2, 3, 4, 5, 6, 0];
export const LEVEL = ['quiet', 'filling', 'packed'];
const mins = ms => Math.round(ms / 60e3);

export const lateText = ms => { const m = mins(ms); return m >= 1 ? `${m} min late` : m <= -1 ? `${-m} min early` : 'on time'; };
export function busyBadge(busy, usual) {
  if (busy) return [el('span', { className: 'busy ' + (LEVEL[busy.level] || 'unknown'), textContent: busy.text })];
  if (!usual) return [];
  return [el('span', { className: `busy ${usual.guess ? 'guess' : LEVEL[usual.level]}`, textContent: usual.text }), usual.slow ? el('small', { className: 'warn', textContent: usual.slow + '.' }) : null].filter(Boolean);
}

// The timetable service renamed its bus stops in December 2026, and no longer knows the names saved before then.
for (const k of ['savedStops', 'alerts']) {
  const old = storage.getItem(k);
  if (old?.includes('"gb-dft-bods_')) try { storage.setItem(k, old.replaceAll('"gb-dft-bods_', '"gb-dft-bods-south-west_')); } catch { /* storage full: keep the old names */ }
}

export function initPanels(ctx) { // ctx: { map, colours, getTime, isLive }
  let stops = [], board = null, boardTimer, tab = 'map';
  const store = new AlertStore(storage);
  const saved = JSON.parse(storage.getItem('savedStops') || '[]');

  // ---------- tabs ----------
  const tabs = [...document.querySelectorAll('#tabs button')];
  function show(name) {
    tab = name;
    for (const b of tabs) { const on = b.dataset.tab === name; b.setAttribute('aria-selected', on); b.tabIndex = on ? 0 : -1; $('tab-' + b.dataset.tab).hidden = !on; }
    if (name === 'alerts') drawAlerts();
  }
  // On phones the panel is a sheet above the tab bar: tap a tab to open it, tap it again to hide it.
  const fold = on => { $('panel').classList.toggle('folded', on); if (!on) ctx.onOpen(); };
  $('fold').onclick = () => fold(true);
  $('tabs').onclick = e => {
    const name = e.target.dataset.tab;
    if (!name) return;
    const again = name === tab && !$('panel').classList.contains('folded') && $('card').hidden;
    show(name); fold(again);
  };
  $('tabs').onkeydown = e => {
    const i = tabs.indexOf(e.target), j = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : null;
    if (j !== null) { const b = tabs[(j + tabs.length) % tabs.length]; show(b.dataset.tab); b.focus(); }
  };

  // ---------- search ----------
  function searchBox(input, list, onPick) {
    let timer, turn = 0;
    const draw = (items, note) => list.replaceChildren(...items.map(p => el('button', { type: 'button', onclick: () => { list.replaceChildren(); turn++; onPick(p); } },
      p.name, el('small', { textContent: p.mode === 'train' ? 'Train station' : p.id ? 'Stop' : p.area || 'Place' }))), ...(note ? [el('p', { textContent: note })] : []));
    input.oninput = () => {
      clearTimeout(timer);
      const q = input.value.trim().toLowerCase(), mine = ++turn;
      if (q.length < 2) return list.replaceChildren();
      const local = [], names = new Set();
      for (const s of [...stops].sort((a, b) => (b.mode === 'train') - (a.mode === 'train') || b.name.toLowerCase().startsWith(q) - a.name.toLowerCase().startsWith(q))) {
        const k = s.mode === 'train' ? 'train' + s.name : s.name;
        if (s.name.toLowerCase().includes(q) && !names.has(k)) { names.add(k); local.push(s); }
        if (local.length === 5) break;
      }
      draw(local);
      timer = setTimeout(async () => {
        try {
          const far = (await api('/api/search?q=' + encodeURIComponent(q))).filter(p => !names.has(p.name));
          if (mine === turn) draw([...local, ...far].slice(0, 9), local.length || far.length ? '' : 'Nothing found around Bournemouth.');
        } catch { if (mine === turn) draw(local, 'Place search is unavailable right now.'); }
      }, 300);
    };
  }
  searchBox($('stopSearch'), $('stopResults'), p => {
    $('stopSearch').value = '';
    ctx.map.flyTo({ center: [p.lon, p.lat], zoom: 16.2 });
    if (p.id) openStop(p); else $('stopResults').replaceChildren(el('p', { textContent: `Showing ${p.name}. Click a stop on the map for departures.` }));
  });

  // ---------- departure board ----------
  const isSaved = id => saved.some(s => s.id === id);
  function drawSaved() {
    $('saved').replaceChildren(...saved.map(s => el('button', { type: 'button', textContent: s.name + (s.mode === 'train' ? ' station' : ''), onclick: () => { ctx.map.flyTo({ center: [s.lon, s.lat], zoom: 16.2 }); openStop(s); } })));
    $('savedHint').hidden = saved.length > 0 || !!board;
  }
  function openStop(s) {
    board = { stop: s, rows: null }; show('stops'); fold(false); $('board').hidden = false;
    $('boardName').textContent = s.name + (s.mode === 'train' && !/station/i.test(s.name) ? ' station' : ''); $('boardRows').replaceChildren(el('li', { textContent: 'Loading departures…' }));
    drawStar(); drawSaved(); refreshBoard();
  }
  function drawStar() { const on = isSaved(board.stop.id); $('saveStop').textContent = on ? 'Saved' : 'Save stop'; $('saveStop').setAttribute('aria-pressed', on); }
  $('saveStop').onclick = () => {
    const i = saved.findIndex(s => s.id === board.stop.id);
    if (i >= 0) saved.splice(i, 1); else { const { id, name, lat, lon, mode } = board.stop; saved.push({ id, name, lat, lon, mode }); }
    storage.setItem('savedStops', JSON.stringify(saved)); drawStar(); drawSaved();
  };
  $('closeBoard').onclick = () => { board = null; clearTimeout(boardTimer); $('board').hidden = true; drawSaved(); };
  async function refreshBoard() {
    clearTimeout(boardTimer);
    const b = board;
    if (!b) return;
    try {
      const rows = await api('/api/departures?stop=' + encodeURIComponent(b.stop.id) + (ctx.isLive() ? '' : '&t=' + Math.round(ctx.getTime())));
      if (board !== b) return;
      b.rows = rows;
      $('boardRows').replaceChildren(...(rows.length ? rows.slice(0, 14).map(d => departureRow(d, b.stop)) : [el('li', { textContent: 'No departures coming up.' })]));
    } catch (e) { if (board === b) $('boardRows').replaceChildren(el('li', { textContent: 'Departures unavailable, retrying. ' + e.message })); }
    if (board === b) boardTimer = setTimeout(refreshBoard, 30e3);
  }
  // Say which day when it is not the one on the clock.
  const dayName = t => { const { date } = london(t); return date === london(ctx.getTime()).date ? '' : DAYS[new Date(date + 'T12:00:00Z').getUTCDay()] + ' '; };
  function departureRow(d, stop) {
    const left = mins(d.expected - ctx.getTime()), late = mins(d.expected - d.sched);
    const status = d.cancelled ? 'Cancelled' : d.delayed ? 'Delayed' : late >= 1 ? `Expected ${london(d.expected).hhmm}` : d.live ? 'On time' : 'Scheduled';
    const bell = ctx.isLive() && !d.cancelled ? el('button', { type: 'button', textContent: 'Remind', title: `Remind me before the ${london(d.sched).hhmm}`, onclick: () => remind(d, stop, bell) }) : null;
    return el('li', { className: d.cancelled ? 'off' : '' },
      el('span', { className: 'chip', textContent: d.route || 'Bus', style: { '--c': ctx.colours[d.mode] } }),
      el('span', { className: 'to', textContent: d.headsign }), el('small', { className: d.cancelled || d.delayed || late >= 5 ? 'warn' : d.live ? 'good' : '', textContent: [status, d.platform && 'platform ' + d.platform, !d.cancelled && (d.busy?.text || (d.usual && !d.usual.guess && d.usual.text.toLowerCase())), !d.cancelled && d.usual?.slow && 'often slow at this time', d.reason].filter(Boolean).join(' · ') }),
      el('b', { textContent: d.cancelled ? '' : left < 1 ? 'Due' : left < 60 ? left + ' min' : dayName(d.expected) + london(d.expected).hhmm }), bell);
  }
  function remind(d, stop, button) {
    const t = london(d.sched), left = mins(d.expected - Date.now()), lead = Math.max(1, Math.min(10, left - 1));
    try {
      store.add({ stopId: stop.id, stopName: stop.name, station: d.mode === 'train', route: d.route, headsign: d.headsign, date: t.date, from: t.hhmm, to: t.hhmm, lead, disruptions: true });
      button.textContent = 'Set'; button.disabled = true; checkAlerts();
      toast('Reminder set', `You'll be told ${lead} min before the ${t.hhmm}, and if it is late or cancelled. Keep this page open.`);
    } catch (e) { toast('Reminder not set', e.message); }
  }
  $('boardAlert').onclick = () => alertForm(board.stop, board.rows || []);

  // ---------- journeys ----------
  const ends = { from: null, to: null };
  for (const k of ['from', 'to']) {
    searchBox($('j-' + k), $('j-' + k + '-list'), p => { ends[k] = p; $('j-' + k).value = p.name; });
    $('j-' + k).addEventListener('input', () => { ends[k] = null; });
  }
  $('swap').onclick = () => { [ends.from, ends.to] = [ends.to, ends.from]; [$('j-from').value, $('j-to').value] = [$('j-to').value, $('j-from').value]; };
  $('j-when').onchange = () => { $('j-time').hidden = $('j-when').value === 'now'; if (!$('j-time').value) $('j-time').value = london(ctx.getTime()).hhmm; };
  $('journey').onsubmit = async e => {
    e.preventDefault();
    const out = $('j-out'), when = $('j-when').value;
    if (!ends.from || !ends.to) return out.replaceChildren(el('p', { className: 'warn', textContent: `Pick ${ends.from ? 'where you are going' : 'a starting point'} from the list.` }));
    let t = ctx.getTime();
    if (when !== 'now') { const [h, m] = $('j-time').value.split(':'); if (m === undefined) return out.replaceChildren(el('p', { className: 'warn', textContent: 'Enter a time.' })); t = fromLondon(london(t).date, h * 60 + +m); }
    out.replaceChildren(el('p', { textContent: 'Finding journeys…' }));
    try {
      const p = await api('/api/plan?' + new URLSearchParams({ from: `${ends.from.lat},${ends.from.lon}`, to: `${ends.to.lat},${ends.to.lon}`, t: Math.round(t), arrive: when === 'arrive' ? 1 : 0 }));
      out.replaceChildren(...(p.length ? p.map(journeyRow) : [el('p', { textContent: 'No journeys found. Try another time.' })]));
      if (p.length) drawJourney(p[0], out.firstChild);
    } catch (err) { out.replaceChildren(el('p', { className: 'warn', textContent: 'Journeys unavailable. ' + err.message })); }
  };
  function journeyRow(j) {
    const rides = j.legs.filter(l => l.mode !== 'walk'), first = rides[0], walk = first ? mins(first.start - j.start) : 0;
    const box = el('div', { className: 'journey' });
    const open = el('button', { type: 'button', className: 'plain', onclick: () => drawJourney(j, box) }, el('b', { textContent: `${london(j.start).hhmm} to ${london(j.end).hhmm}` }), ` ${mins(j.end - j.start)} min`,
      el('span', { className: 'legs' }, ...(rides.length ? rides.map(l => el('span', { className: 'chip', textContent: l.route || l.mode, style: { '--c': ctx.colours[l.mode] || '#52656d' } })) : ['Walk all the way'])));
    box.append(open, el('ol', {}, ...j.legs.map(l => el('li', { textContent: l.mode === 'walk' ? `Walk ${Math.max(1, mins(l.end - l.start))} min${l.to.name === 'END' ? '' : ' to ' + l.to.name}` : `${london(l.start).hhmm} ${l.route} from ${l.from.name} to ${l.to.name}, arrives ${london(l.end).hhmm}` }))));
    if (first?.from.id && j.start > Date.now() + 60e3) {
      const b = el('button', { type: 'button', textContent: 'Remind me to leave', onclick: () => {
        const d = london(first.start);
        try {
          store.add({ stopId: first.from.id, stopName: first.from.name, station: first.mode === 'train', route: first.route, date: d.date, from: d.hhmm, to: d.hhmm, lead: Math.min(90, walk + 5), disruptions: true });
          b.textContent = 'Reminder set'; b.disabled = true; checkAlerts();
        } catch (e) { toast('Reminder not set', e.message); }
      } });
      box.append(b);
    }
    return box;
  }
  function drawJourney(j, box) {
    for (const b of $('j-out').children) b.classList.toggle('open', b === box);
    const features = j.legs.map(l => ({ type: 'Feature', properties: { mode: l.mode }, geometry: { type: 'LineString', coordinates: decodePolyline(l.poly, 10 ** l.precision) } })).filter(f => f.geometry.coordinates.length > 1);
    ctx.map.getSource('tm-journey')?.setData({ type: 'FeatureCollection', features });
    const all = features.flatMap(f => f.geometry.coordinates), xs = all.map(c => c[0]), ys = all.map(c => c[1]);
    if (all.length) ctx.map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: innerWidth > 760 ? { left: 360, right: 80, top: 80, bottom: 120 } : { left: 30, right: 30, top: 90, bottom: innerHeight * .52 }, pitch: 45 });
    $('j-clear').hidden = false;
  }
  $('j-clear').onclick = () => { ctx.map.getSource('tm-journey')?.setData({ type: 'FeatureCollection', features: [] }); $('j-out').replaceChildren(); $('j-clear').hidden = true; };

  // ---------- alerts ----------
  function describeAlert(a) {
    const days = a.date ? new Date(a.date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }) : a.days.length === 7 ? 'Every day' : a.days.join() === '1,2,3,4,5' ? 'Weekdays' : WEEK.filter(d => a.days.includes(d)).map(d => DAYS[d]).join(', ');
    return [`${days}, ${a.from === a.to ? a.from : a.from + ' to ' + a.to}`, a.lead && `${a.lead} min before`, a.disruptions && 'delays and cancellations'].filter(Boolean).join(' · ');
  }
  function drawAlerts() {
    const alerts = store.alerts;
    $('allowNotify').hidden = !canNotify || Notification.permission !== 'default';
    $('noAlerts').hidden = alerts.length > 0;
    $('alertList').replaceChildren(...alerts.map(a => {
      const name = `${a.route || 'Any service'}${a.headsign ? ' to ' + a.headsign : ''} from ${a.stopName}`;
      return el('div', { className: 'alert' }, el('label', { className: 'row' }, el('input', { type: 'checkbox', checked: a.enabled, onchange: e => { store.toggle(a.id, e.target.checked); drawAlerts(); } }), el('span', {}, name, el('small', { textContent: describeAlert(a) }), a.error ? el('small', { className: 'warn', textContent: 'Couldn’t check this just now. Trying again.' }) : null)),
        el('button', { type: 'button', textContent: 'Delete', onclick: () => { store.remove(a.id); drawAlerts(); } }));
    }));
  }
  let formStop = null;
  $('a-days').append(...WEEK.map(d => el('label', {}, el('input', { type: 'checkbox', value: d, checked: d > 0 && d < 6 }), DAYS[d])));
  searchBox($('a-stop'), $('a-stop-list'), async p => {
    if (!p.id) { $('a-error').textContent = 'Pick a stop or station, not a place.'; return; }
    $('a-stop').value = p.name; setFormStop(p, []);
    try { setFormStop(p, await api('/api/departures?stop=' + encodeURIComponent(p.id) + '&t=' + fromLondon(london(Date.now()).date, 510))); } catch { /* "Any" still works */ }
  });
  $('a-stop').addEventListener('input', () => { formStop = null; });
  function setFormStop(stop, rows) {
    formStop = stop; $('a-error').textContent = '';
    const seen = new Map();
    for (const d of rows) seen.set(JSON.stringify([d.route, d.headsign]), `${d.route} to ${d.headsign}`);
    $('a-route').replaceChildren(el('option', { value: '["",""]', textContent: 'Any service' }), ...[...seen].sort((a, b) => a[1].localeCompare(b[1], 'en', { numeric: true })).map(([value, textContent]) => el('option', { value, textContent })));
  }
  function alertForm(stop, rows) { show('alerts'); $('alertForm').open = true; $('a-stop').value = stop.name; setFormStop(stop, rows); $('a-from').focus(); }
  $('newAlert').onsubmit = e => {
    e.preventDefault();
    if (!formStop) { $('a-error').textContent = 'Pick a stop or station from the list.'; return; }
    const [route, headsign] = JSON.parse($('a-route').value);
    try {
      store.add({ stopId: formStop.id, stopName: formStop.name, station: formStop.mode === 'train', route, headsign, days: [...$('a-days').querySelectorAll('input:checked')].map(i => +i.value), from: $('a-from').value, to: $('a-to').value, lead: +$('a-lead').value, disruptions: $('a-late').checked });
      $('a-error').textContent = ''; $('alertForm').open = false; $('a-stop').value = ''; formStop = null; drawAlerts(); checkAlerts();
    } catch (err) { $('a-error').textContent = err.message; }
  };
  function toast(title, body) {
    const t = el('div', { className: 'toast' }, el('b', { textContent: title }), el('span', { textContent: body }), el('button', { type: 'button', textContent: 'Dismiss', onclick: () => t.remove() }));
    $('toasts').append(t); setTimeout(() => t.remove(), 20e3);
    while ($('toasts').children.length > 4) $('toasts').firstChild.remove();
  }
  const canNotify = 'Notification' in window;
  $('allowNotify').onclick = async () => { await Notification.requestPermission(); drawAlerts(); };
  navigator.serviceWorker?.register('/sw.js').catch(e => console.warn('Notifications:', e.message));
  async function notify({ title, body }) {
    toast(title, body);
    if (tab === 'alerts') drawAlerts();
    if (!canNotify || Notification.permission !== 'granted') return;
    const reg = await navigator.serviceWorker?.getRegistration(); // phones only allow notifications this way
    if (reg) reg.showNotification(title, { body, icon: '/icon.svg' }); else new Notification(title, { body });
  }
  const checkAlerts = () => store.check((a, w) => api(`/api/departures?stop=${encodeURIComponent(a.stopId)}&from=${w.start}`), notify).catch(e => console.warn('Alerts:', e.message));
  setInterval(checkAlerts, 30e3); checkAlerts();

  function railNews({ messages }) {
    $('railNews').hidden = !messages.length;
    $('railNews').replaceChildren(el('summary', { textContent: `Rail notices (${messages.length})` }), ...messages.map(m => el('p', { textContent: m })));
  }

  drawSaved(); show('map');
  return { fold, setStops: s => { stops = s.filter(x => x.id); }, openStop, railNews, refreshBoard };
}
