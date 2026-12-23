/* Committee pages: checklist, role lists, follow-ups, departments, shared
   summaries, activity and the members screen. Generic code only: every name and
   item comes from the database.

   How a change is saved
   ---------------------
   Only the fields that changed are sent, and only if the row is still the version
   on screen. If someone else changed the row meanwhile: a different field keeps
   both changes, the same field stops and shows both. Nothing is replaced silently.
   The database records who and when, so the page cannot get that wrong. */
window.Committee = (() => {
'use strict';

const GROUPS = { coordinator: 'Coordinator', program: 'Program', rooming: 'Rooming', other: 'Other' };
const POSITIONS = { overseer: 'Overseer', assistant_1: '1st assistant', assistant_2: '2nd assistant', assistant_3: '3rd assistant', keyman: 'Keyman', crew: 'Crew', office: 'Office', backup: 'Backup', former: 'Not serving' };
const CONTACT = { not_contacted: 'Not contacted', contacted: 'Contacted', accepted: 'Accepted', declined: 'Declined' };
const STATUS = { not_started: 'Not started', in_progress: 'In progress', done: 'Done', not_applicable: 'Does not apply' };
const SECTIONS = ['Before the convention', 'During the convention', 'After the convention'];
const TABS = { checklist: 'Checklist', role: 'My role', 'follow-ups': 'Follow-ups', departments: 'Departments' };
const PAGES = { ...TABS, meetings: 'Meetings', activity: 'Activity', members: 'Members' };
const REFRESH = 20000, PAGE = 50;

const place = Object.keys(POSITIONS);
const byPlace = (a, b) => place.indexOf(a.position_key) - place.indexOf(b.position_key) || a.sort_order - b.sort_order || a.name.localeCompare(b.name);
const byPosition = (a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at);

let X;                    // helpers handed over by app.js
let access = null, ev = null, tab = null, item = null;
let S = null;             // everything on the four tabs, as last read from the database
let mine = false, roleList = null, timer = null, stale = false, said = null;
let pages = {};           // meetings, activity and members data, read when opened

const $ = (id) => document.getElementById(id);
const esc = (s) => X.esc(s);
const me = () => ev && ev.member;
const isOwner = () => access.owner;
const member = (id) => S.members.find((m) => m.id === id);
const today = () => new Date().toLocaleDateString('sv-SE');
const day = (iso, year) => new Date(iso.length === 10 ? iso + 'T12:00' : iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(year || iso.slice(0, 4) !== today().slice(0, 4) ? { year: 'numeric' } : {}) });
const moment = (iso) => `${day(iso)}, ${new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
const nameOf = (id, saved) => (member(id) || {}).display_name || saved || 'Someone';
const names = (list) => (list.length < 3 ? list.join(' and ') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/* ---------- reading ---------- */
const TABLES = { members: 'members', checklist: 'checklist_entries', checkOwners: 'checklist_owners', actions: 'action_items', actionOwners: 'action_item_owners', departments: 'departments', people: 'department_people' };
const listOf = (table) => Object.keys(TABLES).find((k) => TABLES[k] === table);
async function rows(query) {
  const { data, error } = await X.ask(query);
  if (error) throw new Error(error.message);
  return data;
}
async function load() {
  const id = ev.id;
  const got = await Promise.all(Object.values(TABLES).map((t) => rows(X.sb.from(t).select('*').eq('event_id', id).order('id'))));
  if (!ev || ev.id !== id) return false;
  const next = { event: id }; Object.keys(TABLES).forEach((k, i) => { next[k] = got[i]; });
  const changed = JSON.stringify(next) !== JSON.stringify(S);
  S = next; X.ls.set('mn:co:' + id, S);
  return changed;
}
// Reads again and redraws, but never while someone is filling something in.
const busy = () => $('cDialog').open || ($('cBody').contains(document.activeElement) && /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName) && document.activeElement.type !== 'checkbox');
async function refresh() {
  if (!ev || $('committee').hidden) return;
  clearTimeout(timer);
  const at = ev.id;
  // While someone is filling something in, what is on screen must stay what gets compared.
  if (busy()) { timer = setTimeout(tick, 3000); return; }
  try {
    if (!X.hasSession()) throw new Error('signed out');
    const changed = await load();
    if (!ev || ev.id !== at) return;
    // Every member can read the list of members. An empty one means access was taken away.
    if (!isOwner() && !S.members.length) { S = null; X.ls.del('mn:co:' + at); ev = null; X.lost(); return; }
    online(true);
    if (!TABS[tab]) await loadPage();
    if (changed || stale || !TABS[tab]) { if (busy()) stale = true; else draw(); }
  } catch (e) { online(false); if (!S) $('cBody').innerHTML = '<p class="mute pad">No connection. The page will appear when it returns.</p>'; }
  clearTimeout(timer); timer = setTimeout(tick, REFRESH);
}
function tick() { if (document.visibilityState === 'visible') refresh(); else timer = setTimeout(tick, REFRESH); }
function online(ok) {
  $('cStatus').textContent = ok ? '' : X.hasSession() ? 'No connection' : 'Signed out';
  $('cStatus').classList.toggle('off', !ok);
  if (!X.hasSession()) { $('cBanner').innerHTML = 'You are signed out. <button data-act="signin">Sign in</button>'; $('cBanner').hidden = false; }
  else if (ok && !said) $('cBanner').hidden = true;
}
function say(msg) {
  clearTimeout(said); $('cBanner').textContent = msg; $('cBanner').hidden = false;
  said = setTimeout(() => { said = null; $('cBanner').hidden = true; }, 12000);
}

/* ---------- saving ---------- */
function put(table, row) {
  const list = S[listOf(table)], i = list.findIndex((r) => r.id === row.id);
  if (i < 0) list.push(row); else list[i] = row;
  X.ls.set('mn:co:' + ev.id, S);
}
// seen: the row as it was on screen. Returns { ok }, { gone } or { clash: [fields], fresh, by }.
async function save(table, seen, patch) {
  let base = seen;
  for (let i = 0; i < 6; i++) {
    const done = await rows(X.sb.from(table).update(patch).eq('id', seen.id).eq('updated_at', base.updated_at).select());
    if (done.length) { put(table, done[0]); return { ok: true }; }
    const [fresh] = await rows(X.sb.from(table).select('*').eq('id', seen.id));
    if (!fresh) return { gone: true };
    put(table, fresh);
    const clash = Object.keys(patch).filter((k) => fresh[k] !== seen[k] && fresh[k] !== patch[k]);
    if (clash.length) {
      const [last] = await rows(X.sb.from('activity_log').select('actor_name').eq('entity_id', seen.id).in('field', clash).order('created_at', { ascending: false }).limit(1));
      return { clash, fresh, by: last ? last.actor_name : 'Someone' };
    }
    patch = Object.fromEntries(Object.entries(patch).filter(([k, v]) => fresh[k] !== v));
    if (!Object.keys(patch).length) return { ok: true };
    base = fresh;
  }
  throw new Error('busy');
}
const failure = (e) => { console.warn('Not saved:', e.message); return 'Not saved. Check the connection and try again.'; };
const FIELD = { status: 'the status', contact_status: 'the status', done: 'this', text: 'the wording', note: 'the note', due_date: 'the due date', section: 'the section', ref: 'the reference', name: 'the name', duty: 'the duty', position_key: 'the position', department_id: 'the department', group_key: 'the group' };
function show(k, v) {
  if (k === 'status') return STATUS[v]; if (k === 'contact_status') return CONTACT[v]; if (k === 'position_key') return POSITIONS[v];
  if (k === 'group_key') return GROUPS[v]; if (k === 'done') return v ? 'Done' : 'Not done'; if (k === 'due_date') return v ? day(v) : 'none';
  if (k === 'department_id') return (S.departments.find((d) => d.id === v) || {}).name || 'another department';
  return v || 'empty';
}
// One tap: a checkbox or a status menu.
async function quick(table, row, patch) {
  try {
    const r = await save(table, row, patch), k = Object.keys(patch)[0];
    if (r.clash) say(`${r.by} changed this to “${show(k, r.fresh[k])}” just before you. Yours was not saved. Look at it and change it again if you need to.`);
    else if (r.gone) say('This was removed by someone else.');
  } catch (e) { say(failure(e)); }
  draw();
}

/* ---------- drawing ---------- */
function draw() {
  stale = false;
  if (!S || !ev) return;
  $('cHome').hidden = !isOwner();
  $('cEvent').textContent = ev.short_name || ev.name;
  document.title = `${PAGES[tab]} — ${ev.short_name || ev.name}`;
  const link = (t, label) => `<a href="#c=${ev.id}/${t}" ${tab === t ? 'aria-current="page"' : ''}>${label}</a>`;
  const events = access.events.length > 1 ? `<select id="cPick" aria-label="Event">${access.events.map((e) => `<option value="${e.id}" ${e.id === ev.id ? 'selected' : ''}>${esc(e.short_name || e.name)}</option>`).join('')}</select>` : '';
  $('cLinks').innerHTML = limited() ? events + '<button data-do="signout">Sign out</button>' : link('meetings', 'Meetings') + link('activity', 'Activity') + (isOwner() ? link('members', 'Members') + events : events + '<button data-do="signout">Sign out</button>');
  $('cTabs').innerHTML = Object.entries(TABS).filter(([t]) => !limited() || t === 'departments').map(([t, label]) => link(t, label)).join('');
  $('cBody').innerHTML = { checklist: () => checklistPage('committee'), role: rolePage, 'follow-ups': followPage, departments: departmentPage, meetings: meetingsPage, activity: activityPage, members: membersPage }[tab]();
}
const limited = () => !isOwner() && me() && me().access === 'department';

const ownersOf = (row, table) => (table === 'checklist_entries' ? S.checkOwners.filter((o) => o.checklist_entry_id === row.id) : S.actionOwners.filter((o) => o.action_item_id === row.id));
const ownerNames = (row, table) => S.members.filter((m) => ownersOf(row, table).some((o) => o.member_id === m.id)).sort(byPosition).map((m) => m.display_name);
const isMine = (row, table) => me() && ownersOf(row, table).some((o) => o.member_id === me().id);
const closed = (c) => c.status === 'done' || c.status === 'not_applicable';
const late = (c) => c.due_date && c.due_date < today() && !closed(c);

function checkRow(c, late_) {
  const who = ownerNames(c, 'checklist_entries');
  const facts = [
    c.status === 'in_progress' ? '<span class="pill">In progress</span>' : '',
    c.status === 'not_applicable' ? '<span class="pill done">Does not apply</span>' : '',
    c.due_date && !closed(c) ? `<span class="${late(c) ? 'late' : ''}">${late(c) ? 'Overdue, was due' : 'Due'} ${esc(day(c.due_date))}</span>` : '',
    who.length ? `<span>${esc(names(who))}</span>` : '',
    c.ref ? `<span>CO-1 ${esc(c.ref)}</span>` : '',
  ].join('');
  return `<li class="it ${closed(c) ? 'closed' : ''} ${late_ ? 'over' : ''}" data-id="${c.id}"><input type="checkbox" id="k_${c.id}" data-check="checklist_entries" ${c.status === 'done' ? 'checked' : ''}>
    <div><label for="k_${c.id}">${esc(c.text)}</label>
    ${c.status === 'done' && c.status_at ? `<p class="by">Done by ${esc(nameOf(c.status_by, c.status_by_name))}, ${esc(day(c.status_at))}</p>` : ''}
    ${facts ? `<p class="facts">${facts}</p>` : ''}${c.note ? `<p class="note">${esc(c.note)}</p>` : ''}</div>
    <button data-do="edit-check" aria-label="Edit: ${esc(c.text)}">Edit</button></li>`;
}
function checklistPage(key, head = `<h1>${esc(ev.checklist_title || 'Checklist')}</h1>`) {
  const all = S.checklist.filter((c) => c.list_key === key).sort(byPosition);
  const counted = all.filter((c) => c.status !== 'not_applicable'), done = counted.filter((c) => c.status === 'done').length;
  const list = mine ? all.filter((c) => isMine(c, 'checklist_entries')) : all, over = list.filter(late).sort((a, b) => a.due_date.localeCompare(b.due_date));
  const sections = [...new Set([...SECTIONS, ...all.map((c) => c.section)])];
  return `${head}
    <div class="prog"><progress max="${counted.length || 1}" value="${done}" aria-label="Progress"></progress><span>${done} of ${counted.length} done</span></div>
    <div class="acts">${me() ? `<div class="seg" role="group" aria-label="Show"><button data-do="all" aria-pressed="${!mine}">Everyone</button><button data-do="mine" aria-pressed="${mine}">Mine</button></div>` : '<span></span>'}<button data-do="add-check" data-list="${key}">+ Add an item</button></div>
    ${over.length ? `<section class="card overdue"><h2>Overdue</h2><ul class="its">${over.map((c) => checkRow(c, true)).join('')}</ul></section>` : ''}
    ${sections.map((s) => { const part = list.filter((c) => c.section === s && !over.includes(c)); return part.length ? `<section class="card"><h2>${esc(s || 'Other')}</h2><ul class="its">${part.map((c) => checkRow(c)).join('')}</ul></section>` : ''; }).join('')}
    ${list.length ? '' : `<p class="mute pad">${mine ? 'Nothing here has your name on it yet. Press Edit on an item to add yourself.' : 'Nothing on this list yet.'}</p>`}`;
}
function rolePage() {
  const lists = ['coordinator', 'program', 'rooming'];
  if (!roleList) roleList = me() && lists.includes(me().group_key) ? me().group_key : 'coordinator';
  const own = me() && me().group_key === roleList;
  return checklistPage(roleList, `<h1>${own ? 'My role' : GROUPS[roleList] + ' role'}</h1>
    <div class="seg wide" role="group" aria-label="Role">${lists.map((l) => `<button data-do="role" data-list="${l}" aria-pressed="${l === roleList}">${GROUPS[l]}</button>`).join('')}</div>`);
}

function followRow(a, person) {
  const box = `f_${a.id}_${person.replace(/\W+/g, '-')}`;
  const others = ownerNames(a, 'action_items').filter((n) => n !== person);
  return `<li class="it ${a.done ? 'closed' : ''}" data-id="${a.id}"><input type="checkbox" id="${esc(box)}" data-check="action_items" ${a.done ? 'checked' : ''}>
    <div><label for="${esc(box)}">${esc(a.text)}</label>
    ${a.done ? `<p class="by">Done by ${esc(nameOf(a.done_by, a.done_by_name))}${a.done_at ? ', ' + esc(day(a.done_at)) : ''}</p>` : ''}
    <p class="facts">${others.length ? `<span>With ${esc(names(others))}</span>` : ''}<span>${a.meeting_label ? 'From ' + esc(a.meeting_label) : 'Added ' + esc(day(a.created_at))}</span></p></div>
    <button data-do="edit-follow" aria-label="Edit: ${esc(a.text)}">Edit</button></li>`;
}
function followPage() {
  const open = S.actions.filter((a) => !a.done).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.text.localeCompare(b.text));
  const done = S.actions.filter((a) => a.done).sort((a, b) => (b.done_at || '').localeCompare(a.done_at || ''));
  // One heading per person. The person looking comes first; names that are not members follow.
  const people = [...S.members].sort((a, b) => (me() ? (b.id === me().id) - (a.id === me().id) : 0) || byPosition(a, b));
  const groups = people.map((m) => [m.display_name, open.filter((a) => ownersOf(a, 'action_items').some((o) => o.member_id === m.id))]);
  for (const a of open) if (!ownersOf(a, 'action_items').length) { const n = a.owner && a.owner !== 'Unassigned' ? a.owner : 'No one yet'; const g = groups.find((x) => x[0] === n); if (g) g[1].push(a); else groups.push([n, [a]]); }
  return `<h1>Follow-ups</h1><div class="acts"><span class="mute">${open.length} open</span><button data-do="add-follow">+ Add a follow-up</button></div>
    ${groups.filter((g) => g[1].length).map(([n, list]) => `<section class="card"><h2>${esc(n)}</h2><ul class="its">${list.map((a) => followRow(a, n)).join('')}</ul></section>`).join('') || '<p class="mute pad">Nothing is open.</p>'}
    ${done.length ? `<details class="card" id="fDone"><summary>Done (${done.length})</summary><ul class="its">${done.map((a) => followRow(a, '')).join('')}</ul></details>` : ''}`;
}

function personRow(p, backups) {
  const openPlace = p.contact_status === 'declined' && !['backup', 'former'].includes(p.position_key);
  return `<li class="person ${p.position_key === 'former' ? 'closed' : ''}" data-id="${p.id}"><div class="pn"><strong>${esc(p.name)}</strong><small>${esc([POSITIONS[p.position_key], p.duty].filter(Boolean).join(', '))}</small></div>
    <select data-contact class="st ${p.contact_status}" aria-label="${esc(p.name)}: contact status">${Object.entries(CONTACT).map(([v, l]) => `<option value="${v}" ${v === p.contact_status ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <button data-do="edit-person" aria-label="Edit ${esc(p.name)}">Edit</button>
    ${p.status_at ? `<p class="by">${CONTACT[p.contact_status]}, set by ${esc(nameOf(p.status_by, p.status_by_name))}, ${esc(day(p.status_at))}</p>` : ''}${p.note ? `<p class="note">${esc(p.note)}</p>` : ''}
    ${openPlace ? `<div class="fill">${backups.length ? `<span>${POSITIONS[p.position_key]} is open. Move in:</span>${backups.map((b) => `<button class="primary" data-do="fill" data-backup="${b.id}">${esc(b.name)}</button>`).join('')}` : `<span>${POSITIONS[p.position_key]} is open and there is no backup.</span>`}</div>` : ''}</li>`;
}
function departmentPage() {
  const lead = (g) => { const [a, ...rest] = S.members.filter((m) => m.group_key === g).sort(byPosition); return a ? `${a.display_name}${rest.length ? ', with ' + names(rest.map((m) => m.display_name)) : ''}` : ''; };
  return `<h1>Departments</h1>${limited() ? '' : '<div class="acts"><span></span><button data-do="add-dept">+ Add a department</button></div>'}
    ${Object.keys(GROUPS).map((g) => {
    const deps = S.departments.filter((d) => d.group_key === g).sort(byPosition); if (!deps.length) return '';
    return `<section class="grp"><h2>${esc(GROUPS[g])}${lead(g) && g !== 'other' ? `<small>${esc(lead(g))}</small>` : ''}</h2>${deps.map((d) => {
      const all = S.people.filter((p) => p.department_id === d.id).sort(byPlace), on = all.filter((p) => p.position_key !== 'former'), counted = on.filter((p) => p.position_key !== 'backup');
      const backups = on.filter((p) => p.position_key === 'backup' && p.contact_status !== 'declined'), gone = all.filter((p) => p.position_key === 'former');
      return `<section class="card dept" data-dept="${d.id}"><header><h3>${esc(d.name)}</h3>${counted.length ? `<span class="pill">${counted.filter((p) => p.contact_status === 'accepted').length} of ${counted.length} accepted</span>` : ''}</header>
        ${d.note ? `<p class="note">${esc(d.note)}</p>` : ''}<ul class="its">${on.map((p) => personRow(p, backups)).join('')}</ul>
        ${gone.length ? `<details><summary>Not serving (${gone.length})</summary><ul class="its">${gone.map((p) => personRow(p, [])).join('')}</ul></details>` : ''}
        <div class="acts"><button data-do="add-person">+ Add a person</button>${limited() ? '' : `<button data-do="edit-dept" aria-label="Edit ${esc(d.name)}">Edit department</button>`}</div></section>`;
    }).join('')}</section>`;
  }).join('')}${S.departments.length ? '' : '<p class="mute pad">No departments yet.</p>'}`;
}

/* ---------- meetings, activity, members ---------- */
async function loadPage() {
  if (tab === 'meetings') pages.meetings = await rows(X.sb.from('meeting_summaries').select('id, title, meeting_date, body, shared_at').eq('event_id', ev.id).not('shared_at', 'is', null).order('meeting_date', { ascending: false }));
  if (tab === 'activity') pages.activity = await rows(X.sb.from('activity_log').select('*').eq('event_id', ev.id).order('created_at', { ascending: false }).limit((pages.shown = pages.shown || PAGE) + 1));
  if (tab === 'members' && isOwner()) pages.logins = await rows(X.sb.from('member_logins').select('*').eq('event_id', ev.id));
}
const loading = '<p class="mute pad">Loading…</p>';
function meetingsPage() {
  const list = pages.meetings; if (!list) return '<h1>Meetings</h1>' + loading;
  const one = item && list.find((m) => m.id === item);
  if (one) return `<p><a href="#c=${ev.id}/meetings">All meetings</a></p><h1>${esc(one.title)}</h1><p class="mute">${esc(day(one.meeting_date, true))}</p><section class="card"><div class="summary">${esc(one.body)}</div></section>`;
  return `<h1>Meetings</h1>${list.map((m) => `<a class="card mrow" href="#c=${ev.id}/meetings/${m.id}"><span class="when">${esc(day(m.meeting_date, true))}</span><span class="what"><strong>${esc(m.title)}</strong></span></a>`).join('') || '<p class="mute pad">No summaries have been shared yet.</p>'}`;
}
function sentence(a) {
  const label = `<b>${esc(a.entity_label)}</b>`, was = a.old_value, now = a.new_value, f = a.field;
  const kind = { checklist_entries: 'the item', action_items: 'the follow-up', departments: 'the department', department_people: '', meeting_summaries: 'the summary of' }[a.entity_type] || '';
  if (a.action === 'added') return `added ${kind} ${label}`;
  if (a.action === 'removed') return `removed ${kind} ${label}`;
  if (a.action === 'shared') return `shared ${kind} ${label}`;
  if (a.action === 'unshared') return `stopped sharing ${kind} ${label}`;
  if (a.action === 'person_added') return `gave ${kind} ${label} to ${esc(now)}`;
  if (a.action === 'person_removed') return `took ${esc(was)} off ${kind} ${label}`;
  if (f === 'status') return `set ${label} to ${esc(STATUS[now])} <span class="was">was ${esc(STATUS[was])}</span>`;
  if (f === 'done') return now ? `marked ${label} Done` : `unchecked ${label} <span class="was">was Done</span>`;
  return `changed ${FIELD[f] || esc(f)} ${a.entity_type === 'department_people' ? 'for' : 'on'} ${label} to “${esc(show(f, now))}” <span class="was">was “${esc(show(f, was))}”</span>`;
}
function activityPage() {
  const list = pages.activity; if (!list) return '<h1>Activity</h1>' + loading;
  return `<h1>Activity</h1>${list.length ? `<ul class="card log">${list.slice(0, pages.shown).map((a) => `<li><p><strong>${esc(nameOf(a.actor_member_id, a.actor_name))}</strong> ${sentence(a)}</p><time>${esc(moment(a.created_at))}</time></li>`).join('')}</ul>` : '<p class="mute pad">Nothing yet. Every change on these pages will be listed here.</p>'}${list.length > pages.shown ? '<p><button data-do="more">Show more</button></p>' : ''}`;
}
function invite(m, email) {
  const from = me() ? me().display_name : '';
  return `Hello ${m.display_name.split(' ')[0]},\n\nHere is our committee page for ${ev.short_name || ev.name}:\n${location.origin}${location.pathname}\n\nOpen the link and press “Sign in with Google”. Use this account: ${email}\n\nThe first time, it will ask if you are ${m.display_name}. Press “Yes, that's me”.${from ? `\n\n${from}` : ''}`;
}
function membersPage() {
  if (!isOwner()) return '<p class="mute pad">Only the owner can open this page.</p>';
  if (!pages.logins) return '<h1>Members</h1>' + loading;
  return `<h1>Members</h1><p class="mute">Type each person's Google email and press Save. Then copy the message and send it yourself. Nothing is sent from here.</p>
    ${[...S.members].sort(byPosition).map((m) => {
    const l = pages.logins.find((x) => x.member_id === m.id);
    return `<section class="card mem" data-id="${m.id}"><header><div><h2>${esc(m.display_name)}</h2><p class="mute">${esc([m.role_title, GROUPS[m.group_key] + ' group'].filter(Boolean).join(' · '))}</p></div><button data-do="edit-member">Edit</button></header>
      ${m.access === 'owner' ? '<p class="by">Owner. You can already sign in.</p>' : `<form data-email><label for="e_${m.id}">Google email</label><div class="line"><input id="e_${m.id}" type="email" required autocomplete="off" autocapitalize="none" value="${esc(l ? l.email : '')}"><button class="primary">Save</button></div></form>
      ${l ? `<p class="by">${m.confirmed_at ? `Signed in and confirmed ${esc(day(m.confirmed_at))}` : 'Has not signed in yet'}</p>
        <label for="i_${m.id}">Message to send</label><textarea id="i_${m.id}" readonly rows="10">${esc(invite(m, l.email))}</textarea><div class="acts"><button data-do="copy">Copy message</button><button data-do="remove-email">Remove email</button></div>` : '<p class="by">No email yet, so this person cannot get in.</p>'}`}</section>`;
  }).join('')}<p><button data-do="add-member">+ Add a member</button></p>`;
}

/* ---------- the edit window ---------- */
// fields: [key, label, type, options]. table and row (or defaults for a new one) say where it goes.
function form({ title, table, row, fresh, fields, owners, more, after }) {
  const d = $('cDialog'), id = row ? row.id : crypto.randomUUID(); let seen = row ? { ...row } : fresh, inserted = false;
  const was = owners ? ownersOf({ id }, table).map((o) => o.member_id) : [];
  const input = ([k, label, type, options]) => {
    const v = seen[k] ?? '', a = `id="d_${k}" name="${k}"`;
    const box = type === 'area' ? `<textarea ${a} rows="3">${esc(v)}</textarea>` : type === 'choice' ? `<select ${a}>${Object.entries(options).map(([o, l]) => `<option value="${esc(o)}" ${o === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>` : `<input ${a} type="${type || 'text'}" value="${esc(v)}">`;
    return `<label for="d_${k}">${esc(label)}</label>${box}`;
  };
  d.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2><div id="dClash" class="flag" role="alert" hidden></div>${fields.map(input).join('')}
    ${owners ? `<fieldset><legend>Who is doing it</legend>${[...S.members].sort(byPosition).map((m) => `<label class="chip"><input type="checkbox" name="who" value="${m.id}" ${was.includes(m.id) ? 'checked' : ''}><span>${esc(m.display_name)}</span></label>`).join('')}</fieldset>` : ''}
    ${more ? `<details><summary>Edit the wording</summary>${more.map(input).join('')}</details>` : ''}
    <p id="dMsg" class="status off" role="status"></p><div class="row"><button class="primary" type="submit">Save</button><button type="button" data-close>Cancel</button></div></form>`;
  const all = [...fields, ...(more || [])], $f = (k) => d.querySelector(`[name="${k}"]`), msg = (t) => { d.querySelector('#dMsg').textContent = t; };
  const value = ([k, , type]) => ($f(k).value.trim() === '' && type === 'date' ? null : type === 'choice' ? $f(k).value : $f(k).value.trim());
  const patch = () => Object.fromEntries(all.map((f) => [f[0], value(f)]).filter(([k, v]) => !row || v !== seen[k]));
  function clash(r) {
    const box = d.querySelector('#dClash'); seen = { ...r.fresh };
    // Boxes left alone follow the other person's change; boxes in dispute are left for the user to decide.
    for (const f of all) if (!r.clash.includes(f[0]) && !(f[0] in r.patch)) $f(f[0]).value = seen[f[0]] ?? '';
    box.innerHTML = `<p>${esc(r.by)} changed ${esc(names(r.clash.map((k) => FIELD[k] || k)))} while you were editing. Yours is still in the box.</p>${r.clash.map((k) => `<p><b>Theirs:</b> ${esc(show(k, seen[k]))}</p>`).join('')}<div class="row"><button type="button" data-theirs>Use theirs</button><button type="button" data-mine>Keep mine and save</button></div>`;
    box.hidden = false; box.scrollIntoView({ block: 'nearest' });
    box.querySelector('[data-theirs]').onclick = () => { for (const k of r.clash) $f(k).value = seen[k] ?? ''; box.hidden = true; };
    box.querySelector('[data-mine]').onclick = () => { box.hidden = true; submit(); };
  }
  async function submit() {
    const p = patch(), must = all.find((f) => ['text', 'name', 'display_name'].includes(f[0]));
    if (must && !value(must)) { msg('This cannot be empty.'); $f(must[0]).focus(); return; }
    const btn = d.querySelector('[type=submit]'); btn.disabled = true; msg('Saving…');
    try {
      if (!row && !inserted) {
        // The same id is used again after a lost reply, so pressing Save twice cannot add it twice.
        const { data, error } = await X.ask(X.sb.from(table).insert({ ...fresh, ...p, id, event_id: ev.id }).select());
        if (error && error.code !== '23505') throw new Error(error.message);
        if (error && !(await rows(X.sb.from(table).select('id').eq('id', id))).length) { msg('That name is already used.'); btn.disabled = false; return; }
        if (data && data.length) put(table, data[0]);
        inserted = true;
      } else if (row && Object.keys(p).length) {
        const r = await save(table, seen, p);
        if (r.gone) { msg('This was removed by someone else.'); btn.disabled = false; return; }
        if (r.clash) { msg(''); btn.disabled = false; clash({ ...r, patch: p }); return; }
      }
      if (owners) {
        const link = table === 'checklist_entries' ? ['checklist_owners', 'checklist_entry_id'] : ['action_item_owners', 'action_item_id'];
        const want = [...d.querySelectorAll('[name=who]:checked')].map((x) => x.value), add = want.filter((m) => !was.includes(m)), drop = was.filter((m) => !want.includes(m));
        if (add.length) await rows(X.sb.from(link[0]).upsert(add.map((m) => ({ event_id: ev.id, [link[1]]: id, member_id: m })), { onConflict: `${link[1]},member_id`, ignoreDuplicates: true }));
        if (drop.length) await rows(X.sb.from(link[0]).delete().eq(link[1], id).in('member_id', drop));
      }
      if (after) await after();
      await load(); draw(); d.close();
    } catch (e) { msg(failure(e)); btn.disabled = false; if (!d.open) say(failure(e)); }
  }
  d.querySelector('form').onsubmit = (e) => { e.preventDefault(); submit(); };
  d.querySelector('[data-close]').onclick = () => d.close();
  d.onclose = () => { if (stale) draw(); refresh(); };
  d.showModal(); d.scrollTop = 0;
}
const sectionChoices = Object.fromEntries(SECTIONS.map((s) => [s, s]));
const nextPosition = (list) => Math.max(-1, ...list.map((x) => x.position)) + 1;
const FORMS = {
  'edit-check': (c) => form({ title: c.text, table: 'checklist_entries', row: c, owners: true, fields: [['status', 'Status', 'choice', STATUS], ['due_date', 'Due date', 'date'], ['note', 'Note', 'area']], more: [['text', 'Item', 'area'], ['section', 'When', 'choice', { ...sectionChoices, [c.section]: c.section }], ['ref', 'CO-1 reference']] }),
  'add-check': (_, b) => form({ title: 'New item', table: 'checklist_entries', owners: true, fresh: { list_key: b.dataset.list, section: SECTIONS[0], position: nextPosition(S.checklist.filter((c) => c.list_key === b.dataset.list)) }, fields: [['text', 'What needs to be done', 'area'], ['section', 'When', 'choice', sectionChoices], ['due_date', 'Due date', 'date'], ['note', 'Note', 'area'], ['ref', 'CO-1 reference, if there is one']] }),
  'edit-follow': (a) => form({ title: 'Follow-up', table: 'action_items', row: a, owners: true, fields: [['text', 'What needs to be done', 'area']] }),
  'add-follow': () => form({ title: 'New follow-up', table: 'action_items', owners: true, fresh: { source: 'manual', owner: '' }, fields: [['text', 'What needs to be done', 'area']] }),
  'edit-person': (p) => form({ title: p.name, table: 'department_people', row: p, fields: [['name', 'Name'], ['position_key', 'Position', 'choice', POSITIONS], ['duty', 'Duty'], ['contact_status', 'Contact status', 'choice', CONTACT], ['note', 'Note', 'area'], ['department_id', 'Department', 'choice', Object.fromEntries(S.departments.sort(byPosition).map((d) => [d.id, d.name]))]] }),
  'add-person': (_, b) => { const d = b.closest('[data-dept]').dataset.dept; form({ title: 'New person', table: 'department_people', fresh: { department_id: d, position_key: 'overseer', contact_status: 'not_contacted', sort_order: Math.max(-1, ...S.people.filter((p) => p.department_id === d).map((p) => p.sort_order)) + 1 }, fields: [['name', 'Name'], ['position_key', 'Position', 'choice', POSITIONS], ['duty', 'Duty'], ['contact_status', 'Contact status', 'choice', CONTACT], ['note', 'Note', 'area']] }); },
  'edit-dept': (_, b) => { const d = S.departments.find((x) => x.id === b.closest('[data-dept]').dataset.dept); form({ title: d.name, table: 'departments', row: d, fields: [['name', 'Name'], ['group_key', 'Group responsible', 'choice', GROUPS], ['note', 'Note', 'area']] }); },
  'add-dept': () => form({ title: 'New department', table: 'departments', fresh: { group_key: 'coordinator', position: nextPosition(S.departments) }, fields: [['name', 'Name'], ['group_key', 'Group responsible', 'choice', GROUPS], ['note', 'Note', 'area']] }),
  'edit-member': (m) => form({ title: m.display_name, table: 'members', row: m, fields: [['display_name', 'Name'], ['role_title', 'Role'], ['group_key', 'Group', 'choice', GROUPS]], after: X.reloadAccess }),
  'add-member': () => form({ title: 'New member', table: 'members', fresh: { group_key: 'coordinator', access: 'committee', position: nextPosition(S.members) }, fields: [['display_name', 'Name'], ['role_title', 'Role'], ['group_key', 'Group', 'choice', GROUPS]] }),
};

/* ---------- taps ---------- */
const rowAt = (el, table) => { const li = el.closest('[data-id]'); return li && S[listOf(table)].find((r) => r.id === li.dataset.id); };
async function onClick(e) {
  const b = e.target.closest('[data-do]'); if (!b) return;
  const what = b.dataset.do;
  if (what === 'signout') { X.signOut(); return; }
  if (!S) return;
  if (FORMS[what]) { const t = { 'edit-check': 'checklist_entries', 'edit-follow': 'action_items', 'edit-person': 'department_people', 'edit-member': 'members' }[what]; FORMS[what](t && rowAt(b, t), b); return; }
  if (what === 'all' || what === 'mine') { mine = what === 'mine'; draw(); }
  if (what === 'role') { roleList = b.dataset.list; draw(); }
  if (what === 'more') { pages.shown += PAGE; await refresh(); }
  if (what === 'fill') {
    b.disabled = true;
    try {
      const { error } = await X.ask(X.sb.rpc('fill_position', { p_declined_id: rowAt(b, 'department_people').id, p_backup_id: b.dataset.backup }));
      if (error) say(error.code === 'P0001' ? 'Someone else already changed that position.' : failure(error));
      await load();
    } catch (err) { say(failure(err)); }
    draw();
  }
  if (what === 'copy') { const t = b.closest('.mem').querySelector('textarea'); try { await navigator.clipboard.writeText(t.value); b.textContent = 'Copied'; } catch (err) { t.focus(); t.select(); b.textContent = 'Selected. Now copy it'; } }
  if (what === 'remove-email') {
    const m = rowAt(b, 'members');
    if (!window.confirm(`Remove the email for ${m.display_name}? This person will not be able to open the site any more.`)) return;
    try { await rows(X.sb.from('member_logins').delete().eq('member_id', m.id)); await load(); await loadPage(); draw(); } catch (err) { say(failure(err)); }
  }
}
function onChange(e) {
  const t = e.target;
  if (t.id === 'cPick') { location.hash = `#c=${t.value}/${tab}`; return; }
  if (!S) return;
  if (t.dataset.check) { const r = rowAt(t, t.dataset.check); quick(t.dataset.check, r, t.dataset.check === 'action_items' ? { done: t.checked } : { status: t.checked ? 'done' : 'not_started' }); }
  if ('contact' in t.dataset) quick('department_people', rowAt(t, 'department_people'), { contact_status: t.value });
}
async function onSubmit(e) {
  if (!('email' in e.target.dataset)) return;
  e.preventDefault();
  const m = rowAt(e.target, 'members'), email = e.target.querySelector('input').value.trim().toLowerCase();
  try {
    const { error } = await X.ask(X.sb.from('member_logins').upsert({ event_id: ev.id, member_id: m.id, email }, { onConflict: 'member_id' }).select());
    if (error) { say(error.code === '23505' ? 'Another member already has that email.' : failure(error)); return; }
    await load(); await loadPage(); draw();
  } catch (err) { say(failure(err)); }
}

/* ---------- first visit ---------- */
function askWho() {
  const m = me();
  $('cEvent').textContent = ev.short_name || ev.name; $('cTabs').innerHTML = ''; $('cHome').hidden = true; $('cLinks').innerHTML = '<button data-do="signout">Sign out</button>';
  $('cBody').innerHTML = `<form class="card narrow" id="whoForm"><h1>Are you ${esc(m.display_name)}${m.role_title ? `, ${esc(m.role_title)}` : ''}?</h1>
    <button class="primary">Yes, that's me</button>
    <label for="whoName">Your name, as the others will see it. Correct it if you need to.</label><input id="whoName" maxlength="80" required value="${esc(m.display_name)}">
    <p id="whoMsg" class="status off" role="status"></p><p class="mute">Not you? Press Sign out${access.contact ? ` and tell ${esc(access.contact)}` : ''}.</p></form>`;
  $('whoForm').onsubmit = async (e) => {
    e.preventDefault(); const btn = $('whoForm').querySelector('button'); btn.disabled = true;
    try {
      const { error } = await X.ask(X.sb.rpc('confirm_me', { p_member_id: m.id, p_display_name: $('whoName').value.trim() }));
      if (error) throw new Error(error.message);
      const next = await X.reloadAccess(); open({}, next);
    } catch (err) { $('whoMsg').textContent = failure(err); btn.disabled = false; }
  };
}

/* ---------- opening ---------- */
function open(where, who) {
  access = who || { owner: true, events: [] };
  const next = access.events.find((e) => e.id === where.event) || (access.owner && where.event ? null : access.events[0]);
  if (!next) { ev = null; X.show('loading'); if (X.hasSession()) location.hash = ''; return; }
  const moved = !ev || ev.id !== next.id; ev = next;
  if (moved) { S = X.ls.get('mn:co:' + ev.id); pages = {}; roleList = null; mine = false; }
  const t = PAGES[where.tab] ? where.tab : 'checklist', was = tab; tab = limited() ? 'departments' : t; item = where.item || null;
  X.show('committee');
  if (!isOwner() && me() && !me().confirmed_at) { S = null; askWho(); return; }
  if ($('cDialog').open) { if (!moved && was === tab) return; $('cDialog').close(); }
  if (S) draw(); else $('cBody').innerHTML = loading;
  if (moved || was !== tab || item) window.scrollTo(0, 0);
  refresh();
}
function close() { clearTimeout(timer); ev = null; if ($('cDialog').open) $('cDialog').close(); }

function init(ctx) {
  X = ctx;
  const root = $('committee');
  root.addEventListener('click', onClick); root.addEventListener('change', onChange); root.addEventListener('submit', onSubmit);
}
return { init, open, close, refresh, byPlace, GROUPS, POSITIONS, CONTACT };
})();
