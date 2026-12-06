const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./helpers/load-source.cjs');

const compartment = (id, width = 1, bpm = 120, isActive = true) => ({
  config: { id, label: id, width, bpm, isActive, noteRange: 'pentatonic', waveType: 'sine', volume: .8, panelWidth: 720, fxType: 'none' },
  grid: Array.from({ length: width }, () => Array(16).fill(false)), currentColumn: -1,
});

function harness(states, init = async () => {}) {
  const { AppStore } = loadSource('src/core/AppStore.ts', { './i18n': { t: key => key } }, { window: { addEventListener() {} } });
  const store = new AppStore();
  store.loadProject(states);
  const draws = [], plays = [], repeats = [], cleared = [], tempos = [], cancelledTempos = [];
  const transport = {
    bpm: { value: 120, cancelScheduledValues(time) { cancelledTempos.push(time); }, setValueAtTime(value, time) { tempos.push({ value, time }); } },
    scheduleRepeat(fn, interval) { assert.equal(interval, '16n'); repeats.push(fn); return repeats.length; },
    clear(id) { cleared.push(id); }, start() {}, stop() {},
  };
  const tone = { immediate: () => 0, getTransport: () => transport, getDraw: () => ({ schedule: (fn, time) => draws.push({ fn, time }) }) };
  const engine = { init, silenceAll() {}, playColumn(id, grid, col, range, time, duration) { plays.push({ id, col, time, duration }); } };
  const { playbackController: controller } = loadSource('src/core/PlaybackController.ts', {
    tone, './AppStore': { appStore: store }, '../audio/AudioEngine': { audioEngine: engine },
  });
  return { controller, store, plays, draws, repeats, cleared, tempos, cancelledTempos, transport,
    tick(time = 0) { repeats.at(-1)(time); }, flush() { while (draws.length) draws.shift().fn(); } };
}

test('one-column relay advances every step even when no Draw callback runs', async () => {
  const h = harness([compartment('A'), compartment('B')]);
  await h.controller.start();
  for (let i = 0; i < 6; i++) h.tick(i * .125);
  assert.deepEqual(h.plays.map(p => p.id), ['A', 'B', 'A', 'B', 'A', 'B']);
  assert.equal(h.repeats.length, 1);
  assert.equal(h.cleared.length, 0);
  assert.equal(h.store.activeCompartmentId, null);
  h.flush();
  assert.equal(h.store.activeCompartmentId, 'B');
  assert.equal(h.store.getState('A').currentColumn, -1);
  assert.equal(h.store.getState('B').currentColumn, 0);
});

test('uneven widths, inactive panels and single-panel loops have exact step counts', async () => {
  const h = harness([compartment('A', 3), compartment('skip', 1, 120, false), compartment('B', 2)]);
  await h.controller.start();
  for (let i = 0; i < 10; i++) h.tick(i * .125);
  assert.deepEqual(h.plays.map(p => p.id + p.col), ['A0','A1','A2','B0','B1','A0','A1','A2','B0','B1']);
  const one = harness([compartment('only')]);
  await one.controller.start();
  for (let i = 0; i < 4; i++) { one.tick(i); one.flush(); }
  assert.deepEqual(one.plays.map(p => p.col), [0, 0, 0, 0]);
});

test('BPM changes use audio timestamps and explicit note durations without rescheduling', async () => {
  const h = harness([compartment('A', 1, 400), compartment('B', 2, 200)]);
  await h.controller.start();
  assert.equal(h.transport.bpm.value, 400);
  h.tick(1);
  h.tick(1.0375);
  h.store.updateConfig('B', { bpm: 300 });
  h.tick(1.1125);
  assert.deepEqual(h.tempos, [{ value: 200, time: 1.0375 }, { value: 300, time: 1.1125 }]);
  assert.deepEqual(h.plays.map(p => p.duration), [.0375, .075, .05]);
  assert.equal(h.repeats.length, 1);
  assert.equal(h.cleared.length, 0);
});

