/**
 * App — root component. Orchestrates layout and component lifecycle.
 *
 * Layout:
 *   [Toolbar]
 *   [Compartments scroll area (horizontal)]
 *   [Spectrum visualizer (collapsible)]
 */

import { appStore } from '../core/AppStore';
import { playbackController } from '../core/PlaybackController';
import { ProjectSerializer } from '../codec/ProjectSerializer';
import { t, getLang } from '../core/i18n';
import { Toolbar } from './Toolbar';
import { CompartmentPanel } from './CompartmentPanel';
import { SpectrumVisualizer } from '../renderer/SpectrumVisualizer';

import { ProjectId3 } from '../export/ProjectId3';
import { EXPORT_LIMITS } from '../export/ExportLimits';
import { buildSunoReferenceSpec, exportSunoReferenceWav } from '../export/SunoExporter';
import { compileProjectToTmxStream } from '../stream/TmxStream';
import { compileAnimaleseToTmxStream, type AnimaleseVoicePreset } from '../stream/Animalese';
import { StreamMixer } from '../stream/StreamMixer';
import { loadBrowserSampleBank } from '../stream/SampleBank';
import { encodeWav } from '../export/WavEncoder';
import * as Tone from 'tone';
import { AppConfig } from '../main_config';
import { PROJECT_LIMITS } from '../core/ProjectLimits';
import { FilePickerGuard } from './FilePickerGuard';
import { assetUrl } from '../core/assets';
import { enhanceProjectCodes, parseShowcaseIndex, showcaseAudioUrl } from './ContentSafety';

export class App {
  private toolbar: Toolbar;
  private panels = new Map<string, CompartmentPanel>();
  private compartmentsEl!: HTMLElement;
  private visualizer!: SpectrumVisualizer;
  private _storeUnsub!: () => void;
  private _audioPlayer = new Audio();
  private _currentPlayingSrc: string | null = null;
  private _currentPlayingBtn: HTMLElement | null = null;
  private _isInitialLoad = true;
  private _hasShownNewCompHint = false;
  private _loadingProject = false;
  private _destroyed = false;
  private _lifetime = new AbortController();
  private _cleanups: (() => void)[] = [];
  private _transients = new Set<HTMLElement>();
  private _picker = new FilePickerGuard();
  private _importingFile = false;
  private _syncedCodec = '';
  private _codecRaf: number | null = null;
  private _toastRegion: HTMLElement | null = null;
  private _toastLive: HTMLElement | null = null;
  private _toastSeq = 0;
  onProjectCommitted: (() => void) | null = null;

  constructor(private root: HTMLElement) {
    this.toolbar = new Toolbar();
    this._buildLayout();
    this._initCompartments();
    this._bindGlobalEvents();
    this._subscribeStore();
  }

  get isNativeDialogOpen(): boolean { return this._picker.active || this._importingFile; }

  getCodecDraft(): string | null {
    const text = this.root.querySelector<HTMLTextAreaElement>('#codec-textarea')?.value;
    return text !== undefined && text !== this._syncedCodec ? text : null;
  }

  restoreCodecDraft(draft: string): void {
    const text = this.root.querySelector<HTMLTextAreaElement>('#codec-textarea');
    if (text) text.value = draft;
  }

  showRecoveryWarning(reason: 'storage' | 'audio' | 'restore'): void {
    this._showToast(t(`app.recovery_${reason}`));
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this._lifetime.abort();
    if (this._codecRaf !== null) cancelAnimationFrame(this._codecRaf);
    this._picker.end();
    playbackController.stop();
    this._storeUnsub?.();
    window.removeEventListener('i18n-change', this._updateTexts);
    for (const cleanup of this._cleanups) {
      try { cleanup(); } catch (error) { console.warn('App cleanup failed:', error); }
    }
    this._cleanups = [];
    for (const element of this._transients) element.remove();
    this._transients.clear();
    for (const panel of this.panels.values()) panel.destroy();
    this.panels.clear();
    this.visualizer.destroy();
    this.toolbar.destroy();
    this._audioPlayer.pause();
    this._audioPlayer.removeAttribute('src');
    this._audioPlayer.load();
    this.onProjectCommitted = null;
    this.root.replaceChildren();
  }

