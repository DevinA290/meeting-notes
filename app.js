/* Meeting Notes. Generic code only: all meeting content comes from the database.

   How saving works
   ----------------
   Every editable box is a "cell" with a key: "table|row id|column".
   1. Each keystroke writes the cell to localStorage at once   (mn:d:<key>).
   2. About a second after typing stops, pending cells go to the database.
   3. A pending cell is removed only after the database returns the saved row.
   A copy of each opened meeting and event is also kept locally (mn:m:, mn:ev:,
   mn:ea:), so the page works with no connection, including Build summary.

   This file is the owner's side: meetings, notes and sign-in. The pages the
   whole committee uses are in committee.js. */
(() => {
'use strict';

// Public by design: this key only identifies the project. Row level security
// in the database decides who can read or write.
const SB_URL = 'https://frspsvrczmqeznfienlj.supabase.co';
const SB_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZyc3BzdnJjem1xZXpuZmllbmxqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc3NzA2MzEsImV4cCI6MjExMzM0NjYzMX0.lwHkSZoRGTLQFvZ3zI_OJii26Vv8KVMDQqtIf5gQ9wc';
const AUTH_STORE = 'mn-auth';
const SYNC_DELAY = 1000, MAX_WAIT = 8000, RETRY_DELAY = 5000, FETCH_TIMEOUT = 12000;

const ROSTER_STATUS = ['', 'Recommended', 'Selected', 'Invited', 'Accepted', 'Not needed'];
const MEETING_STATUS = { upcoming: 'Upcoming', in_progress: 'In progress', done: 'Done' };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clock = () => new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/* ---------- local storage ---------- */
let localOk = true;
const ls = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); localOk = true; return true; } catch (e) { localOk = false; return false; } },
  del(k) { try { localStorage.removeItem(k); } catch (e) { /* nothing to do */ } },
  keys(prefix) { try { return Object.keys(localStorage).filter((k) => k.startsWith(prefix)); } catch (e) { return []; } },
};

/* ---------- database client ---------- */
function timedFetch(input, init = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT);
  if (init.signal) init.signal.addEventListener('abort', () => ctl.abort());
  return fetch(input, { ...init, signal: ctl.signal }).finally(() => clearTimeout(timer));
}
const landedWith = new URLSearchParams(location.hash.slice(1)); // read before the library clears it
const sb = window.supabase ? window.supabase.createClient(SB_URL, SB_KEY, {
  // "implicit" lets the emailed link work in whichever browser opens it.
  auth: { flowType: 'implicit', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: AUTH_STORE },
  global: { fetch: timedFetch },
}) : null;
let hasSession = false;

/* ---------- who is signed in ---------- */
// { owner, contact, events: [...] } from the database. The page only uses it to pick
// a screen; row level security decides what can be read.
let access = ls.get('mn:access');
function role() {
  if (access) return access.owner ? 'owner' : access.events.length ? 'member' : 'none';
  return ls.get('mn:events') ? 'owner' : null; // a device used before roles existed
}
async function refreshAccess() {
  if (!sb || !hasSession) return;
  try {
    const { data, error } = await ask(sb.rpc('my_access'));
    if (error || !data || !hasSession) return;
    access = data; ls.set('mn:access', data);
    if (role() === 'none') for (const k of ls.keys('mn:co:')) ls.del(k);
  } catch (e) { failed = true; }
}

/* ---------- current meeting and pending edits ---------- */
let M = null;               // { id, meeting, items: [{..., note:{v,u}, fields:{key:{v,u}}}] }
let E = null;               // { id, event, roster: [], checklist: [] }
let X = null;               // event page only: { id: event id, rows: [open action items] }
const D = new Map();        // pending cells: key -> { v: value, t: edit time, b: server value before the edit }
const touched = new Map();  // key -> when this page last changed it (performance.now)

const K = {
  meeting: (col) => `meetings|${M.id}|${col}`,
  note: (item) => `item_notes|${item.id}|raw_text`,
  field: (item, f) => `item_field_values|${item.id}|${f}`,
  roster: (r, col) => `roster_entries|${r.id}|${col}`,
  check: (c) => `checklist_entries|${c.id}|done`,
  action: (a) => `action_items|${a.id}|done`,
};
const splitKey = (key) => { const [table, id, ...rest] = key.split('|'); return { table, id, col: rest.join('|') }; };

const eventRows = (ev, table) => (ev && ev[table === 'roster_entries' ? 'roster' : 'checklist']) || [];
// The server's last known value of a cell inside cached meeting, event and action data.
function readCell(m, ev, key, acts = X) {
  const { table, id, col } = splitKey(key);
  if (table === 'meetings') return m && m.id === id ? { v: m.meeting[col] ?? '', u: m.meeting.updated_at } : null;
  if (table === 'item_notes') { const i = m && m.items.find((x) => x.id === id); return i ? i.note : null; }
  if (table === 'item_field_values') { const i = m && m.items.find((x) => x.id === id); return i ? i.fields[col] || { v: '', u: null } : null; }
  const row = (table === 'action_items' ? (acts ? acts.rows : []) : eventRows(ev, table)).find((x) => x.id === id);
  return row ? { v: row[col], u: row.updated_at } : null;
}
function writeCell(m, ev, key, v, u, acts = X) {
  const { table, id, col } = splitKey(key);
  if (table === 'meetings') { if (!m || m.id !== id) return false; m.meeting[col] = v; m.meeting.updated_at = u; return true; }
  if (table === 'item_notes' || table === 'item_field_values') {
    const i = m && m.items.find((x) => x.id === id); if (!i) return false;
    if (table === 'item_notes') i.note = { v, u }; else i.fields[col] = { v, u };
    return true;
  }
  const row = (table === 'action_items' ? (acts ? acts.rows : []) : eventRows(ev, table)).find((x) => x.id === id);
  if (!row) return false;
  row[col] = v; row.updated_at = u; return true;
}
const get = (key) => (D.has(key) ? D.get(key).v : (readCell(M, E, key) || { v: '' }).v);
const text = (key) => (get(key) || '').toString().trim();

function cacheCurrent() {
  if (M) ls.set('mn:m:' + M.id, M);
  if (E) ls.set('mn:ev:' + E.id, E);
  if (X) ls.set('mn:ea:' + X.id, X);
}
// Record a value the server has confirmed, in the open meeting and every cached copy.
function patchCaches(key, v, u) {
  if (writeCell(M, E, key, v, u)) { cacheCurrent(); return; }
  for (const kind of ['mn:m:', 'mn:ev:', 'mn:ea:']) for (const k of ls.keys(kind)) {
    const c = ls.get(k); if (!c) continue;
    if (writeCell(kind === 'mn:m:' ? c : null, kind === 'mn:ev:' ? c : null, key, v, u, kind === 'mn:ea:' ? c : null)) ls.set(k, c);
  }
}

function edit(key, v) {
  const prev = D.get(key);
  const base = prev ? prev.b : (readCell(M, E, key) || { v: '' }).v;
  const d = { v, t: Date.now(), b: base };
  D.set(key, d);
  touched.set(key, performance.now());
  ls.set('mn:d:' + key, d);
  schedule();
}
function dropPending(key) { D.delete(key); ls.del('mn:d:' + key); }
function loadPending() { for (const k of ls.keys('mn:d:')) { const d = ls.get(k); if (d) D.set(k.slice(5), d); } }

