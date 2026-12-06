const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./helpers/load-source.cjs');
const { ProjectSerializer: serializer } = loadSource('src/codec/ProjectSerializer.ts', { '../core/i18n': { t: key => key } });
const { ProjectId3: id3 } = loadSource('src/export/ProjectId3.ts');
const { EXPORT_LIMITS: limits } = loadSource('src/export/ExportLimits.ts');
const flush = () => new Promise(resolve => setImmediate(resolve));
const part = (patch = {}) => {
  const config = { id: 'A', label: 'A', width: 1, bpm: 120, isActive: true, noteRange: 'pentatonic', waveType: 'sine', volume: .8, panelWidth: 720, fxType: 'none', ...patch };
  return { config, grid: Array.from({length: config.width}, () => Array(16).fill(false)), currentColumn: -1 };
};
function harness({ ready, fail, renderPending, fastTimeout = false } = {}) {
  const contexts = [], chains = [], chunks = [], downloads = [];
  const live = {};
  class Node { disposed = false; dispose() { this.disposed = true; } }
  class OfflineContext extends Node {
    constructor(channels, duration, rate) {
      super(); this.length = Math.round(duration * rate); this.channels = channels;
      this.transport = Object.assign(new Node(), { bpm: { value: 0 }, start() {} });
      this.destination = new Node(); this.listener = new Node(); this.draw = new Node(); contexts.push(this);
    }
    async render() {
      if (renderPending) await renderPending;
      if (fail === 'render') throw Error('render failed');
      const left = new Float32Array(this.length).fill(.25);
      const right = new Float32Array(this.length).fill(-.25);
      return { get: () => ({ length: this.length, numberOfChannels: 2, getChannelData: index => index === 0 ? left : right }), dispose() {} };
    }
  }
  class Encoder {
    encodeBuffer(left, right) {
      if (fail === 'encode') throw Error('encode failed');
      chunks.push({ left: [...left], right: [...right] }); return new Int8Array([-1, -5, 1, 2]);
    }
    flush() { return new Uint8Array([3]); }
  }
  const tone = { OfflineContext, getContext: () => live, setContext() { throw Error('Global context must never change'); } };
  const factory = {
    calculateTailSeconds: () => .5,
    buildAudioChain(config, offline, context) {
      if (fail === 'construct') throw Error('construction failed');
      const notes = [];
      const synthNode = Object.assign(new Node(), { triggerAttackRelease(...args) { if (fail === 'trigger') throw Error('trigger failed'); notes.push(args); } });
      const volNode = Object.assign(new Node(), { toDestination() { if (fail === 'connect') throw Error('connect failed'); } });
      const chain = { config, context, offline, synthNode, volNode, fxNode: new Node(), ready: ready ?? Promise.resolve(), notes };
      chains.push(chain); return chain;
    },
  };
  const { Mp3Exporter: exporter } = loadSource('src/export/Mp3Exporter.ts', {
    tone, lamejs: { Mp3Encoder: Encoder }, 'lamejs/src/js/MPEGMode.js': {}, 'lamejs/src/js/Lame.js': {},
    'lamejs/src/js/BitStream.js': {}, 'lamejs/src/js/common.js': {}, '../audio/AudioFactory': { AudioFactory: factory }, '../core/i18n': { t: key => key },
  }, { ...(fastTimeout ? { setTimeout: (fn, ms) => setTimeout(fn, ms > 100 ? 0 : ms) } : {}) });
  exporter._triggerDownload = blob => downloads.push(blob);
  return { exporter, contexts, chains, chunks, downloads, live };
}
function disposed(h) {
  assert.ok(h.contexts.every(context => [context, context.transport, context.destination, context.listener, context.draw].every(node => node.disposed)));
  assert.ok(h.chains.every(chain => [chain.synthNode, chain.volNode, chain.fxNode].every(node => node.disposed)));
}

