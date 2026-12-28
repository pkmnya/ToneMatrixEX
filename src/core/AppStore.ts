/**
 * AppStore — central state container + event bus.
 * Equivalent to Form1's GridGroups list + event pattern.
 */

import type {
  CompartmentConfig,
  CompartmentState,
  AppEvent,
  NoteRange,
} from './types';
import { NOTE_RANGE_ROWS } from './types';
import { MutableGridModel } from './GridModel';
import { t } from './i18n';
import { PROJECT_LIMITS } from './ProjectLimits';

type Unsubscribe = () => void;
type Handler = (event: AppEvent) => void;

let _idCounter = 0;
function genId(): string {
  return `comp-${Date.now()}-${(_idCounter++).toString(36)}`;
}

function makeDefaultGrid(cols: number, rows: number): boolean[][] {
  return Array.from({ length: cols }, () => new Array<boolean>(rows).fill(false));
}

function makeDefaultConfig(index: number): CompartmentConfig {
  return {
    id: genId(),
    label: `${t('panel.label')} #${index + 1}`,
    width: 16,
    noteRange: 'pentatonic',
    bpm: 120,
    isActive: true,
    isParallel: false,
    waveType: 'sine',
    volume: 0.8,
    panelWidth: 720,
    fxType: 'none',
  };
}

export class AppStore {
  private _compartments: CompartmentState[] = [];
  private _handlers: Handler[] = [];

  // Playback state
  private _isPlaying = false;
  private _activeCompartmentIds: string[] = [];

  constructor() {
    // Start with one default compartment
    this._addCompartmentInternal(makeDefaultConfig(0));
    window.addEventListener('i18n-change', () => this.relabelAll());
  }

  // ---- Accessors ----

  get isPlaying(): boolean { return this._isPlaying; }
  get activeCompartmentId(): string | null { return this._activeCompartmentIds[0] ?? null; }
  get activeCompartmentIds(): readonly string[] { return this._activeCompartmentIds; }

  getAll(): readonly CompartmentState[] { return this._compartments; }

  getState(id: string): CompartmentState | undefined {
    return this._compartments.find(c => c.config.id === id);
  }

  getActiveCompartments(): CompartmentState[] {
    return this._compartments.filter(c => c.config.isActive);
  }

  getCompartmentCount(): number { return this._compartments.length; }

  // ---- Event bus ----

  subscribe(handler: Handler): Unsubscribe {
    this._handlers.push(handler);
    return () => { this._handlers = this._handlers.filter(h => h !== handler); };
  }

  emit(event: AppEvent): void {
    // Use a snapshot to avoid mutation during iteration
    [...this._handlers].forEach(h => h(event));
  }

  // ---- Compartment CRUD ----

  private _fitsBudget(config: CompartmentConfig, replacingId?: string): boolean {
    const configs = this._compartments.filter(c => c.config.id !== replacingId).map(c => c.config);
    configs.push(config);
    const fits = configs.length <= PROJECT_LIMITS.maxCompartments && configs.every(c =>
      Object.hasOwn(NOTE_RANGE_ROWS, c.noteRange) && Number.isInteger(c.width) && c.width >= 1 && c.width <= PROJECT_LIMITS.maxColumns
    ) && configs.reduce((sum, c) => sum + c.width * NOTE_RANGE_ROWS[c.noteRange], 0) <= PROJECT_LIMITS.maxCells;
    if (!fits) this.emit({ type: 'PROJECT_LIMIT_REACHED' });
    return fits;
  }

  addCompartment(): string {
    const newConfig = makeDefaultConfig(this._compartments.length);
    if (!this._fitsBudget(newConfig)) return '';
    this._addCompartmentInternal(newConfig);
    this.emit({ type: 'COMPARTMENT_ADDED', compartmentId: newConfig.id });
    return newConfig.id;
  }