/* ---------- sync ---------- */
let timer = null, firstEditAt = 0, flushing = null, failed = false, refused = false;
let mustCheck = true; // compare with the server before pushing edits made earlier or offline

const waiting = () => D.size + ls.keys('mn:a:').length + ls.keys('mn:c:').length;

function schedule(delay = SYNC_DELAY) {
  const now = Date.now();
  if (!firstEditAt) firstEditAt = now;
  clearTimeout(timer);
  timer = setTimeout(flush, Math.max(0, Math.min(delay, firstEditAt + Math.max(MAX_WAIT, delay) - now)));
  status();
}

class Offline extends Error {}
// Unwraps a database reply. Network trouble stops the whole sync; anything else is returned.
async function ask(query) {
  const { data, error, status: code } = await query;
  if (error && (!code || code >= 500 || code === 429)) throw new Offline(error.message);
  return { data, error };
}

// Decide between a pending local edit and the server's current value.
function resolve(key, s, u) {
  const d = D.get(key); if (!d) return;
  if (s === d.v) { dropPending(key); patchCaches(key, s, u); return; }
  if (s === d.b) return; // server has not changed since: the local edit stands
  const { table, id } = splitKey(key), isNote = table === 'item_notes';
  if (d.t >= (Date.parse(u) || 0)) {
    if (isNote && s.trim() && !d.v.startsWith(s)) keepCopy(id, s);
    d.b = s; ls.set('mn:d:' + key, d);
  } else {
    if (isNote && d.v.trim()) keepCopy(id, d.v);
    dropPending(key); patchCaches(key, s, u);
  }
}
// Neither version of a note is ever thrown away: the other one is stored too.
function keepCopy(itemId, value) {
  ls.set('mn:c:' + crypto.randomUUID(), { item: itemId, text: value });
  const i = M && M.items.find((x) => x.id === itemId);
  const b = $('banner');
  b.innerHTML = `<details><summary>${i ? 'Item ' + esc(i.letter) : 'A note'} was also edited on another device. The newer text is in the box. Show the other copy.</summary><pre></pre></details>`;
  b.querySelector('pre').textContent = value;
  b.hidden = false; b.dataset.copy = '1';
}

async function checkPending() {
  const ids = {};
  for (const key of D.keys()) { const { table, id } = splitKey(key); (ids[table] = ids[table] || new Set()).add(id); }
  for (const [table, set] of Object.entries(ids)) {
    const own = table === 'item_notes' || table === 'item_field_values';
    const { data, error } = await ask(sb.from(table).select('*').in(own ? 'agenda_item_id' : 'id', [...set]));
    if (error) throw new Offline(error.message);
    for (const key of [...D.keys()]) {
      const k = splitKey(key); if (k.table !== table) continue;
      const row = data.find((r) => (own ? r.agenda_item_id : r.id) === k.id && (table !== 'item_field_values' || r.field_key === k.col));
      if (row) resolve(key, table === 'item_field_values' ? row.value : row[k.col], row.updated_at);
    }
  }
}

async function pushRow(table, id, cells) {
  let q;
  if (table === 'item_notes') q = sb.from(table).upsert({ agenda_item_id: id, raw_text: cells[0].v }, { onConflict: 'agenda_item_id' });
  else if (table === 'item_field_values') q = sb.from(table).upsert(cells.map((c) => ({ agenda_item_id: id, field_key: c.col, value: c.v })), { onConflict: 'agenda_item_id,field_key' });
  else q = sb.from(table).update(Object.fromEntries(cells.map((c) => [c.col, c.v]))).eq('id', id);
  const { data, error } = await ask(q.select());
  // Rebuilding a summary can remove an action item. A tick on one that is gone has nothing left to save.
  if (table === 'action_items' && !error && data && !data.length) { for (const c of cells) dropPending(c.key); return; }
  // No row back means nothing was saved, so the edit stays pending.
  if (error || !data || !data.length) { refused = true; console.warn('Not saved:', table, error && error.message); return; }
  for (const c of cells) {
    patchCaches(c.key, c.v, data[0].updated_at);
    touched.set(c.key, performance.now());
    const d = D.get(c.key);
    if (d && d.v === c.v) dropPending(c.key);
    else if (d) { d.b = c.v; ls.set('mn:d:' + c.key, d); }
  }
}

function flush() {
  clearTimeout(timer); timer = null;
  if (flushing) return flushing;
  flushing = doFlush().finally(() => {
    flushing = null; firstEditAt = 0;
    if (waiting() && hasSession && role() === 'owner') { if (!timer) schedule(failed || refused ? RETRY_DELAY : SYNC_DELAY); }
    status();
  });
  status();
  return flushing;
}
async function doFlush() {
  if (!sb || !hasSession || role() !== 'owner') return;
  refused = false;
  try {
    if (waiting()) {
      if (mustCheck && D.size) { await checkPending(); showValues(); }
      mustCheck = false;
      const rows = {};
      for (const [key, d] of D) { const { table, id, col } = splitKey(key); (rows[table + '|' + id] = rows[table + '|' + id] || []).push({ key, col, v: d.v }); }
      await Promise.all(Object.entries(rows).map(([k, cells]) => pushRow(...k.split('|'), cells)));
      for (const k of ls.keys('mn:c:')) {
        const c = ls.get(k);
        const { error } = await ask(sb.from('item_note_versions').upsert({ id: k.slice(5), agenda_item_id: c.item, raw_text: c.text, reason: 'conflict' }));
        if (!error) ls.del(k); else refused = true;
      }
      for (const k of ls.keys('mn:a:')) {
        const raw = localStorage.getItem(k);
        const { error } = await ask(sb.rpc('sync_action_items', { p_meeting_id: k.slice(5), p_items: JSON.parse(raw) }));
        if (error) refused = true; else if (localStorage.getItem(k) === raw) { ls.del(k); if (X) setTimeout(refreshEvent, 0, X.id); }
      }
    }
    failed = false;
  } catch (e) {
    failed = true; mustCheck = true;
  }
}

function status() {
  const home = $('homeStatus');
  let msg, off = true;
  if (!localOk) msg = 'This device is not storing notes. Keep the connection on and copy your summary';
  else if (!hasSession) msg = navigator.onLine ? 'Saved on this device, not signed in' : 'Offline, saved on this device';
  else if (!navigator.onLine || failed) msg = 'Offline, saved on this device';
  else if (refused) msg = 'Not synced yet, saved on this device';
  else { off = false; msg = waiting() || flushing ? 'Saving' : 'Saved'; }
  for (const n of [$('saved'), $('eventStatus'), home]) { if (n.textContent !== msg) n.textContent = msg; n.classList.toggle('off', off); }
  home.hidden = !off && msg === 'Saved';
  const signed = hasSession || !navigator.onLine;
  for (const b of [$('banner'), $('eventBanner'), $('homeBanner')]) {
    if (b.dataset.copy) continue;
    if (signed) { b.hidden = true; b.textContent = ''; } else if (b.hidden && !booting) {
      b.innerHTML = 'You are signed out. Your notes are safe on this device and will sync after you sign in again. <button data-act="signin">Sign in</button>';
      b.hidden = false;
    }
  }
}

