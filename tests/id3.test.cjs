const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./helpers/load-source.cjs');
const { ProjectId3: id3 } = loadSource('src/export/ProjectId3.ts');
const { EXPORT_LIMITS: limits } = loadSource('src/export/ExportLimits.ts');
const code = 'TMX_v3|1,137,0,1,0,0.00,720,0,8000';
const sync = value => [(value >>> 21) & 127, (value >>> 14) & 127, (value >>> 7) & 127, value & 127];
const be = value => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const ascii = value => [...Buffer.from(value)];
function frame(id, payload, version = 3, flags = [0, 0]) {
  return [...ascii(id), ...(version === 4 ? sync(payload.length) : be(payload.length)), ...flags, ...payload];
}
function tag(frames, version = 3, { extension = [], footer = false, padding = [] } = {}) {
  const data = [...extension, ...frames.flat(), ...padding];
  const header = [...ascii('ID3'), version, 0, (extension.length ? 0x40 : 0) | (footer ? 0x10 : 0), ...sync(data.length)];
  return Uint8Array.from([...header, ...data, ...(footer ? [...ascii('3DI'), ...header.slice(3)] : [])]);
}
const read = bytes => id3.read(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
const project = (encoding = 0) => [encoding, ...ascii('TONEMATRIX_STATE\0' + code)];

test('writer uses standards-compliant v2.3 Latin-1 with exact tag and frame sizes', () => {
  const bytes = id3.create(code);
  assert.deepEqual([...bytes.subarray(0, 6)], [73, 68, 51, 3, 0, 0]);
  assert.equal(bytes[20], 0); assert.equal(read(bytes), code);
  assert.equal(new DataView(bytes.buffer).getUint32(14), bytes.length - 20);
});

test('TXXX boundaries isolate following printable frames, padding and audio payload', () => {
  const bytes = tag([frame('TIT2', [0, ...ascii('title')]), frame('TXXX', project()), frame('TEST', ascii('ABCDEF'))], 3, { padding: [0,0,0] });
  assert.equal(read(Uint8Array.from([...bytes, ...ascii('TONEMATRIX_STATE\0evil audio')])), code);
  assert.equal(read(tag([frame('TEST', project())])), null, 'do not scan unrelated frame payloads');
  assert.equal(read(Uint8Array.from(ascii('audio TONEMATRIX_STATE\0' + code))), null);
});

test('old project v2.3 UTF-8 exports and v2.4 syncsafe frames remain readable', () => {
  assert.equal(read(tag([frame('TXXX', project(3))])), code);
  assert.equal(read(tag([frame('TXXX', project(3), 4), frame('TEST', Array(180).fill(65), 4)], 4)), code);
  assert.equal(read(tag([frame('TXXX', project(), 4)], 4, { footer: true })), code);
});

test('UTF-16 text and extended headers have bounded decoding and correct offsets', () => {
  const utf16 = value => [...Buffer.from(value, 'utf16le')];
  const payload = [1, 255, 254, ...utf16('TONEMATRIX_STATE\0'), 255, 254, ...utf16(code)];
  assert.equal(read(tag([frame('TXXX', payload)], 3, { extension: [...be(6), 0,0,0,0,0,0] })), code);
  assert.equal(read(tag([frame('TXXX', project(3), 4)], 4, { extension: [...sync(6), 1, 0] })), code);
});

test('truncation, oversized sizes, unknown versions and unsupported flags are rejected', () => {
  const valid = id3.create(code);
  for (let cut = 0; cut < valid.length; cut++) assert.equal(read(valid.slice(0, cut)), null, 'cut=' + cut);
  for (const mutate of [
    b => { b[3] = 2; }, b => { b[3] = 5; }, b => { b[4] = 255; }, b => { b[5] = 0x80; },
    b => { b[5] = 1; }, b => { b[6] = 128; }, b => { b[14] = 127; },
    b => { b[19] = 0x80; }, b => { b[18] = 1; }, b => { b[20] = 5; },
  ]) { const bytes = valid.slice(); mutate(bytes); assert.equal(read(bytes), null); }
  const large = new Uint8Array(limits.maxId3Bytes + 1); large.set(valid);
  large.set(sync(limits.maxId3Bytes), 6); assert.equal(read(large), null);
});

test('duplicate projects, corrupt later frames and invalid text cannot produce partial recovery', () => {
  assert.equal(read(tag([frame('TXXX', project()), frame('TXXX', project())])), null);
  assert.equal(read(tag([frame('TXXX', project()), ascii('TEST')])), null);
  assert.equal(read(tag([frame('TXXX', project())], 3, { padding: [0,65] })), null);
  assert.equal(read(tag([frame('TXXX', [0, ...ascii('TONEMATRIX_STATE\0bad')])])), null);
  assert.equal(read(tag([frame('TXXX', [3, ...ascii('TONEMATRIX_STATE\0'), 0xc0, 0xc0])])), null);
  const noDescription = tag([frame('TXXX', [0, ...ascii(code)])]); assert.equal(read(noDescription), null);
});
