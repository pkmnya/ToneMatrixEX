const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./helpers/load-source.cjs');
const quiet = { warn() {}, error() {} };
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness({ stored, failRead = false, failWrite = false, load = true, audio = true } = {}) {
  const document = new EventTarget(), window = new EventTarget();
  document.visibilityState = 'visible';
  const data = new Map(Object.entries(stored || {}));
  const notices = [], drafts = [], loads = [];
  let reloads = 0, probes = 0, dialog = false;
  let snapshot = { version: 1, project: 'current', draft: 'unapplied\n草稿' };
  const storage = {
    getItem(key) { if (failRead) throw Error('SecurityError'); return data.get(key) ?? null; },
    setItem(key, value) { if (failWrite) throw Error('QuotaExceededError'); data.set(key, value); },
    removeItem(key) { data.delete(key); },
  };
  const { SessionRecovery } = loadSource('src/core/SessionRecovery.ts', {}, { console: quiet });
  const recovery = new SessionRecovery({
    document, window, storage: () => storage,
    capture: () => snapshot,
    loadProject: async code => { loads.push(code); return typeof load === 'function' ? load() : load; },
    restoreDraft: draft => drafts.push(draft),
    recoverAudio: async () => { probes++; return typeof audio === 'function' ? audio() : audio; },
    isNativeDialogOpen: () => dialog,
    reload: () => reloads++, notify: reason => notices.push(reason),
  });
  const visibility = state => { document.visibilityState = state; document.dispatchEvent(new Event('visibilitychange')); };
  return { recovery, data, notices, drafts, loads, visibility, window,
    set dialog(value) { dialog = value; }, set snapshot(value) { snapshot = value; },
    get reloads() { return reloads; }, get probes() { return probes; } };
}

test('healthy tab switches save project plus draft without reloading', async () => {
  const h = harness();
  await h.recovery.restore(); h.recovery.start();
  h.visibility('hidden'); h.visibility('visible'); await flush();
  assert.equal(h.reloads, 0); assert.equal(h.probes, 1);
  assert.deepEqual(JSON.parse(h.data.get('tmx_session')), { version: 1, project: 'current', draft: 'unapplied\n草稿' });
  h.recovery.destroy();
});

test('failed audio reloads only with a freshly saved complete snapshot', async () => {
  for (const failWrite of [false, true]) {
    const h = harness({ audio: false, failWrite });
    await h.recovery.restore(); h.recovery.start();
    h.visibility('hidden'); h.snapshot = { version: 1, project: 'newer', draft: '' };
    h.visibility('visible'); await flush();
    assert.equal(h.reloads, failWrite ? 0 : 1);
    if (!failWrite) assert.equal(JSON.parse(h.data.get('tmx_session')).project, 'newer');
    else assert.deepEqual(h.notices, ['storage', 'audio']);
    h.recovery.destroy();
  }
});

test('successful restore preserves even empty draft and removes legacy flags', async () => {
  const h = harness({ stored: {
    tmx_session: JSON.stringify({ version: 1, project: 'saved', draft: '' }),
    tmx_recovery: 'older', tmx_needs_reload: 'true',
  } });
  await h.recovery.restore();
  assert.deepEqual(h.loads, ['saved']); assert.deepEqual(h.drafts, ['']);
  assert.equal(h.data.size, 0);
  const legacy = harness({ stored: { tmx_recovery: 'legacy', tmx_needs_reload: 'true' } });
  await legacy.recovery.restore();
  assert.deepEqual(legacy.loads, ['legacy']); assert.equal(legacy.data.size, 0);
});

test('failed restore and corrupt snapshots survive subsequent background saves', async () => {
  for (const raw of [JSON.stringify({ version: 1, project: 'saved', draft: 'draft' }), '{broken', '{"version":2}']) {
    const h = harness({ stored: { tmx_session: raw }, load: false, audio: false });
    await h.recovery.restore(); h.recovery.start();
    h.visibility('hidden'); h.visibility('visible'); await flush();
    assert.equal(h.data.get('tmx_session'), raw); assert.equal(h.reloads, 0);
    h.recovery.acceptCurrentProject();
    assert.equal(JSON.parse(h.data.get('tmx_session')).project, 'current');
    h.recovery.destroy();
  }
});

