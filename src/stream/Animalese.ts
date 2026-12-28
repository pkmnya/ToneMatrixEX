/**
 * Animalese — Animal Crossing-style pitch-based pseudo-speech compiled straight
 * into an ultra-compact sequential TMX-Stream (`SWEEP` vowel glides + `NOISE`
 * consonant puffs + optional BGM channel ducking).
 *
 * Works deterministically for English, Pinyin/Chinese characters, numbers, and punctuation
 * with zero voice recordings or external TTS APIs.
 */

import { bytesToStreamString, DEFAULT_TICKS_PER_SEC, TmxStreamWriter } from './TmxStream';

export type AnimaleseVoicePreset = 'cute_high' | 'normal' | 'deep_gruff' | 'robot';

export interface AnimaleseOptions {
  preset?: AnimaleseVoicePreset;
  basePitchHz?: number;
  speed?: number;
  ch?: number;
  /** Optional channel bitmask to duck (e.g. 0x003F ducks BGM channels 0..5 while speaking). */
  duckBgmMask?: number;
  ticksPerSec?: number;
}

const VOICE_PRESETS: Record<AnimaleseVoicePreset, { pitchHz: number; wave: 'triangle' | 'square' | 'sawtooth' | 'sine'; jitter: number; syllableMs: number }> = {
  cute_high:  { pitchHz: 460, wave: 'triangle', jitter: 0.22, syllableMs: 52 },
  normal:     { pitchHz: 310, wave: 'triangle', jitter: 0.16, syllableMs: 58 },
  deep_gruff: { pitchHz: 155, wave: 'sawtooth', jitter: 0.14, syllableMs: 68 },
  robot:      { pitchHz: 240, wave: 'square',   jitter: 0.08, syllableMs: 60 },
};

const HARD_CONSONANTS = new Set(['t', 'k', 'p', 's', 'c', 'h', 'f', 'x', 'z', 'q', 'T', 'K', 'P', 'S', 'C', 'H', 'F', 'X', 'Z', 'Q']);

export function compileAnimaleseToTmxStream(
  text: string,
  options?: AnimaleseOptions,
): { bytes: Uint8Array; streamCode: string; syllableCount: number; durationSeconds: number } {
  const clean = (text ?? '').trim();
  if (!clean) throw new Error('Animalese text must not be empty');

  const ticksPerSec = options?.ticksPerSec ?? DEFAULT_TICKS_PER_SEC;
  const preset = VOICE_PRESETS[options?.preset ?? 'cute_high'] ?? VOICE_PRESETS.cute_high;
  const baseHz = Math.max(90, Math.min(1100, options?.basePitchHz ?? preset.pitchHz));
  const speed = Math.max(0.5, Math.min(2.2, options?.speed ?? 1.0));
  const ch = Math.max(0, Math.min(15, Math.round(options?.ch ?? 10)));

  const writer = new TmxStreamWriter({ loop: false, ticksPerSec });
  const baseTicks = Math.max(4, Math.round(((preset.syllableMs / speed) / 1000) * ticksPerSec));
  const chars = Array.from(clean);

  // Conservative upper bound covering punctuation pauses (up to 2.1x baseTicks) so BGM stays ducked until trailing restore
  const estTotalTicks = chars.length * Math.ceil(baseTicks * 2.2) + 20;
  if (options?.duckBgmMask) {
    writer.duck(options.duckBgmMask, 0.35, Math.min(60000, estTotalTicks));
  }

  let syllableCount = 0;
  let totalTicks = 0;

  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (/\s/.test(c)) {
      const gap = Math.max(3, Math.round(baseTicks * 0.65));
      writer.wait(gap);
      totalTicks += gap;
      continue;
    }
    if (c === ',' || c === '，' || c === '、') {
      const gap = Math.max(6, Math.round(baseTicks * 1.4));
      writer.wait(gap);
      totalTicks += gap;
      continue;
    }
    if (c === '.' || c === '。' || c === '!' || c === '！' || c === '?' || c === '？') {
      // Final punctuation shapes pitch contour on trailing syllable pause
      const gap = Math.max(10, Math.round(baseTicks * 2.1));
      writer.wait(gap);
      totalTicks += gap;
      continue;
    }

    const code = c.codePointAt(0) ?? 65;
    // Deterministic vowel formant pitch contour per character
    const hash = ((code * 2654435761) >>> 0) % 1000;
    const norm = (hash / 999) * 2 - 1; // -1..+1
    let startHz = baseHz * (1 + norm * preset.jitter);
    let endHz = startHz * (0.94 + ((hash % 17) / 17) * 0.14);
    let vel = 0.72;

    const nextChar = chars[i + 1] ?? '';
    if (nextChar === '?' || nextChar === '？') {
      endHz = startHz * 1.38; // inquisitive upward inflection
      vel = 0.85;
    } else if (nextChar === '!' || nextChar === '！') {
      startHz *= 1.15;
      endHz = startHz * 0.82; // emphatic accent
      vel = 0.92;
    }

    // Optional consonant breath puff for fricatives / plosives or every 3rd CJK glyph
    if (HARD_CONSONANTS.has(c) || (code > 0x4e00 && i % 3 === 0)) {
      const puffCh = Math.min(15, ch + 1);
      writer.noise(puffCh, 'white', 'bandpass', 3600, 1800, Math.max(2, Math.round(baseTicks * 0.25)), 0.28);
    }

    writer.sweep(ch, preset.wave, startHz, endHz, Math.max(3, Math.round(baseTicks * 0.82)), vel);
    syllableCount++;
    const step = baseTicks;
    writer.wait(step);
    totalTicks += step;
  }

  if (options?.duckBgmMask) {
    writer.duck(options.duckBgmMask, 1.0, 1); // restore BGM immediately at end
  }

  const bytes = writer.finish();
  return {
    bytes,
    streamCode: bytesToStreamString(bytes),
    syllableCount,
    durationSeconds: Number((totalTicks / ticksPerSec).toFixed(3)),
  };
}
