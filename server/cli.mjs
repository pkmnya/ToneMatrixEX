import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { startApiServer, validateAndResolveOutputPath, writeAudioAtomically } from './index.mjs';

function printHelp() {
  console.log(`ToneMatrixEX Audio CLI

Usage:
  node server/cli.mjs --input <spec.json> --out <output.wav|output.mp3>
  node server/cli.mjs --preset fc_shoot --out <output.wav|output.mp3>
  node server/cli.mjs --json '{"mode":"sfx","preset":"fc_jump"}' --out jump.wav

Options:
  -i, --input <file>    Path to render request JSON file
  -j, --json <string>   Inline render request JSON
  -p, --preset <name>   Quick SFX preset (fc_shoot, fc_laser, fc_explosion, fc_jump, fc_coin, fc_hit, fc_powerup, sword_slash, ui_confirm)
  -o, --out <file>      Output .wav or .mp3 path
      --api <url>       Existing API server URL (default: http://127.0.0.1:18790; falls back to ephemeral local render if unreachable)
      --help            Show this help`);
}

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    input: { type: 'string', short: 'i' },
    json: { type: 'string', short: 'j' },
    preset: { type: 'string', short: 'p' },
    out: { type: 'string', short: 'o' },
    api: { type: 'string' },
    help: { type: 'boolean' },
  },
  strict: false,
});

if (values.help) {
  printHelp();
  process.exit(0);
}

let payload;
if (typeof values.input === 'string') {
  payload = JSON.parse(fs.readFileSync(path.resolve(values.input), 'utf8').replace(/^\uFEFF/, ''));
} else if (typeof values.json === 'string') {
  payload = JSON.parse(values.json.replace(/^\uFEFF/, ''));
} else if (typeof values.preset === 'string') {
  payload = { mode: 'sfx', preset: values.preset };
} else {
  printHelp();
  process.exit(1);
}

if (typeof values.out === 'string') {
  payload.outputPath = values.out;
}
if (!payload.outputPath) {
  console.error('Error: --out <file.wav|file.mp3> or outputPath in JSON is required.');
  process.exit(1);
}

const { outputPath, format } = validateAndResolveOutputPath(payload.outputPath, payload.format);
payload.outputPath = outputPath;
payload.format = format;

const apiBase = (typeof values.api === 'string' ? values.api : process.env.TMX_API_URL ?? 'http://127.0.0.1:18790').replace(/\/$/, '');

async function tryRemoteApi() {
  const res = await fetch(`${apiBase}/api/render`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

try {
  let result;
  try {
    result = await tryRemoteApi();
  } catch (err) {
    const isConnRefused = err?.cause?.code === 'ECONNREFUSED' || /fetch failed/i.test(err?.message ?? '');
    if (!isConnRefused) throw err;

    const instance = await startApiServer({ host: '127.0.0.1', port: 0, eagerBoot: true });
    try {
      const { outputPath: _drop, ...renderReq } = payload;
      const rendered = await instance.worker.render(renderReq);
      writeAudioAtomically(outputPath, Buffer.from(rendered.audioBase64, 'base64'));
      result = {
        ok: true,
        outputPath,
        format: rendered.format,
        durationSeconds: rendered.durationSeconds,
        sampleRate: rendered.sampleRate,
        channels: rendered.channels,
        byteLength: rendered.byteLength,
        peakDbfs: rendered.peakDbfs,
        rmsDbfs: rendered.rmsDbfs,
        tmxCode: rendered.tmxCode,
        warnings: rendered.warnings,
      };
    } finally {
      await instance.close();
    }
  }

  console.log(JSON.stringify(result, null, 2));
} catch (err) {
  console.error('Render failed:', err?.message ?? err);
  process.exit(1);
}
