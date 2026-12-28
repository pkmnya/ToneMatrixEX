/**
 * StreamMixer — zero-dependency, fixed-voice-pool, sequential streaming synthesizer.
 *
 * Designed for low-overhead multi-track game audio:
 *   - O(1) memory sequential stream cursor per track (zero heap grid allocation)
 *   - Fixed polyphony voice pool (default 32 pre-allocated voices, priority stealing)
 *   - One shared stereo delay send bus (zero per-track effect allocation)
 *   - Simultaneous BGM + SE + Animalese pseudo-speech with channel ducking
 */

import { midiToFrequency } from '../core/ScaleBuilder';
import type { FxType, WaveType } from '../core/types';
import { pickSampleZone, type StreamSampleBank } from './SampleBank';
import { TmxStreamReader } from './TmxStream';

/**
 * 2nd-order PolyBLEP residual for band-limited square and sawtooth synthesis.
 * Suppresses upper-frequency aliasing harshness at O(1) cost per sample.
 */
export function polyBlep(t: number, dt: number): number {
  if (dt <= 0 || dt >= 0.5) return 0;
  if (t < dt) {
    const x = t / dt;
    return x + x - x * x - 1;
  }
  if (t > 1 - dt) {
    const x = (t - 1) / dt;
    return x * x + x + x + 1;
  }
  return 0;
}

export interface StreamTrackInput {
  id: string;
  bytes: Uint8Array;
  loop?: boolean;
  gain?: number;
  /** Optional start offset in seconds (useful for triggering SE/speech mid-song). */
  startSeconds?: number;
}

export interface StreamRenderStats {
  sampleRate: number;
  durationSeconds: number;
  byteLength: number;
  peakDbfs: number;
  rmsDbfs: number;
  voicesPeakUsed: number;
  stolenVoices: number;
  decodedCommands: number;
  sampledVoicesTriggered: number;
}

interface ChannelPatch {
  wave: WaveType;
  fx: FxType;
  volume: number;
}

interface ActiveVoice {
  active: boolean;
  ch: number;
  kind: 'osc' | 'noise' | 'piano' | 'musicbox';
  wave: 'sine' | 'sawtooth' | 'square' | 'triangle';
  fx: FxType;
  noiseType: 'white' | 'pink' | 'brown';
  filterType: 'none' | 'lowpass' | 'bandpass' | 'highpass';
  phase: number;
  phase2: number;
  lfoPhase: number;
  freqStart: number;
  freqEnd: number;
  cutStart: number;
  cutEnd: number;
  elapsed: number;
  totalSamples: number;
  attackSamples: number;
  releaseSamples: number;
  gain: number;
  sendDelay: number;
  brownState: number;
  lpState: number;
  bpState: number;
  pinkB0: number;
  pinkB1: number;
  pinkB2: number;
  samplePcm: Float32Array | null;
  samplePos: number;
  samplePos2: number;
  sampleStep: number;
  age: number;
}

interface TrackRunner {
  id: string;
  reader: TmxStreamReader;
  loop: boolean;
  gain: number;
  startSample: number;
  waitSamples: number;
  samplesPerTick: number;
  finished: boolean;
  patches: ChannelPatch[];
}

const DEFAULT_SAMPLE_RATE = 44100;

function makeVoice(): ActiveVoice {
  return {
    active: false,
    ch: 0,
    kind: 'osc',
    wave: 'sine',
    fx: 'none',
    noiseType: 'white',
    filterType: 'none',
    phase: 0,
    phase2: 0,
    lfoPhase: 0,
    freqStart: 440,
    freqEnd: 440,
    cutStart: 2000,
    cutEnd: 2000,
    elapsed: 0,
    totalSamples: 1,
    attackSamples: 88,
    releaseSamples: 882,
    gain: 0.25,
    sendDelay: 0,
    brownState: 0,
    lpState: 0,
    bpState: 0,
    pinkB0: 0,
    pinkB1: 0,
    pinkB2: 0,
    samplePcm: null,
    samplePos: 0,
    samplePos2: 0,
    sampleStep: 1,
    age: 0,
  };
}

