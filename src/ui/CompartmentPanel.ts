/**
 * CompartmentPanel — UI component for a single compartment.
 * Equivalent to C# GridComboPanel + GridGroup control panel.
 *
 * Layout:  [canvas grid] | [drag handle] | [control sidebar]
 */

import { appStore } from '../core/AppStore';
import { audioEngine } from '../audio/AudioEngine';
import { GridRenderer } from '../renderer/GridRenderer';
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
      if (!appStore.updateConfig(id, { noteRange: v as NoteRange })) {
        rangeSelect.value = appStore.getState(id)!.config.noteRange;
        return;
      }
      this.renderer.markDirty();
    });
    sb.appendChild(this._row(t('panel.scale'), 'panel.scale', rangeSelect));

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
      onCellToggled: (col, row, value) => {
        appStore.setCell(this._id, col, row, value);
      },
      onTestNote: (row) => {
        const state = appStore.getState(this._id);
        if (state) audioEngine.testNote(this._id, row, state.config.noteRange);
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
          }
        }
        this._syncParallelControl();
      } else if (event.type === 'COMPARTMENT_ADDED' || event.type === 'COMPARTMENT_REMOVED' ||
                 event.type === 'COMPARTMENT_REORDERED' || event.type === 'PROJECT_LOADED') {
        this._syncParallelControl();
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
