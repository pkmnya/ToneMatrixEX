/** Snapshot → isolated renders → overlapping mix → cooperative MP3 encoding. */
import * as Tone from 'tone';
// @ts-ignore — lamejs has no bundled types
import { Mp3Encoder } from 'lamejs';
// @ts-ignore
import MPEGMode from 'lamejs/src/js/MPEGMode.js';
// @ts-ignore
import Lame from 'lamejs/src/js/Lame.js';
// @ts-ignore
import BitStream from 'lamejs/src/js/BitStream.js';
// @ts-ignore
import common from 'lamejs/src/js/common.js';
import { rowToFrequency } from '../core/ScaleBuilder';
import type { CompartmentState } from '../core/types';
import { NOTE_RANGE_ROWS } from '../core/types';
import { ProjectSerializer } from '../codec/ProjectSerializer';
import { PROJECT_LIMITS } from '../core/ProjectLimits';
import { AudioFactory } from '../audio/AudioFactory';
import type { AudioChain } from '../audio/AudioFactory';
import { groupParallelItems } from '../core/ParallelGroups';
import { EXPORT_LIMITS } from './ExportLimits';
import { ProjectId3 } from './ProjectId3';
import { ExportError } from './ExportError';
export { ExportError } from './ExportError';

function setupLamejsGlobals(): void {
  const target = (typeof window !== 'undefined' ? window : globalThis) as Record<string, unknown>;
  Object.assign(target, { MPEGMode, Lame, BitStream });
  if (common && typeof common === 'object') Object.assign(target, common);
}
export interface ExportProgress {
  compartmentIndex: number;
  total: number;
  phase: 'rendering' | 'encoding' | 'done';
  ratio?: number;
}
export type ProgressCallback = (progress: ExportProgress) => void;
interface RenderPlan { startSamples: number; loopSamples: number; renderSamples: number }
export interface ExportEstimate {
  durationSeconds: number;
  estimatedBytes: number;
  totalSamples: number;
  parts: RenderPlan[];
}
const { sampleRate: RATE, channels: CHANNELS, bitRate: BIT_RATE } = EXPORT_LIMITS;
const yieldTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));
function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
}

export class Mp3Exporter {
  private static _busy = false;

  /** All compartments are included regardless of isActive. */
  static async exportAll(compartments: readonly CompartmentState[], progress?: ProgressCallback, signal?: AbortSignal): Promise<void> {
    const blob = await this.createMp3(compartments, progress, signal);
    checkCancelled(signal);
    this._triggerDownload(blob, `tonematrix-export-${Date.now()}.mp3`);
  }

  /** Shared by the download UI and browser regression checks. */
  static async createMp3(compartments: readonly CompartmentState[], progress?: ProgressCallback, signal?: AbortSignal): Promise<Blob> {
    if (this._busy) throw new ExportError('busy');
    this._busy = true;
    try {
      checkCancelled(signal);
      const { snapshot, code } = this._snapshot(compartments);
      const estimate = this.estimate(snapshot);
      if (estimate.durationSeconds > EXPORT_LIMITS.maxDurationSeconds || estimate.estimatedBytes > EXPORT_LIMITS.maxEstimatedBytes) throw new ExportError('budget');
      const left = new Float32Array(estimate.totalSamples), right = new Float32Array(estimate.totalSamples);
      for (let i = 0; i < snapshot.length; i++) {
        checkCancelled(signal);
        progress?.({ compartmentIndex: i, total: snapshot.length, phase: 'rendering' });
        const buffer = await this._renderCompartment(snapshot[i], estimate.parts[i], signal);
        await this._mix(buffer, left, right, estimate.parts[i].startSamples, signal);
      }
      checkCancelled(signal);
      const blob = await this._encodeToMp3(left, right, code, snapshot.length, progress, signal);
      checkCancelled(signal);
      progress?.({ compartmentIndex: snapshot.length - 1, total: snapshot.length, phase: 'done' });
      return blob;
    } finally { this._busy = false; }
  }

