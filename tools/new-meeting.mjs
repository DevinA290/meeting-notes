// Helper for the /new-meeting command. Meeting content stays in seed/drafts/
// (gitignored) and in the database.
//   node tools/new-meeting.mjs events                      list events and their last meeting
//   node tools/new-meeting.mjs followup <event id> <date>  open items from the last meeting before <date>
//   node tools/new-meeting.mjs check <draft.json>          validate and print a readable preview
//   node tools/new-meeting.mjs insert <draft.json>         validate, then add the meeting
import fs from 'node:fs'; import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { env, parseNotes, rest, root } from './lib.mjs';

const SITE = 'https://devina290.github.io/meeting-notes/';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, DATE = /^\d{4}-\d{2}-\d{2}$/;
const get = async (p) => (await rest('GET', p)).body;
const letterFor = (n) => (n >= 26 ? letterFor(Math.floor(n / 26) - 1) : '') + String.fromCharCode(65 + (n % 26));

async function events() {
  for (const e of await get('events?select=id,name,year,meetings(title,meeting_date,status,note_taker,location),roster_entries(id),checklist_entries(id)&order=created_at.desc')) {
    const last = e.meetings.sort((a, b) => b.meeting_date.localeCompare(a.meeting_date))[0];
    console.log(`${e.id}  ${e.name}\n    roster ${e.roster_entries.length}, checklist ${e.checklist_entries.length}, meetings ${e.meetings.length}${last ? `; last: ${last.title}, ${last.meeting_date} (${last.status}), note taker: ${last.note_taker || '-'}` : ''}`);
  }
}

async function followup(eventId, before) {
  const [last] = await get(`meetings?select=id,title,meeting_date,agenda_items(id,letter,position,item_notes(raw_text)),action_items(agenda_item_id,owner,text,done)&event_id=eq.${eventId}&meeting_date=lt.${before}&order=meeting_date.desc,start_time.desc&limit=1`);
  if (!last) return null;
  const done = new Set(last.action_items.filter((a) => a.done).map((a) => [a.agenda_item_id, a.owner, a.text].join('|')));
  const acts = [], questions = [];
  for (const i of last.agenda_items.sort((a, b) => a.position - b.position)) {
    const p = parseNotes([i.item_notes].flat()[0]?.raw_text);
    p.act.filter((a) => a.what && !done.has([i.id, a.who, a.what].join('|'))).forEach((a) => acts.push([a.who, a.what]));
    p.q.filter(Boolean).forEach((q) => questions.push(['', q]));
  }
  const groups = []; if (acts.length) groups.push(['Open action items', acts]); if (questions.length) groups.push(['Open questions', questions]);
  return groups.length ? { letter: '0', title: 'Follow-up from last meeting', refs: `${last.title}, ${last.meeting_date}`, flag: '', talking_points: groups, field_defs: [], kind: 'normal' } : null;
}

// Long word-for-word runs shared with a reference PDF mean a paragraph was copied.
function copiedRuns(items) {
  const dir = path.join(root, 'reference'), RUN = 12, words = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  const pdfs = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.pdf$/i.test(f)) : [], seen = new Map(), skipped = [];
  for (const f of pdfs) {
    try { const w = words(execFileSync('pdftotext', ['-q', path.join(dir, f), '-'], { maxBuffer: 1e8 }).toString()); for (let i = 0; i + RUN <= w.length; i++) seen.set(w.slice(i, i + RUN).join(' '), f); } catch { skipped.push(f); }
  }
  const hits = [];
  for (const i of items) for (const [, pts] of i.talking_points || []) for (const [ref, t] of pts) {
    const w = words(t || ''); for (let k = 0; k + RUN <= w.length; k++) { const f = seen.get(w.slice(k, k + RUN).join(' ')); if (f) { hits.push(`"${ref || t.slice(0, 30)}" in "${i.title}" repeats ${RUN}+ words in a row from ${f}`); break; } }
  }
  return { hits, skipped };
}

function load(file) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8')), errs = [], bad = (c, m) => { if (c) errs.push(m); }, str = (x) => typeof x === 'string';
  const m = d.meeting || {}, ev = d.event || {};
  bad(d.carry_over && (d.items || []).some((i) => i.letter === '0'), 'carry_over adds item 0 by itself; remove yours');
  bad(!(UUID.test(ev.id || '') || (ev.new && ev.new.name)), 'event: give either id or new.name');
  bad(ev.id && ev.new, 'event: give id or new, not both');
  bad(!m.title, 'meeting.title is missing'); bad(!DATE.test(m.meeting_date || ''), 'meeting.meeting_date must be YYYY-MM-DD');
  bad(m.start_time && !/^\d{2}:\d{2}$/.test(m.start_time), 'meeting.start_time must be HH:MM (24-hour)');
  bad(!Array.isArray(d.items) || !d.items.length, 'items is empty');
  let n = 0; const used = new Set();
  for (const i of d.items || []) {
    i.letter = i.letter || letterFor(n++);
    const at = `item ${i.letter}`;
    bad(used.has(i.letter), `${at}: letter used twice`); used.add(i.letter);
    bad(!str(i.title) || !i.title.trim(), `${at}: title is missing`);
    for (const k of ['refs', 'flag']) { i[k] = i[k] ?? ''; bad(!str(i[k]), `${at}: ${k} must be text`); }
    i.kind = i.kind || 'normal'; bad(!['normal', 'roster', 'checklist'].includes(i.kind), `${at}: kind must be normal, roster or checklist`);
    i.talking_points = i.talking_points || []; i.field_defs = i.field_defs || [];
    bad(!Array.isArray(i.talking_points) || !i.talking_points.every((g) => Array.isArray(g) && str(g[0]) && Array.isArray(g[1]) && g[1].every((p) => Array.isArray(p) && p.length === 2 && p.every(str))), `${at}: talking_points must be [[group, [[reference, text], ...]], ...]`);
    bad(!Array.isArray(i.field_defs) || !i.field_defs.every((f) => Array.isArray(f) && /^[a-z0-9_]+$/.test(f[0]) && str(f[1]) && f[1]), `${at}: field_defs must be [[key, label], ...] with simple lowercase keys`);
    bad(new Set(i.field_defs.map((f) => f[0])).size !== i.field_defs.length, `${at}: field key used twice`);
  }
  if (errs.length) throw new Error('The draft has problems:\n  - ' + errs.join('\n  - '));
  const { hits, skipped } = copiedRuns(d.items);
  if (skipped.length) console.log(`Note: could not check wording against ${skipped.join(', ')} (is pdftotext installed?)`);
  if (hits.length) throw new Error('Rewrite these in your own words:\n  - ' + hits.join('\n  - '));
  return d;
}

