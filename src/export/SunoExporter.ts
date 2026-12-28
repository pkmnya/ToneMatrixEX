/**
 * SunoExporter — converts concise ToneMatrixEX motifs into Suno-ready reference audio
 * and structured style prompts:
 *   1. Neutralizes harsh chiptune waveforms (square/sawtooth -> piano, drop/rise -> sustain)
 *      when `neutralPiano` is enabled so Suno tracks melody & harmony cleanly instead of
 *      locking onto 8-bit chiptune timbre.
 *   2. Auto-loops short motifs into a 18–30s continuous phrase with a clean decay tail.
 *   3. Summarizes detected BPM, Key/Scale, instrumentation, and structural prompt tags.
 */

import { groupParallelItems } from '../core/ParallelGroups';
import { midiToNoteName, rowToMidi } from '../core/ScaleBuilder';
import type { CompartmentState, FxType, WaveType } from '../core/types';
import { NOTE_RANGE_ROWS } from '../core/types';
import { StreamMixer, type StreamRenderStats } from '../stream/StreamMixer';
import type { StreamSampleBank } from '../stream/SampleBank';
import { compileProjectToTmxStream } from '../stream/TmxStream';
import { encodeWav } from './WavEncoder';

export interface SunoExportOptions {
  targetMinSeconds?: number;
  maxSeconds?: number;
  neutralPiano?: boolean;
  moodHint?: string;
  genreHint?: string;
  sampleRate?: number;
  sampleBank?: StreamSampleBank;
}

export interface SunoReferenceSpec {
  bpm: number;
  keyLabel: string;
  scaleLabel: string;
  phraseDurationSeconds: number;
  repeatCycles: number;
  targetDurationSeconds: number;
  noteCount: number;
  neutralTimbreApplied: boolean;
  sunoPrompt: string;
  structureTag: string;
  streamCode: string;
  streamByteLength: number;
}

const KEY_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

function mapWaveForSuno(wave: WaveType, neutralPiano: boolean): WaveType {
  if (!neutralPiano) return wave;
  if (wave === 'noise' || wave === 'drum') return wave;
  if (wave === 'square' || wave === 'sawtooth') return 'piano';
  return wave;
}

function mapFxForSuno(fx: FxType, wave: WaveType, neutralPiano: boolean): FxType {
  if (!neutralPiano) return fx;
  if (wave === 'drum' || wave === 'noise') {
    return fx === 'drop' || fx === 'rise' ? 'none' : fx;
  }
  if (fx === 'drop' || fx === 'rise' || fx === 'punch') return 'sustain';
  return fx;
}

export function prepareSunoCompartments(
  compartments: readonly CompartmentState[],
  neutralPiano = true,
): CompartmentState[] {
  return compartments.map(comp => ({
    config: {
      ...comp.config,
      waveType: mapWaveForSuno(comp.config.waveType, neutralPiano),
      fxType: mapFxForSuno(comp.config.fxType, comp.config.waveType, neutralPiano),
    },
    grid: comp.grid.map(col => [...col]),
    sharps: comp.sharps ? comp.sharps.map(col => [...col]) : undefined,
    currentColumn: comp.currentColumn,
  }));
}