test('concurrent edits cannot change rendered or embedded export snapshot; inactive parts are included', async () => {
  const h = harness(), original = [part({ bpm: 137, volume: .333 }), part({ id: 'B', isActive: false })];
  original[0].grid[0][0] = true;
  const expected = serializer.serialize(original);
  const blob = await h.exporter.createMp3(original, progress => {
    if (progress.phase === 'rendering' && progress.compartmentIndex === 0) {
      original[0].grid[0][0] = false; original[0].config.bpm = 400; original.push(part({ id: 'C' }));
    }
  });
  assert.equal(id3.read(await blob.arrayBuffer()), expected);
  assert.equal(h.chains.length, 2); assert.equal(h.chains[0].config.bpm, 137);
  assert.equal(h.chains[0].config.volume, .33, 'render matches the canonical stored precision');
  assert.equal(h.chains[0].notes.length, 1); assert.equal(h.chains[1].config.isActive, false);
  assert.ok(h.chains.every(chain => chain.offline && h.contexts.includes(chain.context)));
  disposed(h);
});

test('duration and conservative memory budgets reject before allocating an offline context', async () => {
  const h = harness();
  for (const config of [{ width: 512, bpm: 30 }, { width: 320, bpm: 30 }]) {
    const project = [part(config)], estimate = h.exporter.estimate(project);
    assert.ok(estimate.durationSeconds > limits.maxDurationSeconds || estimate.estimatedBytes > limits.maxEstimatedBytes);
    await assert.rejects(h.exporter.createMp3(project), error => error.code === 'budget');
  }
  assert.equal(h.contexts.length, 0); assert.equal(h.chunks.length, 0);
  await h.exporter.createMp3([part()]); disposed(h);
});

test('empty, malformed, sparse and oversized source grids are rejected before rendering', async () => {
  const h = harness();
  const sparse = part(); sparse.grid[0] = Array(16);
  const badWidth = part(); badWidth.config.width = Infinity;
  for (const project of [[], [badWidth], [sparse], [part({ bpm: 0 })], Array.from({length: 33}, () => part())]) {
    await assert.rejects(h.exporter.createMp3(project), error => error.code === 'invalid');
  }
  assert.equal(h.contexts.length, 0);
});

test('sampler failure, timeout, construction, trigger and render errors dispose all owned resources', async () => {
  for (const fail of ['construct', 'connect', 'trigger', 'render']) {
    const h = harness({ fail }), project = [part()]; project[0].grid[0][0] = true;
    await assert.rejects(h.exporter.createMp3(project), new RegExp(fail === 'construct' ? 'construction' : fail));
    disposed(h); assert.equal(h.exporter._busy, false);
  }
  let reject;
  const h = harness({ ready: new Promise((_, no) => { reject = no; }) });
  const exporting = h.exporter.createMp3([part({ waveType: 'piano' })]);
  reject(Error('missing sample')); await assert.rejects(exporting, /missing sample/); disposed(h);
  const timed = harness({ ready: new Promise(() => {}), fastTimeout: true });
  await assert.rejects(timed.exporter.createMp3([part()]), error => error.code === 'timeout'); disposed(timed);
});

test('cancelled sampling releases immediately, duplicate exports are rejected, retry succeeds', async () => {
  let resolve;
  const h = harness({ ready: new Promise(yes => { resolve = yes; }) }), controller = new AbortController();
  const pending = h.exporter.createMp3([part()], undefined, controller.signal);
  await assert.rejects(h.exporter.createMp3([part()]), error => error.code === 'busy');
  controller.abort(); await assert.rejects(pending, { name: 'AbortError' }); disposed(h);
  resolve(); await h.exporter.createMp3([part()]); disposed(h);
});

test('cancellation retains ownership until a native render settles, then permits retry', async () => {
  let complete;
  const rendering = new Promise(resolve => { complete = resolve; });
  const h = harness({ renderPending: rendering }), controller = new AbortController();
  const pending = h.exporter.createMp3([part()], undefined, controller.signal);
  await flush(); controller.abort();
  assert.equal(h.contexts[0].disposed, false, 'do not dispose nodes still being rendered');
  await assert.rejects(h.exporter.createMp3([part()]), error => error.code === 'busy');
  complete(); await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(h.chunks.length, 0); disposed(h);
  await h.exporter.createMp3([part()]); disposed(h);
});

