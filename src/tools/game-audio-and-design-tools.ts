import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { defineTool } from './registry.js';
import type { FrozenTool } from './schema-lock.js';
import type { ToolContentBlock, ToolContext, ToolDefinition } from '../core/types.js';

export const FROZEN_GAME_AUDIO_AND_DESIGN_TOOLS: readonly FrozenTool[] = [
  { name: 'sfx_synthesize', mutates: true, risk: 'MEDIUM' },
  { name: 'asset_gltf_optimize', mutates: true, risk: 'MEDIUM' },
  { name: 'cc0_asset_fetch', mutates: true, risk: 'MEDIUM' },
  { name: 'game_balance_sim', mutates: false, risk: 'LOW' },
  { name: 'narrative_audit', mutates: true, risk: 'LOW' },
] as const;

export interface GameAudioAndDesignDeps {
  fetchImpl?: typeof fetch;
  /** Optional custom test base URL allowlisted during unit testing alongside official CC0 hosts. */
  testBaseUrl?: string;
}

// ---------------------------------------------------------------------------
// Shared Workspace Path & Deterministic PRNG Helpers
// ---------------------------------------------------------------------------

function resolveSafePath(rawPath: string, ctx: ToolContext): string {
  return ctx.container.policy.path.resolveSafe(rawPath, ctx.projectRoot);
}

function workspaceRel(absPath: string, projectRoot: string): string {
  const rel = relative(projectRoot, absPath).split(sep).join('/');
  return rel === '' ? '.' : rel;
}

