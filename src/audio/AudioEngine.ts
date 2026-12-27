/**
 * AudioEngine — Tone.js wrapper.
 * Equivalent to C# SynthInstrument + AudioPlaybackEngine.
 *
 * Design:
 * - One SynthPool per compartment (PolySynth + effects chain)
 * - Shared Tone.Destination
 * - Supports: playColumn, testNote (immediate), silence, dispose
 */

import * as Tone from 'tone';
import { rowToFrequency, rowToNoteName, type ScaleOptions } from '../core/ScaleBuilder';
import type { CompartmentConfig, NoteRange, WaveType } from '../core/types';
import { AudioFactory } from './AudioFactory';
import type { MatrixSynthNode } from './AudioFactory';
import { PROJECT_LIMITS } from '../core/ProjectLimits';

// Note duration when triggered (16th-note step for clean release without smearing)
const NOTE_DURATION = '16n';

interface SynthPool {
  synthNode: MatrixSynthNode;
  fxNode: Tone.ToneAudioNode | null;
  vol: Tone.Volume;
  disposed: boolean;
  ready: Promise<void>;
}

export class AudioEngine {
  private pools = new Map<string, SynthPool>();
  private _initialized = false;
  private _pending = new Map<string, { pool: SynthPool; cancel: () => void }>();

  constructor() {
    // Attempt early unlock of Web Audio context on the first screen tap
    // (Crucial for iOS Safari and some Android Emulators)
    const unlock = () => {
      if (!this._initialized) {
        Tone.start().then(() => {
          this._initialized = true;
          document.removeEventListener('pointerdown', unlock);
          document.removeEventListener('touchstart', unlock);
          document.removeEventListener('click', unlock);
        }).catch(() => {});
      }
    };
    // Passive true is important so it doesn't block scrolling
    document.addEventListener('pointerdown', unlock, { passive: true });
    document.addEventListener('touchstart', unlock, { passive: true });
    document.addEventListener('click', unlock, { passive: true });
  }

  /** Must be called after a user gesture (browser requirement) */
  async init(): Promise<void> {
    // Tone.start also resumes a previously initialized but suspended context.
    await Tone.start();
    this._initialized = true;
  }

  get initialized(): boolean { return this._initialized; }