test('pre-cancel and cancellation during cooperative encoding produce no download', async () => {
  const h = harness(), before = new AbortController(); before.abort();
  await assert.rejects(h.exporter.exportAll([part()], undefined, before.signal), { name: 'AbortError' });
  assert.equal(h.contexts.length, 0);
  const encoding = new AbortController();
  await assert.rejects(h.exporter.exportAll([part()], p => { if (p.phase === 'encoding') encoding.abort(); }, encoding.signal), { name: 'AbortError' });
  assert.equal(h.downloads.length, 0); assert.ok(h.chunks.length > 0); disposed(h);
  await h.exporter.exportAll([part()]); assert.equal(h.downloads.length, 1);
});

test('mixing preserves overlapping middle tails, final length and stereo PCM clipping', async () => {
  const h = harness(), project = [part(), part({ id: 'B' })], estimate = h.exporter.estimate(project);
  await h.exporter.createMp3(project);
  const left = h.chunks.flatMap(chunk => chunk.left), right = h.chunks.flatMap(chunk => chunk.right);
  assert.equal(left.length, estimate.totalSamples);
  const boundary = estimate.parts[0].loopSamples;
  assert.equal(left[boundary - 1], Math.trunc(.25 * 0x7fff));
  assert.equal(left[boundary], Math.trunc(.5 * 0x7fff));
  assert.equal(right[boundary], -.5 * 0x8000);
  assert.equal(left.at(-1), Math.trunc(.25 * 0x7fff));
  const signal = new AbortController();
  // Exercise the actual encoder conversion on peaks beyond full scale, mono already mixed.
  await h.exporter._encodeToMp3(new Float32Array([2,-2]), new Float32Array([-2,2]), serializer.serialize([part()]), 1, undefined, signal.signal);
  assert.deepEqual(h.chunks.at(-1), {left:[32767,-32768],right:[-32768,32767]});
  disposed(h);
});

test('progress and encoding exceptions release the export lock and prevent downloads', async () => {
  for (const phase of ['rendering', 'encoding', 'done']) {
    const h = harness();
    await assert.rejects(h.exporter.exportAll([part()], p => { if (p.phase === phase) throw Error('observer failed'); }), /observer failed/);
    assert.equal(h.downloads.length, 0); assert.equal(h.exporter._busy, false); disposed(h);
  }
  const failed = harness({ fail: 'encode' });
  await assert.rejects(failed.exporter.exportAll([part()]), /encode failed/);
  assert.equal(failed.exporter._busy, false); disposed(failed);
});

test('parallel groups mix at shared start offset and advance by slowest member before next stage', async () => {
  const h = harness();
  const project = [
    part({ id: 'A', width: 2, bpm: 120, isParallel: false }), // loopSamples = 0.25s = 11025
    part({ id: 'B', width: 1, bpm: 120, isParallel: true }),  // loopSamples = 0.125s = 5513 (shares offset 0)
    part({ id: 'C', width: 1, bpm: 120, isParallel: false }), // starts after max(A, B) = 0.25s = 11025
  ];
  const estimate = h.exporter.estimate(project);
  assert.equal(estimate.parts[0].startSamples, 0);
  assert.equal(estimate.parts[1].startSamples, 0);
  assert.equal(estimate.parts[2].startSamples, estimate.parts[0].loopSamples);

  const blob = await h.exporter.createMp3(project);
  const embedded = id3.read(await blob.arrayBuffer());
  assert.ok(embedded && embedded.startsWith('TMX_v4|'));

  const left = h.chunks.flatMap(chunk => chunk.left);
  assert.equal(left.length, estimate.totalSamples);
  // Sample 0 combines A (0.25) + B (0.25) = 0.50; parts[2].startSamples mixes A tail (0.25) + B tail (0.25) + C (0.25) = 0.75
  assert.equal(left[0], Math.trunc(.5 * 0x7fff));
  assert.equal(left[estimate.parts[2].startSamples], Math.trunc(.75 * 0x7fff));
  disposed(h);
});
