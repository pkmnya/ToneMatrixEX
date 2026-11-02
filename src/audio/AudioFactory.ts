import * as Tone from 'tone';
import type { CompartmentConfig, WaveType } from '../core/types';

const ADSR_DEFAULTS = {
  attack: 0.002,
  decay: 0.3,
  sustain: 0.05,
  release: 0.5,
};

function _waveTypeToTone(wave: WaveType): string {
  if (wave === 'piano' || wave === 'musicbox') return 'sine';
  return wave;
}

export interface AudioChain {
  synthNode: Tone.PolySynth | Tone.Sampler;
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
    let tailSeconds = config.waveType === 'piano' || config.waveType === 'musicbox' ? 2.0 : 0.5; // Base tail for natural release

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
    let synthNode: Tone.PolySynth | Tone.Sampler | undefined;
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
          release: isSustain ? sustainRelease : 2,
        });
      } else {
        synthNode = new Tone.PolySynth({
          ...contextOptions,
          voice: Tone.Synth,
          options: {
            oscillator: { type: _waveTypeToTone(config.waveType) as any },
            envelope: { ...ADSR_DEFAULTS, release: isSustain ? sustainRelease : ADSR_DEFAULTS.release },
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
