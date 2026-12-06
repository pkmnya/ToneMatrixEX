import * as Tone from 'tone';
import type { CompartmentConfig, FxType, WaveType } from '../core/types';

const ADSR_DEFAULTS = {
  attack: 0.002,
  decay: 0.3,
  sustain: 0.05,
  release: 0.5,
};

function _waveTypeToTone(wave: WaveType): 'sine' | 'sawtooth' | 'square' | 'triangle' {
  if (wave === 'sine' || wave === 'sawtooth' || wave === 'square' || wave === 'triangle') return wave;
  return 'sine';
}

export class MatrixSynthAdapter {
  readonly context: Tone.BaseContext;
  private readonly _output: Tone.Gain;
  private readonly _waveType: WaveType;
  private readonly _fxType: FxType;
  private readonly _active = new Set<() => void>();
  private _noiseBuffer: AudioBuffer | null = null;
  private _disposed = false;

  constructor(context: Tone.BaseContext, waveType: WaveType, fxType: FxType) {
    this.context = context;
    this._waveType = waveType;
    this._fxType = fxType;
    this._output = new Tone.Gain({ context, gain: 1 });
  }

  connect(destination: Tone.InputNode): this {
    this._output.connect(destination);
    return this;
  }

  chain(...nodes: Tone.InputNode[]): this {
    this._output.chain(...nodes);
    return this;
  }

  triggerAttackRelease(
    notes: Tone.Unit.Frequency | Tone.Unit.Frequency[],
    duration: Tone.Unit.Time,
    time?: Tone.Unit.Time,
    velocity: number = 1,
  ): void {
    if (this._disposed) return;
    const list = Array.isArray(notes) ? notes : [notes];
    if (!list.length) return;

    const raw = this.context.rawContext as AudioContext | OfflineAudioContext;
    const start = time !== undefined ? Math.max(0, new Tone.TimeClass(this.context, time).toSeconds()) : raw.currentTime;
    const baseDur = Math.max(0.02, new Tone.TimeClass(this.context, duration).toSeconds());
    const vel = Math.max(0.02, Math.min(1.5, velocity));

    for (const item of list) {
      const freq = typeof item === 'number' ? item : new Tone.FrequencyClass(this.context, item).toFrequency();
      if (!Number.isFinite(freq) || freq <= 0) continue;
      this._triggerVoice(raw, freq, start, baseDur, vel);
    }
  }

  private _getNoiseBuffer(raw: BaseAudioContext): AudioBuffer {
    if (this._noiseBuffer && this._noiseBuffer.sampleRate === raw.sampleRate) {
      return this._noiseBuffer;
    }
    const len = Math.max(1, Math.ceil(raw.sampleRate * 1.5));
    const buffer = raw.createBuffer(1, len, raw.sampleRate);
    const data = buffer.getChannelData(0);
    let seed = 0x2468ace1;
    for (let i = 0; i < len; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      data[i] = (seed / 0xffffffff) * 2 - 1;
    }
    this._noiseBuffer = buffer;
    return buffer;
  }

