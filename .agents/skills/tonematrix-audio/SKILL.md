---
name: tonematrix-audio
description: Generate local .wav and .mp3 game music (multi-track or TMX_v4 parallel barrier BGM) and retro/FC sound effects (gunfire, explosion, sword slash, jump, coin, hit, UI) using the ToneMatrixEX MCP server (or CLI/HTTP fallback).
---

# ToneMatrixEX Audio Generation & Composition Skill

Use this skill whenever the user wants to synthesize or compose **local `.wav` or `.mp3` game audio** — **sound effects (SFX)**, **multi-track chiptune/ambient BGM**, or **`TMX_v4` codes** — using the ToneMatrixEX MCP server in this repository.

## 1. Preferred Interface: `tonematrix-audio` MCP (with CLI/HTTP Fallback)

- **Stdio MCP Server**: `node ./server/mcp.mjs` (`npm run mcp`)
  - Registered in `.mcp.json`, `.codex/config.toml`, and Antigravity `mcp_config.json`.
  - **MCP Tools**:
    - `list_audio_capabilities`: Inspect `waveTypes`, `fxTypes`, `noteRanges`, `mixModes`, `formats`, and built-in `sfxPresets`.
    - `render_sfx`: Synthesize `.wav`/`.mp3` SFX from `preset` or layered `osc`/`noise`/`membrane` specs; returns `outputPath`, `durationSeconds`, `peakDbfs`, `rmsDbfs`.
    - `render_bgm`: Render single- or multi-compartment BGM (supports `TMX_v4` `isParallel` barrier grouping, `mixMode: "relay" | "layer"`, `freePitch`, `loop`, `normalize`); returns `outputPath`, `durationSeconds`, `peakDbfs`, `rmsDbfs`, and `tmxCode` (`TMX_v3|` / `TMX_v4|` / `TMX_v5|`).
    - `encode_tmx` / `decode_tmx`: Fast pure-codec conversion between structured notes and `TMX_v3`/`TMX_v4`/`TMX_v5` (`transpose`, `octaveOffset`, `fullChromatic`, `sharps`) project strings (no browser needed).
    - `compile_tmx_stream`: Compile `tmxCode` or `compartments[]` into an ultra-compact sequential zero-lookahead `TMX_s1|` playback stream (`CHORD_U64` + 1-byte waits, no browser needed).
    - `compile_animalese`: Generate Animal Crossing-style pitch-based pseudo-speech as `TMX_s1|` (with optional `duckBgmMask` and direct `.wav` synthesis without Chromium).
    - `render_stream_mix`: Mix multiple simultaneous `TMX_s1|` streams (BGM + SFX + Animalese) via the fixed-voice `StreamMixer` directly to `.wav` without launching Chromium.
- **Fallback if MCP tools are absent in the current session**:
  - **One-shot CLI**: `node ./server/cli.mjs --input <spec.json> --out <output.wav|output.mp3>` (or `--preset fc_shoot --out <out.wav>`)
  - **HTTP API (`127.0.0.1:18790`)**: `npm run api` -> `GET /health`, `GET /api/presets`, `POST /api/render`.

---

## 2. Sound Design & Composition Playbook (Translating Descriptions -> Audio)

### A. Sound Effects (`render_sfx` / `mode: "sfx"`)
Use `"sfx"` for transients, weapons, impacts, UI feedback, and non-scale sweeps.
- **Built-in presets**: `fc_shoot`, `fc_laser`, `fc_explosion`, `fc_jump`, `fc_coin`, `fc_hit`, `fc_powerup`, `sword_slash`, `ui_confirm`.
- **Custom synthesis recipes** (`layers[]`):
  - **Firearm / Shot**: fast exponential downward `square` (`1250Hz -> 160Hz`, `90ms`) + `white` noise with descending `bandpass` (`3400Hz -> 850Hz`, `50ms`).
  - **Heavy Explosion / Boss Slam**: sub-bass `membrane` (`triangle` `140Hz -> 36Hz`, `240ms`) + long decaying `brown` noise through descending `lowpass` (`1100Hz -> 120Hz`, `450ms`).
  - **Charge-Up / Buff / Magic Cast**: `sawtooth` or `sine` upward sweep (`220Hz -> 1320Hz`, `350ms`) + subtle delayed high `bandpass` shimmer.
  - **Crisp UI / Pickup**: 2–3 short `square`/`triangle` steps (`startTimeMs: 0, 55, 110`) with bright octave/fifth jumps and crisp `releaseMs: 25..40`.
- Also consider `bgm` compartments with `waveType: "noise" | "drum"` and `fxType: "punch" | "drop" | "rise"` when you want rhythmic percussion/SFX patterns editable directly in the ToneMatrixEX GUI!

### B. Music / Multi-Section BGM (`render_bgm` / `mode: "bgm"`)
Choose arrangement structure before writing notes:
- **Sectional A -> B or Parallel Multi-Track (`mixMode: "relay"` + `isParallel`)** — **Emits `TMX_v4|`**:
  - Mirror the web UI's block grouping: `isParallel: true` on compartments `#2..#N` makes them start together with `#1` at their own `bpm` and `width`; once every member of a parallel group finishes, playback transitions together to the next non-parallel section (or loops cleanly).
  - Example: Intro solo (`piano + sustain`, 16 steps) -> Main Drop group (`square` Lead + `chromatic` `triangle` Bass [`isParallel: true`] + `drum` Beat [`isParallel: true`]) -> Outro.
- **Continuous Full-Layer (`mixMode: "layer"`)**:
  - All `compartments[]` play from `startSeconds` simultaneously; best for multi-track background music exported straight to `.wav`/`.mp3`.
- **Musical Guardrails**:
  - **Melody vs Bass**: put bass lines in `noteRange: "chromatic"` (`C3..D#4` is chromatic!), leads in `chromatic` (`freePitch: true` whenever using `#`/`b` above `D#4`) or `pentatonic` (`musicbox`/`piano` ambient loops, guaranteed consonant).
  - **Percussion tracks**: combine `waveType: "drum", fxType: "punch"` (kick/tom on low `C3..G3` rows) with `waveType: "noise", fxType: "punch"` (hi-hat/snare crisp transients on `C5..C6`).
  - **Gain staging**: keep lead ~`0.55–0.70`, bass ~`0.75–0.90`, pads/chords ~`0.40–0.55`, drums ~`0.70–0.85`, and leave `normalize: true` for layered/parallel mixes.

---

## 3. Mandatory Verification Before Returning Audio

1. Check tool output `ok === true` and `byteLength > 0`.
2. Inspect **`peakDbfs`** and **`rmsDbfs`**: confirm audio is non-silent (typically `peakDbfs` between `-12` and `-0.5` dBFS, NOT `-120`) and appropriate duration (`durationSeconds`).
3. Review `warnings[]`: if unexpected scale snapping occurred on sharp/flat notes, re-render with `"freePitch": true` on melodic compartments.
4. When BGM was rendered (`tmxCode` non-null), share both the output audio file path and the generated `TMX_v3`/`TMX_v4` code (for `.mp3`, note it's also embedded in ID3) so the user can drag or paste it into the ToneMatrixEX web GUI (`http://127.0.0.1:5173/`).