test('stop invalidates queued Draw and transport callbacks, including after restart', async () => {
  const h = harness([compartment('A', 2), compartment('B')]);
  await h.controller.start();
  h.tick(0);
  const oldTick = h.repeats[0];
  h.controller.stop();
  h.flush();
  oldTick(1);
  assert.equal(h.plays.length, 1);
  assert.equal(h.store.activeCompartmentId, null);
  assert.ok(h.store.getAll().every(s => s.currentColumn === -1));
  await h.controller.start();
  h.tick(2);
  const validDraw = h.draws.splice(0);
  oldTick(3);
  assert.equal(h.plays.length, 2);
  h.draws.push(...validDraw);
  h.flush();
  assert.equal(h.store.getState('A').currentColumn, 0);
  assert.deepEqual(h.cleared, [1]);
  assert.equal(h.repeats.length, 2);
});

test('a Draw callback from a previous session cannot overwrite new playback', async () => {
  const h = harness([compartment('A', 3)]);
  await h.controller.start();
  h.tick(0); h.tick(.125);
  const oldDraws = h.draws.splice(0);
  h.controller.stop();
  await h.controller.start();
  h.tick(1); h.flush();
  oldDraws.forEach(d => d.fn());
  assert.equal(h.store.getState('A').currentColumn, 0);
});

test('stop during asynchronous audio unlock cancels the pending start', async () => {
  let unlock;
  const h = harness([compartment('A')], () => new Promise(resolve => { unlock = resolve; }));
  const pending = h.controller.start();
  await h.controller.start(); // duplicate requests must not allocate another schedule
  h.controller.stop();
  unlock();
  await pending;
  assert.equal(h.repeats.length, 0);
  assert.equal(h.store.isPlaying, false);
});

test('deactivation follows original order and stops if no enabled panel remains', async () => {
  const h = harness([compartment('A'), compartment('B'), compartment('C')]);
  await h.controller.start();
  h.tick(0); h.tick(.125);
  h.store.updateConfig('B', { isActive: false });
  h.tick(.25);
  assert.equal(h.plays.at(-1).id, 'C');
  h.store.updateConfig('A', { isActive: false });
  h.store.updateConfig('C', { isActive: false });
  h.flush();
  assert.equal(h.store.isPlaying, false);
  assert.equal(h.store.activeCompartmentId, null);
});

test('deletion, width shrink and project replacement cannot revive stale playback', async () => {
  const h = harness([compartment('A', 4), compartment('B')]);
  await h.controller.start();
  h.tick(0); h.tick(.125);
  h.store.updateConfig('A', { width: 1 });
  h.tick(.25);
  assert.equal(h.plays.at(-1).id, 'B');
  h.store.removeCompartment('B');
  h.tick(.375);
  assert.equal(h.plays.at(-1).id, 'A');
  h.store.loadProject([compartment('new')]);
  h.tick(.5); h.flush();
  assert.equal(h.plays.length, 4);
  assert.equal(h.store.getState('new').currentColumn, -1);
  assert.equal(h.store.isPlaying, false);
});

test('no active panel starts no schedule; relay notifications are emitted once per visible switch', async () => {
  const disabled = harness([compartment('A', 1, 120, false)]);
  await disabled.controller.start();
  assert.equal(disabled.repeats.length, 0);
  const h = harness([compartment('A'), compartment('B')]);
  const relays = [];
  h.store.subscribe(event => { if (event.type === 'RELAY_SWITCHED') relays.push(event); });
  await h.controller.start();
  h.tick(0); h.tick(.125); h.flush();
  assert.deepEqual(relays, [
    { type: 'RELAY_SWITCHED', fromId: null, toId: 'A' },
    { type: 'RELAY_SWITCHED', fromId: 'A', toId: 'B' },
  ]);
});

