#!/usr/bin/env node
/**
 * ToneMatrixEX Stdio MCP Server
 * Implements Model Context Protocol (JSON-RPC 2.0 over newline-delimited stdio)
 * reusing the existing Vite + headless Web Audio render worker cleanly.
 */
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import {
  startApiServer,
  validateAndResolveOutputPath,
  writeAudioAtomically,
} from './index.mjs';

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
      'Compile compartments[] (including optional isParallel grouping) into a canonical TMX_v3 or TMX_v4 share/project code without launching audio rendering.',
    inputSchema: {
      type: 'object',
      required: ['compartments'],
      properties: {
        compartments: {
          type: 'array',
          minItems: 1,
          items: { type: 'object' },
          description: 'Array of compartment specs: { label?, bpm?, noteRange?, width?, waveType?, fxType?, volume?, isActive?, isParallel?, freePitch?, notes?: [{ step, note, row?, durationSteps? }] }',
        },
      },
    },
  },
  {
    name: 'decode_tmx',
    description:
      'Decode a TMX_v3 or TMX_v4 project string into structured compartments and note events for inspection or remixing.',
    inputSchema: {
      type: 'object',
      required: ['tmxCode'],
      properties: {
        tmxCode: { type: 'string', description: 'Valid TMX_v3|... or TMX_v4|... project string' },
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
              loop: { type: 'integer', minimum: 1, maximum: 64 },
              startSeconds: { type: 'number', minimum: 0 },
              freePitch: { type: 'boolean' },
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
              'ToneMatrixEX local audio synthesizer MCP. Use list_audio_capabilities to check instruments/FX/presets, encode_tmx/decode_tmx for TMX_v3/v4 strings, render_sfx for SFX, and render_bgm for BGM with optional TMX_v4 parallel barrier tracks.',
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