function detectKeyAndStats(compartments: readonly CompartmentState[]): {
  bpm: number;
  keyLabel: string;
  scaleLabel: string;
  noteCount: number;
  phraseDurationSeconds: number;
  hasDrums: boolean;
  hasBassRegister: boolean;
  hasSharps: boolean;
} {
  const active = compartments.filter(c => c.config.isActive);
  if (active.length === 0) {
    return {
      bpm: 120,
      keyLabel: 'C major',
      scaleLabel: 'Pentatonic',
      noteCount: 0,
      phraseDurationSeconds: 0,
      hasDrums: false,
      hasBassRegister: false,
      hasSharps: false,
    };
  }

  const blocks = groupParallelItems(active, c => !!c.config.isParallel);
  let phraseDurationSeconds = 0;
  for (const block of blocks) {
    let blockDur = 0;
    for (const comp of block.items) {
      const dur = comp.config.width * (15 / Math.max(30, Math.min(400, comp.config.bpm)));
      if (dur > blockDur) blockDur = dur;
    }
    phraseDurationSeconds += blockDur;
  }

  const pcWeights = new Float64Array(12);
  let noteCount = 0;
  let melodicNoteCount = 0;
  let hasDrums = false;
  let hasBassRegister = false;
  let hasSharps = false;
  let bpmWeightSum = 0;
  let bpmWeightCount = 0;

  for (const comp of active) {
    const isPerc = comp.config.waveType === 'drum' || comp.config.waveType === 'noise';
    if (isPerc) hasDrums = true;
    const rows = NOTE_RANGE_ROWS[comp.config.noteRange];
    let compNotes = 0;

    for (let x = 0; x < comp.config.width; x++) {
      const col = comp.grid[x];
      if (!col) continue;
      for (let y = 0; y < rows; y++) {
        if (!col[y]) continue;
        compNotes++;
        noteCount++;
        if (isPerc) continue;
        melodicNoteCount++;
        const sharp = !!comp.sharps?.[x]?.[y];
        if (sharp) hasSharps = true;
        const midi = rowToMidi(comp.config.noteRange, y, {
          transpose: comp.config.transpose,
          octaveOffset: comp.config.octaveOffset,
          fullChromatic: comp.config.fullChromatic,
          sharp,
        });
        if (midi < 60) hasBassRegister = true;
        const pc = ((midi % 12) + 12) % 12;
        pcWeights[pc] += midi < 60 ? 1.5 : 1.0;
      }
    }

    if (compNotes > 0) {
      bpmWeightSum += comp.config.bpm * compNotes;
      bpmWeightCount += compNotes;
    }
  }

  const bpm = bpmWeightCount > 0 ? Math.round(bpmWeightSum / bpmWeightCount) : active[0].config.bpm;

  // Estimate tonal center shifted from base transpose or strongest pitch class
  const dominantTranspose = active[0].config.transpose ?? 0;
  let rootPc = ((dominantTranspose % 12) + 12) % 12;
  let bestMajorScore = -1;
  let bestMinorScore = -1;
  let bestMinorRoot = (rootPc + 9) % 12;

  for (let root = 0; root < 12; root++) {
    const majScore = pcWeights[root] * 1.4 + pcWeights[(root + 4) % 12] + pcWeights[(root + 7) % 12] * 1.2;
    const minScore = pcWeights[root] * 1.4 + pcWeights[(root + 3) % 12] + pcWeights[(root + 7) % 12] * 1.2;
    if (majScore > bestMajorScore) {
      bestMajorScore = majScore;
      rootPc = root;
    }
    if (minScore > bestMinorScore) {
      bestMinorScore = minScore;
      bestMinorRoot = root;
    }
  }

  // Fallback cleanly to configured transpose root when few melodic notes are present
  const rootName = melodicNoteCount < 3
    ? KEY_NAMES[((dominantTranspose % 12) + 12) % 12]
    : (bestMinorScore > bestMajorScore * 1.08 ? KEY_NAMES[bestMinorRoot] : KEY_NAMES[rootPc]);
  const modeWord = melodicNoteCount >= 3 && bestMinorScore > bestMajorScore * 1.08 ? 'minor' : 'major';
  const keyLabel = `${rootName} ${modeWord}`;

  const fullChromComp = active.find(c => c.config.noteRange === 'chromatic' && c.config.fullChromatic);
  const rangeSet = new Set(active.map(c => (c.config.noteRange === 'chromatic' && c.config.fullChromatic) ? 'chromatic-32' : c.config.noteRange));
  let scaleLabel: string;
  if (fullChromComp) {
    const loMidi = rowToMidi('chromatic', NOTE_RANGE_ROWS.chromatic - 1, {
      transpose: fullChromComp.config.transpose,
      octaveOffset: fullChromComp.config.octaveOffset,
      fullChromatic: true,
    });
    const hiMidi = rowToMidi('chromatic', 0, {
      transpose: fullChromComp.config.transpose,
      octaveOffset: fullChromComp.config.octaveOffset,
      fullChromatic: true,
    });
    scaleLabel = `Full Chromatic (${midiToNoteName(loMidi)}..${midiToNoteName(hiMidi)})`;
  } else if (rangeSet.has('chromatic')) {
    scaleLabel = 'Chromatic Bass + Diatonic Lead';
  } else if (rangeSet.has('diatonic')) {
    scaleLabel = 'Diatonic';
  } else {
    scaleLabel = 'Pentatonic';
  }

  return {
    bpm,
    keyLabel,
    scaleLabel,
    noteCount,
    phraseDurationSeconds,
    hasDrums,
    hasBassRegister,
    hasSharps,
  };
}

