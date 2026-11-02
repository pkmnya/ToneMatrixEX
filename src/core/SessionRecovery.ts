/** Session snapshots are atomic: applied project and unapplied text travel together. */
export interface RecoverySnapshot {
  version: 1;
  project: string;
  draft: string | null;
}

interface RecoveryOptions {
  storage: () => Storage;
  capture: () => RecoverySnapshot;
  loadProject: (code: string) => Promise<boolean>;
  restoreDraft: (draft: string) => void;
  recoverAudio: () => Promise<boolean>;
  isNativeDialogOpen: () => boolean;
  reload: () => void;
  notify: (reason: 'storage' | 'audio' | 'restore') => void;
  document: Document;
  window: Window;
}

const SNAPSHOT_KEY = 'tmx_session';
const LEGACY_KEY = 'tmx_recovery';

export class SessionRecovery {
  private _protected = false;
  private _restoring = false;
  private _epoch = 0;
  private _backgrounded = false;
  private _destroyed = false;
  private _warned = new Set<string>();

  constructor(private options: RecoveryOptions) {}

  private _notify(reason: 'storage' | 'audio' | 'restore'): void {
    if (this._destroyed) return;
    if (this._warned.has(reason)) return;
    this._warned.add(reason);
    this.options.notify(reason);
  }

  async restore(): Promise<void> {
    this._restoring = true;
    try {
      const storage = this.options.storage();
      // Old reload markers must never trigger another reload after an upgrade.
      storage.removeItem('tmx_needs_reload');
      const raw = storage.getItem(SNAPSHOT_KEY);
      const legacy = raw === null ? storage.getItem(LEGACY_KEY) : null;
      if (raw === null && legacy === null) return;
      this._protected = true;
      let snapshot: RecoverySnapshot;
      if (raw !== null) {
        const value: unknown = JSON.parse(raw);
        if (!value || typeof value !== 'object') throw new Error('Invalid session snapshot');
        const data = value as Partial<RecoverySnapshot>;
        if (data.version !== 1 || typeof data.project !== 'string' ||
            !(data.draft === null || typeof data.draft === 'string')) throw new Error('Invalid session snapshot');
        snapshot = data as RecoverySnapshot;
      } else {
        snapshot = { version: 1, project: legacy!, draft: null };
      }
      const loaded = await this.options.loadProject(snapshot.project);
      if (this._destroyed) return;
      // Even if resource loading failed, keep the editable draft accessible.
      if (snapshot.draft !== null) this.options.restoreDraft(snapshot.draft);
      if (!loaded) { this._notify('restore'); return; }
      storage.removeItem(SNAPSHOT_KEY);
      storage.removeItem(LEGACY_KEY);
      this._protected = false;
    } catch (error) {
      // Keep unreadable/unrestored storage untouched, rather than overwrite it with defaults.
      this._protected = true;
      console.warn('Session restoration unavailable:', error);
      this._notify('storage');
    } finally {
      this._restoring = false;
    }
  }

  /** Explicit successful load/reset lets the user replace an unrecovered snapshot. */
  acceptCurrentProject(): void {
    if (this._restoring) return;
    this._protected = false;
    this.save();
  }

  save(): boolean {
    if (this._protected || this._restoring || this._destroyed) return false;
    try {
      this.options.storage().setItem(SNAPSHOT_KEY, JSON.stringify(this.options.capture()));
      return true;
    } catch (error) {
      console.warn('Session save unavailable:', error);
      this._notify('storage');
      return false;
    }
  }

  start(): void {
    if (this._destroyed) return;
    this.options.document.addEventListener('visibilitychange', this._onVisibility);
    this.options.window.addEventListener('pagehide', this._onPageHide);
    this.options.window.addEventListener('pageshow', this._onPageShow);
  }

  destroy(): void {
    this._destroyed = true;
    ++this._epoch;
    this.options.document.removeEventListener('visibilitychange', this._onVisibility);
    this.options.window.removeEventListener('pagehide', this._onPageHide);
    this.options.window.removeEventListener('pageshow', this._onPageShow);
  }

  private _onPageHide = (): void => { this.save(); };
  private _onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) { this._backgrounded = true; void this._resume(); }
  };
  private _onVisibility = (): void => {
    if (this.options.document.visibilityState === 'hidden') {
      ++this._epoch;
      this._backgrounded = true;
      this.save();
    } else if (this.options.document.visibilityState === 'visible') {
      void this._resume();
    }
  };

  private async _resume(): Promise<void> {
    if (!this._backgrounded || this._destroyed) return;
    this._backgrounded = false;
    const epoch = ++this._epoch;
    // File operations must not be interrupted by a recovery reload.
    if (this.options.isNativeDialogOpen()) return;
    let healthy = false;
    try { healthy = await this.options.recoverAudio(); } catch { /* use saved fallback */ }
    if (this._destroyed || epoch !== this._epoch || this.options.document.visibilityState !== 'visible') return;
    if (healthy || this.options.isNativeDialogOpen()) return;
    // A reload is safe only after the entire current project AND draft were saved.
    if (this.save()) this.options.reload();
    else this._notify('audio');
  }
}
