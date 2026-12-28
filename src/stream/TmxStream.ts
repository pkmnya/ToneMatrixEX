/**
 * TmxStream — sequential, zero-lookahead, ultra-compact streaming audio protocol (`TMX_s1|` / `.tmxbin`).
 *
 * Binary layout:
 *   Header (8 bytes):
 *     [0..3]  'T','M','X','S'
 *     [4]     version = 1
 *     [5]     flags (bit0 = loop)
 *     [6..7]  ticksPerSec (uint16 LE, default 250 => 4 ms/tick)
 *
 *   Time-ordered opcodes (strictly sequential, zero heap-matrix allocation):
 *     0x00..0x7F : WAIT_SHORT (ticks = opcode + 1)             [1 byte: 4..512 ms @ 250 Hz]
 *     0x80       : WAIT_LONG + uleb128(ticks)                  [2-3 bytes]
 *     0x81       : PATCH + ch(u8) + wave(u8) + fx(u8) + vol(u8)[5 bytes]
 *     0x82       : NOTE_LONG + ch(u8) + pitch(u8) + uleb128(durTicks) + vel(u8)
 *     0x90..0x9F : NOTE_SHORT (ch = op & 0x0F) + pitch(u8) + durTicks(u8) + vel(u8) [4 bytes]
 *     0xA0..0xAF : CHORD_U64 (ch = op & 0x0F) + baseMidi(u8) + durTicks(u8) + vel(u8) + maskLo(u32) + maskHi(u32) [12 bytes]
 *     0xB0..0xBF : SWEEP (ch = op & 0x0F) + wave(u8) + startHz(u16) + endHz(u16) + durTicks(u8) + vel(u8) [8 bytes]
 *     0xC0..0xCF : NOISE (ch = op & 0x0F) + noiseType(u8) + filterType(u8) + startCutHz(u16) + endCutHz(u16) + durTicks(u8) + vel(u8) [9 bytes]
 *     0xD0       : DUCK + chMask(u16) + gainScale(u8) + holdTicks(u16) [6 bytes]
 *     0xFF       : END                                         [1 byte]
 */

import { groupParallelItems } from '../core/ParallelGroups';
import { rowToFrequency, rowToMidi, type ScaleOptions } from '../core/ScaleBuilder';
import type { CompartmentState, FxType, WaveType } from '../core/types';
import { NOTE_RANGE_ROWS } from '../core/types';
import { SFX_PRESETS } from '../api/SfxPresets';
import type { SfxLayerInput, SfxPresetName } from '../api/types';

export const STREAM_MAGIC = [0x54, 0x4d, 0x58, 0x53] as const; // 'TMXS'
export const STREAM_VERSION = 1;
export const DEFAULT_TICKS_PER_SEC = 250; // 4 ms/tick -> 1..128 ticks covers 4..512 ms in 1 byte
export const STREAM_PREFIX = 'TMX_s1|';

export const WAVE_TO_STREAM_CODE: Record<WaveType, number> = {
  sine: 0,
  sawtooth: 1,
  square: 2,
  triangle: 3,
  piano: 4,
  musicbox: 5,
  noise: 6,
  drum: 7,
};
export const STREAM_CODE_TO_WAVE: readonly WaveType[] = [
  'sine', 'sawtooth', 'square', 'triangle', 'piano', 'musicbox', 'noise', 'drum',
];

export const FX_TO_STREAM_CODE: Record<FxType, number> = {
  none: 0,
  sustain: 1,
  pingpong: 2,
  chorus: 3,
  phaser: 4,
  tremolo: 5,
  punch: 6,
  drop: 7,
  rise: 8,
};
export const STREAM_CODE_TO_FX: readonly FxType[] = [
  'none', 'sustain', 'pingpong', 'chorus', 'phaser', 'tremolo', 'punch', 'drop', 'rise',
];

export const NOISE_TO_CODE = { white: 0, pink: 1, brown: 2 } as const;
export const FILTER_TO_CODE = { none: 0, lowpass: 1, bandpass: 2, highpass: 3 } as const;

export interface StreamHeader {
  version: number;
  loop: boolean;
  ticksPerSec: number;
}