/* ---------- loading ---------- */
const EVENT_LISTS = 'roster_entries(*), checklist_entries(*), departments(*, department_people(*))';
const MEETING_QUERY = `*, events(*, ${EVENT_LISTS}), agenda_items(*, item_notes(raw_text, updated_at), item_field_values(field_key, value, updated_at))`;
const byPosition = (a, b) => a.position - b.position;
const one = (x) => (Array.isArray(x) ? x[0] : x);
// Splits an event row into the event and its lists. The meeting screen shows only the committee's own checklist.
function openEventRow({ roster_entries: roster, checklist_entries: checklist, departments, ...event }) {
  return {
    id: event.id, event, roster: roster.sort(byPosition),
    checklist: checklist.filter((c) => c.list_key === 'committee').sort(byPosition),
    departments: departments.sort(byPosition).map((d) => ({ ...d, department_people: d.department_people.sort(Committee.byPlace) })),
  };
}

async function fetchMeeting(id) {
  const { data, error } = await ask(sb.from('meetings').select(MEETING_QUERY).eq('id', id).maybeSingle());
  if (error) throw new Offline(error.message);
  if (!data) return null;
  const { events: ev, agenda_items: items, ...meeting } = data;
  return {
    m: {
      id: meeting.id, meeting,
      items: items.sort(byPosition).map(({ item_notes: n, item_field_values: f, ...i }) => ({
        ...i,
        note: one(n) ? { v: one(n).raw_text, u: one(n).updated_at } : { v: '', u: null },
        fields: Object.fromEntries((f || []).map((x) => [x.field_key, { v: x.value, u: x.updated_at }])),
      })),
    },
    ev: openEventRow(ev),
  };
}
function cellKeys(m, ev) {
  const keys = eventKeys(ev).concat(['present', 'absent', 'started', 'ended', 'status'].map((c) => `meetings|${m.id}|${c}`));
  for (const i of m.items) { keys.push(`item_notes|${i.id}|raw_text`); for (const f of i.field_defs) keys.push(`item_field_values|${i.id}|${f[0]}`); }
  return keys;
}
function eventKeys(ev) {
  return [...ev.roster.flatMap((r) => ['overseer', 'assistant', 'status'].map((c) => `roster_entries|${r.id}|${c}`)), ...ev.checklist.map((c) => `checklist_entries|${c.id}|done`)];
}
// Everything that decides the page layout, as opposed to the values in the boxes.
const shape = (m, ev) => JSON.stringify([m.meeting.title, m.meeting.meeting_date, m.meeting.start_time, m.meeting.location, m.meeting.source_note, ev.event.name, ev.event.short_name,
  m.items.map((i) => [i.id, i.letter, i.title, i.refs, i.flag, i.talking_points, i.field_defs, i.kind]),
  ev.roster.map((r) => [r.id, r.role_name, r.oversight_group]), ev.checklist.map((c) => [c.id, c.section, c.text, c.ref, c.status === 'not_applicable']), ev.departments]);

// Fold fresh server data in without losing anything typed here in the meantime.
function mergeCells(keys, m, ev, acts, began) {
  for (const key of keys) {
    const s = readCell(m, ev, key, acts);
    if (D.has(key)) resolve(key, s.v, s.u);
    else if ((touched.get(key) || 0) > began) { const c = readCell(M, E, key); if (c) writeCell(m, ev, key, c.v, c.u, acts); }
  }
}

async function refreshMeeting(id) {
  if (!sb || !hasSession) return;
  const began = performance.now();
  let got;
  try { got = await fetchMeeting(id); } catch (e) { failed = true; status(); if (!M) showMissing(true); return; }
  failed = false;
  if (currentId() !== id) return;
  if (!got) { if (!M) showMissing(false); return; }
  mergeCells(cellKeys(got.m, got.ev), got.m, got.ev, null, began);
  const same = M && E && shape(M, E) === shape(got.m, got.ev);
  M = got.m; E = got.ev; cacheCurrent();
  if (same) showValues(); else renderMeeting();
  refreshSummary(id);
  status();
  if (waiting()) schedule(0);
}

/* ---------- screens ---------- */
function show(id) { for (const s of ['signin', 'home', 'meeting', 'event', 'committee', 'notlisted', 'loading']) $(s).hidden = s !== id; }
const hashId = (kind) => { const m = location.hash.match(/^#([me])=([0-9a-f-]{36})$/); return m && m[1] === kind ? m[2] : null; };
const currentId = () => hashId('m'), currentEventId = () => hashId('e');
const committeeHash = () => { const m = location.hash.match(/^#c=([0-9a-f-]{36})(?:\/([a-z-]+))?(?:\/([0-9a-f-]{36}))?$/); return m && { event: m[1], tab: m[2], item: m[3] }; };
const onHome = () => role() === 'owner' && !currentId() && !currentEventId() && !committeeHash();

const longDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }); };
const shortDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }); };
const clockTime = (t) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const eventLabel = () => E.event.short_name || E.event.name;

function route() {
  const who = role(), page = committeeHash();
  if (who !== 'owner' || page) {
    M = E = X = null;
    if (who === 'none') { $('contactLine').textContent = `You are not on the committee list.${access.contact ? ` Contact ${access.contact}.` : ''}`; show('notlisted'); } else if (who) Committee.open(page || {}, access);
    else showMissing(true);
    return;
  }
  Committee.close();
  const id = currentId(), eventId = currentEventId();
  $('banner').hidden = true; delete $('banner').dataset.copy;
  if (eventId) { openEvent(eventId); return; }
  X = null;
  if (!id) { M = E = null; openHome(); return; }
  if (!M || M.id !== id) {
    $('out').classList.remove('on'); $('minutes').value = ''; mode = 'summary';
    M = ls.get('mn:m:' + id); E = M ? ls.get('mn:ev:' + M.meeting.event_id) : null;
    if (M && E) renderMeeting(); else { M = E = null; show('loading'); if (!hasSession && !booting) showMissing(true); }
    window.scrollTo(0, 0);
  }
  status();
  refreshMeeting(id);
}
function showMissing(noConnection) {
  $('loading').innerHTML = `<p class="mute pad">${noConnection ? 'This page has not been opened on this device yet, and the connection is not working. It will load when the connection returns.' : 'This page no longer exists.'}</p><p><button data-act="home">All meetings</button></p>`;
  show('loading');
}

