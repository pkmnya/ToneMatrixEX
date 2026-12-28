import { ProjectSerializer } from '../codec/ProjectSerializer';
import { PROJECT_LIMITS } from '../core/ProjectLimits';
import { getScaleNotes, rowToFrequency, type ScaleOptions } from '../core/ScaleBuilder';
import type { CompartmentConfig, CompartmentState, FxType, NoteRange, WaveType } from '../core/types';
import { NOTE_RANGE_ROWS } from '../core/types';
import { mapNoteToRow } from './NoteMapper';
import { SFX_PRESETS } from './SfxPresets';
import type { BgmRenderRequest } from './types';

export interface CompiledCompartment {
  state: CompartmentState;
  startSeconds: number;
  loopCount: number;
  customHits: Map<number, Array<{ freq: number; durationSteps: number; row: number }>>;
}

export function getAudioCapabilities() {
  return {
    tmxVersion: 'TMX_v5',
    supportedTmxVersions: ['TMX_v3', 'TMX_v4', 'TMX_v5'],
    streamProtocol: 'TMX_s1',
    waveTypes: ['sine', 'sawtooth', 'square', 'triangle', 'piano', 'musicbox', 'noise', 'drum'] as WaveType[],
    fxTypes: ['none', 'sustain', 'pingpong', 'chorus', 'phaser', 'tremolo', 'punch', 'drop', 'rise'] as FxType[],
    noteRanges: {
      pentatonic: { rows: 16, notes: 'C4..C7 pentatonic (no semitones; always consonant)' },
      diatonic: { rows: 24, notes: 'C4..E7 C-major diatonic' },
      chromatic: { rows: 32, notes: 'C3..D#4 chromatic bass + E4..F6 diatonic treble (or C4..G6 with fullChromatic: true)' },
    },
    scaleExtensions: {
      transpose: { min: -12, max: 12 },
      octaveOffset: { min: -2, max: 2 },
      fullChromatic: true,
      cellSharps: true,
    },
    mixModes: ['relay', 'layer'],
    formats: ['wav', 'mp3'],
    animalesePresets: ['cute_high', 'normal', 'deep_gruff', 'robot'],
    sfxPresets: Object.fromEntries(
      Object.entries(SFX_PRESETS).map(([name, def]) => [name, { description: def.description, layers: def.layers.length }])
    ),
  };
}

