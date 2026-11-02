const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./helpers/load-source.cjs');
const i18n = { t: key => key };
const { ProjectSerializer: serializer } = loadSource('src/codec/ProjectSerializer.ts', { '../core/i18n': i18n });
const { PROJECT_LIMITS: limits } = loadSource('src/core/ProjectLimits.ts');
const code = (changes = {}) => {
  const fields = ['1', '120', '0', '2', '0', '0.80', '720', '0', '80000000'];
  for (const [index, value] of Object.entries(changes)) fields[Number(index)] = value;
  return 'TMX_v3|' + fields.join(',');
};

test('valid v3 projects preserve grid, zero volume, fractional panel width and enum values', () => {
  for (const range of ['0', '1', '2']) for (const wave of ['0', '1', '2', '3', '4', '5']) {
    for (const fx of ['0', '1', '2', '6', '7', '8']) {
      const rows = { 0: 16, 1: 24, 2: 32 }[range];
      const decoded = serializer.deserialize(code({ 2: range, 4: wave, 5: '0.00', 6: '720.5', 7: fx, 8: '8' + '0'.repeat(rows / 2 - 1) }));
      assert.ok(decoded);
      assert.equal(decoded[0].config.volume, 0);
      assert.equal(decoded[0].config.panelWidth, 720.5);
      assert.equal(decoded[0].grid[0][0], true);
      assert.equal(serializer.serialize(serializer.deserialize(serializer.serialize(decoded))), serializer.serialize(decoded));
    }
  }
});

test('prototype-chain enum names and unsupported enum codes are rejected', () => {
  for (const field of [2, 4, 7]) for (const value of ['constructor', '__proto__', 'toString', '99', '']) {
    assert.equal(serializer.deserialize(code({ [field]: value })), null);
  }
});

test('malformed field counts, booleans, numbers, dimensions and HEX are rejected', () => {
  const invalid = [code().replace('TMX_v3', 'TMX_v2'), code() + ',extra', code().split(',').slice(0, -1).join(',')];
  for (const value of ['2', 'true', '']) invalid.push(code({ 0: value }));
  for (const field of [1, 3, 5, 6]) for (const value of ['NaN', 'Infinity', '-1', '1e3', '12px', '']) {
    invalid.push(code({ [field]: value }));
  }
  for (const [field, value] of [[1, '29'], [1, '401'], [1, '120.5'], [3, '0'], [3, '513'], [3, '2.5'], [5, '1.51'], [6, '199'], [6, '8193']]) {
    invalid.push(code({ [field]: value }));
  }
  for (const value of ['', '0000', '000000000', 'ZZZZZZZZ', '0000000|', '0000000 ']) invalid.push(code({ 8: value }));
  for (const raw of invalid) assert.equal(serializer.deserialize(raw), null, raw);
  assert.equal(serializer.fromURLHash('#%broken'), null);
  assert.equal(serializer.deserialize(null), null);
});

test('all import budgets are checked before decoding any grid', () => {
  let decodes = 0;
  const { ProjectSerializer: guarded } = loadSource('src/codec/ProjectSerializer.ts', {
    '../core/i18n': i18n,
    './BitmapCodec': { BitmapCodec: { encodedLength: (cols, rows) => cols * Math.ceil(rows / 4), decode() { decodes++; return []; } } },
  });
  const compartment = code().slice('TMX_v3|'.length);
  const large = code({ 2: '2', 3: '512', 8: '0'.repeat(4096) }).slice('TMX_v3|'.length);
  const invalid = [code() + '|broken', 'TMX_v3|' + Array(33).fill(compartment).join('|'),
    'TMX_v3|' + Array(3).fill(large).join('|'), 'x'.repeat(limits.maxCodeLength + 1)];
  for (const raw of invalid) assert.equal(guarded.deserialize(raw), null);
  assert.equal(decodes, 0);
  assert.equal(serializer.deserialize('TMX_v3|' + Array(32).fill(compartment).join('|')).length, 32);
  assert.equal(serializer.deserialize('TMX_v3|' + Array(2).fill(large).join('|')).length, 2);
});

test('decoded IDs cannot collide with a previously staged or live import', () => {
  assert.notEqual(serializer.deserialize(code())[0].config.id, serializer.deserialize(code())[0].config.id);
});