  private _addCompartmentInternal(config: CompartmentConfig, idx?: number): void {
    const rows = NOTE_RANGE_ROWS[config.noteRange];
    const state: CompartmentState = {
      config: { ...config },
      grid: makeDefaultGrid(config.width, rows),
      currentColumn: -1,
    };
    if (idx !== undefined) {
      this._compartments.splice(idx, 0, state);
    } else {
      this._compartments.push(state);
    }
  }

  removeCompartment(id: string): void {
    if (this._compartments.length <= 1) return;
    this._compartments = this._compartments.filter(c => c.config.id !== id);
    this._activeCompartmentIds = this._activeCompartmentIds.filter(activeId => activeId !== id);
    const first = this._compartments[0];
    let firstParallelReset = false;
    if (first?.config.isParallel) {
      first.config.isParallel = false;
      firstParallelReset = true;
    }
    this.emit({ type: 'COMPARTMENT_REMOVED', compartmentId: id });
    if (firstParallelReset && first) {
      this.emit({ type: 'COMPARTMENT_CONFIG_CHANGED', compartmentId: first.config.id, changes: { isParallel: false } });
    }
  }

  duplicateCompartment(id: string): string {
    const src = this.getState(id);
    if (!src) return '';
    const newConfig = makeDefaultConfig(this._compartments.length);
    newConfig.noteRange = src.config.noteRange;
    newConfig.bpm = src.config.bpm;
    newConfig.width = src.config.width;
    newConfig.waveType = src.config.waveType;
    newConfig.fxType = src.config.fxType;
    newConfig.volume = src.config.volume;
    newConfig.isActive = src.config.isActive;
    newConfig.isParallel = Boolean(src.config.isParallel);
    if (src.config.transpose) newConfig.transpose = src.config.transpose;
    if (src.config.octaveOffset) newConfig.octaveOffset = src.config.octaveOffset;
    if (src.config.fullChromatic) newConfig.fullChromatic = true;
    if (!this._fitsBudget(newConfig)) return '';
    this._addCompartmentInternal(newConfig);
    // Copy grid data
    const newState = this.getState(newConfig.id)!;
    newState.grid = src.grid.map(col => [...col]);
    if (src.sharps) newState.sharps = src.sharps.map(col => [...col]);
    this.emit({ type: 'COMPARTMENT_ADDED', compartmentId: newConfig.id });
    return newConfig.id;
  }

  // ---- Config updates ----

  updateConfig(id: string, changes: Partial<CompartmentConfig>): boolean {
    const state = this.getState(id);
    if (!state) return false;
    if ((changes.width !== undefined || changes.noteRange !== undefined) &&
        !this._fitsBudget({ ...state.config, ...changes }, id)) return false;

    const oldRange = state.config.noteRange;
    const oldWidth = state.config.width;

    Object.assign(state.config, changes);

    const newRange = state.config.noteRange;
    const newWidth = state.config.width;

    // Resize grid if dimensions changed
    if (newRange !== oldRange || newWidth !== oldWidth) {
      const oldRows = NOTE_RANGE_ROWS[oldRange];
      const newRows = NOTE_RANGE_ROWS[newRange];
      const old = new MutableGridModel(oldWidth, oldRows, state.grid);
      // Build new grid preserving existing data
      state.grid = Array.from({ length: newWidth }, (_, c) =>
        Array.from({ length: newRows }, (__, r) => old.get(c, r))
      );
      if (state.sharps) {
        const oldSharps = new MutableGridModel(oldWidth, oldRows, state.sharps);
        state.sharps = Array.from({ length: newWidth }, (_, c) =>
          Array.from({ length: newRows }, (__, r) => oldSharps.get(c, r) && state.grid[c][r])
        );
      }
    }

    this.emit({ type: 'COMPARTMENT_CONFIG_CHANGED', compartmentId: id, changes });
    return true;
  }

  relabelAll(): void {
    this._compartments.forEach((c, i) => {
      const newLabel = `${t('panel.label')} #${i + 1}`;
      if (c.config.label !== newLabel) {
        c.config.label = newLabel;
        this.emit({ type: 'COMPARTMENT_CONFIG_CHANGED', compartmentId: c.config.id, changes: { label: newLabel } });
      }
    });
  }