test('live zero volume reaches exact zero gain and can be restored', () => {
  const volume = { value: -2 };
  const notes = [];
  class Synth { triggerAttackRelease(...args) { notes.push(args); } }
  const synth = new Synth();
  const tone = { start: async () => {}, gainToDb: value => 20 * Math.log10(value), PolySynth: Synth, Sampler: class {} };
  const { AudioEngine } = loadSource('src/audio/AudioEngine.ts', {
    tone, './AudioFactory': { AudioFactory: { buildAudioChain: () => ({ synthNode: synth, fxNode: null, volNode: { volume }, ready: Promise.resolve() }) } },
  }, { document: { addEventListener() {} } });
  const engine = new AudioEngine();
  engine.createPool(compartment('A').config);
  engine.setVolume('A', 0);
  assert.equal(volume.value, -Infinity);
  assert.equal(10 ** (volume.value / 20), 0);
  engine.setVolume('A', .8);
  assert.ok(Math.abs(10 ** (volume.value / 20) - .8) < 1e-12);
  const previous = volume.value;
  engine.setVolume('A', NaN);
  assert.equal(volume.value, previous);
  engine.playColumn('A', [[true]], 0, 'pentatonic', 1, .0375);
  assert.equal(notes[0][1], .0375);
});

const parallelComp = (id, width, bpm, isParallel, isActive = true) => ({
  ...compartment(id, width, bpm, isActive),
  config: { ...compartment(id, width, bpm, isActive).config, isParallel },
});

test('parallel groups play independently at own BPMs, wait for slowest teammate, then advance and loop', async () => {
  // P1: 2 cols @ 120 BPM (0.250s), P2: 2 cols @ 240 BPM (0.125s), P3: 1 col @ 60 BPM (0.250s), P4: 1 col @ 120 BPM (0.125s)
  const h = harness([
    parallelComp('P1', 2, 120, false),
    parallelComp('P2', 2, 240, true),
    parallelComp('P3', 1, 60, true),
    parallelComp('P4', 1, 120, false),
  ]);
  await h.controller.start();
  assert.equal(h.transport.bpm.value, 240);

  // Tick every 0.0625s (16n @ 240 BPM) from 0 to 0.375s
  for (let i = 0; i < 7; i++) h.tick(i * 0.0625);

  const summary = h.plays.map(p => `${p.id}${p.col}@${p.time.toFixed(4)}`);
  assert.deepEqual(summary, [
    'P10@0.0000',
    'P20@0.0000',
    'P30@0.0000',
    'P21@0.0625',
    'P11@0.1250',
    // P2 & P3 done; waiting for P1 (ends at 0.2500) -> P4 enters at 0.2500 -> loops back to block 1 at 0.3750
    'P40@0.2500',
    'P10@0.3750',
    'P20@0.3750',
    'P30@0.3750',
  ]);

  // Verify Draw cursor progression across barrier & waiting state
  const seenStates = [];
  while (h.draws.length) {
    const d = h.draws.shift();
    d.fn();
    seenStates.push({
      time: Number(d.time.toFixed(4)),
      active: [...h.store.activeCompartmentIds],
      p2Col: h.store.getState('P2').currentColumn,
    });
  }
  const at00625 = seenStates.find(s => s.time === 0.0625);
  assert.deepEqual(at00625.active, ['P1', 'P2', 'P3']);
  assert.equal(at00625.p2Col, 1);
  const at0125 = seenStates.filter(s => s.time === 0.125).at(-1);
  assert.equal(at0125.p2Col, -1, 'P2 resets its column while waiting for P1 & P3');
  const at0250 = seenStates.filter(s => s.time === 0.25).at(-1);
  assert.deepEqual(at0250.active, ['P4']);
  const at0375 = seenStates.filter(s => s.time === 0.375).at(-1);
  assert.deepEqual(at0375.active, ['P1', 'P2', 'P3']);
});

test('deactivating a middle parallel compartment keeps the rest of its group parallel', async () => {
  const h = harness([
    parallelComp('P1', 1, 120, false, true),
    parallelComp('P2', 1, 120, true, false),
    parallelComp('P3', 1, 120, true, true),
  ]);
  await h.controller.start();
  h.tick(0);
  assert.deepEqual(h.plays.map(p => p.id), ['P1', 'P3']);
  h.flush();
  assert.deepEqual(h.store.activeCompartmentIds, ['P1', 'P3']);
});
