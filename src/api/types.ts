import type { FxType, NoteRange, WaveType } from '../core/types';

export type OutputFormat = 'wav' | 'mp3';
export type BgmMixMode = 'relay' | 'layer';

export interface NoteEventInput {
  step: number;
  note?: string | string[];
  row?: number | number[];
  /** Optional sustain length in 16th-note steps (default 1). */
  durationSteps?: number;
}

export interface ApiCompartmentInput {
  label?: string;
  bpm?: number;
  noteRange?: NoteRange;
  width?: number;
  waveType?: WaveType;
  volume?: number;
  fxType?: FxType;
  isActive?: boolean;
  /** In relay mode, play together with the preceding compartment's group until all reach the end. */
  isParallel?: boolean;
  /** Semitone transposition (-12..+12) */
  transpose?: number;
  /** Octave window shift (-2..+2) */
  octaveOffset?: number;
  /** In chromatic mode, expose 32 contiguous semitones (default C4..G6) */
  fullChromatic?: boolean;
  /** Repeat this compartment N times in the output (default 1). */
  loop?: number;
  /** Optional offset in seconds when mixMode is 'layer'. */
  startSeconds?: number;
  notes?: NoteEventInput[];
  grid?: boolean[][];
  /** Optional per-cell +1 semitone sharp mask matching grid[col][row]. */
  sharps?: boolean[][];
  /** Allow exact note pitches outside fixed ScaleBuilder rows (e.g. F#5). */
  freePitch?: boolean;
}

export interface BgmRenderRequest {
  mode: 'bgm';
  format?: OutputFormat;
  mixMode?: BgmMixMode;
  tmxCode?: string;
  compartments?: ApiCompartmentInput[];
  /** Global repeat count for the whole arrangement (default 1). */
  loop?: number;
  /** Normalize peak output slightly below 0 dBFS to avoid clipping when layering. */
  normalize?: boolean;
}

export type SfxNoiseType = 'white' | 'pink' | 'brown';
export type SfxOscType = 'square' | 'triangle' | 'sawtooth' | 'sine';
export type SfxFilterType = 'lowpass' | 'highpass' | 'bandpass';

export interface SfxLayerInput {
  type: 'osc' | 'noise' | 'membrane';
  wave?: SfxOscType;
  noiseType?: SfxNoiseType;
  startTimeMs?: number;
  durationMs: number;
  freqStart?: number;
  freqEnd?: number;
  sweepCurve?: 'exponential' | 'linear';
  filterType?: SfxFilterType;
  filterFreqStart?: number;
  filterFreqEnd?: number;
  filterQ?: number;
  attackMs?: number;
  decayMs?: number;
  sustain?: number;
  releaseMs?: number;
  gain?: number;
}

export type SfxPresetName =
  | 'fc_shoot'
  | 'fc_laser'
  | 'fc_explosion'
  | 'fc_jump'
  | 'fc_coin'
  | 'fc_hit'
  | 'fc_powerup'
  | 'sword_slash'
  | 'ui_confirm';

export interface SfxRenderRequest {
  mode: 'sfx';
  format?: OutputFormat;
  preset?: SfxPresetName;
  layers?: SfxLayerInput[];
  tailMs?: number;
  normalize?: boolean;
}

export type RenderRequest = BgmRenderRequest | SfxRenderRequest;

export interface RenderResultPayload {
  audioBase64: string;
  format: OutputFormat;
  durationSeconds: number;
  sampleRate: number;
  channels: number;
  byteLength: number;
  peakDbfs: number;
  rmsDbfs: number;
  tmxCode: string | null;
  warnings: string[];
}
