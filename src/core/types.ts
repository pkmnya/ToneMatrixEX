// ============================================================
// Core type definitions for ToneMatrixEX
// ============================================================

export type NoteRange = 'pentatonic' | 'diatonic' | 'chromatic';
export type WaveType = 'sine' | 'sawtooth' | 'square' | 'triangle' | 'piano' | 'musicbox' | 'noise' | 'drum';
export type FxType = 'none' | 'sustain' | 'pingpong' | 'chorus' | 'phaser' | 'tremolo' | 'punch' | 'drop' | 'rise';

/** Rows per note range — direct port from C# NoteRange enum */
export const NOTE_RANGE_ROWS: Record<NoteRange, number> = {
  pentatonic: 16,
  diatonic:   24,
  chromatic:  32,
};

// Labels are now handled via i18n: t('types.pentatonic'), etc.

/** Per-compartment configuration — equivalent to C# GridGroup */
export interface CompartmentConfig {
  id: string;
  label: string;
  /** Number of step columns (1–64) */
  width: number;
  noteRange: NoteRange;
  /** Independent BPM for this compartment (30–400) */
  bpm: number;
  /** Whether this compartment participates in relay playback */
  isActive: boolean;
  /** Whether this compartment plays simultaneously with the preceding compartment's group */
  isParallel?: boolean;
  /** Semitone transposition (-12..+12, default 0) so 16/24/32-row grids cover all 12 keys */
  transpose?: number;
  /** Octave window shift (-2..+2, default 0) */
  octaveOffset?: number;
  /** In chromatic mode, use 32 contiguous semitones starting from C4 + octaveOffset + transpose */
  fullChromatic?: boolean;
  waveType: WaveType;
  /** 0.0 – 1.5 */
  volume: number;
  /** UI panel width in px (draggable) */
  panelWidth: number;
  fxType: FxType;
}

/** Runtime state for a compartment, including grid data */
export interface CompartmentState {
  config: CompartmentConfig;
  /** grid[col][row]: col = 0..width-1, row = 0..rows-1 (row 0 = highest pitch) */
  grid: boolean[][];
  /** Optional per-cell +1 semitone (#) accidental mask matching grid dimensions */
  sharps?: boolean[][];
  /** Which column the playback cursor is on (-1 = not playing) */
  currentColumn: number;
}

// ---- Event bus types ----
export type AppEvent =
  | { type: 'PROJECT_LIMIT_REACHED' }
  | { type: 'GRID_CHANGED';              compartmentId: string; col: number; row: number; value: boolean; sharp?: boolean }
  | { type: 'GRID_CLEARED';              compartmentId: string }
  | { type: 'COMPARTMENT_ADDED';         compartmentId: string }
  | { type: 'COMPARTMENT_REMOVED';       compartmentId: string }
  | { type: 'COMPARTMENT_CONFIG_CHANGED';compartmentId: string; changes: Partial<CompartmentConfig> }
  | { type: 'COMPARTMENT_REORDERED' }
  | { type: 'PLAYBACK_STARTED' }
  | { type: 'PLAYBACK_STOPPED' }
  | { type: 'PLAYBACK_COLUMN_CHANGED';   compartmentId: string; column: number }
  | { type: 'RELAY_SWITCHED';            fromId: string | null; toId: string }
  | { type: 'ACTIVE_GROUP_CHANGED';      activeIds: string[] }
  | { type: 'PROJECT_LOADED' };
