// Helper for the /organize-meeting command. Meeting content stays in seed/drafts/
// (gitignored) and in the database.
//   node tools/organize-meeting.mjs list                  recent meetings
//   node tools/organize-meeting.mjs read <meeting id>     notes, fields, departments, members, follow-ups
//   node tools/organize-meeting.mjs check <draft.json>    validate, list anything the notes do not contain
//   node tools/organize-meeting.mjs save <draft.json>     validate, then write the summary and the follow-ups
// It never changes notes, fields or agenda items, and never shares: the owner presses Share.
import fs from 'node:fs'; import { createHash } from 'node:crypto';
import { env, rest } from './lib.mjs';

const SITE = 'https://devina290.github.io/meeting-notes/', UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const get = async (p) => (await rest('GET', p)).body, byPos = (a, b) => a.position - b.position;

async function source(id) {
  if (!UUID.test(id || '')) throw new Error('Give a meeting id. Run "list" to see them.');
  const [m] = await get(`meetings?select=*,events(name),agenda_items(id,letter,position,title,refs,field_defs,item_notes(raw_text),item_field_values(field_key,value))&id=eq.${id}`);
  if (!m) throw new Error('That meeting does not exist');
  const [members, departments, people, follow, [summary]] = await Promise.all([get(`members?select=id,display_name,role_title,group_key,access,position&event_id=eq.${m.event_id}&order=position`), get(`departments?select=id,name,note,position&event_id=eq.${m.event_id}&order=position`),
    get(`department_people?select=department_id,name,position_key,duty,contact_status,sort_order&event_id=eq.${m.event_id}&order=sort_order`), get(`action_items?select=owner,text,done,source&meeting_id=eq.${id}&order=created_at`), get(`meeting_summaries?select=*&meeting_id=eq.${id}`)]);
  const items = m.agenda_items.sort(byPos).map((i) => ({ ...i, notes: [i.item_notes].flat()[0]?.raw_text || '', fields: i.field_defs.map(([k, l]) => [l, i.item_field_values.find((v) => v.field_key === k)?.value || '']) }));
  const fingerprint = createHash('sha256').update(JSON.stringify([m.present, m.absent, m.started, m.ended, items.map((i) => [i.id, i.notes, i.fields])])).digest('hex').slice(0, 16);
  return { m, items, members, departments, people, follow, summary, fingerprint };
}
function print(s) {
  const { m } = s, L = [`${m.title} (${m.events.name})`, [m.meeting_date, m.start_time, m.location].filter(Boolean).join(' · '), `Present: ${m.present || '-'}`, `Absent / on Zoom: ${m.absent || '-'}`, `Time: ${m.started || '-'} to ${m.ended || '-'}`, `notes_fingerprint: ${s.fingerprint}`];
  for (const i of s.items) { L.push('', `== ${i.letter}) ${i.title}${i.refs ? ` (${i.refs})` : ''}`); for (const [l, v] of i.fields) L.push(`FIELD ${l}: ${v || '(empty)'}`); L.push('NOTES:', i.notes.trim() || '(none)'); }
  L.push('', '== Departments as they stand now (may have changed since the meeting)'); for (const d of s.departments) L.push(`${d.name}: ${s.people.filter((p) => p.department_id === d.id).map((p) => `${p.name} (${p.position_key}${p.duty ? ', ' + p.duty : ''}, ${p.contact_status})`).join('; ') || d.note || '-'}`);
  L.push('', '== Members (use these names for follow-up owners)', ...s.members.map((x) => `${x.display_name}, ${x.role_title}`));
  L.push('', '== Follow-ups already on this meeting', ...(s.follow.length ? s.follow.map((f) => `${f.done ? '[x]' : '[ ]'} ${f.owner}: ${f.text}`) : ['(none)']));
  L.push('', '== Saved summary', s.summary ? `${s.summary.shared_at ? 'SHARED with the committee' : 'Draft'}:\n${s.summary.body}` : '(none)');
  console.log(L.join('\n'));
}