  /** All external project inputs stage resources before replacing the current project. */
  async loadProject(raw: string, successMessage: string | null = t('app.codecApplySuccess')): Promise<boolean> {
    if (this._destroyed) return false;
    if (this._loadingProject) {
      this._showToast(t('app.projectLoadBusy'));
      return false;
    }
    if (raw.startsWith('TMX_s1|')) {
      this._showToast(t('app.streamReadonlyHint'));
      return false;
    }
    const states = ProjectSerializer.deserialize(raw);
    if (!states) {
      this._showToast(t('app.codecInvalid'));
      return false;
    }

    this._loadingProject = true;
    const prepared = new Map<string, CompartmentPanel>();
    let committed = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const signal = this._lifetime?.signal;
    let onAbort: (() => void) | undefined;
    try {
      for (const state of states) {
        const panel = new CompartmentPanel(state.config.id, state);
        prepared.set(state.config.id, panel);
        this._bindPanelEvents(panel);
      }
      await Promise.race([
        Promise.all([...prepared.values()].map(panel => panel.ready)),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Project resource loading timed out')), PROJECT_LIMITS.loadTimeoutMs);
          onAbort = () => reject(new Error('App disposed'));
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      if (this._destroyed) throw new Error('App disposed');

      const previousPanels = this.panels;
      const previousStates = [...appStore.getAll()];
      const previousDraft = this.getCodecDraft();
      playbackController.stop();
      try {
        this.compartmentsEl.replaceChildren(...[...prepared.values()].map(panel => panel.el));
        this.panels = prepared;
        appStore.loadProject(states);
        this._syncCodecTextarea(true);
        for (const panel of prepared.values()) panel.el.classList.add('comp--visible');
      } catch (error) {
        this.panels = previousPanels;
        this.compartmentsEl.replaceChildren(...[...previousPanels.values()].map(panel => panel.el));
        appStore.loadProject(previousStates);
        if (previousDraft !== null) this.restoreCodecDraft(previousDraft);
        throw error;
      }
      committed = true;
      for (const panel of previousPanels.values()) {
        try { panel.destroy(); } catch (error) { console.error('Old panel cleanup failed:', error); }
      }
      try { this.onProjectCommitted?.(); } catch (error) { console.warn('Project commit notification failed:', error); }
      if (successMessage) this._showToast(successMessage);
      return true;
    } catch (error) {
      console.error('Project loading failed; previous project retained:', error);
      this._showToast(t('app.projectLoadFailed'));
      return false;
    } finally {
      clearTimeout(timeout);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      if (!committed) {
        for (const panel of prepared.values()) {
          try { panel.destroy(); } catch (error) { console.error('Staged panel cleanup failed:', error); }
        }
      }
      this._loadingProject = false;
    }
  }

  // ---- Layout ----

  private _buildLayout(): void {
    this.root.innerHTML = '';

    this.root.appendChild(this.toolbar.el);

    // Compartments area
    // Wrapper for relative positioning of the pin button
    const wrapWrapper = document.createElement('div');
    wrapWrapper.style.position = 'relative';
    wrapWrapper.style.width = '100%';
    this.root.appendChild(wrapWrapper);

    const wrap = document.createElement('div');
    wrap.className = 'compartments-area';
    wrap.id = 'compartments-area';
    this.compartmentsEl = wrap;
    wrapWrapper.appendChild(wrap);

    // Pin Button
    const pinBtn = document.createElement('button');
    pinBtn.className = 'btn-pin active';
    pinBtn.id = 'btn-pin-scroll';
    pinBtn.title = t('app.pinScrollTitle');
    pinBtn.textContent = '📌';
    let isPinned = true;
    pinBtn.addEventListener('click', () => {
      isPinned = !isPinned;
      pinBtn.classList.toggle('active', isPinned);
      pinBtn.style.opacity = isPinned ? '1' : '0.5';
    });
    wrapWrapper.appendChild(pinBtn);

    const compartmentsResizer = document.createElement('div');
    compartmentsResizer.className = 'custom-resizer';
    wrapWrapper.appendChild(compartmentsResizer);
    this._bindResizer(compartmentsResizer, wrap);

    this._updateTexts = this._updateTexts.bind(this);
    window.addEventListener('i18n-change', this._updateTexts);

    // Blur codec textarea when interacting with grid/compartments so live sync is never stuck on stale focus
    wrap.addEventListener('pointerdown', () => {
      const active = document.activeElement as HTMLElement | null;
      if (active && active.id === 'codec-textarea') active.blur();
    });

    // Map vertical mouse wheel to horizontal scrolling ONLY if pinned AND hovering grid
    this.compartmentsEl.addEventListener('wheel', (e: WheelEvent) => {
      if (isPinned && e.deltaY !== 0 && this.compartmentsEl.scrollWidth > this.compartmentsEl.clientWidth) {
        e.preventDefault();
        this.compartmentsEl.scrollLeft += e.deltaY;
      }
    }, { passive: false });

    // Touch swipe → horizontal scroll (mobile): one-finger swipe left/right
    let _touchStartX = 0;
    let _touchScrollLeft = 0;
    this.compartmentsEl.addEventListener('touchstart', (e: TouchEvent) => {
      _touchStartX = e.touches[0].clientX;
      _touchScrollLeft = this.compartmentsEl.scrollLeft;
    }, { passive: true });
    this.compartmentsEl.addEventListener('touchmove', (e: TouchEvent) => {
      const dx = _touchStartX - e.touches[0].clientX;
      this.compartmentsEl.scrollLeft = _touchScrollLeft + dx;
    }, { passive: true });

    // Bottom Panel
    const bottomPanel = document.createElement('div');
    bottomPanel.className = 'bottom-panel';
    this.root.appendChild(bottomPanel);

    // Codec data display/editor section
    const codecSection = document.createElement('section');
    codecSection.className = 'codec-section'; // default open
    codecSection.innerHTML = `
      <div class="codec-header">
        <div style="display:flex; align-items:center;">
          <span class="status-dot"></span>
          <span class="codec-title">${t('app.codecTitle')}</span>
        </div>
        <div class="codec-actions">
          <button class="codec-btn btn-ghost" id="btn-reset-codec">${t('app.codecReset')}</button>
          <button class="codec-btn btn-ghost" id="btn-copy-codec" title="${t('app.saveTitle')}">${t('app.codecCopy')}</button>
          <button class="codec-btn btn-ghost" id="btn-copy-stream" title="${t('app.codecCopyStreamTitle')}">${t('app.codecCopyStream')}</button>
          <button class="codec-btn btn-ghost" id="btn-suno-ref" title="${t('app.sunoStudioTitle')}">${t('app.sunoStudio')}</button>
          <button class="codec-btn btn-ghost" id="btn-paste-codec" title="${t('app.loadTitle')}">${t('app.codecPaste')}</button>
          <button class="codec-btn btn-ghost" id="btn-load-mp3">${t('app.codecLoadMp3')}</button>
          <input type="file" id="input-load-mp3" accept=".mp3" style="display:none">
          <button class="codec-btn btn-accent-small" id="btn-apply-codec" title="${t('app.loadTitle')}">${t('app.codecApply')}</button>
        </div>
      </div>
      <div class="codec-body">
        <textarea class="codec-textarea" id="codec-textarea" placeholder="${t('app.codecPlaceholder')}" spellcheck="false"></textarea>
        <div class="custom-resizer" id="codec-resizer"></div>
      </div>
    `;
    bottomPanel.appendChild(codecSection);

    const codecResizer = codecSection.querySelector('#codec-resizer') as HTMLElement;
    const codecTextarea = codecSection.querySelector('#codec-textarea') as HTMLElement;
    if (codecResizer && codecTextarea) {
      this._bindResizer(codecResizer, codecTextarea);
    }

    // Toggle codec
    codecSection.querySelector('.codec-header')?.addEventListener('click', (e) => {
      // Don't toggle if clicking on action buttons
      if ((e.target as HTMLElement).closest('.codec-btn')) return;
      codecSection.classList.toggle('codec-section--collapsed');
    });

    // Bind codec actions
    codecSection.querySelector('#btn-reset-codec')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (confirm(t('app.codecResetConfirm'))) {
        void this.loadProject(ProjectSerializer.serialize(appStore.createDefaultProject()), t('app.codecReset') + ' ✓');
      }
    });

    codecSection.querySelector('#btn-copy-codec')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const textarea = this.root.querySelector<HTMLTextAreaElement>('#codec-textarea');
      if (!textarea) return;
      this._syncCodecTextarea();
      try {
        await navigator.clipboard.writeText(textarea.value);
        this._showToast(t('app.codecCopySuccess'));
      } catch {
        textarea.select();
        this._showToast(t('app.codecCopyFailed'));
      }
    });

    codecSection.querySelector('#btn-copy-stream')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const states = appStore.getAll();
      const hexStr = ProjectSerializer.serialize(states);
      const compiled = compileProjectToTmxStream(states, { loop: true });
      try {
        await navigator.clipboard.writeText(compiled.streamCode);
        this._showToast(
          t('app.codecStreamCopied')
            .replace('{streamBytes}', String(compiled.bytes.byteLength))
            .replace('{hexBytes}', String(hexStr.length)),
        );
      } catch {
        this._showToast(t('app.codecCopyFailed'));
      }
    });

    codecSection.querySelector('#btn-suno-ref')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this._showSunoAndStreamModal();
    });

    codecSection.querySelector('#btn-paste-codec')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const textarea = this.root.querySelector<HTMLTextAreaElement>('#codec-textarea');
      if (!textarea) return;
      try {
        const text = await navigator.clipboard.readText();
        const raw = text.trim();
        const states = ProjectSerializer.deserialize(raw);
        if (!states || states.length === 0) {
          this._showToast(t('app.codecPasteInvalid'));
          return;
        }
        textarea.value = raw;
        this._showToast(t('app.codecPasteSuccess'));
      } catch {
        this._showToast(t('app.codecPasteFailed'));
      }
    });

    const fileInput = codecSection.querySelector('#input-load-mp3') as HTMLInputElement;
    codecSection.querySelector('#btn-load-mp3')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this._picker.begin(fileInput);
      try { fileInput.click(); } catch (error) { this._picker.end(); throw error; }
    });

    fileInput?.addEventListener('change', async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      this._importingFile = true;
      try {
        const slice = file.slice(0, EXPORT_LIMITS.maxId3Bytes);
        const buffer = await slice.arrayBuffer();
        const code = ProjectId3.read(buffer);
        if (code) {
          await this.loadProject(code);
        } else {
          this._showToast(t('app.mp3StateUnavailable'));
        }
      } catch (err) {
        console.error('Error reading MP3:', err);
        this._showToast(t('app.projectLoadFailed'));
      } finally {
        this._importingFile = false;
        this._picker.end();
        fileInput.value = ''; // reset
      }
    });

    codecSection.querySelector('#btn-apply-codec')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const textarea = this.root.querySelector<HTMLTextAreaElement>('#codec-textarea');
      if (!textarea) return;
      const raw = textarea.value.trim();
      void this.loadProject(raw);
    });

    // Initial sync of codec textarea
    this._syncCodecTextarea(true);

    // Description section
    const descSection = document.createElement('section');
    descSection.className = 'desc-section'; // default open
    descSection.innerHTML = `
      <div class="desc-header">
        <div style="display:flex; align-items:center;">
          <span class="status-dot"></span>
          <span class="desc-title">${t('app.descTitle')}</span>
        </div>
      </div>
      <div class="desc-body"></div>
    `;
    bottomPanel.appendChild(descSection);

    // Load description from file
    this._loadDescription();

    // Toggle description
    descSection.querySelector('.desc-header')?.addEventListener('click', () => {
      descSection.classList.toggle('desc-section--collapsed');
    });

    // Spectrum section
    const specSection = document.createElement('section');
    specSection.className = 'spectrum-section spectrum-section--collapsed'; // default closed

    const specHeader = document.createElement('div');
    specHeader.className = 'spectrum-header';
    specHeader.innerHTML = `
      <div style="display:flex; align-items:center;">
        <span class="status-dot"></span>
        <span class="spectrum-title">${t('app.spectrumTitle')}</span>
      </div>
    `;

    const specCanvas = document.createElement('canvas');
    specCanvas.className = 'spectrum-canvas';
    specCanvas.id = 'spectrum-canvas';

    specSection.append(specHeader, specCanvas);
    bottomPanel.appendChild(specSection);

    // Toggle spectrum
    specHeader.addEventListener('click', () => {
      specSection.classList.toggle('spectrum-section--collapsed');
      if (appStore.isPlaying && !specSection.classList.contains('spectrum-section--collapsed')) {
        this._tryConnectVisualizer();
        if (this._visualizerConnected) this.visualizer.start();
      } else this.visualizer.stop();
    });

    // Visualizer
    this.visualizer = new SpectrumVisualizer(specCanvas);

    // 网页版展示作品试听；桌面版不创建试听区或请求音乐索引。
    if (AppConfig.enableShowcase) {
      this._initShowcase(bottomPanel);
    }

    // Waline section (conditional)
    if (AppConfig.enableComments) {
      const walineSection = document.createElement('section');
      walineSection.className = 'waline-section';
      walineSection.innerHTML = `
        <div class="waline-header">
          <div style="display:flex; align-items:center;">
            <span class="status-dot"></span>
            <span class="waline-title">${t('app.walineTitle')}</span>
          </div>
        </div>
        <div class="waline-body">
          <div id="waline" style="padding: 16px; background: var(--bg-base); min-height: 200px;"></div>
        </div>
      `;
      bottomPanel.appendChild(walineSection);

      // Toggle waline
      walineSection.querySelector('.waline-header')?.addEventListener('click', (e) => {
        walineSection.classList.toggle('waline-section--collapsed');

        if (!walineSection.classList.contains('waline-section--collapsed')) {
          setTimeout(() => {
            walineSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 150);
        }
      });

      // Lazy load Waline via IntersectionObserver
      const walineEl = walineSection.querySelector('#waline') as HTMLElement;
      if (walineEl) {
        const observer = new IntersectionObserver(async (entries, obs) => {
          if (!this._destroyed && entries[0]?.isIntersecting) {
            obs.disconnect(); // Only init once
            try {
              const [{ init: initWaline }] = await Promise.all([import('@waline/client'), import('@waline/client/waline.css')]);
              if (this._destroyed) return;
              const waline = initWaline({
                el: '#waline',
                serverURL: AppConfig.walineServerURL,
                dark: true,
                search: false,
                imageUploader: false,
              });
              this._cleanups.push(() => waline?.destroy());
              this._initWalineObserver();
            } catch (e) {
              console.error('Failed to initialize Waline:', e);
              walineEl.innerHTML = `<div style="text-align:center; padding: 20px; color: var(--text-muted);">
                💬 评论区暂时无法加载 (Comments currently unavailable)<br/>
                <span style="font-size: 11px;">网络连接问题或服务器维护中</span>
              </div>`;
            }
          }
        }, { rootMargin: '200px' }); // Trigger when within 200px of viewport

        observer.observe(walineEl);
        this._cleanups.push(() => observer.disconnect());
      }
    }

    // Persistent accessible notification region + ARIA live fallback
    const toastRegion = document.createElement('div');
    toastRegion.className = 'toast-region';
    toastRegion.setAttribute('role', 'region');
    toastRegion.setAttribute('aria-label', t('app.notificationsLabel'));
    const liveEl = document.createElement('div');
    liveEl.className = 'sr-only';
    liveEl.setAttribute('aria-live', 'polite');
    liveEl.setAttribute('aria-atomic', 'true');
    toastRegion.appendChild(liveEl);
    this.root.appendChild(toastRegion);
    this._toastRegion = toastRegion;
    this._toastLive = liveEl;

    // Show global mobile pull-up hint
    if (window.innerWidth <= 640) {
      this._showMobileHint(t('panel.scrollHint'), 5500);
    }
  }

  private _showMobileHint(msg: string, duration: number = 4000): void {
    const hint = document.createElement('div');
    hint.className = 'mobile-scroll-hint';
    hint.textContent = msg;
    document.body.appendChild(hint);
    const remove = this._ownTransient(hint);
    setTimeout(remove, duration);
  }

  private _bindResizer(resizer: HTMLElement, target: HTMLElement) {
    let startY = 0;
    let startHeight = 0;

    const onMouseMove = (e: MouseEvent) => {
      const dy = e.clientY - startY;
      target.style.height = `${Math.max(50, startHeight + dy)}px`;
    };

    const onMouseUp = () => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      resizer.classList.remove('active');
    };
    this._cleanups.push(onMouseUp);
    window.addEventListener('blur', onMouseUp, { signal: this._lifetime.signal });

    resizer.addEventListener('mousedown', (e: MouseEvent) => {
      e.preventDefault();
      startY = e.clientY;
      startHeight = target.getBoundingClientRect().height;
      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
      resizer.classList.add('active');
    });
  }

  private _initWalineObserver(): void {
    const target = this.root.querySelector('#waline');
    if (!target) return;

    const enhance = () => target.querySelectorAll('.wl-content').forEach(content => enhanceProjectCodes(content, t('app.commentLoadCode')));
    const observer = new MutationObserver(enhance);

    observer.observe(target, { childList: true, subtree: true, characterData: true });
    enhance();
    this._cleanups.push(() => observer.disconnect());

    // Handle clicks on dynamically added buttons
    target.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('.btn-play-code');
      if (!btn) return;
      const code = btn.getAttribute('data-code');
      if (code) {
        this._showConfirmModal(code, () => {
          void this.loadProject(code);
        });
      }
    });
  }

  private _attachLightDismissFallback(dialog: HTMLDialogElement): void {
    if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) return;
    const outside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
    dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e)) dialog.close(); });
  }

  private _openModalDialog(dialog: HTMLDialogElement): void {
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }

  private _showConfirmModal(code: string, onConfirm: () => void) {
    const dialog = document.createElement('dialog');
    const remove = this._ownTransient(dialog);
    dialog.className = 'tmx-dialog';
    dialog.setAttribute('closedby', 'any');
    dialog.setAttribute('aria-labelledby', 'tmx-confirm-title');
    dialog.innerHTML = `
      <div class="tmx-modal">
        <h1 id="tmx-confirm-title" class="dialog-title">${t('app.confirmLoadTitle')}</h1>
        <p class="dialog-desc">${t('app.confirmLoadMessage')}</p>
        <textarea readonly class="codec-textarea dialog-code-preview"></textarea>
        <form method="dialog" class="dialog-actions">
          <button type="submit" value="cancel" class="btn-ghost dialog-btn-cancel" id="btn-cancel" autofocus>${t('app.cancel')}</button>
          <button type="submit" value="confirm" class="btn-accent-small dialog-btn-confirm" id="btn-confirm">${t('app.confirmLoadBtn')}</button>
        </form>
      </div>
    `;
    dialog.querySelector('textarea')!.value = code;
    document.body.appendChild(dialog);
    this._attachLightDismissFallback(dialog);

    dialog.addEventListener('close', () => {
      const choice = dialog.returnValue;
      dialog.returnValue = '';
      remove();
      if (choice === 'confirm') onConfirm();
    }, { once: true });

    this._openModalDialog(dialog);
  }

  private _showSunoAndStreamModal(): void {
    const dialog = document.createElement('dialog');
    const remove = this._ownTransient(dialog);
    dialog.className = 'tmx-dialog tmx-studio-dialog';
    dialog.setAttribute('closedby', 'any');
    dialog.setAttribute('aria-labelledby', 'tmx-studio-title');

    const states = appStore.getAll();
    const hexLen = ProjectSerializer.serialize(states).length;

    dialog.innerHTML = `
      <div class="tmx-modal tmx-studio-modal">
        <div class="studio-head">
          <h1 id="tmx-studio-title" class="dialog-title">${t('app.studioTitle')}</h1>
          <button type="button" class="btn-ghost studio-close" id="studio-close" aria-label="${t('app.studioClose')}" autofocus>✖</button>
        </div>

        <div class="studio-block">
          <div class="studio-row">
            <strong>${t('app.studioSunoHeading')}</strong>
            <label class="studio-check">
              <input type="checkbox" id="studio-neutral-piano" checked>
              <span>${t('app.studioNeutralPiano')}</span>
            </label>
          </div>
          <div class="studio-meta" id="studio-suno-meta"></div>
          <textarea readonly class="codec-textarea studio-prompt" id="studio-suno-prompt" spellcheck="false"></textarea>
          <div class="studio-actions">
            <button type="button" class="codec-btn btn-ghost" id="studio-copy-prompt">${t('app.studioCopyPrompt')}</button>
            <button type="button" class="codec-btn btn-accent-small" id="studio-export-wav">${t('app.studioExportWav')}</button>
          </div>
        </div>

        <div class="studio-block">
          <div class="studio-row">
            <strong>${t('app.studioAnimaleseHeading')}</strong>
            <select class="ctrl-select" id="studio-animalese-preset">
              <option value="cute_high">${t('app.studioPresetCute')}</option>
              <option value="normal">${t('app.studioPresetNormal')}</option>
              <option value="deep_gruff">${t('app.studioPresetDeep')}</option>
              <option value="robot">${t('app.studioPresetRobot')}</option>
            </select>
          </div>
          <input type="text" class="studio-input" id="studio-animalese-text" value="Hello! Welcome to the island village!">
          <div class="studio-actions">
            <button type="button" class="codec-btn btn-ghost" id="studio-play-animalese">${t('app.studioPreviewSpeech')}</button>
            <button type="button" class="codec-btn btn-ghost" id="studio-copy-animalese">${t('app.studioCopySpeech')}</button>
          </div>
        </div>

        <p class="studio-status" id="studio-status" role="status" aria-live="polite"></p>
      </div>
    `;
    document.body.appendChild(dialog);
    this._attachLightDismissFallback(dialog);

    const neutralCheck = dialog.querySelector('#studio-neutral-piano') as HTMLInputElement;
    const metaEl = dialog.querySelector('#studio-suno-meta') as HTMLElement;
    const promptEl = dialog.querySelector('#studio-suno-prompt') as HTMLTextAreaElement;
    const presetEl = dialog.querySelector('#studio-animalese-preset') as HTMLSelectElement;
    const textEl = dialog.querySelector('#studio-animalese-text') as HTMLInputElement;
    const statusEl = dialog.querySelector('#studio-status') as HTMLElement;

    const setInlineStatus = (msg: string) => {
      statusEl.textContent = msg;
    };

    let currentSpec = buildSunoReferenceSpec(states, { neutralPiano: neutralCheck.checked });
    const refreshSunoSpec = () => {
      currentSpec = buildSunoReferenceSpec(states, { neutralPiano: neutralCheck.checked });
      metaEl.textContent = `${currentSpec.bpm} BPM · ${currentSpec.keyLabel} · ${currentSpec.scaleLabel} · ${currentSpec.phraseDurationSeconds}s×${currentSpec.repeatCycles}=${currentSpec.targetDurationSeconds}s · TMX_s1 ${currentSpec.streamByteLength}B (HEX ${hexLen}B)`;
      promptEl.value = `${currentSpec.sunoPrompt}\n\n${currentSpec.structureTag}`;
      return currentSpec;
    };
    refreshSunoSpec();
    neutralCheck.addEventListener('change', refreshSunoSpec);

    let previewAudio: HTMLAudioElement | null = null;
    let previewUrl: string | null = null;
    const releasePreview = () => {
      if (previewAudio) {
        previewAudio.pause();
        previewAudio.onended = null;
        previewAudio.onerror = null;
        previewAudio = null;
      }
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
        previewUrl = null;
      }
    };

    dialog.addEventListener('close', () => {
      dialog.returnValue = '';
      releasePreview();
      remove();
    }, { once: true });

    dialog.querySelector('#studio-close')?.addEventListener('click', () => {
      if (typeof dialog.close === 'function') dialog.close();
      else { releasePreview(); remove(); }
    });

    dialog.querySelector('#studio-copy-prompt')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(promptEl.value);
        setInlineStatus(t('app.studioPromptCopied'));
      } catch {
        promptEl.select();
        setInlineStatus(t('app.codecCopyFailed'));
      }
    });

    dialog.querySelector('#studio-export-wav')?.addEventListener('click', async () => {
      if (currentSpec.noteCount === 0) {
        setInlineStatus(t('app.studioEmptyWarn'));
        return;
      }
      const sampleBank = await loadBrowserSampleBank(import.meta.env.BASE_URL).catch(() => undefined);
      const { wavBytes, spec } = exportSunoReferenceWav(states, {
        neutralPiano: neutralCheck.checked,
        sampleBank,
      });
      const blob = new Blob([wavBytes.buffer as ArrayBuffer], { type: 'audio/wav' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `tonematrix-suno-ref-${spec.bpm}bpm.wav`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setInlineStatus(t('app.studioExportedWav').replace('{sec}', String(spec.targetDurationSeconds)));
    });

    dialog.querySelector('#studio-play-animalese')?.addEventListener('click', () => {
      releasePreview();
      const text = textEl.value.trim() || 'Hello!';
      const compiled = compileAnimaleseToTmxStream(text, { preset: presetEl.value as AnimaleseVoicePreset });
      const mixer = new StreamMixer({ sampleRate: 44100, maxVoices: 16 });
      const { left, right } = mixer.render(
        [{ id: 'animalese', bytes: compiled.bytes, loop: false, gain: 1.0 }],
        { durationSeconds: compiled.durationSeconds + 0.15, normalize: true },
      );
      const wavBytes = encodeWav(left, right, 44100);
      previewUrl = URL.createObjectURL(new Blob([wavBytes.buffer as ArrayBuffer], { type: 'audio/wav' }));
      previewAudio = new Audio(previewUrl);
      previewAudio.onended = releasePreview;
      previewAudio.onerror = releasePreview;
      previewAudio.play().catch(releasePreview);
    });

    dialog.querySelector('#studio-copy-animalese')?.addEventListener('click', async () => {
      const text = textEl.value.trim() || 'Hello!';
      const compiled = compileAnimaleseToTmxStream(text, { preset: presetEl.value as AnimaleseVoicePreset });
      try {
        await navigator.clipboard.writeText(compiled.streamCode);
        setInlineStatus(
          t('app.studioSpeechCopied')
            .replace('{bytes}', String(compiled.bytes.byteLength))
            .replace('{syllables}', String(compiled.syllableCount)),
        );
      } catch {
        setInlineStatus(t('app.codecCopyFailed'));
      }
    });

    this._openModalDialog(dialog);
  }

  private async _initShowcase(parent: HTMLElement): Promise<void> {
    const section = document.createElement('section');
    section.className = 'showcase-section showcase-section--collapsed';
    section.innerHTML = `
      <div class="showcase-header">
        <div style="display:flex; align-items:center;">
          <span class="status-dot"></span>
          <span class="showcase-title">${t('app.showcaseTitle')}</span>
        </div>
      </div>
      <div class="showcase-body">
        <div class="showcase-cols">
          <div class="showcase-col showcase-samples">
            <h4 class="showcase-col-title">${t('app.showcaseSamples')}</h4>
            <div class="showcase-list" id="sample-list">Loading...</div>
          </div>
          <div class="showcase-col showcase-music">
            <h4 class="showcase-col-title">${t('app.showcaseMusic')}</h4>
            <div class="showcase-list" id="music-list">Loading...</div>
          </div>
        </div>
        <div class="showcase-player" style="display:none;">
          <button class="player-playpause" id="player-playpause" title="Play/Pause">⏸</button>
          <span class="player-time" id="player-current">00:00</span>
          <input type="range" class="player-progress" id="player-progress" value="0" min="0" max="100" step="0.1">
          <span class="player-time" id="player-duration">00:00</span>
          <div class="player-volume-wrapper" title="Volume">
            <span style="font-size: 14px;">🔊</span>
            <input type="range" class="player-volume" id="player-volume" value="0.8" min="0" max="1" step="0.01">
          </div>
          <button class="player-close" id="player-close" title="Stop & Close">✖</button>
        </div>
      </div>
    `;
    parent.appendChild(section);

    // Toggle showcase
    section.querySelector('.showcase-header')?.addEventListener('click', (e) => {
      // Don't toggle if clicking inside player or action buttons
      if ((e.target as HTMLElement).closest('.showcase-player')) return;
      section.classList.toggle('showcase-section--collapsed');
    });

    const playerContainer = section.querySelector('.showcase-player') as HTMLElement;
    const playPauseBtn = section.querySelector('#player-playpause') as HTMLElement;
    const progressSlider = section.querySelector('#player-progress') as HTMLInputElement;
    const currentTimeEl = section.querySelector('#player-current') as HTMLElement;
    const durationEl = section.querySelector('#player-duration') as HTMLElement;
    const volumeSlider = section.querySelector('#player-volume') as HTMLInputElement;
    const closeBtn = section.querySelector('#player-close') as HTMLElement;

    // Set default volume
    this._audioPlayer.volume = parseFloat(volumeSlider.value);

    const formatTime = (seconds: number) => {
      if (isNaN(seconds) || !isFinite(seconds)) return '00:00';
      const m = Math.floor(seconds / 60);
      const s = Math.floor(seconds % 60);
      return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    };

    let isDraggingProgress = false;

    progressSlider.addEventListener('input', () => {
      isDraggingProgress = true;
      currentTimeEl.textContent = formatTime(parseFloat(progressSlider.value));
    });

    progressSlider.addEventListener('change', () => {
      this._audioPlayer.currentTime = parseFloat(progressSlider.value);
      isDraggingProgress = false;
    });

    playPauseBtn.addEventListener('click', () => {
      if (this._audioPlayer.paused) {
        this._audioPlayer.play().catch(console.error);
        playPauseBtn.textContent = '⏸';
      } else {
        this._audioPlayer.pause();
        playPauseBtn.textContent = '▶';
      }
    });

    volumeSlider.addEventListener('input', () => {
      this._audioPlayer.volume = parseFloat(volumeSlider.value);
    });

    closeBtn.addEventListener('click', () => {
      this._audioPlayer.pause();
      this._audioPlayer.currentTime = 0;
      this._updatePlayingUI(null, null);
    });

    this._audioPlayer.addEventListener('timeupdate', () => {
      if (!isDraggingProgress) {
        progressSlider.value = this._audioPlayer.currentTime.toString();
        currentTimeEl.textContent = formatTime(this._audioPlayer.currentTime);
      }
    }, { signal: this._lifetime.signal });

    this._audioPlayer.addEventListener('loadedmetadata', () => {
      progressSlider.max = this._audioPlayer.duration.toString();
      durationEl.textContent = formatTime(this._audioPlayer.duration);
    }, { signal: this._lifetime.signal });

    this._audioPlayer.addEventListener('ended', () => {
      this._updatePlayingUI(null, null);
    }, { signal: this._lifetime.signal });
    this._audioPlayer.addEventListener('pause', () => {
      playPauseBtn.textContent = '▶';
      this._updatePlayingUI(this._currentPlayingSrc, this._currentPlayingBtn);
    }, { signal: this._lifetime.signal });
    this._audioPlayer.addEventListener('play', () => {
      playPauseBtn.textContent = '⏸';
      playerContainer.style.display = 'flex';
    }, { signal: this._lifetime.signal });

    try {
      const res = await fetch(assetUrl('pm/index.json'), { signal: this._lifetime.signal });
      if (!res.ok) throw new Error('Failed to fetch index');
      const folders = parseShowcaseIndex(await res.json());
      if (this._destroyed) return;

      if (!folders.length) {
        section.style.display = 'none';
        return;
      }

      const sampleList = section.querySelector('#sample-list') as HTMLElement;
      const musicList = section.querySelector('#music-list') as HTMLElement;
      sampleList.innerHTML = '';
      musicList.innerHTML = '';

      let hasSamples = false;

      const playAudio = (src: string, btn: HTMLElement) => {
        if (this._currentPlayingSrc === src && !this._audioPlayer.paused) {
          this._audioPlayer.pause();
          return;
        }

        if (appStore.isPlaying) {
          playbackController.stop();
        }

        const url = showcaseAudioUrl(src);
        if (!url) return;
        this._audioPlayer.src = url;
        this._audioPlayer.play().catch(console.error);
        this._updatePlayingUI(src, btn);
      };

      const renderMusicList = (folder: typeof folders[number]) => {
        musicList.innerHTML = '';
        if (!folder.songs || folder.songs.length === 0) {
          musicList.innerHTML = '<div class="empty-text">No tracks found</div>';
          return;
        }
        for (const song of folder.songs) {
          const item = document.createElement('div');
          item.className = 'showcase-item';
          const btn = document.createElement('button');
          btn.className = 'btn-play-audio btn-play-music';
          btn.dataset.src = song.path;
          btn.textContent = '▶';
          const title = document.createElement('span');
          title.className = 'item-name';
          title.textContent = song.name;
          item.append(btn, title);
          btn.addEventListener('click', () => playAudio(song.path, btn));
          musicList.appendChild(item);
        }

        // Restore playing UI state if the currently playing song is in this list
        if (this._currentPlayingSrc && !this._audioPlayer.paused) {
          const currentBtn = Array.from(musicList.querySelectorAll('.btn-play-audio')).find(b => b.getAttribute('data-src') === this._currentPlayingSrc) as HTMLElement;
          if (currentBtn) {
            this._updatePlayingUI(this._currentPlayingSrc, currentBtn);
          }
        }
      };

      const firstFolder = folders.find(folder => folder.name !== 'common') ?? folders[0];

      for (const folder of folders) {
        hasSamples = true;
        const item = document.createElement('div');
        item.className = 'showcase-item folder-item';
        if (folder === firstFolder) item.classList.add('active');

        let btn: HTMLButtonElement | null = null;
        if (folder.sample) {
          btn = document.createElement('button');
          btn.className = 'btn-play-audio btn-play-sample';
          btn.dataset.src = folder.sample;
          btn.textContent = '▶';
          item.appendChild(btn);
        }

        const folderDisplayName = folder.name === 'common' ? 'Common (其他)' : folder.name;
        const title = document.createElement('span');
        title.className = 'item-name';
        title.style.cssText = 'flex:1;cursor:pointer';
        title.textContent = folderDisplayName;
        item.appendChild(title);
        if (btn) {
          const sampleButton = btn;
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            playAudio(folder.sample!, sampleButton);
          });
        }

        item.addEventListener('click', () => {
          section.querySelectorAll('.folder-item').forEach(el => el.classList.remove('active'));
          item.classList.add('active');
          renderMusicList(folder);
        });

        if (folder.name === 'common') {
          // Append common outside the scrollable list
          item.style.borderTop = '1px solid rgba(255,255,255,0.1)';
          item.style.marginTop = '4px';
          sampleList.parentElement?.appendChild(item);
        } else {
          sampleList.appendChild(item);
        }
      }

      if (!hasSamples) {
        sampleList.innerHTML = '<div class="empty-text">No samples found</div>';
      } else if (firstFolder) {
        renderMusicList(firstFolder);
      }

    } catch (e) {
      console.warn('Could not load showcase pm data:', e);
      section.style.display = 'none';
    }
  }

  private _updatePlayingUI(src: string | null, btn: HTMLElement | null) {
    this._currentPlayingSrc = src;
    this._currentPlayingBtn = btn;

    // Reset all buttons in showcase
    const allBtns = this.root.querySelectorAll('.btn-play-audio');
    allBtns.forEach(b => {
      b.textContent = '▶';
      b.classList.remove('playing');
    });

    if (btn && !this._audioPlayer.paused) {
      btn.textContent = '⏸';
      btn.classList.add('playing');
    }

    if (this._audioPlayer.paused && (!src || this._audioPlayer.currentTime === 0)) {
      const playerContainer = this.root.querySelector('.showcase-player') as HTMLElement;
      if (playerContainer) {
        playerContainer.style.display = 'none';
      }
    }
  }



  private _updateTexts(): void {
    const specTitle = this.root.querySelector('.spectrum-title');
    if (specTitle) specTitle.textContent = t('app.spectrumTitle');
    const specToggle = this.root.querySelector('#btn-toggle-spectrum') as HTMLElement;
    if (specToggle) specToggle.title = t('app.toggleTitle');

    const codecTitle = this.root.querySelector('.codec-title');
    if (codecTitle) codecTitle.textContent = t('app.codecTitle');
    const codecToggle = this.root.querySelector('#btn-toggle-codec') as HTMLElement;
    if (codecToggle) codecToggle.title = t('app.toggleTitle');

    const resetBtn = this.root.querySelector('#btn-reset-codec');
    if (resetBtn) {
      resetBtn.textContent = t('app.codecReset');
    }

    const copyCodec = this.root.querySelector('#btn-copy-codec') as HTMLElement;
    if (copyCodec) {
      copyCodec.title = t('app.saveTitle'); // reuse
      copyCodec.textContent = t('app.codecCopy');
    }
    const copyStream = this.root.querySelector('#btn-copy-stream') as HTMLElement;
    if (copyStream) {
      copyStream.title = t('app.codecCopyStreamTitle');
      copyStream.textContent = t('app.codecCopyStream');
    }
    const sunoRef = this.root.querySelector('#btn-suno-ref') as HTMLElement;
    if (sunoRef) {
      sunoRef.title = t('app.sunoStudioTitle');
      sunoRef.textContent = t('app.sunoStudio');
    }
    const pasteCodec = this.root.querySelector('#btn-paste-codec') as HTMLElement;
    if (pasteCodec) {
      pasteCodec.title = t('app.loadTitle'); // reuse
      pasteCodec.textContent = t('app.codecPaste');
    }
    const applyCodec = this.root.querySelector('#btn-apply-codec') as HTMLElement;
    if (applyCodec) {
      applyCodec.title = t('app.loadTitle'); // reuse
      applyCodec.textContent = t('app.codecApply');
    }
    const btnLoadMp3 = this.root.querySelector('#btn-load-mp3') as HTMLElement;
    if (btnLoadMp3) {
      btnLoadMp3.textContent = t('app.codecLoadMp3');
    }
    const codecTextarea = this.root.querySelector('#codec-textarea') as HTMLTextAreaElement;
    if (codecTextarea) codecTextarea.placeholder = t('app.codecPlaceholder');

    const descTitle = this.root.querySelector('.desc-title');
    if (descTitle) descTitle.textContent = t('app.descTitle');
    const descToggle = this.root.querySelector('#btn-toggle-desc') as HTMLElement;
    if (descToggle) descToggle.title = t('app.toggleTitle');

    const showcaseTitle = this.root.querySelector('.showcase-title');
    if (showcaseTitle) showcaseTitle.textContent = t('app.showcaseTitle');
    const showcaseSamples = this.root.querySelector('.showcase-samples .showcase-col-title');
    if (showcaseSamples) showcaseSamples.textContent = t('app.showcaseSamples');
    const showcaseMusic = this.root.querySelector('.showcase-music .showcase-col-title');
    if (showcaseMusic) showcaseMusic.textContent = t('app.showcaseMusic');

    const walineTitle = this.root.querySelector('.waline-title');
    if (walineTitle) walineTitle.textContent = t('app.walineTitle');

    const pinBtn = this.root.querySelector('#btn-pin-scroll') as HTMLElement;
    if (pinBtn) pinBtn.title = t('app.pinScrollTitle');

    if (this._toastRegion) this._toastRegion.setAttribute('aria-label', t('app.notificationsLabel'));

    // Reload description
    this._loadDescription();
  }


  private _loadDescription(): void {
    const lang = getLang();
    fetch(assetUrl(`description_${lang}.html`), { signal: this._lifetime.signal })
      .then(res => { if (!res.ok) throw new Error('Description unavailable'); return res.text(); })
      .then(html => {
        const body = this.root.querySelector('.desc-body') as HTMLElement;
        if (body && !this._destroyed && lang === getLang()) body.innerHTML = html;
      })
      .catch(err => console.warn('Failed to load description:', err));
  }

  // ---- Compartment management ----

  private _initCompartments(): void {
    for (const state of appStore.getAll()) {
      this._addPanel(state.config.id);
    }
    this._isInitialLoad = false;
  }

  private _addPanel(id: string): void {
    if (this.panels.has(id)) return;
    const panel = new CompartmentPanel(id);
    this.panels.set(id, panel);
    this.compartmentsEl.appendChild(panel.el);
    this._bindPanelEvents(panel);

    // Animate in
    requestAnimationFrame(() => {
      if (!this._destroyed) panel.el.classList.add('comp--visible');
    });
  }


  private _removePanel(id: string): void {
    const panel = this.panels.get(id);
    if (panel) {
      panel.destroy();
      panel.el.remove();
      this.panels.delete(id);
    }
  }

  private _triggerNewCompHint(): void {
    if (!this._hasShownNewCompHint && window.innerWidth <= 640) {
      this._hasShownNewCompHint = true;
      this._showMobileHint(t('panel.newCompHint'));
    }
  }

  private _bindPanelEvents(panel: CompartmentPanel): void {
    panel.el.addEventListener('compartment:add', (e) => {
      const newId = appStore.addCompartment();
      if (newId) this._triggerNewCompHint();
    });

    panel.el.addEventListener('compartment:remove', (e) => {
      const { id } = (e as CustomEvent).detail;
      appStore.removeCompartment(id);
    });

    panel.el.addEventListener('compartment:duplicate', (e) => {
      // The store already adds the compartment and triggers _addPanel, we just need to show the hint
      this._triggerNewCompHint();
    });
  }

  // ---- Global events ----

  private _bindGlobalEvents(): void {
    window.addEventListener('resize', () => {
      this.panels.forEach(p => p.resize());
    }, { signal: this._lifetime.signal });

    this.root.addEventListener('app:toast', (e) => {
      const message = (e as CustomEvent<{ message?: string }>).detail?.message;
      if (typeof message === 'string' && message) this._showToast(message);
    }, { signal: this._lifetime.signal });

    // Global Space shortcut for Play/Stop (yields to inputs, buttons, open dialogs, and keyboard step-recording)
    window.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.code !== 'Space' && e.key !== ' ') return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      if (document.querySelector?.('dialog[open]')) return;
      const active = document.activeElement as HTMLElement | null;
      if (active && (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(active.tagName) || active.isContentEditable)) return;
      for (const panel of this.panels.values()) {
        if (panel.isKbRecActive) return;
      }
      e.preventDefault();
      if (appStore.isPlaying) playbackController.stop();
      else void playbackController.start();
    }, { signal: this._lifetime.signal });



    // PWA Install Logic
    let deferredPrompt: any = null;
    window.addEventListener('beforeinstallprompt', (e) => {
      // Prevent Chrome 67 and earlier from automatically showing the prompt
      e.preventDefault();
      // Stash the event so it can be triggered later.
      deferredPrompt = e;
    }, { signal: this._lifetime.signal });

    this.root.addEventListener('app:install-pwa', async () => {
      if (deferredPrompt) {
        // Show the install prompt
        deferredPrompt.prompt();
        // Wait for the user to respond to the prompt
        const { outcome } = await deferredPrompt.userChoice;
        if (outcome === 'accepted') {
          deferredPrompt = null;
        }
      } else {
        // Fallback for browsers that don't support programmatic install prompt
        // (like iOS Safari or many Chinese browsers)
        this._showToast(t('app.pwaFallback'));
      }
    }, { signal: this._lifetime.signal });

    // Drag-and-drop MP3 to load state
    document.body.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy';
      }
    }, { signal: this._lifetime.signal });

    document.body.addEventListener('drop', async (e) => {
      e.preventDefault();
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      if (!file.name.toLowerCase().endsWith('.mp3')) return;

      try {
        // Only read the first 1MB to avoid memory crash and we know ID3 is at the beginning
        const slice = file.slice(0, EXPORT_LIMITS.maxId3Bytes);
        const buffer = await slice.arrayBuffer();
        const code = ProjectId3.read(buffer);
        if (code) {
          await this.loadProject(code);
        } else {
          this._showToast(t('app.mp3StateUnavailable'));
        }
      } catch (err) {
        console.error('Error reading dropped MP3:', err);
        this._showToast(t('app.projectLoadFailed'));
      }
    }, { signal: this._lifetime.signal });
  }

  // ---- Store subscription ----

  private _subscribeStore(): void {
    this._storeUnsub = appStore.subscribe(async (event) => {
      if (event.type === 'PROJECT_LIMIT_REACHED') this._showToast(t('app.projectLimitReached'));
      if (event.type === 'PLAYBACK_STARTED') {
        if (this._currentPlayingSrc && !this._audioPlayer.paused) {
          this._audioPlayer.pause();
        }
      }

      if (event.type === 'COMPARTMENT_ADDED') {
        this._addPanel(event.compartmentId);
        this._queueCodecSync();
      } else if (event.type === 'COMPARTMENT_REMOVED') {
        this._removePanel(event.compartmentId);
        appStore.relabelAll();
        this._queueCodecSync();
      } else if (
        event.type === 'GRID_CHANGED' ||
        event.type === 'GRID_CLEARED' ||
        event.type === 'COMPARTMENT_CONFIG_CHANGED' ||
        event.type === 'PROJECT_LOADED'
      ) {
        if (event.type === 'PROJECT_LOADED') this._syncCodecTextarea(true);
        else this._queueCodecSync();
      } else if (event.type === 'PLAYBACK_STARTED') {
        if (!this.root.querySelector('.spectrum-section--collapsed')) {
          this._tryConnectVisualizer();
          if (this._visualizerConnected) this.visualizer.start();
        }
      } else if (event.type === 'PLAYBACK_STOPPED') {
        this.visualizer.stop();
      }
    });
  }

  private _visualizerConnected = false;

  private _tryConnectVisualizer(): void {
    if (this._visualizerConnected) return;
    try {
      const ctx = Tone.getContext().rawContext as AudioContext;
      // Connect analyser to the raw Web Audio destination node
      const dest = (Tone.getDestination() as unknown as { input: AudioNode }).input;
      this.visualizer.connect(ctx, dest ?? ctx.destination);
      this._visualizerConnected = true;
    } catch { /* AudioContext not ready yet */ }
  }

  private _syncCodecTextarea(force = false): void {
    const textarea = this.root.querySelector<HTMLTextAreaElement>('#codec-textarea');
    if (!textarea) return;
    if (force || (textarea.value === this._syncedCodec && document.activeElement !== textarea)) {
      textarea.value = ProjectSerializer.serialize(appStore.getAll());
      this._syncedCodec = textarea.value;
    }
  }

  private _queueCodecSync(): void {
    if (this._codecRaf !== null || this._destroyed) return;
    this._codecRaf = requestAnimationFrame(() => {
      this._codecRaf = null;
      if (!this._destroyed) this._syncCodecTextarea();
    });
  }

  private _showToast(msg: string): void {
    if (this._destroyed) return;
    if (document.querySelector?.('dialog[open]')) return;

    // Announce message to assistive technologies via ariaNotify() with live-region fallback
    const docWithNotify = document as Document & { ariaNotify?: (text: string) => void };
    if (typeof docWithNotify.ariaNotify === 'function') {
      docWithNotify.ariaNotify(msg);
    } else if (this._toastLive) {
      this._toastLive.textContent = '';
      requestAnimationFrame(() => {
        if (!this._destroyed && this._toastLive) this._toastLive.textContent = msg;
      });
    }

    const toastId = `tmx-toast-${++this._toastSeq}`;
    const toast = document.createElement('div');
    toast.id = toastId;
    toast.className = 'toast';
    const hasPopover = typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');
    if (hasPopover) toast.setAttribute('popover', 'manual');

    const textSpan = document.createElement('span');
    textSpan.className = 'toast-text';
    textSpan.textContent = msg;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', t('app.dismissNotification'));
    if (hasPopover) {
      closeBtn.setAttribute('popovertarget', toastId);
      closeBtn.setAttribute('popovertargetaction', 'hide');
    }

    toast.append(textSpan, closeBtn);

    const container = this._toastRegion ?? document.body;
    container.appendChild(toast);
    const remove = this._ownTransient(toast);

    let dismissed = false;
    let dismissTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (dismissTimer !== null) {
        clearTimeout(dismissTimer);
        dismissTimer = null;
      }
    };
    const cleanup = () => {
      if (dismissed) return;
      dismissed = true;
      clearTimer();
      const wasFocused = toast.contains(document.activeElement);
      if (hasPopover && typeof (toast as HTMLElement & { hidePopover?: () => void }).hidePopover === 'function') {
        try { (toast as HTMLElement & { hidePopover: () => void }).hidePopover(); } catch { /* already hidden */ }
      }
      toast.classList.remove('toast--visible');
      setTimeout(() => {
        remove();
        if (wasFocused) {
          const nextClose = this._toastRegion?.querySelector<HTMLButtonElement>('.toast-close');
          nextClose?.focus();
        }
      }, 260);
    };

    const scheduleDismiss = () => {
      clearTimer();
      dismissTimer = setTimeout(() => {
        if (toast.contains(document.activeElement)) return;
        cleanup();
      }, 2800);
    };

    closeBtn.addEventListener('click', cleanup);
    toast.addEventListener('toggle', (ev) => {
      if ((ev as ToggleEvent).newState === 'closed') cleanup();
    });
    toast.addEventListener('focusin', clearTimer);
    toast.addEventListener('focusout', () => {
      if (!dismissed && !toast.contains(document.activeElement)) scheduleDismiss();
    });

    if (hasPopover && typeof (toast as HTMLElement & { showPopover?: () => void }).showPopover === 'function') {
      try { (toast as HTMLElement & { showPopover: () => void }).showPopover(); } catch { /* fallback below */ }
    }
    requestAnimationFrame(() => toast.classList.add('toast--visible'));
    scheduleDismiss();
  }

  private _ownTransient(element: HTMLElement): () => void {
    this._transients.add(element);
    return () => { element.remove(); this._transients.delete(element); };
  }
}