function defaultPatches(): ChannelPatch[] {
  return Array.from({ length: 16 }, () => ({ wave: 'sine', fx: 'none', volume: 0.8 }));
}

export class StreamMixer {
  readonly sampleRate: number;
  readonly maxVoices: number;
  private sampleBank: StreamSampleBank | undefined;
  private voices: ActiveVoice[];
  private duckTarget = new Float32Array(16).fill(1.0);
  private duckCurrent = new Float32Array(16).fill(1.0);
  private duckHoldSamples = new Int32Array(16);
  private prng = 0x2468ace1;
  private ageCounter = 0;
  private delayBufL: Float32Array;
  private delayBufR: Float32Array;
  private delayIdx = 0;

  voicesPeakUsed = 0;
  stolenVoices = 0;
  decodedCommands = 0;
  sampledVoicesTriggered = 0;

  constructor(options?: { sampleRate?: number; maxVoices?: number; sampleBank?: StreamSampleBank }) {
    this.sampleRate = options?.sampleRate ?? DEFAULT_SAMPLE_RATE;
    this.maxVoices = Math.max(4, Math.min(128, options?.maxVoices ?? 32));
    this.sampleBank = options?.sampleBank;
    this.voices = Array.from({ length: this.maxVoices }, makeVoice);
    const delaySamples = Math.max(1, Math.round(this.sampleRate * 0.22));
    this.delayBufL = new Float32Array(delaySamples);
    this.delayBufR = new Float32Array(delaySamples);
  }

  private resetState(): void {
    for (let i = 0; i < this.voices.length; i++) {
      this.voices[i].active = false;
      this.voices[i].samplePcm = null;
    }
    this.duckTarget.fill(1.0);
    this.duckCurrent.fill(1.0);
    this.duckHoldSamples.fill(0);
    this.delayBufL.fill(0);
    this.delayBufR.fill(0);
    this.delayIdx = 0;
    this.prng = 0x2468ace1;
    this.ageCounter = 0;
    this.voicesPeakUsed = 0;
    this.stolenVoices = 0;
    this.decodedCommands = 0;
    this.sampledVoicesTriggered = 0;
  }

  private nextWhite(): number {
    this.prng = (this.prng * 1664525 + 1013904223) >>> 0;
    return (this.prng / 0xffffffff) * 2 - 1;
  }

  private allocVoice(ch: number): ActiveVoice {
    let activeCount = 0;
    let oldestIdx = 0;
    let oldestAge = Infinity;
    for (let i = 0; i < this.voices.length; i++) {
      if (!this.voices[i].active) {
        for (let j = i + 1; j < this.voices.length; j++) if (this.voices[j].active) activeCount++;
        if (activeCount + 1 > this.voicesPeakUsed) this.voicesPeakUsed = activeCount + 1;
        return this.voices[i];
      }
      activeCount++;
      // Prefer evicting lower-priority BGM channels (0..5) over SE/voice (>=6)
      const prioPenalty = this.voices[i].ch >= 6 ? 10_000_000 : 0;
      const score = this.voices[i].age + prioPenalty;
      if (score < oldestAge) {
        oldestAge = score;
        oldestIdx = i;
      }
    }
    this.stolenVoices++;
    if (this.voices.length > this.voicesPeakUsed) this.voicesPeakUsed = this.voices.length;
    void ch;
    return this.voices[oldestIdx];
  }