async function load(file) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8')), s = await source(d.meeting_id), errs = [], str = (x) => typeof x === 'string' && x.trim();
  if (d.notes_fingerprint !== s.fingerprint) errs.push('the notes changed since they were read (or notes_fingerprint is wrong); read them again');
  if (!str(d.summary)) errs.push('summary is empty');
  if (!Array.isArray(d.follow_ups)) errs.push('follow_ups must be a list, even if empty');
  for (const f of d.follow_ups || []) {
    if (!str(f.text)) errs.push('a follow-up has no text');
    if (!Array.isArray(f.owners)) { errs.push(`owners must be a list: ${f.text}`); continue; }
    for (const o of f.owners) if (!s.members.some((m) => m.display_name === o)) errs.push(`"${o}" is not a member; use a name from the member list, or leave owners empty: ${f.text}`);
  }
  for (const i of s.items) if (!d.summary?.includes(i.title)) errs.push(`the summary has no section for "${i.title}"`);
  if (errs.length) throw new Error('The draft has problems:\n  - ' + errs.join('\n  - '));
  // Names and numbers that appear nowhere in the source are the likeliest inventions.
  const { m } = s, known = [m.title, m.events.name, m.present, m.absent, m.location, m.started, m.ended, m.note_taker, new Date(m.meeting_date + 'T12:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }), ...s.items.flatMap((i) => [i.letter, i.title, i.refs, i.notes, ...i.fields.flat()]), ...s.members.flatMap((x) => [x.display_name, x.role_title])].join(' ').toLowerCase();
  const fresh = [...new Set([d.summary, ...d.follow_ups.map((f) => f.text)].join('\n').match(/\p{Lu}[\p{L}’'-]{2,}|\d[\d:/.-]*/gu) || [])].filter((w) => !known.includes(w.toLowerCase().replace(/[.:-]+$/, '')));
  const have = new Set(s.follow.map((f) => f.text.trim().toLowerCase())), add = d.follow_ups.filter((f) => !have.has(f.text.trim().toLowerCase()));
  return { d, s, fresh, add };
}

async function save({ d, s, add }) {
  const old = s.summary;
  if (old && old.body.trim() && old.body !== d.summary && !d.replace_summary) throw new Error('This meeting already has a saved summary. Show it to the owner; if it may be replaced, set "replace_summary": true.');
  if (old && old.body !== d.summary && old.body.trim()) { const f = `seed/drafts/replaced-summary-${old.id}-${Date.now()}.txt`; fs.writeFileSync(new URL('../' + f, import.meta.url), old.body); console.log(`The earlier summary was kept in ${f}`); }
  if (old) await rest('PATCH', `meeting_summaries?id=eq.${old.id}`, old.body === d.summary ? { body: d.summary } : { body: d.summary, shared_at: null });
  else await rest('POST', 'meeting_summaries', { event_id: s.m.event_id, meeting_id: s.m.id, body: d.summary });
  const owner = s.members.find((x) => x.access === 'owner');
  for (const f of add) {
    const [a] = (await rest('POST', 'action_items', { event_id: s.m.event_id, meeting_id: s.m.id, owner: f.owners.join(' and ') || 'Unassigned', text: f.text.trim(), source: 'organized' })).body;
    if (f.owners.length) await rest('POST', 'action_item_owners', f.owners.map((o) => ({ event_id: s.m.event_id, action_item_id: a.id, member_id: s.members.find((x) => x.display_name === o).id })));
    await rest('POST', 'activity_log', { event_id: s.m.event_id, actor_member_id: owner?.id || null, actor_name: owner?.display_name || 'Owner', action: 'added', entity_type: 'action_items', entity_id: a.id, entity_label: a.text });
  }
  console.log(`Saved the summary (not shared yet) and ${add.length} new follow-ups.\n${SITE}#m=${s.m.id}`);
}

const [cmd, a] = process.argv.slice(2);
try {
  if (!env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('.env has no SUPABASE_SERVICE_ROLE_KEY');
  if (cmd === 'list') for (const m of await get('meetings?select=id,title,meeting_date,status,events(name),meeting_summaries(shared_at)&order=meeting_date.desc&limit=15')) { const s = [m.meeting_summaries].flat()[0]; console.log(`${m.id}  ${m.meeting_date}  ${m.title} (${m.events.name}), ${s ? (s.shared_at ? 'summary shared' : 'summary drafted') : 'no summary'}`); }
  else if (cmd === 'read') print(await source(a));
  else if ((cmd === 'check' || cmd === 'save') && a) {
    const r = await load(a);
    if (cmd === 'save') await save(r);
    else console.log(`${r.d.summary}\n\nFOLLOW-UPS TO ADD\n${r.add.map((f) => `- ${f.owners.join(' and ') || 'No one yet'}: ${f.text}`).join('\n') || '(none)'}${r.add.length < r.d.follow_ups.length ? `\n(${r.d.follow_ups.length - r.add.length} already on the meeting, skipped)` : ''}\n\nCHECK THESE: names and numbers that are not in the notes\n${r.fresh.join(', ') || '(none)'}`);
  } else throw new Error('Usage: list | read <meeting id> | check <draft.json> | save <draft.json>');
} catch (e) { console.error(e.message); process.exit(1); }
