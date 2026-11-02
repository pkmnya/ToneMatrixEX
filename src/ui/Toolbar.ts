/**
 * Toolbar — top global toolbar.
 * Contains: title, play/stop, add compartment, save/load, export MP3.
 */

import { appStore } from '../core/AppStore';
import { playbackController } from '../core/PlaybackController';
import { ExportError } from '../export/ExportError';
import { t, setLang } from '../core/i18n';

export class Toolbar {
  readonly el: HTMLElement;
  private _playBtn!: HTMLButtonElement;
  private _exportBtn!: HTMLButtonElement;
  private _cancelExportBtn!: HTMLButtonElement;
  private _exportController: AbortController | null = null;
  private _destroyed = false;
  private _progressEl!: HTMLElement;
  private _unsubscribe: (() => void) | null = null;

  constructor() {
    this.el = this._build();
    this._subscribeStore();
    this._updateTexts = this._updateTexts.bind(this);
    window.addEventListener('i18n-change', this._updateTexts);
  }

  private _updateTexts(): void {
    if (appStore.isPlaying) {
      this._playBtn.textContent = t('toolbar.stop');
    } else {
      this._playBtn.textContent = t('toolbar.play');
    }

    const installBtn = this.el.querySelector('#btn-install-pwa') as HTMLButtonElement;
    if (installBtn) installBtn.textContent = '⬇ ' + t('toolbar.installApp');

    const saveBtn = this.el.querySelector('#btn-save') as HTMLButtonElement;
    if (saveBtn) {
      saveBtn.textContent = t('toolbar.save');
      saveBtn.title = t('toolbar.saveTitle');
    }

    const loadBtn = this.el.querySelector('#btn-load') as HTMLButtonElement;
    if (loadBtn) {
      loadBtn.textContent = t('toolbar.load');
      loadBtn.title = t('toolbar.loadTitle');
    }

    if (this._exportBtn && !this._exportBtn.disabled) {
      this._exportBtn.textContent = t('toolbar.exportMp3');
    }
    if (this._cancelExportBtn) this._cancelExportBtn.textContent = t(this._exportController?.signal.aborted ? 'toolbar.cancelling' : 'toolbar.cancelExport');
  }

  destroy(): void {
    this._destroyed = true;
    this._exportController?.abort();
    this._unsubscribe?.();
    window.removeEventListener('i18n-change', this._updateTexts);
    this.el.remove();
  }

