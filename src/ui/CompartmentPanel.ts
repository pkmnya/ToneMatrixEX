/**
 * CompartmentPanel — UI component for a single compartment.
 * Equivalent to C# GridComboPanel + GridGroup control panel.
 *
 * Layout:  [canvas grid] | [drag handle] | [control sidebar]
 */

import { appStore } from '../core/AppStore';
import { audioEngine } from '../audio/AudioEngine';
import { GridRenderer } from '../renderer/GridRenderer';
import { getScaleNotes } from '../core/ScaleBuilder';
import type { CompartmentConfig, CompartmentState, NoteRange, WaveType, FxType } from '../core/types';
import { NOTE_RANGE_ROWS } from '../core/types';
import { t } from '../core/i18n';
import { PROJECT_LIMITS } from '../core/ProjectLimits';

const MIN_PANEL_WIDTH = 280;
const SIDEBAR_WIDTH   = 160;
const HANDLE_WIDTH    = 8;

export class CompartmentPanel {
  readonly el: HTMLElement;
  readonly ready: Promise<void>;
  private canvas!: HTMLCanvasElement;
  private renderer!: GridRenderer;
  private sidebar!: HTMLElement;
  private _id: string;
  private _unsubscribe: (() => void) | null = null;
  private _resizing = false;
  private _resizeStartX = 0;
  private _resizeStartWidth = 0;
  private _resizeObserver?: ResizeObserver;
  private _destroyed = false;
  private _endResize: (() => void) | null = null;
  private _stepCursor = 0;
  private _kbRec = false;
  private _kbBtn: HTMLButtonElement | null = null;
  private _padBtn: HTMLButtonElement | null = null;
  private _onKeyDownBound: ((e: KeyboardEvent) => void) | null = null;
  private _onKbRecActivateBound: ((e: Event) => void) | null = null;

  get isKbRecActive(): boolean { return this._kbRec; }

