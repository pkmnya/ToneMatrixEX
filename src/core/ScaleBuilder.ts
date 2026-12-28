/**
 * ScaleBuilder — direct port of C# SynthInstrument.BuildScale() plus
 * zero-row-bloat transposition, octave windowing, full-chromatic treble mode,
 * and per-cell sharp (#) accidental offsets.
 * Row 0 = highest pitch (reversed from low-to-high so top of grid = high note).
 */

import type { NoteRange } from './types';

export interface ScaleOptions {
  transpose?: number;
  octaveOffset?: number;
  fullChromatic?: boolean;
  sharp?: boolean;
}

// ---- Fixed scales (ported from C# hardcoded arrays) ----

const PENTATONIC_NOTES_ASC: readonly string[] = [
  'C4', 'D4', 'E4', 'G4', 'A4',
  'C5', 'D5', 'E5', 'G5', 'A5',
  'C6', 'D6', 'E6', 'G6', 'A6',
  'C7',
];

const DIATONIC_NOTES_ASC: readonly string[] = [
  'C4', 'D4', 'E4', 'F4', 'G4', 'A4', 'B4',
  'C5', 'D5', 'E5', 'F5', 'G5', 'A5', 'B5',
  'C6', 'D6', 'E6', 'F6', 'G6', 'A6', 'B6',
  'C7', 'D7', 'E7',
];

const CHROMATIC_NOTES_ASC: readonly string[] = [
  // Bottom 16 rows: Full Chromatic (C3 to D#4) for Bass/Chords
  'C3', 'C#3', 'D3', 'D#3', 'E3', 'F3', 'F#3', 'G3', 'G#3', 'A3', 'A#3', 'B3',
  'C4', 'C#4', 'D4', 'D#4',
  // Top 16 rows: Diatonic (E4 to F6) for Lead Melody
  'E4', 'F4', 'G4', 'A4', 'B4', 'C5', 'D5', 'E5', 'F5', 'G5', 'A5', 'B5',
  'C6', 'D6', 'E6', 'F6',
];

const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const SEMITONES: Record<string, number> = {
  C: 0, 'C#': 1, D: 2, 'D#': 3, E: 4, F: 5,
  'F#': 6, G: 7, 'G#': 8, A: 9, 'A#': 10, B: 11,
};

// ---- Frequency table (C4 base) ----
const BASE_FREQS: Record<string, number> = {
  C: 261.63, 'C#': 277.18, D: 293.66, 'D#': 311.13,
  E: 329.63,  F: 349.23,  'F#': 369.99, G: 392.00,
  'G#': 415.30, A: 440.00, 'A#': 466.16, B: 493.88,
};

export function clampMidi(midi: number): number {
  return Math.max(12, Math.min(119, Math.round(midi)));
}

export function midiToNoteName(midi: number): string {
  const m = clampMidi(midi);
  const octave = Math.floor(m / 12) - 1;
  return `${SHARP_NAMES[((m % 12) + 12) % 12]}${octave}`;
}

