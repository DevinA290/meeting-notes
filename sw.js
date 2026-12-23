// Keeps the page itself available with no connection (for example, if a phone
// reloads the tab mid-meeting). It stores only the site's own files and the
// pinned library. Database traffic is never intercepted or cached here.
const CACHE = 'meeting-notes-shell-v5';
const CDN = 'https://cdn.jsdelivr.net/npm/@supabase/';

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const html = await (await fetch('./', { cache: 'no-cache' })).text();
    const urls = ['./', ...[...html.matchAll(/(?:src|href)="((?:styles\.css|app\.js|committee\.js|https:\/\/cdn\.jsdelivr\.net\/)[^"]*)"/g)].map((m) => m[1])];
    const c = await caches.open(CACHE);
    await Promise.all(urls.map(async (u) => {
      const r = await fetch(new Request(u, { cache: 'no-cache', mode: 'cors', credentials: 'omit' }));
      if (!r.ok) throw new Error('Could not store ' + u);
      await c.put(u, r);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.href.startsWith(CDN)) { e.respondWith(cacheFirst(e.request)); return; }
  if (url.origin !== location.origin || !url.href.startsWith(self.registration.scope)) return;
  e.respondWith(networkFirst(e));
});

async function cacheFirst(req) {
  const c = await caches.open(CACHE);
  const hit = await c.match(req.url);
  if (hit) return hit;
  const r = await fetch(req);
  if (r.ok) c.put(req.url, r.clone());
  return r;
}

// Use the network when it answers within 3 seconds, otherwise the stored copy.
async function networkFirst(e) {
  const c = await caches.open(CACHE);
  const key = e.request.mode === 'navigate' ? './' : e.request.url;
  const net = fetch(e.request).then((r) => { if (r.ok) c.put(key, r.clone()); return r; });
  net.catch(() => {});
  const hit = await c.match(key);
  if (!hit) return net;
  return Promise.race([net.catch(() => hit), new Promise((res) => setTimeout(() => res(hit), 3000))]);
}
