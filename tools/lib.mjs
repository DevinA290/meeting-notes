// Shared by the local scripts. Reads .env (or the file named in ENV_FILE) and
// talks to the database with the service-role key, so never import this in the site.
import fs from 'node:fs'; import path from 'node:path';

export const root = path.resolve(import.meta.dirname, '..');
export const env = Object.fromEntries(fs.readFileSync(process.env.ENV_FILE || path.join(root, '.env'), 'utf8')
  .split('\n').filter((l) => l.includes('=')).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));

export async function rest(method, p, body, headers = {}) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${p}`, {
    method, signal: AbortSignal.timeout(30000),
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'content-type': 'application/json', Prefer: 'return=representation', ...headers },
    body: body && JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} on ${p.split('?')[0] || 'table list'}: ${text.slice(0, 300)}`);
  return { body: text ? JSON.parse(text) : null, total: Number((r.headers.get('content-range') || '').split('/')[1]) };
}

// The note rules, the same as parse() in app.js. Keep the two in step.
export function parseNotes(raw) {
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