function buildSunoReferenceInternal(
  compartments: readonly CompartmentState[],
  options?: SunoExportOptions,
): { spec: SunoReferenceSpec; compiled: ReturnType<typeof compileProjectToTmxStream> } {
  const neutralPiano = options?.neutralPiano ?? true;
  const prepared = prepareSunoCompartments(compartments, neutralPiano);
  const stats = detectKeyAndStats(prepared);

  const targetMin = Math.max(8, Math.min(45, options?.targetMinSeconds ?? 18));
  const maxSec = Math.max(targetMin, Math.min(60, options?.maxSeconds ?? 30));

  const phrase = Math.max(0.5, stats.phraseDurationSeconds);
  const repeatCycles = stats.phraseDurationSeconds <= 0
    ? 1
    : stats.phraseDurationSeconds >= maxSec
      ? 1
      : Math.max(1, Math.min(16, Math.ceil(targetMin / phrase)));

  const targetDurationSeconds = stats.phraseDurationSeconds <= 0
    ? 2
    : Number(
        Math.min(
          stats.phraseDurationSeconds >= maxSec ? Math.min(45, phrase + 0.6) : maxSec,
          phrase * repeatCycles + 0.6,
        ).toFixed(2),
      );

  const compiled = compileProjectToTmxStream(prepared, { loop: repeatCycles > 1 });

  const genre = options?.genreHint?.trim() || (stats.hasDrums ? 'melodic game soundtrack, indie pop groove' : 'melodic instrumental, warm acoustic-electronic arrangement');
  const mood = options?.moodHint?.trim() || (stats.keyLabel.endsWith('minor') ? 'emotional, atmospheric, expressive' : 'bright, uplifting, memorable hook');
  const timbreNote = neutralPiano
    ? 'clean warm felt piano lead'
    : 'synth motif lead';
  const rhythmNote = stats.hasDrums ? 'crisp light percussion groove' : 'subtle pulsing accompaniment';
  const bassNote = stats.hasBassRegister ? ', grounded warm bassline' : '';
  const accidentalNote = stats.hasSharps ? ', rich chromatic passing tones' : '';

  const structureTag = `[Intro: 4-bar motif]\n[Main Theme: ${stats.bpm} BPM, ${stats.keyLabel}, preserve exact melody & chord cadence]`;
  const sunoPrompt = `${genre}, ${stats.bpm} BPM, Key of ${stats.keyLabel}, ${mood}, ${timbreNote}, ${rhythmNote}${bassNote}${accidentalNote}, clean production, preserve reference melody and harmonic progression`;

  const spec: SunoReferenceSpec = {
    bpm: stats.bpm,
    keyLabel: stats.keyLabel,
    scaleLabel: stats.scaleLabel,
    phraseDurationSeconds: Number(stats.phraseDurationSeconds.toFixed(2)),
    repeatCycles,
    targetDurationSeconds,
    noteCount: stats.noteCount,
    neutralTimbreApplied: neutralPiano,
    sunoPrompt,
    structureTag,
    streamCode: compiled.streamCode,
    streamByteLength: compiled.bytes.byteLength,
  };

  return { spec, compiled };
}

export function buildSunoReferenceSpec(
  compartments: readonly CompartmentState[],
  options?: SunoExportOptions,
): SunoReferenceSpec {
  return buildSunoReferenceInternal(compartments, options).spec;
}

export function exportSunoReferenceWav(
  compartments: readonly CompartmentState[],
  options?: SunoExportOptions,
): { wavBytes: Uint8Array; spec: SunoReferenceSpec; stats: StreamRenderStats } {
  const { spec, compiled } = buildSunoReferenceInternal(compartments, options);

  const sampleRate = options?.sampleRate ?? 44100;
  const mixer = new StreamMixer({ sampleRate, maxVoices: 32, sampleBank: options?.sampleBank });
  const rendered = mixer.render(
    [{ id: 'suno-ref', bytes: compiled.bytes, loop: spec.repeatCycles > 1, gain: 1.0 }],
    { durationSeconds: spec.targetDurationSeconds, normalize: true },
  );

  const wavBytes = encodeWav(rendered.left, rendered.right, sampleRate);
  return { wavBytes, spec, stats: rendered.stats };
}
