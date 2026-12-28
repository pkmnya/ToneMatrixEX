const test = require('node:test');
const assert = require('node:assert/strict');
const {loadSource} = require('./helpers/load-source.cjs');
const {showcaseAudioUrl,parseShowcaseIndex} = loadSource('src/ui/ContentSafety.ts');

test('showcase paths remain literal local filenames, including punctuation and encoded-looking names', () => {
  assert.equal(showcaseAudioUrl('folder/a #?%.mp3'), '/pm/folder/a%20%23%3F%25.mp3');
  assert.equal(showcaseAudioUrl('%2e%2e/%2fattack.mp3'), '/pm/%252e%252e/%252fattack.mp3');
  for (const path of ['../x.mp3','a/../x.mp3','https://evil.test/x.mp3','//evil/x.mp3','a\\x.mp3','a/\0.mp3','a/a.wav','javascript:alert(1)',null]) assert.equal(showcaseAudioUrl(path),null);
  const name = '<img src=x onerror=alert(1)>';
  const parsed = parseShowcaseIndex({folders:[{name,sample:'../evil.mp3',songs:[{name,path:'folder/literal.mp3'},{name:'bad',path:'https://evil/x.mp3'}]}]});
  assert.equal(parsed[0].name,name); assert.equal(parsed[0].songs[0].name,name); assert.equal(parsed[0].songs.length,1); assert.equal(parsed[0].sample,null);
  assert.deepEqual(parseShowcaseIndex({folders:Array(257).fill({})}),[]);
});

test('idle grids have no recurring animation callbacks; cursor changes do not recalculate geometry', () => {
  const pending = new Map(); let next = 0, draws = 0, geometry = 0;
  const canvas = {getContext:() => ({}),addEventListener(){},removeEventListener(){},style:{}};
  const {GridRenderer} = loadSource('src/renderer/GridRenderer.ts', {}, {
    requestAnimationFrame:fn => {const id=++next;pending.set(id,fn);return id;},cancelAnimationFrame:id => pending.delete(id),
  });
  const renderer = new GridRenderer(canvas,{onCellToggled(){},onTestNote(){}});
  renderer._draw = () => draws++; renderer._recalcCellSize = () => geometry++;
  const state = {config:{width:1,noteRange:'pentatonic'},grid:[Array(16).fill(false)],currentColumn:-1};
  renderer.setState(state); renderer.markDirty(); renderer.markDirty(); assert.equal(pending.size,1);
  const flush = () => {const callbacks=[...pending.values()];pending.clear();callbacks.forEach(fn => fn());};
  flush(); assert.equal(draws,1); assert.equal(pending.size,0); assert.equal(geometry,1);
  state.currentColumn=0; renderer.setState(state); flush(); assert.equal(geometry,1); assert.equal(draws,2);
  renderer.resize(); flush(); assert.equal(geometry,2);
  renderer.markDirty(); renderer.destroy(); assert.equal(pending.size,0);
  renderer.markDirty(); assert.equal(pending.size,0);
});

test('GridRenderer setRecColumn schedules redraw only on change and CompartmentPanel pentatonic pad picks 4 distinct scale degrees', () => {
  const pending = new Map(); let next = 0, draws = 0;
  const canvas = { getContext: () => ({}), addEventListener() {}, removeEventListener() {}, style: {} };
  const { GridRenderer } = loadSource('src/renderer/GridRenderer.ts', {}, {
    requestAnimationFrame: fn => { const id = ++next; pending.set(id, fn); return id; },
    cancelAnimationFrame: id => pending.delete(id),
  });
  const renderer = new GridRenderer(canvas, { onCellToggled() {}, onTestNote() {} });
  renderer._draw = () => draws++;
  renderer._recalcCellSize = () => {};
  const flush = () => { const cbs = [...pending.values()]; pending.clear(); cbs.forEach(fn => fn()); };
  flush(); assert.equal(draws, 1);
  renderer.setRecColumn(2); flush(); assert.equal(draws, 2);
  renderer.setRecColumn(2); assert.equal(pending.size, 0);
  renderer.setRecColumn(null); flush(); assert.equal(draws, 3);
  renderer.destroy();

  // Verify pentatonic _fillHarmonicPad fills 4 distinct rows (I-V-vi-ii) rather than repeating I
  const { AppStore } = loadSource('src/core/AppStore.ts', {}, { window: { innerWidth: 1280, addEventListener() {}, removeEventListener() {} } });
  const store = new AppStore();
  const id = store.getAll()[0].config.id;
  const { CompartmentPanel } = loadSource('src/ui/CompartmentPanel.ts', {
    '../core/AppStore': { appStore: store },
    '../audio/AudioEngine': { audioEngine: { disposePool() {} } },
    '../renderer/GridRenderer': {},
    '../core/i18n': { t: k => k },
  }, { window: new EventTarget(), document: new EventTarget() });
  const panel = Object.create(CompartmentPanel.prototype);
  panel._id = id;
  panel._fillHarmonicPad();
  const grid = store.getState(id).grid;
  const filledRows = [0, 4, 8, 12].map(col => grid[col].findIndex(Boolean));
  assert.equal(new Set(filledRows).size, 4, `Expected 4 distinct rows in pentatonic pad, got ${JSON.stringify(filledRows)}`);
});
