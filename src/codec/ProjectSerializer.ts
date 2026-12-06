/**
 * ProjectSerializer — serializes/deserializes the entire project to a string.
 *
 * Format:
 *   TMX_v3|<comp1>|<comp2>|...
 *     comp: <active>,<bpm>,<noteRange>,<width>,<waveType>,<volume>,<panelWidth>,<fx>,<HEXBITMAP>
 *   TMX_v4|<comp1>|<comp2>|...
 *     comp: <active>,<bpm>,<noteRange>,<width>,<waveType>,<volume>,<panelWidth>,<fx>,<parallel>,<HEXBITMAP>
 *
 * This format is URL-hash-safe (no base64, just hex + delimiters).
 */

import type { CompartmentState, NoteRange, WaveType, FxType } from '../core/types';
import { NOTE_RANGE_ROWS } from '../core/types';
import { BitmapCodec } from './BitmapCodec';
import { t } from '../core/i18n';
import { PROJECT_LIMITS } from '../core/ProjectLimits';

let loadedProjectSequence = 0;

function readNumber(raw: string, min: number, max: number, integer = false): number {
  if (!/^\d+(?:\.\d+)?$/.test(raw)) throw new Error('Invalid number');
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error('Number outside project limits');
  }
  return value;
}

function readCode<T>(table: Record<string, T>, code: string): T {
  if (!Object.hasOwn(table, code)) throw new Error('Unknown enum code');
  return table[code];
}

const VERSION_V3 = 'TMX_v3';
const VERSION_V4 = 'TMX_v4';
const SEP_OUTER = '|';
const SEP_INNER = ',';

type NoteRangeCode = '0' | '1' | '2';
type WaveTypeCode  = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7';

const NOTE_RANGE_TO_CODE: Record<NoteRange, NoteRangeCode> = {
  pentatonic: '0',
  diatonic:   '1',
  chromatic:  '2',
};
const CODE_TO_NOTE_RANGE: Record<string, NoteRange> = {
  '0': 'pentatonic',
  '1': 'diatonic',
  '2': 'chromatic',
};

const WAVE_TYPE_TO_CODE: Record<WaveType, WaveTypeCode> = {
  sine:     '0',
  sawtooth: '1',
  square:   '2',
  triangle: '3',
  piano:    '4',
  musicbox: '5',
  noise:    '6',
  drum:     '7',
};
const CODE_TO_WAVE_TYPE: Record<string, WaveType> = {
  '0': 'sine',
  '1': 'sawtooth',
  '2': 'square',
  '3': 'triangle',
  '4': 'piano',
  '5': 'musicbox',
  '6': 'noise',
  '7': 'drum',
};

type FxTypeCode = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9';
const FX_TYPE_TO_CODE: Record<FxType, FxTypeCode> = {
  none: '0',
  sustain: '8',
  pingpong: '1',
  chorus: '2',
  phaser: '6',
  tremolo: '7',
  punch: '3',
  drop: '4',
  rise: '5',
};
const CODE_TO_FX_TYPE: Record<string, FxType> = {
  '0': 'none',
  '8': 'sustain',
  '1': 'pingpong',
  '2': 'chorus',
  '6': 'phaser',
  '7': 'tremolo',
  '3': 'punch',
  '4': 'drop',
  '5': 'rise',
};

export class ProjectSerializer {
  static serialize(compartments: readonly CompartmentState[]): string {
    const useV4 = compartments.some((c, i) => i > 0 && Boolean(c.config.isParallel));
    const version = useV4 ? VERSION_V4 : VERSION_V3;
    const parts = compartments.map((c) => {
      const { config, grid } = c;
      const rows = NOTE_RANGE_ROWS[config.noteRange];
      const hex = BitmapCodec.encode(grid, config.width, rows);
      const base = [
        config.isActive ? '1' : '0',
        config.bpm.toFixed(0),
        NOTE_RANGE_TO_CODE[config.noteRange],
        config.width.toString(),
        WAVE_TYPE_TO_CODE[config.waveType],
        config.volume.toFixed(2),
        config.panelWidth.toString(),
        FX_TYPE_TO_CODE[config.fxType],
      ];
      if (useV4) {
        base.push(config.isParallel ? '1' : '0');
      }
      base.push(hex);
      return base.join(SEP_INNER);
    });
    return [version, ...parts].join(SEP_OUTER);
  }