  constructor(compartmentId: string, initialState = appStore.getState(compartmentId)) {
    this._id = compartmentId;
    this.el = document.createElement('div');
    this._updateTexts = this._updateTexts.bind(this);
    try {
      if (!initialState) throw new Error('Compartment state unavailable');
      this.el = this._build(initialState);
      this._setupRenderer();
      this._subscribeStore();
      this.renderer.setState(initialState);
      this.el.classList.toggle('comp--inactive', !initialState.config.isActive);
      audioEngine.createPool(initialState.config);
      this.ready = audioEngine.whenReady(this._id);
      window.addEventListener('i18n-change', this._updateTexts);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this._endResize?.();
    this._unsubscribe?.();
    this._resizeObserver?.disconnect();
    if (this._onKeyDownBound) {
      window.removeEventListener('keydown', this._onKeyDownBound);
      this._onKeyDownBound = null;
    }
    if (this._onKbRecActivateBound) {
      window.removeEventListener('tmx:kb-rec-activate', this._onKbRecActivateBound);
      this._onKbRecActivateBound = null;
    }
    this.renderer?.destroy();
    audioEngine.disposePool(this._id);
    window.removeEventListener('i18n-change', this._updateTexts);
    this.el.remove();
  }

  resize(): void {
    this.renderer.resize();
  }

  // ---- DOM construction ----

  private _build(state: CompartmentState): HTMLElement {
    const el = document.createElement('div');
    el.className = 'compartment-panel';
    el.dataset['id'] = this._id;
    el.style.width = `${state.config.panelWidth}px`;

    // Canvas area
    const canvasWrap = document.createElement('div');
    canvasWrap.className = 'comp-canvas-wrap';

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'comp-canvas';
    canvasWrap.appendChild(this.canvas);

    // Resize handle
    const handle = document.createElement('div');
    handle.className = 'comp-resize-handle';
    handle.title = t('panel.dragTitle');
    this._bindResizeHandle(handle);

    // Sidebar
    this.sidebar = this._buildSidebar(state);

    el.append(canvasWrap, handle, this.sidebar);
    return el;
  }



  private _buildSidebar(state: CompartmentState): HTMLElement {
    const id = this._id;
    const cfg   = state.config;

    const sb = document.createElement('div');
    sb.className = 'comp-sidebar';
    sb.dataset.hint = t('panel.scrollHint');

    // Title / label
    const title = document.createElement('div');
    title.className = 'comp-title';
    title.textContent = cfg.label;
    sb.appendChild(title);

    // Active toggle
    sb.appendChild(this._row(t('panel.active'), 'panel.active', this._toggle('active', cfg.isActive, (v) => {
      appStore.updateConfig(id, { isActive: v });
      this.el.classList.toggle('comp--inactive', !v);
    })));

    // Parallel toggle (join preceding group; disabled on the very first compartment)
    const parallelToggle = this._toggle('parallel', Boolean(cfg.isParallel), (v) => {
      appStore.updateConfig(id, { isParallel: v });
    });
    const parallelRow = this._row(t('panel.parallel'), 'panel.parallel', parallelToggle);
    parallelRow.dataset['parallelRow'] = '1';
    sb.appendChild(parallelRow);
    this._syncParallelControl();

    // BPM slider
    const bpmVal = document.createElement('span');
    bpmVal.className = 'slider-value';
    bpmVal.textContent = String(cfg.bpm);

    const bpmSlider = this._slider('bpm', 30, 400, 1, cfg.bpm, (v) => {
      bpmVal.textContent = String(v);
      appStore.updateConfig(id, { bpm: v });
    });
    sb.appendChild(this._row('BPM', null, bpmSlider, bpmVal));

    // Columns (width) input
    const widthInput = this._numberInput('cols', 1, 64, cfg.width, (v) => {
      if (!appStore.updateConfig(id, { width: v })) widthInput.value = String(appStore.getState(id)!.config.width);
      this.renderer.markDirty();
    });
    sb.appendChild(this._row(t('panel.columns'), 'panel.columns', widthInput));

    // Note range select
    const noteRangeLabels: Record<NoteRange, string> = {
      pentatonic: t('types.pentatonic'),
      diatonic: t('types.diatonic'),
      chromatic: t('types.chromatic'),
    };
    const rangeSelect = this._select('noteRange', noteRangeLabels, cfg.noteRange, (v) => {
      const nextRange = v as NoteRange;
      const patch: Partial<CompartmentConfig> = { noteRange: nextRange };
      if (nextRange !== 'chromatic') patch.fullChromatic = false;
      if (!appStore.updateConfig(id, patch)) {
        rangeSelect.value = appStore.getState(id)!.config.noteRange;
        return;
      }
      this._syncScaleControls();
      this.renderer.markDirty();
    });
    sb.appendChild(this._row(t('panel.scale'), 'panel.scale', rangeSelect));

    // Key / Transpose select (full -12..+12 semitones to match TMX_v5 range)
    const keyLabels: Record<string, string> = {
      '-12': 'C (-12)', '-11': 'C# (-11)', '-10': 'D (-10)', '-9': 'Eb (-9)', '-8': 'E (-8)', '-7': 'F (-7)',
      '-6': 'F# (-6)', '-5': 'G (-5)', '-4': 'Ab (-4)', '-3': 'A (-3)', '-2': 'Bb (-2)', '-1': 'B (-1)',
      '0': 'C (0)', '1': 'C# (+1)', '2': 'D (+2)', '3': 'Eb (+3)', '4': 'E (+4)', '5': 'F (+5)',
      '6': 'F# (+6)', '7': 'G (+7)', '8': 'Ab (+8)', '9': 'A (+9)', '10': 'Bb (+10)', '11': 'B (+11)', '12': 'C (+12)',
    };
    const keySelect = this._select('transpose', keyLabels, String(cfg.transpose ?? 0), (v) => {
      appStore.updateConfig(id, { transpose: Number(v) });
      this.renderer.markDirty();
    });
    sb.appendChild(this._row(t('panel.key'), 'panel.key', keySelect));

    // Octave window (-2..+2) + Full 32-row Chromatic switch
    const octLabels: Record<string, string> = {
      '-2': '-2', '-1': '-1', '0': '0', '1': '+1', '2': '+2',
    };
    const octSelect = this._select('octaveOffset', octLabels, String(cfg.octaveOffset ?? 0), (v) => {
      appStore.updateConfig(id, { octaveOffset: Number(v) });
      this.renderer.markDirty();
    });
    sb.appendChild(this._row(t('panel.octave'), 'panel.octave', octSelect));

    const fullChromToggle = this._toggle('fullChromatic', Boolean(cfg.fullChromatic), (v) => {
      appStore.updateConfig(id, { fullChromatic: v });
      this.renderer.markDirty();
    });
    const fullChromRow = this._row(t('panel.fullChromatic'), 'panel.fullChromatic', fullChromToggle);
    fullChromRow.dataset['fullChromRow'] = '1';
    fullChromRow.title = t('panel.fullChromaticHint');
    sb.appendChild(fullChromRow);
    this._syncScaleControls();

    // Wave type select
    const waveTypeLabels: Record<WaveType, string> = {
      sine: t('types.sine'),
      sawtooth: t('types.sawtooth'),
      square: t('types.square'),
      triangle: t('types.triangle'),
      piano: t('types.piano'),
      musicbox: t('types.musicbox'),
      noise: t('types.noise'),
      drum: t('types.drum'),
    };
    const waveSelect = this._select('waveType', waveTypeLabels, cfg.waveType, (v) => {
      void this._replaceAudio({ waveType: v as WaveType });
    });
    sb.appendChild(this._row(t('panel.wave'), 'panel.wave', waveSelect));

    // FX type select
    const fxTypeLabels: Record<FxType, string> = {
      none: t('types.none'),
      sustain: t('types.sustain'),
      pingpong: t('types.pingpong'),
      chorus: t('types.chorus'),
      phaser: t('types.phaser'),
      tremolo: t('types.tremolo'),
      punch: t('types.punch'),
      drop: t('types.drop'),
      rise: t('types.rise'),
    };
    const fxSelect = this._select('fxType', fxTypeLabels, cfg.fxType, (v) => {
      void this._replaceAudio({ fxType: v as FxType });
    });
    sb.appendChild(this._row(t('panel.fx'), 'panel.fx', fxSelect));



    // Volume slider
    const volVal = document.createElement('span');
    volVal.className = 'slider-value';
    volVal.textContent = `${Math.round(cfg.volume * 100)}%`;

    const volSlider = this._slider('volume', 0, 150, 1, Math.round(cfg.volume * 100), (v) => {
      const vol = v / 100;
      volVal.textContent = `${v}%`;
      appStore.updateConfig(id, { volume: vol });
      audioEngine.setVolume(id, vol);
    });
    sb.appendChild(this._row(t('panel.volume'), 'panel.volume', volSlider, volVal));

    // --- Action buttons ---
    const btnRow = document.createElement('div');
    btnRow.className = 'comp-btn-row';

    const clearBtn  = this._btn(t('panel.clear'), 'btn-ghost', () => appStore.clearGrid(id));
    const dupBtn    = this._btn(t('panel.duplicate'), 'btn-ghost', () => {
      const newId = appStore.duplicateCompartment(id);
      if (!newId) return;
      this.el.dispatchEvent(new CustomEvent('compartment:duplicate', {
        detail: { newId, afterId: id }, bubbles: true,
      }));
    });
    const deleteBtn = this._btn(t('panel.delete'), 'btn-danger', () => {
      this.el.dispatchEvent(new CustomEvent('compartment:remove', {
        detail: { id }, bubbles: true,
      }));
    });
    const addBtn = this._btn(t('panel.add'), 'btn-primary', () => {
      this.el.dispatchEvent(new CustomEvent('compartment:add', {
        detail: { afterId: id }, bubbles: true,
      }));
    });

    btnRow.append(clearBtn, dupBtn, deleteBtn, addBtn);
    sb.appendChild(btnRow);

    // Quick-compose helpers: keyboard step input & 1-5-6-4 harmonic pad
    const composeRow = document.createElement('div');
    composeRow.className = 'comp-btn-row';
    const kbBtn = this._btn(t('panel.kbRec'), 'btn-ghost', () => {
      this._setKbRec(!this._kbRec);
    });
    kbBtn.title = t('panel.kbRecHint');
    this._kbBtn = kbBtn;

    const padBtn = this._btn(t('panel.autoPad'), 'btn-ghost', () => {
      this._fillHarmonicPad();
    });
    padBtn.title = t('panel.autoPadHint');
    this._padBtn = padBtn;
    composeRow.append(kbBtn, padBtn);
    sb.appendChild(composeRow);

    // Status indicator (active compartment in relay)
    const status = document.createElement('div');
    status.className = 'comp-status';
    status.dataset['statusId'] = id;
    sb.appendChild(status);

    return sb;
  }

  // ---- Renderer setup ----

  private _setupRenderer(): void {
    this.renderer = new GridRenderer(this.canvas, {
      onCellToggled: (col, row, value, sharp) => {
        appStore.setCell(this._id, col, row, value, sharp);
      },
      onTestNote: (row, sharp) => {
        const state = appStore.getState(this._id);
        if (state) {
          audioEngine.testNote(this._id, row, state.config.noteRange, {
            transpose: state.config.transpose,
            octaveOffset: state.config.octaveOffset,
            fullChromatic: state.config.fullChromatic,
            sharp,
          });
        }
      },
    });

    // Observe canvas resize
    this._resizeObserver = new ResizeObserver(() => {
      this.renderer.resize();
    });
    this._resizeObserver.observe(this.canvas);
  }

  // ---- Store subscription ----

  private _subscribeStore(): void {
    this._unsubscribe = appStore.subscribe((event) => {
      if (event.type === 'PLAYBACK_COLUMN_CHANGED' && event.compartmentId === this._id) {
        const state = appStore.getState(this._id);
        if (state) {
          this.renderer.setState(state);
        }
      } else if (event.type === 'GRID_CHANGED' && event.compartmentId === this._id) {
        const state = appStore.getState(this._id);
        if (state) this.renderer.setState(state);
      } else if (event.type === 'GRID_CLEARED' && event.compartmentId === this._id) {
        const state = appStore.getState(this._id);
        if (state) this.renderer.setState(state);
      } else if (event.type === 'COMPARTMENT_CONFIG_CHANGED') {
        if (event.compartmentId === this._id) {
          const state = appStore.getState(this._id);
          if (state) {
            this.renderer.setState(state);
            this._syncSidebarLabel(state.config);
            this._syncScaleControls();
          }
        }
        this._syncParallelControl();
      } else if (event.type === 'COMPARTMENT_ADDED' || event.type === 'COMPARTMENT_REMOVED' ||
                 event.type === 'COMPARTMENT_REORDERED' || event.type === 'PROJECT_LOADED') {
        this._syncParallelControl();
        this._syncScaleControls();
      } else if (event.type === 'ACTIVE_GROUP_CHANGED') {
        const isPlaying = event.activeIds.includes(this._id);
        this.el.classList.toggle('comp--playing', isPlaying);
        const statusEl = this.sidebar.querySelector<HTMLElement>(`[data-status-id="${this._id}"]`);
        if (statusEl) statusEl.textContent = isPlaying ? t('panel.playing') : '';
      } else if (event.type === 'RELAY_SWITCHED') {
        const activeIds = appStore.activeCompartmentIds ?? [];
        const isPlaying = activeIds.length ? activeIds.includes(this._id) : event.toId === this._id;
        this.el.classList.toggle('comp--playing', isPlaying);
        const statusEl = this.sidebar.querySelector<HTMLElement>(`[data-status-id="${this._id}"]`);
        if (statusEl) statusEl.textContent = isPlaying ? t('panel.playing') : '';
      } else if (event.type === 'PLAYBACK_STOPPED') {
        this.renderer.markDirty();
        this.el.classList.remove('comp--playing');
        const statusEl = this.sidebar.querySelector<HTMLElement>(`[data-status-id="${this._id}"]`);
        if (statusEl) statusEl.textContent = '';
      }
    });
  }

  private _syncFromStore(): void {
    const state = appStore.getState(this._id);
    if (!state) return;
    this.renderer.setState(state);
    this.el.classList.toggle('comp--inactive', !state.config.isActive);
  }

  private _syncSidebarLabel(cfg: CompartmentConfig): void {
    const title = this.sidebar.querySelector<HTMLElement>('.comp-title');
    if (title) title.textContent = cfg.label;
  }

  private _syncScaleControls(): void {
    if (!this.sidebar) return;
    const state = appStore.getState?.(this._id);
    const isChrom = state?.config.noteRange === 'chromatic';
    const row = this.sidebar.querySelector<HTMLElement>('[data-full-chrom-row="1"]');
    const input = this.sidebar.querySelector<HTMLInputElement>('input[name="fullChromatic"]');
    if (row && input) {
      input.disabled = !isChrom;
      row.classList.toggle('comp-row--disabled', !isChrom);
      if (state) input.checked = Boolean(state.config.fullChromatic) && isChrom;
    }
    const keySelect = this.sidebar.querySelector<HTMLSelectElement>('select[name="transpose"]');
    if (keySelect && state) keySelect.value = String(state.config.transpose ?? 0);
    const octSelect = this.sidebar.querySelector<HTMLSelectElement>('select[name="octaveOffset"]');
    if (octSelect && state) octSelect.value = String(state.config.octaveOffset ?? 0);
  }

  private _setKbRec(active: boolean): void {
    this._kbRec = active;
    if (this._kbBtn) {
      this._kbBtn.classList.toggle('btn-accent-small', active);
      this._kbBtn.classList.toggle('btn-ghost', !active);
      this._kbBtn.textContent = active ? t('panel.kbRecOn') : t('panel.kbRec');
    }
    const state = appStore.getState?.(this._id);
    if (active) {
      this._stepCursor = state ? this._stepCursor % Math.max(1, state.config.width) : 0;
      this.renderer?.setRecColumn(this._stepCursor);
      this._ensureKeyboardListener();
      window.dispatchEvent(new CustomEvent('tmx:kb-rec-activate', { detail: { id: this._id } }));
    } else {
      this.renderer?.setRecColumn(null);
    }
  }

  private _ensureKeyboardListener(): void {
    if (!this._onKbRecActivateBound) {
      this._onKbRecActivateBound = (e: Event) => {
        const otherId = (e as CustomEvent<{ id: string }>).detail?.id;
        if (otherId && otherId !== this._id && this._kbRec) {
          this._setKbRec(false);
        }
      };
      window.addEventListener('tmx:kb-rec-activate', this._onKbRecActivateBound);
    }
    if (this._onKeyDownBound) return;
    const KEY_TO_STEP = ['z', 'x', 'c', 'v', 'b', 'n', 'm', 'a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'];
    this._onKeyDownBound = (e: KeyboardEvent) => {
      if (!this._kbRec || this._destroyed) return;
      if (document.querySelector?.('dialog[open]')) return;
      const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
      const state = appStore.getState(this._id);
      if (!state) return;
      const k = e.key.toLowerCase();
      if (k === 'escape') {
        e.preventDefault();
        this._setKbRec(false);
        return;
      }
      if (k === ' ') {
        e.preventDefault();
        this._stepCursor = (this._stepCursor + 1) % state.config.width;
        this.renderer?.setRecColumn(this._stepCursor);
        return;
      }
      if (k === 'backspace') {
        e.preventDefault();
        this._stepCursor = (this._stepCursor - 1 + state.config.width) % state.config.width;
        for (let r = 0; r < state.grid[this._stepCursor].length; r++) {
          if (state.grid[this._stepCursor][r]) appStore.setCell(this._id, this._stepCursor, r, false);
        }
        this.renderer?.setRecColumn(this._stepCursor);
        return;
      }
      const idx = KEY_TO_STEP.indexOf(k);
      if (idx === -1) return;
      e.preventDefault();
      const rows = state.grid[0]?.length ?? 16;
      const row = Math.max(0, Math.min(rows - 1, rows - 1 - idx));
      const col = this._stepCursor % state.config.width;
      const sharp = e.shiftKey;
      appStore.setCell(this._id, col, row, true, sharp);
      audioEngine.testNote(this._id, row, state.config.noteRange, {
        transpose: state.config.transpose,
        octaveOffset: state.config.octaveOffset,
        fullChromatic: state.config.fullChromatic,
        sharp,
      });
      this._stepCursor = (col + 1) % state.config.width;
      this.renderer?.setRecColumn(this._stepCursor);
    };
    window.addEventListener('keydown', this._onKeyDownBound);
  }

  private _fillHarmonicPad(): void {
    const state = appStore.getState(this._id);
    if (!state) return;
    const w = state.config.width;
    const rows = state.grid[0]?.length ?? 16;
    const scaleNotes = getScaleNotes(state.config.noteRange, {
      transpose: state.config.transpose,
      octaveOffset: state.config.octaveOffset,
      fullChromatic: state.config.fullChromatic,
    });
    const pcMap: Record<string, number> = { C: 0, 'C#': 1, D: 2, 'D#': 3, E: 4, F: 5, 'F#': 6, G: 7, 'G#': 8, A: 9, 'A#': 10, B: 11 };
    const parseMidi = (note: string): number => {
      const m = note.match(/^([A-G]#?)(-?\d+)$/);
      return m ? (parseInt(m[2], 10) + 1) * 12 + (pcMap[m[1]] ?? 0) : 60;
    };
    // I - V - vi - IV in diatonic/chromatic; I - V - vi - ii in pentatonic (avoids missing IV repeating I)
    const prog = state.config.noteRange === 'pentatonic' ? [0, 7, 9, 2] : [0, 7, 9, 5];
    const rootMidi = scaleNotes.length > 0 ? parseMidi(scaleNotes[rows - 1]) : 60;
    const barLen = Math.max(1, Math.floor(w / 4));
    for (let b = 0; b < 4; b++) {
      const col = b * barLen;
      if (col >= w) break;
      const targetPc = (rootMidi + prog[b]) % 12;
      let chosenRow = -1;
      for (let r = rows - 1; r >= 0; r--) {
        const name = scaleNotes[r].replace(/-?\d+$/, '');
        if (pcMap[name] === targetPc) {
          chosenRow = r;
          break;
        }
      }
      if (chosenRow === -1) {
        // Fallback to nearest pitch class in bottom octave if exact degree is unavailable
        let bestDist = Infinity;
        chosenRow = rows - 1;
        for (let r = rows - 1; r >= 0; r--) {
          const name = scaleNotes[r].replace(/-?\d+$/, '');
          const pc = pcMap[name] ?? 0;
          const dist = Math.min((pc - targetPc + 12) % 12, (targetPc - pc + 12) % 12);
          if (dist < bestDist) {
            bestDist = dist;
            chosenRow = r;
          }
        }
      }
      appStore.setCell(this._id, col, chosenRow, true, false);
    }
  }

  private _syncParallelControl(): void {
    if (!this.sidebar) return;
    const row = this.sidebar.querySelector<HTMLElement>('[data-parallel-row="1"]');
    const input = this.sidebar.querySelector<HTMLInputElement>('input[name="parallel"]');
    if (!row || !input) return;
    const all = appStore.getAll?.() ?? [];
    const isFirst = all[0]?.config.id === this._id;
    input.disabled = isFirst;
    row.classList.toggle('comp-row--disabled', isFirst);
    row.title = isFirst ? t('panel.parallelFirstHint') : t('panel.parallelHint');
    if (!isFirst) {
      const state = appStore.getState?.(this._id);
      if (state) input.checked = Boolean(state.config.isParallel);
    }
  }

  private async _replaceAudio(patch: Partial<CompartmentConfig>): Promise<void> {
    const state = appStore.getState(this._id);
    if (!state || this._destroyed) return;
    const controls = this.sidebar.querySelectorAll<HTMLSelectElement>('select[name="waveType"], select[name="fxType"]');
    controls.forEach(control => { control.disabled = true; });
    let status = this.sidebar.querySelector<HTMLElement>('.audio-load-status');
    if (!status) {
      status = document.createElement('div');
      status.className = 'audio-load-status';
      status.setAttribute('role', 'status');
      this.sidebar.appendChild(status);
    }
    status.textContent = t('panel.audioLoading');
    try {
      await audioEngine.replacePool({ ...state.config, ...patch });
      if (this._destroyed || !appStore.getState(this._id)) return;
      appStore.updateConfig(this._id, patch);
      audioEngine.setVolume(this._id, appStore.getState(this._id)!.config.volume);
      status.textContent = '';
    } catch (error) {
      if (!this._destroyed) {
        console.warn('Audio replacement failed; previous sound retained:', error);
        status.textContent = t('panel.audioLoadFailed');
      }
    } finally {
      if (!this._destroyed) {
        const config = appStore.getState(this._id)?.config;
        controls.forEach(control => {
          control.disabled = false;
          if (config) control.value = config[control.name as 'waveType' | 'fxType'];
        });
      }
    }
  }

  // ---- Resize handle ----

  private _bindResizeHandle(handle: HTMLElement): void {
    let startX = 0;
    let startWidth = 0;

    const onMove = (e: PointerEvent) => {
      if (!this._resizing) return;
      const delta = e.clientX - startX;
      const newW = Math.min(PROJECT_LIMITS.maxPanelWidth, Math.max(MIN_PANEL_WIDTH, startWidth + delta));
      this.el.style.width = `${newW}px`;
      appStore.updateConfig(this._id, { panelWidth: newW });
      this.renderer.resize();
    };

    let pointerId: number | null = null;
    const onUp = () => {
      this._resizing = false;
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup',   onUp);
      document.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      if (pointerId !== null && handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      pointerId = null;
    };
    this._endResize = onUp;
    handle.addEventListener('lostpointercapture', onUp);

    handle.addEventListener('pointerdown', (e) => {
      onUp();
      pointerId = e.pointerId;
      this._resizing = true;
      startX = e.clientX;
      startWidth = this.el.offsetWidth;
      handle.setPointerCapture(e.pointerId);
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup',   onUp);
      document.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
      e.preventDefault();
    });

    // Touch-action: none so browser doesn't intercept the drag
    handle.style.touchAction = 'none';
  }

  // ---- Widget helpers ----

  private _row(label: string, i18nKey: string | null, ...controls: HTMLElement[]): HTMLElement {
    const r = document.createElement('div');
    r.className = 'comp-row';
    const l = document.createElement('span');
    l.className = 'comp-label';
    l.textContent = label;
    if (i18nKey) l.dataset.i18nPanel = i18nKey;
    r.append(l, ...controls);
    return r;
  }

  private _updateTexts(): void {
    if (this.sidebar) {
      this.sidebar.dataset.hint = t('panel.scrollHint');
    }

    const handle = this.el.querySelector('.comp-resize-handle') as HTMLElement;
    if (handle) handle.title = t('panel.dragTitle');

    const els = this.sidebar.querySelectorAll<HTMLElement>('[data-i18n-panel]');
    els.forEach((el) => {
      if (el.dataset.i18nPanel) {
        el.textContent = t(el.dataset.i18nPanel);
      }
    });

    const clearBtn = this.el.querySelector('.comp-btn-row .btn-ghost:nth-child(1)');
    if (clearBtn) clearBtn.textContent = t('panel.clear');
    const dupBtn = this.el.querySelector('.comp-btn-row .btn-ghost:nth-child(2)');
    if (dupBtn) dupBtn.textContent = t('panel.duplicate');
    const deleteBtn = this.el.querySelector('.comp-btn-row .btn-danger');
    if (deleteBtn) deleteBtn.textContent = t('panel.delete');
    const addBtn = this.el.querySelector('.comp-btn-row .btn-primary');
    if (addBtn) addBtn.textContent = t('panel.add');

    if (this._kbBtn) {
      this._kbBtn.textContent = this._kbRec ? t('panel.kbRecOn') : t('panel.kbRec');
      this._kbBtn.title = t('panel.kbRecHint');
    }
    if (this._padBtn) {
      this._padBtn.textContent = t('panel.autoPad');
      this._padBtn.title = t('panel.autoPadHint');
    }
    const fullChromRow = this.sidebar?.querySelector<HTMLElement>('[data-full-chrom-row="1"]');
    if (fullChromRow) fullChromRow.title = t('panel.fullChromaticHint');

    const statusEl = this.el.querySelector('.comp-status') as HTMLElement;
    if (statusEl && statusEl.textContent) {
      statusEl.textContent = t('panel.playing');
    }
    this._syncParallelControl();

    const noteSelect = this.el.querySelector('select[name="noteRange"]') as HTMLSelectElement;
    if (noteSelect) {
      Array.from(noteSelect.options).forEach(opt => {
        opt.textContent = t('types.' + opt.value);
      });
    }
    const waveSelect = this.el.querySelector('select[name="waveType"]') as HTMLSelectElement;
    if (waveSelect) {
      Array.from(waveSelect.options).forEach(opt => {
        opt.textContent = t('types.' + opt.value);
      });
    }
    const fxSelect = this.el.querySelector('select[name="fxType"]') as HTMLSelectElement;
    if (fxSelect) {
      Array.from(fxSelect.options).forEach(opt => {
        opt.textContent = t('types.' + opt.value);
      });
    }
  }

  private _toggle(name: string, value: boolean, onChange: (v: boolean) => void): HTMLElement {
    const label = document.createElement('label');
    label.className = 'toggle';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.name = name;
    input.checked = value;
    input.addEventListener('change', () => onChange(input.checked));
    const span = document.createElement('span');
    span.className = 'toggle-track';
    label.append(input, span);
    return label;
  }

  private _slider(name: string, min: number, max: number, step: number, value: number, onInput: (v: number) => void, onChange?: (v: number) => void): HTMLInputElement {
    const input = document.createElement('input');
    input.type = 'range';
    input.className = 'comp-slider';
    input.name = name;
    input.min  = String(min);
    input.max  = String(max);
    input.step = String(step);
    input.value = String(value);
    input.addEventListener('input', () => onInput(Number(input.value)));
    if (onChange) {
      input.addEventListener('change', () => onChange(Number(input.value)));
    }
    return input;
  }

  private _numberInput(name: string, min: number, max: number, value: number, onChange: (v: number) => void): HTMLInputElement {
    const input = document.createElement('input');
    input.type  = 'number';
    input.className = 'comp-number';
    input.name  = name;
    input.min   = String(min);
    input.max   = String(max);
    input.value = String(value);
    input.addEventListener('change', () => {
      const v = Math.max(min, Math.min(max, parseInt(input.value, 10) || value));
      input.value = String(v);
      onChange(v);
    });
    return input;
  }

  private _select<T extends string>(
    name: string,
    options: Record<T, string>,
    value: T,
    onChange: (v: string) => void,
  ): HTMLSelectElement {
    const sel = document.createElement('select');
    sel.className = 'comp-select';
    sel.name = name;
    for (const [k, label] of Object.entries(options) as [string, string][]) {
      const opt = document.createElement('option');
      opt.value = k;
      opt.textContent = label;
      if (k === value) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', () => onChange(sel.value));
    return sel;
  }

  private _btn(label: string, className: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.className = `comp-btn ${className}`;
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  }
}