  private triggerNote(
    ch: number,
    midi: number,
    durSamples: number,
    vel: number,
    patch: ChannelPatch,
    trackGain: number,
  ): void {
    const v = this.allocVoice(ch);
    const freq = midiToFrequency(midi);
    const isSustain = patch.fx === 'sustain';
    const isPunch = patch.fx === 'punch';

    const zones =
      patch.wave === 'piano'
        ? this.sampleBank?.piano
        : patch.wave === 'musicbox'
          ? this.sampleBank?.musicbox
          : undefined;
    const picked = zones && zones.length > 0 ? pickSampleZone(zones, midi, this.sampleRate) : null;

    const relSec = picked
      ? isPunch ? 0.06 : isSustain ? 3.5 : 1.4
      : isPunch ? 0.035 : isSustain ? 1.2 : patch.wave === 'piano' || patch.wave === 'musicbox' ? 0.55 : 0.14;
    const releaseSamples = Math.max(44, Math.round(relSec * this.sampleRate));

    v.active = true;
    v.ch = ch;
    v.kind = patch.wave === 'piano' ? 'piano' : patch.wave === 'musicbox' ? 'musicbox' : patch.wave === 'noise' ? 'noise' : 'osc';
    v.wave = patch.wave === 'sawtooth' || patch.wave === 'square' || patch.wave === 'triangle' ? patch.wave : 'sine';
    v.fx = patch.fx;
    v.noiseType = 'white';
    v.filterType = patch.fx === 'drop' || patch.fx === 'phaser' ? 'lowpass' : 'none';
    v.phase = 0;
    v.phase2 = 0;
    v.lfoPhase = 0;
    v.freqStart = freq;
    v.freqEnd = freq;
    v.cutStart = 2800;
    v.cutEnd = 1200;
    v.elapsed = 0;

    if (picked) {
      const maxFromSample = Math.max(88, Math.floor((picked.zone.pcm.length - 1) / picked.step));
      v.samplePcm = picked.zone.pcm;
      v.samplePos = 0;
      v.samplePos2 = 0;
      v.sampleStep = picked.step;
      v.totalSamples = Math.min(maxFromSample, Math.max(88, durSamples + releaseSamples));
      v.attackSamples = Math.max(8, Math.round(0.002 * this.sampleRate));
      v.releaseSamples = Math.min(releaseSamples, v.totalSamples);
      v.gain = Math.max(0, Math.min(1.5, patch.volume)) * vel * trackGain * 0.52;
      this.sampledVoicesTriggered++;
    } else {
      v.samplePcm = null;
      v.samplePos = 0;
      v.samplePos2 = 0;
      v.sampleStep = 1;
      v.totalSamples = Math.max(88, durSamples + releaseSamples);
      v.attackSamples = Math.max(16, Math.round(0.004 * this.sampleRate));
      v.releaseSamples = releaseSamples;
      v.gain = Math.max(0, Math.min(1.5, patch.volume)) * vel * trackGain * 0.28;
    }

    v.sendDelay = patch.fx === 'pingpong' || patch.fx === 'sustain' || patch.fx === 'chorus' ? 0.28 : 0.04;
    v.brownState = 0;
    v.lpState = 0;
    v.bpState = 0;
    v.age = ++this.ageCounter;
  }

  private triggerSweep(
    ch: number,
    wave: 'sine' | 'sawtooth' | 'square' | 'triangle',
    startHz: number,
    endHz: number,
    durSamples: number,
    vel: number,
    trackGain: number,
    patch: ChannelPatch,
  ): void {
    const v = this.allocVoice(ch);
    const releaseSamples = Math.max(44, Math.round(0.025 * this.sampleRate));
    v.active = true;
    v.ch = ch;
    v.kind = 'osc';
    v.wave = wave;
    v.fx = patch.fx;
    v.filterType = 'none';
    v.phase = 0;
    v.phase2 = 0;
    v.lfoPhase = 0;
    v.freqStart = Math.max(20, startHz);
    v.freqEnd = Math.max(20, endHz);
    v.elapsed = 0;
    v.totalSamples = Math.max(64, durSamples + releaseSamples);
    v.attackSamples = Math.max(12, Math.round(0.003 * this.sampleRate));
    v.releaseSamples = releaseSamples;
    v.gain = Math.max(0, Math.min(1.5, patch.volume)) * vel * trackGain * 0.32;
    v.sendDelay = patch.fx === 'pingpong' ? 0.25 : 0.02;
    v.brownState = 0;
    v.lpState = 0;
    v.bpState = 0;
    v.samplePcm = null;
    v.age = ++this.ageCounter;
  }

