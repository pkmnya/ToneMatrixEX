/**
 * PlaybackController — drives sequential relay compartments as well as
 * parallel multi-BPM compartment groups with barrier synchronization.
 */
import * as Tone from 'tone';
import { appStore } from './AppStore';
import { audioEngine } from '../audio/AudioEngine';
import { groupParallelItems, hasEffectiveParallelGroup } from './ParallelGroups';
import type { CompartmentState } from './types';

interface ParallelCursor {
  id: string;
  col: number;
  nextTime: number;
  done: boolean;
}

export class PlaybackController {
  private _repeatEventId: number | null = null;
  private _currentCompartmentId: string | null = null;
  private _currentColumn = 0;
  private _session = 0;
  private _starting = false;
  private _scheduledBpm: number | null = null;

  // Multi-BPM parallel timeline state
  private _timelineMode = false;
  private _promoteToTimeline = false;
  private _cursors: ParallelCursor[] = [];
  private _currentBlockTailId: string | null = null;
  private _currentBlockVisibleIds: string[] = [];
  private _pendingBlockStartTime: number | null = null;

  constructor() {
    appStore.subscribe((event) => {
      if (event.type === 'PROJECT_LOADED') {
        this.stop();
        return;
      }
      if (!appStore.isPlaying) return;

      if (event.type === 'COMPARTMENT_CONFIG_CHANGED') {
        if (!this._hasAnyActive()) {
          this.stop();
          return;
        }
        if (event.changes.isParallel !== undefined && !this._timelineMode &&
            hasEffectiveParallelGroup(appStore.getAll(), c => Boolean(c.config.isParallel))) {
          this._promoteToTimeline = true;
        }
        if (!this._timelineMode && event.compartmentId === this._currentCompartmentId) {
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
        }
      } else if (event.type === 'COMPARTMENT_REMOVED') {
        if (!this._hasAnyActive()) {
          this.stop();
          return;
        }
        if (!this._timelineMode && event.compartmentId === this._currentCompartmentId) {
          const next = this._findNextActive(null);
          if (next) this._switchTo(next.config.id);
          else this.stop();
        }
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
      const all = appStore.getAll();
      const first = this._findNextActive(null);
      if (!first) return;

      const useTimeline = hasEffectiveParallelGroup(all, c => Boolean(c.config.isParallel));
      this._timelineMode = useTimeline;
      this._promoteToTimeline = false;
      this._cursors = [];
      this._currentBlockTailId = null;
      this._currentBlockVisibleIds = [];
      this._pendingBlockStartTime = null;

      const transport = Tone.getTransport();
      // Clear tempo automation left by the previous session's lookahead.
      transport.bpm.cancelScheduledValues(Tone.immediate());

      if (useTimeline) {
        const lookaheadBpm = this._computeTimelineBpm(all);
        transport.bpm.value = lookaheadBpm;
        this._scheduledBpm = lookaheadBpm;
      } else {
        this._switchTo(first.config.id);
        transport.bpm.value = first.config.bpm;
        this._scheduledBpm = first.config.bpm;
      }

      appStore.setPlaying(true);
      this._repeatEventId = transport.scheduleRepeat((time) => {
        if (session !== this._session || !appStore.isPlaying) return;
        if (this._timelineMode) {
          this._tickTimeline(time);
        } else {
          this._tickSequential(time);
        }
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
    this._timelineMode = false;
    this._promoteToTimeline = false;
    this._cursors = [];
    this._currentBlockTailId = null;
    this._currentBlockVisibleIds = [];
    this._pendingBlockStartTime = null;
    appStore.setActiveCompartments([]);
    appStore.setPlaying(false);
    audioEngine.silenceAll();
  }

  private _switchTo(id: string): void {
    // Scheduler state only. Store/highlights change at the audible step's Draw.
    this._currentCompartmentId = id;
    this._currentColumn = 0;
  }

  private _tickSequential(time: number): void {
    if (!appStore.isPlaying) return;
    let state = this._currentCompartmentId ? appStore.getState(this._currentCompartmentId) : undefined;
    if (!state || !state.config.isActive || this._currentColumn >= state.config.width) {
      if (this._promoteToTimeline) {
        this._promoteToTimeline = false;
        this._timelineMode = true;
        this._currentBlockTailId = this._currentCompartmentId;
        this._cursors = [];
        this._pendingBlockStartTime = time;
        this._tickTimeline(time);
        return;
      }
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
    audioEngine.playColumn(id, state.grid, col, state.config.noteRange, time, 60 / (state.config.bpm * 4), {
      transpose: state.config.transpose,
      octaveOffset: state.config.octaveOffset,
      fullChromatic: state.config.fullChromatic,
      sharps: state.sharps,
    });

    Tone.getDraw().schedule(() => {
      if (session !== this._session || !appStore.isPlaying) return;
      const live = appStore.getState(id);
      if (!live?.config.isActive || col >= live.config.width) return;
      const previousIds = appStore.activeCompartmentIds ?? (appStore.activeCompartmentId ? [appStore.activeCompartmentId] : []);
      if (previousIds.length !== 1 || previousIds[0] !== id) {
        for (const prevId of previousIds) {
          if (prevId !== id) appStore.resetPlaybackColumn(prevId);
        }
        appStore.setActiveCompartment(id);
      }
      appStore.setPlaybackColumn(id, col);
    }, time);
  }

  private _tickTimeline(tickTime: number): void {
    if (!appStore.isPlaying) return;
    const all = appStore.getAll();
    const lookaheadBpm = this._computeTimelineBpm(all);
    if (this._scheduledBpm !== lookaheadBpm) {
      Tone.getTransport().bpm.setValueAtTime(lookaheadBpm, tickTime);
      this._scheduledBpm = lookaheadBpm;
    }
    const windowEnd = tickTime + 60 / (lookaheadBpm * 4);

    if (this._cursors.length === 0 && this._pendingBlockStartTime === null) {
      if (!this._enterNextTimelineBlock(tickTime)) {
        this.stop();
        return;
      }
    }

    const session = this._session;
    for (let guard = 0; guard < 64; guard++) {
      if (this._cursors.length === 0) {
        if (this._pendingBlockStartTime !== null && this._pendingBlockStartTime < windowEnd - 1e-6) {
          const startAt = this._pendingBlockStartTime;
          this._pendingBlockStartTime = null;
          if (!this._enterNextTimelineBlock(startAt)) {
            this.stop();
            return;
          }
        } else {
          break;
        }
      }

      const visibleIds = [...this._currentBlockVisibleIds];

      for (const cursor of this._cursors) {
        while (!cursor.done && cursor.nextTime < windowEnd - 1e-6) {
          const state = appStore.getState(cursor.id);
          if (!state || !state.config.isActive || cursor.col >= state.config.width) {
            cursor.done = true;
            const finishTime = cursor.nextTime;
            const cid = cursor.id;
            Tone.getDraw().schedule(() => {
              if (session !== this._session || !appStore.isPlaying) return;
              appStore.resetPlaybackColumn(cid);
            }, finishTime);
            break;
          }

          const cid = state.config.id;
          const col = cursor.col++;
          const stepTime = cursor.nextTime;
          const stepDuration = 60 / (state.config.bpm * 4);
          audioEngine.playColumn(cid, state.grid, col, state.config.noteRange, stepTime, stepDuration, {
            transpose: state.config.transpose,
            octaveOffset: state.config.octaveOffset,
            fullChromatic: state.config.fullChromatic,
            sharps: state.sharps,
          });

          Tone.getDraw().schedule(() => {
            if (session !== this._session || !appStore.isPlaying) return;
            const live = appStore.getState(cid);
            if (!live?.config.isActive || col >= live.config.width) return;
            this._syncVisibleGroup(visibleIds);
            appStore.setPlaybackColumn(cid, col);
          }, stepTime);

          cursor.nextTime = stepTime + stepDuration;
          if (cursor.col >= state.config.width) {
            cursor.done = true;
            const finishTime = cursor.nextTime;
            Tone.getDraw().schedule(() => {
              if (session !== this._session || !appStore.isPlaying) return;
              appStore.resetPlaybackColumn(cid);
            }, finishTime);
          }
        }
      }

      if (this._cursors.every(c => c.done)) {
        const blockEndTime = Math.max(tickTime, ...this._cursors.map(c => c.nextTime));
        this._cursors = [];
        if (blockEndTime < windowEnd - 1e-6) {
          this._pendingBlockStartTime = null;
          if (!this._enterNextTimelineBlock(blockEndTime)) {
            this.stop();
            return;
          }
          continue;
        }
        this._pendingBlockStartTime = blockEndTime;
        break;
      }
      break;
    }
  }

  private _enterNextTimelineBlock(startTime: number): boolean {
    const next = this._findNextActiveBlock(this._currentBlockTailId);
    if (!next) return false;
    this._currentBlockTailId = next.tailId;
    this._currentBlockVisibleIds = next.active.map(c => c.config.id);
    this._cursors = next.active.map(c => ({
      id: c.config.id,
      col: 0,
      nextTime: startTime,
      done: false,
    }));
    return true;
  }

  private _syncVisibleGroup(visibleIds: readonly string[]): void {
    const prevIds = appStore.activeCompartmentIds ?? [];
    const same = prevIds.length === visibleIds.length && prevIds.every((id, i) => id === visibleIds[i]);
    if (same) return;
    const nextSet = new Set(visibleIds);
    for (const prevId of prevIds) {
      if (!nextSet.has(prevId)) appStore.resetPlaybackColumn(prevId);
    }
    appStore.setActiveCompartments(visibleIds);
  }

  private _computeTimelineBpm(all: readonly CompartmentState[]): number {
    let maxBpm = 120;
    for (const c of all) {
      if (c.config.isActive && c.config.bpm > maxBpm) maxBpm = c.config.bpm;
    }
    return Math.min(400, maxBpm);
  }

  private _hasAnyActive(): boolean {
    return appStore.getAll().some(c => c.config.isActive);
  }

  private _findNextActiveBlock(afterBlockTailId: string | null): { active: CompartmentState[]; tailId: string } | null {
    const blocks = groupParallelItems(appStore.getAll(), c => Boolean(c.config.isParallel));
    if (blocks.length === 0) return null;
    const startBlockIdx = afterBlockTailId === null
      ? -1
      : blocks.findIndex(b => b.items.some(c => c.config.id === afterBlockTailId));
    for (let offset = 1; offset <= blocks.length; offset++) {
      const candidate = blocks[(startBlockIdx + offset) % blocks.length];
      const active = candidate.items.filter(c => c.config.isActive);
      if (active.length > 0) {
        return {
          active,
          tailId: candidate.items[candidate.items.length - 1].config.id,
        };
      }
    }
    return null;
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
