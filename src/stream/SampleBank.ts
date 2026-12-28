/**
 * SampleBank — zero-dependency PCM sample table & WAV decoder for StreamMixer.
 *
 * Bridges ToneMatrixEX's real recorded instrument samples (`piano/*.mp3`, `musicbox/*.wav`)
 * into `StreamMixer`'s fixed-voice-pool O(1) playback loop without requiring Tone.js or a
 * headless browser.
 */

export interface SampleZone {
  /** Root MIDI pitch of the recorded sample (e.g. C4 = 60, A4 = 69). */
  midi: number;
  /** Sample rate of `pcm` in Hz. */
  sampleRate: number;
  /** Mono normalized PCM samples in [-1, 1]. */
  pcm: Float32Array;
}

export interface StreamSampleBank {
  piano?: readonly SampleZone[];
  musicbox?: readonly SampleZone[];
}

export interface SampleRootNote {
  name: string;
  midi: number;
}

/** Matches AudioFactory's Tone.Sampler root map exactly. */
export const SAMPLE_ROOT_NOTES: readonly SampleRootNote[] = [
  { name: 'A0', midi: 21 },
  { name: 'C1', midi: 24 },
  { name: 'A1', midi: 33 },
  { name: 'C2', midi: 36 },
  { name: 'A2', midi: 45 },
  { name: 'C3', midi: 48 },
  { name: 'A3', midi: 57 },
  { name: 'C4', midi: 60 },
  { name: 'A4', midi: 69 },
  { name: 'C5', midi: 72 },
  { name: 'A5', midi: 81 },
  { name: 'C6', midi: 84 },
  { name: 'C7', midi: 96 },
] as const;

/**
 * Picks the sample zone whose root MIDI pitch is closest to `targetMidi`
 * and computes the exact per-output-sample playback increment.
 */
export function pickSampleZone(
  zones: readonly SampleZone[],
  targetMidi: number,
  targetSampleRate: number,
): { zone: SampleZone; step: number } | null {
  if (!zones.length) return null;
  let best = zones[0];
  let bestDist = Math.abs(targetMidi - best.midi);
  for (let i = 1; i < zones.length; i++) {
    const dist = Math.abs(targetMidi - zones[i].midi);
    if (dist < bestDist) {
      bestDist = dist;
      best = zones[i];
    }
  }
  const pitchRatio = Math.pow(2, (targetMidi - best.midi) / 12);
  const step = pitchRatio * (best.sampleRate / targetSampleRate);
  if (!Number.isFinite(step) || step <= 0) return null;
  return { zone: best, step };
}

/**
 * Pure TypeScript RIFF/WAVE decoder supporting PCM (8/16/24-bit) and IEEE Float (32-bit),
 * downmixing multi-channel audio cleanly to mono Float32Array in [-1, 1].
 */
