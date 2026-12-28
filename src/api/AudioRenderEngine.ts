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
import { AudioFactory } from '../audio/AudioFactory';
import type { AudioChain } from '../audio/AudioFactory';
import { ProjectSerializer } from '../codec/ProjectSerializer';
import { groupParallelItems, hasEffectiveParallelGroup } from '../core/ParallelGroups';
import { PROJECT_LIMITS } from '../core/ProjectLimits';
import { rowToFrequency } from '../core/ScaleBuilder';
import { NOTE_RANGE_ROWS } from '../core/types';
import { EXPORT_LIMITS } from '../export/ExportLimits';
import { ProjectId3 } from '../export/ProjectId3';
import { encodeWav } from '../export/WavEncoder';
import { SFX_PRESETS } from './SfxPresets';
import { compileBgmCompartments, type CompiledCompartment } from './TmxCodecHelper';
import type {
  OutputFormat,
  RenderRequest,
  RenderResultPayload,
  SfxLayerInput,
  SfxNoiseType,
} from './types';

const { sampleRate: RATE, channels: CHANNELS, bitRate: BIT_RATE } = EXPORT_LIMITS;

function setupLamejsGlobals(): void {
  const target = (typeof window !== 'undefined' ? window : globalThis) as Record<string, unknown>;
  Object.assign(target, { MPEGMode, Lame, BitStream });
  if (common && typeof common === 'object') Object.assign(target, common);
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function normalizeStereo(left: Float32Array, right: Float32Array, targetPeak = 0.92): void {
  let peak = 0;
  for (let i = 0; i < left.length; i++) {
    const a = Math.abs(left[i]);
    const b = Math.abs(right[i]);
    if (a > peak) peak = a;
    if (b > peak) peak = b;
  }
  if (peak <= 0.0001 || peak <= targetPeak) return;
  const scale = targetPeak / peak;
  for (let i = 0; i < left.length; i++) {
    left[i] *= scale;
    right[i] *= scale;
  }
}

function computeAudioMetrics(left: Float32Array, right: Float32Array): { peakDbfs: number; rmsDbfs: number } {
  let peak = 0;
  let sumSq = 0;
  const len = left.length;
  for (let i = 0; i < len; i++) {
    const l = left[i];
    const r = right[i];
    const abs = Math.max(Math.abs(l), Math.abs(r));
    if (abs > peak) peak = abs;
    sumSq += l * l + r * r;
  }
  const rms = len > 0 ? Math.sqrt(sumSq / (len * 2)) : 0;
  const toDbfs = (v: number) => (v > 1e-6 ? Number((20 * Math.log10(v)).toFixed(2)) : -120);
  return { peakDbfs: toDbfs(peak), rmsDbfs: toDbfs(rms) };
}

function encodeToMp3Bytes(left: Float32Array, right: Float32Array, tmxCode: string | null): Uint8Array {
  setupLamejsGlobals();
  const encoder = new Mp3Encoder(CHANNELS, RATE, BIT_RATE);
  const chunk = 1152;
  const pcmL = new Int16Array(chunk);
  const pcmR = new Int16Array(chunk);
  const parts: Uint8Array[] = [];

  if (tmxCode && tmxCode.length <= PROJECT_LIMITS.maxCodeLength) {
    parts.push(ProjectId3.create(tmxCode));
  }

  for (let offset = 0; offset < left.length; offset += chunk) {
    const count = Math.min(chunk, left.length - offset);
    for (let i = 0; i < count; i++) {
      const l = Math.max(-1, Math.min(1, left[offset + i]));
      const r = Math.max(-1, Math.min(1, right[offset + i]));
      pcmL[i] = l < 0 ? l * 0x8000 : l * 0x7fff;
      pcmR[i] = r < 0 ? r * 0x8000 : r * 0x7fff;
    }
    const encoded = encoder.encodeBuffer(pcmL.subarray(0, count), pcmR.subarray(0, count));
    if (encoded.length) parts.push(Uint8Array.from(encoded));
  }
  const final = encoder.flush();
  if (final.length) parts.push(Uint8Array.from(final));

  const totalLength = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(totalLength);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

async function waitForReady(ready: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Sample loading timed out')), PROJECT_LIMITS.loadTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function renderCompartmentAudio(comp: CompiledCompartment, renderSeconds: number): Promise<AudioBuffer> {
  const { config, grid, sharps } = comp.state;
  const context = new Tone.OfflineContext(CHANNELS, renderSeconds, RATE);
  let chain: AudioChain | undefined;
  try {
    context.transport.bpm.value = config.bpm;
    chain = AudioFactory.buildAudioChain(config, true, context);
    chain.volNode.toDestination();
    await waitForReady(chain.ready);

    const stepSeconds = 60 / (config.bpm * 4);
    for (let col = 0; col < config.width; col++) {
      const hits = comp.customHits.get(col) ?? [];
      const coveredRows = hits.length > 0 ? new Set(hits.map(h => h.row)) : null;
      const frequencies: number[] = [];
      for (let row = 0; row < NOTE_RANGE_ROWS[config.noteRange]; row++) {
        if (!grid[col][row] || coveredRows?.has(row)) continue;
        frequencies.push(
          rowToFrequency(config.noteRange, row, {
            transpose: config.transpose,
            octaveOffset: config.octaveOffset,
            fullChromatic: config.fullChromatic,
            sharp: Boolean(sharps?.[col]?.[row]),
          }),
        );
      }
      const totalVoices = hits.length + frequencies.length;
      if (totalVoices === 0) continue;
      const vel = 1 / totalVoices;
      for (const hit of hits) {
        chain.synthNode.triggerAttackRelease(hit.freq, stepSeconds * hit.durationSteps, col * stepSeconds, vel);
      }
      if (frequencies.length) {
        chain.synthNode.triggerAttackRelease(frequencies, stepSeconds, col * stepSeconds, vel);
      }
    }

    context.transport.start(0);
    const rendered = await context.render();
    const buffer = rendered.get();
    rendered.dispose();
    if (!buffer) throw new Error('Offline rendering returned empty audio');
    return buffer;
  } finally {
    for (const node of [chain?.synthNode, chain?.fxNode, chain?.volNode]) {
      try { node?.dispose(); } catch { /* ignore */ }
    }
    for (const node of [context.transport, context.destination, context.listener, context.draw, context]) {
      try { node.dispose(); } catch { /* ignore */ }
    }
  }
}

function createNoiseBuffer(ctx: BaseAudioContext, noiseType: SfxNoiseType, seconds: number): AudioBuffer {
  const length = Math.max(1, Math.ceil(seconds * ctx.sampleRate));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  // Deterministic LCG PRNG so generated SFX files are reproducible
  let seed = 0x13572468;
  const nextWhite = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  if (noiseType === 'white') {
    for (let i = 0; i < length; i++) data[i] = nextWhite();
  } else if (noiseType === 'brown') {
    let last = 0;
    for (let i = 0; i < length; i++) {
      last = (last + 0.04 * nextWhite()) / 1.04;
      data[i] = Math.max(-1, Math.min(1, last * 3.5));
    }
  } else {
    // Paul Kellet pink noise approximation
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < length; i++) {
      const white = nextWhite();
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      data[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11));
      b6 = white * 0.115926;
    }
  }
  return buffer;
}