test('interactive creation and resizing obey the same budget without mutating rejected state', () => {
  const { AppStore } = loadSource('src/core/AppStore.ts', { './i18n': i18n }, { window: { addEventListener() {} } });
  const store = new AppStore();
  for (let i = 1; i < limits.maxCompartments; i++) assert.ok(store.addCompartment());
  const first = store.getAll()[0].config.id;
  assert.equal(store.addCompartment(), '');
  assert.equal(store.duplicateCompartment(first), '');
  assert.equal(store.getAll().length, limits.maxCompartments);
  assert.equal(store.updateConfig(first, { width: 512, noteRange: 'chromatic' }), true);
  const second = store.getAll()[1].config.id;
  assert.equal(store.updateConfig(second, { width: 512, noteRange: 'chromatic' }), false);
  assert.equal(store.getState(second).config.width, 16);
  assert.ok(serializer.deserialize(serializer.serialize(store.getAll())));
});

function loaderHarness({ failPanel, failReady, pending, failCommit = false, immediateTimeout = false } = {}) {
  const previous = serializer.deserialize(code());
  let states = previous;
  let constructions = 0, stops = 0, loads = 0, oldDestroyed = 0;
  const created = [], notices = [];
  const oldElement = {};
  const oldPanel = { el: oldElement, destroy() { oldDestroyed++; } };
  const store = {
    getAll: () => states,
    loadProject(next) { states = next; if (++loads === 1 && failCommit) throw Error('Injected commit failure'); },
  };
  class Panel {
    constructor(id, state) {
      if (++constructions === failPanel) throw Error('Injected panel failure');
      this.state = state;
      this.el = { classList: { add() {} } };
      this.ready = pending || (failReady ? Promise.reject(Error('Sample unavailable')) : Promise.resolve());
      this.destroyed = 0;
      created.push(this);
    }
    destroy() { this.destroyed++; }
  }
  const { App } = loadSource('src/ui/App.ts', {
    '../core/AppStore': { appStore: store }, '../core/PlaybackController': { playbackController: { stop() { stops++; } } },
    '../codec/ProjectSerializer': { ProjectSerializer: serializer }, '../core/i18n': i18n,
    './CompartmentPanel': { CompartmentPanel: Panel }, './Toolbar': {}, '../renderer/SpectrumVisualizer': {},
    '@waline/client': {}, '../export/Mp3Exporter': {}, tone: {}, '../main_config': {},
  }, { console: { error() {} }, ...(immediateTimeout ? { setTimeout: fn => setTimeout(fn, 0) } : {}) });
  const app = Object.create(App.prototype);
  app.panels = new Map([['old', oldPanel]]);
  app.compartmentsEl = { children: [oldElement], replaceChildren(...children) { this.children = children; } };
  app._loadingProject = false;
  app._showToast = message => notices.push(message);
  app._bindPanelEvents = () => {};
  app._syncCodecTextarea = () => {};
  app.getCodecDraft = () => 'unapplied draft';
  app.restoreCodecDraft = draft => { app.restoredDraft = draft; };
  return { app, previous, oldElement, created, notices, get states() { return states; },
    get stops() { return stops; }, get loads() { return loads; }, get oldDestroyed() { return oldDestroyed; } };
}

test('invalid imports never construct panels or stop the old project', async () => {
  const h = loaderHarness();
  assert.equal(await h.app.loadProject(code({ 4: 'constructor' })), false);
  assert.equal(h.created.length, 0);
  assert.equal(h.stops, 0);
  assert.equal(h.states, h.previous);
});

test('a later panel construction failure disposes staged panels and retains old resources', async () => {
  const h = loaderHarness({ failPanel: 2 });
  assert.equal(await h.app.loadProject(code() + '|' + code().split('|')[1]), false);
  assert.equal(h.created[0].destroyed, 1);
  assert.equal(h.oldDestroyed, 0);
  assert.equal(h.stops, 0);
  assert.equal(h.states, h.previous);
  assert.deepEqual(h.app.compartmentsEl.children, [h.oldElement]);
});