function openHome() { document.title = 'Meeting Notes'; renderHome(ls.get('mn:events')); show('home'); status(); refreshHome(); }
const newestFirst = (a, b) => (b.meeting_date + (b.start_time || '')).localeCompare(a.meeting_date + (a.start_time || ''));
function renderHome(events) {
  if (!events) { $('meetingList').innerHTML = '<p class="mute">Loading…</p>'; return; }
  $('meetingList').innerHTML = events.length ? events.map((ev) => `<section class="group"><div class="ghead"><h2>${esc(ev.name)}</h2>${(ev.members || []).length ? `<a href="#c=${esc(ev.id)}">Committee pages</a>` : `<a href="#e=${esc(ev.id)}">Roster, checklist and open action items</a>`}</div>
    ${ev.meetings.map((m) => {
    const d = D.get(`meetings|${m.id}|status`), st = d ? d.v : m.status;
    return `<a class="card mrow" href="#m=${esc(m.id)}"><span class="when">${esc(shortDate(m.meeting_date))}${m.start_time ? ' · ' + esc(clockTime(m.start_time)) : ''}</span>
      <span class="what"><strong>${esc(m.title)}</strong></span><span class="pill ${esc(st)}">${esc(MEETING_STATUS[st] || st)}</span></a>`;
  }).join('') || '<p class="mute">No meetings yet.</p>'}</section>`).join('') : '<p class="mute">No meetings yet.</p>';
}
async function refreshHome() {
  if (!sb || !hasSession) return;
  try {
    const { data, error } = await ask(sb.from('events').select('id, name, created_at, members(id), meetings(id, title, meeting_date, start_time, location, note_taker, status)'));
    if (error) throw new Offline(error.message);
    if (!hasSession) return;
    failed = false;
    for (const ev of data) ev.meetings.sort(newestFirst);
    // Events with the newest meeting first; events without meetings last.
    const key = (ev) => (ev.meetings.length ? '1' + ev.meetings[0].meeting_date : '0') + ev.created_at;
    data.sort((x, y) => key(y).localeCompare(key(x)));
    ls.set('mn:events', data); ls.del('mn:list');
    if (onHome()) renderHome(data);
    // Keep the next few meetings on this device, ready for a place with no signal.
    for (const m of data.flatMap((ev) => ev.meetings).filter((x) => x.status !== 'done').sort(newestFirst).slice(0, 3)) {
      if (!onHome()) break;
      const got = await fetchMeeting(m.id);
      if (got && onHome()) { ls.set('mn:m:' + got.m.id, got.m); ls.set('mn:ev:' + got.ev.id, got.ev); }
    }
  } catch (e) { failed = true; if (!ls.get('mn:events') && onHome()) $('meetingList').innerHTML = '<p class="mute">No connection. Your meetings will appear when it returns.</p>'; }
  status();
}

/* ---------- new blank meeting ---------- */
const letterFor = (n) => (n >= 26 ? letterFor(Math.floor(n / 26) - 1) : '') + String.fromCharCode(65 + (n % 26));
// One agenda item per line. Numbering, letters and bullets in front are dropped.
const agendaLines = (raw) => raw.split('\n').map((l) => l.trim().replace(/^(?:[-•*–]\s+|(?:[A-Za-z]|\d{1,2})[.):]\s+)/, '').trim()).filter(Boolean);
function openNewForm() {
  const events = ls.get('mn:events') || [];
  $('nEvent').innerHTML = events.map((ev) => `<option value="${esc(ev.id)}">${esc(ev.name)}</option>`).join('') + '<option value="">New event…</option>';
  $('newMsg').textContent = ''; delete $('newForm').dataset.ids;
  $('newForm').hidden = false; $('newBtn').hidden = true; eventChoice(); countItems(); $('nTitle').focus();
}
function closeNewForm() { $('newForm').reset(); $('newForm').hidden = true; $('newBtn').hidden = false; }
function eventChoice() { const isNew = !$('nEvent').value; $('nEventNameBox').hidden = !isNew; $('nEventName').required = isNew; }
function countItems() { const n = agendaLines($('nAgenda').value).length; $('nCount').textContent = n ? `${n} agenda item${n === 1 ? '' : 's'}` : ''; }
async function createMeeting(e) {
  e.preventDefault();
  const msg = $('newMsg'), btn = $('nCreate'), titles = agendaLines($('nAgenda').value);
  if (!titles.length) { msg.textContent = 'Paste at least one agenda item.'; return; }
  if (!sb || !hasSession || !navigator.onLine) { msg.textContent = 'You need a connection to create a meeting. What you typed is still here.'; return; }
  // The same ids are reused if you press Create again, so a retry cannot make a duplicate.
  const form = $('newForm');
  if (!form.dataset.ids) form.dataset.ids = JSON.stringify({ event: crypto.randomUUID(), meeting: crypto.randomUUID(), items: [] });
  const ids = JSON.parse(form.dataset.ids);
  while (ids.items.length < titles.length) ids.items.push(crypto.randomUUID());
  form.dataset.ids = JSON.stringify(ids);
  const eventId = $('nEvent').value || ids.event;
  const known = (ls.get('mn:events') || []).find((ev) => ev.id === eventId), last = known && known.meetings[0];
  btn.disabled = true; msg.textContent = 'Creating…';
  const must = async (q) => { const { data, error } = await ask(q.select('id')); if (error || !data || !data.length) throw new Error(error ? error.message : 'not saved'); };
  try {
    if (!$('nEvent').value) await must(sb.from('events').upsert({ id: ids.event, name: $('nEventName').value.trim(), year: Number($('nDate').value.slice(0, 4)) }));
    await must(sb.from('meetings').upsert({ id: ids.meeting, event_id: eventId, title: $('nTitle').value.trim(), meeting_date: $('nDate').value, start_time: $('nTime').value || null, location: $('nPlace').value.trim(), note_taker: last ? last.note_taker : '' }));
    await must(sb.from('agenda_items').upsert(titles.map((title, n) => ({ id: ids.items[n], meeting_id: ids.meeting, position: n, letter: letterFor(n), title }))));
    // A retry after a lost reply may have left extra rows from a longer list.
    await ask(sb.from('agenda_items').delete().eq('meeting_id', ids.meeting).gte('position', titles.length));
    closeNewForm(); location.hash = '#m=' + ids.meeting;
  } catch (err) { console.warn('Create failed:', err.message); msg.textContent = 'Could not create the meeting. Check the connection and press Create again.'; }
  btn.disabled = false;
}