async function renderBgm(req: Extract<RenderRequest, { mode: 'bgm' }>): Promise<RenderResultPayload> {
  const warnings: string[] = [];
  const format: OutputFormat = req.format ?? 'wav';
  const mixMode = req.mixMode ?? 'relay';
  const { compiled, globalLoop } = compileBgmCompartments(req, warnings);

  const plans = compiled.map((c) => {
    const loopSeconds = (c.state.config.width * 60) / (c.state.config.bpm * 4);
    const tailSeconds = AudioFactory.calculateTailSeconds(c.state.config);
    const loopSamples = Math.round(loopSeconds * RATE);
    return {
      startSamples: mixMode === 'layer' ? Math.round(c.startSeconds * RATE) : 0,
      loopSamples,
      loopCount: c.loopCount,
      renderSeconds: loopSeconds + tailSeconds,
      renderSamples: Math.ceil((loopSeconds + tailSeconds) * RATE),
      tailSamples: Math.ceil(tailSeconds * RATE),
    };
  });

  let cycleSamples = 0;
  let totalSamples = 0;
  if (mixMode === 'relay') {
    const blocks = groupParallelItems(compiled, c => Boolean(c.state.config.isParallel));
    let blockStartSample = 0;
    for (const block of blocks) {
      let blockMaxLoop = 0;
      for (let k = 0; k < block.items.length; k++) {
        const plan = plans[block.startIndex + k];
        plan.startSamples = blockStartSample;
        const barSpan = plan.loopSamples * plan.loopCount;
        if (barSpan > blockMaxLoop) blockMaxLoop = barSpan;
      }
      blockStartSample += blockMaxLoop;
    }
    cycleSamples = blockStartSample;
    const maxEndInCycle = Math.max(cycleSamples, ...plans.map((p) => p.startSamples + p.loopSamples * (p.loopCount - 1) + p.renderSamples));
    totalSamples = (globalLoop - 1) * cycleSamples + maxEndInCycle;
  } else {
    cycleSamples = Math.max(...plans.map((p) => p.startSamples + p.loopSamples * p.loopCount));
    const maxEndInCycle = Math.max(...plans.map((p) => p.startSamples + p.loopSamples * (p.loopCount - 1) + p.renderSamples));
    totalSamples = (globalLoop - 1) * cycleSamples + maxEndInCycle;
  }

  const durationSeconds = totalSamples / RATE;
  const maxRenderSamples = Math.max(...plans.map(p => p.renderSamples));
  const estimatedBytes =
    totalSamples * CHANNELS * 4 +
    maxRenderSamples * CHANNELS * 4 * 2 +
    EXPORT_LIMITS.fixedOverheadBytes;

  if (durationSeconds > EXPORT_LIMITS.maxDurationSeconds || estimatedBytes > EXPORT_LIMITS.maxEstimatedBytes) {
    throw new Error(`Audio duration (${durationSeconds.toFixed(1)}s) exceeds budget (${EXPORT_LIMITS.maxDurationSeconds}s max)`);
  }

  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  const mixBufferAt = (srcL: Float32Array, srcR: Float32Array, bufLen: number, offset: number) => {
    const copyLen = Math.min(bufLen, totalSamples - offset);
    for (let s = 0; s < copyLen; s++) {
      left[offset + s] += srcL[s];
      right[offset + s] += srcR[s];
    }
  };

  for (let i = 0; i < compiled.length; i++) {
    const buffer = await renderCompartmentAudio(compiled[i], plans[i].renderSeconds);
    const srcL = buffer.getChannelData(0);
    const srcR = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : srcL;
    const plan = plans[i];

    for (let g = 0; g < globalLoop; g++) {
      const cycleBase = g * cycleSamples;
      const trackBase = cycleBase + plan.startSamples;
      for (let k = 0; k < plan.loopCount; k++) {
        mixBufferAt(srcL, srcR, buffer.length, trackBase + k * plan.loopSamples);
      }
    }
  }

  const usesParallel = hasEffectiveParallelGroup(compiled, c => Boolean(c.state.config.isParallel));
  if (req.normalize ?? (mixMode === 'layer' || usesParallel)) {
    normalizeStereo(left, right, 0.92);
  }

  let tmxCode: string | null = null;
  try {
    tmxCode = ProjectSerializer.serialize(compiled.map(c => c.state));
  } catch {
    tmxCode = null;
  }

  const bytes = format === 'mp3'
    ? encodeToMp3Bytes(left, right, tmxCode)
    : encodeWav(left, right, RATE);
  const metrics = computeAudioMetrics(left, right);

  return {
    audioBase64: uint8ToBase64(bytes),
    format,
    durationSeconds: Number(durationSeconds.toFixed(3)),
    sampleRate: RATE,
    channels: CHANNELS,
    byteLength: bytes.length,
    ...metrics,
    tmxCode,
    warnings,
  };
}