export type StreamCommand =
  | { op: 'wait'; ticks: number }
  | { op: 'patch'; ch: number; wave: WaveType; fx: FxType; volume: number }
  | { op: 'note'; ch: number; pitch: number; durTicks: number; vel: number }
  | { op: 'chord_u64'; ch: number; baseMidi: number; durTicks: number; vel: number; maskLo: number; maskHi: number }
  | { op: 'sweep'; ch: number; wave: 'sine' | 'sawtooth' | 'square' | 'triangle'; startHz: number; endHz: number; durTicks: number; vel: number }
  | { op: 'noise'; ch: number; noiseType: 'white' | 'pink' | 'brown'; filterType: 'none' | 'lowpass' | 'bandpass' | 'highpass'; startCutHz: number; endCutHz: number; durTicks: number; vel: number }
  | { op: 'duck'; chMask: number; gainScale: number; holdTicks: number }
  | { op: 'end' };

export class TmxStreamWriter {
  private buf: number[] = [];
  private ticksPerSec: number;

  constructor(options?: { loop?: boolean; ticksPerSec?: number }) {
    this.ticksPerSec = Math.max(50, Math.min(2000, Math.round(options?.ticksPerSec ?? DEFAULT_TICKS_PER_SEC)));
    const flags = options?.loop ? 1 : 0;
    this.buf.push(...STREAM_MAGIC, STREAM_VERSION, flags, this.ticksPerSec & 0xff, (this.ticksPerSec >> 8) & 0xff);
  }

  private pushU16(v: number): void {
    const clamped = Math.max(0, Math.min(0xffff, Math.round(v)));
    this.buf.push(clamped & 0xff, (clamped >> 8) & 0xff);
  }

  private pushU32(v: number): void {
    const u = v >>> 0;
    this.buf.push(u & 0xff, (u >>> 8) & 0xff, (u >>> 16) & 0xff, (u >>> 24) & 0xff);
  }