/* ---------- event page ---------- */
async function refreshEvent(id) {
  if (!sb || !hasSession) return;
  const began = performance.now();
  let ev, acts;
  try {
    const [a, b] = await Promise.all([
      ask(sb.from('events').select(`*, ${EVENT_LISTS}`).eq('id', id).maybeSingle()),
      ask(sb.from('action_items').select('id, owner, text, done, updated_at, agenda_items(letter), meetings!inner(id, title, meeting_date, event_id)').eq('meetings.event_id', id).eq('done', false)),
    ]);
    if (a.error || b.error) throw new Offline((a.error || b.error).message);
    ev = a.data; acts = b.data;
  } catch (e) { failed = true; status(); if (!E) showMissing(true); return; }
  failed = false;
  if (currentEventId() !== id) return;
  if (!ev) { showMissing(false); return; }
  const freshE = openEventRow(ev);
  const freshX = { id, rows: acts };
  // Items ticked during this visit stay on screen, so a slip can be undone.
  if (X) for (const a of X.rows) if (get(K.action(a)) && touched.has(K.action(a)) && !acts.some((r) => r.id === a.id)) acts.push(a);
  acts.sort((x, y) => y.meetings.meeting_date.localeCompare(x.meetings.meeting_date) || x.owner.localeCompare(y.owner) || x.text.localeCompare(y.text));
  mergeCells([...eventKeys(freshE), ...acts.map((a) => K.action(a))], null, freshE, freshX, began);
  const look = (e, x) => JSON.stringify([!!x.unknown, e.event.name, e.roster.map((r) => [r.id, r.role_name, r.oversight_group]), e.checklist.map((c) => [c.id, c.section, c.text, c.ref]), e.departments, x.rows.map((a) => [a.id, a.owner, a.text])]);
  const same = E && X && look(E, X) === look(freshE, freshX);
  E = freshE; X = freshX; cacheCurrent();
  if (same) showValues(); else renderEvent();
  status();
  if (waiting()) schedule(0);
}
function openEvent(id) {
  M = null;
  if (!X || X.id !== id) {
    touchedActionsReset();
    E = ls.get('mn:ev:' + id); X = ls.get('mn:ea:' + id) || { id, rows: [], unknown: true };
    X.rows = X.rows.filter((a) => !get(K.action(a)));
    if (E) renderEvent(); else { show('loading'); if (!hasSession && !booting) showMissing(true); }
    window.scrollTo(0, 0);
  }
  status(); refreshEvent(id);
}
function touchedActionsReset() { for (const k of [...touched.keys()]) if (k.startsWith('action_items|')) touched.delete(k); }
function renderEvent() {
  document.title = E.event.name; $('eTitle').textContent = E.event.name; $('eNotes').textContent = E.event.notes || '';
  const byMeeting = new Map();
  for (const a of X.rows) { const k = a.meetings.id; if (!byMeeting.has(k)) byMeeting.set(k, []); byMeeting.get(k).push(a); }
  $('eActions').innerHTML = byMeeting.size ? [...byMeeting.values()].map((rows) => `<h3><a href="#m=${esc(rows[0].meetings.id)}">${esc(rows[0].meetings.title)} — ${esc(shortDate(rows[0].meetings.meeting_date))}</a></h3>${rows.map((a) => `<input type="checkbox" id="a_${a.id}" data-k="${K.action(a)}"><label for="a_${a.id}"><b>${esc(a.owner)}:</b> ${esc(a.text)}${a.agenda_items ? ` <small>[${esc(a.agenda_items.letter)}]</small>` : ''}</label>`).join('')}`).join('') : '';
  $('eNoActions').hidden = !!byMeeting.size;
  $('eNoActions').textContent = X.unknown ? 'Open action items will appear once there is a connection.' : 'Nothing open. Lines that start with @Name: show up here after you press Build summary in a meeting.';
  $('eSetup').href = `#c=${E.id}/members`;
  $('eRoster').innerHTML = E.roster.length || hasDepartments() ? rosterTable() : '<p class="mute">No roster for this event yet.</p>';
  $('eCheckTitle').textContent = E.event.checklist_title;
  $('eChecklist').innerHTML = E.checklist.length ? checklistBoxes() : '<p class="mute">No checklist for this event yet.</p>';
  showValues(); show('event');
}

// Once an event has departments, they replace the free-text roster and are edited on the Departments page.
const hasDepartments = () => !!(E.departments || []).length;
const serving = (d) => d.department_people.filter((p) => p.position_key !== 'former');
const personText = (p) => `${p.name} (${[Committee.POSITIONS[p.position_key], p.duty].filter(Boolean).join(', ')}${p.contact_status === 'not_contacted' ? '' : ', ' + Committee.CONTACT[p.contact_status].toLowerCase()})`;
function rosterTable() {
  if (hasDepartments()) return `<div class="tw deps"><table><tbody>${E.departments.map((d) => `<tr><td class="dn">${esc(d.name)}<small>${esc(Committee.GROUPS[d.group_key])}</small></td><td>${serving(d).map((p) => esc(personText(p))).join('<br>') || `<span class="mute">${esc(d.note || 'Open')}</span>`}</td></tr>`).join('')}</tbody></table></div><p><a href="#c=${esc(E.id)}/departments">Change names and statuses on the Departments page</a></p>`;
  return `<div class="tw"><table><thead><tr><th>Department</th><th>Overseer</th><th>Assistant(s)</th><th>Status</th></tr></thead><tbody>${E.roster.map((r) => `<tr><td class="dn">${esc(r.role_name)}<small>${esc(r.oversight_group)}</small></td>
    <td><input placeholder="Overseer" aria-label="${esc(r.role_name)} overseer" data-k="${K.roster(r, 'overseer')}"></td><td><input placeholder="Assistant(s)" aria-label="${esc(r.role_name)} assistant" data-k="${K.roster(r, 'assistant')}"></td>
    <td><select aria-label="${esc(r.role_name)} status" data-k="${K.roster(r, 'status')}">${ROSTER_STATUS.map((s) => `<option>${s}</option>`).join('')}</select></td></tr>`).join('')}</tbody></table></div>`;
}
function checklistBoxes() {
  let section = null;
  return `<div class="chk">${E.checklist.map((c) => {
    const head = c.section !== section ? `<h3>${esc(section = c.section)}</h3>` : '';
    return `${head}<input type="checkbox" id="c_${c.id}" data-k="${K.check(c)}"><label for="c_${c.id}">${esc(c.text)}${c.ref ? ` <small>(${esc(c.ref)})</small>` : ''}${c.status === 'not_applicable' ? ' <small>Does not apply</small>' : ''}</label>`;
  }).join('')}</div>`;
}

function renderMeeting() {
  const m = M.meeting;
  document.title = `${m.title} — ${shortDate(m.meeting_date)}`;
  $('mTitle').textContent = `${m.title} — ${eventLabel()}`;
  $('mSub').textContent = [longDate(m.meeting_date), clockTime(m.start_time), m.location, m.source_note].filter(Boolean).join(' · ');
  const box = (id, label, key, extra = '') => `<div><label for="${id}">${esc(label)}</label><input id="${id}" data-k="${esc(key)}" ${extra}></div>`;
  $('metaFields').innerHTML = box('m_present', 'Present', K.meeting('present')) + box('m_absent', 'Absent / on Zoom', K.meeting('absent'))
    + box('m_start', 'Started', K.meeting('started'), `placeholder="${esc(clockTime(m.start_time))}"`) + box('m_end', 'Ended', K.meeting('ended'))
    + `<div><label for="m_status">Status</label><select id="m_status" data-k="${esc(K.meeting('status'))}">${Object.entries(MEETING_STATUS).map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>`;
  $('nav').innerHTML = M.items.map((i) => `<a href="#" data-nav="${esc(i.id)}" aria-label="Item ${esc(i.letter)}">${esc(i.letter)}</a>`).join('');
  $('items').innerHTML = M.items.map((i) => {
    const pts = i.talking_points.map((g) => `<h3>${esc(g[0])}</h3><ul>${g[1].map((p) => `<li>${p[0] ? `<b>${esc(p[0])}</b> — ` : ''}${esc(p[1])}</li>`).join('')}</ul>`).join('');
    const fields = i.field_defs.length ? `<div class="fields">${i.field_defs.map((f) => box(`f_${i.id}_${f[0]}`, f[1], K.field(i, f[0]))).join('')}</div>` : '';
    const extra = i.kind === 'roster' ? rosterTable() : i.kind === 'checklist' ? checklistBoxes() : '';
    return `<section class="card item" id="item-${i.id}"><h2><span class="ltr">${esc(i.letter)}</span>${esc(i.title)}</h2><div class="ref">${esc(i.refs)}</div>
      ${i.flag ? `<div class="flag">${esc(i.flag)}</div>` : ''}
      <div class="cols${pts ? '' : ' solo'}"><div class="pts">${pts}</div><div class="notes">${fields}<label for="n_${i.id}">Notes for ${esc(i.letter)} — <b>!</b> decision · <b>@Name:</b> action · <b>?</b> question</label><textarea id="n_${i.id}" data-k="${K.note(i)}" placeholder="Type as they talk…"></textarea></div></div>${extra}</section>`;
  }).join('');
  showValues(); showSummary();
  show('meeting');
}
// Put current values in the boxes without disturbing the one being typed in.
function showValues() {
  if (!E || !(M || X)) return;
  document.querySelectorAll(`${M ? '#meeting' : '#event'} [data-k]`).forEach((el) => {
    const v = get(el.dataset.k);
    if (el.type === 'checkbox') { el.checked = !!v; return; }
    if (el.value === (v ?? '')) return;
    const focused = el === document.activeElement && el.selectionStart != null, at = focused ? el.selectionStart : 0;
    el.value = v ?? '';
    if (focused) el.setSelectionRange(at, at);
  });
  marks();
}
function marks() { if (M) for (const i of M.items) { const a = document.querySelector(`[data-nav="${i.id}"]`); if (a) a.classList.toggle('has', !!text(K.note(i))); } }