  /** Probe both state and clock; some mobile contexts claim running while frozen. */
  async recoverAfterBackground(): Promise<boolean> {
    if (!this._initialized) return true;
    const context = Tone.getContext().rawContext as AudioContext;
    // Export owns an OfflineAudioContext temporarily; never reload because of it.
    if ('startRendering' in context || typeof context.resume !== 'function') return true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const resumed = await Promise.race([
        context.resume().then(() => true),
        new Promise<boolean>(resolve => { timeout = setTimeout(() => resolve(false), 1500); }),
      ]);
      if (!resumed || context.state !== 'running') return false;
      const before = context.currentTime;
      await new Promise(resolve => setTimeout(resolve, 100));
      return context.state === 'running' && context.currentTime > before;
    } catch { return false; }
    finally { clearTimeout(timeout); }
  }

  // ---- Pool lifecycle ----

  /** Create or recreate the synth pool for a compartment */
  createPool(config: CompartmentConfig): void {
    this.disposePool(config.id);
    const { synthNode, fxNode, volNode, ready } = AudioFactory.buildAudioChain(config, false);
    this.pools.set(config.id, { synthNode, fxNode, vol: volNode, disposed: false, ready });
  }

  /** Keep the working pool until its replacement has actually loaded. */
  async replacePool(config: CompartmentConfig): Promise<void> {
    this._pending.get(config.id)?.cancel();
    const chain = AudioFactory.buildAudioChain(config, false);
    const pool: SynthPool = { synthNode: chain.synthNode, fxNode: chain.fxNode, vol: chain.volNode, disposed: false, ready: chain.ready };
    let cancel!: () => void;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const cancelled = new Promise<never>((_, reject) => { cancel = () => reject(new Error('Audio replacement cancelled')); });
    const pending = { pool, cancel };
    this._pending.set(config.id, pending);
    try {
      await Promise.race([
        pool.ready, cancelled,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Audio resources timed out')), PROJECT_LIMITS.loadTimeoutMs);
        }),
      ]);
      if (this._pending.get(config.id) !== pending) throw new Error('Audio replacement superseded');
      this._dispose(this.pools.get(config.id));
      this.pools.set(config.id, pool);
    } catch (error) {
      this._dispose(pool);
      throw error;
    } finally {
      clearTimeout(timeout);
      if (this._pending.get(config.id) === pending) this._pending.delete(config.id);
    }
  }

  whenReady(id: string): Promise<void> {
    const pool = this.pools.get(id);
    return pool ? pool.ready : Promise.reject(new Error('Audio pool unavailable'));
  }

  /** Update volume without recreating the pool */
  setVolume(id: string, volume: number): void {
    const pool = this.pools.get(id);
    if (pool && !pool.disposed && Number.isFinite(volume)) {
      pool.vol.volume.value = Tone.gainToDb(Math.max(0, Math.min(1.5, volume)));
    }
  }

  disposePool(id: string): void {
    const pending = this._pending.get(id);
    this._pending.delete(id);
    pending?.cancel();
    if (pending) this._dispose(pending.pool);
    this._dispose(this.pools.get(id));
    this.pools.delete(id);
  }

  private _dispose(pool?: SynthPool): void {
    if (!pool || pool.disposed) return;
    pool.disposed = true;
    try { pool.synthNode.releaseAll(); } catch { /* continue releasing the chain */ }
    for (const node of [pool.synthNode, pool.fxNode, pool.vol]) {
      try { node?.dispose(); } catch { /* one failure must not leak the remaining nodes */ }
    }
  }

  disposeAll(): void {
    for (const id of new Set([...this.pools.keys(), ...this._pending.keys()])) this.disposePool(id);
  }

  // ---- Note playback ----

  /**
   * Play all active notes in the given column — called by PlaybackController.
   * `time` is an AudioContext time stamp (from Tone.js Transport callback).
   */
  playColumn(
    compartmentId: string,
    grid: boolean[][],
    col: number,
    noteRange: NoteRange,
    time?: number,
    durationSeconds?: number,
    options?: ScaleOptions & { sharps?: boolean[][] },
  ): void {
    const pool = this.pools.get(compartmentId);
    if (!pool || pool.disposed) return;

    const rows = grid[col]?.length ?? 0;
    const freqs: (number | string)[] = [];

    for (let row = 0; row < rows; row++) {
      if (grid[col][row]) {
        const sharp = Boolean(options?.sharps?.[col]?.[row]);
        const rowOpts: ScaleOptions | undefined = options
          ? {
              transpose: options.transpose,
              octaveOffset: options.octaveOffset,
              fullChromatic: options.fullChromatic,
              sharp,
            }
          : undefined;
        if (pool.synthNode instanceof Tone.Sampler) {
          freqs.push(rowToNoteName(noteRange, row, rowOpts));
        } else {
          freqs.push(rowToFrequency(noteRange, row, rowOpts));
        }
      }
    }

    if (freqs.length === 0) return;

    // Apply polyphony volume normalization (mirrors original logic to prevent master limiter crushing sine waves)
    const polyVol = freqs.length > 1 ? Tone.gainToDb(1 / freqs.length) : 0;

    try {
      if (time !== undefined) {
        pool.synthNode.triggerAttackRelease(freqs, durationSeconds ?? NOTE_DURATION, time, Math.pow(10, polyVol / 20));
      } else {
        pool.synthNode.triggerAttackRelease(freqs, NOTE_DURATION);
      }
    } catch (_) { /* audio context not ready */ }
  }

  /**
   * Immediately play a single note — called on grid cell click (test note).
   * Equivalent to C# Grid.TestPlayNote().
   */
  testNote(compartmentId: string, row: number, noteRange: NoteRange, options?: ScaleOptions): void {
    const pool = this.pools.get(compartmentId);
    if (!pool || pool.disposed) return;
    const freq = pool.synthNode instanceof Tone.Sampler
      ? rowToNoteName(noteRange, row, options)
      : rowToFrequency(noteRange, row, options);
    try {
      pool.synthNode.triggerAttackRelease(freq, NOTE_DURATION, Tone.now());
    } catch (_) { /* ignore */ }
  }

  silenceAll(): void {
    for (const pool of this.pools.values()) {
      if (!pool.disposed) {
        try { 
          if ('releaseAll' in pool.synthNode && typeof pool.synthNode.releaseAll === 'function') {
            pool.synthNode.releaseAll();
          }
        } catch (_) { /* ignore */ }
      }
    }
  }

  // ---- Helper ----


}

export const audioEngine = new AudioEngine();