test('storage read failures do not crash startup or permit unsafe reload', async () => {
  const h = harness({ failRead: true, audio: false });
  await h.recovery.restore(); h.recovery.start();
  h.visibility('hidden'); h.visibility('visible'); await flush();
  assert.equal(h.reloads, 0); assert.deepEqual(h.notices, ['storage', 'audio']);
  h.recovery.destroy();
});

test('native dialog exemption is consumed by its own cycle, no stale reload marker', async () => {
  const h = harness({ audio: false, stored: { tmx_needs_reload: 'true' } });
  await h.recovery.restore(); h.recovery.start();
  h.dialog = true; h.visibility('hidden'); h.visibility('visible'); await flush();
  assert.equal(h.probes, 0); assert.equal(h.reloads, 0);
  h.dialog = false; h.visibility('hidden'); h.visibility('visible'); await flush();
  assert.equal(h.probes, 1); assert.equal(h.reloads, 1);
  assert.equal(h.data.has('tmx_needs_reload'), false);
  h.recovery.destroy();
});

test('late audio probes cannot reload a hidden or disposed application', async () => {
  for (const action of ['hidden', 'destroy']) {
    let settle;
    const h = harness({ audio: () => new Promise(resolve => { settle = resolve; }) });
    await h.recovery.restore(); h.recovery.start();
    h.visibility('hidden'); h.visibility('visible');
    if (action === 'hidden') h.visibility('hidden'); else h.recovery.destroy();
    settle(false); await flush();
    assert.equal(h.reloads, 0); h.recovery.destroy();
  }
});

test('pagehide saves and BFCache pageshow probes once; disposal removes listeners', async () => {
  const h = harness(); await h.recovery.restore(); h.recovery.start();
  h.window.dispatchEvent(new Event('pagehide'));
  assert.ok(h.data.has('tmx_session'));
  const event = new Event('pageshow'); event.persisted = true;
  h.window.dispatchEvent(event); await flush(); assert.equal(h.probes, 1);
  h.recovery.destroy(); h.data.clear();
  h.window.dispatchEvent(new Event('pagehide')); h.visibility('hidden');
  assert.equal(h.data.size, 0);
});

test('picker guard clears on select, cancel, focus or next interaction without visibility events', async () => {
  const { FilePickerGuard } = loadSource('src/ui/FilePickerGuard.ts');
  for (const type of ['change', 'cancel', 'focus', 'pointerdown']) {
    const input = new EventTarget(), host = new EventTarget(), guard = new FilePickerGuard();
    guard.begin(input, host); assert.equal(guard.active, true);
    (type === 'change' || type === 'cancel' ? input : host).dispatchEvent(new Event(type));
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(guard.active, false, type);
    guard.begin(input, host); guard.end(); assert.equal(guard.active, false);
  }
});

test('language storage errors and invalid stored locale do not prevent rendering or switching', async () => {
  const host = new EventTarget(); let changes = 0;
  host.addEventListener('i18n-change', () => changes++);
  class CustomEvent extends Event {}
  for (const getItem of [() => { throw Error('SecurityError'); }, () => 'invalid']) {
    const i18n = loadSource('src/core/i18n.ts', {}, {
      localStorage: { getItem, setItem() { throw Error('SecurityError'); } },
      navigator: { language: 'en-US' }, window: host, CustomEvent,
      fetch: async () => ({ ok: true, json: async () => ({ en: { title: 'English' }, zh: { title: '中文' } }) }), console: quiet,
    });
    await i18n.initI18n(); assert.equal(i18n.t('title'), 'English');
    i18n.setLang('zh'); assert.equal(i18n.t('title'), '中文');
  }
  assert.equal(changes, 4);
});