  static estimate(compartments: readonly CompartmentState[]): ExportEstimate {
    if (!compartments.length) throw new ExportError('invalid');
    const blocks = groupParallelItems(compartments, c => Boolean(c.config.isParallel));
    const parts: RenderPlan[] = new Array(compartments.length);
    let blockStartSample = 0;
    for (const block of blocks) {
      let blockMaxLoop = 0;
      block.items.forEach(({ config }, idx) => {
        const loopSeconds = config.width * 60 / (config.bpm * 4);
        const loopSamples = Math.round(loopSeconds * RATE);
        const renderSamples = Math.ceil((loopSeconds + AudioFactory.calculateTailSeconds(config)) * RATE);
        parts[block.startIndex + idx] = { startSamples: blockStartSample, loopSamples, renderSamples };
        if (loopSamples > blockMaxLoop) blockMaxLoop = loopSamples;
      });
      blockStartSample += blockMaxLoop;
    }
    const totalSamples = Math.max(blockStartSample, ...parts.map(part => part.startSamples + part.renderSamples));
    const durationSeconds = totalSamples / RATE;
    // Output mix + largest render/internal copy + MP3 parts/Blob copies + sample/node reserve.
    const estimatedBytes = totalSamples * CHANNELS * 4 + Math.max(...parts.map(part => part.renderSamples)) * CHANNELS * 4 * 2 +
      Math.ceil(durationSeconds * BIT_RATE * 1000 / 8) * 2 + EXPORT_LIMITS.fixedOverheadBytes + 128 * 1024;
    if (!Number.isSafeInteger(totalSamples) || totalSamples <= 0 || !Number.isFinite(estimatedBytes)) throw new ExportError('invalid');
    return { durationSeconds, estimatedBytes, totalSamples, parts };
  }

  private static _snapshot(compartments: readonly CompartmentState[]): { snapshot: CompartmentState[]; code: string } {
    try {
      if (!compartments.length || compartments.length > PROJECT_LIMITS.maxCompartments) throw new Error();
      let cells = 0;
      for (const { config, grid } of compartments) {
        const rows = Object.hasOwn(NOTE_RANGE_ROWS, config.noteRange) ? NOTE_RANGE_ROWS[config.noteRange] : 0;
        if (!rows || !Number.isInteger(config.width) || config.width < 1 || config.width > PROJECT_LIMITS.maxColumns || !Array.isArray(grid) || grid.length !== config.width) throw new Error();
        cells += config.width * rows;
        if (cells > PROJECT_LIMITS.maxCells) throw new Error();
        for (const column of grid) {
          if (!Array.isArray(column) || column.length !== rows) throw new Error();
          for (const cell of column) if (typeof cell !== 'boolean') throw new Error();
        }
      }
      // Canonicalise exactly once: render and embedded text share the same immutable copy.
      const code = ProjectSerializer.serialize(compartments);
      const snapshot = ProjectSerializer.deserialize(code);
      if (!snapshot) throw new Error();
      return { code, snapshot };
    } catch { throw new ExportError('invalid'); }
  }

  private static async _renderCompartment(comp: CompartmentState, plan: RenderPlan, signal?: AbortSignal): Promise<AudioBuffer> {
    checkCancelled(signal);
    const { config, grid, sharps } = comp;
    const context = new Tone.OfflineContext(CHANNELS, plan.renderSamples / RATE, RATE);
    let chain: AudioChain | undefined;
    try {
      context.transport.bpm.value = config.bpm;
      // Pass the context to every node; never set or hold Tone's global context.
      chain = AudioFactory.buildAudioChain(config, true, context);
      chain.volNode.toDestination();
      await this._waitForSamples(chain.ready, signal);
      const stepSeconds = 60 / (config.bpm * 4);
      for (let col = 0; col < config.width; col++) {
        const frequencies: number[] = [];
        for (let row = 0; row < NOTE_RANGE_ROWS[config.noteRange]; row++) {
          if (grid[col][row]) {
            frequencies.push(
              rowToFrequency(config.noteRange, row, {
                transpose: config.transpose,
                octaveOffset: config.octaveOffset,
                fullChromatic: config.fullChromatic,
                sharp: Boolean(sharps?.[col]?.[row]),
              }),
            );
          }
        }
        if (frequencies.length) chain.synthNode.triggerAttackRelease(frequencies, stepSeconds, col * stepSeconds, 1 / frequencies.length);
      }
      checkCancelled(signal);
      context.transport.start(0);
      // Native offline rendering is not abortable: retain ownership until it settles.
      const rendered = await context.render();
      const buffer = rendered.get();
      rendered.dispose();
      checkCancelled(signal);
      if (!buffer) throw new Error('Offline rendering returned no audio');
      return buffer;
    } finally {
      for (const node of [chain?.synthNode, chain?.fxNode, chain?.volNode]) {
        try { node?.dispose(); } catch { /* release the remaining nodes */ }
      }
      // OfflineContext.close is a no-op; release its singletons explicitly, too.
      for (const node of [context.transport, context.destination, context.listener, context.draw, context]) {
        try { node.dispose(); } catch { /* continue independent cleanup */ }
      }
    }
  }

