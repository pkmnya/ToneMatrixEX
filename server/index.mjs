import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer as createViteServer } from 'vite';
import { HeadlessRenderWorker } from './cdpBrowser.mjs';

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
          modes: ['bgm', 'sfx'],
        });
      }

      if (req.method === 'GET' && pathname === '/api/presets') {
        const sfxPresets = await worker.getPresets();
        return sendJson(res, 200, {
          ok: true,
          waveTypes: ['sine', 'sawtooth', 'square', 'triangle', 'piano', 'musicbox', 'noise', 'drum'],
          fxTypes: ['none', 'sustain', 'pingpong', 'chorus', 'phaser', 'tremolo', 'punch', 'drop', 'rise'],
          noteRanges: {
            pentatonic: { rows: 16, notes: 'C4..C7 pentatonic' },
            diatonic: { rows: 24, notes: 'C4..E7 diatonic' },
            chromatic: { rows: 32, notes: 'C3..D#4 chromatic + E4..F6 diatonic' },
          },
          mixModes: ['relay', 'layer'],
          formats: ['wav', 'mp3'],
          sfxPresets,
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
  console.log(`Health:  GET  http://${instance.host}:${instance.port}/health`);
  console.log(`Presets: GET  http://${instance.host}:${instance.port}/api/presets`);
  console.log(`Render:  POST http://${instance.host}:${instance.port}/api/render`);

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