async function renderSfx(req: Extract<RenderRequest, { mode: 'sfx' }>): Promise<RenderResultPayload> {
  const warnings: string[] = [];
  const format: OutputFormat = req.format ?? 'wav';
  const presetLayers = req.preset ? SFX_PRESETS[req.preset]?.layers : undefined;
  if (req.preset && !presetLayers) {
    throw new Error(`Unknown sfx preset: ${req.preset}`);
  }
  const layers: SfxLayerInput[] = req.layers?.length ? req.layers : (presetLayers ?? []);
  if (!layers.length) {
    throw new Error('Either preset or non-empty layers[] is required for sfx mode');
  }

  const tailMs = Math.max(10, Math.min(2000, req.tailMs ?? 60));
  const maxEndMs = Math.max(...layers.map(l => (l.startTimeMs ?? 0) + l.durationMs + (l.releaseMs ?? 20)));
  const durationSeconds = Math.min(30, Math.max(0.05, (maxEndMs + tailMs) / 1000));
  const totalSamples = Math.ceil(durationSeconds * RATE);

  const context = new Tone.OfflineContext(CHANNELS, durationSeconds, RATE);
  try {
    const raw = context.rawContext as OfflineAudioContext;
    for (const layer of layers) {
      const start = Math.max(0, (layer.startTimeMs ?? 0) / 1000);
      const dur = Math.max(0.005, layer.durationMs / 1000);
      const attack = Math.max(0.001, (layer.attackMs ?? 2) / 1000);
      const release = Math.max(0.005, (layer.releaseMs ?? 15) / 1000);
      const sustain = Math.max(0.0001, Math.min(1, layer.sustain ?? 0.05));
      const gainLevel = Math.max(0, Math.min(1.5, layer.gain ?? 0.7));

      const amp = raw.createGain();
      amp.gain.setValueAtTime(0.0001, start);
      amp.gain.linearRampToValueAtTime(gainLevel, start + attack);
      const bodyEnd = start + dur;
      amp.gain.exponentialRampToValueAtTime(Math.max(0.0001, gainLevel * sustain), Math.max(start + attack + 0.002, bodyEnd));
      amp.gain.linearRampToValueAtTime(0.0001, bodyEnd + release);

      let tailNode: AudioNode = amp;
      if (layer.filterType) {
        const filter = raw.createBiquadFilter();
        filter.type = layer.filterType;
        filter.Q.setValueAtTime(layer.filterQ ?? 1.2, start);
        const f0 = Math.max(20, layer.filterFreqStart ?? 2400);
        const f1 = Math.max(20, layer.filterFreqEnd ?? f0);
        filter.frequency.setValueAtTime(f0, start);
        if (f1 !== f0) {
          filter.frequency.exponentialRampToValueAtTime(f1, bodyEnd);
        }
        filter.connect(amp);
        tailNode = filter;
      }

      amp.connect(raw.destination);

      if (layer.type === 'noise') {
        const noise = raw.createBufferSource();
        noise.buffer = createNoiseBuffer(raw, layer.noiseType ?? 'white', dur + release + 0.05);
        noise.connect(tailNode);
        noise.start(start);
        noise.stop(bodyEnd + release + 0.01);
      } else {
        const osc = raw.createOscillator();
        osc.type = layer.wave ?? (layer.type === 'membrane' ? 'triangle' : 'square');
        const f0 = Math.max(20, layer.freqStart ?? 440);
        const f1 = Math.max(20, layer.freqEnd ?? f0);
        osc.frequency.setValueAtTime(f0, start);
        if (f1 !== f0) {
          if (layer.sweepCurve === 'linear') {
            osc.frequency.linearRampToValueAtTime(f1, bodyEnd);
          } else {
            osc.frequency.exponentialRampToValueAtTime(f1, bodyEnd);
          }
        }
        osc.connect(tailNode);
        osc.start(start);
        osc.stop(bodyEnd + release + 0.01);
      }
    }

    const rendered = await context.render();
    const buffer = rendered.get();
    rendered.dispose();
    if (!buffer) throw new Error('Offline SFX rendering returned empty audio');

    const srcL = buffer.getChannelData(0);
    const srcR = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : srcL;
    const left = new Float32Array(totalSamples);
    const right = new Float32Array(totalSamples);
    const len = Math.min(buffer.length, totalSamples);
    left.set(srcL.subarray(0, len));
    right.set(srcR.subarray(0, len));

    if (req.normalize ?? true) {
      normalizeStereo(left, right, 0.9);
    }

    const bytes = format === 'mp3'
      ? encodeToMp3Bytes(left, right, null)
      : encodeWav(left, right, RATE);
    const metrics = computeAudioMetrics(left, right);

    return {
      audioBase64: uint8ToBase64(bytes),
      format,
      durationSeconds: Number((totalSamples / RATE).toFixed(3)),
      sampleRate: RATE,
      channels: CHANNELS,
      byteLength: bytes.length,
      ...metrics,
      tmxCode: null,
      warnings,
    };
  } finally {
    for (const node of [context.transport, context.destination, context.listener, context.draw, context]) {
      try { node.dispose(); } catch { /* ignore */ }
    }
  }
}

export async function renderAudioRequest(req: RenderRequest): Promise<RenderResultPayload> {
  if (req.mode === 'sfx') return renderSfx(req);
  if (req.mode === 'bgm') return renderBgm(req);
  throw new Error(`Unsupported render mode: ${(req as { mode?: string }).mode}`);
}