/* ---------- note rules ---------- */
function parse(raw) {
  const r = { dec: [], act: [], q: [], note: [] };
  (raw || '').split('\n').forEach((l) => {
    l = l.trim().replace(/^[-•*]\s+/, ''); if (!l) return;
    if (l[0] === '!') r.dec.push(l.slice(1).trim());
    else if (l[0] === '@') {
      const m = l.match(/^@\s*([^:]+?)\s*:\s*(.+)$/) || l.match(/^@\s*(\S+)\s+(.+)$/);
      r.act.push(m ? { who: m[1].trim(), what: m[2].trim() } : { who: 'Unassigned', what: l.slice(1).trim() });
    } else if (l[0] === '?') r.q.push(l.slice(1).trim());
    else r.note.push(l);
  });
  return r;
}
const roster = () => E.roster.map((r) => ({ name: r.role_name, group: r.oversight_group, o: text(K.roster(r, 'overseer')), a: text(K.roster(r, 'assistant')), s: text(K.roster(r, 'status')) }));
const hasKind = (k) => M.items.some((i) => i.kind === k);
const fieldLines = (i) => i.field_defs.map((f) => [f[1], text(K.field(i, f[0]))]).filter((x) => x[1]);
function addByOwner(by, i, a) {
  const k = Object.keys(by).find((x) => x.toLowerCase() === a.who.toLowerCase()) || a.who;
  (by[k] = by[k] || []).push(`${a.what}  [${i.letter}]`);
}

/* ---------- the two outputs ---------- */
function buildFull() {
  const m = M.meeting, L = [], P = new Map(M.items.map((i) => [i, parse(get(K.note(i)))])), v = (c) => text(K.meeting(c));
  const hr = (s) => { L.push('', s.toUpperCase(), '-'.repeat(s.length)); };
  L.push(`${m.title.toUpperCase()} — MINUTES`, eventLabel(), [longDate(m.meeting_date), m.location].filter(Boolean).join(' · '),
    'Time: ' + (v('started') || '—') + (v('ended') ? ' to ' + v('ended') : ''), 'Present: ' + (v('present') || '—'));
  if (v('absent')) L.push('Absent / on Zoom: ' + v('absent'));
  if (m.note_taker) L.push('Notes taken by: ' + m.note_taker);
  hr('Decisions'); let any = false;
  P.forEach((p, i) => { if (p.dec.length) { any = true; L.push(`${i.letter}) ${i.title}`); p.dec.forEach((d) => L.push('   • ' + d)); } });
  if (!any) L.push('(none marked)');
  hr('Action items by owner'); const by = {};
  P.forEach((p, i) => p.act.forEach((a) => addByOwner(by, i, a)));
  const owners = Object.keys(by).sort(); if (!owners.length) L.push('(none marked)');
  owners.forEach((o) => { L.push(o); by[o].forEach((x) => L.push('   ☐ ' + x)); });
  if (hasKind('roster')) {
    hr('Department assignments'); let grp = '';
    if (hasDepartments()) E.departments.forEach((d) => {
      if (d.group_key !== grp) { grp = d.group_key; L.push('Under: ' + Committee.GROUPS[grp]); }
      L.push('   ' + d.name + ': ' + (serving(d).map(personText).join('; ') || '— open —') + (d.note ? ` · ${d.note}` : ''));
    }); else roster().forEach((r) => {
      if (r.group !== grp) { grp = r.group; L.push('Under: ' + grp); }
      L.push('   ' + r.name + ': ' + (r.o || '— open —') + (r.a ? ' · Assistant: ' + r.a : '') + (r.s ? `  (${r.s})` : ''));
    });
  }
  hr('Dates and arrangements'); let f = 0;
  M.items.forEach((i) => fieldLines(i).forEach(([label, val]) => { f++; L.push(`${label}: ${val}  [${i.letter}]`); }));
  if (!f) L.push('(none entered)');
  hr('Open questions'); any = false;
  P.forEach((p, i) => p.q.forEach((q) => { any = true; L.push(`   ? ${q}  [${i.letter}]`); }));
  if (!any) L.push('(none marked)');
  hr('Discussion by agenda item');
  P.forEach((p, i) => {
    L.push(`${i.letter}) ${i.title}${i.refs ? `  (${i.refs})` : ''}`);
    if (p.note.length) p.note.forEach((n) => L.push('   - ' + n)); else L.push('   (no discussion notes)');
  });
  if (hasKind('checklist')) {
    hr(E.event.checklist_title); let section = null;
    E.checklist.forEach((c) => {
      if (c.section !== section) { section = c.section; L.push(section); }
      L.push('   ' + (get(K.check(c)) ? '[x] ' : c.status === 'not_applicable' ? '[does not apply] ' : '[ ] ') + c.text + (c.ref ? ` (${c.ref})` : ''));
    });
  }
  return L.join('\n');
}
function buildSummary() {
  const m = M.meeting, L = [], acts = {}, v = (c) => text(K.meeting(c));
  L.push(`${m.title.toUpperCase()} — SUMMARY OF DECISIONS`, `${eventLabel()} · ${longDate(m.meeting_date)}`, 'Present: ' + (v('present') || '—'));
  if (v('absent')) L.push('Absent / on Zoom: ' + v('absent'));
  if (v('started') || v('ended')) L.push('Time: ' + (v('started') || '—') + (v('ended') ? ' to ' + v('ended') : ''));
  M.items.forEach((i) => {
    const p = parse(get(K.note(i))), B = [];
    p.dec.forEach((d) => B.push('   • ' + d));
    // Plain lines always follow the decisions: nothing typed may be left out.
    p.note.forEach((n) => B.push('   - ' + n));
    fieldLines(i).forEach(([label, val]) => B.push(`   • ${label}: ${val}`));
    if (i.kind === 'roster') {
      const open = []; let grp = '';
      if (hasDepartments()) E.departments.forEach((d) => {
        if (!serving(d).length) { open.push(d.name + (d.note ? ` (${d.note})` : '')); return; }
        if (d.group_key !== grp) { grp = d.group_key; B.push(`   Under ${Committee.GROUPS[grp]}:`); }
        B.push('      ' + d.name + ': ' + serving(d).map(personText).join('; '));
      }); else roster().forEach((r) => {
        if (r.s === 'Not needed' && !r.o && !r.a) return;
        if (!r.o && !r.a) { open.push(r.name); return; }
        if (r.group !== grp) { grp = r.group; B.push(`   Under ${grp}:`); }
        B.push('      ' + r.name + ': ' + (r.o || '(overseer open)') + (r.a ? ' · Assistant: ' + r.a : '') + (r.s ? `  (${r.s})` : ''));
      });
      if (open.length) B.push('   Still open: ' + open.join('; '));
    }
    p.act.forEach((a) => { B.push(`   → ${a.who}: ${a.what}`); addByOwner(acts, i, a); });
    p.q.forEach((q) => B.push('   ? Still open: ' + q));
    L.push('', `${i.letter}) ${i.title}`); L.push(...(B.length ? B : ['   (nothing to record)']));
  });
  const owners = Object.keys(acts).sort();
  if (owners.length) { L.push('', 'WHO IS DOING WHAT', '-----------------'); owners.forEach((o) => { L.push(o); acts[o].forEach((x) => L.push('   ☐ ' + x)); }); }
  return L.join('\n');
}