async function context(d) {
  if (!d.event.id) {
    const same = await get(`events?select=id&name=eq.${encodeURIComponent(d.event.new.name)}`);
    if (same.length) throw new Error(`An event with that name already exists: ${same[0].id}`);
    return { name: d.event.new.name + ' (new event)' };
  }
  const [e] = await get(`events?select=name&id=eq.${d.event.id}`); if (!e) throw new Error('That event id does not exist');
  const dup = await get(`meetings?select=id&event_id=eq.${d.event.id}&meeting_date=eq.${d.meeting.meeting_date}&title=eq.${encodeURIComponent(d.meeting.title)}`);
  if (dup.length) throw new Error(`This meeting already exists: ${SITE}#m=${dup[0].id}`);
  return e;
}

function preview(d, e) {
  const m = d.meeting; console.log(`${m.title}\nEvent: ${e.name}\n${[m.meeting_date, m.start_time, m.location].filter(Boolean).join(' · ')}\nNote taker: ${m.note_taker || '-'}${m.source_note ? '\n' + m.source_note : ''}`);
  for (const i of d.items) {
    console.log(`\n${i.letter}) ${i.title}${i.refs ? `  (${i.refs})` : ''}${i.kind === 'normal' ? '' : `  [shows the event ${i.kind}]`}`);
    if (i.flag) console.log(`   FLAG: ${i.flag}`);
    for (const [g, pts] of i.talking_points) { console.log(`   ${g}`); for (const [r, t] of pts) console.log(`     - ${r ? r + ' — ' : ''}${t}`); }
    if (i.field_defs.length) console.log(`   Fill-in fields: ${i.field_defs.map((f) => f[1]).join('; ')}`);
  }
}

async function insert(d) {
  let made = null, eventId = d.event.id;
  try {
    if (!eventId) {
      const { name, short_name = '', year = null, notes = '' } = d.event.new, from = d.event.copy_lists_from;
      const [src] = from ? await get(`events?select=checklist_title,roster_entries(position,role_name,oversight_group),checklist_entries(position,section,text,ref)&id=eq.${from}`) : [];
      if (from && !src) throw new Error('copy_lists_from: that event does not exist');
      [made] = (await rest('POST', 'events', { name, short_name, year, notes, ...(src ? { checklist_title: src.checklist_title } : {}) })).body; eventId = made.id;
      // The same roles and checklist lines, with no names and nothing ticked.
      if (src?.roster_entries.length) await rest('POST', 'roster_entries', src.roster_entries.map((r) => ({ ...r, event_id: eventId })));
      if (src?.checklist_entries.length) await rest('POST', 'checklist_entries', src.checklist_entries.map((c) => ({ ...c, event_id: eventId })));
    }
    const { title, meeting_date, start_time, location = '', source_note = '', note_taker = '', present = '' } = d.meeting;
    const [m] = (await rest('POST', 'meetings', { event_id: eventId, title, meeting_date, start_time: start_time || null, location, source_note, note_taker, present })).body;
    try {
      await rest('POST', 'agenda_items', d.items.map(({ letter, title: t, refs, flag, talking_points, field_defs, kind }, position) => ({ meeting_id: m.id, position, letter, title: t, refs, flag, talking_points, field_defs, kind })));
    } catch (e) { await rest('DELETE', `meetings?id=eq.${m.id}`); throw e; }
    console.log(`Added: ${SITE}#m=${m.id}`);
  } catch (e) { if (made) await rest('DELETE', `events?id=eq.${made.id}`).catch(() => {}); throw e; }
}

const [cmd, a, b] = process.argv.slice(2);
try {
  if (!env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('.env has no SUPABASE_SERVICE_ROLE_KEY');
  if (cmd === 'events') await events();
  else if (cmd === 'followup') {
    if (!UUID.test(a || '') || !DATE.test(b || '')) throw new Error('Usage: followup <event id> <YYYY-MM-DD>');
    const i = await followup(a, b);
    console.log(i ? `${i.refs}\n${i.talking_points.map(([g, pts]) => `${g}\n${pts.map(([r, t]) => `  - ${r ? r + ' — ' : ''}${t}`).join('\n')}`).join('\n')}` : 'Nothing to carry over.');
  }
  else if ((cmd === 'check' || cmd === 'insert') && a) {
    const d = load(a), e = await context(d);
    // The carry-over item comes straight from the database, as item 0.
    if (d.carry_over && d.event.id) { const i = await followup(d.event.id, d.meeting.meeting_date); if (i) d.items.unshift(i); else console.log('Nothing to carry over.\n'); }
    if (cmd === 'check') preview(d, e); else await insert(d); }
  else throw new Error('Usage: events | followup <event id> <date> | check <draft.json> | insert <draft.json>');
} catch (e) { console.error(e.message); process.exit(1); }