function writeFileAtomic(absPath: string, content: Buffer | string): void {
  const dir = dirname(absPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.${basename(absPath)}.${randomUUID()}.tmp`);
  try {
    if (typeof content === 'string') {
      writeFileSync(tmpPath, content, 'utf8');
    } else {
      writeFileSync(tmpPath, content);
    }
    renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors on failed write.
    }
    throw err;
  }
}

/**
 * Deterministic 32-bit Mulberry32 PRNG returning floats in [0, 1).
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashStringSeed(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function hasNullByte(value: string): boolean {
  return value.includes('\0');
}

// ---------------------------------------------------------------------------
// 1. sfx_synthesize — Pure-TS Float32Array PCM + jsfxr-style WAV Synthesizer
// ---------------------------------------------------------------------------

const SFX_WAVEFORMS = [
  'sine',
  'square',
  'sawtooth',
  'triangle',
  'white_noise',
  'pink_noise',
] as const;
export type SfxWaveform = (typeof SFX_WAVEFORMS)[number];

const SFX_PRESET_NAMES = [
  'pickupCoin',
  'laserShoot',
  'explosion',
  'powerUp',
  'hitHurt',
  'jump',
  'blipSelect',
  'swordSlash',
  'shieldBlock',
  'footstepStone',
  'footstepGrass',
  'uiConfirm',
] as const;
export type SfxPresetName = (typeof SFX_PRESET_NAMES)[number];

export interface SfxSynthLayerSpec {
  waveform: SfxWaveform;
  startFreqHz: number;
  endFreqHz: number;
  attackMs: number;
  decayMs: number;
  sustainLevel: number;
  releaseMs: number;
  sustainMs?: number;
  delayMs?: number;
  lowpassHz?: number;
  highpassHz?: number;
  bitcrushBits?: number;
  gain?: number;
  pitchJumpAt?: number;
  pitchJumpMultiplier?: number;
  vibratoHz?: number;
  vibratoDepth?: number;
}

const sfxLayerInputSchema = z
  .object({
    waveform: z.enum(SFX_WAVEFORMS),
    startFreqHz: z.number().min(20).max(20_000),
    endFreqHz: z.number().min(20).max(20_000),
    attackMs: z.number().min(0).max(5000),
    decayMs: z.number().min(0).max(5000),
    sustainLevel: z.number().min(0).max(1),
    releaseMs: z.number().min(0).max(5000),
    sustainMs: z.number().min(0).max(5000).optional(),
    delayMs: z.number().min(0).max(5000).optional(),
    lowpassHz: z.number().min(40).max(22_050).optional(),
    bitcrushBits: z.number().int().min(1).max(16).optional(),
    gain: z.number().min(0).max(4).optional(),
  })
  .strict();

const sfxSynthesizeInputSchema = z
  .object({
    action: z.enum(['preset', 'layered_spec', 'batch_variations']),
    preset: z.enum(SFX_PRESET_NAMES).optional(),
    layers: z.array(sfxLayerInputSchema).min(1).max(4).optional(),
    outputWavPath: z.string().min(1).max(512),
    sampleRate: z.number().int().min(8000).max(96_000).optional(),
    seed: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
    durationScale: z.number().min(0.2).max(5).optional(),
    pitchShiftSemitones: z.number().min(-24).max(24).optional(),
    includeAudioPreview: z.boolean().optional(),
    count: z.number().int().min(2).max(8).optional(),
  })
  .strict();

function buildPresetLayers(preset: SfxPresetName, rng: () => number): SfxSynthLayerSpec[] {
  const jitter = (scale = 0.03): number => 1 + (rng() * 2 - 1) * scale;
  switch (preset) {
    case 'pickupCoin':
      return [
        {
          waveform: 'square',
          startFreqHz: 987.77 * jitter(0.015),
          endFreqHz: 987.77 * jitter(0.015),
          attackMs: 2,
          decayMs: 45,
          sustainLevel: 0.65,
          sustainMs: 55,
          releaseMs: 130,
          pitchJumpAt: 0.32,
          pitchJumpMultiplier: 1.3348,
          lowpassHz: 9000,
          gain: 0.85,
        },
        {
          waveform: 'sine',
          startFreqHz: 1975.53 * jitter(0.01),
          endFreqHz: 2637.02 * jitter(0.01),
          attackMs: 4,
          decayMs: 60,
          sustainLevel: 0.35,
          sustainMs: 40,
          releaseMs: 140,
          pitchJumpAt: 0.32,
          pitchJumpMultiplier: 1.3348,
          gain: 0.45,
        },
      ];
    case 'laserShoot':
      return [
        {
          waveform: 'sawtooth',
          startFreqHz: 1280 * jitter(0.04),
          endFreqHz: 135 * jitter(0.04),
          attackMs: 1,
          decayMs: 55,
          sustainLevel: 0.4,
          sustainMs: 25,
          releaseMs: 85,
          lowpassHz: 6400,
          gain: 0.9,
        },
        {
          waveform: 'square',
          startFreqHz: 920 * jitter(0.03),
          endFreqHz: 95 * jitter(0.03),
          attackMs: 1,
          decayMs: 40,
          sustainLevel: 0.25,
          sustainMs: 15,
          releaseMs: 65,
          bitcrushBits: 8,
          gain: 0.45,
        },
      ];
    case 'explosion':
      return [
        {
          waveform: 'pink_noise',
          startFreqHz: 420 * jitter(0.05),
          endFreqHz: 55 * jitter(0.05),
          attackMs: 3,
          decayMs: 160,
          sustainLevel: 0.52,
          sustainMs: 90,
          releaseMs: 380,
          lowpassHz: 950,
          bitcrushBits: 7,
          gain: 1.0,
        },
        {
          waveform: 'sine',
          startFreqHz: 145 * jitter(0.03),
          endFreqHz: 32 * jitter(0.03),
          attackMs: 2,
          decayMs: 140,
          sustainLevel: 0.45,
          sustainMs: 60,
          releaseMs: 260,
          lowpassHz: 280,
          gain: 0.95,
        },
        {
          waveform: 'white_noise',
          startFreqHz: 2400,
          endFreqHz: 400,
          attackMs: 1,
          decayMs: 45,
          sustainLevel: 0.1,
          releaseMs: 70,
          lowpassHz: 3800,
          gain: 0.55,
        },
      ];
    case 'powerUp':
      return [
        {
          waveform: 'triangle',
          startFreqHz: 330 * jitter(0.02),
          endFreqHz: 1320 * jitter(0.02),
          attackMs: 8,
          decayMs: 90,
          sustainLevel: 0.7,
          sustainMs: 120,
          releaseMs: 160,
          vibratoHz: 14,
          vibratoDepth: 0.04,
          gain: 0.85,
        },
        {
          waveform: 'square',
          startFreqHz: 495 * jitter(0.02),
          endFreqHz: 1980 * jitter(0.02),
          attackMs: 12,
          decayMs: 80,
          sustainLevel: 0.35,
          sustainMs: 110,
          releaseMs: 150,
          lowpassHz: 5500,
          gain: 0.4,
        },
      ];
    case 'hitHurt':
      return [
        {
          waveform: 'sawtooth',
          startFreqHz: 360 * jitter(0.05),
          endFreqHz: 72 * jitter(0.05),
          attackMs: 1,
          decayMs: 45,
          sustainLevel: 0.25,
          releaseMs: 65,
          bitcrushBits: 6,
          lowpassHz: 2600,
          gain: 0.85,
        },
        {
          waveform: 'white_noise',
          startFreqHz: 1800,
          endFreqHz: 300,
          attackMs: 1,
          decayMs: 35,
          sustainLevel: 0.15,
          releaseMs: 55,
          lowpassHz: 2200,
          bitcrushBits: 5,
          gain: 0.65,
        },
      ];
    case 'jump':
      return [
        {
          waveform: 'square',
          startFreqHz: 185 * jitter(0.025),
          endFreqHz: 640 * jitter(0.025),
          attackMs: 3,
          decayMs: 65,
          sustainLevel: 0.55,
          sustainMs: 45,
          releaseMs: 95,
          lowpassHz: 4800,
          gain: 0.8,
        },
        {
          waveform: 'sine',
          startFreqHz: 185 * jitter(0.02),
          endFreqHz: 640 * jitter(0.02),
          attackMs: 2,
          decayMs: 55,
          sustainLevel: 0.5,
          sustainMs: 45,
          releaseMs: 90,
          gain: 0.5,
        },
      ];
    case 'blipSelect':
      return [
        {
          waveform: 'square',
          startFreqHz: 660 * jitter(0.015),
          endFreqHz: 880 * jitter(0.015),
          attackMs: 1,
          decayMs: 28,
          sustainLevel: 0.35,
          sustainMs: 14,
          releaseMs: 38,
          pitchJumpAt: 0.45,
          pitchJumpMultiplier: 1.25,
          lowpassHz: 6800,
          gain: 0.85,
        },
      ];
    case 'swordSlash':
      return [
        {
          waveform: 'pink_noise',
          startFreqHz: 2800 * jitter(0.05),
          endFreqHz: 620 * jitter(0.05),
          attackMs: 8,
          decayMs: 55,
          sustainLevel: 0.35,
          sustainMs: 20,
          releaseMs: 95,
          lowpassHz: 5200,
          highpassHz: 450,
          gain: 0.9,
        },
        {
          waveform: 'triangle',
          startFreqHz: 1950 * jitter(0.03),
          endFreqHz: 780 * jitter(0.03),
          attackMs: 3,
          decayMs: 40,
          sustainLevel: 0.15,
          releaseMs: 80,
          gain: 0.32,
        },
      ];
    case 'shieldBlock':
      return [
        {
          waveform: 'square',
          startFreqHz: 540 * jitter(0.03),
          endFreqHz: 290 * jitter(0.03),
          attackMs: 1,
          decayMs: 50,
          sustainLevel: 0.25,
          releaseMs: 130,
          lowpassHz: 3800,
          gain: 0.75,
        },
        {
          waveform: 'sine',
          startFreqHz: 1420 * jitter(0.02),
          endFreqHz: 1390 * jitter(0.02),
          attackMs: 1,
          decayMs: 65,
          sustainLevel: 0.2,
          releaseMs: 155,
          gain: 0.55,
        },
        {
          waveform: 'white_noise',
          startFreqHz: 3200,
          endFreqHz: 900,
          attackMs: 1,
          decayMs: 22,
          sustainLevel: 0.05,
          releaseMs: 35,
          lowpassHz: 4500,
          gain: 0.65,
        },
      ];
    case 'footstepStone':
      return [
        {
          waveform: 'white_noise',
          startFreqHz: 2600 * jitter(0.06),
          endFreqHz: 850 * jitter(0.06),
          attackMs: 1,
          decayMs: 22,
          sustainLevel: 0.1,
          releaseMs: 32,
          lowpassHz: 3400,
          highpassHz: 300,
          gain: 0.85,
        },
        {
          waveform: 'sine',
          startFreqHz: 155 * jitter(0.05),
          endFreqHz: 62 * jitter(0.05),
          attackMs: 1,
          decayMs: 28,
          sustainLevel: 0.12,
          releaseMs: 38,
          lowpassHz: 320,
          gain: 0.75,
        },
      ];
    case 'footstepGrass':
      return [
        {
          waveform: 'pink_noise',
          startFreqHz: 1800 * jitter(0.06),
          endFreqHz: 950 * jitter(0.06),
          attackMs: 6,
          decayMs: 42,
          sustainLevel: 0.28,
          sustainMs: 14,
          releaseMs: 55,
          lowpassHz: 2900,
          highpassHz: 520,
          gain: 0.85,
        },
        {
          waveform: 'white_noise',
          delayMs: 18,
          startFreqHz: 3400,
          endFreqHz: 1600,
          attackMs: 5,
          decayMs: 30,
          sustainLevel: 0.15,
          releaseMs: 45,
          lowpassHz: 4200,
          highpassHz: 900,
          gain: 0.45,
        },
      ];
    case 'uiConfirm':
      return [
        {
          waveform: 'sine',
          startFreqHz: 587.33 * jitter(0.01),
          endFreqHz: 587.33 * jitter(0.01),
          attackMs: 4,
          decayMs: 45,
          sustainLevel: 0.5,
          sustainMs: 30,
          releaseMs: 85,
          gain: 0.75,
        },
        {
          waveform: 'triangle',
          delayMs: 65,
          startFreqHz: 880 * jitter(0.01),
          endFreqHz: 880 * jitter(0.01),
          attackMs: 4,
          decayMs: 55,
          sustainLevel: 0.55,
          sustainMs: 45,
          releaseMs: 120,
          lowpassHz: 7500,
          gain: 0.85,
        },
      ];
  }
}

interface SynthesizedAudioResult {
  pcmFloat: Float32Array;
  wavBuffer: Buffer;
  sampleRate: number;
  sampleCount: number;
  durationMs: number;
  peakDbfs: number;
  rmsDb: number;
}

function renderLayersToWav(
  layers: readonly SfxSynthLayerSpec[],
  sampleRate: number,
  seed: number,
  durationScale = 1,
  pitchShiftSemitones = 0,
): SynthesizedAudioResult {
  const pitchFactor = Math.pow(2, pitchShiftSemitones / 12);
  const rng = mulberry32(seed);

  let maxEndSample = 1;
  const prepared = layers.map((layer) => {
    const delaySec = ((layer.delayMs ?? 0) * durationScale) / 1000;
    const attackSec = (layer.attackMs * durationScale) / 1000;
    const decaySec = (layer.decayMs * durationScale) / 1000;
    const rawSustainMs =
      layer.sustainMs !== undefined
        ? layer.sustainMs
        : layer.attackMs + layer.decayMs + layer.releaseMs <= 0
          ? 50
          : 0;
    const sustainSec = (rawSustainMs * durationScale) / 1000;
    const releaseSec = (layer.releaseMs * durationScale) / 1000;

    const delaySamples = Math.max(0, Math.round(delaySec * sampleRate));
    const attackSamples = Math.max(0, Math.round(attackSec * sampleRate));
    const decaySamples = Math.max(0, Math.round(decaySec * sampleRate));
    const sustainSamples = Math.max(0, Math.round(sustainSec * sampleRate));
    const releaseSamples = Math.max(0, Math.round(releaseSec * sampleRate));
    const activeSamples = Math.max(
      1,
      attackSamples + decaySamples + sustainSamples + releaseSamples,
    );
    const endSample = delaySamples + activeSamples;
    if (endSample > maxEndSample) maxEndSample = endSample;

    return {
      layer,
      delaySamples,
      attackSamples,
      decaySamples,
      sustainSamples,
      releaseSamples,
      activeSamples,
    };
  });

  const mix = new Float32Array(maxEndSample);
  const dt = 1 / sampleRate;

  for (const item of prepared) {
    const {
      layer,
      delaySamples,
      attackSamples,
      decaySamples,
      sustainSamples,
      releaseSamples,
      activeSamples,
    } = item;
    const startFreq = Math.max(20, Math.min(sampleRate * 0.48, layer.startFreqHz * pitchFactor));
    const endFreq = Math.max(20, Math.min(sampleRate * 0.48, layer.endFreqHz * pitchFactor));
    const freqRatio = endFreq / startFreq;
    const gain = layer.gain ?? 1;
    const sustainLevel = Math.max(0, Math.min(1, layer.sustainLevel));

    // Paul Kellet pink-noise filter states
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;

    // One-pole low-pass and high-pass filter states
    const hasLowpass = layer.lowpassHz !== undefined;
    const lpCutoff = Math.max(40, Math.min(sampleRate * 0.49, (layer.lowpassHz ?? 20_000) * pitchFactor));
    const lpRc = 1 / (2 * Math.PI * lpCutoff);
    const lpAlpha = dt / (lpRc + dt);
    let lpState = 0;

    const hasHighpass = layer.highpassHz !== undefined;
    const hpCutoff = Math.max(20, Math.min(sampleRate * 0.45, (layer.highpassHz ?? 20) * pitchFactor));
    const hpRc = 1 / (2 * Math.PI * hpCutoff);
    const hpAlpha = hpRc / (hpRc + dt);
    let hpPrevIn = 0;
    let hpState = 0;

    const crushLevels =
      layer.bitcrushBits !== undefined && layer.bitcrushBits < 16
        ? Math.pow(2, Math.max(1, layer.bitcrushBits) - 1)
        : 0;
    const invCrushLevels = crushLevels > 0 ? 1 / crushLevels : 0;

    let phase = 0;
    const decayEnd = attackSamples + decaySamples;
    const sustainEnd = decayEnd + sustainSamples;
    const invActiveMinusOne = activeSamples > 1 ? 1 / (activeSamples - 1) : 0;
    const freqStep = activeSamples > 1 ? Math.pow(freqRatio, invActiveMinusOne) : 1;
    const nyquistLimit = sampleRate * 0.49;
    const twoPi = 2 * Math.PI;
    const vibAngular = (layer.vibratoHz ?? 0) * twoPi * dt;
    const vibDepth = layer.vibratoDepth ?? 0;
    const hasVib = layer.vibratoHz !== undefined && layer.vibratoDepth !== undefined;
    const jumpSample =
      layer.pitchJumpAt !== undefined ? Math.floor(layer.pitchJumpAt * (activeSamples - 1)) : -1;
    const jumpMult = layer.pitchJumpMultiplier ?? 1;
    const invAttack = attackSamples > 0 ? 1 / attackSamples : 0;
    const invDecay = decaySamples > 0 ? 1 / decaySamples : 0;
    const invRelease = releaseSamples > 0 ? 1 / releaseSamples : 0;
    const startRel =
      attackSamples === 0 && decaySamples === 0 && sustainSamples === 0 ? 1 : sustainLevel;
    const waveKind = layer.waveform;

    let runningFreq = startFreq;

    for (let i = 0; i < activeSamples; i += 1) {
      let freq = runningFreq;
      runningFreq *= freqStep;
      if (jumpSample >= 0 && i >= jumpSample) {
        freq *= jumpMult;
      }
      if (hasVib) {
        freq *= 1 + Math.sin(vibAngular * i) * vibDepth;
      }
      if (freq > nyquistLimit) freq = nyquistLimit;

      // ADSR envelope
      let env = sustainLevel;
      if (i < attackSamples) {
        env = i * invAttack;
      } else if (i < decayEnd) {
        env = 1 + (sustainLevel - 1) * ((i - attackSamples) * invDecay);
      } else if (i < sustainEnd) {
        env = sustainLevel;
      } else if (releaseSamples > 0) {
        const relVal = startRel * (1 - (i - sustainEnd) * invRelease);
        env = relVal > 0 ? relVal : 0;
      }

      // Oscillator / noise sample
      let sample = 0;
      switch (waveKind) {
        case 'sine':
          sample = Math.sin(twoPi * phase);
          break;
        case 'square':
          sample = phase < 0.5 ? 1 : -1;
          break;
        case 'sawtooth':
          sample = 2 * phase - 1;
          break;
        case 'triangle':
          sample = phase < 0.5 ? 4 * phase - 1 : 3 - 4 * phase;
          break;
        case 'white_noise':
          sample = rng() * 2 - 1;
          break;
        case 'pink_noise': {
          const white = rng() * 2 - 1;
          b0 = 0.99886 * b0 + white * 0.0555179;
          b1 = 0.99332 * b1 + white * 0.0750759;
          b2 = 0.96900 * b2 + white * 0.1538520;
          b3 = 0.86650 * b3 + white * 0.3104856;
          b4 = 0.55000 * b4 + white * 0.5329522;
          b5 = -0.7616 * b5 - white * 0.0168980;
          sample = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.18;
          b6 = white * 0.115926;
          break;
        }
      }

      phase += freq * dt;
      if (phase >= 1) phase -= Math.floor(phase);

      if (hasHighpass) {
        hpState = hpAlpha * (hpState + sample - hpPrevIn);
        hpPrevIn = sample;
        sample = hpState;
      }
      if (hasLowpass) {
        lpState += lpAlpha * (sample - lpState);
        sample = lpState;
      }
      if (crushLevels > 0) {
        sample = Math.round(sample * crushLevels) * invCrushLevels;
      }

      const targetIdx = delaySamples + i;
      if (targetIdx < mix.length) {
        mix[targetIdx] = (mix[targetIdx] ?? 0) + sample * env * gain;
      }
    }
  }

  // Peak normalize to -1.0 dBFS (~0.8912509381337456)
  const targetPeak = Math.pow(10, -1.0 / 20);
  let rawPeak = 0;
  for (let i = 0; i < mix.length; i += 1) {
    const abs = Math.abs(mix[i] ?? 0);
    if (abs > rawPeak) rawPeak = abs;
  }

  const normScale = rawPeak > 1e-9 ? targetPeak / rawPeak : 0;
  let finalPeak = 0;
  let sumSq = 0;
  for (let i = 0; i < mix.length; i += 1) {
    let scaled = (mix[i] ?? 0) * normScale;
    if (scaled > 1) scaled = 1;
    else if (scaled < -1) scaled = -1;
    mix[i] = scaled;
    const abs = scaled < 0 ? -scaled : scaled;
    if (abs > finalPeak) finalPeak = abs;
    sumSq += scaled * scaled;
  }

  const rms = mix.length > 0 ? Math.sqrt(sumSq / mix.length) : 0;
  const peakDbfs = finalPeak > 1e-12 ? Number((20 * Math.log10(finalPeak)).toFixed(3)) : -120;
  const rmsDb = rms > 1e-12 ? Number((20 * Math.log10(rms)).toFixed(3)) : -120;

  const wavBuffer = encodePcm16MonoWav(mix, sampleRate);
  const durationMs = Number(((mix.length / sampleRate) * 1000).toFixed(2));

  return {
    pcmFloat: mix,
    wavBuffer,
    sampleRate,
    sampleCount: mix.length,
    durationMs,
    peakDbfs,
    rmsDb,
  };
}

function encodePcm16MonoWav(samples: Float32Array, sampleRate: number): Buffer {
  const dataBytes = samples.length * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);

  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM fmt chunk length
  buf.writeUInt16LE(1, 20); // AudioFormat = 1 (Linear PCM)
  buf.writeUInt16LE(1, 22); // NumChannels = 1 (Mono)
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // ByteRate = SampleRate * BlockAlign
  buf.writeUInt16LE(2, 32); // BlockAlign = NumChannels * BitsPerSample / 8
  buf.writeUInt16LE(16, 34); // BitsPerSample = 16
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    let clamped = samples[i] ?? 0;
    if (clamped > 1) clamped = 1;
    else if (clamped < -1) clamped = -1;
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    const s = int16 < -32768 ? -32768 : int16 > 32767 ? 32767 : int16;
    buf[offset] = s & 0xff;
    buf[offset + 1] = (s >> 8) & 0xff;
    offset += 2;
  }
  return buf;
}

function makeAudioContentBlock(wavBuffer: Buffer): ToolContentBlock {
  const block = {
    kind: 'audio' as const,
    mimeType: 'audio/wav',
    data: wavBuffer.toString('base64'),
  };
  return block as unknown as ToolContentBlock;
}

// ---------------------------------------------------------------------------
// 2. asset_gltf_optimize — Pure-TS GLB 2.0 & .gltf Inspector + Optimizer
// ---------------------------------------------------------------------------

const GLTF_TARGET_PROFILES = [
  'godot_mobile',
  'godot_desktop',
  'unity_urp',
  'web_threejs',
  'vr_quest',
] as const;
export type GltfTargetProfile = (typeof GLTF_TARGET_PROFILES)[number];

interface ProfileBudgetSpec {
  maxTriangles: number;
  maxVertices: number;
  maxMaterials: number;
  maxPrimitives: number;
  maxJointsPerSkin: number;
  maxVramMb: number;
  maxTextureDimension: number;
}

const PROFILE_BUDGETS: Record<GltfTargetProfile, ProfileBudgetSpec> = {
  godot_mobile: {
    maxTriangles: 35_000,
    maxVertices: 65_535,
    maxMaterials: 8,
    maxPrimitives: 16,
    maxJointsPerSkin: 64,
    maxVramMb: 32,
    maxTextureDimension: 2048,
  },
  godot_desktop: {
    maxTriangles: 150_000,
    maxVertices: 300_000,
    maxMaterials: 24,
    maxPrimitives: 64,
    maxJointsPerSkin: 256,
    maxVramMb: 128,
    maxTextureDimension: 4096,
  },
  unity_urp: {
    maxTriangles: 100_000,
    maxVertices: 200_000,
    maxMaterials: 16,
    maxPrimitives: 48,
    maxJointsPerSkin: 128,
    maxVramMb: 96,
    maxTextureDimension: 4096,
  },
  web_threejs: {
    maxTriangles: 50_000,
    maxVertices: 100_000,
    maxMaterials: 12,
    maxPrimitives: 24,
    maxJointsPerSkin: 64,
    maxVramMb: 48,
    maxTextureDimension: 2048,
  },
  vr_quest: {
    maxTriangles: 25_000,
    maxVertices: 50_000,
    maxMaterials: 4,
    maxPrimitives: 12,
    maxJointsPerSkin: 64,
    maxVramMb: 24,
    maxTextureDimension: 2048,
  },
};

const GLB_MAGIC = 0x46546c67; // 'glTF'
const GLB_VERSION_2 = 2;
const GLB_CHUNK_JSON = 0x4e4f534a; // 'JSON'
const GLB_CHUNK_BIN = 0x004e4942; // 'BIN\0'

const COMPONENT_BYTE_SIZES: Record<number, number> = {
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4, // FLOAT
};

const ACCESSOR_TYPE_COUNTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
  type: string;
  min?: number[];
  max?: number[];
  sparse?: Record<string, unknown>;
  name?: string;
  extras?: unknown;
  extensions?: Record<string, unknown>;
}

interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  target?: number;
  name?: string;
  extras?: unknown;
  extensions?: Record<string, unknown>;
}

interface GltfBuffer {
  uri?: string;
  byteLength: number;
  name?: string;
  extras?: unknown;
  extensions?: Record<string, unknown>;
}

interface GltfPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
  targets?: Array<Record<string, number>>;
  extras?: unknown;
  extensions?: Record<string, unknown>;
}

interface GltfMesh {
  primitives: GltfPrimitive[];
  weights?: number[];
  name?: string;
  extras?: unknown;
  extensions?: Record<string, unknown>;
}

interface GltfNode {
  camera?: number;
  children?: number[];
  skin?: number;
  matrix?: number[];
  mesh?: number;
  rotation?: number[];
  scale?: number[];
  translation?: number[];
  weights?: number[];
  name?: string;
  extras?: unknown;
  extensions?: Record<string, unknown>;
}

interface GltfSkin {
  inverseBindMatrices?: number;
  skeleton?: number;
  joints: number[];
  name?: string;
  extras?: unknown;
  extensions?: Record<string, unknown>;
}

interface GltfImage {
  uri?: string;
  mimeType?: string;
  bufferView?: number;
  name?: string;
  extras?: unknown;
  extensions?: Record<string, unknown>;
}

interface GltfTexture {
  sampler?: number;
  source?: number;
  name?: string;
  extras?: unknown;
  extensions?: Record<string, unknown>;
}

interface GltfAnimationChannel {
  sampler: number;
  target: {
    node?: number;
    path: string;
    extras?: unknown;
    extensions?: Record<string, unknown>;
  };
  extras?: unknown;
  extensions?: Record<string, unknown>;
}

interface GltfAnimationSampler {
  input: number;
  interpolation?: string;
  output: number;
  extras?: unknown;
  extensions?: Record<string, unknown>;
}

interface GltfAnimation {
  channels: GltfAnimationChannel[];
  samplers: GltfAnimationSampler[];
  name?: string;
  extras?: unknown;
  extensions?: Record<string, unknown>;
}

interface GltfDocument {
  asset: {
    version: string;
    minVersion?: string;
    generator?: string;
    copyright?: string;
    extras?: unknown;
    extensions?: Record<string, unknown>;
  };
  scene?: number;
  scenes?: Array<{
    nodes?: number[];
    name?: string;
    extras?: unknown;
    extensions?: Record<string, unknown>;
  }>;
  nodes?: GltfNode[];
  meshes?: GltfMesh[];
  accessors?: GltfAccessor[];
  bufferViews?: GltfBufferView[];
  buffers?: GltfBuffer[];
  materials?: Array<Record<string, unknown>>;
  textures?: GltfTexture[];
  images?: GltfImage[];
  samplers?: Array<Record<string, unknown>>;
  skins?: GltfSkin[];
  animations?: GltfAnimation[];
  cameras?: Array<Record<string, unknown>>;
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  extensions?: Record<string, unknown>;
  extras?: unknown;
}

export interface GltfDiagnostic {
  severity: 'info' | 'warn' | 'error';
  code: string;
  message: string;
}

const assetGltfOptimizeInputSchema = z
  .object({
    inputPath: z.string().min(1).max(512),
    targetProfile: z.enum(GLTF_TARGET_PROFILES).optional(),
    outputGlbPath: z.string().min(1).max(512).optional(),
    inspectOnly: z.boolean().optional(),
  })
  .strict();

function decodeDataUri(uri: string): Buffer | null {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(uri);
  if (!match) return null;
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? '';
  return isBase64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8');
}

function parseGlbOrGltf(
  rawBytes: Buffer,
  ext: string,
  inputDir: string,
  ctx: ToolContext,
): { doc: GltfDocument; buffersData: Array<Buffer | null>; isGlb: boolean } {
  if (ext === '.glb' || (rawBytes.byteLength >= 12 && rawBytes.readUInt32LE(0) === GLB_MAGIC)) {
    if (rawBytes.byteLength < 20) {
      throw new Error('Invalid GLB: file is shorter than minimum 20-byte GLB header + JSON chunk.');
    }
    const magic = rawBytes.readUInt32LE(0);
    if (magic !== GLB_MAGIC) {
      throw new Error(`Invalid GLB magic header: expected 0x46546C67, got 0x${magic.toString(16)}.`);
    }
    const version = rawBytes.readUInt32LE(4);
    if (version !== GLB_VERSION_2) {
      throw new Error(`Unsupported GLB version: expected 2, got ${version}.`);
    }
    const declaredLength = rawBytes.readUInt32LE(8);
    if (declaredLength > rawBytes.byteLength || declaredLength < 20) {
      throw new Error(
        `Invalid GLB declared byte length (${declaredLength}) for file of ${rawBytes.byteLength} bytes.`,
      );
    }

    let offset = 12;
    let jsonChunk: Buffer | null = null;
    let binChunk: Buffer | null = null;
    let chunkIndex = 0;

    while (offset + 8 <= declaredLength) {
      const chunkLength = rawBytes.readUInt32LE(offset);
      const chunkType = rawBytes.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      const dataEnd = dataStart + chunkLength;
      if (dataEnd > declaredLength) {
        throw new Error(`Truncated GLB chunk at offset ${offset} (declared ${chunkLength} bytes).`);
      }
      const slice = rawBytes.subarray(dataStart, dataEnd);
      if (chunkIndex === 0) {
        if (chunkType !== GLB_CHUNK_JSON) {
          throw new Error(
            `Invalid GLB first chunk type: expected JSON (0x4E4F534A), got 0x${chunkType.toString(16)}.`,
          );
        }
        jsonChunk = slice;
      } else if (chunkType === GLB_CHUNK_BIN && binChunk === null) {
        binChunk = slice;
      }
      offset = dataEnd;
      chunkIndex += 1;
    }

    if (!jsonChunk) {
      throw new Error('Invalid GLB: missing JSON chunk.');
    }
    // Trim trailing 0x20/0x00 padding allowed in GLB JSON chunk
    const jsonText = jsonChunk.toString('utf8').replace(/[\x20\0]+$/g, '');
    const doc = JSON.parse(jsonText) as GltfDocument;
    const buffers = doc.buffers ?? [];
    const buffersData: Array<Buffer | null> = buffers.map((b, idx) => {
      if (idx === 0 && !b.uri && binChunk) return binChunk;
      if (b.uri) {
        const inline = decodeDataUri(b.uri);
        if (inline) return inline;
        const binPath = resolveSafePath(join(inputDir, b.uri), ctx);
        if (existsSync(binPath) && statSync(binPath).isFile()) {
          return readFileSync(binPath);
        }
      }
      return null;
    });
    return { doc, buffersData, isGlb: true };
  }

  const jsonText = rawBytes.toString('utf8');
  const doc = JSON.parse(jsonText) as GltfDocument;
  const buffers = doc.buffers ?? [];
  const buffersData: Array<Buffer | null> = buffers.map((b) => {
    if (!b.uri) return null;
    const inline = decodeDataUri(b.uri);
    if (inline) return inline;
    const binPath = resolveSafePath(join(inputDir, b.uri), ctx);
    if (existsSync(binPath) && statSync(binPath).isFile()) {
      return readFileSync(binPath);
    }
    return null;
  });
  return { doc, buffersData, isGlb: false };
}

function inspectImageDimensions(buf: Buffer): { width: number; height: number } | null {
  // PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20)
  if (
    buf.byteLength >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }

  // JPEG: scan 0xFF markers for SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15
  if (buf.byteLength >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let pos = 2;
    while (pos + 9 <= buf.byteLength) {
      if (buf[pos] !== 0xff) {
        pos += 1;
        continue;
      }
      while (pos < buf.byteLength && buf[pos] === 0xff) {
        pos += 1;
      }
      if (pos >= buf.byteLength) break;
      const marker = buf[pos] ?? 0;
      pos += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (pos + 2 > buf.byteLength) break;
      const segLen = buf.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > buf.byteLength) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7 && pos + 7 <= buf.byteLength) {
        const height = buf.readUInt16BE(pos + 3);
        const width = buf.readUInt16BE(pos + 5);
        if (width > 0 && height > 0) return { width, height };
      }
      pos += segLen;
    }
  }
  return null;
}

function stripExtrasDeep(value: unknown): number {
  if (value === null || typeof value !== 'object') return 0;
  if (Array.isArray(value)) {
    let count = 0;
    for (const item of value) {
      count += stripExtrasDeep(item);
    }
    return count;
  }
  const obj = value as Record<string, unknown>;
  let removed = 0;
  if ('extras' in obj) {
    delete obj.extras;
    removed += 1;
  }
  for (const key of Object.keys(obj)) {
    removed += stripExtrasDeep(obj[key]);
  }
  return removed;
}

function collectMaterialTextureIndices(mat: Record<string, unknown>): number[] {
  const found: number[] = [];
  const visit = (val: unknown): void => {
    if (val === null || typeof val !== 'object') return;
    if (Array.isArray(val)) {
      for (const item of val) visit(item);
      return;
    }
    const rec = val as Record<string, unknown>;
    if (typeof rec.index === 'number' && Number.isInteger(rec.index) && rec.index >= 0) {
      // Standard glTF TextureInfo / NormalTextureInfo / OcclusionTextureInfo shape
      found.push(rec.index);
    }
    for (const k of Object.keys(rec)) {
      visit(rec[k]);
    }
  };
  visit(mat);
  return found;
}

function remapMaterialTextureIndices(
  mat: Record<string, unknown>,
  texRemap: Map<number, number>,
): Record<string, unknown> {
  const cloneValue = (val: unknown): unknown => {
    if (val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(cloneValue);
    const rec = val as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec)) {
      if (k === 'index' && typeof rec.index === 'number' && texRemap.has(rec.index)) {
        out.index = texRemap.get(rec.index);
      } else {
        out[k] = cloneValue(rec[k]);
      }
    }
    return out;
  };
  return cloneValue(mat) as Record<string, unknown>;
}

function optimizeAndPackGlb(
  sourceDoc: GltfDocument,
  buffersData: Array<Buffer | null>,
): {
  glbBuffer: Buffer;
  strippedExtrasCount: number;
  strippedOrphanNodes: number;
  strippedUnusedMaterials: number;
  strippedUnusedAccessors: number;
} {
  const doc = JSON.parse(JSON.stringify(sourceDoc)) as GltfDocument;
  const strippedExtrasCount = stripExtrasDeep(doc);

  const nodes = doc.nodes ?? [];
  const meshes = doc.meshes ?? [];
  const materials = doc.materials ?? [];
  const textures = doc.textures ?? [];
  const images = doc.images ?? [];
  const samplers = doc.samplers ?? [];
  const skins = doc.skins ?? [];
  const animations = doc.animations ?? [];
  const cameras = doc.cameras ?? [];
  const accessors = doc.accessors ?? [];
  const bufferViews = doc.bufferViews ?? [];

  // 1. Determine reachable nodes from scenes (or fallback to all referenced roots if no scenes)
  const liveNodes = new Set<number>();
  const markNode = (idx: number): void => {
    if (idx < 0 || idx >= nodes.length || liveNodes.has(idx)) return;
    liveNodes.add(idx);
    const n = nodes[idx];
    if (!n) return;
    for (const child of n.children ?? []) {
      markNode(child);
    }
    if (n.skin !== undefined) {
      const sk = skins[n.skin];
      if (sk) {
        if (sk.skeleton !== undefined) markNode(sk.skeleton);
        for (const j of sk.joints) markNode(j);
      }
    }
  };

  if (doc.scenes && doc.scenes.length > 0) {
    for (const sc of doc.scenes) {
      for (const rootIdx of sc.nodes ?? []) {
        markNode(rootIdx);
      }
    }
  } else {
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      if (n && (n.mesh !== undefined || n.camera !== undefined || n.skin !== undefined || (n.children?.length ?? 0) > 0)) {
        markNode(i);
      }
    }
  }

  for (const anim of animations) {
    for (const ch of anim.channels) {
      if (ch.target.node !== undefined && liveNodes.has(ch.target.node)) {
        markNode(ch.target.node);
      }
    }
  }

  // 2. Determine live meshes, skins, cameras, materials, textures, images, samplers, accessors, bufferViews
  const liveMeshes = new Set<number>();
  const liveSkins = new Set<number>();
  const liveCameras = new Set<number>();
  for (const nIdx of liveNodes) {
    const n = nodes[nIdx];
    if (!n) continue;
    if (n.mesh !== undefined && n.mesh >= 0 && n.mesh < meshes.length) liveMeshes.add(n.mesh);
    if (n.skin !== undefined && n.skin >= 0 && n.skin < skins.length) liveSkins.add(n.skin);
    if (n.camera !== undefined && n.camera >= 0 && n.camera < cameras.length) liveCameras.add(n.camera);
  }
  // If file is a mesh-library without scenes/nodes, preserve meshes directly
  if (nodes.length === 0 && meshes.length > 0) {
    for (let i = 0; i < meshes.length; i += 1) liveMeshes.add(i);
  }

  const liveMaterials = new Set<number>();
  const liveAccessors = new Set<number>();
  for (const mIdx of liveMeshes) {
    const m = meshes[mIdx];
    if (!m) continue;
    for (const prim of m.primitives) {
      if (prim.material !== undefined && prim.material >= 0 && prim.material < materials.length) {
        liveMaterials.add(prim.material);
      }
      if (prim.indices !== undefined && prim.indices >= 0 && prim.indices < accessors.length) {
        liveAccessors.add(prim.indices);
      }
      for (const accIdx of Object.values(prim.attributes)) {
        if (accIdx >= 0 && accIdx < accessors.length) liveAccessors.add(accIdx);
      }
      for (const target of prim.targets ?? []) {
        for (const accIdx of Object.values(target)) {
          if (accIdx >= 0 && accIdx < accessors.length) liveAccessors.add(accIdx);
        }
      }
    }
  }

  for (const sIdx of liveSkins) {
    const sk = skins[sIdx];
    if (sk?.inverseBindMatrices !== undefined && sk.inverseBindMatrices >= 0 && sk.inverseBindMatrices < accessors.length) {
      liveAccessors.add(sk.inverseBindMatrices);
    }
  }

  const keptAnimations: GltfAnimation[] = [];
  for (const anim of animations) {
    const validChannels = anim.channels.filter(
      (ch) => ch.target.node === undefined || liveNodes.has(ch.target.node),
    );
    if (validChannels.length === 0) continue;
    const usedAnimSamplers = new Set<number>(validChannels.map((c) => c.sampler));
    const samplerRemap = new Map<number, number>();
    const newAnimSamplers: GltfAnimationSampler[] = [];
    for (let sIdx = 0; sIdx < anim.samplers.length; sIdx += 1) {
      if (!usedAnimSamplers.has(sIdx)) continue;
      const smp = anim.samplers[sIdx];
      if (!smp) continue;
      samplerRemap.set(sIdx, newAnimSamplers.length);
      newAnimSamplers.push({ ...smp });
      if (smp.input >= 0 && smp.input < accessors.length) liveAccessors.add(smp.input);
      if (smp.output >= 0 && smp.output < accessors.length) liveAccessors.add(smp.output);
    }
    keptAnimations.push({
      ...(anim.name !== undefined ? { name: anim.name } : {}),
      ...(anim.extensions !== undefined ? { extensions: anim.extensions } : {}),
      channels: validChannels.map((ch) => ({
        ...ch,
        sampler: samplerRemap.get(ch.sampler) ?? 0,
      })),
      samplers: newAnimSamplers,
    });
  }

  const liveTextures = new Set<number>();
  for (const matIdx of liveMaterials) {
    const mat = materials[matIdx];
    if (!mat) continue;
    for (const tIdx of collectMaterialTextureIndices(mat)) {
      if (tIdx >= 0 && tIdx < textures.length) liveTextures.add(tIdx);
    }
  }

  const liveImages = new Set<number>();
  const liveSamplers = new Set<number>();
  for (const tIdx of liveTextures) {
    const tex = textures[tIdx];
    if (!tex) continue;
    if (tex.source !== undefined && tex.source >= 0 && tex.source < images.length) {
      liveImages.add(tex.source);
    }
    if (tex.sampler !== undefined && tex.sampler >= 0 && tex.sampler < samplers.length) {
      liveSamplers.add(tex.sampler);
    }
  }

  const liveBufferViews = new Set<number>();
  for (const accIdx of liveAccessors) {
    const acc = accessors[accIdx];
    if (acc?.bufferView !== undefined && acc.bufferView >= 0 && acc.bufferView < bufferViews.length) {
      liveBufferViews.add(acc.bufferView);
    }
  }
  for (const imgIdx of liveImages) {
    const img = images[imgIdx];
    if (img?.bufferView !== undefined && img.bufferView >= 0 && img.bufferView < bufferViews.length) {
      liveBufferViews.add(img.bufferView);
    }
  }

  // Build sorted index remap tables
  const makeRemap = <T>(arr: readonly T[], live: Set<number>): { remap: Map<number, number>; items: T[] } => {
    const remap = new Map<number, number>();
    const items: T[] = [];
    for (let i = 0; i < arr.length; i += 1) {
      if (!live.has(i)) continue;
      const item = arr[i];
      if (item === undefined) continue;
      remap.set(i, items.length);
      items.push(item);
    }
    return { remap, items };
  };

  const nodeMap = makeRemap(nodes, liveNodes);
  const meshMap = makeRemap(meshes, liveMeshes);
  const matMap = makeRemap(materials, liveMaterials);
  const texMap = makeRemap(textures, liveTextures);
  const imgMap = makeRemap(images, liveImages);
  const smpMap = makeRemap(samplers, liveSamplers);
  const skinMap = makeRemap(skins, liveSkins);
  const camMap = makeRemap(cameras, liveCameras);
  const accMap = makeRemap(accessors, liveAccessors);
  const bvMap = makeRemap(bufferViews, liveBufferViews);

  const strippedOrphanNodes = nodes.length - nodeMap.items.length;
  const strippedUnusedMaterials = materials.length - matMap.items.length;
  const strippedUnusedAccessors = accessors.length - accMap.items.length;

  // Repack binary bufferViews with 4-byte alignment
  const binChunks: Buffer[] = [];
  let binByteOffset = 0;
  const newBufferViews: GltfBufferView[] = [];

  for (const bv of bvMap.items) {
    const srcBuf = buffersData[bv.buffer] ?? null;
    const srcOffset = bv.byteOffset ?? 0;
    const rawSlice =
      srcBuf && srcOffset + bv.byteLength <= srcBuf.byteLength
        ? Buffer.from(srcBuf.subarray(srcOffset, srcOffset + bv.byteLength))
        : Buffer.alloc(bv.byteLength);

    const alignPad = (4 - (binByteOffset % 4)) % 4;
    if (alignPad > 0) {
      binChunks.push(Buffer.alloc(alignPad, 0));
      binByteOffset += alignPad;
    }

    newBufferViews.push({
      buffer: 0,
      byteOffset: binByteOffset,
      byteLength: rawSlice.byteLength,
      ...(bv.byteStride !== undefined ? { byteStride: bv.byteStride } : {}),
      ...(bv.target !== undefined ? { target: bv.target } : {}),
      ...(bv.name !== undefined ? { name: bv.name } : {}),
      ...(bv.extensions !== undefined ? { extensions: bv.extensions } : {}),
    });

    binChunks.push(rawSlice);
    binByteOffset += rawSlice.byteLength;
  }

  // Convert any data-URI images into embedded bufferViews as well so GLB is 100% self-contained
  const newImages: GltfImage[] = imgMap.items.map((img) => {
    if (img.bufferView !== undefined) {
      return {
        bufferView: bvMap.remap.get(img.bufferView) ?? 0,
        ...(img.mimeType !== undefined ? { mimeType: img.mimeType } : {}),
        ...(img.name !== undefined ? { name: img.name } : {}),
        ...(img.extensions !== undefined ? { extensions: img.extensions } : {}),
      };
    }
    if (img.uri) {
      const decoded = decodeDataUri(img.uri);
      if (decoded) {
        const mimeMatch = /^data:([^;,]+)/.exec(img.uri);
        const mimeType = img.mimeType ?? mimeMatch?.[1] ?? 'image/png';
        const alignPad = (4 - (binByteOffset % 4)) % 4;
        if (alignPad > 0) {
          binChunks.push(Buffer.alloc(alignPad, 0));
          binByteOffset += alignPad;
        }
        const bvIdx = newBufferViews.length;
        newBufferViews.push({
          buffer: 0,
          byteOffset: binByteOffset,
          byteLength: decoded.byteLength,
        });
        binChunks.push(decoded);
        binByteOffset += decoded.byteLength;
        return {
          bufferView: bvIdx,
          mimeType,
          ...(img.name !== undefined ? { name: img.name } : {}),
          ...(img.extensions !== undefined ? { extensions: img.extensions } : {}),
        };
      }
    }
    return { ...img };
  });

  const binPad = (4 - (binByteOffset % 4)) % 4;
  if (binPad > 0 && binByteOffset > 0) {
    binChunks.push(Buffer.alloc(binPad, 0));
    binByteOffset += binPad;
  }
  const packedBin = binChunks.length > 0 ? Buffer.concat(binChunks) : Buffer.alloc(0);

  const newNodes: GltfNode[] = nodeMap.items.map((n) => {
    const mappedChildren = (n.children ?? [])
      .map((c) => nodeMap.remap.get(c))
      .filter((c): c is number => c !== undefined);
    const mappedMesh = n.mesh !== undefined ? meshMap.remap.get(n.mesh) : undefined;
    const mappedSkin = n.skin !== undefined ? skinMap.remap.get(n.skin) : undefined;
    const mappedCam = n.camera !== undefined ? camMap.remap.get(n.camera) : undefined;
    return {
      ...(n.name !== undefined ? { name: n.name } : {}),
      ...(mappedCam !== undefined ? { camera: mappedCam } : {}),
      ...(mappedChildren.length > 0 ? { children: mappedChildren } : {}),
      ...(mappedSkin !== undefined ? { skin: mappedSkin } : {}),
      ...(n.matrix !== undefined ? { matrix: n.matrix } : {}),
      ...(mappedMesh !== undefined ? { mesh: mappedMesh } : {}),
      ...(n.rotation !== undefined ? { rotation: n.rotation } : {}),
      ...(n.scale !== undefined ? { scale: n.scale } : {}),
      ...(n.translation !== undefined ? { translation: n.translation } : {}),
      ...(n.weights !== undefined ? { weights: n.weights } : {}),
      ...(n.extensions !== undefined ? { extensions: n.extensions } : {}),
    };
  });

  const newMeshes: GltfMesh[] = meshMap.items.map((m) => ({
    ...(m.name !== undefined ? { name: m.name } : {}),
    ...(m.weights !== undefined ? { weights: m.weights } : {}),
    ...(m.extensions !== undefined ? { extensions: m.extensions } : {}),
    primitives: m.primitives.map((prim) => {
      const attrs: Record<string, number> = {};
      for (const [sem, oldAcc] of Object.entries(prim.attributes)) {
        const mapped = accMap.remap.get(oldAcc);
        if (mapped !== undefined) attrs[sem] = mapped;
      }
      const mappedIndices = prim.indices !== undefined ? accMap.remap.get(prim.indices) : undefined;
      const mappedMat = prim.material !== undefined ? matMap.remap.get(prim.material) : undefined;
      const mappedTargets = prim.targets?.map((t) => {
        const tOut: Record<string, number> = {};
        for (const [sem, oldAcc] of Object.entries(t)) {
          const mapped = accMap.remap.get(oldAcc);
          if (mapped !== undefined) tOut[sem] = mapped;
        }
        return tOut;
      });
      return {
        attributes: attrs,
        ...(mappedIndices !== undefined ? { indices: mappedIndices } : {}),
        ...(mappedMat !== undefined ? { material: mappedMat } : {}),
        ...(prim.mode !== undefined ? { mode: prim.mode } : {}),
        ...(mappedTargets !== undefined ? { targets: mappedTargets } : {}),
        ...(prim.extensions !== undefined ? { extensions: prim.extensions } : {}),
      };
    }),
  }));

  const newMaterials = matMap.items.map((mat) => remapMaterialTextureIndices(mat, texMap.remap));
  const newTextures: GltfTexture[] = texMap.items.map((tex) => {
    const mappedSrc = tex.source !== undefined ? imgMap.remap.get(tex.source) : undefined;
    const mappedSmp = tex.sampler !== undefined ? smpMap.remap.get(tex.sampler) : undefined;
    return {
      ...(mappedSmp !== undefined ? { sampler: mappedSmp } : {}),
      ...(mappedSrc !== undefined ? { source: mappedSrc } : {}),
      ...(tex.name !== undefined ? { name: tex.name } : {}),
      ...(tex.extensions !== undefined ? { extensions: tex.extensions } : {}),
    };
  });

  const newSkins: GltfSkin[] = skinMap.items.map((sk) => {
    const mappedIbm =
      sk.inverseBindMatrices !== undefined ? accMap.remap.get(sk.inverseBindMatrices) : undefined;
    const mappedSkel = sk.skeleton !== undefined ? nodeMap.remap.get(sk.skeleton) : undefined;
    return {
      ...(mappedIbm !== undefined ? { inverseBindMatrices: mappedIbm } : {}),
      ...(mappedSkel !== undefined ? { skeleton: mappedSkel } : {}),
      joints: sk.joints
        .map((j) => nodeMap.remap.get(j))
        .filter((j): j is number => j !== undefined),
      ...(sk.name !== undefined ? { name: sk.name } : {}),
      ...(sk.extensions !== undefined ? { extensions: sk.extensions } : {}),
    };
  });

  const newAccessors: GltfAccessor[] = accMap.items.map((acc) => {
    const mappedBv = acc.bufferView !== undefined ? bvMap.remap.get(acc.bufferView) : undefined;
    return {
      ...(mappedBv !== undefined ? { bufferView: mappedBv } : {}),
      ...(acc.byteOffset !== undefined && acc.byteOffset > 0 ? { byteOffset: acc.byteOffset } : {}),
      componentType: acc.componentType,
      ...(acc.normalized !== undefined ? { normalized: acc.normalized } : {}),
      count: acc.count,
      type: acc.type,
      ...(acc.min !== undefined ? { min: acc.min } : {}),
      ...(acc.max !== undefined ? { max: acc.max } : {}),
      ...(acc.name !== undefined ? { name: acc.name } : {}),
      ...(acc.extensions !== undefined ? { extensions: acc.extensions } : {}),
    };
  });

  const remappedAnimations: GltfAnimation[] = keptAnimations.map((anim) => ({
    ...anim,
    channels: anim.channels.map((ch) => ({
      ...ch,
      target: {
        ...ch.target,
        ...(ch.target.node !== undefined && nodeMap.remap.has(ch.target.node)
          ? { node: nodeMap.remap.get(ch.target.node)! }
          : {}),
      },
    })),
    samplers: anim.samplers.map((smp) => ({
      ...smp,
      input: accMap.remap.get(smp.input) ?? 0,
      output: accMap.remap.get(smp.output) ?? 0,
    })),
  }));

  const newScenes = doc.scenes?.map((sc) => ({
    ...(sc.name !== undefined ? { name: sc.name } : {}),
    ...(sc.extensions !== undefined ? { extensions: sc.extensions } : {}),
    nodes: (sc.nodes ?? [])
      .map((nIdx) => nodeMap.remap.get(nIdx))
      .filter((nIdx): nIdx is number => nIdx !== undefined),
  }));

  const optimizedDoc: GltfDocument = {
    asset: {
      version: '2.0',
      ...(doc.asset.minVersion !== undefined ? { minVersion: doc.asset.minVersion } : {}),
      ...(doc.asset.generator !== undefined ? { generator: doc.asset.generator } : {}),
      ...(doc.asset.copyright !== undefined ? { copyright: doc.asset.copyright } : {}),
    },
    ...(doc.scene !== undefined && newScenes && doc.scene < newScenes.length
      ? { scene: doc.scene }
      : newScenes && newScenes.length > 0
        ? { scene: 0 }
        : {}),
    ...(newScenes && newScenes.length > 0 ? { scenes: newScenes } : {}),
    ...(newNodes.length > 0 ? { nodes: newNodes } : {}),
    ...(newMeshes.length > 0 ? { meshes: newMeshes } : {}),
    ...(newMaterials.length > 0 ? { materials: newMaterials } : {}),
    ...(newTextures.length > 0 ? { textures: newTextures } : {}),
    ...(newImages.length > 0 ? { images: newImages } : {}),
    ...(smpMap.items.length > 0 ? { samplers: smpMap.items } : {}),
    ...(newSkins.length > 0 ? { skins: newSkins } : {}),
    ...(remappedAnimations.length > 0 ? { animations: remappedAnimations } : {}),
    ...(camMap.items.length > 0 ? { cameras: camMap.items } : {}),
    ...(newAccessors.length > 0 ? { accessors: newAccessors } : {}),
    ...(newBufferViews.length > 0 ? { bufferViews: newBufferViews } : {}),
    ...(packedBin.byteLength > 0 ? { buffers: [{ byteLength: packedBin.byteLength }] } : {}),
    ...(doc.extensionsUsed !== undefined ? { extensionsUsed: doc.extensionsUsed } : {}),
    ...(doc.extensionsRequired !== undefined ? { extensionsRequired: doc.extensionsRequired } : {}),
    ...(doc.extensions !== undefined ? { extensions: doc.extensions } : {}),
  };

  const jsonRaw = Buffer.from(JSON.stringify(optimizedDoc), 'utf8');
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonAligned =
    jsonPad > 0 ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;

  const hasBin = packedBin.byteLength > 0;
  const totalBytes = 12 + 8 + jsonAligned.byteLength + (hasBin ? 8 + packedBin.byteLength : 0);

  const header = Buffer.allocUnsafe(20);
  header.writeUInt32LE(GLB_MAGIC, 0);
  header.writeUInt32LE(GLB_VERSION_2, 4);
  header.writeUInt32LE(totalBytes, 8);
  header.writeUInt32LE(jsonAligned.byteLength, 12);
  header.writeUInt32LE(GLB_CHUNK_JSON, 16);

  const glbParts: Buffer[] = [header, jsonAligned];
  if (hasBin) {
    const binHeader = Buffer.allocUnsafe(8);
    binHeader.writeUInt32LE(packedBin.byteLength, 0);
    binHeader.writeUInt32LE(GLB_CHUNK_BIN, 4);
    glbParts.push(binHeader, packedBin);
  }

  return {
    glbBuffer: Buffer.concat(glbParts),
    strippedExtrasCount,
    strippedOrphanNodes,
    strippedUnusedMaterials,
    strippedUnusedAccessors,
  };
}

// ---------------------------------------------------------------------------
// 3. cc0_asset_fetch — Commercial-Safe CC0-1.0 Search & Verified Downloader
// ---------------------------------------------------------------------------

export interface Cc0CatalogEntry {
  id: string;
  title: string;
  source: 'polyhaven' | 'ambientcg' | 'kenney' | 'curated_cc0';
  assetType: 'model' | 'pbr_material' | 'hdri';
  license: 'CC0-1.0';
  tags: string[];
  downloadUrl: string;
  author: string;
}

const CURATED_CC0_CATALOG: readonly Cc0CatalogEntry[] = [
  {
    id: 'wooden_crate_01',
    title: 'Wooden Crate 01 (1K glTF)',
    source: 'polyhaven',
    assetType: 'model',
    license: 'CC0-1.0',
    tags: ['crate', 'wood', 'box', 'prop', 'storage', 'warehouse', 'dungeon'],
    downloadUrl:
      'https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/wooden_crate_01/wooden_crate_01_1k.gltf',
    author: 'Poly Haven',
  },
  {
    id: 'treasure_chest',
    title: 'Treasure Chest (1K glTF)',
    source: 'polyhaven',
    assetType: 'model',
    license: 'CC0-1.0',
    tags: ['chest', 'loot', 'rpg', 'fantasy', 'gold', 'prop', 'medieval'],
    downloadUrl:
      'https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/treasure_chest/treasure_chest_1k.gltf',
    author: 'Poly Haven',
  },
  {
    id: 'kenney_platformer_kit',
    title: 'Kenney 3D Platformer Kit (GLB Pack)',
    source: 'kenney',
    assetType: 'model',
    license: 'CC0-1.0',
    tags: ['platformer', 'block', 'coin', 'flag', 'lowpoly', 'kenney', 'modular'],
    downloadUrl: 'https://kenney.nl/media/pages/assets/platformer-kit/platformer-kit.zip',
    author: 'Kenney',
  },
  {
    id: 'kenney_space_kit',
    title: 'Kenney Modular Space Kit (GLB Pack)',
    source: 'kenney',
    assetType: 'model',
    license: 'CC0-1.0',
    tags: ['space', 'scifi', 'ship', 'astronaut', 'crater', 'turret', 'kenney'],
    downloadUrl: 'https://kenney.nl/media/pages/assets/space-kit/space-kit.zip',
    author: 'Kenney',
  },
  {
    id: 'kenney_dungeon_remastered',
    title: 'Kenney Modular Dungeon Kit (GLB Pack)',
    source: 'kenney',
    assetType: 'model',
    license: 'CC0-1.0',
    tags: ['dungeon', 'wall', 'torch', 'barrel', 'sword', 'skeleton', 'rpg', 'quaternius'],
    downloadUrl: 'https://kenney.nl/media/pages/assets/modular-dungeon-kit/modular-dungeon-kit.zip',
    author: 'Kenney',
  },
  {
    id: 'Rock030',
    title: 'Rock 030 Cliff PBR Material (1K)',
    source: 'ambientcg',
    assetType: 'pbr_material',
    license: 'CC0-1.0',
    tags: ['rock', 'stone', 'cliff', 'terrain', 'nature', 'pbr'],
    downloadUrl: 'https://ambientcg.com/get?file=Rock030_1K-JPG.zip',
    author: 'ambientCG',
  },
  {
    id: 'WoodFloor051',
    title: 'Wood Floor 051 Oak Planks PBR (1K)',
    source: 'ambientcg',
    assetType: 'pbr_material',
    license: 'CC0-1.0',
    tags: ['wood', 'floor', 'planks', 'interior', 'parquet', 'pbr'],
    downloadUrl: 'https://ambientcg.com/get?file=WoodFloor051_1K-JPG.zip',
    author: 'ambientCG',
  },
  {
    id: 'Bricks075',
    title: 'Bricks 075 Weathered Wall PBR (1K)',
    source: 'ambientcg',
    assetType: 'pbr_material',
    license: 'CC0-1.0',
    tags: ['brick', 'wall', 'masonry', 'building', 'urban', 'pbr'],
    downloadUrl: 'https://ambientcg.com/get?file=Bricks075_1K-JPG.zip',
    author: 'ambientCG',
  },
  {
    id: 'Metal032',
    title: 'Metal 032 Brushed Steel PBR (1K)',
    source: 'ambientcg',
    assetType: 'pbr_material',
    license: 'CC0-1.0',
    tags: ['metal', 'steel', 'iron', 'industrial', 'scifi', 'armor', 'pbr'],
    downloadUrl: 'https://ambientcg.com/get?file=Metal032_1K-JPG.zip',
    author: 'ambientCG',
  },
  {
    id: 'kloppenheim_06_puresky',
    title: 'Kloppenheim 06 Pure Sky (1K HDR)',
    source: 'polyhaven',
    assetType: 'hdri',
    license: 'CC0-1.0',
    tags: ['sky', 'outdoor', 'sunset', 'clear', 'environment', 'hdri'],
    downloadUrl:
      'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/kloppenheim_06_puresky_1k.hdr',
    author: 'Poly Haven',
  },
  {
    id: 'studio_small_09',
    title: 'Studio Small 09 Neutral Softbox (1K HDR)',
    source: 'polyhaven',
    assetType: 'hdri',
    license: 'CC0-1.0',
    tags: ['studio', 'indoor', 'neutral', 'lighting', 'turntable', 'hdri'],
    downloadUrl: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/studio_small_09_1k.hdr',
    author: 'Poly Haven',
  },
  {
    id: 'forest_slope',
    title: 'Forest Slope Woodland Sunlight (1K HDR)',
    source: 'polyhaven',
    assetType: 'hdri',
    license: 'CC0-1.0',
    tags: ['forest', 'nature', 'trees', 'sunlight', 'outdoor', 'hdri'],
    downloadUrl: 'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/forest_slope_1k.hdr',
    author: 'Poly Haven',
  },
] as const;

const ALLOWED_CC0_HOSTS = new Set([
  'polyhaven.org',
  'www.polyhaven.org',
  'dl.polyhaven.org',
  'cdn.polyhaven.org',
  'api.polyhaven.com',
  'ambientcg.com',
  'www.ambientcg.com',
  'kenney.nl',
  'www.kenney.nl',
]);

const cc0AssetFetchInputSchema = z
  .object({
    action: z.enum(['search', 'download']),
    query: z.string().max(200).optional(),
    source: z.enum(['all', 'polyhaven', 'ambientcg', 'curated_cc0', 'kenney']).optional(),
    assetType: z.enum(['all', 'model', 'pbr_material', 'hdri']).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    url: z.string().min(1).max(2048).optional(),
    destDir: z.string().min(1).max(512).optional(),
    assetId: z.string().min(1).max(128).optional(),
    fileName: z.string().min(1).max(255).optional(),
  })
  .strict();

function isAllowedCc0Url(rawUrl: string, customTestBaseUrl?: string): { ok: true; parsed: URL } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: `Invalid URL syntax: ${rawUrl}` };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: 'URLs containing embedded credentials are forbidden.' };
  }

  if (customTestBaseUrl !== undefined) {
    try {
      const testBase = new URL(customTestBaseUrl);
      if (parsed.origin === testBase.origin && rawUrl.startsWith(testBase.origin)) {
        return { ok: true, parsed };
      }
    } catch {
      // Ignore malformed customTestBaseUrl and enforce production HTTPS allowlist.
    }
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: `CC0 asset URL must use HTTPS (got ${parsed.protocol}).` };
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_CC0_HOSTS.has(host)) {
    return {
      ok: false,
      error: `Host "${host}" is not in the verified CC0-1.0 allowlist (polyhaven.org, dl.polyhaven.org, api.polyhaven.com, ambientcg.com, kenney.nl).`,
    };
  }
  return { ok: true, parsed };
}

function inferSafeDownloadFileName(parsedUrl: URL, explicitFileName?: string): string {
  const rawCandidate =
    explicitFileName ??
    parsedUrl.searchParams.get('file') ??
    basename(parsedUrl.pathname) ??
    'asset.bin';
  const cleaned = rawCandidate.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'cc0_asset.bin';
  }
  return cleaned.slice(0, 180);
}

function inferCc0SourceFromHost(host: string): 'polyhaven' | 'ambientcg' | 'kenney' | 'curated_cc0' {
  const h = host.toLowerCase();
  if (h.includes('polyhaven')) return 'polyhaven';
  if (h.includes('ambientcg')) return 'ambientcg';
  if (h.includes('kenney')) return 'kenney';
  return 'curated_cc0';
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  const onOuterAbort = (): void => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted) {
      clearTimeout(timer);
      throw new Error('Operation cancelled by caller signal.');
    }
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  try {
    return await fetchFn(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json, application/octet-stream, */*' },
    });
  } finally {
    clearTimeout(timer);
    if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
  }
}

// ---------------------------------------------------------------------------
// 4. game_balance_sim — Deterministic Seeded Monte Carlo Simulator
// ---------------------------------------------------------------------------

const combatantSchema = z
  .object({
    id: z.string().min(1).max(64),
    hp: z.number().positive().max(10_000_000),
    attack: z.number().min(0).max(1_000_000),
    defense: z.number().min(0).max(1_000_000),
    attackSpeed: z.number().positive().max(100),
    critChance: z.number().min(0).max(1),
    critMultiplier: z.number().min(1).max(20).optional(),
    dodgeChance: z.number().min(0).max(0.95).optional(),
    armorFormula: z.enum(['flat', 'league_percent']).optional(),
  })
  .strict();

const economyResourceSchema = z
  .object({
    id: z.string().min(1).max(64),
    initialAmount: z.number().min(0).max(1_000_000_000).optional(),
    softCap: z.number().positive().max(1_000_000_000).optional(),
  })
  .strict();

const economySourceSchema = z
  .object({
    id: z.string().min(1).max(64),
    resourceId: z.string().min(1).max(64),
    min: z.number().min(0).max(100_000_000),
    max: z.number().min(0).max(100_000_000),
    dropChance: z.number().min(0).max(1),
  })
  .strict();

const economySinkSchema = z
  .object({
    id: z.string().min(1).max(64),
    resourceId: z.string().min(1).max(64),
    cost: z.number().positive().max(100_000_000),
    successChance: z.number().min(0).max(1),
    pityCap: z.number().int().min(1).max(10_000).optional(),
    maxAttemptsPerDay: z.number().int().min(1).max(100).optional(),
  })
  .strict();

const gameBalanceSimInputSchema = z
  .object({
    mode: z.enum(['combat_ttk', 'economy_curve']),
    seed: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
    iterations: z.number().int().min(100).max(20_000).optional(),
    combatants: z.array(combatantSchema).min(2).max(16).optional(),
    days: z.number().int().min(1).max(180).optional(),
    resources: z.array(economyResourceSchema).min(1).max(12).optional(),
    sources: z.array(economySourceSchema).min(1).max(32).optional(),
    sinks: z.array(economySinkSchema).max(32).optional(),
  })
  .strict();

function sortedPercentile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const clamped = Math.max(0, Math.min(1, p));
  const idx = clamped * (sortedValues.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const loVal = sortedValues[lo] ?? 0;
  const hiVal = sortedValues[hi] ?? loVal;
  return loVal + (hiVal - loVal) * (idx - lo);
}

type CombatantSpec = z.infer<typeof combatantSchema>;

function computeMitigatedDamage(rawDamage: number, defender: CombatantSpec): number {
  if (rawDamage <= 0) return 0;
  const formula = defender.armorFormula ?? 'league_percent';
  if (formula === 'flat') {
    return Math.max(1, rawDamage - defender.defense);
  }
  return rawDamage * (100 / (100 + defender.defense));
}

function runCombatTtkSimulation(
  combatants: readonly CombatantSpec[],
  iterations: number,
  seed: number,
) {
  const rng = mulberry32(seed);
  const maxDuelSeconds = 600;

  const winRateMatrix: Record<string, Record<string, number>> = {};
  const medianTtkSeconds: Record<string, Record<string, number>> = {};
  const p90TtkSeconds: Record<string, Record<string, number>> = {};
  const effectiveDps: Record<string, Record<string, number>> = {};

  for (const c of combatants) {
    winRateMatrix[c.id] = { [c.id]: 0.5 };
    medianTtkSeconds[c.id] = { [c.id]: 0 };
    p90TtkSeconds[c.id] = { [c.id]: 0 };
    effectiveDps[c.id] = { [c.id]: 0 };
  }

  for (let i = 0; i < combatants.length; i += 1) {
    const a = combatants[i]!;
    for (let j = i + 1; j < combatants.length; j += 1) {
      const b = combatants[j]!;

      let aWins = 0;
      let bWins = 0;
      const ttkSamples: number[] = [];
      let totalDmgA = 0;
      let totalDmgB = 0;
      let totalTime = 0;

      const intervalA = 1 / a.attackSpeed;
      const intervalB = 1 / b.attackSpeed;
      const critMultA = a.critMultiplier ?? 2.0;
      const critMultB = b.critMultiplier ?? 2.0;
      const dodgeA = a.dodgeChance ?? 0;
      const dodgeB = b.dodgeChance ?? 0;

      for (let iter = 0; iter < iterations; iter += 1) {
        let hpA = a.hp;
        let hpB = b.hp;
        let nextA = intervalA;
        let nextB = intervalB;
        let now = 0;
        let dmgA = 0;
        let dmgB = 0;

        while (hpA > 0 && hpB > 0 && now < maxDuelSeconds) {
          const aActsFirst =
            Math.abs(nextA - nextB) < 1e-12 ? rng() < 0.5 : nextA < nextB;

          if (aActsFirst) {
            now = nextA;
            nextA += intervalA;
            if (rng() >= dodgeB) {
              const isCrit = rng() < a.critChance;
              const raw = a.attack * (isCrit ? critMultA : 1);
              const dealt = computeMitigatedDamage(raw, b);
              hpB -= dealt;
              dmgA += dealt;
            }
          } else {
            now = nextB;
            nextB += intervalB;
            if (rng() >= dodgeA) {
              const isCrit = rng() < b.critChance;
              const raw = b.attack * (isCrit ? critMultB : 1);
              const dealt = computeMitigatedDamage(raw, a);
              hpA -= dealt;
              dmgB += dealt;
            }
          }
        }

        if (hpB <= 0 && hpA > 0) {
          aWins += 1;
        } else if (hpA <= 0 && hpB > 0) {
          bWins += 1;
        } else if (hpA > hpB) {
          aWins += 1;
        } else if (hpB > hpA) {
          bWins += 1;
        } else {
          aWins += 0.5;
          bWins += 0.5;
        }

        const clampedDuration = Math.max(1e-6, now);
        ttkSamples.push(clampedDuration);
        totalDmgA += dmgA;
        totalDmgB += dmgB;
        totalTime += clampedDuration;
      }

      ttkSamples.sort((x, y) => x - y);
      const medTtk = Number(sortedPercentile(ttkSamples, 0.5).toFixed(4));
      const p90Ttk = Number(sortedPercentile(ttkSamples, 0.9).toFixed(4));
      const winA = Number((aWins / iterations).toFixed(4));
      const winB = Number((bWins / iterations).toFixed(4));
      const dpsA = Number((totalDmgA / Math.max(1e-6, totalTime)).toFixed(3));
      const dpsB = Number((totalDmgB / Math.max(1e-6, totalTime)).toFixed(3));

      winRateMatrix[a.id]![b.id] = winA;
      winRateMatrix[b.id]![a.id] = winB;
      medianTtkSeconds[a.id]![b.id] = medTtk;
      medianTtkSeconds[b.id]![a.id] = medTtk;
      p90TtkSeconds[a.id]![b.id] = p90Ttk;
      p90TtkSeconds[b.id]![a.id] = p90Ttk;
      effectiveDps[a.id]![b.id] = dpsA;
      effectiveDps[b.id]![a.id] = dpsB;
    }
  }

  const overallWinRates: Record<string, number> = {};
  const balanceWarnings: Array<{
    combatantId: string;
    kind: 'dominant' | 'underpowered';
    averageWinRate: number;
    message: string;
  }> = [];

  for (const c of combatants) {
    let sum = 0;
    let opponents = 0;
    const row = winRateMatrix[c.id] ?? {};
    for (const other of combatants) {
      if (other.id === c.id) continue;
      sum += row[other.id] ?? 0.5;
      opponents += 1;
    }
    const avg = opponents > 0 ? Number((sum / opponents).toFixed(4)) : 0.5;
    overallWinRates[c.id] = avg;
    if (avg > 0.68) {
      balanceWarnings.push({
        combatantId: c.id,
        kind: 'dominant',
        averageWinRate: avg,
        message: `Archetype "${c.id}" is dominant with ${(avg * 100).toFixed(1)}% average win rate (>68% threshold).`,
      });
    } else if (avg < 0.32) {
      balanceWarnings.push({
        combatantId: c.id,
        kind: 'underpowered',
        averageWinRate: avg,
        message: `Archetype "${c.id}" is underpowered with ${(avg * 100).toFixed(1)}% average win rate (<32% threshold).`,
      });
    }
  }

  return {
    mode: 'combat_ttk' as const,
    seed,
    iterations,
    winRateMatrix,
    overallWinRates,
    medianTtkSeconds,
    p90TtkSeconds,
    effectiveDps,
    balanceWarnings,
  };
}

function runEconomyCurveSimulation(
  days: number,
  iterations: number,
  seed: number,
  resources: ReadonlyArray<z.infer<typeof economyResourceSchema>>,
  sources: ReadonlyArray<z.infer<typeof economySourceSchema>>,
  sinks: ReadonlyArray<z.infer<typeof economySinkSchema>>,
) {
  const rng = mulberry32(seed);

  // [resourceIdx][dayIdx][iterIdx] flattened as Float64Array(days * iterations)
  const dailySnapshots = new Map<string, Float64Array>();
  for (const res of resources) {
    dailySnapshots.set(res.id, new Float64Array(days * iterations));
  }

  const sinkBlockedCounts = new Map<string, Uint32Array>();
  const sinkSuccessTotals = new Map<string, number>();
  for (const sk of sinks) {
    sinkBlockedCounts.set(sk.id, new Uint32Array(days));
    sinkSuccessTotals.set(sk.id, 0);
  }

  for (let iter = 0; iter < iterations; iter += 1) {
    const balances = new Map<string, number>();
    for (const res of resources) {
      balances.set(res.id, res.initialAmount ?? 0);
    }
    const pityCounters = new Map<string, number>();
    for (const sk of sinks) {
      pityCounters.set(sk.id, 0);
    }

    for (let day = 0; day < days; day += 1) {
      // 1. Roll daily stochastic sources
      for (const src of sources) {
        if (rng() < src.dropChance) {
          const amount =
            Number.isInteger(src.min) && Number.isInteger(src.max)
              ? Math.floor(src.min + rng() * (src.max - src.min + 1))
              : src.min + rng() * (src.max - src.min);
          balances.set(src.resourceId, (balances.get(src.resourceId) ?? 0) + amount);
        }
      }

      // 2. Roll daily sinks with optional pity cap
      for (const sk of sinks) {
        const maxAttempts = sk.maxAttemptsPerDay ?? 1;
        const curBal = balances.get(sk.resourceId) ?? 0;
        if (curBal < sk.cost) {
          const blockedArr = sinkBlockedCounts.get(sk.id);
          if (blockedArr) {
            blockedArr[day] = (blockedArr[day] ?? 0) + 1;
          }
          continue;
        }
        let bal = curBal;
        let pity = pityCounters.get(sk.id) ?? 0;
        let successes = 0;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          if (bal < sk.cost) break;
          bal -= sk.cost;
          pity += 1;
          const guaranteed = sk.pityCap !== undefined && pity >= sk.pityCap;
          if (guaranteed || rng() < sk.successChance) {
            successes += 1;
            pity = 0;
          }
        }
        balances.set(sk.resourceId, bal);
        pityCounters.set(sk.id, pity);
        sinkSuccessTotals.set(sk.id, (sinkSuccessTotals.get(sk.id) ?? 0) + successes);
      }

      // 3. Snapshot end-of-day resource balances
      for (const res of resources) {
        const snap = dailySnapshots.get(res.id);
        if (snap) {
          snap[day * iterations + iter] = balances.get(res.id) ?? 0;
        }
      }
    }
  }

  const curves: Record<
    string,
    Array<{ day: number; p10: number; p50: number; p90: number }>
  > = {};
  const scratch = new Array<number>(iterations);

  for (const res of resources) {
    const snap = dailySnapshots.get(res.id)!;
    const series: Array<{ day: number; p10: number; p50: number; p90: number }> = [];
    for (let day = 0; day < days; day += 1) {
      const base = day * iterations;
      for (let iter = 0; iter < iterations; iter += 1) {
        scratch[iter] = snap[base + iter] ?? 0;
      }
      scratch.sort((a, b) => a - b);
      series.push({
        day: day + 1,
        p10: Number(sortedPercentile(scratch, 0.1).toFixed(2)),
        p50: Number(sortedPercentile(scratch, 0.5).toFixed(2)),
        p90: Number(sortedPercentile(scratch, 0.9).toFixed(2)),
      });
    }
    curves[res.id] = series;
  }

  const progressionWallDays: Array<{
    day: number;
    resourceId: string;
    sinkId: string;
    blockedShare: number;
    message: string;
  }> = [];

  for (const sk of sinks) {
    const blockedArr = sinkBlockedCounts.get(sk.id);
    if (!blockedArr) continue;
    for (let day = 0; day < days; day += 1) {
      const share = Number(((blockedArr[day] ?? 0) / iterations).toFixed(4));
      if (share >= 0.5) {
        progressionWallDays.push({
          day: day + 1,
          resourceId: sk.resourceId,
          sinkId: sk.id,
          blockedShare: share,
          message: `Day ${day + 1}: ${(share * 100).toFixed(1)}% of players cannot afford sink "${sk.id}" (cost ${sk.cost} ${sk.resourceId}).`,
        });
      }
    }
  }

  const inflationWarnings: Array<{
    resourceId: string;
    finalP50: number;
    finalP90: number;
    dailyNetGainP50: number;
    message: string;
  }> = [];

  for (const res of resources) {
    const series = curves[res.id] ?? [];
    if (series.length === 0) continue;
    const first = series[0]!;
    const last = series[series.length - 1]!;
    const initial = res.initialAmount ?? 0;
    const dailyNetGain = Number(((last.p50 - initial) / days).toFixed(2));
    const maxSinkCost = sinks
      .filter((s) => s.resourceId === res.id)
      .reduce((m, s) => Math.max(m, s.cost), 0);

    const exceedsSoftCap = res.softCap !== undefined && last.p50 > res.softCap;
    const unboundedSurplus =
      days >= 5 &&
      dailyNetGain > 0 &&
      last.p50 > first.p50 &&
      (maxSinkCost === 0 || last.p50 > maxSinkCost * 5);

    if (exceedsSoftCap || unboundedSurplus) {
      inflationWarnings.push({
        resourceId: res.id,
        finalP50: last.p50,
        finalP90: last.p90,
        dailyNetGainP50: dailyNetGain,
        message: exceedsSoftCap
          ? `Resource "${res.id}" P50 (${last.p50}) exceeds softCap (${res.softCap}) by day ${days}.`
          : `Resource "${res.id}" accumulates +${dailyNetGain}/day net surplus (day-${days} P50 = ${last.p50}), indicating sink deficit / inflation.`,
      });
    }
  }

  const sinkSummary: Record<string, { meanTotalSuccesses: number }> = {};
  for (const sk of sinks) {
    sinkSummary[sk.id] = {
      meanTotalSuccesses: Number(((sinkSuccessTotals.get(sk.id) ?? 0) / iterations).toFixed(3)),
    };
  }

  return {
    mode: 'economy_curve' as const,
    seed,
    days,
    iterations,
    curves,
    sinkSummary,
    progressionWallDays,
    inflationWarnings,
  };
}

// ---------------------------------------------------------------------------
// 5. narrative_audit — Static Compiler & Graph Auditor for .ink & .yarn
// ---------------------------------------------------------------------------

const narrativeAuditInputSchema = z
  .object({
    inputPath: z.string().min(1).max(512).optional(),
    sourceText: z.string().min(1).max(2_000_000).optional(),
    format: z.enum(['auto', 'ink', 'yarn']).optional(),
    entryNode: z.string().min(1).max(128).optional(),
    exportCsvPath: z.string().min(1).max(512).optional(),
  })
  .strict();

interface ParsedNarrativeChoice {
  kind: 'one_shot' | 'sticky';
  line: number;
  text: string;
  target?: string;
  locId?: string;
}

interface ParsedDialogueLine {
  line: number;
  node: string;
  speaker: string;
  text: string;
  locId?: string;
}

interface ParsedNarrativeNode {
  id: string;
  line: number;
  outgoing: Set<string>;
  hasTerminalExit: boolean;
  choices: ParsedNarrativeChoice[];
  lines: ParsedDialogueLine[];
}

function stripBlockCommentsPreserveLines(raw: string): string {
  return raw.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function stripLineCommentOutsideTags(line: string): string {
  const idx = line.indexOf('//');
  if (idx === -1) return line;
  // Ignore URLs like https://
  if (idx > 0 && line[idx - 1] === ':') return line;
  return line.slice(0, idx);
}

function extractLocalizationTag(rawLine: string): { cleanLine: string; locId?: string } {
  let locId: string | undefined;
  const tagRegex = /#(?:id|line):([A-Za-z0-9_.:-]+)/g;
  for (const m of rawLine.matchAll(tagRegex)) {
    if (m[1] && locId === undefined) {
      locId = m[1];
    }
  }
  const cleanLine = rawLine.replace(/#[A-Za-z0-9_.:-]+/g, '').trim();
  return {
    cleanLine,
    ...(locId !== undefined ? { locId } : {}),
  };
}

function splitSpeakerAndText(text: string): { speaker: string; body: string } {
  const match = /^([A-Za-z][A-Za-z0-9_ -]{0,40}):\s+(.+)$/.exec(text);
  if (match && match[1] && match[2]) {
    return { speaker: match[1].trim(), body: match[2].trim() };
  }
  return { speaker: '', body: text.trim() };
}

function parseInkGraph(
  source: string,
  explicitEntry?: string,
): { entryNode: string | null; nodes: Map<string, ParsedNarrativeNode> } {
  const cleaned = stripBlockCommentsPreserveLines(source);
  const rawLines = cleaned.split(/\r?\n/);

  const nodes = new Map<string, ParsedNarrativeNode>();
  let currentKnot: string | null = null;
  let currentNodeId: string | null = null;

  const ensureNode = (id: string, lineNum: number): ParsedNarrativeNode => {
    const existing = nodes.get(id);
    if (existing) return existing;
    const created: ParsedNarrativeNode = {
      id,
      line: lineNum,
      outgoing: new Set<string>(),
      hasTerminalExit: false,
      choices: [],
      lines: [],
    };
    nodes.set(id, created);
    return created;
  };

  // Pre-scan all knots & stitches so local stitch resolution (`-> stitch` inside `knot`) is exact
  const declaredByKnot = new Map<string, string[]>();
  let scanKnot: string | null = null;
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = stripLineCommentOutsideTags(rawLines[i] ?? '').trim();
    const knotMatch = /^==={1,}\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*={0,}\s*$/.exec(line) ??
      /^==\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*={0,}\s*$/.exec(line);
    if (knotMatch && knotMatch[1]) {
      scanKnot = knotMatch[1];
      if (!declaredByKnot.has(scanKnot)) declaredByKnot.set(scanKnot, []);
      ensureNode(scanKnot, i + 1);
      continue;
    }
    const stitchMatch = /^=\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*$/.exec(line);
    if (stitchMatch && stitchMatch[1] && scanKnot) {
      const qual = `${scanKnot}.${stitchMatch[1]}`;
      declaredByKnot.get(scanKnot)?.push(qual);
      ensureNode(qual, i + 1);
    }
  }

  const resolveInkTarget = (rawTarget: string, inKnot: string | null): string => {
    if (rawTarget === 'END' || rawTarget === 'DONE') return rawTarget;
    if (rawTarget.includes('.')) return rawTarget;
    if (inKnot) {
      const candidate = `${inKnot}.${rawTarget}`;
      if (nodes.has(candidate)) return candidate;
    }
    return rawTarget;
  };

  let knotHadDirectContent = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNum = i + 1;
    const uncommented = stripLineCommentOutsideTags(rawLines[i] ?? '');
    const trimmed = uncommented.trim();
    if (
      !trimmed ||
      trimmed.startsWith('VAR ') ||
      trimmed.startsWith('CONST ') ||
      trimmed.startsWith('LIST ') ||
      trimmed.startsWith('EXTERNAL ') ||
      trimmed.startsWith('INCLUDE ') ||
      trimmed.startsWith('~')
    ) {
      continue;
    }

    const knotMatch =
      /^==={1,}\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*={0,}\s*$/.exec(trimmed) ??
      /^==\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*={0,}\s*$/.exec(trimmed);
    if (knotMatch && knotMatch[1]) {
      currentKnot = knotMatch[1];
      currentNodeId = currentKnot;
      knotHadDirectContent = false;
      ensureNode(currentNodeId, lineNum);
      continue;
    }

    const stitchMatch = /^=\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*$/.exec(trimmed);
    if (stitchMatch && stitchMatch[1] && currentKnot) {
      const stitchId: string = `${currentKnot}.${stitchMatch[1]}`;
      // In Ink, if a knot immediately opens with a stitch without body statements, entering the knot falls into the first stitch.
      if (currentNodeId === currentKnot && !knotHadDirectContent) {
        ensureNode(currentKnot, lineNum).outgoing.add(stitchId);
      }
      currentNodeId = stitchId;
      ensureNode(stitchId, lineNum);
      continue;
    }

    if (currentNodeId === null) {
      currentNodeId = '__root__';
      ensureNode(currentNodeId, lineNum);
    }
    if (currentNodeId === currentKnot) {
      knotHadDirectContent = true;
    }

    const activeNode = ensureNode(currentNodeId, lineNum);
    const { cleanLine, locId } = extractLocalizationTag(trimmed);
    if (!cleanLine) continue;

    // Extract all diverts `-> target` on this line
    const divertMatches = [...cleanLine.matchAll(/->\s*([A-Za-z_][A-Za-z0-9_.]*)/g)];
    let firstTarget: string | undefined;
    for (const dm of divertMatches) {
      const rawTarget = dm[1];
      if (!rawTarget) continue;
      const resolved = resolveInkTarget(rawTarget, currentKnot);
      if (resolved === 'END' || resolved === 'DONE') {
        activeNode.hasTerminalExit = true;
      } else {
        activeNode.outgoing.add(resolved);
        if (firstTarget === undefined) firstTarget = resolved;
      }
    }

    // Check Ink choice `*` or `+`
    const choiceMatch = /^(\*+|\++)\s*(.*)$/.exec(cleanLine);
    if (choiceMatch && choiceMatch[1]) {
      const bullet = choiceMatch[1];
      const restWithoutDiverts = (choiceMatch[2] ?? '').replace(/->\s*[A-Za-z_][A-Za-z0-9_.]*/g, '').trim();
      const choiceText = restWithoutDiverts.replace(/^\[([^\]]*)\]/, '$1').replace(/\[|\]/g, '').trim();
      activeNode.choices.push({
        kind: bullet.startsWith('*') ? 'one_shot' : 'sticky',
        line: lineNum,
        text: choiceText,
        ...(firstTarget !== undefined ? { target: firstTarget } : {}),
        ...(locId !== undefined ? { locId } : {}),
      });
      if (choiceText.length > 0) {
        const { speaker, body } = splitSpeakerAndText(choiceText);
        activeNode.lines.push({
          line: lineNum,
          node: activeNode.id,
          speaker,
          text: body,
          ...(locId !== undefined ? { locId } : {}),
        });
      }
      continue;
    }

    // Gather (`- ...`) or pure divert (`-> target`) vs spoken dialogue line
    const withoutGather = cleanLine.replace(/^-(?!>)\s*/, '').trim();
    const textWithoutDiverts = withoutGather.replace(/->\s*[A-Za-z_][A-Za-z0-9_.]*/g, '').trim();
    if (textWithoutDiverts.length > 0) {
      const { speaker, body } = splitSpeakerAndText(textWithoutDiverts);
      activeNode.lines.push({
        line: lineNum,
        node: activeNode.id,
        speaker,
        text: body,
        ...(locId !== undefined ? { locId } : {}),
      });
    }
  }

  let entryNode: string | null = null;
  if (explicitEntry !== undefined && nodes.has(explicitEntry)) {
    entryNode = explicitEntry;
  } else if (nodes.has('__root__')) {
    entryNode = '__root__';
  } else {
    const firstKey = nodes.keys().next();
    entryNode = firstKey.done ? null : firstKey.value;
  }

  return { entryNode, nodes };
}

function parseYarnGraph(
  source: string,
  explicitEntry?: string,
): { entryNode: string | null; nodes: Map<string, ParsedNarrativeNode> } {
  const cleaned = stripBlockCommentsPreserveLines(source);
  const rawLines = cleaned.split(/\r?\n/);
  const nodes = new Map<string, ParsedNarrativeNode>();

  let state: 'header' | 'body' = 'header';
  let pendingTitle: string | null = null;
  let pendingLine = 1;
  let activeNode: ParsedNarrativeNode | null = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNum = i + 1;
    const uncommented = stripLineCommentOutsideTags(rawLines[i] ?? '');
    const trimmed = uncommented.trim();

    if (state === 'header') {
      if (trimmed === '---') {
        const nodeId = pendingTitle ?? `unnamed_${lineNum}`;
        activeNode = {
          id: nodeId,
          line: pendingLine,
          outgoing: new Set<string>(),
          hasTerminalExit: false,
          choices: [],
          lines: [],
        };
        nodes.set(nodeId, activeNode);
        state = 'body';
        continue;
      }
      const titleMatch = /^title:\s*([A-Za-z0-9_.-]+)\s*$/.exec(trimmed);
      if (titleMatch && titleMatch[1]) {
        pendingTitle = titleMatch[1];
        pendingLine = lineNum;
      }
      continue;
    }

    // Inside Yarn node body
    if (trimmed === '===') {
      state = 'header';
      pendingTitle = null;
      activeNode = null;
      continue;
    }

    if (!trimmed || !activeNode) continue;

    // Extract <<jump Target>> / <<detour Target>> / <<stop>>
    for (const cmdMatch of trimmed.matchAll(/<<\s*(jump|detour)\s+([A-Za-z0-9_.-]+)\s*>>/g)) {
      const target = cmdMatch[2];
      if (target) activeNode.outgoing.add(target);
    }
    for (const legacyLink of trimmed.matchAll(/\[\[([^|\]]+)\|([A-Za-z0-9_.-]+)\]\]/g)) {
      const target = legacyLink[2];
      if (target) activeNode.outgoing.add(target);
    }
    if (/<<\s*stop\s*>>/.test(trimmed)) {
      activeNode.hasTerminalExit = true;
    }

    // Skip pure Yarn control commands (`<<set ...>>`, `<<if ...>>`, `<<endif>>`, `<<jump ...>>`, `<<stop>>`)
    if (/^<<.*>>$/.test(trimmed)) {
      continue;
    }

    const { cleanLine, locId } = extractLocalizationTag(trimmed);
    const withoutInlineCmds = cleanLine.replace(/<<[^>]*>>/g, '').trim();
    if (!withoutInlineCmds) continue;

    // Yarn shortcut option `-> Choice text` (sticky in Yarn Spinner)
    const choiceMatch = /^->\s*(.+)$/.exec(withoutInlineCmds);
    if (choiceMatch && choiceMatch[1]) {
      const choiceText = choiceMatch[1].trim();
      activeNode.choices.push({
        kind: 'sticky',
        line: lineNum,
        text: choiceText,
        ...(locId !== undefined ? { locId } : {}),
      });
      if (choiceText.length > 0) {
        const { speaker, body } = splitSpeakerAndText(choiceText);
        activeNode.lines.push({
          line: lineNum,
          node: activeNode.id,
          speaker,
          text: body,
          ...(locId !== undefined ? { locId } : {}),
        });
      }
      continue;
    }

    const { speaker, body } = splitSpeakerAndText(withoutInlineCmds);
    if (body.length > 0) {
      activeNode.lines.push({
        line: lineNum,
        node: activeNode.id,
        speaker,
        text: body,
        ...(locId !== undefined ? { locId } : {}),
      });
    }
  }

  let entryNode: string | null = null;
  if (explicitEntry !== undefined && nodes.has(explicitEntry)) {
    entryNode = explicitEntry;
  } else if (nodes.has('Start')) {
    entryNode = 'Start';
  } else {
    const firstKey = nodes.keys().next();
    entryNode = firstKey.done ? null : firstKey.value;
  }

  return { entryNode, nodes };
}

function canNodeReachItself(startId: string, nodes: Map<string, ParsedNarrativeNode>): boolean {
  const startNode = nodes.get(startId);
  if (!startNode) return false;
  const visited = new Set<string>();
  const queue: string[] = [...startNode.outgoing];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur === startId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const nextNode = nodes.get(cur);
    if (nextNode) {
      for (const nxt of nextNode.outgoing) {
        if (!visited.has(nxt)) queue.push(nxt);
      }
    }
  }
  return false;
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Public Tool Factory: gameAudioAndDesignTools
// ---------------------------------------------------------------------------

export function gameAudioAndDesignTools(deps?: GameAudioAndDesignDeps): ToolDefinition[] {
  const fetchFn: typeof fetch = deps?.fetchImpl ?? globalThis.fetch;
  const customTestBaseUrl = deps?.testBaseUrl;

  return [
    // 1. sfx_synthesize
    defineTool({
      name: 'sfx_synthesize',
      description:
        'Pure-TS Float32Array PCM + jsfxr-style game sound synthesizer outputting crisp 16-bit mono .wav files. Supports 12 game presets ("preset"), 1-4 custom oscillator/noise ADSR layers ("layered_spec"), and randomized batch variations ("batch_variations") for Godot AudioStreamRandomizer or Unity AudioRandomContainer, with optional base64 audio preview.',
      group: 'media',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(sfxSynthesizeInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = sfxSynthesizeInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid sfx_synthesize input: ${parsed.error.message}` };
        }
        try {
          const data = parsed.data;
          if (hasNullByte(data.outputWavPath)) {
            return { ok: false, error: 'outputWavPath must not contain null bytes.' };
          }
          const sampleRate = data.sampleRate ?? 44_100;
          const durationScale = data.durationScale ?? 1.0;
          const pitchShiftSemitones = data.pitchShiftSemitones ?? 0;
          const includeAudioPreview = data.includeAudioPreview ?? false;

          if (data.action === 'preset') {
            if (!data.preset) {
              return {
                ok: false,
                error: 'preset is required when action is "preset".',
              };
            }
            if (extname(data.outputWavPath).toLowerCase() !== '.wav') {
              return {
                ok: false,
                error: `outputWavPath must end with .wav: ${data.outputWavPath}`,
              };
            }
            const safeOut = resolveSafePath(data.outputWavPath, ctx);
            const seed = data.seed ?? hashStringSeed(`preset:${data.preset}`);
            const presetRng = mulberry32(seed ^ 0x9e3779b9);
            const layers = buildPresetLayers(data.preset, presetRng);
            const rendered = renderLayersToWav(
              layers,
              sampleRate,
              seed,
              durationScale,
              pitchShiftSemitones,
            );
            writeFileAtomic(safeOut, rendered.wavBuffer);
            const relOut = workspaceRel(safeOut, ctx.projectRoot);

            return {
              ok: true,
              data: {
                action: 'preset',
                preset: data.preset,
                seed,
                outputWavPath: relOut,
                sampleRate: rendered.sampleRate,
                sampleCount: rendered.sampleCount,
                durationMs: rendered.durationMs,
                bytes: rendered.wavBuffer.byteLength,
                peakDbfs: rendered.peakDbfs,
                rmsDb: rendered.rmsDb,
              },
              ...(includeAudioPreview
                ? { content: [makeAudioContentBlock(rendered.wavBuffer)] }
                : {}),
            };
          }

          if (data.action === 'layered_spec') {
            if (!data.layers || data.layers.length < 1) {
              return {
                ok: false,
                error: 'layers (1..4 synth layers) is required when action is "layered_spec".',
              };
            }
            if (extname(data.outputWavPath).toLowerCase() !== '.wav') {
              return {
                ok: false,
                error: `outputWavPath must end with .wav: ${data.outputWavPath}`,
              };
            }
            const safeOut = resolveSafePath(data.outputWavPath, ctx);
            const seed = data.seed ?? 1337;
            const cleanLayers: SfxSynthLayerSpec[] = data.layers.map((l) => ({
              waveform: l.waveform,
              startFreqHz: l.startFreqHz,
              endFreqHz: l.endFreqHz,
              attackMs: l.attackMs,
              decayMs: l.decayMs,
              sustainLevel: l.sustainLevel,
              releaseMs: l.releaseMs,
              ...(l.sustainMs !== undefined ? { sustainMs: l.sustainMs } : {}),
              ...(l.delayMs !== undefined ? { delayMs: l.delayMs } : {}),
              ...(l.lowpassHz !== undefined ? { lowpassHz: l.lowpassHz } : {}),
              ...(l.bitcrushBits !== undefined ? { bitcrushBits: l.bitcrushBits } : {}),
              ...(l.gain !== undefined ? { gain: l.gain } : {}),
            }));
            const rendered = renderLayersToWav(
              cleanLayers,
              sampleRate,
              seed,
              durationScale,
              pitchShiftSemitones,
            );
            writeFileAtomic(safeOut, rendered.wavBuffer);
            const relOut = workspaceRel(safeOut, ctx.projectRoot);

            return {
              ok: true,
              data: {
                action: 'layered_spec',
                layerCount: cleanLayers.length,
                seed,
                outputWavPath: relOut,
                sampleRate: rendered.sampleRate,
                sampleCount: rendered.sampleCount,
                durationMs: rendered.durationMs,
                bytes: rendered.wavBuffer.byteLength,
                peakDbfs: rendered.peakDbfs,
                rmsDb: rendered.rmsDb,
              },
              ...(includeAudioPreview
                ? { content: [makeAudioContentBlock(rendered.wavBuffer)] }
                : {}),
            };
          }

          // action === 'batch_variations'
          const count = data.count ?? 4;
          if (!data.preset && (!data.layers || data.layers.length < 1)) {
            return {
              ok: false,
              error: 'batch_variations requires either preset or layers (1..4).',
            };
          }
          const baseRaw = data.outputWavPath.toLowerCase().endsWith('.wav')
            ? data.outputWavPath.slice(0, -4)
            : data.outputWavPath;
          const baseSeed = data.seed ?? hashStringSeed(`batch:${data.preset ?? 'custom'}`);
          const masterRng = mulberry32(baseSeed);

          const variations: Array<{
            index: number;
            outputWavPath: string;
            sampleCount: number;
            durationMs: number;
            bytes: number;
            peakDbfs: number;
            rmsDb: number;
            pitchShiftSemitones: number;
            durationScale: number;
          }> = [];
          let firstWavBuffer: Buffer | null = null;

          for (let idx = 1; idx <= count; idx += 1) {
            const suffix = String(idx).padStart(2, '0');
            const variantRawPath = `${baseRaw}_${suffix}.wav`;
            const safeVariantPath = resolveSafePath(variantRawPath, ctx);

            const varSeed = Math.floor(masterRng() * 0x7fffffff);
            const pitchDelta = (masterRng() * 2 - 1) * 1.5; // +/- 1.5 semitones
            const durMult = 0.92 + masterRng() * 0.16; // 0.92x .. 1.08x
            const filterMult = 0.88 + masterRng() * 0.24;

            const baseLayers: SfxSynthLayerSpec[] = data.preset
              ? buildPresetLayers(data.preset, mulberry32(varSeed ^ 0x517cc1b7))
              : (data.layers ?? []).map((l) => ({
                  waveform: l.waveform,
                  startFreqHz: l.startFreqHz,
                  endFreqHz: l.endFreqHz,
                  attackMs: l.attackMs,
                  decayMs: l.decayMs,
                  sustainLevel: l.sustainLevel,
                  releaseMs: l.releaseMs,
                  ...(l.sustainMs !== undefined ? { sustainMs: l.sustainMs } : {}),
                  ...(l.delayMs !== undefined ? { delayMs: l.delayMs } : {}),
                  ...(l.lowpassHz !== undefined ? { lowpassHz: l.lowpassHz } : {}),
                  ...(l.bitcrushBits !== undefined ? { bitcrushBits: l.bitcrushBits } : {}),
                  ...(l.gain !== undefined ? { gain: l.gain } : {}),
                }));

            const variedLayers: SfxSynthLayerSpec[] = baseLayers.map((l) => ({
              ...l,
              ...(l.lowpassHz !== undefined
                ? { lowpassHz: Math.max(80, Math.min(22_050, l.lowpassHz * filterMult)) }
                : {}),
            }));

            const effectivePitch = Number((pitchShiftSemitones + pitchDelta).toFixed(3));
            const effectiveDur = Number((durationScale * durMult).toFixed(3));
            const rendered = renderLayersToWav(
              variedLayers,
              sampleRate,
              varSeed,
              effectiveDur,
              effectivePitch,
            );

            writeFileAtomic(safeVariantPath, rendered.wavBuffer);
            if (firstWavBuffer === null) firstWavBuffer = rendered.wavBuffer;

            variations.push({
              index: idx,
              outputWavPath: workspaceRel(safeVariantPath, ctx.projectRoot),
              sampleCount: rendered.sampleCount,
              durationMs: rendered.durationMs,
              bytes: rendered.wavBuffer.byteLength,
              peakDbfs: rendered.peakDbfs,
              rmsDb: rendered.rmsDb,
              pitchShiftSemitones: effectivePitch,
              durationScale: effectiveDur,
            });
          }

          return {
            ok: true,
            data: {
              action: 'batch_variations',
              ...(data.preset !== undefined ? { preset: data.preset } : {}),
              seed: baseSeed,
              count,
              sampleRate,
              variations,
              engineIntegration: {
                godotResourceType: 'AudioStreamRandomizer',
                unityAssetType: 'AudioRandomContainer',
              },
            },
            ...(includeAudioPreview && firstWavBuffer !== null
              ? { content: [makeAudioContentBlock(firstWavBuffer)] }
              : {}),
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    // 2. asset_gltf_optimize
    defineTool({
      name: 'asset_gltf_optimize',
      description:
        'Pure-TS binary GLB 2.0 (magic 0x46546C67) and .gltf inspector, Khronos structural validator, engine budget checker (godot_mobile, godot_desktop, unity_urp, web_threejs, vr_quest), and lossless optimizer that strips extras/orphan nodes/unused materials & accessors and compacts 4-byte aligned binary .glb files.',
      group: 'creative',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(assetGltfOptimizeInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = assetGltfOptimizeInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid asset_gltf_optimize input: ${parsed.error.message}` };
        }
        try {
          const { inputPath, outputGlbPath } = parsed.data;
          const targetProfile: GltfTargetProfile = parsed.data.targetProfile ?? 'godot_desktop';
          const inspectOnly = parsed.data.inspectOnly ?? false;

          if (hasNullByte(inputPath) || (outputGlbPath !== undefined && hasNullByte(outputGlbPath))) {
            return { ok: false, error: 'File paths must not contain null bytes.' };
          }
          const inExt = extname(inputPath).toLowerCase();
          if (inExt !== '.glb' && inExt !== '.gltf') {
            return { ok: false, error: `inputPath must end with .glb or .gltf: ${inputPath}` };
          }
          if (outputGlbPath !== undefined && extname(outputGlbPath).toLowerCase() !== '.glb') {
            return { ok: false, error: `outputGlbPath must end with .glb: ${outputGlbPath}` };
          }

          const safeInputPath = resolveSafePath(inputPath, ctx);
          if (!existsSync(safeInputPath) || !statSync(safeInputPath).isFile()) {
            return { ok: false, error: `Input 3D asset does not exist: ${inputPath}` };
          }

          const rawBytes = readFileSync(safeInputPath);
          const fileBytes = rawBytes.byteLength;
          const { doc, buffersData, isGlb } = parseGlbOrGltf(
            rawBytes,
            inExt,
            dirname(safeInputPath),
            ctx,
          );

          const diagnostics: GltfDiagnostic[] = [];

          // Structural Khronos glTF 2.0 Validation
          if (!doc.asset || doc.asset.version !== '2.0') {
            diagnostics.push({
              severity: 'error',
              code: 'KHRONOS_ASSET_VERSION',
              message: `Expected glTF asset.version "2.0", found "${doc.asset?.version ?? 'missing'}".`,
            });
          }

          const meshes = doc.meshes ?? [];
          const accessors = doc.accessors ?? [];
          const bufferViews = doc.bufferViews ?? [];
          const buffers = doc.buffers ?? [];
          const materials = doc.materials ?? [];
          const skins = doc.skins ?? [];
          const animations = doc.animations ?? [];
          const textures = doc.textures ?? [];
          const images = doc.images ?? [];
          const nodes = doc.nodes ?? [];

          for (let bvIdx = 0; bvIdx < bufferViews.length; bvIdx += 1) {
            const bv = bufferViews[bvIdx]!;
            const bufDef = buffers[bv.buffer];
            if (!bufDef) {
              diagnostics.push({
                severity: 'error',
                code: 'KHRONOS_INVALID_BUFFER_INDEX',
                message: `bufferViews[${bvIdx}] references out-of-range buffer ${bv.buffer}.`,
              });
              continue;
            }
            const endByte = (bv.byteOffset ?? 0) + bv.byteLength;
            if (endByte > bufDef.byteLength) {
              diagnostics.push({
                severity: 'error',
                code: 'KHRONOS_BUFFERVIEW_OOB',
                message: `bufferViews[${bvIdx}] range (${endByte} bytes) exceeds buffer[${bv.buffer}].byteLength (${bufDef.byteLength}).`,
              });
            }
          }

          for (let accIdx = 0; accIdx < accessors.length; accIdx += 1) {
            const acc = accessors[accIdx]!;
            const compSize = COMPONENT_BYTE_SIZES[acc.componentType];
            const elemCount = ACCESSOR_TYPE_COUNTS[acc.type];
            if (!compSize || !elemCount) {
              diagnostics.push({
                severity: 'error',
                code: 'KHRONOS_INVALID_ACCESSOR_TYPE',
                message: `accessors[${accIdx}] has invalid componentType (${acc.componentType}) or type (${acc.type}).`,
              });
              continue;
            }
            if (acc.bufferView !== undefined) {
              const bv = bufferViews[acc.bufferView];
              if (!bv) {
                diagnostics.push({
                  severity: 'error',
                  code: 'KHRONOS_INVALID_BUFFERVIEW_INDEX',
                  message: `accessors[${accIdx}] references out-of-range bufferView ${acc.bufferView}.`,
                });
              } else {
                const elemStride = bv.byteStride ?? compSize * elemCount;
                const needed =
                  acc.count === 0
                    ? 0
                    : (acc.byteOffset ?? 0) + (acc.count - 1) * elemStride + compSize * elemCount;
                if (needed > bv.byteLength) {
                  diagnostics.push({
                    severity: 'error',
                    code: 'KHRONOS_ACCESSOR_OOB',
                    message: `accessors[${accIdx}] requires ${needed} bytes, exceeding bufferView[${acc.bufferView}].byteLength (${bv.byteLength}).`,
                  });
                }
              }
            }
            if (acc.min !== undefined || acc.max !== undefined) {
              if (
                !acc.min ||
                !acc.max ||
                acc.min.length !== elemCount ||
                acc.max.length !== elemCount
              ) {
                diagnostics.push({
                  severity: 'error',
                  code: 'KHRONOS_BOUNDS_DIMENSION_MISMATCH',
                  message: `accessors[${accIdx}] min/max arrays must both have length ${elemCount}.`,
                });
              } else {
                for (let k = 0; k < elemCount; k += 1) {
                  const mn = acc.min[k] ?? 0;
                  const mx = acc.max[k] ?? 0;
                  if (!Number.isFinite(mn) || !Number.isFinite(mx) || mn > mx) {
                    diagnostics.push({
                      severity: 'error',
                      code: 'KHRONOS_INVALID_BOUNDS',
                      message: `accessors[${accIdx}] has non-finite or inverted min/max bounds at component ${k} (${mn} > ${mx}).`,
                    });
                    break;
                  }
                }
              }
            }
          }

          // Node parent/cycle check
          const parentCount = new Uint32Array(nodes.length);
          for (let nIdx = 0; nIdx < nodes.length; nIdx += 1) {
            const n = nodes[nIdx]!;
            for (const cIdx of n.children ?? []) {
              if (cIdx < 0 || cIdx >= nodes.length || cIdx === nIdx) {
                diagnostics.push({
                  severity: 'error',
                  code: 'KHRONOS_INVALID_NODE_CHILD',
                  message: `nodes[${nIdx}] references invalid child index ${cIdx}.`,
                });
              } else {
                parentCount[cIdx] = (parentCount[cIdx] ?? 0) + 1;
                if ((parentCount[cIdx] ?? 0) > 1) {
                  diagnostics.push({
                    severity: 'error',
                    code: 'KHRONOS_NON_TREE_NODE',
                    message: `nodes[${cIdx}] has multiple parents (glTF node hierarchy must be a strict forest).`,
                  });
                }
              }
            }
          }

          // Compute exact mesh/primitive/vertex/triangle telemetry
          let primitiveCount = 0;
          let vertexCount = 0;
          let triangleCount = 0;

          for (let mIdx = 0; mIdx < meshes.length; mIdx += 1) {
            const m = meshes[mIdx]!;
            for (let pIdx = 0; pIdx < m.primitives.length; pIdx += 1) {
              const prim = m.primitives[pIdx]!;
              primitiveCount += 1;

              const posAccIdx = prim.attributes.POSITION;
              const posAcc = posAccIdx !== undefined ? accessors[posAccIdx] : undefined;
              const primVerts = posAcc?.count ?? 0;
              vertexCount += primVerts;

              if (posAcc && (!posAcc.min || !posAcc.max)) {
                diagnostics.push({
                  severity: 'warn',
                  code: 'KHRONOS_POSITION_BOUNDS_MISSING',
                  message: `meshes[${mIdx}].primitives[${pIdx}] POSITION accessor (${posAccIdx}) omits min/max bounds.`,
                });
              }
              if (prim.material !== undefined && (prim.material < 0 || prim.material >= materials.length)) {
                diagnostics.push({
                  severity: 'error',
                  code: 'KHRONOS_INVALID_MATERIAL_INDEX',
                  message: `meshes[${mIdx}].primitives[${pIdx}] references out-of-range material ${prim.material}.`,
                });
              }

              const drawCount =
                prim.indices !== undefined ? (accessors[prim.indices]?.count ?? 0) : primVerts;
              const mode = prim.mode ?? 4; // 4 = TRIANGLES
              if (mode === 4) {
                triangleCount += Math.floor(drawCount / 3);
              } else if (mode === 5 || mode === 6) {
                triangleCount += Math.max(0, drawCount - 2);
              }
            }
          }

          let maxJointsPerSkin = 0;
          for (const sk of skins) {
            if (sk.joints.length > maxJointsPerSkin) {
              maxJointsPerSkin = sk.joints.length;
            }
          }

          // Estimate GPU VRAM (geometry bufferViews + uncompressed RGBA8 textures w/ mipmaps)
          let geometryBytes = 0;
          const imageBvSet = new Set<number>();
          for (const img of images) {
            if (img.bufferView !== undefined) imageBvSet.add(img.bufferView);
          }
          for (let bvIdx = 0; bvIdx < bufferViews.length; bvIdx += 1) {
            if (!imageBvSet.has(bvIdx)) {
              geometryBytes += bufferViews[bvIdx]?.byteLength ?? 0;
            }
          }

          let textureVramBytes = 0;
          let maxDetectedTexSide = 0;
          const inspectedImages: Array<{ index: number; width: number; height: number; estimatedDimensions: boolean }> = [];

          for (let imgIdx = 0; imgIdx < images.length; imgIdx += 1) {
            const img = images[imgIdx]!;
            let imgBytes: Buffer | null = null;
            if (img.bufferView !== undefined) {
              const bv = bufferViews[img.bufferView];
              const srcBuf = bv ? (buffersData[bv.buffer] ?? null) : null;
              if (bv && srcBuf && (bv.byteOffset ?? 0) + bv.byteLength <= srcBuf.byteLength) {
                imgBytes = srcBuf.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
              }
            } else if (img.uri) {
              imgBytes = decodeDataUri(img.uri);
            }

            const dims = imgBytes ? inspectImageDimensions(imgBytes) : null;
            const width = dims?.width ?? 512;
            const height = dims?.height ?? 512;
            if (Math.max(width, height) > maxDetectedTexSide) {
              maxDetectedTexSide = Math.max(width, height);
            }
            inspectedImages.push({
              index: imgIdx,
              width,
              height,
              estimatedDimensions: dims === null,
            });
            // RGBA8 (4 Bpp) * 4/3 mipmap chain overhead
            textureVramBytes += Math.ceil(width * height * 4 * (4 / 3));
          }

          const estimatedGpuVramMb = Number(
            ((geometryBytes + textureVramBytes) / (1024 * 1024)).toFixed(4),
          );

          // Target Game Engine Profile Budget Checks
          const budget = PROFILE_BUDGETS[targetProfile];
          if (triangleCount > budget.maxTriangles) {
            diagnostics.push({
              severity: 'warn',
              code: 'BUDGET_TRIANGLES_EXCEEDED',
              message: `Triangle count (${triangleCount}) exceeds ${targetProfile} budget (${budget.maxTriangles}).`,
            });
          }
          if (vertexCount > budget.maxVertices) {
            diagnostics.push({
              severity: 'warn',
              code: 'BUDGET_VERTICES_EXCEEDED',
              message: `Vertex count (${vertexCount}) exceeds ${targetProfile} budget (${budget.maxVertices}).`,
            });
          }
          if (materials.length > budget.maxMaterials) {
            diagnostics.push({
              severity: 'warn',
              code: 'BUDGET_MATERIALS_EXCEEDED',
              message: `Material count (${materials.length}) exceeds ${targetProfile} draw-call budget (${budget.maxMaterials}).`,
            });
          }
          if (primitiveCount > budget.maxPrimitives) {
            diagnostics.push({
              severity: 'warn',
              code: 'BUDGET_PRIMITIVES_EXCEEDED',
              message: `Primitive/submesh count (${primitiveCount}) exceeds ${targetProfile} budget (${budget.maxPrimitives}).`,
            });
          }
          if (maxJointsPerSkin > budget.maxJointsPerSkin) {
            diagnostics.push({
              severity: 'warn',
              code: 'BUDGET_SKIN_JOINTS_EXCEEDED',
              message: `Max joints per skin (${maxJointsPerSkin}) exceeds ${targetProfile} uniform bone limit (${budget.maxJointsPerSkin}).`,
            });
          }
          if (estimatedGpuVramMb > budget.maxVramMb) {
            diagnostics.push({
              severity: 'warn',
              code: 'BUDGET_VRAM_EXCEEDED',
              message: `Estimated GPU VRAM (${estimatedGpuVramMb} MB) exceeds ${targetProfile} budget (${budget.maxVramMb} MB).`,
            });
          }
          if (maxDetectedTexSide > budget.maxTextureDimension) {
            diagnostics.push({
              severity: 'warn',
              code: 'BUDGET_TEXTURE_DIMENSION_EXCEEDED',
              message: `Max texture dimension (${maxDetectedTexSide}px) exceeds ${targetProfile} budget (${budget.maxTextureDimension}px).`,
            });
          }

          const khronosValid = !diagnostics.some((d) => d.severity === 'error');
          const budgetStatus: 'pass' | 'warn' | 'fail' = !khronosValid
            ? 'fail'
            : diagnostics.some((d) => d.severity === 'warn')
              ? 'warn'
              : 'pass';

          let optimizationReport:
            | {
                outputGlbPath: string;
                outputBytes: number;
                bytesSaved: number;
                strippedExtrasCount: number;
                strippedOrphanNodes: number;
                strippedUnusedMaterials: number;
                strippedUnusedAccessors: number;
              }
            | undefined;

          if (outputGlbPath !== undefined && !inspectOnly) {
            if (!khronosValid) {
              return {
                ok: false,
                error: `Refusing to write optimized GLB because input failed Khronos structural validation: ${diagnostics
                  .filter((d) => d.severity === 'error')
                  .map((d) => d.message)
                  .join(' ')}`,
              };
            }
            const safeOutputPath = resolveSafePath(outputGlbPath, ctx);
            const packed = optimizeAndPackGlb(doc, buffersData);
            writeFileAtomic(safeOutputPath, packed.glbBuffer);
            optimizationReport = {
              outputGlbPath: workspaceRel(safeOutputPath, ctx.projectRoot),
              outputBytes: packed.glbBuffer.byteLength,
              bytesSaved: fileBytes - packed.glbBuffer.byteLength,
              strippedExtrasCount: packed.strippedExtrasCount,
              strippedOrphanNodes: packed.strippedOrphanNodes,
              strippedUnusedMaterials: packed.strippedUnusedMaterials,
              strippedUnusedAccessors: packed.strippedUnusedAccessors,
            };
          }

          return {
            ok: true,
            data: {
              inputPath: workspaceRel(safeInputPath, ctx.projectRoot),
              format: isGlb ? 'glb' : 'gltf',
              targetProfile,
              khronosValid,
              budgetStatus,
              telemetry: {
                meshCount: meshes.length,
                primitiveCount,
                vertexCount,
                triangleCount,
                materialCount: materials.length,
                skinCount: skins.length,
                maxJointsPerSkin,
                animationCount: animations.length,
                textureCount: textures.length,
                fileBytes,
                estimatedGpuVramMb,
                images: inspectedImages,
              },
              diagnostics,
              ...(optimizationReport !== undefined ? { optimization: optimizationReport } : {}),
            },
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    // 3. cc0_asset_fetch
    defineTool({
      name: 'cc0_asset_fetch',
      description:
        'Search and download 100% commercial-safe CC0-1.0 3D models, PBR materials, and HDRIs across Poly Haven, ambientCG, and a built-in curated Kenney/PolyHaven/ambientCG catalog, writing verified SHA-256 provenance entries to <destDir>/cc0-manifest.json.',
      group: 'creative',
      mutates: true,
      risk: 'MEDIUM',
      annotations: { openWorldHint: true },
      inputSchema: z.toJSONSchema(cc0AssetFetchInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = cc0AssetFetchInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid cc0_asset_fetch input: ${parsed.error.message}` };
        }
        try {
          const data = parsed.data;

          if (data.action === 'search') {
            const rawQuery = (data.query ?? '').trim().toLowerCase();
            const tokens = rawQuery.split(/\s+/).filter((t) => t.length > 0);
            const sourceFilter = data.source ?? 'all';
            const typeFilter = data.assetType ?? 'all';
            const limit = data.limit ?? 10;

            const results: Cc0CatalogEntry[] = [];
            const seenKeys = new Set<string>();
            const remoteDiagnostics: string[] = [];

            const pushHit = (entry: Cc0CatalogEntry): void => {
              const key = `${entry.source}:${entry.id}`;
              if (seenKeys.has(key)) return;
              if (typeFilter !== 'all' && entry.assetType !== typeFilter) return;
              seenKeys.add(key);
              results.push(entry);
            };

            // 1. Live Poly Haven API query (when requested & reachable within 5s)
            if (sourceFilter === 'all' || sourceFilter === 'polyhaven') {
              const phType =
                typeFilter === 'model'
                  ? 'models'
                  : typeFilter === 'pbr_material'
                    ? 'textures'
                    : typeFilter === 'hdri'
                      ? 'hdris'
                      : 'all';
              try {
                const resp = await fetchWithTimeout(
                  fetchFn,
                  `https://api.polyhaven.com/assets?t=${phType}`,
                  5000,
                  ctx.control?.signal,
                );
                if (resp.ok) {
                  const json = (await resp.json()) as Record<
                    string,
                    {
                      name?: string;
                      type?: number;
                      categories?: string[];
                      tags?: string[];
                      authors?: Record<string, string>;
                    }
                  >;
                  for (const [id, meta] of Object.entries(json)) {
                    if (results.length >= limit) break;
                    const haystack = [
                      id,
                      meta.name ?? '',
                      ...(meta.categories ?? []),
                      ...(meta.tags ?? []),
                    ]
                      .join(' ')
                      .toLowerCase();
                    if (tokens.length > 0 && !tokens.every((tok) => haystack.includes(tok))) {
                      continue;
                    }
                    const mappedType: 'model' | 'pbr_material' | 'hdri' =
                      meta.type === 0 || phType === 'hdris'
                        ? 'hdri'
                        : meta.type === 1 || phType === 'textures'
                          ? 'pbr_material'
                          : 'model';
                    const downloadUrl =
                      mappedType === 'hdri'
                        ? `https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/${id}_1k.hdr`
                        : mappedType === 'pbr_material'
                          ? `https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/${id}/${id}_diff_1k.jpg`
                          : `https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/${id}/${id}_1k.gltf`;
                    pushHit({
                      id,
                      title: meta.name ?? id,
                      source: 'polyhaven',
                      assetType: mappedType,
                      license: 'CC0-1.0',
                      tags: [...(meta.categories ?? []), ...(meta.tags ?? [])].slice(0, 12),
                      downloadUrl,
                      author: meta.authors ? Object.keys(meta.authors).join(', ') || 'Poly Haven' : 'Poly Haven',
                    });
                  }
                } else {
                  remoteDiagnostics.push(`Poly Haven returned HTTP ${resp.status}.`);
                }
              } catch (err) {
                remoteDiagnostics.push(
                  `Poly Haven unreachable (${err instanceof Error ? err.message : String(err)}).`,
                );
              }
            }

            // 2. Live ambientCG API v2 query (when requested & reachable within 5s)
            if (
              results.length < limit &&
              (sourceFilter === 'all' || sourceFilter === 'ambientcg')
            ) {
              try {
                const url = `https://ambientcg.com/api/v2/full_json?q=${encodeURIComponent(rawQuery)}&limit=${limit}`;
                const resp = await fetchWithTimeout(fetchFn, url, 5000, ctx.control?.signal);
                if (resp.ok) {
                  const json = (await resp.json()) as {
                    foundAssets?: Array<{
                      assetId?: string;
                      dataType?: string;
                      displayName?: string;
                      tags?: string[];
                    }>;
                  };
                  for (const item of json.foundAssets ?? []) {
                    if (results.length >= limit) break;
                    const id = item.assetId;
                    if (!id) continue;
                    const dt = (item.dataType ?? '').toLowerCase();
                    const mappedType: 'model' | 'pbr_material' | 'hdri' =
                      dt.includes('3d') || dt.includes('model')
                        ? 'model'
                        : dt.includes('hdri')
                          ? 'hdri'
                          : 'pbr_material';
                    pushHit({
                      id,
                      title: item.displayName ?? id,
                      source: 'ambientcg',
                      assetType: mappedType,
                      license: 'CC0-1.0',
                      tags: (item.tags ?? []).slice(0, 12),
                      downloadUrl: `https://ambientcg.com/get?file=${encodeURIComponent(id)}_1K-JPG.zip`,
                      author: 'ambientCG',
                    });
                  }
                } else {
                  remoteDiagnostics.push(`ambientCG returned HTTP ${resp.status}.`);
                }
              } catch (err) {
                remoteDiagnostics.push(
                  `ambientCG unreachable (${err instanceof Error ? err.message : String(err)}).`,
                );
              }
            }

            // 3. Built-in 12-asset curated CC0-1.0 catalog (instant hits & offline fallback)
            for (const entry of CURATED_CC0_CATALOG) {
              if (results.length >= limit) break;
              if (
                sourceFilter !== 'all' &&
                sourceFilter !== 'curated_cc0' &&
                entry.source !== sourceFilter
              ) {
                continue;
              }
              const haystack = `${entry.id} ${entry.title} ${entry.tags.join(' ')} ${entry.author}`.toLowerCase();
              if (tokens.length > 0 && !tokens.every((tok) => haystack.includes(tok))) {
                continue;
              }
              pushHit(entry);
            }

            return {
              ok: true,
              data: {
                action: 'search',
                query: data.query ?? '',
                source: sourceFilter,
                assetType: typeFilter,
                count: results.slice(0, limit).length,
                results: results.slice(0, limit),
                offlineFallbackUsed: remoteDiagnostics.length > 0,
                ...(remoteDiagnostics.length > 0 ? { remoteDiagnostics } : {}),
              },
            };
          }

          // action === 'download'
          if (!data.url) {
            return { ok: false, error: 'url is required when action is "download".' };
          }
          if (!data.destDir) {
            return { ok: false, error: 'destDir is required when action is "download".' };
          }
          if (
            hasNullByte(data.url) ||
            hasNullByte(data.destDir) ||
            (data.fileName !== undefined && hasNullByte(data.fileName))
          ) {
            return { ok: false, error: 'Download arguments must not contain null bytes.' };
          }

          const urlCheck = isAllowedCc0Url(data.url, customTestBaseUrl);
          if (!urlCheck.ok) {
            return { ok: false, error: urlCheck.error };
          }

          const safeDestDir = resolveSafePath(data.destDir, ctx);
          mkdirSync(safeDestDir, { recursive: true });

          const safeFileName = inferSafeDownloadFileName(urlCheck.parsed, data.fileName);
          const safeTargetFile = resolveSafePath(join(data.destDir, safeFileName), ctx);
          const safeManifestPath = resolveSafePath(join(data.destDir, 'cc0-manifest.json'), ctx);

          const resp = await fetchWithTimeout(fetchFn, data.url, 30_000, ctx.control?.signal);
          if (!resp.ok) {
            return {
              ok: false,
              error: `Failed to download CC0 asset from ${data.url}: HTTP ${resp.status}.`,
            };
          }
          const arrayBuf = await resp.arrayBuffer();
          const fileBytes = Buffer.from(arrayBuf);
          if (fileBytes.byteLength === 0) {
            return { ok: false, error: `Downloaded CC0 asset from ${data.url} is empty (0 bytes).` };
          }

          const sha256 = createHash('sha256').update(fileBytes).digest('hex');
          writeFileAtomic(safeTargetFile, fileBytes);

          const relFile = workspaceRel(safeTargetFile, ctx.projectRoot);
          const inferredSource =
            data.source && data.source !== 'all'
              ? data.source
              : inferCc0SourceFromHost(urlCheck.parsed.hostname);
          const assetId =
            data.assetId ??
            safeFileName.replace(/\.[^.]+$/, '') ??
            'cc0_asset';

          interface ManifestProvenanceEntry {
            id: string;
            source: string;
            url: string;
            license: 'CC0-1.0';
            downloadedAt: string;
            sha256: string;
            bytes: number;
            files: string[];
          }

          interface Cc0ManifestDocument {
            schemaVersion: 1;
            entries: ManifestProvenanceEntry[];
          }

          let manifest: Cc0ManifestDocument = { schemaVersion: 1, entries: [] };
          if (existsSync(safeManifestPath) && statSync(safeManifestPath).isFile()) {
            try {
              const existing = JSON.parse(readFileSync(safeManifestPath, 'utf8')) as Partial<Cc0ManifestDocument>;
              if (Array.isArray(existing.entries)) {
                manifest = { schemaVersion: 1, entries: [...existing.entries] };
              }
            } catch {
              manifest = { schemaVersion: 1, entries: [] };
            }
          }

          const provenanceEntry: ManifestProvenanceEntry = {
            id: assetId,
            source: inferredSource,
            url: data.url,
            license: 'CC0-1.0',
            downloadedAt: new Date().toISOString(),
            sha256,
            bytes: fileBytes.byteLength,
            files: [relFile],
          };
          manifest.entries.push(provenanceEntry);
          writeFileAtomic(safeManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

          return {
            ok: true,
            data: {
              action: 'download',
              entry: provenanceEntry,
              manifestPath: workspaceRel(safeManifestPath, ctx.projectRoot),
              totalManifestEntries: manifest.entries.length,
            },
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    // 4. game_balance_sim
    defineTool({
      name: 'game_balance_sim',
      description:
        'Deterministic Mulberry32-seeded Monte Carlo game balance simulator. Mode "combat_ttk" runs 1v1 duels across archetypes to compute win-rate matrices, median/P90 TTK, effective DPS, and >68%/<32% balance warnings; mode "economy_curve" simulates multi-day stochastic resource sources & pity-capped sinks to output P10/P50/P90 progression curves, progression walls, and inflation warnings.',
      group: 'game',
      mutates: false,
      risk: 'LOW',
      inputSchema: z.toJSONSchema(gameBalanceSimInputSchema, { target: 'draft-7' }),
      handler: async (args) => {
        const parsed = gameBalanceSimInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid game_balance_sim input: ${parsed.error.message}` };
        }
        try {
          const data = parsed.data;
          const seed = data.seed ?? 42;

          if (data.mode === 'combat_ttk') {
            if (!data.combatants || data.combatants.length < 2) {
              return {
                ok: false,
                error: 'combatants (2..16 entries) is required when mode is "combat_ttk".',
              };
            }
            const seenIds = new Set<string>();
            for (const c of data.combatants) {
              if (seenIds.has(c.id)) {
                return { ok: false, error: `Duplicate combatant id: "${c.id}".` };
              }
              seenIds.add(c.id);
            }
            const iterations = data.iterations ?? 2000;
            return {
              ok: true,
              data: runCombatTtkSimulation(data.combatants, iterations, seed),
            };
          }

          // mode === 'economy_curve'
          const days = data.days;
          if (days === undefined) {
            return { ok: false, error: 'days (1..180) is required when mode is "economy_curve".' };
          }
          if (!data.resources || data.resources.length < 1) {
            return { ok: false, error: 'resources is required when mode is "economy_curve".' };
          }
          if (!data.sources || data.sources.length < 1) {
            return { ok: false, error: 'sources is required when mode is "economy_curve".' };
          }
          const iterations = data.iterations ?? 1000;
          if (iterations > 10_000) {
            return {
              ok: false,
              error: 'economy_curve iterations must be between 100 and 10000.',
            };
          }

          const resourceIds = new Set<string>();
          for (const r of data.resources) {
            if (resourceIds.has(r.id)) {
              return { ok: false, error: `Duplicate resource id: "${r.id}".` };
            }
            resourceIds.add(r.id);
          }
          for (const src of data.sources) {
            if (!resourceIds.has(src.resourceId)) {
              return {
                ok: false,
                error: `Source "${src.id}" references unknown resourceId "${src.resourceId}".`,
              };
            }
            if (src.min > src.max) {
              return {
                ok: false,
                error: `Source "${src.id}" has min (${src.min}) > max (${src.max}).`,
              };
            }
          }
          const sinks = data.sinks ?? [];
          for (const sk of sinks) {
            if (!resourceIds.has(sk.resourceId)) {
              return {
                ok: false,
                error: `Sink "${sk.id}" references unknown resourceId "${sk.resourceId}".`,
              };
            }
          }

          return {
            ok: true,
            data: runEconomyCurveSimulation(days, iterations, seed, data.resources, data.sources, sinks),
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    // 5. narrative_audit
    defineTool({
      name: 'narrative_audit',
      description:
        'Static compiler and directed-graph auditor for Ink (.ink) and Yarn Spinner (.yarn) branching dialogue scripts. Detects unreachable orphan nodes, dead-end nodes missing choices or -> END / -> DONE / <<stop>>, one-shot (*) hub choice starvation in loops, and missing #id:/#line: localization tags, with optional UTF-8 localization CSV export.',
      group: 'game',
      mutates: true,
      risk: 'LOW',
      inputSchema: z.toJSONSchema(narrativeAuditInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = narrativeAuditInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid narrative_audit input: ${parsed.error.message}` };
        }
        try {
          const { inputPath, sourceText, entryNode: explicitEntry, exportCsvPath } = parsed.data;
          if (inputPath === undefined && sourceText === undefined) {
            return {
              ok: false,
              error: 'Either inputPath or sourceText must be provided to narrative_audit.',
            };
          }
          if (
            (inputPath !== undefined && hasNullByte(inputPath)) ||
            (exportCsvPath !== undefined && hasNullByte(exportCsvPath))
          ) {
            return { ok: false, error: 'File paths must not contain null bytes.' };
          }

          let rawSource = sourceText ?? '';
          let resolvedInputRel: string | undefined;
          let ext = '';

          if (inputPath !== undefined) {
            ext = extname(inputPath).toLowerCase();
            if (ext !== '.ink' && ext !== '.yarn') {
              return { ok: false, error: `inputPath must end with .ink or .yarn: ${inputPath}` };
            }
            const safeIn = resolveSafePath(inputPath, ctx);
            if (!existsSync(safeIn) || !statSync(safeIn).isFile()) {
              return { ok: false, error: `Narrative script file does not exist: ${inputPath}` };
            }
            rawSource = readFileSync(safeIn, 'utf8');
            resolvedInputRel = workspaceRel(safeIn, ctx.projectRoot);
          }

          const rawFormat = parsed.data.format ?? 'auto';
          const format: 'ink' | 'yarn' =
            rawFormat !== 'auto'
              ? rawFormat
              : ext === '.yarn'
                ? 'yarn'
                : ext === '.ink'
                  ? 'ink'
                  : /^\s*title:\s*\S+/m.test(rawSource) && /^\s*---\s*$/m.test(rawSource)
                    ? 'yarn'
                    : 'ink';

          const graph =
            format === 'yarn'
              ? parseYarnGraph(rawSource, explicitEntry)
              : parseInkGraph(rawSource, explicitEntry);

          const { entryNode, nodes } = graph;
          const allNodeIds = [...nodes.keys()];

          // Reachability traversal from entryNode
          const reachable = new Set<string>();
          const brokenTargets: Array<{ fromNode: string; target: string }> = [];
          if (entryNode !== null && nodes.has(entryNode)) {
            const queue: string[] = [entryNode];
            reachable.add(entryNode);
            while (queue.length > 0) {
              const curId = queue.shift()!;
              const node = nodes.get(curId);
              if (!node) continue;
              for (const target of node.outgoing) {
                if (!nodes.has(target)) continue;
                if (!reachable.has(target)) {
                  reachable.add(target);
                  queue.push(target);
                }
              }
            }
          }

          for (const node of nodes.values()) {
            for (const target of node.outgoing) {
              if (!nodes.has(target)) {
                brokenTargets.push({ fromNode: node.id, target });
              }
            }
          }

          const unreachableNodes = allNodeIds.filter((id) => !reachable.has(id));

          const deadEndNodes: string[] = [];
          const oneShotHubWarnings: Array<{
            node: string;
            oneShotChoiceCount: number;
            stickyChoiceCount: number;
            message: string;
          }> = [];
          const missingLocalizationTagLines: Array<{
            line: number;
            node: string;
            speaker: string;
            text: string;
          }> = [];

          const allExportLines: Array<{
            lineId: string;
            node: string;
            speaker: string;
            sourceText: string;
          }> = [];

          for (const node of nodes.values()) {
            const hasValidOutgoing = [...node.outgoing].some((t) => nodes.has(t));
            if (node.choices.length === 0 && !hasValidOutgoing && !node.hasTerminalExit) {
              deadEndNodes.push(node.id);
            }

            if (format === 'ink' && node.choices.length > 0 && canNodeReachItself(node.id, nodes)) {
              const oneShotCount = node.choices.filter((c) => c.kind === 'one_shot').length;
              const stickyCount = node.choices.filter((c) => c.kind === 'sticky').length;
              if (oneShotCount > 0) {
                oneShotHubWarnings.push({
                  node: node.id,
                  oneShotChoiceCount: oneShotCount,
                  stickyChoiceCount: stickyCount,
                  message: `Loop hub "${node.id}" is re-entrant via a directed cycle and uses ${oneShotCount} one-shot "*" choice(s); convert hub choices to sticky "+" to prevent choice exhaustion.`,
                });
              }
            }

            for (const dl of node.lines) {
              if (dl.locId === undefined) {
                missingLocalizationTagLines.push({
                  line: dl.line,
                  node: dl.node,
                  speaker: dl.speaker,
                  text: dl.text,
                });
              }
              const cleanNodeSlug = dl.node.replace(/[^A-Za-z0-9_]/g, '_');
              const resolvedId = dl.locId ?? `${cleanNodeSlug}_L${dl.line}`;
              allExportLines.push({
                lineId: resolvedId,
                node: dl.node,
                speaker: dl.speaker,
                sourceText: dl.text,
              });
            }
          }

          let exportedCsvRel: string | undefined;
          if (exportCsvPath !== undefined) {
            if (extname(exportCsvPath).toLowerCase() !== '.csv') {
              return { ok: false, error: `exportCsvPath must end with .csv: ${exportCsvPath}` };
            }
            const safeCsv = resolveSafePath(exportCsvPath, ctx);
            const csvRows = [
              'line_id,node,speaker,source_text',
              ...allExportLines.map(
                (row) =>
                  `${escapeCsvCell(row.lineId)},${escapeCsvCell(row.node)},${escapeCsvCell(row.speaker)},${escapeCsvCell(row.sourceText)}`,
              ),
              '',
            ].join('\n');
            writeFileAtomic(safeCsv, csvRows);
            exportedCsvRel = workspaceRel(safeCsv, ctx.projectRoot);
          }

          return {
            ok: true,
            data: {
              ...(resolvedInputRel !== undefined ? { inputPath: resolvedInputRel } : {}),
              format,
              entryNode,
              totalNodes: nodes.size,
              reachableNodeCount: reachable.size,
              unreachableNodes,
              deadEndNodes,
              brokenTargets,
              oneShotHubWarnings,
              missingLocalizationTagLines,
              totalDialogueLines: allExportLines.length,
              ...(exportedCsvRel !== undefined
                ? { exportCsvPath: exportedCsvRel, exportedLineCount: allExportLines.length }
                : {}),
            },
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),
  ];
}
