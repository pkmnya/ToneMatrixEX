const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./helpers/load-source.cjs');
const flush = () => new Promise(resolve => setImmediate(resolve));

function audioHarness({ clock = true, state = 'running', resume = async () => {}, fastTimers = false } = {}) {
  let time = 0, starts = 0;
  const context = { state, get currentTime() { return clock ? ++time : 0; }, resume };
  const chains = [];
  class Node {
    disposed = false;
    volume = { value: 0 };
    releaseAll() {} dispose() { this.disposed = true; }
  }
  const tone = { start: async () => { starts++; }, getContext: () => ({ rawContext: context }), PolySynth: Node, Sampler: Node, gainToDb: n => n };
  const { AudioEngine } = loadSource('src/audio/AudioEngine.ts', {
    tone,
    './AudioFactory': { AudioFactory: { buildAudioChain() {
      let resolve, reject;
      const ready = new Promise((yes, no) => { resolve = yes; reject = no; });
      const chain = { synthNode: new Node(), fxNode: new Node(), volNode: new Node(), ready, resolve, reject };
      // As in production, ordinary pool construction owns a rejection observer.
      ready.catch(() => {}); chains.push(chain); return chain;
    } } },
  }, {
    document: { addEventListener() {}, removeEventListener() {} },
    ...(fastTimers ? { setTimeout: fn => setTimeout(fn, 0) } : {}),
  });
  return { engine: new AudioEngine(), chains, context, get starts() { return starts; } };
}

test('background audio checks advancing clock, suspension, resume rejection and timeout', async () => {
  for (const options of [
    { clock: true, expected: true }, { clock: false, expected: false },
    { state: 'suspended', expected: false },
    { resume: async () => { throw Error('not allowed'); }, expected: false },
    { resume: () => new Promise(() => {}), expected: false },
  ]) {
    const h = audioHarness({ ...options, fastTimers: true });
    assert.equal(await h.engine.recoverAfterBackground(), true, 'unused audio does not need recovery');
    h.engine._initialized = true;
    assert.equal(await h.engine.recoverAfterBackground(), options.expected);
  }
  const h = audioHarness();
  await h.engine.init(); await h.engine.init();
  assert.equal(h.starts, 2, 'play gestures retry context resume even after initialization');
  h.context.startRendering = () => {};
  h.context.resume = () => { throw Error('must not resume an offline export'); };
  assert.equal(await h.engine.recoverAfterBackground(), true);
});

test('replacement failure retains working pool; ready replacement disposes old nodes', async () => {
  const h = audioHarness(), config = { id: 'A' };
  h.engine.createPool(config);
  const first = h.chains[0]; first.resolve();
  const failed = h.engine.replacePool(config), bad = h.chains[1];
  assert.equal(first.synthNode.disposed, false);
  const rejection = assert.rejects(failed, /sample unavailable/); bad.reject(Error('sample unavailable'));
  await rejection;
  assert.equal(first.synthNode.disposed, false);
  assert.equal(bad.synthNode.disposed, true);
  const replacement = h.engine.replacePool(config), good = h.chains[2];
  good.resolve(); await replacement;
  assert.equal(first.synthNode.disposed, true);
  assert.equal(h.engine.pools.get('A').synthNode, good.synthNode);
  h.engine.disposeAll(); assert.equal(good.volNode.disposed, true);
});

test('removed or superseded pending pools cannot resurrect; timeouts release staging only', async () => {
  const h = audioHarness(); h.engine.createPool({ id: 'A' }); h.chains[0].resolve();
  const one = h.engine.replacePool({ id: 'A' }); const rejectOne = assert.rejects(one, /cancelled/);
  const two = h.engine.replacePool({ id: 'A' }); const rejectTwo = assert.rejects(two, /cancelled/);
  h.engine.disposePool('A');
  h.chains[1].resolve(); h.chains[2].resolve(); await Promise.all([rejectOne, rejectTwo]);
  assert.equal(h.engine.pools.size, 0); assert.equal(h.engine._pending.size, 0);
  assert.ok(h.chains.every(chain => chain.synthNode.disposed));
  const timed = audioHarness({ fastTimers: true });
  timed.engine.createPool({ id: 'A' }); timed.chains[0].resolve();
  await assert.rejects(timed.engine.replacePool({ id: 'A' }), /timed out/);
  assert.equal(timed.chains[0].synthNode.disposed, false);
  assert.equal(timed.chains[1].synthNode.disposed, true); timed.engine.disposeAll();
});