export function compileBgmCompartments(
  req: BgmRenderRequest,
  warnings: string[],
): { compiled: CompiledCompartment[]; globalLoop: number } {
  const globalLoop = Math.max(1, Math.min(64, Math.floor(req.loop ?? 1)));

  if (req.tmxCode) {
    const parsed = ProjectSerializer.deserialize(req.tmxCode);
    if (!parsed) throw new Error('Invalid tmxCode format');
    return {
      globalLoop,
      compiled: parsed.map(comp => ({ state: comp, startSeconds: 0, loopCount: 1, customHits: new Map() })),
    };
  }

  if (!req.compartments || !req.compartments.length) {
    throw new Error('Either tmxCode or non-empty compartments[] is required for bgm mode');
  }

  if (req.compartments.length > PROJECT_LIMITS.maxCompartments) {
    throw new Error(`Compartments (${req.compartments.length}) exceed PROJECT_LIMITS.maxCompartments (${PROJECT_LIMITS.maxCompartments})`);
  }

  const validRanges: NoteRange[] = ['pentatonic', 'diatonic', 'chromatic'];
  const validWaves: WaveType[] = ['sine', 'sawtooth', 'square', 'triangle', 'piano', 'musicbox', 'noise', 'drum'];
  const validFx: FxType[] = ['none', 'sustain', 'pingpong', 'chorus', 'phaser', 'tremolo', 'punch', 'drop', 'rise'];

  let totalCells = 0;
  const compiled = req.compartments.map((raw, idx) => {
    const noteRange: NoteRange = raw.noteRange ?? 'chromatic';
    if (!validRanges.includes(noteRange)) throw new Error(`Invalid noteRange: ${noteRange}`);
    const waveType: WaveType = raw.waveType ?? 'square';
    if (!validWaves.includes(waveType)) throw new Error(`Invalid waveType: ${waveType}`);
    const fxType: FxType = raw.fxType ?? 'none';
    if (!validFx.includes(fxType)) throw new Error(`Invalid fxType: ${fxType}`);

    const bpm = Math.round(raw.bpm ?? 120);
    if (!Number.isFinite(bpm) || bpm < 30 || bpm > 400) throw new Error(`BPM out of range (30..400): ${bpm}`);
    const volume = Number((raw.volume ?? 0.8).toFixed(2));
    if (!Number.isFinite(volume) || volume < 0 || volume > 1.5) throw new Error(`Volume out of range (0..1.5): ${volume}`);

    const rows = NOTE_RANGE_ROWS[noteRange];
    let inferredWidth = raw.width ?? (Array.isArray(raw.grid) && raw.grid.length > 0 ? raw.grid.length : 16);
    if (!raw.width && raw.notes?.length) {
      const maxStep = Math.max(...raw.notes.map(n => Math.max(0, Math.floor(n.step)) + Math.max(1, Math.floor(n.durationSteps ?? 1)) - 1));
      inferredWidth = Math.max(16, Math.ceil((maxStep + 1) / 4) * 4);
    }
    const width = Math.floor(inferredWidth);
    if (width < 1 || width > PROJECT_LIMITS.maxColumns) throw new Error(`Compartment width out of range (1..${PROJECT_LIMITS.maxColumns}): ${width}`);

    totalCells += width * rows;
    if (totalCells > PROJECT_LIMITS.maxCells) {
      throw new Error(`Total cells (${totalCells}) exceed PROJECT_LIMITS.maxCells (${PROJECT_LIMITS.maxCells})`);
    }

    if (raw.grid !== undefined && !Array.isArray(raw.grid)) {
      throw new Error(`Compartment #${idx + 1}: grid must be a 2D boolean array`);
    }
    if (raw.sharps !== undefined && !Array.isArray(raw.sharps)) {
      throw new Error(`Compartment #${idx + 1}: sharps must be a 2D boolean array`);
    }

    const grid: boolean[][] = Array.from({ length: width }, (_, colIdx) => {
      const srcCol = raw.grid?.[colIdx];
      return Array.from({ length: rows }, (__, rowIdx) => Boolean(srcCol?.[rowIdx]));
    });
    let anySharps = false;
    const sharps: boolean[][] = Array.from({ length: width }, (_, colIdx) => {
      const srcCol = raw.sharps?.[colIdx];
      return Array.from({ length: rows }, (__, rowIdx) => {
        const activeSharp = Boolean(grid[colIdx][rowIdx] && srcCol?.[rowIdx]);
        if (activeSharp) anySharps = true;
        return activeSharp;
      });
    });

    const transpose = raw.transpose !== undefined ? Math.max(-12, Math.min(12, Math.round(raw.transpose))) : 0;
    const octaveOffset = raw.octaveOffset !== undefined ? Math.max(-2, Math.min(2, Math.round(raw.octaveOffset))) : 0;
    const fullChromatic = Boolean(raw.fullChromatic) && noteRange === 'chromatic';
    const scaleOpts: ScaleOptions = { transpose, octaveOffset, fullChromatic };

    const customHits = new Map<number, Array<{ freq: number; durationSteps: number; row: number }>>();
    const freePitch = Boolean(raw.freePitch);

    if (raw.notes?.length) {
      for (const ev of raw.notes) {
        const step = Math.floor(ev.step);
        if (step < 0 || step >= width) {
          warnings.push(`Compartment #${idx + 1}: ignored note at out-of-range step ${ev.step}`);
          continue;
        }
        const durationSteps = Math.max(1, Math.min(width - step, Math.floor(ev.durationSteps ?? 1)));

        const rowList = ev.row === undefined ? [] : Array.isArray(ev.row) ? ev.row : [ev.row];
        for (const r of rowList) {
          if (r >= 0 && r < rows) {
            grid[step][r] = true;
            if (durationSteps > 1) {
              const hits = customHits.get(step) ?? [];
              hits.push({ freq: rowToFrequency(noteRange, r, scaleOpts), durationSteps, row: r });
              customHits.set(step, hits);
            }
          }
        }

        const noteList = ev.note === undefined ? [] : Array.isArray(ev.note) ? ev.note : [ev.note];
        for (const noteName of noteList) {
          const mapped = mapNoteToRow(noteName, noteRange, freePitch, { ...scaleOpts, allowSharpAccidental: true });
          grid[step][mapped.row] = true;
          if (mapped.sharpOffset) {
            sharps[step][mapped.row] = true;
            anySharps = true;
          }
          if (mapped.snappedFrom && !freePitch) {
            warnings.push(`Compartment #${idx + 1} step ${step}: ${mapped.snappedFrom} snapped to ${mapped.mappedNote} in ${noteRange} scale`);
          }
          if (freePitch || durationSteps > 1) {
            const hits = customHits.get(step) ?? [];
            hits.push({ freq: mapped.frequency, durationSteps, row: mapped.row });
            customHits.set(step, hits);
          }
        }
      }
    }

    const config: CompartmentConfig = {
      id: `api-comp-${idx + 1}`,
      label: raw.label ?? `Track #${idx + 1}`,
      width,
      noteRange,
      bpm,
      isActive: raw.isActive ?? true,
      isParallel: idx > 0 ? Boolean(raw.isParallel) : false,
      ...(transpose !== 0 ? { transpose } : {}),
      ...(octaveOffset !== 0 ? { octaveOffset } : {}),
      ...(fullChromatic ? { fullChromatic: true } : {}),
      waveType,
      volume,
      panelWidth: 720,
      fxType,
    };

    return {
      state: { config, grid, ...(anySharps ? { sharps } : {}), currentColumn: -1 },
      startSeconds: Math.max(0, raw.startSeconds ?? 0),
      loopCount: Math.max(1, Math.min(64, Math.floor(raw.loop ?? 1))),
      customHits,
    };
  });
  return { compiled, globalLoop };
}

