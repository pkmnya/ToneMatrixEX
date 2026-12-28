/**
 * Node.js SampleBank loader for zero-browser StreamMixer rendering (MCP / HTTP API / Suno).
 *
 * - `musicbox/*.wav` is decoded in pure TypeScript (`decodeWavToMonoFloat32`) with zero external binaries.
 * - `piano/*.mp3` is decoded once in parallel via `ffmpeg` (if available on PATH) and cached in RAM.
 *   If `ffmpeg` is absent, piano smoothly falls back to StreamMixer's built-in harmonic synth.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PIANO_DECODE_SR = 44100;
let cachedPromise = null;

async function decodeMp3WithFfmpeg(filePath, sampleRate = PIANO_DECODE_SR) {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    ['-v', 'error', '-i', filePath, '-f', 'f32le', '-ac', '1', '-ar', String(sampleRate), 'pipe:1'],
    { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 15000 },
  );
  const alignedLen = stdout.byteLength - (stdout.byteLength % 4);
  if (alignedLen < 16) return null;
  const copy = new Uint8Array(alignedLen);
  copy.set(stdout.subarray(0, alignedLen));
  return {
    sampleRate,
    pcm: new Float32Array(copy.buffer),
  };
}

async function hasFfmpeg() {
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export function loadNodeSampleBank(projectRoot, sampleBankModule) {
  if (cachedPromise) return cachedPromise;

  cachedPromise = (async () => {
    const samplesRoot = path.join(projectRoot, 'public', 'samples');
    const rootNotes = sampleBankModule.SAMPLE_ROOT_NOTES;
    const decodeWav = sampleBankModule.decodeWavToMonoFloat32;

    // 1. Musicbox (.wav) — pure JS zero-dependency decode
    const musicboxZones = [];
    for (const root of rootNotes) {
      const fp = path.join(samplesRoot, 'musicbox', `${root.name}.wav`);
      if (!fs.existsSync(fp)) continue;
      try {
        const raw = fs.readFileSync(fp);
        const decoded = decodeWav(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
        if (decoded.pcm.length > 0) {
          musicboxZones.push({ midi: root.midi, sampleRate: decoded.sampleRate, pcm: decoded.pcm });
        }
      } catch {
        // skip corrupted individual sample
      }
    }

    // 2. Piano (.mp3) — fast parallel ffmpeg decode cached once per process
    const pianoZones = [];
    if (await hasFfmpeg()) {
      const decodedList = await Promise.all(
        rootNotes.map(async (root) => {
          const fp = path.join(samplesRoot, 'piano', `${root.name}.mp3`);
          if (!fs.existsSync(fp)) return null;
          try {
            const decoded = await decodeMp3WithFfmpeg(fp, PIANO_DECODE_SR);
            if (!decoded) return null;
            return { midi: root.midi, sampleRate: decoded.sampleRate, pcm: decoded.pcm };
          } catch {
            return null;
          }
        }),
      );
      for (const z of decodedList) {
        if (z) pianoZones.push(z);
      }
    }

    const bank = {};
    if (pianoZones.length > 0) bank.piano = pianoZones.sort((a, b) => a.midi - b.midi);
    if (musicboxZones.length > 0) bank.musicbox = musicboxZones.sort((a, b) => a.midi - b.midi);
    return bank;
  })();

  return cachedPromise;
}