  private _triggerVoice(raw: BaseAudioContext, freq: number, start: number, baseDur: number, vel: number): void {
    const isPunch = this._fxType === 'punch';
    const isSustain = this._fxType === 'sustain';
    const bodyDur = isPunch ? Math.min(baseDur, 0.065) : baseDur;
    const release = isPunch ? 0.025 : isSustain ? 1.5 : this._waveType === 'noise' || this._waveType === 'drum' ? 0.1 : 0.14;
    const stopAt = start + bodyDur + release + 0.02;

    const gain = raw.createGain();
    const peakGain = Math.min(1.2, vel * (this._waveType === 'noise' ? 0.55 : 0.75));
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.linearRampToValueAtTime(peakGain, start + 0.003);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, peakGain * (isPunch ? 0.03 : 0.12)), Math.max(start + 0.01, start + bodyDur));
    gain.gain.linearRampToValueAtTime(0.0001, start + bodyDur + release);
    Tone.connect(gain, this._output);

    let source: AudioBufferSourceNode | OscillatorNode;
    let cleanupNode: AudioNode = gain;

    if (this._waveType === 'noise') {
      const noise = raw.createBufferSource();
      noise.buffer = this._getNoiseBuffer(raw);
      noise.loop = true;

      const filter = raw.createBiquadFilter();
      filter.type = 'bandpass';
      filter.Q.setValueAtTime(1.5, start);
      const center = Math.min(9000, Math.max(180, freq * 2.2));
      if (this._fxType === 'drop') {
        filter.frequency.setValueAtTime(Math.min(10000, center * 2.2), start);
        filter.frequency.exponentialRampToValueAtTime(Math.max(120, center * 0.3), start + bodyDur);
      } else if (this._fxType === 'rise') {
        filter.frequency.setValueAtTime(Math.max(120, center * 0.35), start);
        filter.frequency.exponentialRampToValueAtTime(Math.min(10000, center * 2.2), start + bodyDur);
      } else {
        filter.frequency.setValueAtTime(center, start);
      }
      noise.connect(filter);
      filter.connect(gain);
      source = noise;
      cleanupNode = filter;
    } else {
      const osc = raw.createOscillator();
      osc.type = this._waveType === 'drum' ? (freq < 400 ? 'triangle' : 'sine') : _waveTypeToTone(this._waveType);

      if (this._waveType === 'drum') {
        const f0 = this._fxType === 'rise' ? Math.max(40, freq * 0.5) : Math.min(4000, freq * 2.2);
        const f1 = this._fxType === 'rise' ? Math.min(4000, freq * 2.0) : Math.max(32, freq * 0.24);
        osc.frequency.setValueAtTime(f0, start);
        osc.frequency.exponentialRampToValueAtTime(f1, start + Math.min(0.16, bodyDur + 0.04));
      } else if (this._fxType === 'drop') {
        osc.frequency.setValueAtTime(Math.min(6000, freq * 1.7), start);
        osc.frequency.exponentialRampToValueAtTime(Math.max(35, freq * 0.22), start + Math.min(0.22, bodyDur + 0.06));
      } else if (this._fxType === 'rise') {
        osc.frequency.setValueAtTime(Math.max(35, freq * 0.5), start);
        osc.frequency.exponentialRampToValueAtTime(Math.min(6000, freq * 2.1), start + Math.min(0.22, bodyDur + 0.06));
      } else {
        osc.frequency.setValueAtTime(freq, start);
      }
      osc.connect(gain);
      source = osc;
      cleanupNode = osc;
    }

    const cancel = () => {
      try { source.stop(); } catch { /* ignore */ }
      try { source.disconnect(); } catch { /* ignore */ }
      try { cleanupNode.disconnect(); } catch { /* ignore */ }
      try { gain.disconnect(); } catch { /* ignore */ }
      this._active.delete(cancel);
    };
    this._active.add(cancel);
    source.onended = () => {
      try { source.disconnect(); } catch { /* ignore */ }
      try { cleanupNode.disconnect(); } catch { /* ignore */ }
      try { gain.disconnect(); } catch { /* ignore */ }
      this._active.delete(cancel);
    };

    source.start(start);
    source.stop(stopAt);
  }

  releaseAll(): void {
    for (const cancel of Array.from(this._active)) cancel();
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.releaseAll();
    this._noiseBuffer = null;
    try { this._output.dispose(); } catch { /* ignore */ }
  }
}

export type MatrixSynthNode = Tone.PolySynth | Tone.Sampler | MatrixSynthAdapter;

export interface AudioChain {
  synthNode: MatrixSynthNode;
  fxNode: Tone.ToneAudioNode | null;
  volNode: Tone.Volume;
  ready: Promise<void>;
}

export class AudioFactory {
  /**
   * Calculates the extra tail length required for the current configuration.
   * Useful for offline rendering to ensure reverbs and delays are not cut off.
   */
  static calculateTailSeconds(config: CompartmentConfig): number {
    let tailSeconds =
      config.waveType === 'piano' || config.waveType === 'musicbox'
        ? 2.0
        : config.fxType === 'punch'
          ? 0.15
          : 0.5;

    if (config.fxType === 'pingpong') {
      tailSeconds += 4.0;
    } else if (config.fxType === 'chorus') {
      tailSeconds += 0.5;
    } else if (config.fxType === 'sustain') {
      tailSeconds += 4.0;
    }

    return tailSeconds;
  }

