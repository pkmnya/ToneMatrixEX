/**
 * One persistent sixteenth-note schedule. Audio advances independently of Draw;
 * Draw updates only visuals and is guarded by the playback session.
 */
import * as Tone from 'tone';
import { appStore } from './AppStore';
import { audioEngine } from '../audio/AudioEngine';

export class PlaybackController {
  private _repeatEventId: number | null = null;
  private _currentCompartmentId: string | null = null;
  private _currentColumn = 0;
  private _session = 0;
  private _starting = false;
  private _scheduledBpm: number | null = null;

  constructor() {
    appStore.subscribe((event) => {
      if (event.type === 'PROJECT_LOADED') {
        this.stop();
        return;
      }
      if (!appStore.isPlaying || !this._currentCompartmentId) return;
      if (event.type === 'COMPARTMENT_CONFIG_CHANGED' && event.compartmentId === this._currentCompartmentId) {
        const state = appStore.getState(event.compartmentId);
        if (!state) return;
        if (!state.config.isActive) {
          const next = this._findNextActive(this._currentCompartmentId);
          if (next) this._switchTo(next.config.id);
          else this.stop();
        } else if (this._currentColumn > state.config.width) {
          // Keep a completed loop pending, so shrinking cannot repeat/skip a cell.
          this._currentColumn = state.config.width;
        }
      } else if (event.type === 'COMPARTMENT_REMOVED' && event.compartmentId === this._currentCompartmentId) {
        const next = this._findNextActive(null);
        if (next) this._switchTo(next.config.id);
        else this.stop();
      }
    });
  }

  async start(): Promise<void> {
    if (appStore.isPlaying || this._starting) return;
    const session = ++this._session;
    this._starting = true;
    try {
      await audioEngine.init();
      // stop() or a newer start() may have happened during audio unlock.
      if (session !== this._session) return;
      const first = this._findNextActive(null);
      if (!first) return;
      this._switchTo(first.config.id);
      const transport = Tone.getTransport();
      // Clear tempo automation left by the previous session's lookahead.
      transport.bpm.cancelScheduledValues(Tone.immediate());
      transport.bpm.value = first.config.bpm;
      this._scheduledBpm = first.config.bpm;
      appStore.setPlaying(true);
      this._repeatEventId = transport.scheduleRepeat((time) => {
        if (session === this._session && appStore.isPlaying) this._tick(time);
      }, '16n');
      transport.start();
    } catch (error) {
      if (session === this._session) this.stop();
      throw error;
    } finally {
      if (session === this._session) this._starting = false;
    }
  }

  stop(): void {
    ++this._session;
    this._starting = false;
    const transport = Tone.getTransport();
    transport.stop();
    if (this._repeatEventId !== null) {
      transport.clear(this._repeatEventId);
      this._repeatEventId = null;
    }
    this._currentCompartmentId = null;
    this._currentColumn = 0;
    this._scheduledBpm = null;
    appStore.setActiveCompartment(null);
    appStore.setPlaying(false);
    audioEngine.silenceAll();
  }

  private _switchTo(id: string): void {
    // Scheduler state only. Store/highlights change at the audible step's Draw.
    this._currentCompartmentId = id;
    this._currentColumn = 0;
  }

  private _tick(time: number): void {
    if (!appStore.isPlaying) return;
    let state = this._currentCompartmentId ? appStore.getState(this._currentCompartmentId) : undefined;
    if (!state || !state.config.isActive || this._currentColumn >= state.config.width) {
      const next = this._findNextActive(this._currentCompartmentId);
      if (!next) { this.stop(); return; }
      this._switchTo(next.config.id);
      state = next;
    }

    const id = state.config.id;
    const col = this._currentColumn++;
    const session = this._session;
    if (this._scheduledBpm !== state.config.bpm) {
      Tone.getTransport().bpm.setValueAtTime(state.config.bpm, time);
      this._scheduledBpm = state.config.bpm;
    }
    audioEngine.playColumn(id, state.grid, col, state.config.noteRange, time, 60 / (state.config.bpm * 4));

    Tone.getDraw().schedule(() => {
      if (session !== this._session || !appStore.isPlaying) return;
      const live = appStore.getState(id);
      if (!live?.config.isActive || col >= live.config.width) return;
      const previousId = appStore.activeCompartmentId;
      if (previousId !== id) {
        if (previousId) appStore.resetPlaybackColumn(previousId);
        appStore.setActiveCompartment(id);
      }
      appStore.setPlaybackColumn(id, col);
    }, time);
  }

  private _findNextActive(afterId: string | null) {
    const all = appStore.getAll();
    const index = afterId === null ? -1 : all.findIndex(c => c.config.id === afterId);
    for (let offset = 1; offset <= all.length; offset++) {
      const candidate = all[(index + offset) % all.length];
      if (candidate.config.isActive) return candidate;
    }
    return null;
  }
}

export const playbackController = new PlaybackController();