export function midiToFrequency(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function parseNoteMidi(noteName: string): number {
  const m = noteName.match(/^([A-G]#?)(-?\d+)$/);
  if (!m) return 69;
  const semi = SEMITONES[m[1]] ?? 9;
  return (parseInt(m[2], 10) + 1) * 12 + semi;
}

const PENTATONIC_MIDI_ASC = PENTATONIC_NOTES_ASC.map(parseNoteMidi);
const DIATONIC_MIDI_ASC = DIATONIC_NOTES_ASC.map(parseNoteMidi);
const CHROMATIC_MIDI_ASC = CHROMATIC_NOTES_ASC.map(parseNoteMidi);

const _midiCache = new Map<string, readonly number[]>();
const _noteCache = new Map<string, readonly string[]>();

function normalizeWindowShift(options?: ScaleOptions): number {
  if (!options) return 0;
  const tr = Number.isFinite(options.transpose) ? Math.round(options.transpose!) : 0;
  const oct = Number.isFinite(options.octaveOffset) ? Math.round(options.octaveOffset!) : 0;
  return tr + oct * 12;
}

export function scaleShiftSemitones(options?: ScaleOptions): number {
  if (!options) return 0;
  return normalizeWindowShift(options) + (options.sharp ? 1 : 0);
}

function getScaleMidiCached(range: NoteRange, options?: ScaleOptions): readonly number[] {
  const windowShift = normalizeWindowShift(options);
  const fullChrom = range === 'chromatic' && Boolean(options?.fullChromatic);
  const sharp = Boolean(options?.sharp);
  const key = `${range}|${windowShift}|${fullChrom ? 1 : 0}|${sharp ? 1 : 0}`;
  const cached = _midiCache.get(key);
  if (cached) return cached;

  let asc: number[];
  if (fullChrom) {
    // 32 contiguous semitones anchored at C4 (MIDI 60) + windowShift; clamp window first,
    // then apply per-cell +1 sharp independently so high rows below MIDI 119 still sharpen.
    const baseStart = clampMidi(60 + windowShift);
    const maxStart = 119 - 31;
    const start = Math.min(baseStart, maxStart);
    asc = Array.from({ length: 32 }, (_, i) => (sharp ? clampMidi(start + i + 1) : start + i));
  } else {
    const base =
      range === 'pentatonic' ? PENTATONIC_MIDI_ASC :
      range === 'diatonic' ? DIATONIC_MIDI_ASC :
      CHROMATIC_MIDI_ASC;
    const totalShift = windowShift + (sharp ? 1 : 0);
    asc = totalShift === 0 ? [...base] : base.map((m) => clampMidi(m + totalShift));
  }
  const desc = asc.reverse();
  if (_midiCache.size > 512) _midiCache.clear();
  _midiCache.set(key, desc);
  return desc;
}

export function getScaleMidi(range: NoteRange, options?: ScaleOptions): number[] {
  return [...getScaleMidiCached(range, options)];
}

/**
 * Returns the note name array for the given range.
 * Index 0 = highest pitch (top of grid), last index = lowest pitch.
 */
export function getScaleNotes(range: NoteRange, options?: ScaleOptions): string[] {
  const windowShift = normalizeWindowShift(options);
  const fullChrom = range === 'chromatic' && Boolean(options?.fullChromatic);
  const sharp = Boolean(options?.sharp);
  const key = `${range}|${windowShift}|${fullChrom ? 1 : 0}|${sharp ? 1 : 0}`;
  const cached = _noteCache.get(key);
  if (cached) return [...cached];

  let notes: string[];
  if (windowShift === 0 && !fullChrom && !sharp) {
    switch (range) {
      case 'pentatonic': notes = [...PENTATONIC_NOTES_ASC].reverse(); break;
      case 'diatonic':   notes = [...DIATONIC_NOTES_ASC].reverse(); break;
      case 'chromatic':  notes = [...CHROMATIC_NOTES_ASC].reverse(); break;
    }
  } else {
    notes = getScaleMidiCached(range, options).map(midiToNoteName);
  }
  if (_noteCache.size > 512) _noteCache.clear();
  _noteCache.set(key, notes);
  return [...notes];
}

/** Convert a note name like "C#4" or "G3" to Hz */
export function noteToFrequency(noteName: string): number {
  const m = noteName.match(/^([A-G]#?)(-?\d+)$/);
  if (!m) return 440;
  const [, name, octStr] = m;
  const octave = parseInt(octStr, 10);
  const base = BASE_FREQS[name] ?? 440;
  return base * Math.pow(2, octave - 4);
}

/** Returns MIDI note number (0..127) for grid row `row` with optional scale/sharp modifiers. */
export function rowToMidi(range: NoteRange, row: number, options?: ScaleOptions): number {
  const midis = getScaleMidiCached(range, options);
  return midis[row] ?? midis[midis.length - 1];
}

/** Returns the frequency (Hz) for grid row `row` with the given scale & optional modifiers. */
export function rowToFrequency(range: NoteRange, row: number, options?: ScaleOptions): number {
  if (!options || (!options.transpose && !options.octaveOffset && !options.fullChromatic && !options.sharp)) {
    return noteToFrequency(rowToNoteName(range, row));
  }
  return midiToFrequency(rowToMidi(range, row, options));
}

/** Returns the note name (e.g., 'C4') for grid row `row` */
export function rowToNoteName(range: NoteRange, row: number, options?: ScaleOptions): string {
  const windowShift = normalizeWindowShift(options);
  const fullChrom = range === 'chromatic' && Boolean(options?.fullChromatic);
  const sharp = Boolean(options?.sharp);
  const key = `${range}|${windowShift}|${fullChrom ? 1 : 0}|${sharp ? 1 : 0}`;
  let cached = _noteCache.get(key);
  if (!cached) {
    getScaleNotes(range, options);
    cached = _noteCache.get(key)!;
  }
  return cached[row] ?? cached[cached.length - 1];
}

/** Returns a short display label for a row (used on grid Y-axis labels) */
export function rowToNoteLabel(range: NoteRange, row: number, options?: ScaleOptions): string {
  const windowShift = normalizeWindowShift(options);
  const fullChrom = range === 'chromatic' && Boolean(options?.fullChromatic);
  const sharp = Boolean(options?.sharp);
  const key = `${range}|${windowShift}|${fullChrom ? 1 : 0}|${sharp ? 1 : 0}`;
  let cached = _noteCache.get(key);
  if (!cached) {
    getScaleNotes(range, options);
    cached = _noteCache.get(key)!;
  }
  return cached[row] ?? '';
}