  static deserialize(raw: string): CompartmentState[] | null {
    try {
      if (typeof raw !== 'string' || raw.length > PROJECT_LIMITS.maxCodeLength) return null;
      const chunks = raw.split(SEP_OUTER);
      const version = chunks[0];
      if ((version !== VERSION_V3 && version !== VERSION_V4) || chunks.length < 2 ||
          chunks.length - 1 > PROJECT_LIMITS.maxCompartments) return null;
      const isV4 = version === VERSION_V4;
      const expectedFields = isV4 ? 10 : 9;

      let totalCells = 0;
      // Validate the entire project before decoding even its first grid.
      const validated = chunks.slice(1).map(chunk => {
        const fields = chunk.split(SEP_INNER);
        if (fields.length !== expectedFields) throw new Error('Unexpected field count');
        const [activeStr, bpmStr, rangeCode, widthStr, waveCode, volStr, panelWidthStr, fxCode] = fields;
        const parallelStr = isV4 ? fields[8] : '0';
        const hex = isV4 ? fields[9] : fields[8];
        if (activeStr !== '0' && activeStr !== '1') throw new Error('Invalid active flag');
        if (parallelStr !== '0' && parallelStr !== '1') throw new Error('Invalid parallel flag');
        const noteRange = readCode(CODE_TO_NOTE_RANGE, rangeCode);
        const waveType = readCode(CODE_TO_WAVE_TYPE, waveCode);
        const fxType = readCode(CODE_TO_FX_TYPE, fxCode);
        const width = readNumber(widthStr, 1, PROJECT_LIMITS.maxColumns, true);
        const bpm = readNumber(bpmStr, 30, 400, true);
        const volume = readNumber(volStr, 0, 1.5);
        const panelWidth = readNumber(panelWidthStr, PROJECT_LIMITS.minPanelWidth, PROJECT_LIMITS.maxPanelWidth);
        const rows       = NOTE_RANGE_ROWS[noteRange];
        totalCells += width * rows;
        if (totalCells > PROJECT_LIMITS.maxCells ||
            hex.length !== BitmapCodec.encodedLength(width, rows) || !/^[0-9a-f]+$/i.test(hex)) {
          throw new Error('Invalid bitmap or project budget exceeded');
        }
        return {
          noteRange,
          waveType,
          fxType,
          width,
          bpm,
          volume,
          panelWidth,
          rows,
          hex,
          isActive: activeStr === '1',
          isParallel: parallelStr === '1',
        };
      });

      // Fresh IDs keep staged resources separate from the currently playing project.
      const projectId = ++loadedProjectSequence;
      return validated.map((value, i) => {
        const { noteRange, waveType, fxType, width, bpm, volume, panelWidth, rows, hex, isActive, isParallel } = value;
        return {
          config: {
            id: `comp-loaded-${projectId}-${i}`,
            label: `${t('panel.label')} #${i + 1}`,
            width,
            noteRange,
            bpm,
            isActive,
            isParallel: i > 0 ? isParallel : false,
            waveType,
            volume,
            panelWidth,
            fxType,
          },
          grid: BitmapCodec.decode(hex, width, rows),
          currentColumn: -1,
        };
      });
    } catch {
      return null;
    }
  }



  /** Encode to URL hash */
  static toURLHash(compartments: readonly CompartmentState[]): string {
    return '#' + encodeURIComponent(this.serialize(compartments));
  }

  /** Decode from URL hash */
  static fromURLHash(hash: string): CompartmentState[] | null {
    try {
      if (hash.length > PROJECT_LIMITS.maxCodeLength * 3 + 1) return null;
      return this.deserialize(decodeURIComponent(hash.replace(/^#/, '')));
    } catch {
      return null;
    }
  }
}