  private _build(): HTMLElement {
    const el = document.createElement('header');
    el.className = 'toolbar';
    el.id = 'toolbar';

    // Logo / title
    const logo = document.createElement('div');
    logo.className = 'toolbar-logo';
    logo.innerHTML = `
      <img src="${import.meta.env.BASE_URL}favicon.svg" alt="logo" class="logo-icon" style="width: 24px; height: 24px;">
      <span class="logo-text">ToneMatrix<span class="logo-ex">EX</span></span>
    `;

    // Center controls
    const center = document.createElement('div');
    center.className = 'toolbar-center';

    // Play / Stop
    this._playBtn = this._btn(t('toolbar.play'), 'btn-play', async () => {
      if (appStore.isPlaying) {
        playbackController.stop();
      } else {
        await playbackController.start();
      }
    });
    this._playBtn.id = 'btn-play-stop';

    // Install / Create Shortcut
    const installBtn = this._btn('⬇ ' + t('toolbar.installApp'), 'btn-play', () => {
      this.el.dispatchEvent(new CustomEvent('app:install-pwa', { bubbles: true }));
    });
    installBtn.id = 'btn-install-pwa';
    installBtn.style.background = '#ff9800'; // Orange color
    installBtn.style.borderColor = '#ff9800';
    installBtn.style.color = '#000';

    center.append(this._playBtn, installBtn);

    // Right controls
    const right = document.createElement('div');
    right.className = 'toolbar-right';

    // Lang toggle
    const langToggle = document.createElement('div');
    langToggle.className = 'lang-toggle';
    langToggle.style.display = 'flex';
    langToggle.style.gap = '8px';
    langToggle.style.marginRight = '12px';
    
    const zhBtn = document.createElement('button');
    zhBtn.className = 'toolbar-btn btn-ghost';
    zhBtn.textContent = '🇨🇳';
    zhBtn.title = '中文';
    zhBtn.style.padding = '4px 8px';
    zhBtn.style.fontSize = '14px';
    zhBtn.addEventListener('click', () => setLang('zh'));

    const enBtn = document.createElement('button');
    enBtn.className = 'toolbar-btn btn-ghost';
    enBtn.textContent = '🇺🇸';
    enBtn.title = 'English';
    enBtn.style.padding = '4px 8px';
    enBtn.style.fontSize = '14px';
    enBtn.addEventListener('click', () => setLang('en'));

    langToggle.append(zhBtn, enBtn);



    // Export MP3
    this._exportBtn = this._btn(t('toolbar.exportMp3'), 'btn-accent', async () => {
      if (this._exportBtn.disabled) return;
      const controller = new AbortController();
      this._exportController = controller;
      this._cancelExportBtn.hidden = false;
      this._cancelExportBtn.disabled = false;
      this._cancelExportBtn.textContent = t('toolbar.cancelExport');
      this._exportBtn.disabled = true;
      this._exportBtn.textContent = t('toolbar.exporting');
      try {
        const { Mp3Exporter } = await import('../export/Mp3Exporter');
        await Mp3Exporter.exportAll(appStore.getAll(), (p) => {
          if (this._destroyed || controller.signal.aborted) return;
          this._progressEl.textContent =
            p.phase === 'rendering' ? `${t('toolbar.rendering')} ${p.compartmentIndex + 1}/${p.total}…` :
            p.phase === 'encoding'  ? `${t('toolbar.encoding')} ${Math.round((p.ratio ?? 0) * 100)}%` : '';
        }, controller.signal);
        this._showToast(t('toolbar.exportSuccess'));
      } catch (e) {
        if ((e as Error).name === 'AbortError') this._showToast(t('toolbar.exportCancelled'));
        else this._showToast(t('toolbar.exportFailed') + (e instanceof ExportError ? t(`toolbar.exportError_${e.code}`) : (e as Error).message));
      } finally {
        this._exportController = null;
        this._cancelExportBtn.hidden = true;
        this._exportBtn.disabled = false;
        this._exportBtn.textContent = t('toolbar.exportMp3');
        this._progressEl.textContent = '';
      }
    });
    this._exportBtn.id = 'btn-export-mp3';

    this._cancelExportBtn = this._btn(t('toolbar.cancelExport'), 'btn-ghost', () => {
      this._exportController?.abort();
      this._cancelExportBtn.disabled = true;
      this._cancelExportBtn.textContent = t('toolbar.cancelling');
      this._progressEl.textContent = t('toolbar.cancelling');
    });
    this._cancelExportBtn.id = 'btn-cancel-export';
    this._cancelExportBtn.hidden = true;

    this._progressEl = document.createElement('span');
    this._progressEl.className = 'export-progress';

    right.append(langToggle, this._exportBtn, this._cancelExportBtn, this._progressEl);

    el.append(logo, center, right);
    return el;
  }

  private _subscribeStore(): void {
    this._unsubscribe = appStore.subscribe((event) => {
      if (event.type === 'PLAYBACK_STARTED') {
        this._playBtn.textContent = t('toolbar.stop');
        this._playBtn.classList.add('btn-play--active');
      } else if (event.type === 'PLAYBACK_STOPPED' || event.type === 'PROJECT_LOADED') {
        this._playBtn.textContent = t('toolbar.play');
        this._playBtn.classList.remove('btn-play--active');
      }
    });
  }

  private _btn(label: string, className: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.className = `toolbar-btn ${className}`;
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  }

  private _showToast(msg: string): void {
    if (this._destroyed) return;
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = msg;
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('toast--visible'));
    setTimeout(() => {
      toast.classList.remove('toast--visible');
      setTimeout(() => toast.remove(), 400);
    }, 2500);
  }
}
