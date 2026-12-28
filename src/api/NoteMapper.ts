import { getScaleNotes, noteToFrequency, type ScaleOptions } from '../core/ScaleBuilder';
import type { NoteRange } from '../core/types';

const ENHARMONIC_MAP: Record<string, { name: string; octaveDelta: number }> = {
  Db:   { name: 'C#', octaveDelta: 0 },
  Eb:   { name: 'D#', octaveDelta: 0 },
  Fb:   { name: 'E',  octaveDelta: 0 },
  Gb:   { name: 'F#', octaveDelta: 0 },
  Ab:   { name: 'G#', octaveDelta: 0 },
  Bb:   { name: 'A#', octaveDelta: 0 },
  Cb:   { name: 'B',  octaveDelta: -1 },
  'E#': { name: 'F',  octaveDelta: 0 },
  'B#': { name: 'C',  octaveDelta: 1 },
};

const SEMITONE_INDEX: Record<string, number> = {
  C: 0, 'C#': 1, D: 2, 'D#': 3, E: 4, F: 5,
  'F#': 6, G: 7, 'G#': 8, A: 9, 'A#': 10, B: 11,
};

/** Normalize flat/enharmonic note spellings (e.g., Bb4 -> A#4, Cb4 -> B3, B#4 -> C5, c5 -> C5). */
export function normalizeNoteName(raw: string): string {
  const m = raw.trim().match(/^([A-Ga-g])([#b]?)(-?\d+)$/);
  if (!m) throw new Error(`Invalid note name: "${raw}"`);
  const letter = m[1].toUpperCase();
  const accidental = m[2];
  let octave = parseInt(m[3], 10);
  const combined = `${letter}${accidental}`;
  const mapped = ENHARMONIC_MAP[combined];
  const canonical = mapped ? mapped.name : combined;
  if (mapped) octave += mapped.octaveDelta;
  if (!(canonical in SEMITONE_INDEX)) {
    throw new Error(`Unsupported note name: "${raw}"`);
  }
  return `${canonical}${octave}`;
}

export function noteToMidi(noteName: string): number {
  const norm = normalizeNoteName(noteName);
  const m = norm.match(/^([A-G]#?)(-?\d+)$/)!;
  return (parseInt(m[2], 10) + 1) * 12 + SEMITONE_INDEX[m[1]];
}

export interface MappedNote {
  row: number;
  snappedFrom?: string;
  sharpOffset?: boolean;
  mappedNote: string;
  frequency: number;
}

/**
 * Resolve a note name to an exact scale row, an optional +1 semitone sharp accidental cell
 * (when `allowSharpAccidental` is true), or nearest scale row, returning a snap notice when approximated.
 */
export function mapNoteToRow(
  rawNote: string,
  range: NoteRange,
  freePitch = false,
  scaleOptions?: ScaleOptions & { allowSharpAccidental?: boolean },
): MappedNote {
  const normalized = normalizeNoteName(rawNote);
  const scaleNotes = getScaleNotes(range, scaleOptions);
  const exactRow = scaleNotes.indexOf(normalized);
  if (exactRow !== -1) {
    return {
      row: exactRow,
      mappedNote: normalized,
      frequency: noteToFrequency(normalized),
    };
  }

  const targetMidi = noteToMidi(normalized);
  if (scaleOptions?.allowSharpAccidental) {
    for (let r = 0; r < scaleNotes.length; r++) {
      if (noteToMidi(scaleNotes[r]) + 1 === targetMidi) {
        return {
          row: r,
          sharpOffset: true,
          mappedNote: normalized,
          frequency: noteToFrequency(normalized),
        };
      }
    }
  }

  let bestRow = 0;
  let bestDist = Infinity;
  for (let r = 0; r < scaleNotes.length; r++) {
    const dist = Math.abs(noteToMidi(scaleNotes[r]) - targetMidi);
    if (dist < bestDist) {
      bestDist = dist;
      bestRow = r;
    }
  }
  return {
    row: bestRow,
    snappedFrom: normalized,
    mappedNote: scaleNotes[bestRow],
    frequency: freePitch ? noteToFrequency(normalized) : noteToFrequency(scaleNotes[bestRow]),
  };
}
