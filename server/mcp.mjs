#!/usr/bin/env node
/**
 * ToneMatrixEX Stdio MCP Server
 * Implements Model Context Protocol (JSON-RPC 2.0 over newline-delimited stdio)
 * reusing the existing Vite + headless Web Audio render worker cleanly.
 */
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  startApiServer,
  validateAndResolveOutputPath,
  writeAudioAtomically,
} from './index.mjs';
import { loadNodeSampleBank } from './sampleBank.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const PROTOCOL_VERSION = '2024-11-05';

export const MCP_TOOLS = [
  {
    name: 'list_audio_capabilities',
    description:
      'List all supported ToneMatrixEX waveTypes (sine/sawtooth/square/triangle/piano/musicbox/noise/drum), fxTypes (none/sustain/pingpong/chorus/phaser/tremolo/punch/drop/rise), noteRanges, mixModes, output formats, and built-in FC/retro sfxPresets.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'encode_tmx',
    description:
      'Compile compartments[] (including optional isParallel, transpose, octaveOffset, fullChromatic, and sharps) into a canonical TMX_v3, TMX_v4, or TMX_v5 project code without launching audio rendering.',
    inputSchema: {
      type: 'object',
      required: ['compartments'],
      properties: {
        compartments: {
          type: 'array',
          minItems: 1,
          items: { type: 'object' },
          description: 'Array of compartment specs: { label?, bpm?, noteRange?, width?, waveType?, fxType?, volume?, isActive?, isParallel?, transpose?, octaveOffset?, fullChromatic?, freePitch?, grid?, sharps?, notes?: [{ step, note, row?, durationSteps? }] }',
        },
      },
    },
  },
  {
    name: 'decode_tmx',
    description:
      'Decode a TMX_v3, TMX_v4, or TMX_v5 project string into structured compartments and note events for inspection or remixing.',
    inputSchema: {
      type: 'object',
      required: ['tmxCode'],
      properties: {
        tmxCode: { type: 'string', description: 'Valid TMX_v3|..., TMX_v4|..., or TMX_v5|... project string' },
      },
    },
  },
  {
    name: 'compile_tmx_stream',
    description:
      'Compile a TMX_v3/v4/v5 code or compartments[] into an ultra-compact, sequential zero-lookahead TMX_s1| binary playback stream (CHORD_U64 anti-bloat + short waits) without launching a browser.',
    inputSchema: {
      type: 'object',
      properties: {
        tmxCode: { type: 'string' },
        compartments: { type: 'array', items: { type: 'object' } },
        loop: { type: 'boolean', description: 'Emit looping stream flag (default true)' },
        ticksPerSec: { type: 'integer', minimum: 50, maximum: 2000 },
      },
    },
  },
  {
    name: 'compile_animalese',
    description:
      'Generate Animal Crossing-style pitch-based pseudo-speech as a compact TMX_s1| stream (and optionally render directly to a .wav file with zero external TTS or browser).',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', minLength: 1 },
        preset: { type: 'string', enum: ['cute_high', 'normal', 'deep_gruff', 'robot'] },
        basePitchHz: { type: 'number', minimum: 90, maximum: 1100 },
        speed: { type: 'number', minimum: 0.5, maximum: 2.2 },
        ch: { type: 'integer', minimum: 0, maximum: 15 },
        duckBgmMask: { type: 'integer', minimum: 0, maximum: 65535 },
        outputPath: { type: 'string', description: 'Optional .wav output path to synthesize immediately' },
      },
    },
  },
  {
    name: 'render_stream_mix',
    description:
      'Mix multiple simultaneous TMX_s1| streams (looping BGM + staggered SFX + Animalese speech with channel ducking) into a local .wav using the fixed-voice StreamMixer without launching Chromium.',
    inputSchema: {
      type: 'object',
      required: ['tracks', 'durationSeconds', 'outputPath'],
      properties: {
        tracks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              streamCode: { type: 'string' },
              tmxCode: { type: 'string' },
              sfxPreset: { type: 'string' },
              loop: { type: 'boolean' },
              gain: { type: 'number', minimum: 0, maximum: 2.0 },
              startSeconds: { type: 'number', minimum: 0 },
            },
          },
        },
        durationSeconds: { type: 'number', minimum: 0.1, maximum: 180 },
        sampleRate: { type: 'integer', minimum: 8000, maximum: 96000 },
        maxVoices: { type: 'integer', minimum: 4, maximum: 128 },
        normalize: { type: 'boolean' },
        useSamples: { type: 'boolean', description: 'Use real PCM sample tables for piano/musicbox when available (default true)' },
        outputPath: { type: 'string', description: 'Absolute .wav file path' },
      },
    },
  },
  {
    name: 'export_suno_reference',
    description:
      'Build a Suno-ready style prompt, structure tag, BPM/Key analysis, and TMX_s1| stream from tmxCode or compartments[], and optionally render a loop-extended reference .wav with piano timbre neutralization (zero browser required).',
    inputSchema: {
      type: 'object',
      properties: {
        tmxCode: { type: 'string' },
        compartments: { type: 'array', items: { type: 'object' } },
        neutralPiano: { type: 'boolean', description: 'Neutralize harsh chiptune waves (square/sawtooth -> piano, drop/rise/punch -> sustain on melodic tracks). Default true.' },
        targetMinSeconds: { type: 'number', minimum: 8, maximum: 45 },
        maxSeconds: { type: 'number', minimum: 8, maximum: 60 },
        moodHint: { type: 'string' },
        genreHint: { type: 'string' },
        sampleRate: { type: 'integer', minimum: 8000, maximum: 96000 },
        useSamples: { type: 'boolean', description: 'Use real piano/musicbox PCM sample tables (default true)' },
        outputPath: { type: 'string', description: 'Optional .wav destination path to synthesize and save the Suno reference audio' },
      },
    },
  },
  {
    name: 'render_sfx',
    description:
      'Render a retro/FC/modern game sound effect to a local .wav or .mp3 file using either a built-in preset (fc_shoot, fc_laser, fc_explosion, fc_jump, fc_coin, fc_hit, fc_powerup, sword_slash, ui_confirm) or layered custom synthesis (osc/noise/membrane + filter/envelope), and return duration and dBFS volume metrics.',
    inputSchema: {
      type: 'object',
      required: ['outputPath'],
      properties: {
        outputPath: { type: 'string', description: 'Absolute or relative destination path ending in .wav or .mp3' },
        format: { type: 'string', enum: ['wav', 'mp3'] },
        preset: {
          type: 'string',
          enum: ['fc_shoot', 'fc_laser', 'fc_explosion', 'fc_jump', 'fc_coin', 'fc_hit', 'fc_powerup', 'sword_slash', 'ui_confirm'],
        },
        layers: {
          type: 'array',
          items: {
            type: 'object',
            required: ['type', 'durationMs'],
            properties: {
              type: { type: 'string', enum: ['osc', 'noise', 'membrane'] },
              wave: { type: 'string', enum: ['square', 'triangle', 'sawtooth', 'sine'] },
              noiseType: { type: 'string', enum: ['white', 'pink', 'brown'] },
              startTimeMs: { type: 'number' },
              durationMs: { type: 'number' },
              freqStart: { type: 'number' },
              freqEnd: { type: 'number' },
              sweepCurve: { type: 'string', enum: ['exponential', 'linear'] },
              filterType: { type: 'string', enum: ['lowpass', 'highpass', 'bandpass'] },
              filterFreqStart: { type: 'number' },
              filterFreqEnd: { type: 'number' },
              filterQ: { type: 'number' },
              attackMs: { type: 'number' },
              sustain: { type: 'number' },
              releaseMs: { type: 'number' },
              gain: { type: 'number' },
            },
          },
        },
        tailMs: { type: 'number' },
        normalize: { type: 'boolean' },
      },
    },
  },
  {
    name: 'render_bgm',
    description:
      'Render single-track or multi-track BGM (.wav or .mp3) from compartments[] or tmxCode. Supports independent BPMs, TMX_v4 isParallel barrier grouping in relay mode, layer mode, loop counts, freePitch, and embeds TMX_v3/v4 state in MP3 ID3 tags.',
    inputSchema: {
      type: 'object',
      required: ['outputPath'],
      properties: {
        outputPath: { type: 'string', description: 'Absolute or relative destination path ending in .wav or .mp3' },
        format: { type: 'string', enum: ['wav', 'mp3'] },
        mixMode: { type: 'string', enum: ['relay', 'layer'], default: 'relay' },
        loop: { type: 'integer', minimum: 1, maximum: 64 },
        normalize: { type: 'boolean' },
        tmxCode: { type: 'string' },
        compartments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              bpm: { type: 'number', minimum: 30, maximum: 400 },
              noteRange: { type: 'string', enum: ['pentatonic', 'diatonic', 'chromatic'] },
              width: { type: 'integer', minimum: 1, maximum: 512 },
              waveType: { type: 'string', enum: ['sine', 'sawtooth', 'square', 'triangle', 'piano', 'musicbox', 'noise', 'drum'] },
              fxType: { type: 'string', enum: ['none', 'sustain', 'pingpong', 'chorus', 'phaser', 'tremolo', 'punch', 'drop', 'rise'] },
              volume: { type: 'number', minimum: 0, maximum: 1.5 },
              isActive: { type: 'boolean' },
              isParallel: { type: 'boolean' },
              transpose: { type: 'integer', minimum: -12, maximum: 12 },
              octaveOffset: { type: 'integer', minimum: -2, maximum: 2 },
              fullChromatic: { type: 'boolean' },
              loop: { type: 'integer', minimum: 1, maximum: 64 },
              startSeconds: { type: 'number', minimum: 0 },
              freePitch: { type: 'boolean' },
              grid: { type: 'array' },
              sharps: { type: 'array' },
              notes: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['step'],
                  properties: {
                    step: { type: 'integer', minimum: 0 },
                    note: {},
                    row: {},
                    durationSteps: { type: 'integer', minimum: 1 },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
];

export function createMcpHandler({ callTool, serverInfo }) {
  const info = serverInfo ?? { name: 'tonematrix-audio', version: '1.0.0' };

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (typeof method !== 'string') {
      return isNotification ? null : { jsonrpc: '2.0', id, error: { code: -32600, message: 'Missing method' } };
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    try {
      if (method === 'initialize') {
        const clientVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: info,
            instructions:
              'ToneMatrixEX local audio synthesizer MCP. Supports list_audio_capabilities, encode_tmx/decode_tmx (TMX_v3/v4/v5), render_sfx/render_bgm, plus zero-browser compile_tmx_stream, compile_animalese, render_stream_mix (TMX_s1|), and export_suno_reference.',
          },
        };
      }

      if (method === 'ping') {
        return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const args = params?.arguments ?? {};
        if (typeof toolName !== 'string' || !MCP_TOOLS.some(t => t.name === toolName)) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown tool: ${String(toolName)}` },
          };
        }
        try {
          const data = await callTool(toolName, args);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              structuredContent: data,
            },
          };
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: err?.message ?? String(err) }],
            },
          };
        }
      }

      if (isNotification) return null;
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (err) {
      if (isNotification) return null;
      return { jsonrpc: '2.0', id, error: { code: -32603, message: err?.message ?? String(err) } };
    }
  };
}

function createRuntimeBackend() {
  let instancePromise = null;
  let codecModulePromise = null;
  let streamModulesPromise = null;

  const ensureServer = async () => {
    if (!instancePromise) {
      instancePromise = startApiServer({ host: '127.0.0.1', port: 0, eagerBoot: false });
    }
    return instancePromise;
  };

  const getCodecHelper = async () => {
    const instance = await ensureServer();
    if (!codecModulePromise) {
      codecModulePromise = instance.vite.ssrLoadModule('/src/api/TmxCodecHelper.ts');
    }
    return codecModulePromise;
  };

  const getStreamModules = async () => {
    const instance = await ensureServer();
    if (!streamModulesPromise) {
      streamModulesPromise = Promise.all([
        instance.vite.ssrLoadModule('/src/stream/TmxStream.ts'),
        instance.vite.ssrLoadModule('/src/stream/StreamMixer.ts'),
        instance.vite.ssrLoadModule('/src/stream/SampleBank.ts'),
        instance.vite.ssrLoadModule('/src/stream/Animalese.ts'),
        instance.vite.ssrLoadModule('/src/codec/ProjectSerializer.ts'),
        instance.vite.ssrLoadModule('/src/export/WavEncoder.ts'),
        instance.vite.ssrLoadModule('/src/export/SunoExporter.ts'),
      ]).then(([tmxStream, streamMixer, sampleBankMod, animalese, serializer, wavEncoder, sunoExporter]) => ({
        tmxStream,
        streamMixer,
        sampleBankMod,
        animalese,
        serializer,
        wavEncoder,
        sunoExporter,
      }));
    }
    return streamModulesPromise;
  };

  const callTool = async (name, args) => {
    if (name === 'list_audio_capabilities') {
      const mod = await getCodecHelper();
      return mod.getAudioCapabilities();
    }
    if (name === 'encode_tmx') {
      const mod = await getCodecHelper();
      return mod.encodeBgmToTmx(args);
    }
    if (name === 'decode_tmx') {
      if (typeof args?.tmxCode !== 'string') throw new Error('tmxCode is required');
      const mod = await getCodecHelper();
      return mod.decodeTmxSummary(args.tmxCode);
    }
    if (name === 'compile_tmx_stream') {
      const mods = await getStreamModules();
      let states;
      let sourceCode;
      if (typeof args?.tmxCode === 'string' && args.tmxCode.trim()) {
        sourceCode = args.tmxCode.trim();
        states = mods.serializer.ProjectSerializer.deserialize(sourceCode);
        if (!states) throw new Error('Invalid tmxCode format');
      } else if (Array.isArray(args?.compartments) && args.compartments.length > 0) {
        const helper = await getCodecHelper();
        const encoded = helper.encodeBgmToTmx({ compartments: args.compartments });
        sourceCode = encoded.tmxCode;
        states = mods.serializer.ProjectSerializer.deserialize(sourceCode);
      } else {
        throw new Error('Either tmxCode or compartments[] is required');
      }
      const res = mods.tmxStream.compileProjectToTmxStream(states, {
        loop: args?.loop ?? true,
        ticksPerSec: args?.ticksPerSec,
      });
      return {
        ok: true,
        streamCode: res.streamCode,
        byteLength: res.bytes.byteLength,
        ticksPerSec: res.ticksPerSec,
        totalTicks: res.totalTicks,
        eventCount: res.eventCount,
        sourceLength: sourceCode.length,
        compressionRatio: Number((res.bytes.byteLength / Math.max(1, sourceCode.length)).toFixed(3)),
      };
    }
    if (name === 'compile_animalese') {
      if (typeof args?.text !== 'string' || !args.text.trim()) throw new Error('text is required');
      const mods = await getStreamModules();
      const res = mods.animalese.compileAnimaleseToTmxStream(args.text, {
        preset: args.preset,
        basePitchHz: args.basePitchHz,
        speed: args.speed,
        ch: args.ch,
        duckBgmMask: args.duckBgmMask,
      });
      const payload = {
        ok: true,
        streamCode: res.streamCode,
        byteLength: res.bytes.byteLength,
        syllableCount: res.syllableCount,
        durationSeconds: Number(res.durationSeconds.toFixed(3)),
      };
      if (typeof args?.outputPath === 'string' && args.outputPath.trim()) {
        const resolved = validateAndResolveOutputPath(args.outputPath, 'wav');
        const mixer = new mods.streamMixer.StreamMixer({ sampleRate: 44100, maxVoices: 16 });
        const rendered = mixer.render(
          [{ id: 'animalese', bytes: res.bytes, loop: false, gain: 1.0 }],
          { durationSeconds: res.durationSeconds + 0.15, normalize: true },
        );
        const wavBytes = mods.wavEncoder.encodeWav(rendered.left, rendered.right, 44100);
        writeAudioAtomically(resolved.outputPath, Buffer.from(wavBytes));
        payload.outputPath = resolved.outputPath;
        payload.wavBytes = wavBytes.byteLength;
        payload.peakDbfs = rendered.stats.peakDbfs;
      }
      return payload;
    }
    if (name === 'render_stream_mix') {
      if (!Array.isArray(args?.tracks) || args.tracks.length === 0) throw new Error('tracks[] is required');
      const mods = await getStreamModules();
      const resolved = validateAndResolveOutputPath(args.outputPath, 'wav');
      const trackInputs = args.tracks.map((track, idx) => {
        let bytes;
        if (typeof track.streamCode === 'string' && track.streamCode.trim()) {
          bytes = mods.tmxStream.streamStringToBytes(track.streamCode.trim());
        } else if (typeof track.tmxCode === 'string' && track.tmxCode.trim()) {
          const states = mods.serializer.ProjectSerializer.deserialize(track.tmxCode.trim());
          if (!states) throw new Error(`Track ${idx} has invalid tmxCode`);
          bytes = mods.tmxStream.compileProjectToTmxStream(states, { loop: !!track.loop }).bytes;
        } else if (typeof track.sfxPreset === 'string' && track.sfxPreset.trim()) {
          bytes = mods.tmxStream.compileSfxToTmxStream({ preset: track.sfxPreset.trim() }).bytes;
        } else {
          throw new Error(`Track ${idx} requires streamCode, tmxCode, or sfxPreset`);
        }
        return {
          id: track.id || `track-${idx}`,
          bytes,
          loop: !!track.loop,
          gain: track.gain ?? 1.0,
          startSeconds: track.startSeconds ?? 0,
        };
      });
      const sampleRate = args.sampleRate ?? 44100;
      const sampleBank =
        args.useSamples === false ? undefined : await loadNodeSampleBank(PROJECT_ROOT, mods.sampleBankMod);
      const mixer = new mods.streamMixer.StreamMixer({
        sampleRate,
        maxVoices: args.maxVoices ?? 32,
        sampleBank,
      });
      const rendered = mixer.render(trackInputs, {
        durationSeconds: args.durationSeconds,
        normalize: args.normalize ?? true,
      });
      const wavBytes = mods.wavEncoder.encodeWav(rendered.left, rendered.right, sampleRate);
      writeAudioAtomically(resolved.outputPath, Buffer.from(wavBytes));
      const { byteLength: pcmByteLength, ...restStats } = rendered.stats;
      return {
        ok: true,
        outputPath: resolved.outputPath,
        format: 'wav',
        ...restStats,
        pcmByteLength,
        byteLength: wavBytes.byteLength,
      };
    }
    if (name === 'export_suno_reference') {
      const mods = await getStreamModules();
      let states;
      if (typeof args?.tmxCode === 'string' && args.tmxCode.trim()) {
        states = mods.serializer.ProjectSerializer.deserialize(args.tmxCode.trim());
        if (!states) throw new Error('Invalid tmxCode format');
      } else if (Array.isArray(args?.compartments) && args.compartments.length > 0) {
        const helper = await getCodecHelper();
        const encoded = helper.encodeBgmToTmx({ compartments: args.compartments });
        states = mods.serializer.ProjectSerializer.deserialize(encoded.tmxCode);
        if (!states) throw new Error('Failed to deserialize compiled compartments');
      } else {
        throw new Error('Either tmxCode or compartments[] is required');
      }
      const sunoOpts = {
        neutralPiano: args?.neutralPiano ?? true,
        targetMinSeconds: args?.targetMinSeconds,
        maxSeconds: args?.maxSeconds,
        moodHint: args?.moodHint,
        genreHint: args?.genreHint,
        sampleRate: args?.sampleRate,
      };
      if (typeof args?.outputPath === 'string' && args.outputPath.trim()) {
        const resolved = validateAndResolveOutputPath(args.outputPath, 'wav');
        const sampleBank =
          args?.useSamples === false ? undefined : await loadNodeSampleBank(PROJECT_ROOT, mods.sampleBankMod);
        const { wavBytes, spec, stats } = mods.sunoExporter.exportSunoReferenceWav(states, { ...sunoOpts, sampleBank });
        writeAudioAtomically(resolved.outputPath, Buffer.from(wavBytes));
        return {
          ok: true,
          outputPath: resolved.outputPath,
          format: 'wav',
          byteLength: wavBytes.byteLength,
          peakDbfs: stats.peakDbfs,
          rmsDbfs: stats.rmsDbfs,
          spec,
        };
      }
      const spec = mods.sunoExporter.buildSunoReferenceSpec(states, sunoOpts);
      return { ok: true, spec };
    }
    if (name === 'render_sfx' || name === 'render_bgm') {
      const { outputPath: rawOutputPath, format: reqFormat, ...rest } = args ?? {};
      const resolved = validateAndResolveOutputPath(rawOutputPath, reqFormat);
      const instance = await ensureServer();
      const result = await instance.worker.render({
        ...rest,
        mode: name === 'render_sfx' ? 'sfx' : 'bgm',
        format: resolved.format,
      });
      const audioBuffer = Buffer.from(result.audioBase64, 'base64');
      writeAudioAtomically(resolved.outputPath, audioBuffer);
      return {
        ok: true,
        outputPath: resolved.outputPath,
        format: result.format,
        durationSeconds: result.durationSeconds,
        sampleRate: result.sampleRate,
        channels: result.channels,
        byteLength: result.byteLength,
        peakDbfs: result.peakDbfs,
        rmsDbfs: result.rmsDbfs,
        tmxCode: result.tmxCode,
        warnings: result.warnings,
      };
    }
    throw new Error(`Unsupported tool: ${name}`);
  };

  const close = async () => {
    if (instancePromise) {
      const instance = await instancePromise;
      await instance.close();
      instancePromise = null;
      codecModulePromise = null;
      streamModulesPromise = null;
    }
  };

  return { callTool, close };
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  // Guard MCP stdio framing: never allow Vite/third-party console.log to pollute stdout JSON-RPC
  const logToStderr = (...args) => {
    process.stderr.write(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') + '\n');
  };
  console.log = logToStderr;
  console.info = logToStderr;
  console.warn = logToStderr;

  const backend = createRuntimeBackend();
  const handleMessage = createMcpHandler({ callTool: backend.callTool });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await backend.close();
    process.exit(0);
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
        return;
      }
      const response = await handleMessage(msg);
      if (response !== null) {
        process.stdout.write(JSON.stringify(response) + '\n');
      }
    }).catch((err) => {
      process.stderr.write(`MCP loop error: ${err?.stack ?? err}\n`);
    });
  });

  rl.on('close', () => {
    chain.finally(() => { void shutdown(); });
  });
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
}
