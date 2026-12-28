import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer as createViteServer } from 'vite';
import { HeadlessRenderWorker } from './cdpBrowser.mjs';
import { loadNodeSampleBank } from './sampleBank.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const WORKER_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>ToneMatrixEX Headless Audio Worker</title></head>
<body>
<script type="module" src="/src/api/workerPage.ts"></script>
</body>
</html>`;

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function validateAndResolveOutputPath(rawPath, requestedFormat) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw Object.assign(new Error('outputPath must be a non-empty string'), { statusCode: 400 });
  }
  const resolved = path.resolve(rawPath.trim());
  const ext = path.extname(resolved).toLowerCase();
  if (ext !== '.wav' && ext !== '.mp3') {
    throw Object.assign(
      new Error(`outputPath must end with .wav or .mp3 (received "${ext || 'none'}")`),
      { statusCode: 400 }
    );
  }
  const format = requestedFormat ?? ext.slice(1);
  if (format !== 'wav' && format !== 'mp3') {
    throw Object.assign(new Error(`Unsupported format "${format}". Use "wav" or "mp3".`), { statusCode: 400 });
  }
  if (`.${format}` !== ext) {
    throw Object.assign(
      new Error(`format ("${format}") does not match outputPath extension ("${ext}")`),
      { statusCode: 400 }
    );
  }
  return { outputPath: resolved, format };
}

export function writeAudioAtomically(outputPath, buffer) {
  const dir = path.dirname(outputPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, buffer);
  fs.renameSync(tmpPath, outputPath);
}

export async function startApiServer(options = {}) {
  const host = options.host ?? process.env.TMX_API_HOST ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.TMX_API_PORT ?? 18790);
  const eagerBoot = options.eagerBoot ?? true;

  const vite = await createViteServer({
    root: PROJECT_ROOT,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
    logLevel: 'silent',
  });

  let worker = null;
  let zeroBrowserModsPromise = null;

  const loadZeroBrowserModules = () => {
    if (!zeroBrowserModsPromise) {
      zeroBrowserModsPromise = Promise.all([
        vite.ssrLoadModule('/src/api/TmxCodecHelper.ts'),
        vite.ssrLoadModule('/src/stream/TmxStream.ts'),
        vite.ssrLoadModule('/src/stream/StreamMixer.ts'),
        vite.ssrLoadModule('/src/stream/SampleBank.ts'),
        vite.ssrLoadModule('/src/stream/Animalese.ts'),
        vite.ssrLoadModule('/src/codec/ProjectSerializer.ts'),
        vite.ssrLoadModule('/src/export/SunoExporter.ts'),
        vite.ssrLoadModule('/src/export/WavEncoder.ts'),
      ]).then(([codecHelper, tmxStream, streamMixer, sampleBankMod, animalese, serializer, sunoExporter, wavEncoder]) => ({
        codecHelper,
        tmxStream,
        streamMixer,
        sampleBankMod,
        animalese,
        serializer,
        sunoExporter,
        wavEncoder,
      }));
    }
    return zeroBrowserModsPromise;
  };

  const resolveProjectStates = async (body) => {
    const mods = await loadZeroBrowserModules();
    if (typeof body?.tmxCode === 'string' && body.tmxCode.trim()) {
      const code = body.tmxCode.trim();
      const states = mods.serializer.ProjectSerializer.deserialize(code);
      if (!states) throw Object.assign(new Error('Invalid tmxCode format'), { statusCode: 400 });
      return { states, sourceCode: code, mods };
    }
    if (Array.isArray(body?.compartments) && body.compartments.length > 0) {
      const encoded = mods.codecHelper.encodeBgmToTmx({ compartments: body.compartments });
      const states = mods.serializer.ProjectSerializer.deserialize(encoded.tmxCode);
      if (!states) throw Object.assign(new Error('Failed to decode compiled compartments'), { statusCode: 400 });
      return { states, sourceCode: encoded.tmxCode, mods };
    }
    throw Object.assign(new Error('Either tmxCode or non-empty compartments[] is required'), { statusCode: 400 });
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', `http://${host}:${port}`);
    const pathname = reqUrl.pathname;

    try {
      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'tonematrix-ex-api',
          host,
          port: server.address().port,
          workerReady: worker?.isReady ?? false,
          formats: ['wav', 'mp3'],
          modes: ['bgm', 'sfx', 'stream', 'animalese', 'suno'],
        });
      }

      if (req.method === 'GET' && pathname === '/api/presets') {
        const { codecHelper } = await loadZeroBrowserModules();
        return sendJson(res, 200, {
          ok: true,
          ...codecHelper.getAudioCapabilities(),
        });
      }

      if (req.method === 'POST' && pathname === '/api/stream/compile') {
        const body = await readJsonBody(req);
        const { states, sourceCode, mods } = await resolveProjectStates(body);
        const compiled = mods.tmxStream.compileProjectToTmxStream(states, {
          loop: body?.loop ?? true,
          ticksPerSec: body?.ticksPerSec,
        });
        return sendJson(res, 200, {
          ok: true,
          streamCode: compiled.streamCode,
          byteLength: compiled.bytes.byteLength,
          ticksPerSec: compiled.ticksPerSec,
          totalTicks: compiled.totalTicks,
          eventCount: compiled.eventCount,
          sourceLength: sourceCode.length,
          compressionRatio: Number((compiled.bytes.byteLength / Math.max(1, sourceCode.length)).toFixed(3)),
        });
      }

      if (req.method === 'POST' && pathname === '/api/animalese') {
        const body = await readJsonBody(req);
        if (typeof body?.text !== 'string' || !body.text.trim()) {
          return sendJson(res, 400, { ok: false, error: 'text must be a non-empty string' });
        }
        const mods = await loadZeroBrowserModules();
        const compiled = mods.animalese.compileAnimaleseToTmxStream(body.text, {
          preset: body.preset,
          basePitchHz: body.basePitchHz,
          speed: body.speed,
          ch: body.ch,
          duckBgmMask: body.duckBgmMask,
        });
        const payload = {
          ok: true,
          streamCode: compiled.streamCode,
          byteLength: compiled.bytes.byteLength,
          syllableCount: compiled.syllableCount,
          durationSeconds: Number(compiled.durationSeconds.toFixed(3)),
        };
        const rawOutputPath = body?.outputPath;
        const wantAudio = Boolean(body?.returnBase64) || (typeof rawOutputPath === 'string' && rawOutputPath.trim().length > 0);
        if (wantAudio) {
          const resolvedTarget = rawOutputPath ? validateAndResolveOutputPath(rawOutputPath, 'wav') : null;
          const sampleRate = body?.sampleRate ?? 44100;
          const mixer = new mods.streamMixer.StreamMixer({ sampleRate, maxVoices: 16 });
          const rendered = mixer.render(
            [{ id: 'animalese', bytes: compiled.bytes, loop: false, gain: 1.0 }],
            { durationSeconds: compiled.durationSeconds + 0.15, normalize: true },
          );
          const wavBytes = mods.wavEncoder.encodeWav(rendered.left, rendered.right, sampleRate);
          const buf = Buffer.from(wavBytes);
          if (resolvedTarget) {
            writeAudioAtomically(resolvedTarget.outputPath, buf);
            payload.outputPath = resolvedTarget.outputPath;
          }
          payload.wavBytes = wavBytes.byteLength;
          payload.peakDbfs = rendered.stats.peakDbfs;
          payload.rmsDbfs = rendered.stats.rmsDbfs;
          if (body?.returnBase64 || !resolvedTarget) {
            payload.audioBase64 = buf.toString('base64');
          }
        }
        return sendJson(res, 200, payload);
      }

      if (req.method === 'POST' && pathname === '/api/suno') {
        const body = await readJsonBody(req);
        const { states, mods } = await resolveProjectStates(body);
        const sunoOpts = {
          neutralPiano: body?.neutralPiano ?? true,
          targetMinSeconds: body?.targetMinSeconds,
          maxSeconds: body?.maxSeconds,
          moodHint: body?.moodHint,
          genreHint: body?.genreHint,
          sampleRate: body?.sampleRate,
        };
        const rawOutputPath = body?.outputPath;
        const wantAudio = Boolean(body?.returnBase64) || (typeof rawOutputPath === 'string' && rawOutputPath.trim().length > 0);
        if (!wantAudio) {
          const spec = mods.sunoExporter.buildSunoReferenceSpec(states, sunoOpts);
          return sendJson(res, 200, { ok: true, spec });
        }
        const resolvedTarget = rawOutputPath ? validateAndResolveOutputPath(rawOutputPath, 'wav') : null;
        const sampleBank = body?.useSamples === false ? undefined : await loadNodeSampleBank(PROJECT_ROOT, mods.sampleBankMod);
        const { wavBytes, spec, stats } = mods.sunoExporter.exportSunoReferenceWav(states, { ...sunoOpts, sampleBank });
        const buf = Buffer.from(wavBytes);
        if (resolvedTarget) {
          writeAudioAtomically(resolvedTarget.outputPath, buf);
        }
        return sendJson(res, 200, {
          ok: true,
          outputPath: resolvedTarget?.outputPath ?? null,
          format: 'wav',
          byteLength: wavBytes.byteLength,
          peakDbfs: stats.peakDbfs,
          rmsDbfs: stats.rmsDbfs,
          spec,
          ...(body?.returnBase64 || !resolvedTarget ? { audioBase64: buf.toString('base64') } : {}),
        });
      }

      if (req.method === 'POST' && pathname === '/api/render') {
        const body = await readJsonBody(req);
        const { outputPath: rawOutputPath, returnBase64, ...renderParams } = body ?? {};

        let resolvedTarget = null;
        if (rawOutputPath !== undefined && rawOutputPath !== null && rawOutputPath !== '') {
          resolvedTarget = validateAndResolveOutputPath(rawOutputPath, renderParams.format);
          renderParams.format = resolvedTarget.format;
        } else {
          renderParams.format = renderParams.format ?? 'wav';
          if (renderParams.format !== 'wav' && renderParams.format !== 'mp3') {
            return sendJson(res, 400, { ok: false, error: `Unsupported format "${renderParams.format}"` });
          }
        }

        const result = await worker.render(renderParams);
        const audioBuffer = Buffer.from(result.audioBase64, 'base64');

        if (resolvedTarget) {
          writeAudioAtomically(resolvedTarget.outputPath, audioBuffer);
        }

        return sendJson(res, 200, {
          ok: true,
          outputPath: resolvedTarget?.outputPath ?? null,
          format: result.format,
          durationSeconds: result.durationSeconds,
          sampleRate: result.sampleRate,
          channels: result.channels,
          byteLength: result.byteLength,
          peakDbfs: result.peakDbfs,
          rmsDbfs: result.rmsDbfs,
          tmxCode: result.tmxCode,
          warnings: result.warnings,
          ...(returnBase64 || !resolvedTarget ? { audioBase64: result.audioBase64 } : {}),
        });
      }

      if (req.method === 'GET' && pathname === '/__tmx_worker.html') {
        const html = await vite.transformIndexHtml('/__tmx_worker.html', WORKER_HTML);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      vite.middlewares(req, res, () => {
        sendJson(res, 404, { ok: false, error: `Not found: ${req.method} ${pathname}` });
      });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      sendJson(res, status, { ok: false, error: err?.message ?? String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const actualPort = server.address().port;
  const workerUrl = `http://${host}:${actualPort}/__tmx_worker.html`;
  worker = new HeadlessRenderWorker(workerUrl);

  if (eagerBoot) {
    await worker.ensureReady();
  }

  const close = async () => {
    await worker.dispose();
    await vite.close();
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return { server, worker, vite, host, port: actualPort, close };
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      port: { type: 'string', short: 'p' },
      host: { type: 'string', short: 'h' },
    },
    strict: false,
  });
  const port = values.port ? Number(values.port) : undefined;
  const host = typeof values.host === 'string' ? values.host : undefined;

  const instance = await startApiServer({ port, host, eagerBoot: true });
  console.log(`ToneMatrixEX Audio API listening on http://${instance.host}:${instance.port}`);
  console.log(`Health:    GET  http://${instance.host}:${instance.port}/health`);
  console.log(`Presets:   GET  http://${instance.host}:${instance.port}/api/presets`);
  console.log(`Render:    POST http://${instance.host}:${instance.port}/api/render`);
  console.log(`Stream:    POST http://${instance.host}:${instance.port}/api/stream/compile`);
  console.log(`Animalese: POST http://${instance.host}:${instance.port}/api/animalese`);
  console.log(`Suno:      POST http://${instance.host}:${instance.port}/api/suno`);

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