  private triggerNoise(
    ch: number,
    noiseType: 'white' | 'pink' | 'brown',
    filterType: 'none' | 'lowpass' | 'bandpass' | 'highpass',
    startCutHz: number,
    endCutHz: number,
    durSamples: number,
    vel: number,
    trackGain: number,
    patch: ChannelPatch,
  ): void {
    const v = this.allocVoice(ch);
    const releaseSamples = Math.max(44, Math.round(0.03 * this.sampleRate));
    v.active = true;
    v.ch = ch;
    v.kind = 'noise';
    v.fx = patch.fx;
    v.noiseType = noiseType;
    v.filterType = filterType;
    v.cutStart = Math.max(60, startCutHz);
    v.cutEnd = Math.max(60, endCutHz);
    v.elapsed = 0;
    v.totalSamples = Math.max(64, durSamples + releaseSamples);
    v.attackSamples = Math.max(8, Math.round(0.002 * this.sampleRate));
    v.releaseSamples = releaseSamples;
    v.gain = Math.max(0, Math.min(1.5, patch.volume)) * vel * trackGain * 0.32;
    v.sendDelay = 0.05;
    v.brownState = 0;
    v.lpState = 0;
    v.bpState = 0;
    v.pinkB0 = 0;
    v.pinkB1 = 0;
    v.pinkB2 = 0;
    v.samplePcm = null;
    v.age = ++this.ageCounter;
  }

