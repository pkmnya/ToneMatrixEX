const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { MessageChannel } = require('node:worker_threads');
const { loadSource } = require('./helpers/load-source.cjs');
const workerSource = fs.readFileSync('public/sw.js', 'utf8');

function worker({ scope = 'https://example.test/ToneMatrixEX/', mismatch = false, quota = false, buildPatch = {} } = {}) {
  const listeners = {}, stores = new Map(), fetches = [];
  let offline = false, claimed = 0, skipped = 0, cacheUnavailable = false;
  const entries = ['index.html', 'lang.json', 'assets/app-hash.js', 'samples/piano/C4.mp3'].map(path => {
    const content = path === 'index.html' ? '<html>app</html>' : 'fixture:' + path;
    return { path, size: Buffer.byteLength(content), hash: crypto.createHash('sha256').update(content).digest('hex'), content };
  });
  const build = { version: 'test-revision', assets: entries.map(({ content, ...entry }) => entry), maxEntries: 256, maxBytes: 32*1024*1024, maxAssetBytes: 8*1024*1024, ...buildPatch };
  const caches = {
    async open(name) {
      if (cacheUnavailable) throw Error('Storage denied');
      if (!stores.has(name)) stores.set(name, new Map());
      const values = stores.get(name);
      return { async put(key, value) { if (quota) throw Error('QuotaExceededError'); values.set(String(key), value.clone()); },
        async match(key) { return values.get(String(key))?.clone(); } };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
  };
  const self = { registration: { scope, active: { postMessage(message, ports) { ports[0].postMessage(`tonematrixex-static:${new URL(scope).pathname}:previous`); } } }, clients: { async claim() { claimed++; } }, skipWaiting() { skipped++; }, addEventListener(name, fn) { listeners[name] = fn; } };
  const fetch = async request => {
    const url = typeof request === 'string' ? request : request.url; fetches.push(url);
    if (offline) throw Error('Offline');
    const entry = entries.find(entry => new URL(entry.path, scope).href === url);
    return new Response(mismatch ? 'wrong revision' : entry?.content ?? 'unexpected', { status: entry ? 200 : 404 });
  };
  vm.runInNewContext(workerSource.replace('/*__TMX_PRECACHE__*/ null', JSON.stringify(build)), {
    self, caches, fetch, Request, Response, URL, Map, Set, Uint8Array, MessageChannel, setTimeout, clearTimeout, crypto: crypto.webcrypto, console: { warn() {} },
  });
  const lifecycle = name => { let promise; listeners[name]({ waitUntil(value) { promise = value; } }); return promise; };
  const request = (path, options = {}) => {
    let promise;
    listeners.fetch({ request: { url: new URL(path, scope).href, method: 'GET', mode: 'cors', headers: new Headers(), ...options }, respondWith(value) { promise = value; } });
    return promise;
  };
  return { stores, fetches, lifecycle, request, entries, registration: self.registration,
    set offline(value) { offline = value; }, set cacheUnavailable(value) { cacheUnavailable = value; },
    get claimed() { return claimed; }, get skipped() { return skipped; } };
}

test('precache serves the app shell, language, dynamic chunks and samples with the server offline', async () => {
  for (const scope of ['https://example.test/', 'https://example.test/ToneMatrixEX/']) {
    const h = worker({ scope }); await h.lifecycle('install'); h.offline = true;
    const count = h.fetches.length;
    assert.equal(await (await h.request('./?from=install', { mode: 'navigate' })).text(), '<html>app</html>');
    for (const path of ['lang.json','assets/app-hash.js','samples/piano/C4.mp3']) assert.equal((await h.request(path)).status, 200);
    assert.equal(h.fetches.length, count, 'all known assets served from the versioned cache');
    assert.equal(h.skipped, 0, 'updates must not replace active tabs early');
  }
});

test('third parties, showcase music, range requests, writes and arbitrary URLs are never intercepted', async () => {
  const h = worker(); await h.lifecycle('install');
  for (const [path, options] of [
    ['https://third-party.test/comment', {}], ['pm/folder/song.mp3', {}], ['pm/index.json', {}],
    ['lang.json?random=123', {}], ['unknown.html', {mode:'navigate'}],
    ['lang.json', {method:'POST'}], ['samples/piano/C4.mp3', {headers:new Headers({Range:'bytes=0-10'})}],
  ]) assert.equal(h.request(path, options), undefined, path);
  assert.equal(h.fetches.length, 4);
});

test('activation removes only this scope old versions and the known legacy app cache', async () => {
  const h = worker();
  for (const name of ['tonematrixex-static:/ToneMatrixEX/:old','tonematrixex-static:/other/:keep','unrelated-app','tonematrixex-cache-v1']) h.stores.set(name, new Map());
  await h.lifecycle('install'); await h.lifecycle('activate');
  assert.deepEqual([...h.stores.keys()].sort(), ['tonematrixex-static:/ToneMatrixEX/:test-revision','tonematrixex-static:/other/:keep','unrelated-app'].sort());
  assert.equal(h.claimed, 1);
});

test('install prunes abandoned waiting versions while preserving active and waiting owners', async () => {
  const h=worker();
  h.registration.waiting={postMessage(message,ports){ports[0].postMessage('tonematrixex-static:/ToneMatrixEX/:waiting');}};
  for(const suffix of ['previous','waiting','orphan-1','orphan-2']) h.stores.set('tonematrixex-static:/ToneMatrixEX/:'+suffix,new Map());
  await h.lifecycle('install');
  assert.deepEqual([...h.stores.keys()].sort(),['previous','waiting','test-revision'].map(value=>'tonematrixex-static:/ToneMatrixEX/:'+value).sort());
});

test('quota or integrity failures discard the partial new version and retain the previous cache', async () => {
  for (const options of [{quota:true},{mismatch:true}]) {
    const h = worker(options); h.stores.set('tonematrixex-static:/ToneMatrixEX/:previous', new Map());
    await assert.rejects(h.lifecycle('install'));
    assert.deepEqual([...h.stores.keys()], ['tonematrixex-static:/ToneMatrixEX/:previous']);
  }
  const over = worker({buildPatch:{maxBytes:1}});
  await assert.rejects(over.lifecycle('install'), /budget/); assert.equal(over.fetches.length, 0);
});

test('missing cached resources return a defined 503 offline; denied cache reads still permit verified online fetches', async () => {
  const h = worker(); h.offline = true;
  const response = await h.request('lang.json'); assert.equal(response.status, 503);
  assert.match(await response.text(), /Offline resource unavailable/);
  h.offline = false; h.cacheUnavailable = true;
  assert.equal((await h.request('lang.json')).status, 200);
});

test('offline manifests are deterministic, bounded and exclude all showcase files', async () => {
  const { createOfflineBuild, isOfflineAsset, OFFLINE_LIMITS } = await import('../build/pwa.mjs');
  const names = ['index.html','lang.json','description_zh.html','description_en.html','favicon.svg','manifest.json','assets/app.js','samples/piano/C4.mp3'];
  const entries = names.map(path => ({path,size:100,hash:'a'.repeat(64)}));
  const a = createOfflineBuild([...entries,{path:'pm/large/song.mp3',size:999999999,hash:'x'}], 'template');
  const b = createOfflineBuild([...entries].reverse(), 'template');
  assert.equal(a.version, b.version); assert.equal(a.assets.length, entries.length);
  assert.notEqual(a.version, createOfflineBuild(entries, 'new template').version);
  assert.notEqual(a.version, createOfflineBuild(entries.map((entry,i) => i ? entry : {...entry,hash:'b'.repeat(64)}), 'template').version);
  assert.equal(isOfflineAsset('pm/index.json'), false); assert.equal(isOfflineAsset('samples/musicbox.wav'), false);
  assert.equal(isOfflineAsset('samples/musicbox/musicbox.wav'), false);
  assert.throws(() => createOfflineBuild(entries.filter(entry => entry.path !== 'index.html'), 'template'));
  assert.throws(() => createOfflineBuild(entries.map((entry,i) => i ? entry : {...entry,size:OFFLINE_LIMITS.maxAssetBytes+1}), 'template'));
});

test('service worker registration handles already-complete startup, load, cancellation and absent support', async () => {
  for (const complete of [true,false]) {
    const host = new EventTarget(), registrations = [];
    const { registerServiceWorker } = loadSource('src/core/serviceWorker.ts', {}, {
      navigator: {serviceWorker:{register:async (...args) => { registrations.push(args); }}},
      document:{readyState:complete?'complete':'loading'},window:host, console:{warn(){}},
    });
    registerServiceWorker(); if (!complete) { assert.equal(registrations.length,0); host.dispatchEvent(new Event('load')); }
    host.dispatchEvent(new Event('load')); assert.equal(registrations.length,1);
    assert.equal(registrations[0][0],'/sw.js'); assert.equal(registrations[0][1].updateViaCache,'none');
    const abort = new AbortController(); abort.abort(); registerServiceWorker(abort.signal); assert.equal(registrations.length,1);
  }
  const {registerServiceWorker} = loadSource('src/core/serviceWorker.ts', {}, {navigator:{}}); registerServiceWorker();
});

test('bundled translations remain usable when language fetch or storage fails', async () => {
  const host = new EventTarget(); class CustomEvent extends Event {}
  const i18n = loadSource('src/core/i18n.ts', {}, {
    navigator:{language:'en'}, localStorage:{getItem(){throw Error('denied');}},window:host,CustomEvent,
    fetch:async () => {throw Error('offline');},console:{warn(){}},
  });
  await i18n.initI18n(); assert.equal(i18n.t('toolbar.play'),'▶ Play');
  i18n.setLang('zh'); assert.equal(i18n.t('toolbar.play'),'▶ 播放');
});
