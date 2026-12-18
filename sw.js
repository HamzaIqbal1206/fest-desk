const CACHE = 'fest-desk-v1';
const SHELL = ['./', 'style.css', 'app.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== 'shared').map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// WhatsApp > Share > Fest Desk arrives here. Keep the image until the app opens.
async function receiveShare(request) {
  const form = await request.formData();
  const cache = await caches.open('shared');
  const files = form.getAll('image').filter(f => f && f.size);
  const text = [form.get('title'), form.get('text')].filter(Boolean).join('\n');
  await cache.delete('shared-image');
  if (files[0]) await cache.put('shared-image', new Response(files[0], { headers: { 'content-type': files[0].type } }));
  await cache.put('shared-text', new Response(JSON.stringify({ text, count: files.length })));
  return Response.redirect('./?shared=1', 303);
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.origin === location.origin && url.pathname.endsWith('/share')) {
    e.respondWith(receiveShare(e.request));
    return;
  }
  const font = /^fonts\.(googleapis|gstatic)\.com$/.test(url.hostname);
  if (e.request.method !== 'GET' || (url.origin !== location.origin && !font)) return;
  // Open instantly from the saved copy, and fetch a fresh one for next time.
  e.respondWith(caches.open(CACHE).then(async cache => {
    const key = e.request.mode === 'navigate' ? './' : e.request;
    const saved = await cache.match(key);
    const fresh = fetch(e.request).then(r => {
      if (r.ok || (font && r.type === 'opaque')) cache.put(key, r.clone());
      return r;
    });
    if (!saved) return fresh;
    e.waitUntil(fresh.catch(() => {}));
    return saved;
  }));
});