test('sample loading failure and timeout retain the old project and release staging', async () => {
  for (const options of [{ failReady: true }, { pending: new Promise(() => {}), immediateTimeout: true }]) {
    const h = loaderHarness(options);
    assert.equal(await h.app.loadProject(code()), false);
    assert.equal(h.created[0].destroyed, 1);
    assert.equal(h.oldDestroyed, 0);
    assert.equal(h.stops, 0);
    assert.equal(h.states, h.previous);
    assert.equal(h.app._loadingProject, false);
  }
});

test('only one project is staged at a time; old state stays live until readiness', async () => {
  let ready;
  const h = loaderHarness({ pending: new Promise(resolve => { ready = resolve; }) });
  const first = h.app.loadProject(code());
  assert.equal(h.states, h.previous);
  assert.equal(h.stops, 0);
  assert.equal(await h.app.loadProject(code()), false);
  assert.equal(h.created.length, 1);
  ready();
  assert.equal(await first, true);
  assert.equal(h.stops, 1);
  assert.equal(h.oldDestroyed, 1);
  assert.equal(h.created[0].destroyed, 0);
});

test('commit failure rolls state and DOM back without destroying old panels', async () => {
  const h = loaderHarness({ failCommit: true });
  assert.equal(await h.app.loadProject(code()), false);
  assert.deepEqual(h.states, h.previous);
  assert.deepEqual(h.app.compartmentsEl.children, [h.oldElement]);
  assert.equal(h.oldDestroyed, 0);
  assert.equal(h.created[0].destroyed, 1);
  assert.equal(h.app.restoredDraft, 'unapplied draft');
});

test('disposing during sample preparation cancels loading and releases staged resources', async () => {
  const h = loaderHarness({ pending: new Promise(() => {}) });
  h.app._lifetime = new AbortController();
  const loading = h.app.loadProject(code());
  h.app._destroyed = true; h.app._lifetime.abort();
  assert.equal(await loading, false);
  assert.equal(h.states, h.previous); assert.equal(h.stops, 0);
  assert.equal(h.created[0].destroyed, 1);
});

test('partial panel initialization cleans up observers, renderer, subscription and audio', () => {
  const released = [];
  const element = { remove() { released.push('element'); }, classList: { toggle() {} } };
  const engine = { createPool() { throw Error('Injected audio construction failure'); }, disposePool() { released.push('pool'); } };
  class Renderer { setState() {} destroy() { released.push('renderer'); } }
  class Observer { observe() {} disconnect() { released.push('observer'); } }
  const { CompartmentPanel: Panel } = loadSource('src/ui/CompartmentPanel.ts', {
    '../core/AppStore': { appStore: { subscribe: () => () => released.push('subscription') } },
    '../audio/AudioEngine': { audioEngine: engine }, '../renderer/GridRenderer': { GridRenderer: Renderer }, '../core/i18n': i18n,
  }, { document: { createElement: () => element }, window: { removeEventListener() {} }, ResizeObserver: Observer });
  Panel.prototype._build = function () { this.canvas = {}; return element; };
  assert.throws(() => new Panel('staged', serializer.deserialize(code())[0]), /audio construction failure/);
  assert.deepEqual(new Set(released), new Set(['observer', 'renderer', 'subscription', 'pool', 'element']));
});

test('audio factory exposes sample failures to staging and releases partial chains', async () => {
  const nodes = [];
  let sampleOptions;
  class Node {
    constructor() { nodes.push(this); this.disposed = false; }
    connect() {} chain() {} toDestination() {} dispose() { this.disposed = true; }
  }
  class Sampler extends Node { constructor(options) { super(); sampleOptions = options; } }
  const tone = { Sampler, PolySynth: Node, Synth: Node, Volume: Node, gainToDb: n => n };
  const { AudioFactory } = loadSource('src/audio/AudioFactory.ts', { tone });
  const config = serializer.deserialize(code({ 4: '4' }))[0].config;
  const chain = AudioFactory.buildAudioChain(config);
  const failed = assert.rejects(chain.ready, /missing sample/);
  sampleOptions.onerror(Error('missing sample'));
  await failed;

  class BrokenVolume { constructor() { throw Error('volume creation failed'); } }
  const { AudioFactory: broken } = loadSource('src/audio/AudioFactory.ts', { tone: { ...tone, Volume: BrokenVolume } });
  assert.throws(() => broken.buildAudioChain({ ...config, waveType: 'sine' }), /volume creation failed/);
  assert.equal(nodes.at(-1).disposed, true);
});