  // ---- Grid mutations ----

  setCell(id: string, col: number, row: number, value: boolean, sharp?: boolean): void {
    const state = this.getState(id);
    if (!state) return;
    const rows = state.grid[0]?.length ?? 0;
    if (col < 0 || col >= state.config.width || row < 0 || row >= rows) return;
    state.grid[col][row] = value;
    if (!value) {
      if (state.sharps?.[col]) state.sharps[col][row] = false;
    } else if (sharp !== undefined) {
      if (sharp) {
        state.sharps ??= makeDefaultGrid(state.config.width, rows);
        state.sharps[col][row] = true;
      } else if (state.sharps?.[col]) {
        state.sharps[col][row] = false;
      }
    }
    this.emit({ type: 'GRID_CHANGED', compartmentId: id, col, row, value, ...(sharp !== undefined ? { sharp } : {}) });
  }

  toggleCell(id: string, col: number, row: number): boolean {
    const state = this.getState(id);
    if (!state) return false;
    const cur = state.grid[col]?.[row] ?? false;
    const newVal = !cur;
    this.setCell(id, col, row, newVal);
    return newVal;
  }

  clearGrid(id: string): void {
    const state = this.getState(id);
    if (!state) return;
    for (let c = 0; c < state.grid.length; c++) {
      for (let r = 0; r < state.grid[c].length; r++) {
        state.grid[c][r] = false;
        if (state.sharps?.[c]) state.sharps[c][r] = false;
      }
    }
    this.emit({ type: 'GRID_CLEARED', compartmentId: id });
  }

  // ---- Playback state ----

  setPlaybackColumn(id: string, col: number): void {
    const state = this.getState(id);
    if (state) {
      state.currentColumn = col;
      this.emit({ type: 'PLAYBACK_COLUMN_CHANGED', compartmentId: id, column: col });
    }
  }

  resetPlaybackColumn(id: string): void {
    const state = this.getState(id);
    if (state) {
      state.currentColumn = -1;
      this.emit({ type: 'PLAYBACK_COLUMN_CHANGED', compartmentId: id, column: -1 });
    }
  }

  setPlaying(playing: boolean): void {
    this._isPlaying = playing;
    if (!playing) {
      // Reset all column cursors
      this._compartments.forEach(c => {
        c.currentColumn = -1;
      });
    }
    this.emit({ type: playing ? 'PLAYBACK_STARTED' : 'PLAYBACK_STOPPED' });
  }

  setActiveCompartment(id: string | null): void {
    this.setActiveCompartments(id ? [id] : []);
  }

  setActiveCompartments(ids: readonly string[]): void {
    const prevFirst = this._activeCompartmentIds[0] ?? null;
    const prev = this._activeCompartmentIds;
    const next = [...ids];
    const changed = next.length !== prev.length || next.some((v, i) => v !== prev[i]);
    this._activeCompartmentIds = next;
    if (next.length > 0 && prevFirst !== next[0]) {
      this.emit({ type: 'RELAY_SWITCHED', fromId: prevFirst, toId: next[0] });
    }
    if (changed) {
      this.emit({ type: 'ACTIVE_GROUP_CHANGED', activeIds: next });
    }
  }

  // ---- Project load/save ----

  loadProject(compartments: CompartmentState[]): void {
    this._compartments = compartments;
    this._isPlaying = false;
    this._activeCompartmentIds = [];
    this.emit({ type: 'PROJECT_LOADED' });
  }

  createDefaultProject(): CompartmentState[] {
    const config = makeDefaultConfig(0);
    const rows = NOTE_RANGE_ROWS[config.noteRange];
    const defaultState: CompartmentState = {
      config,
      grid: makeDefaultGrid(config.width, rows),
      currentColumn: -1,
    };
    return [defaultState];
  }

  resetToDefault(): void {
    this.loadProject(this.createDefaultProject());
  }
}

// Singleton instance
export const appStore = new AppStore();