  /** Renders multiple concurrent TMX-Stream tracks sequentially to stereo PCM in O(1) track memory. */
  render(
    tracks: readonly StreamTrackInput[],
    options?: { durationSeconds?: number; normalize?: boolean },
  ): { left: Float32Array; right: Float32Array; stats: StreamRenderStats } {
    if (!tracks.length) throw new Error('At least one stream track is required');
    this.resetState();

    const runners: TrackRunner[] = tracks.map((t) => {
      const reader = new TmxStreamReader(t.bytes);
      return {
        id: t.id,
        reader,
        loop: t.loop ?? reader.header.loop,
        gain: t.gain ?? 1.0,
        startSample: Math.max(0, Math.round((t.startSeconds ?? 0) * this.sampleRate)),
        waitSamples: 0,
        samplesPerTick: this.sampleRate / reader.header.ticksPerSec,
        finished: false,
        patches: defaultPatches(),
      };
    });

    let durationSec = options?.durationSeconds ?? 0;
    if (durationSec <= 0) {
      // Measure stream lengths cleanly using lightweight header/wait pass
      for (const r of runners) {
        const probe = new TmxStreamReader(r.reader.bytes);
        let ticks = 0;
        for (let g = 0; g < 200_000; g++) {
          const cmd = probe.next();
          if (cmd.op === 'wait') ticks += cmd.ticks;
          else if (cmd.op === 'end') break;
        }
        const spanSec = r.startSample / this.sampleRate + ticks / probe.header.ticksPerSec + 0.6;
        if (spanSec > durationSec) durationSec = spanSec;
      }
    }
    durationSec = Math.max(0.1, Math.min(300, durationSec));
    const totalSamples = Math.ceil(durationSec * this.sampleRate);
    const left = new Float32Array(totalSamples);
    const right = new Float32Array(totalSamples);

    const delayLen = this.delayBufL.length;
    const duckAttackAlpha = 1 - Math.exp(-1 / Math.max(1, 0.004 * this.sampleRate));
    const duckReleaseAlpha = 1 - Math.exp(-1 / Math.max(1, 0.018 * this.sampleRate));

    for (let s = 0; s < totalSamples; s++) {
      // 1. Advance sequential stream cursors (only triggers when waitSamples == 0)
      for (let tIdx = 0; tIdx < runners.length; tIdx++) {
        const r = runners[tIdx];
        if (r.finished || s < r.startSample) continue;
        if (r.waitSamples > 0) {
          r.waitSamples--;
          continue;
        }
        for (let guard = 0; guard < 128; guard++) {
          const cmd = r.reader.next();
          this.decodedCommands++;
          if (cmd.op === 'wait') {
            r.waitSamples = Math.max(0, Math.round(cmd.ticks * r.samplesPerTick) - 1);
            break;
          }
          if (cmd.op === 'end') {
            if (r.loop) {
              r.reader.reset();
              continue;
            }
            r.finished = true;
            break;
          }
          if (cmd.op === 'patch') {
            r.patches[cmd.ch] = { wave: cmd.wave, fx: cmd.fx, volume: cmd.volume };
          } else if (cmd.op === 'note') {
            this.triggerNote(cmd.ch, cmd.pitch, Math.round(cmd.durTicks * r.samplesPerTick), cmd.vel, r.patches[cmd.ch], r.gain);
          } else if (cmd.op === 'chord_u64') {
            const durS = Math.round(cmd.durTicks * r.samplesPerTick);
            let count = 0;
            for (let b = 0; b < 32; b++) {
              if ((cmd.maskLo >>> b) & 1) count++;
              if ((cmd.maskHi >>> b) & 1) count++;
            }
            const vel = cmd.vel / Math.max(1, Math.sqrt(count));
            for (let b = 0; b < 32; b++) {
              if ((cmd.maskLo >>> b) & 1) this.triggerNote(cmd.ch, cmd.baseMidi + b, durS, vel, r.patches[cmd.ch], r.gain);
              if ((cmd.maskHi >>> b) & 1) this.triggerNote(cmd.ch, cmd.baseMidi + 32 + b, durS, vel, r.patches[cmd.ch], r.gain);
            }
          } else if (cmd.op === 'sweep') {
            this.triggerSweep(
              cmd.ch, cmd.wave, cmd.startHz, cmd.endHz,
              Math.round(cmd.durTicks * r.samplesPerTick), cmd.vel, r.gain, r.patches[cmd.ch],
            );
          } else if (cmd.op === 'noise') {
            this.triggerNoise(
              cmd.ch, cmd.noiseType, cmd.filterType, cmd.startCutHz, cmd.endCutHz,
              Math.round(cmd.durTicks * r.samplesPerTick), cmd.vel, r.gain, r.patches[cmd.ch],
            );
          } else if (cmd.op === 'duck') {
            const holdS = Math.round(cmd.holdTicks * r.samplesPerTick);
            for (let c = 0; c < 16; c++) {
              if ((cmd.chMask >>> c) & 1) {
                this.duckTarget[c] = cmd.gainScale;
                this.duckHoldSamples[c] = Math.max(this.duckHoldSamples[c], holdS);
              }
            }
          }
        }
      }

      // Update channel ducking timers with click-free exponential slewing
      for (let c = 0; c < 16; c++) {
        if (this.duckHoldSamples[c] > 0) {
          this.duckHoldSamples[c]--;
          if (this.duckHoldSamples[c] === 0) this.duckTarget[c] = 1.0;
        }
        const target = this.duckTarget[c];
        const cur = this.duckCurrent[c];
        if (cur !== target) {
          const coeff = target < cur ? duckAttackAlpha : duckReleaseAlpha;
          const next = cur + (target - cur) * coeff;
          this.duckCurrent[c] = Math.abs(target - next) < 1e-4 ? target : next;
        }
      }

      // 2. Synthesize active voices & feed shared stereo delay bus
      let mixL = 0;
      let mixR = 0;
      let busIn = 0;

      for (let i = 0; i < this.voices.length; i++) {
        const v = this.voices[i];
        if (!v.active) continue;
        const progress = v.elapsed / v.totalSamples;
        if (v.elapsed >= v.totalSamples) {
          v.active = false;
          continue;
        }

        // ADSR envelope
        let env = 1.0;
        if (v.elapsed < v.attackSamples) {
          env = v.elapsed / v.attackSamples;
        } else {
          const rem = v.totalSamples - v.elapsed;
          if (rem < v.releaseSamples) env = Math.max(0, rem / v.releaseSamples);
        }

        let sample = 0;
        if (v.kind === 'noise') {
          let n = this.nextWhite();
          if (v.noiseType === 'brown') {
            v.brownState = (v.brownState + 0.04 * n) / 1.04;
            n = Math.max(-1, Math.min(1, v.brownState * 3.5));
          } else if (v.noiseType === 'pink') {
            v.pinkB0 = 0.997 * v.pinkB0 + n * 0.029;
            v.pinkB1 = 0.985 * v.pinkB1 + n * 0.032;
            v.pinkB2 = 0.950 * v.pinkB2 + n * 0.048;
            n = Math.max(-1, Math.min(1, (v.pinkB0 + v.pinkB1 + v.pinkB2 + n * 0.18)));
          }
          if (v.filterType === 'none') {
            sample = n;
          } else {
            const cut = v.cutStart + (v.cutEnd - v.cutStart) * progress;
            const alpha = Math.max(0.01, Math.min(0.92, (2 * Math.PI * cut) / (2 * Math.PI * cut + this.sampleRate)));
            v.lpState += alpha * (n - v.lpState);
            if (v.filterType === 'lowpass') {
              sample = v.lpState;
            } else if (v.filterType === 'highpass') {
              sample = n - v.lpState;
            } else {
              v.bpState += alpha * ((n - v.lpState) - v.bpState);
              sample = (n - v.lpState) - v.bpState * 0.4;
            }
          }
        } else if (v.samplePcm !== null) {
          const pcm = v.samplePcm;
          const idx = v.samplePos | 0;
          if (idx + 1 >= pcm.length) {
            v.active = false;
            continue;
          }
          const frac = v.samplePos - idx;
          sample = pcm[idx] + (pcm[idx + 1] - pcm[idx]) * frac;
          v.samplePos += v.sampleStep;

          if (v.fx === 'chorus') {
            v.samplePos2 += v.sampleStep * 1.0045;
            const idx2 = v.samplePos2 | 0;
            if (idx2 + 1 < pcm.length) {
              const frac2 = v.samplePos2 - idx2;
              const s2 = pcm[idx2] + (pcm[idx2 + 1] - pcm[idx2]) * frac2;
              sample = sample * 0.62 + s2 * 0.38;
            }
          } else if (v.fx === 'tremolo') {
            v.lfoPhase = (v.lfoPhase + 6.5 / this.sampleRate) % 1;
            sample *= 0.68 + 0.32 * Math.sin(2 * Math.PI * v.lfoPhase);
          } else if (v.fx === 'phaser') {
            v.lfoPhase = (v.lfoPhase + 1.8 / this.sampleRate) % 1;
            const cut = 900 + 700 * Math.sin(2 * Math.PI * v.lfoPhase);
            const alpha = Math.max(0.02, Math.min(0.85, (2 * Math.PI * cut) / (2 * Math.PI * cut + this.sampleRate)));
            v.lpState += alpha * (sample - v.lpState);
            sample = sample * 0.6 + (sample - v.lpState) * 0.4;
          } else if (v.filterType === 'lowpass') {
            const cut = v.cutStart + (v.cutEnd - v.cutStart) * progress;
            const alpha = Math.max(0.01, Math.min(0.92, (2 * Math.PI * cut) / (2 * Math.PI * cut + this.sampleRate)));
            v.lpState += alpha * (sample - v.lpState);
            sample = v.lpState;
          }
        } else {
          const freq = v.freqStart + (v.freqEnd - v.freqStart) * progress;
          const step = freq / this.sampleRate;
          v.phase = (v.phase + step) % 1;
          const p = v.phase;
          const synthOsc = (ph: number, dt: number): number => {
            if (v.kind === 'piano') {
              const decay = Math.exp(-progress * 3.4);
              return (Math.sin(2 * Math.PI * ph) * 0.7 + Math.sin(4 * Math.PI * ph) * 0.22 + Math.sin(6 * Math.PI * ph) * 0.08) * decay;
            }
            if (v.kind === 'musicbox') {
              const decay = Math.exp(-progress * 4.5);
              return (Math.sin(2 * Math.PI * ph) * 0.75 + Math.sin(6 * Math.PI * ph) * 0.25) * decay;
            }
            if (v.wave === 'square') {
              const raw = ph < 0.5 ? 1 : -1;
              return (raw + polyBlep(ph, dt) - polyBlep((ph + 0.5) % 1, dt)) * 0.68;
            }
            if (v.wave === 'sawtooth') {
              return (2 * ph - 1) - polyBlep(ph, dt);
            }
            if (v.wave === 'triangle') return 1 - 4 * Math.abs(Math.round(ph - 0.25) - (ph - 0.25));
            return Math.sin(2 * Math.PI * ph);
          };

          sample = synthOsc(p, step);
          if (v.fx === 'chorus') {
            const step2 = step * 1.0045;
            v.phase2 = (v.phase2 + step2) % 1;
            sample = sample * 0.62 + synthOsc(v.phase2, step2) * 0.38;
          } else if (v.fx === 'tremolo') {
            v.lfoPhase = (v.lfoPhase + 6.5 / this.sampleRate) % 1;
            sample *= 0.68 + 0.32 * Math.sin(2 * Math.PI * v.lfoPhase);
          } else if (v.fx === 'phaser') {
            v.lfoPhase = (v.lfoPhase + 1.8 / this.sampleRate) % 1;
            const cut = 900 + 700 * Math.sin(2 * Math.PI * v.lfoPhase);
            const alpha = Math.max(0.02, Math.min(0.85, (2 * Math.PI * cut) / (2 * Math.PI * cut + this.sampleRate)));
            v.lpState += alpha * (sample - v.lpState);
            sample = sample * 0.6 + (sample - v.lpState) * 0.4;
          } else if (v.filterType === 'lowpass') {
            const cut = v.cutStart + (v.cutEnd - v.cutStart) * progress;
            const alpha = Math.max(0.01, Math.min(0.92, (2 * Math.PI * cut) / (2 * Math.PI * cut + this.sampleRate)));
            v.lpState += alpha * (sample - v.lpState);
            sample = v.lpState;
          }
        }

        const out = sample * env * v.gain * this.duckCurrent[v.ch];
        // Slight stereo spread by channel index
        const pan = ((v.ch % 5) - 2) * 0.14;
        mixL += out * (1 - Math.max(0, pan));
        mixR += out * (1 + Math.min(0, pan));
        busIn += out * v.sendDelay;
        v.elapsed++;
      }

      // 3. Shared stereo ping-pong delay send bus (only 1 bus for all 16 tracks)
      const dL = this.delayBufL[this.delayIdx];
      const dR = this.delayBufR[this.delayIdx];
      this.delayBufL[this.delayIdx] = busIn + dR * 0.36;
      this.delayBufR[this.delayIdx] = busIn * 0.7 + dL * 0.36;
      this.delayIdx = (this.delayIdx + 1) % delayLen;

      left[s] = Math.tanh(mixL + dL * 0.35);
      right[s] = Math.tanh(mixR + dR * 0.35);
    }

    if (options?.normalize) {
      let peak = 0;
      for (let i = 0; i < totalSamples; i++) {
        const a = Math.abs(left[i]);
        const b = Math.abs(right[i]);
        if (a > peak) peak = a;
        if (b > peak) peak = b;
      }
      if (peak > 0.0001 && peak > 0.92) {
        const scale = 0.92 / peak;
        for (let i = 0; i < totalSamples; i++) {
          left[i] *= scale;
          right[i] *= scale;
        }
      }
    }

    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < totalSamples; i++) {
      const l = left[i];
      const r = right[i];
      const p = Math.max(Math.abs(l), Math.abs(r));
      if (p > peak) peak = p;
      sumSq += 0.5 * (l * l + r * r);
    }
    const peakDbfs = peak > 1e-6 ? Number((20 * Math.log10(peak)).toFixed(2)) : -120;
    const rms = Math.sqrt(sumSq / Math.max(1, totalSamples));
    const rmsDbfs = rms > 1e-6 ? Number((20 * Math.log10(rms)).toFixed(2)) : -120;

    return {
      left,
      right,
      stats: {
        sampleRate: this.sampleRate,
        durationSeconds: Number((totalSamples / this.sampleRate).toFixed(3)),
        byteLength: totalSamples * 4,
        peakDbfs,
        rmsDbfs,
        voicesPeakUsed: this.voicesPeakUsed,
        stolenVoices: this.stolenVoices,
        decodedCommands: this.decodedCommands,
        sampledVoicesTriggered: this.sampledVoicesTriggered,
      },
    };
  }
}
