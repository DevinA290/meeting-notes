// Nightly backup: exports every table to one dated JSON file. Read-only.
// Keeps the newest 30 files. Files hold private content, so they are written
// outside the repository and readable only by this user.
//   node tools/backup.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { rest } from './lib.mjs';

const KEEP = 30, PAGE = 1000;
const DIR = process.env.BACKUP_DIR || path.join(os.homedir(), 'backups', 'meeting-notes');
const NAME = /^meeting-notes-\d{4}-\d{2}-\d{2}\.json$/;
const MUST_HAVE = ['events', 'meetings', 'agenda_items', 'item_notes', 'item_note_versions', 'item_field_values', 'roster_entries', 'checklist_entries', 'action_items'];
// Also required once the committee workspace is in the database.
const COMMITTEE = ['members', 'member_logins', 'member_departments', 'departments', 'department_people', 'checklist_owners', 'action_item_owners', 'meeting_summaries', 'activity_log'];
const log = (s) => console.log(`${new Date().toLocaleString('sv-SE')} ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function read(p, headers) {
  for (let attempt = 1; ; attempt++) {
    try { return await rest('GET', p, null, headers); } catch (e) { if (attempt === 4) throw e; await sleep(attempt * 5000); }
  }
}

async function main() {
  // Ask the database which tables exist, so tables added later are included.
  const { body: api } = await read('');
  const tables = Object.keys(api.paths).map((p) => p.slice(1)).filter((p) => p && !p.startsWith('rpc/')).sort();
  const missing = [...MUST_HAVE, ...(tables.includes('members') ? COMMITTEE : [])].filter((t) => !tables.includes(t));
  if (missing.length) throw new Error('Tables missing: ' + missing.join(', '));

  const out = { exported_at: new Date().toISOString(), counts: {}, tables: {} };
  for (const t of tables) {
    const rows = []; let total;
    do {
      const r = await read(`${t}?select=*&order=id&limit=${PAGE}&offset=${rows.length}`, { Prefer: 'count=exact' });
      total = r.total; rows.push(...r.body);
      if (!r.body.length) break;
    } while (rows.length < total);
    if (rows.length !== total) throw new Error(`${t}: read ${rows.length} of ${total} rows`);
    out.tables[t] = rows; out.counts[t] = rows.length;
  }

  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const file = path.join(DIR, `meeting-notes-${new Date().toLocaleDateString('sv-SE')}.json`), part = file + '.part';
  fs.writeFileSync(part, JSON.stringify(out, null, 1), { mode: 0o600 });
  const check = JSON.parse(fs.readFileSync(part, 'utf8'));
  for (const t of tables) if (check.tables[t].length !== out.counts[t]) throw new Error('The written file does not match the database');
  fs.renameSync(part, file);

  // Old files go only after a good new one exists.
  const old = fs.readdirSync(DIR).filter((f) => NAME.test(f)).sort().slice(0, -KEEP);
  for (const f of old) fs.unlinkSync(path.join(DIR, f));
  log(`OK ${file} ${JSON.stringify(out.counts)}${old.length ? ` removed ${old.length} old` : ''}`);
}

main().catch((e) => {
  log('FAILED ' + e.message);
  try { execFileSync('/usr/bin/osascript', ['-e', 'display notification "The nightly backup failed. Check that the Supabase project is not paused." with title "Meeting Notes"']); } catch { /* the log has it */ }
  process.exit(1);
});