  /**
   * Builds the complete audio chain: Synth -> FX -> Volume
   * If isOffline is true, it does not connect to Tone.Destination, allowing the caller to route it.
   */
  static buildAudioChain(config: CompartmentConfig, isOffline: boolean = false, context?: Tone.BaseContext): AudioChain {
    const contextOptions = context ? { context } : {};
    let synthNode: MatrixSynthNode | undefined;
    let volNode: Tone.Volume | undefined;
    let fxNode: Tone.ToneAudioNode | null = null;
    let resolveReady!: () => void;
    let rejectReady!: (reason: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Direct panel construction may not await samples; imports/replacements do.
    void ready.catch(() => {});

    try {
      const isSustain = config.fxType === 'sustain';
      const isPunch = config.fxType === 'punch';
      const baseRelease = config.waveType === 'piano' || config.waveType === 'musicbox' ? 2.0 : ADSR_DEFAULTS.release;
      const sustainRelease = baseRelease + 4.0;

      if (config.waveType === 'piano' || config.waveType === 'musicbox') {
        const folderName = config.waveType === 'piano' ? 'piano' : 'musicbox';
        const ext = config.waveType === 'piano' ? 'mp3' : 'wav';
        synthNode = new Tone.Sampler({
          ...contextOptions,
          onload: resolveReady,
          onerror: rejectReady,
          urls: {
            C1: `C1.${ext}`,
            A1: `A1.${ext}`,
            C2: `C2.${ext}`,
            A2: `A2.${ext}`,
            C3: `C3.${ext}`,
            A3: `A3.${ext}`,
            A0: `A0.${ext}`,
            A4: `A4.${ext}`,
            A5: `A5.${ext}`,
            C4: `C4.${ext}`,
            C5: `C5.${ext}`,
            C6: `C6.${ext}`,
            C7: `C7.${ext}`,
          },
          baseUrl: import.meta.env.BASE_URL + `samples/${folderName}/`,
          release: isPunch ? 0.06 : isSustain ? sustainRelease : 2,
        });
      } else if (
        config.waveType === 'noise' ||
        config.waveType === 'drum' ||
        config.fxType === 'drop' ||
        config.fxType === 'rise'
      ) {
        synthNode = new MatrixSynthAdapter(context ?? Tone.getContext(), config.waveType, config.fxType);
        resolveReady();
      } else {
        synthNode = new Tone.PolySynth({
          ...contextOptions,
          voice: Tone.Synth,
          options: {
            oscillator: { type: _waveTypeToTone(config.waveType) },
            envelope: isPunch
              ? { attack: 0.002, decay: 0.06, sustain: 0.02, release: 0.03 }
              : { ...ADSR_DEFAULTS, release: isSustain ? sustainRelease : ADSR_DEFAULTS.release },
          },
        });
        resolveReady();
      }

      // Master volume for this chain
      volNode = new Tone.Volume({ ...contextOptions, volume: Tone.gainToDb(config.volume) });
      if (!isOffline) {
        volNode.toDestination();
      }

      // Post-FX
      if (config.fxType === 'pingpong') {
        fxNode = new Tone.PingPongDelay({ ...contextOptions, delayTime: '8n', feedback: 0.6, wet: 0.5 });
      } else if (config.fxType === 'chorus') {
        fxNode = new Tone.Chorus({ ...contextOptions, frequency: 2, delayTime: 4, depth: 1.0, feedback: 0.5, wet: 0.5 }).start();
      } else if (config.fxType === 'phaser') {
        fxNode = new Tone.Phaser({ ...contextOptions, frequency: 2.0, octaves: 3, baseFrequency: 300, wet: 0.8 });
      } else if (config.fxType === 'tremolo') {
        fxNode = new Tone.Tremolo({ ...contextOptions, frequency: 8, type: 'sine', depth: 1.0, wet: 1.0 }).start();
      } else if ((config.waveType === 'piano' || config.waveType === 'musicbox') && (config.fxType === 'drop' || config.fxType === 'rise')) {
        fxNode = new Tone.Filter({ ...contextOptions, type: 'lowpass', frequency: config.fxType === 'drop' ? 1400 : 4200 });
      }

      // Connect
      if (fxNode) {
        synthNode.chain(fxNode, volNode);
      } else {
        synthNode.connect(volNode);
      }

      return { synthNode, fxNode, volNode, ready };
    } catch (error) {
      for (const node of [synthNode, fxNode, volNode]) {
        try { node?.dispose(); } catch { /* release the remaining partial chain */ }
      }
      rejectReady(error);
      throw error;
    }
  }
}