  private static async _waitForSamples(ready: Promise<void>, signal?: AbortSignal): Promise<void> {
    checkCancelled(signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      await Promise.race([ready, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ExportError('timeout')), PROJECT_LIMITS.loadTimeoutMs);
        abort = () => reject(new DOMException('Export cancelled', 'AbortError'));
        signal?.addEventListener('abort', abort, { once: true });
      })]);
    } finally {
      clearTimeout(timer);
      if (abort) signal?.removeEventListener('abort', abort);
    }
    checkCancelled(signal);
  }

  private static async _mix(buffer: AudioBuffer, left: Float32Array, right: Float32Array, offset: number, signal?: AbortSignal): Promise<void> {
    const sourceL = buffer.getChannelData(0), sourceR = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : sourceL;
    const length = Math.min(buffer.length, left.length - offset);
    for (let start = 0; start < length; start += 131072) {
      checkCancelled(signal);
      const end = Math.min(start + 131072, length);
      for (let i = start; i < end; i++) { left[offset + i] += sourceL[i]; right[offset + i] += sourceR[i]; }
      await yieldTask();
    }
  }

  private static async _encodeToMp3(left: Float32Array, right: Float32Array, code: string, total: number, progress?: ProgressCallback, signal?: AbortSignal): Promise<Blob> {
    setupLamejsGlobals();
    const encoder = new Mp3Encoder(CHANNELS, RATE, BIT_RATE), chunk = 1152;
    const pcmL = new Int16Array(chunk), pcmR = new Int16Array(chunk);
    const parts: Uint8Array[] = [ProjectId3.create(code)];
    for (let offset = 0; offset < left.length; offset += chunk) {
      checkCancelled(signal);
      const count = Math.min(chunk, left.length - offset);
      for (let i = 0; i < count; i++) {
        const l = Math.max(-1, Math.min(1, left[offset + i])), r = Math.max(-1, Math.min(1, right[offset + i]));
        pcmL[i] = l < 0 ? l * 0x8000 : l * 0x7fff; pcmR[i] = r < 0 ? r * 0x8000 : r * 0x7fff;
      }
      const encoded = encoder.encodeBuffer(pcmL.subarray(0, count), pcmR.subarray(0, count));
      if (encoded.length) parts.push(Uint8Array.from(encoded));
      if ((offset / chunk + 1) % 16 === 0 || offset + count === left.length) {
        progress?.({ compartmentIndex: total - 1, total, phase: 'encoding', ratio: (offset + count) / left.length });
        await yieldTask();
      }
    }
    checkCancelled(signal);
    const final = encoder.flush();
    if (final.length) parts.push(Uint8Array.from(final));
    return new Blob(parts as BlobPart[], { type: 'audio/mpeg' });
  }

  static extractStateFromMp3(buffer: ArrayBuffer): string | null { return ProjectId3.read(buffer); }
  private static _triggerDownload(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob), link = document.createElement('a');
    try {
      link.href = url; link.download = filename; link.style.display = 'none';
      document.body.appendChild(link); link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }
}