let mode = 'summary';
function build(m) {
  if (m) mode = m;
  const full = mode === 'full';
  $('minutes').value = full ? buildFull() : buildSummary();
  $('out').classList.add('on');
  $('outTitle').textContent = full ? 'Full minutes (my record)' : 'Summary to send';
  $('sumBtn').setAttribute('aria-pressed', !full); $('fullBtn').setAttribute('aria-pressed', full);
  $('outMsg').textContent = 'Built ' + clock() + (full ? '. Includes discussion notes and the checklist.' : '. Everything you typed, with decisions first in each item.');
  // Store the "@Name:" lines as action items once there is a connection.
  ls.set('mn:a:' + M.id, M.items.flatMap((i) => parse(get(K.note(i))).act.map((a) => ({ agenda_item_id: i.id, owner: a.who, text: a.what }))));
  schedule();
}
/* ---------- the final summary the committee sees ---------- */
// Text typed here is kept on this device (mn:s:<meeting id>) until it is saved.
let sum = null; // { id: meeting id, row: saved row or null, loaded }
const typedSummary = () => ls.get('mn:s:' + M.id);
function showSummary() {
  if (!M) return;
  if (!sum || sum.id !== M.id) { sum = { id: M.id, row: null, loaded: false }; $('sumNotice').hidden = true; }
  const typed = typedSummary(), row = sum.row, box = $('sumText'), v = typed ? typed.v : row ? row.body : '';
  if (box.value !== v) box.value = v;
  const shared = row && row.shared_at;
  $('shareBtn').textContent = shared ? 'Save and update for the committee' : 'Share with committee';
  $('draftBtn').hidden = !!shared; $('unshareBtn').hidden = !shared;
  $('sumState').textContent = (shared ? `The committee can read this. Shared ${new Date(row.shared_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}.` : 'Only you can see this until you press Share with committee.') + (typed ? ' You have changes that are not saved yet.' : '');
  if (typed && sum.loaded && (row ? row.body : '') !== typed.b) {
    $('sumNotice').innerHTML = '<details><summary>The saved summary changed after you started typing. Your text is in the box. Show the saved one.</summary><pre></pre></details>';
    $('sumNotice').querySelector('pre').textContent = row ? row.body : '(empty)'; $('sumNotice').hidden = false;
  } else $('sumNotice').hidden = true;
}
async function refreshSummary(id) {
  try {
    const { data, error } = await ask(sb.from('meeting_summaries').select('*').eq('meeting_id', id).maybeSingle());
    if (error || !M || M.id !== id) return;
    sum = { id, row: data, loaded: true }; showSummary();
  } catch (e) { /* the text on this device stays */ }
}
async function saveSummary(change, done) {
  const body = $('sumText').value, id = M.id, msg = $('sumMsg');
  if (!hasSession || !sum.loaded) { msg.textContent = 'No connection. Your text is kept on this device.'; refreshSummary(id); return; }
  if (change.shared_at && !body.trim()) { msg.textContent = 'The box is empty.'; return; }
  msg.textContent = 'Saving…';
  try {
    // Save only over the version seen here, so a newer one is never replaced unseen.
    const q = sum.row ? sb.from('meeting_summaries').update({ body, ...change }).eq('id', sum.row.id).eq('updated_at', sum.row.updated_at)
      : sb.from('meeting_summaries').insert({ event_id: M.meeting.event_id, meeting_id: id, body, ...change });
    const { data, error } = await ask(q.select());
    if (M && M.id === id && data && data.length) {
      const t = ls.get('mn:s:' + id); if (t && t.v === body) ls.del('mn:s:' + id); else if (t) ls.set('mn:s:' + id, { v: t.v, b: body });
      sum.row = data[0]; showSummary(); msg.textContent = done + ' ' + clock(); return;
    }
    if (error) console.warn('Summary not saved:', error.message);
    msg.textContent = 'Not saved: it was changed somewhere else. Compare the two below, then press the button again.';
    ls.set('mn:s:' + id, { v: body, b: sum.row ? sum.row.body : '' }); await refreshSummary(id);
  } catch (e) { msg.textContent = 'No connection. Your text is kept on this device.'; }
}
const fileName = () => `${M.meeting.title.replace(/\s+meeting$/i, '')} ${mode === 'full' ? 'minutes' : 'summary'} ${M.meeting.meeting_date}.txt`.replace(/[\\/:*?"<>|]/g, '-');

/* ---------- events ---------- */
document.addEventListener('input', onEdit);
document.addEventListener('change', onEdit);
function onEdit(e) {
  const k = e.target.dataset && e.target.dataset.k; if (!k || !(M || X)) return;
  const v = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  if (v === get(k)) return; // "change" repeats what "input" already stored
  edit(k, v); marks();
}
$('nav').addEventListener('click', (e) => {
  const a = e.target.closest('[data-nav]'); if (!a) return;
  e.preventDefault(); $('item-' + a.dataset.nav).scrollIntoView({ behavior: 'smooth' });
});
document.addEventListener('click', (e) => {
  const act = e.target.dataset && e.target.dataset.act;
  if (act === 'signin') showSignIn(); else if (act === 'home') location.hash = '';
});
for (const b of ['backBtn', 'eBackBtn']) $(b).addEventListener('click', () => { location.hash = ''; });
$('newBtn').addEventListener('click', openNewForm);
$('nCancel').addEventListener('click', closeNewForm);
$('nEvent').addEventListener('change', eventChoice);
$('nAgenda').addEventListener('input', countItems);
$('newForm').addEventListener('submit', createMeeting);
$('buildBtn').addEventListener('click', () => { build(); $('out').scrollIntoView({ behavior: 'smooth' }); });
$('sumBtn').addEventListener('click', () => build('summary'));
$('fullBtn').addEventListener('click', () => build('full'));
$('copyBtn').addEventListener('click', async () => {
  const m = $('minutes');
  try { await navigator.clipboard.writeText(m.value); $('outMsg').textContent = 'Copied.'; } catch (e) { m.focus(); m.select(); $('outMsg').textContent = 'Could not copy automatically — text is selected, press Ctrl/Cmd+C.'; }
});
$('dlBtn').addEventListener('click', () => {
  const a = document.createElement('a'), url = URL.createObjectURL(new Blob([$('minutes').value], { type: 'text/plain;charset=utf-8' }));
  a.href = url; a.download = fileName(); document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  $('outMsg').textContent = 'Downloaded ' + a.download;
});
$('sumText').addEventListener('input', () => { const t = typedSummary(); ls.set('mn:s:' + M.id, { v: $('sumText').value, b: t ? t.b : sum.row ? sum.row.body : '' }); showSummary(); });
$('useBtn').addEventListener('click', () => {
  if ($('sumText').value.trim() && !window.confirm('Replace the text in this box with the summary built from your notes?')) return;
  $('sumText').value = buildSummary(); $('sumText').dispatchEvent(new Event('input', { bubbles: true }));
  $('sumMsg').textContent = 'This has every line you typed. Take out anything private before you share it.';
});
$('draftBtn').addEventListener('click', () => saveSummary({}, 'Draft saved'));
$('shareBtn').addEventListener('click', () => saveSummary({ shared_at: sum.row && sum.row.shared_at ? sum.row.shared_at : new Date().toISOString() }, 'Shared'));
$('unshareBtn').addEventListener('click', () => saveSummary({ shared_at: null }, 'The committee can no longer read it.'));
$('printBtn').addEventListener('click', () => { $('printArea').textContent = $('minutes').value; document.body.classList.add('printing'); window.print(); });
window.addEventListener('afterprint', () => document.body.classList.remove('printing'));

window.addEventListener('hashchange', () => { if (signedInBefore()) route(); });
window.addEventListener('online', () => { failed = false; mustCheck = true; status(); wake(); });
window.addEventListener('offline', status);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { if (waiting()) flush(); } else wake(); });
// Another tab on this device saved something: show it here too.
window.addEventListener('storage', (e) => {
  if (!e.key) return;
  if (e.key === 'mn:user' && !e.newValue) { location.reload(); return; }
  if (e.key.startsWith('mn:d:')) { const k = e.key.slice(5), d = e.newValue && JSON.parse(e.newValue); if (d) D.set(k, d); else D.delete(k); showValues(); status(); }
  if (M && e.newValue && e.key === 'mn:m:' + M.id) { M = JSON.parse(e.newValue); showValues(); }
  if (E && e.newValue && e.key === 'mn:ev:' + E.id) { E = JSON.parse(e.newValue); showValues(); }
  if (X && e.newValue && e.key === 'mn:ea:' + X.id) { X = JSON.parse(e.newValue); showValues(); }
});
let lastWake = 0;
async function wake() {
  if (!signedInBefore() || Date.now() - lastWake < 1500) return;
  lastWake = Date.now();
  if (!hasSession) await readSession();
  const before = JSON.stringify(access); await refreshAccess();
  if (JSON.stringify(access) !== before) { route(); return; }
  if (role() !== 'owner' || committeeHash()) { Committee.refresh(); if (role() === 'owner' && waiting()) flush(); return; }
  if (waiting()) await flush();
  const id = currentId(), ev = currentEventId(); if (id) refreshMeeting(id); else if (ev) refreshEvent(ev); else if (!$('home').hidden) refreshHome();
}