test('one node throwing during disposal does not skip the remaining chain', () => {
  const h = audioHarness(); h.engine.createPool({ id: 'A' });
  h.chains[0].synthNode.dispose = () => { throw Error('broken'); };
  h.engine.disposePool('A');
  assert.equal(h.chains[0].fxNode.disposed, true); assert.equal(h.chains[0].volNode.disposed, true);
});

test('unapplied text survives blur and grid updates, explicit sync clears the draft', () => {
  let encoded = 'project-A';
  const textarea = { value: '' }, doc = { activeElement: null };
  const { App } = loadSource('src/ui/App.ts', {
    '../core/AppStore': { appStore: { getAll: () => [] } },
    '../codec/ProjectSerializer': { ProjectSerializer: { serialize: () => encoded } },
    '../core/PlaybackController': {}, '../core/i18n': {}, './Toolbar': {}, './CompartmentPanel': {},
    '../renderer/SpectrumVisualizer': {}, '@waline/client': {}, '../export/Mp3Exporter': {}, tone: {}, '../main_config': {},
  }, { document: doc });
  const app = Object.create(App.prototype); app.root = { querySelector: () => textarea }; app._syncedCodec = '';
  app._syncCodecTextarea(true); assert.equal(app.getCodecDraft(), null);
  textarea.value = 'unapplied\n草稿'; encoded = 'project-B';
  app._syncCodecTextarea(); assert.equal(textarea.value, 'unapplied\n草稿');
  assert.equal(app.getCodecDraft(), 'unapplied\n草稿');
  app.restoreCodecDraft(''); app._syncCodecTextarea(); assert.equal(app.getCodecDraft(), '');
  app._syncCodecTextarea(true); assert.equal(textarea.value, 'project-B'); assert.equal(app.getCodecDraft(), null);
});

test('panel removal during resize clears document and window listeners', () => {
  class Target extends EventTarget { style = {}; captured = false;
    setPointerCapture() { this.captured = true; } hasPointerCapture() { return this.captured; }
    releasePointerCapture() { this.captured = false; }
  }
  const host = new Target(), doc = new Target(), handle = new Target(); let updates = 0;
  const { CompartmentPanel: Panel } = loadSource('src/ui/CompartmentPanel.ts', {
    '../core/AppStore': { appStore: { updateConfig() { updates++; } } }, '../audio/AudioEngine': { audioEngine: { disposePool() {} } },
    '../renderer/GridRenderer': {}, '../core/i18n': {},
  }, { window: host, document: doc });
  const panel = Object.create(Panel.prototype);
  panel.el = { style: {}, offsetWidth: 720, remove() {} };
  panel.renderer = { resize() {}, destroy() {} }; panel._id = 'A';
  panel._bindResizeHandle(handle);
  const pointer = type => { const e = new Event(type); e.pointerId = 1; e.clientX = 12; return e; };
  handle.dispatchEvent(pointer('pointerdown')); doc.dispatchEvent(pointer('pointermove'));
  assert.equal(updates, 1);
  panel.destroy(); doc.dispatchEvent(pointer('pointermove'));
  assert.equal(updates, 1); assert.equal(handle.captured, false);
});

test('spectrum reconnect and destruction release source edges as well as analyser nodes', () => {
  const { SpectrumVisualizer } = loadSource('src/renderer/SpectrumVisualizer.ts', {}, { cancelAnimationFrame() {} });
  const disconnected = [], analysers = [];
  const source = { connect() {}, disconnect(node) { disconnected.push(node); } };
  const context = { createAnalyser() { const node = { frequencyBinCount: 4, disconnect() { this.disposed = true; } }; analysers.push(node); return node; } };
  const visualizer = new SpectrumVisualizer({ getContext: () => ({ clearRect() {}, fillRect() {} }), clientWidth: 0, clientHeight: 0 });
  visualizer.connect(context, source); visualizer.connect(context, source); visualizer.destroy();
  assert.deepEqual(disconnected, analysers); assert.ok(analysers.every(node => node.disposed));
});
