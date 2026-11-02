// The web build replaces this token with a content-addressed, bounded manifest.
// Development/desktop copies deliberately have no offline behaviour.
const BUILD = /*__TMX_PRECACHE__*/ null;
const SCOPE = new URL(self.registration.scope);
const PREFIX = `tonematrixex-static:${SCOPE.pathname}:`;
const CACHE = BUILD ? PREFIX + BUILD.version : '';
const ASSETS = new Map((BUILD?.assets ?? []).map(entry => [new URL(entry.path, SCOPE).href, entry]));

self.addEventListener('message', event => {
  if (BUILD && event.data === 'TMX_CACHE_NAME') event.ports[0]?.postMessage(CACHE);
});

async function cacheOwnedBy(worker) {
  if (!worker) return null;
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const finish = value => { clearTimeout(timer); channel.port1.close(); channel.port2.close(); resolve(value); };
    const timer = setTimeout(() => finish(undefined), 1000);
    channel.port1.onmessage = event => finish(typeof event.data === 'string' && event.data.startsWith(PREFIX) ? event.data : undefined);
    try { worker.postMessage('TMX_CACHE_NAME', [channel.port2]); } catch { finish(undefined); }
  });
}

async function pruneUnusedVersions() {
  const owners = await Promise.all([cacheOwnedBy(self.registration.active), cacheOwnedBy(self.registration.waiting)]);
  // Older workers have no ownership protocol; their cache is removed on activation instead.
  if (owners.includes(undefined)) return;
  const keep = new Set([CACHE, ...owners]);
  const names = await caches.keys();
  await Promise.all(names.filter(name => name.startsWith(PREFIX) && !keep.has(name)).map(name => caches.delete(name)));
}

async function fetchAsset(url, entry, cache, strict) {
  const response = await fetch(new Request(url, { cache: 'reload', credentials: 'same-origin' }));
  if (!response.ok || response.type === 'opaque') throw new Error('Offline asset unavailable');
  const bytes = await response.clone().arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
  if (bytes.byteLength !== entry.size || hash !== entry.hash) throw new Error('Offline asset revision mismatch');
  try { if (cache) await cache.put(url, response.clone()); }
  catch (error) { if (strict) throw error; console.warn('Offline cache repair unavailable:', error); }
  return response;
}

self.addEventListener('install', event => {
  if (!BUILD) return;
  event.waitUntil((async () => {
    const assets = [...ASSETS.entries()];
    if (assets.length > BUILD.maxEntries || assets.some(([, entry]) => entry.size > BUILD.maxAssetBytes) ||
        assets.reduce((sum, [, entry]) => sum + entry.size, 0) > BUILD.maxBytes) throw new Error('Offline cache budget exceeded');
    try {
      await pruneUnusedVersions();
      const cache = await caches.open(CACHE);
      for (const [url, entry] of assets) await fetchAsset(url, entry, cache, true);
    } catch (error) {
      // Do not activate a partially cached version or disturb the previous active worker.
      await caches.delete(CACHE).catch(() => {});
      throw error;
    }
    // Updates wait for existing tabs to close; do not mix their old JS with new assets.
  })());
});

self.addEventListener('activate', event => {
  if (!BUILD) return;
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => (name.startsWith(PREFIX) && name !== CACHE) || name === 'tonematrixex-cache-v1').map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  if (!BUILD || event.request.method !== 'GET' || event.request.headers.has('range')) return;
  const url = new URL(event.request.url);
  if (url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  let key = url.href;
  // There are no client-side routes. Only the app's root/index navigation maps to its shell.
  if (event.request.mode === 'navigate' && (url.pathname === SCOPE.pathname || url.pathname === SCOPE.pathname + 'index.html')) key = new URL('index.html', SCOPE).href;
  const entry = ASSETS.get(key);
  if (!entry) return; // no runtime caching of showcase MP3, third parties or arbitrary URLs
  event.respondWith((async () => {
    try {
      let cache;
      try {
        cache = await caches.open(CACHE);
        const cached = await cache.match(key);
        if (cached) return cached;
      } catch (error) { console.warn('Offline cache read unavailable:', error); }
      return await fetchAsset(key, entry, cache, false);
    } catch {
      return new Response('Offline resource unavailable. Reconnect to repair the app cache.', {
        status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }
  })());
});