/* ---------- sign in and out ---------- */
const signedInBefore = () => !!ls.get('mn:user');
let booting = true;

async function readSession() {
  if (!sb) return false;
  try { const { data } = await sb.auth.getSession(); hasSession = !!(data && data.session); if (hasSession) ls.set('mn:user', data.session.user.email); } catch (e) { hasSession = false; }
  return hasSession;
}
function showSignIn(msg) { $('signinMsg').textContent = msg || ''; $('email').value = ls.get('mn:user') || ''; show('signin'); }
$('signinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('signinBtn'), msg = $('signinMsg');
  if (!sb) { msg.textContent = 'No connection. Reload the page when you are online.'; return; }
  btn.disabled = true; msg.textContent = 'Sending…';
  const { error } = await sb.auth.signInWithOtp({ email: $('email').value.trim(), options: { shouldCreateUser: false, emailRedirectTo: location.origin + location.pathname } });
  btn.disabled = false;
  if (!error) msg.textContent = 'Check your email and open the link on this device. You can close this tab.';
  else if (error.status === 429) msg.textContent = 'Too many sign-in emails were sent. Use the last one you received, or try again in an hour.';
  else if (error.status >= 400 && error.status < 500) msg.textContent = 'That email cannot sign in here.';
  else msg.textContent = 'Could not send the email. Check the connection and try again.';
});
$('googleBtn').addEventListener('click', async () => {
  if (!sb) { $('signinMsg').textContent = 'No connection. Reload the page when you are online.'; return; }
  $('signinMsg').textContent = 'Opening Google…';
  const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname, queryParams: { prompt: 'select_account' } } });
  if (error) $('signinMsg').textContent = 'Could not open Google. Check the connection and try again.';
});
// A reply that arrives after signing out must not put anything back on the device.
function forgetSession() { hasSession = false; access = { owner: false, events: [] }; Committee.close(); }
// Someone else signing out on the owner's device must not take unsaved notes with him.
async function signOutMember() {
  try { await sb.auth.signOut({ scope: 'local' }); } catch (e) { /* cleared below */ }
  forgetSession();
  const keep = waiting() || ls.keys('mn:s:').length;
  for (const k of [...(keep ? ['mn:user', 'mn:access', ...ls.keys('mn:co:')] : ls.keys('mn:')), ...ls.keys(AUTH_STORE)]) ls.del(k);
  location.replace(location.pathname);
}
$('nlSignout').addEventListener('click', signOutMember);
$('signoutBtn').addEventListener('click', async () => {
  const btn = $('signoutBtn'); btn.disabled = true;
  if (ls.keys('mn:s:').length) {
    btn.disabled = false; $('homeBanner').textContent = 'A meeting summary has changes that are not saved. Open the meeting and save them, then sign out.';
    $('homeBanner').hidden = false; $('homeBanner').dataset.copy = '1'; return;
  }
  if (waiting()) { mustCheck = true; await flush(); }
  if (waiting()) {
    btn.disabled = false;
    $('homeBanner').textContent = 'Some notes have not synced yet, so you are still signed in. Connect to the internet, then sign out.';
    $('homeBanner').hidden = false; return;
  }
  try { await sb.auth.signOut({ scope: 'local' }); } catch (e) { /* cleared below */ }
  forgetSession();
  for (const k of [...ls.keys('mn:'), ...ls.keys(AUTH_STORE)]) ls.del(k);
  location.replace(location.pathname);
});

async function boot() {
  loadPending();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  Committee.init({ sb, ask, ls, esc, $, show, clock, hasSession: () => hasSession, signIn: () => showSignIn(), signOut: () => (role() === 'owner' ? (location.hash = '') : signOutMember()), lost: async () => { await refreshAccess(); route(); }, reloadAccess: async () => { await refreshAccess(); return access; } });
  const landing = landedWith.has('access_token');
  // Show the local copy at once; the connection may be slow or absent.
  if (signedInBefore() && role() && !landing && !landedWith.has('error')) route();
  await readSession();
  await refreshAccess();
  booting = false;
  if (sb) sb.auth.onAuthStateChange((event, session) => {
    const was = hasSession; hasSession = !!session;
    if (session) ls.set('mn:user', session.user.email);
    status();
    if (!was && hasSession) setTimeout(wake, 0);
  });
  if (landing || landedWith.has('error')) history.replaceState(null, '', location.pathname);
  if (!hasSession && (landedWith.has('error') || !signedInBefore())) {
    const bad = landedWith.has('error'), oldLink = landedWith.get('error_code') === 'otp_expired';
    showSignIn(oldLink ? 'That link has expired or was already used. Send a new one.' : bad ? 'Sign-in did not finish. Please try again.' : '');
    return;
  }
  status(); route();
  if (waiting()) flush();
}
boot();
})();