  private pushVarint(v: number): void {
    let n = Math.max(0, Math.floor(v));
    while (n >= 0x80) {
      this.buf.push((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    this.buf.push(n & 0x7f);
  }

  wait(ticks: number): this {
    let t = Math.max(0, Math.round(ticks));
    while (t > 0) {
      if (t <= 128) {
        this.buf.push(t - 1); // 0x00..0x7F => wait 1..128 ticks in 1 byte
        t = 0;
      } else if (t <= 256) {
        this.buf.push(127);
        t -= 128;
      } else {
        this.buf.push(0x80);
        this.pushVarint(t);
        t = 0;
      }
    }
    return this;
  }

  patch(ch: number, wave: WaveType, fx: FxType, volume: number): this {
    this.buf.push(
      0x81,
      ch & 0x0f,
      WAVE_TO_STREAM_CODE[wave] ?? 0,
      FX_TO_STREAM_CODE[fx] ?? 0,
      Math.max(0, Math.min(255, Math.round((volume / 1.5) * 255))),
    );
    return this;
  }

  note(ch: number, midiPitch: number, durTicks: number, velFloat = 0.8): this {
    const c = ch & 0x0f;
    const p = Math.max(0, Math.min(127, Math.round(midiPitch)));
    const d = Math.max(1, Math.round(durTicks));
    const v = Math.max(1, Math.min(255, Math.round(velFloat * 255)));
    if (d <= 255) {
      this.buf.push(0x90 | c, p, d, v);
    } else {
      this.buf.push(0x82, c, p);
      this.pushVarint(d);
      this.buf.push(v);
    }
    return this;
  }

  chordU64(ch: number, midis: readonly number[], durTicks: number, velFloat = 0.8): this {
    if (midis.length === 0) return this;
    const sorted = [...new Set(midis.map((m) => Math.max(0, Math.min(127, Math.round(m)))))].sort((a, b) => a - b);
    const base = sorted[0];
    const maxOffset = sorted[sorted.length - 1] - base;
    const d = Math.max(1, Math.round(durTicks));
    if (sorted.length < 3 || maxOffset >= 64 || d > 255) {
      const scaledVel = velFloat / Math.max(1, Math.sqrt(sorted.length));
      for (const m of sorted) this.note(ch, m, d, scaledVel);
      return this;
    }
    let maskLo = 0;
    let maskHi = 0;
    for (const m of sorted) {
      const bit = m - base;
      if (bit < 32) maskLo |= 1 << bit;
      else maskHi |= 1 << (bit - 32);
    }
    const v = Math.max(1, Math.min(255, Math.round(velFloat * 255)));
    this.buf.push(0xa0 | (ch & 0x0f), base, d, v);
    this.pushU32(maskLo);
    this.pushU32(maskHi);
    return this;
  }

  sweep(
    ch: number,
    wave: 'sine' | 'sawtooth' | 'square' | 'triangle',
    startHz: number,
    endHz: number,
    durTicks: number,
    velFloat = 0.8,
  ): this {
    this.buf.push(0xb0 | (ch & 0x0f), WAVE_TO_STREAM_CODE[wave] & 0x03);
    this.pushU16(startHz);
    this.pushU16(endHz);
    this.buf.push(
      Math.max(1, Math.min(255, Math.round(durTicks))),
      Math.max(1, Math.min(255, Math.round(velFloat * 255))),
    );
    return this;
  }

  noise(
    ch: number,
    noiseType: 'white' | 'pink' | 'brown',
    filterType: 'none' | 'lowpass' | 'bandpass' | 'highpass',
    startCutHz: number,
    endCutHz: number,
    durTicks: number,
    velFloat = 0.8,
  ): this {
    this.buf.push(
      0xc0 | (ch & 0x0f),
      NOISE_TO_CODE[noiseType] ?? 0,
      FILTER_TO_CODE[filterType] ?? 0,
    );
    this.pushU16(startCutHz);
    this.pushU16(endCutHz);
    this.buf.push(
      Math.max(1, Math.min(255, Math.round(durTicks))),
      Math.max(1, Math.min(255, Math.round(velFloat * 255))),
    );
    return this;
  }

  duck(chMask: number, gainScale = 0.35, holdTicks = 15): this {
    this.buf.push(0xd0);
    this.pushU16(chMask);
    this.buf.push(Math.max(0, Math.min(255, Math.round(gainScale * 255))));
    this.pushU16(holdTicks);
    return this;
  }

  finish(): Uint8Array {
    this.buf.push(0xff);
    return Uint8Array.from(this.buf);
  }
}

export function parseStreamHeader(bytes: Uint8Array): StreamHeader {
  if (bytes.length < 9) throw new Error('Stream truncated (< 9 bytes)');
  if (
    bytes[0] !== STREAM_MAGIC[0] ||
    bytes[1] !== STREAM_MAGIC[1] ||
    bytes[2] !== STREAM_MAGIC[2] ||
    bytes[3] !== STREAM_MAGIC[3]
  ) {
    throw new Error('Invalid TMXS magic header');
  }
  const version = bytes[4];
  if (version !== STREAM_VERSION) throw new Error(`Unsupported stream version: ${version}`);
  const flags = bytes[5];
  const ticksPerSec = bytes[6] | (bytes[7] << 8);
  if (ticksPerSec < 20 || ticksPerSec > 4000) throw new Error(`Invalid ticksPerSec: ${ticksPerSec}`);
  return { version, loop: (flags & 1) === 1, ticksPerSec };
}

/** Sequential cursor reader: zero heap matrix allocation; advances O(1) per command. */
export class TmxStreamReader {
  readonly bytes: Uint8Array;
  readonly header: StreamHeader;
  cursor = 8;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.header = parseStreamHeader(bytes);
  }

  reset(): void {
    this.cursor = 8;
  }

  private readU8(): number {
    if (this.cursor >= this.bytes.length) throw new Error('Unexpected end of stream');
    return this.bytes[this.cursor++];
  }

  private readU16(): number {
    const lo = this.readU8();
    const hi = this.readU8();
    return lo | (hi << 8);
  }

  private readU32(): number {
    const b0 = this.readU8();
    const b1 = this.readU8();
    const b2 = this.readU8();
    const b3 = this.readU8();
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  }

  private readVarint(): number {
    let shift = 0;
    let val = 0;
    while (shift <= 28) {
      const b = this.readU8();
      val |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return val >>> 0;
      shift += 7;
    }
    throw new Error('Malformed varint in stream');
  }

  next(): StreamCommand {
    if (this.cursor >= this.bytes.length) return { op: 'end' };
    const opcode = this.readU8();
    if (opcode <= 0x7f) {
      return { op: 'wait', ticks: opcode + 1 };
    }
    if (opcode === 0x80) {
      return { op: 'wait', ticks: this.readVarint() };
    }
    if (opcode === 0x81) {
      const ch = this.readU8() & 0x0f;
      const wave = STREAM_CODE_TO_WAVE[this.readU8()] ?? 'sine';
      const fx = STREAM_CODE_TO_FX[this.readU8()] ?? 'none';
      const volume = (this.readU8() / 255) * 1.5;
      return { op: 'patch', ch, wave, fx, volume };
    }
    if (opcode === 0x82) {
      const ch = this.readU8() & 0x0f;
      const pitch = this.readU8() & 0x7f;
      const durTicks = this.readVarint();
      const vel = this.readU8() / 255;
      return { op: 'note', ch, pitch, durTicks, vel };
    }
    if (opcode >= 0x90 && opcode <= 0x9f) {
      const ch = opcode & 0x0f;
      const pitch = this.readU8() & 0x7f;
      const durTicks = this.readU8();
      const vel = this.readU8() / 255;
      return { op: 'note', ch, pitch, durTicks, vel };
    }
    if (opcode >= 0xa0 && opcode <= 0xaf) {
      const ch = opcode & 0x0f;
      const baseMidi = this.readU8() & 0x7f;
      const durTicks = this.readU8();
      const vel = this.readU8() / 255;
      const maskLo = this.readU32();
      const maskHi = this.readU32();
      return { op: 'chord_u64', ch, baseMidi, durTicks, vel, maskLo, maskHi };
    }
    if (opcode >= 0xb0 && opcode <= 0xbf) {
      const ch = opcode & 0x0f;
      const wIdx = this.readU8() & 0x03;
      const wave = (STREAM_CODE_TO_WAVE[wIdx] as 'sine' | 'sawtooth' | 'square' | 'triangle') ?? 'square';
      const startHz = this.readU16();
      const endHz = this.readU16();
      const durTicks = this.readU8();
      const vel = this.readU8() / 255;
      return { op: 'sweep', ch, wave, startHz, endHz, durTicks, vel };
    }
    if (opcode >= 0xc0 && opcode <= 0xcf) {
      const ch = opcode & 0x0f;
      const nCode = this.readU8();
      const fCode = this.readU8();
      const noiseType = nCode === 1 ? 'pink' : nCode === 2 ? 'brown' : 'white';
      const filterType = fCode === 1 ? 'lowpass' : fCode === 2 ? 'bandpass' : fCode === 3 ? 'highpass' : 'none';
      const startCutHz = this.readU16();
      const endCutHz = this.readU16();
      const durTicks = this.readU8();
      const vel = this.readU8() / 255;
      return { op: 'noise', ch, noiseType, filterType, startCutHz, endCutHz, durTicks, vel };
    }
    if (opcode === 0xd0) {
      const chMask = this.readU16();
      const gainScale = this.readU8() / 255;
      const holdTicks = this.readU16();
      return { op: 'duck', chMask, gainScale, holdTicks };
    }
    if (opcode === 0xff) {
      return { op: 'end' };
    }
    throw new Error(`Unknown stream opcode 0x${opcode.toString(16)}`);
  }
}

/** Browser- and Node-safe base64url encoder/decoder without relying on Node Buffer. */
export function bytesToStreamString(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const b64 = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${STREAM_PREFIX}${b64}`;
}

export function streamStringToBytes(raw: string): Uint8Array {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(STREAM_PREFIX)) throw new Error('Invalid TMX_s1| stream prefix');
  let b64 = trimmed.slice(STREAM_PREFIX.length).replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4 !== 0) b64 += '=';
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export const encodeStreamText = bytesToStreamString;
export const decodeStreamText = streamStringToBytes;

interface ScheduledStreamEvent {
  tick: number;
  order: number;
  emit: (w: TmxStreamWriter) => void;
}

/**
 * Compiles any multi-compartment ToneMatrixEX arrangement (including `isParallel` barrier groups,
 * Key/Octave windowing, sharps, drums, noise, and drop/rise FX) into a strictly time-ordered TMX-Stream.
 */
export function compileProjectToTmxStream(
  compartments: readonly CompartmentState[],
  options?: { loop?: boolean; ticksPerSec?: number; includeInactive?: boolean },
): { bytes: Uint8Array; streamCode: string; ticksPerSec: number; totalTicks: number; eventCount: number } {
  const ticksPerSec = options?.ticksPerSec ?? DEFAULT_TICKS_PER_SEC;
  const active = options?.includeInactive ? [...compartments] : compartments.filter((c) => c.config.isActive);
  const source = active.length > 0 ? active : [...compartments];
  const blocks = groupParallelItems(source, (c) => Boolean(c.config.isParallel));

  const events: ScheduledStreamEvent[] = [];
  let seq = 0;
  let blockStartSec = 0;
  const lastPatch = new Map<number, string>();

  for (const block of blocks) {
    let maxBlockSec = 0;
    for (let mIdx = 0; mIdx < block.items.length; mIdx++) {
      const comp = block.items[mIdx];
      const ch = mIdx % 16;
      const { config, grid, sharps } = comp;
      const safeBpm = Math.max(30, Math.min(400, config.bpm || 120));
      const stepSec = 60 / (safeBpm * 4);
      const stepTicks = Math.max(1, Math.round(stepSec * ticksPerSec));
      const durTicks = config.fxType === 'punch' ? Math.max(1, Math.round(stepTicks * 0.45)) : stepTicks;

      const patchSig = `${config.waveType}|${config.fxType}|${config.volume.toFixed(2)}`;
      const blockStartTick = Math.round(blockStartSec * ticksPerSec);
      if (lastPatch.get(ch) !== patchSig) {
        lastPatch.set(ch, patchSig);
        events.push({
          tick: blockStartTick,
          order: seq++,
          emit: (w) => w.patch(ch, config.waveType, config.fxType, config.volume),
        });
      }

      const rows = NOTE_RANGE_ROWS[config.noteRange];
      const baseOpts: ScaleOptions = {
        transpose: config.transpose,
        octaveOffset: config.octaveOffset,
        fullChromatic: config.fullChromatic,
      };

      for (let col = 0; col < config.width; col++) {
        const tick = Math.round((blockStartSec + col * stepSec) * ticksPerSec);
        const midis: number[] = [];
        const freqs: number[] = [];
        for (let r = 0; r < rows; r++) {
          if (!grid[col]?.[r]) continue;
          const opts = { ...baseOpts, sharp: Boolean(sharps?.[col]?.[r]) };
          midis.push(rowToMidi(config.noteRange, r, opts));
          freqs.push(rowToFrequency(config.noteRange, r, opts));
        }
        if (midis.length === 0) continue;
        const polyVel = Math.max(0.25, Math.min(1.0, 1 / Math.sqrt(midis.length)));

        if (config.waveType === 'noise') {
          for (const f of freqs) {
            events.push({
              tick,
              order: seq++,
              emit: (w) => w.noise(ch, 'white', 'bandpass', Math.min(7500, f * 1.4), Math.max(200, f * 0.6), durTicks, polyVel),
            });
          }
        } else if (config.waveType === 'drum') {
          for (const f of freqs) {
            events.push({
              tick,
              order: seq++,
              emit: (w) => w.sweep(ch, 'triangle', Math.min(600, Math.max(85, f * 1.5)), Math.max(36, f * 0.45), durTicks, polyVel),
            });
          }
        } else if (config.fxType === 'drop' || config.fxType === 'rise') {
          const wave = config.waveType === 'square' || config.waveType === 'sawtooth' || config.waveType === 'triangle' ? config.waveType : 'sine';
          for (const f of freqs) {
            const sHz = Math.max(20, Math.min(20000, config.fxType === 'drop' ? f * 1.25 : f * 0.55));
            const eHz = Math.max(20, Math.min(20000, config.fxType === 'drop' ? f * 0.45 : f * 1.5));
            events.push({ tick, order: seq++, emit: (w) => w.sweep(ch, wave, sHz, eHz, durTicks, polyVel) });
          }
        } else {
          // Pass base velocity 1.0: chordU64 / StreamMixer apply 1/sqrt(N) normalization once consistently
          events.push({ tick, order: seq++, emit: (w) => w.chordU64(ch, midis, durTicks, 1.0) });
        }
      }

      const spanSec = config.width * stepSec;
      if (spanSec > maxBlockSec) maxBlockSec = spanSec;
    }
    blockStartSec += maxBlockSec;
  }

  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const writer = new TmxStreamWriter({ loop: Boolean(options?.loop), ticksPerSec });
  let curTick = 0;
  for (const ev of events) {
    if (ev.tick > curTick) {
      writer.wait(ev.tick - curTick);
      curTick = ev.tick;
    }
    ev.emit(writer);
  }
  const endTick = Math.round(blockStartSec * ticksPerSec);
  if (endTick > curTick) writer.wait(endTick - curTick);

  const bytes = writer.finish();
  return {
    bytes,
    streamCode: bytesToStreamString(bytes),
    ticksPerSec,
    totalTicks: endTick,
    eventCount: events.length,
  };
}

/** Compiles an SFX preset or custom layers[] directly into a tiny (~15-40 byte) TMX-Stream. */
export function compileSfxToTmxStream(
  spec: { preset?: SfxPresetName; layers?: SfxLayerInput[] },
  options?: { ch?: number; ticksPerSec?: number },
): { bytes: Uint8Array; streamCode: string } {
  const ch = options?.ch ?? 6;
  const ticksPerSec = options?.ticksPerSec ?? DEFAULT_TICKS_PER_SEC;
  const layers = spec.preset ? SFX_PRESETS[spec.preset]?.layers : spec.layers;
  if (!layers?.length) throw new Error('SFX preset or layers[] required');

  const events: ScheduledStreamEvent[] = [];
  let seq = 0;
  let maxEndTick = 1;

  for (const layer of layers) {
    const startTick = Math.round(((layer.startTimeMs ?? 0) / 1000) * ticksPerSec);
    const durTicks = Math.max(1, Math.round((layer.durationMs / 1000) * ticksPerSec));
    maxEndTick = Math.max(maxEndTick, startTick + durTicks);
    const gain = Math.max(0.05, Math.min(1.0, layer.gain ?? 0.6));

    if (layer.type === 'noise') {
      events.push({
        tick: startTick,
        order: seq++,
        emit: (w) =>
          w.noise(
            ch,
            layer.noiseType ?? 'white',
            layer.filterType ?? 'bandpass',
            layer.filterFreqStart ?? 2400,
            layer.filterFreqEnd ?? 600,
            durTicks,
            gain,
          ),
      });
    } else {
      const wave = layer.type === 'membrane' ? 'triangle' : (layer.wave ?? 'square');
      events.push({
        tick: startTick,
        order: seq++,
        emit: (w) => w.sweep(ch, wave, layer.freqStart ?? 440, layer.freqEnd ?? layer.freqStart ?? 220, durTicks, gain),
      });
    }
  }

  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const writer = new TmxStreamWriter({ loop: false, ticksPerSec });
  let curTick = 0;
  for (const ev of events) {
    if (ev.tick > curTick) {
      writer.wait(ev.tick - curTick);
      curTick = ev.tick;
    }
    ev.emit(writer);
  }
  if (maxEndTick > curTick) writer.wait(maxEndTick - curTick);
  const bytes = writer.finish();
  return { bytes, streamCode: bytesToStreamString(bytes) };
}

/** Human-readable inspection of a binary TMX-Stream (never expands a matrix). */
export function disassembleTmxStream(bytes: Uint8Array): { header: StreamHeader; commands: StreamCommand[]; byteLength: number } {
  const reader = new TmxStreamReader(bytes);
  const commands: StreamCommand[] = [];
  for (let guard = 0; guard < 200_000; guard++) {
    const cmd = reader.next();
    commands.push(cmd);
    if (cmd.op === 'end') break;
  }
  return { header: reader.header, commands, byteLength: bytes.length };
}