export function encodeBgmToTmx(req: Omit<BgmRenderRequest, 'mode'> & { mode?: 'bgm' }) {
  const warnings: string[] = [];
  const { compiled } = compileBgmCompartments({ ...req, mode: 'bgm' }, warnings);
  const tmxCode = ProjectSerializer.serialize(compiled.map(c => c.state));
  const version = tmxCode.startsWith('TMX_v5|') ? 'TMX_v5' : tmxCode.startsWith('TMX_v4|') ? 'TMX_v4' : 'TMX_v3';
  return {
    tmxCode,
    version,
    compartmentCount: compiled.length,
    warnings,
  };
}

export function decodeTmxSummary(tmxCode: string) {
  const states = ProjectSerializer.deserialize(tmxCode);
  if (!states) throw new Error('Invalid or oversized TMX_v3 / TMX_v4 / TMX_v5 code');
  const version = tmxCode.startsWith('TMX_v5|') ? 'TMX_v5' : tmxCode.startsWith('TMX_v4|') ? 'TMX_v4' : 'TMX_v3';
  return {
    version,
    compartmentCount: states.length,
    compartments: states.map(({ config, grid, sharps }) => {
      const baseOpts: ScaleOptions = {
        transpose: config.transpose,
        octaveOffset: config.octaveOffset,
        fullChromatic: config.fullChromatic,
      };
      const naturalNotes = getScaleNotes(config.noteRange, baseOpts);
      const sharpNotes = getScaleNotes(config.noteRange, { ...baseOpts, sharp: true });
      const notes: Array<{ step: number; note: string[] }> = [];
      for (let col = 0; col < config.width; col++) {
        const hitNotes: string[] = [];
        for (let row = 0; row < grid[col].length; row++) {
          if (grid[col][row]) {
            const isSharp = Boolean(sharps?.[col]?.[row]);
            hitNotes.push((isSharp ? sharpNotes : naturalNotes)[row] ?? `row:${row}`);
          }
        }
        if (hitNotes.length) notes.push({ step: col, note: hitNotes });
      }
      return {
        label: config.label,
        isActive: config.isActive,
        isParallel: Boolean(config.isParallel),
        ...(config.transpose ? { transpose: config.transpose } : {}),
        ...(config.octaveOffset ? { octaveOffset: config.octaveOffset } : {}),
        ...(config.fullChromatic ? { fullChromatic: true } : {}),
        bpm: config.bpm,
        width: config.width,
        noteRange: config.noteRange,
        waveType: config.waveType,
        fxType: config.fxType,
        volume: config.volume,
        notes,
      };
    }),
  };
}
