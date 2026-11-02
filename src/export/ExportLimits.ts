/** Conservative export estimates, not a measurement of browser process memory. */
export const EXPORT_LIMITS = {
  sampleRate: 44100,
  channels: 2,
  bitRate: 192,
  maxDurationSeconds: 180,
  maxEstimatedBytes: 192 * 1024 * 1024,
  fixedOverheadBytes: 48 * 1024 * 1024,
  maxId3Bytes: 1024 * 1024,
} as const;