export function decodeWavToMonoFloat32(bytes: Uint8Array): { sampleRate: number; pcm: Float32Array } {
  if (bytes.byteLength < 44) {
    throw new Error('WAV buffer too short');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riff =
    String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const wave =
    String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    throw new Error('Invalid RIFF/WAVE header');
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3],
    );
    const size = view.getUint32(offset + 4, true);
    const payloadStart = offset + 8;
    const payloadEnd = Math.min(bytes.byteLength, payloadStart + size);

    if (id === 'fmt ' && payloadEnd - payloadStart >= 16) {
      audioFormat = view.getUint16(payloadStart, true);
      numChannels = view.getUint16(payloadStart + 2, true);
      sampleRate = view.getUint32(payloadStart + 4, true);
      bitsPerSample = view.getUint16(payloadStart + 14, true);
    } else if (id === 'data') {
      dataOffset = payloadStart;
      dataSize = payloadEnd - payloadStart;
      break;
    }

    offset = payloadStart + size + (size & 1);
  }

  if (dataOffset < 0 || numChannels < 1 || sampleRate < 1) {
    throw new Error('Missing fmt or data chunk in WAV');
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new Error(`Unsupported WAV audioFormat: ${audioFormat}`);
  }

  const bytesPerSample = bitsPerSample >> 3;
  if (bytesPerSample < 1) throw new Error(`Unsupported bitsPerSample: ${bitsPerSample}`);
  const frameStride = bytesPerSample * numChannels;
  const frameCount = Math.floor(dataSize / frameStride);
  const pcm = new Float32Array(frameCount);
  const invCh = 1 / numChannels;

  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    const frameBase = dataOffset + i * frameStride;
    for (let c = 0; c < numChannels; c++) {
      const pos = frameBase + c * bytesPerSample;
      let s = 0;
      if (audioFormat === 3 && bitsPerSample === 32) {
        s = view.getFloat32(pos, true);
      } else if (bitsPerSample === 16) {
        s = view.getInt16(pos, true) / 32768;
      } else if (bitsPerSample === 24) {
        const b0 = bytes[pos];
        const b1 = bytes[pos + 1];
        const b2 = bytes[pos + 2];
        let val = b0 | (b1 << 8) | (b2 << 16);
        if (val & 0x800000) val |= ~0xffffff;
        s = val / 8388608;
      } else if (bitsPerSample === 8) {
        s = (bytes[pos] - 128) / 128;
      } else {
        throw new Error(`Unsupported WAV PCM bit depth: ${bitsPerSample}`);
      }
      sum += s;
    }
    pcm[i] = Math.max(-1, Math.min(1, sum * invCh));
  }

  return { sampleRate, pcm };
}

let cachedBrowserBankPromise: Promise<StreamSampleBank> | null = null;

/**
 * Browser-side cached sample loader using native Web Audio `decodeAudioData`.
 * Gracefully degrades per instrument if offline or if a sample cannot be decoded.
 */
export function loadBrowserSampleBank(baseUrl: string): Promise<StreamSampleBank> {
  if (cachedBrowserBankPromise) return cachedBrowserBankPromise;

  cachedBrowserBankPromise = (async () => {
    const AudioCtx =
      typeof window !== 'undefined'
        ? (window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
        : undefined;
    const ctx = AudioCtx ? new AudioCtx() : null;
    const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;

    const loadInstrument = async (folder: 'piano' | 'musicbox', ext: 'mp3' | 'wav'): Promise<SampleZone[]> => {
      const results = await Promise.all(
        SAMPLE_ROOT_NOTES.map(async (root): Promise<SampleZone | null> => {
          try {
            const resp = await fetch(`${normalizedBase}samples/${folder}/${root.name}.${ext}`);
            if (!resp.ok) return null;
            const buf = await resp.arrayBuffer();
            if (ext === 'wav') {
              const decoded = decodeWavToMonoFloat32(new Uint8Array(buf));
              return { midi: root.midi, sampleRate: decoded.sampleRate, pcm: decoded.pcm };
            }
            if (!ctx) return null;
            const audioBuf = await ctx.decodeAudioData(buf.slice(0));
            const len = audioBuf.length;
            const pcm = new Float32Array(len);
            const chCount = audioBuf.numberOfChannels;
            const inv = 1 / Math.max(1, chCount);
            for (let c = 0; c < chCount; c++) {
              const chData = audioBuf.getChannelData(c);
              for (let i = 0; i < len; i++) pcm[i] += chData[i] * inv;
            }
            return { midi: root.midi, sampleRate: audioBuf.sampleRate, pcm };
          } catch {
            return null;
          }
        }),
      );
      return results.filter((z): z is SampleZone => z !== null).sort((a, b) => a.midi - b.midi);
    };

    try {
      const [piano, musicbox] = await Promise.all([
        loadInstrument('piano', 'mp3'),
        loadInstrument('musicbox', 'wav'),
      ]);
      const bank: StreamSampleBank = {};
      if (piano.length) bank.piano = piano;
      if (musicbox.length) bank.musicbox = musicbox;
      return bank;
    } finally {
      if (ctx) {
        try { await ctx.close(); } catch { /* ignore */ }
      }
    }
  })();

  return cachedBrowserBankPromise;
}
