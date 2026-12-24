import { execFile as nodeExecFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  watch as fsWatch,
  type FSWatcher,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { defineTool } from './registry.js';
import { assertSafeOutboundUrl, type DnsLookupFn } from './sensory-vision-web-office-tools.js';
import type { FrozenTool } from './schema-lock.js';
import type {
  ToolContentBlock,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from '../core/types.js';

// ---------------------------------------------------------------------------
// Frozen Catalog Metadata & Dependency Injection Contracts
// ---------------------------------------------------------------------------

export const FROZEN_EMBODIMENT_AUDIO_AUTONOMY_TOOLS: readonly FrozenTool[] = [
  { name: 'tts_speak', mutates: true, risk: 'LOW' },
  { name: 'audio_listen', mutates: true, risk: 'MEDIUM' },
  { name: 'stt_transcribe', mutates: false, risk: 'LOW' },
  { name: 'os_notify', mutates: true, risk: 'LOW' },
  { name: 'autonomy_schedule', mutates: true, risk: 'MEDIUM' },
  { name: 'memory_semantic_search', mutates: false, risk: 'LOW' },
] as const;

export interface EmbodimentExecResult {
  stdout: string;
  stderr: string;
}

export interface EmbodimentExecOptions {
  timeout?: number;
  maxBuffer?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export type EmbodimentExecFileFn = (
  file: string,
  args: readonly string[],
  options?: EmbodimentExecOptions,
) => Promise<EmbodimentExecResult>;

export interface SqliteStatementSyncLike {
  run(...params: Array<string | number | bigint | Uint8Array | null>): {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  };
  get(
    ...params: Array<string | number | bigint | Uint8Array | null>
  ): Record<string, unknown> | undefined;
  all(
    ...params: Array<string | number | bigint | Uint8Array | null>
  ): Array<Record<string, unknown>>;
}

export interface SqliteDatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementSyncLike;
  close(): void;
}

interface SqliteModuleLike {
  DatabaseSync: new (location: string) => SqliteDatabaseSyncLike;
}

export interface EmbodimentToolsDeps {
  execFile?: EmbodimentExecFileFn;
  fetchFn?: typeof fetch;
  dnsLookupFn?: DnsLookupFn;
  platform?: NodeJS.Platform;
  brainDbPath?: string;
  ffmpegBin?: string;
  pythonBin?: string;
  whisperBin?: string;
  env?: NodeJS.ProcessEnv;
  tmpRoot?: string;
  /** Force pure-TypeScript JSONL + BM25 fallback (useful for deterministic fallback testing). */
  disableSqlite?: boolean;
  /** Optional timer scheduling hooks for deterministic unit tests. */
  setIntervalFn?: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (handle: ReturnType<typeof setInterval>) => void;
}

export interface AudioContentBlock {
  kind: 'audio';
  mimeType: string;
  data: string;
}

export interface SpeechSegment {
  startSec: number;
  endSec: number;
  peakDb: number;
}

export interface WavAcousticAnalysis {
  durationSec: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  peakDb: number;
  rmsDb: number;
  speechDetected: boolean;
  activeSpeechSegments: SpeechSegment[];
}

const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_INLINE_AUDIO_BYTES = Math.floor(1.5 * 1024 * 1024);
const MAX_NOTIFICATIONS_HISTORY = 200;
const MAX_AUTONOMY_EVENTS_HISTORY = 500;

// ---------------------------------------------------------------------------
// Subprocess, Path Safety & Atomic Persistence Utilities
// ---------------------------------------------------------------------------

function defaultEmbodimentExecFile(
  file: string,
  args: readonly string[],
  options?: EmbodimentExecOptions,
): Promise<EmbodimentExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    nodeExecFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: options?.timeout ?? DEFAULT_EXEC_TIMEOUT_MS,
        maxBuffer: options?.maxBuffer ?? 16 * 1024 * 1024,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.env ? { env: options.env } : {}),
        ...(options?.cwd ? { cwd: options.cwd } : {}),
      },
      (error, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (error) {
          const enriched = error as NodeJS.ErrnoException & {
            stdout?: string;
            stderr?: string;
          };
          enriched.stdout = outStr;
          enriched.stderr = errStr;
          rejectPromise(enriched);
          return;
        }
        resolvePromise({ stdout: outStr, stderr: errStr });
      },
    );
  });
}

function resolveSafePath(rawPath: string, ctx: ToolContext): string {
  if (rawPath.includes('\0')) {
    throw new Error('Unsafe path: NUL byte is not allowed.');
  }
  const policyPath = ctx.container?.policy?.path as
    | { resolveSafe?: (inputPath: string, projectRoot: string) => string }
    | undefined;
  if (policyPath && typeof policyPath.resolveSafe === 'function') {
    return policyPath.resolveSafe(rawPath, ctx.projectRoot);
  }
  const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(ctx.projectRoot, rawPath);
  const rel = relative(ctx.projectRoot, abs);
  if (
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  ) {
    throw new Error(`Path escapes project workspace root: ${rawPath}`);
  }
  return abs;
}

function workspaceRel(absPath: string, projectRoot: string): string {
  const rel = relative(projectRoot, absPath).split(sep).join('/');
  return rel === '' ? '.' : rel;
}

function normalizeProjectKey(projectRoot: string): string {
  const norm = resolve(projectRoot).split(sep).join('/');
  return norm.replace(/^[a-z]:/, (m) => m.toUpperCase());
}

function writeFileAtomic(
  absPath: string,
  content: Buffer | string,
  options?: { mode?: number },
): void {
  const dir = dirname(absPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.${basename(absPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    if (typeof content === 'string') {
      writeFileSync(tmpPath, content, {
        encoding: 'utf8',
        ...(options?.mode !== undefined ? { mode: options.mode } : {}),
      });
    } else if (options?.mode !== undefined) {
      writeFileSync(tmpPath, content, { mode: options.mode });
    } else {
      writeFileSync(tmpPath, content);
    }
    try {
      renameSync(tmpPath, absPath);
    } catch (renameErr) {
      if (process.platform === 'win32') {
        copyFileSync(tmpPath, absPath);
      } else {
        throw renameErr;
      }
    }
    if (options?.mode !== undefined && process.platform !== 'win32') {
      try {
        chmodSync(absPath, options.mode);
      } catch {
        // Best-effort permission tightening on non-POSIX mounts.
      }
    }
  } finally {
    if (existsSync(tmpPath)) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }
}

function readJsonFileOrDefault<T>(absPath: string, fallback: T): T {
  try {
    if (!existsSync(absPath)) {
      return fallback;
    }
    const raw = readFileSync(absPath, 'utf8').trim();
    if (!raw) {
      return fallback;
    }
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toAudioToolContentBlock(wavBuf: Buffer): ToolContentBlock {
  const block: AudioContentBlock = {
    kind: 'audio',
    mimeType: 'audio/wav',
    data: wavBuf.toString('base64'),
  };
  return block as unknown as ToolContentBlock;
}

// ---------------------------------------------------------------------------
// Pure-TypeScript WAV Codec, Formant/Cadence Synthesizer & Acoustic VAD
// ---------------------------------------------------------------------------

export function encodeMonoPcm16Wav(samples: Float32Array, sampleRate: number): Buffer {
  const pcmBytes = samples.length * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(36 + pcmBytes, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // Linear PCM
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(pcmBytes, 40);

  const pcmBuf = Buffer.alloc(pcmBytes);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const intVal = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    pcmBuf.writeInt16LE(Math.max(-32768, Math.min(32767, intVal)), i * 2);
  }

  const chunks: Buffer[] = [header, pcmBuf];
  return Buffer.concat(chunks);
}

interface FormantProfile {
  f1: number;
  f2: number;
  f3: number;
}

const VOWEL_FORMANTS: Readonly<Record<string, FormantProfile>> = {
  a: { f1: 730, f2: 1090, f3: 2440 },
  e: { f1: 530, f2: 1840, f3: 2480 },
  i: { f1: 270, f2: 2290, f3: 3010 },
  o: { f1: 570, f2: 840, f3: 2410 },
  u: { f1: 300, f2: 870, f3: 2240 },
  y: { f1: 290, f2: 2150, f3: 2900 },
};

type SyllableTone = 'level' | 'rising' | 'falling' | 'dipping' | 'glottal' | 'low';

function detectVietnameseTone(syllable: string): SyllableTone {
  const nfd = syllable.normalize('NFD');
  if (nfd.includes('\u0301')) return 'rising'; // sắc
  if (nfd.includes('\u0300')) return 'falling'; // huyền
  if (nfd.includes('\u0309')) return 'dipping'; // hỏi
  if (nfd.includes('\u0303')) return 'glottal'; // ngã
  if (nfd.includes('\u0323')) return 'low'; // nặng
  return 'level';
}

function stripDiacriticsLower(input: string): string {
  return input
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function hashVoiceBasePitch(voice?: string): number {
  if (!voice) return 155;
  let h = 2166136261 >>> 0;
  for (let i = 0; i < voice.length; i += 1) {
    h ^= voice.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return 125 + (h % 95);
}

/**
 * 100% Pure-TypeScript Vowel/Formant Cadence Speech WAV Synthesizer.
 * Produces an intelligible, pleasant syllabic formant cadence (22,050 Hz 16-bit PCM)
 * mapped to words, vowels, Vietnamese tones, and clause prosody so headless hosts
 * never crash when OS TTS binaries are absent.
 */
export function synthesizeCadenceSpeechWav(
  text: string,
  rate = 1.0,
  voice?: string,
): Buffer {
  const sampleRate = 22050;
  const clampedRate = Math.max(0.5, Math.min(2.0, rate));
  const baseF0 = hashVoiceBasePitch(voice);

  interface SynthEvent {
    kind: 'syllable' | 'pause';
    durationSec: number;
    vowel: FormantProfile;
    tone: SyllableTone;
    clauseQuestion: boolean;
    hasConsonantOnset: boolean;
  }

  const events: SynthEvent[] = [];
  const trimmed = text.trim();
  const rawTokens =
    trimmed.length > 0
      ? trimmed.slice(0, 1200).match(/[\p{L}\p{N}]+|[.,!?;:\n]+/gu) ?? ['hello']
      : ['hello'];

  const defaultVowel: FormantProfile = { f1: 530, f2: 1500, f3: 2450 };

  for (let tIdx = 0; tIdx < rawTokens.length; tIdx += 1) {
    const tok = rawTokens[tIdx] ?? '';
    if (/^[.,!?;:\n]+$/.test(tok)) {
      const longer = tok.includes('.') || tok.includes('!') || tok.includes('?') || tok.includes('\n');
      events.push({
        kind: 'pause',
        durationSec: (longer ? 0.14 : 0.075) / clampedRate,
        vowel: defaultVowel,
        tone: 'level',
        clauseQuestion: tok.includes('?'),
        hasConsonantOnset: false,
      });
      continue;
    }

    const nextTok = rawTokens[tIdx + 1] ?? '';
    const isQuestionEnd = nextTok.includes('?');
    const tone = detectVietnameseTone(tok);
    const ascii = stripDiacriticsLower(tok);

    // Split word into vowel-centered syllable nuclei (capped so total duration stays crisp)
    const syllableMatches = ascii.match(/[^aeiouy]*[aeiouy]+(?:[^aeiouy]+(?=$|[^aeiouy][aeiouy]))?/g) ?? [
      ascii,
    ];

    for (let sIdx = 0; sIdx < syllableMatches.length; sIdx += 1) {
      const syl = syllableMatches[sIdx] ?? ascii;
      const vowelMatch = /[aeiouy]/.exec(syl);
      const vowelChar = vowelMatch?.[0] ?? 'e';
      const vowelProfile = VOWEL_FORMANTS[vowelChar] ?? defaultVowel;
      const hasConsonantOnset = /^[^aeiouy]/.test(syl);
      const sylDuration = Math.max(0.065, Math.min(0.16, (0.075 + syl.length * 0.012) / clampedRate));

      events.push({
        kind: 'syllable',
        durationSec: sylDuration,
        vowel: vowelProfile,
        tone,
        clauseQuestion: isQuestionEnd && sIdx === syllableMatches.length - 1,
        hasConsonantOnset,
      });

      if (sIdx < syllableMatches.length - 1) {
        events.push({
          kind: 'pause',
          durationSec: 0.015 / clampedRate,
          vowel: defaultVowel,
          tone: 'level',
          clauseQuestion: false,
          hasConsonantOnset: false,
        });
      }
    }

    // Inter-word micro-pause
    events.push({
      kind: 'pause',
      durationSec: 0.038 / clampedRate,
      vowel: defaultVowel,
      tone: 'level',
      clauseQuestion: false,
      hasConsonantOnset: false,
    });

    const approxTotalSec = events.reduce((acc, ev) => acc + ev.durationSec, 0);
    if (approxTotalSec >= 10.0) {
      break;
    }
  }

  // Ensure minimum 0.25s audio buffer
  const rawTotalSec = events.reduce((acc, ev) => acc + ev.durationSec, 0);
  if (rawTotalSec < 0.25) {
    events.push({
      kind: 'syllable',
      durationSec: 0.25 - rawTotalSec,
      vowel: VOWEL_FORMANTS['a'] ?? defaultVowel,
      tone: 'level',
      clauseQuestion: false,
      hasConsonantOnset: false,
    });
  }

  const totalSamples = Math.max(
    Math.round(0.25 * sampleRate),
    events.reduce((sum, ev) => sum + Math.max(1, Math.round(ev.durationSec * sampleRate)), 0),
  );
  const pcm = new Float32Array(totalSamples);

  let writeCursor = 0;
  let syllableCounter = 0;
  let prngState = 0x9e3779b9 >>> 0;
  const nextNoise = (): number => {
    prngState = (Math.imul(prngState, 1664525) + 1013904223) >>> 0;
    return (prngState / 4294967296) * 2 - 1;
  };

  for (const ev of events) {
    const len = Math.min(
      totalSamples - writeCursor,
      Math.max(1, Math.round(ev.durationSec * sampleRate)),
    );
    if (len <= 0) break;

    if (ev.kind === 'pause') {
      writeCursor += len;
      continue;
    }

    const cadenceOffset = ((syllableCounter % 5) - 2) * 4.5;
    syllableCounter += 1;
    const attackSamples = Math.max(1, Math.min(Math.floor(len * 0.25), Math.round(0.012 * sampleRate)));
    const releaseSamples = Math.max(1, Math.min(Math.floor(len * 0.3), Math.round(0.022 * sampleRate)));
    const onsetNoiseSamples = ev.hasConsonantOnset
      ? Math.min(Math.floor(len * 0.18), Math.round(0.014 * sampleRate))
      : 0;

    let phase = 0;
    for (let i = 0; i < len; i += 1) {
      const progress = i / len;
      let toneMult = 1.0;
      switch (ev.tone) {
        case 'rising':
          toneMult = 0.96 + 0.22 * progress;
          break;
        case 'falling':
          toneMult = 1.04 - 0.16 * progress;
          break;
        case 'dipping':
          toneMult = 1.0 - 0.14 * Math.sin(Math.PI * progress) + 0.08 * progress;
          break;
        case 'glottal':
          toneMult = 0.98 + 0.18 * progress + 0.04 * Math.sin(progress * Math.PI * 6);
          break;
        case 'low':
          toneMult = 0.92 - 0.14 * progress;
          break;
        case 'level':
          toneMult = 1.01 - 0.03 * progress;
          break;
      }
      if (ev.clauseQuestion) {
        toneMult *= 1 + 0.18 * progress;
      }

      const f0 = Math.max(85, (baseF0 + cadenceOffset) * toneMult);
      phase += (2 * Math.PI * f0) / sampleRate;

      // Additive Klatt-inspired formant harmonic synthesis (harmonics 1..14)
      let voiced = 0;
      for (let k = 1; k <= 14; k += 1) {
        const hk = k * f0;
        if (hk >= sampleRate * 0.46) break;
        const d1 = (hk - ev.vowel.f1) / 140;
        const d2 = (hk - ev.vowel.f2) / 210;
        const d3 = (hk - ev.vowel.f3) / 300;
        const formantGain =
          1.0 * Math.exp(-0.5 * d1 * d1) +
          0.62 * Math.exp(-0.5 * d2 * d2) +
          0.28 * Math.exp(-0.5 * d3 * d3) +
          0.18 / k;
        voiced += (formantGain / Math.sqrt(k)) * Math.sin(phase * k);
      }

      // Smooth raised-cosine envelope
      let env = 1.0;
      if (i < attackSamples) {
        env = 0.5 * (1 - Math.cos((Math.PI * i) / attackSamples));
      } else if (i >= len - releaseSamples) {
        const rem = len - 1 - i;
        env = 0.5 * (1 - Math.cos((Math.PI * Math.max(0, rem)) / releaseSamples));
      }

      const onsetBurst = i < onsetNoiseSamples ? nextNoise() * 0.12 * (1 - i / onsetNoiseSamples) : 0;
      pcm[writeCursor + i] = (voiced * 0.42 + onsetBurst) * env;
    }

    writeCursor += len;
  }

  // Normalize peak to -2.0 dBFS (~0.7943)
  let maxAbs = 0;
  for (let i = 0; i < pcm.length; i += 1) {
    const abs = Math.abs(pcm[i] ?? 0);
    if (abs > maxAbs) maxAbs = abs;
  }
  const targetPeak = 0.7943;
  if (maxAbs > 1e-6) {
    const scale = targetPeak / maxAbs;
    for (let i = 0; i < pcm.length; i += 1) {
      pcm[i] = (pcm[i] ?? 0) * scale;
    }
  }

  return encodeMonoPcm16Wav(pcm, sampleRate);
}

/**
 * Pure-TypeScript RIFF/WAVE parser, peak/RMS dBFS analyzer, and Voice Activity Detector (VAD).
 * Supports 8/16/24/32-bit integer PCM, 32-bit IEEE float WAV, and WAVE_FORMAT_EXTENSIBLE.
 */
export function analyzeWavBuffer(buf: Buffer): WavAcousticAnalysis {
  if (
    buf.byteLength < 44 ||
    buf.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    buf.subarray(8, 12).toString('ascii') !== 'WAVE'
  ) {
    throw new Error('Invalid WAV file: missing RIFF/WAVE header.');
  }

  let audioFormat = 1;
  let channels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= buf.byteLength) {
    const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;

    if (chunkId === 'fmt ' && bodyStart + 16 <= buf.byteLength) {
      const rawFmt = buf.readUInt16LE(bodyStart);
      channels = Math.max(1, buf.readUInt16LE(bodyStart + 2));
      sampleRate = Math.max(1, buf.readUInt32LE(bodyStart + 4));
      bitsPerSample = Math.max(8, buf.readUInt16LE(bodyStart + 14));
      if (rawFmt === 0xfffe && chunkSize >= 40 && bodyStart + 26 <= buf.byteLength) {
        audioFormat = buf.readUInt16LE(bodyStart + 24);
      } else {
        audioFormat = rawFmt;
      }
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, buf.byteLength - bodyStart);
      break;
    }

    const paddedSize = chunkSize + (chunkSize & 1);
    offset = bodyStart + paddedSize;
  }

  if (dataOffset < 0) {
    throw new Error('Invalid WAV file: missing PCM data chunk.');
  }

  const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
  const frameStride = bytesPerSample * channels;
  const totalFrames = frameStride > 0 ? Math.floor(dataSize / frameStride) : 0;
  const mono = new Float32Array(totalFrames);

  let peakLinear = 0;
  let sumSquares = 0;

  for (let frame = 0; frame < totalFrames; frame += 1) {
    let acc = 0;
    const frameBase = dataOffset + frame * frameStride;
    for (let ch = 0; ch < channels; ch += 1) {
      const pos = frameBase + ch * bytesPerSample;
      let sample = 0;
      if (audioFormat === 3 && bitsPerSample === 32 && pos + 4 <= buf.byteLength) {
        sample = buf.readFloatLE(pos);
      } else if (bitsPerSample === 8 && pos + 1 <= buf.byteLength) {
        sample = ((buf[pos] ?? 128) - 128) / 128;
      } else if (bitsPerSample === 16 && pos + 2 <= buf.byteLength) {
        sample = buf.readInt16LE(pos) / 32768;
      } else if (bitsPerSample === 24 && pos + 3 <= buf.byteLength) {
        const b0 = buf[pos] ?? 0;
        const b1 = buf[pos + 1] ?? 0;
        const b2 = buf[pos + 2] ?? 0;
        const raw24 = b0 | (b1 << 8) | (b2 << 16);
        const signed24 = (raw24 & 0x800000) !== 0 ? raw24 | ~0xffffff : raw24;
        sample = signed24 / 8388608;
      } else if (bitsPerSample === 32 && pos + 4 <= buf.byteLength) {
        sample = buf.readInt32LE(pos) / 2147483648;
      }
      if (!Number.isFinite(sample)) sample = 0;
      acc += Math.max(-1, Math.min(1, sample));
    }

    const monoSample = acc / channels;
    mono[frame] = monoSample;
    const abs = Math.abs(monoSample);
    if (abs > peakLinear) peakLinear = abs;
    sumSquares += monoSample * monoSample;
  }

  const durationSec = totalFrames > 0 ? Number((totalFrames / sampleRate).toFixed(4)) : 0;
  const rmsLinear = totalFrames > 0 ? Math.sqrt(sumSquares / totalFrames) : 0;
  const peakDb = peakLinear > 1e-9 ? Number((20 * Math.log10(peakLinear)).toFixed(2)) : -100;
  const rmsDb = rmsLinear > 1e-9 ? Number((20 * Math.log10(rmsLinear)).toFixed(2)) : -100;

  // 20ms frame-window Voice Activity Detection (VAD)
  const windowSamples = Math.max(1, Math.round(sampleRate * 0.02));
  const numWindows = Math.ceil(totalFrames / windowSamples);
  const winRmsDb: number[] = [];
  const winPeakDb: number[] = [];

  for (let w = 0; w < numWindows; w += 1) {
    const start = w * windowSamples;
    const end = Math.min(totalFrames, start + windowSamples);
    let wSq = 0;
    let wPeak = 0;
    for (let i = start; i < end; i += 1) {
      const v = mono[i] ?? 0;
      const av = Math.abs(v);
      if (av > wPeak) wPeak = av;
      wSq += v * v;
    }
    const count = Math.max(1, end - start);
    const wRms = Math.sqrt(wSq / count);
    winRmsDb.push(wRms > 1e-9 ? 20 * Math.log10(wRms) : -100);
    winPeakDb.push(wPeak > 1e-9 ? 20 * Math.log10(wPeak) : -100);
  }

  const sortedDb = [...winRmsDb].sort((a, b) => a - b);
  const p20Idx = Math.floor(sortedDb.length * 0.2);
  const noiseFloorDb = Math.max(-80, Math.min(-35, sortedDb[p20Idx] ?? -80));
  const vadThresholdDb = Math.max(-42, Math.min(-24, noiseFloorDb + 12));

  const activeMask: boolean[] = winRmsDb.map((db) => db >= vadThresholdDb);

  // Bridge brief intra-utterance consonant gaps (<= 100ms = 5 windows)
  const maxBridgeGap = 5;
  let gapStart = -1;
  for (let w = 0; w < activeMask.length; w += 1) {
    if (activeMask[w] === false) {
      if (gapStart < 0) gapStart = w;
    } else if (gapStart >= 0) {
      const gapLen = w - gapStart;
      if (gapStart > 0 && gapLen <= maxBridgeGap) {
        for (let k = gapStart; k < w; k += 1) {
          activeMask[k] = true;
        }
      }
      gapStart = -1;
    }
  }

  const activeSpeechSegments: SpeechSegment[] = [];
  const minSegmentWindows = numWindows >= 4 ? 2 : 1;
  let segStartWin = -1;
  let segPeak = -100;

  for (let w = 0; w <= activeMask.length; w += 1) {
    const isActive = w < activeMask.length ? (activeMask[w] ?? false) : false;
    if (isActive) {
      if (segStartWin < 0) {
        segStartWin = w;
        segPeak = winPeakDb[w] ?? -100;
      } else {
        const candPeak = winPeakDb[w] ?? -100;
        if (candPeak > segPeak) segPeak = candPeak;
      }
    } else if (segStartWin >= 0) {
      const winLen = w - segStartWin;
      if (winLen >= minSegmentWindows) {
        const startSec = Number(((segStartWin * windowSamples) / sampleRate).toFixed(3));
        const endSample = Math.min(totalFrames, w * windowSamples);
        const endSec = Number((endSample / sampleRate).toFixed(3));
        activeSpeechSegments.push({
          startSec,
          endSec,
          peakDb: Number(segPeak.toFixed(2)),
        });
      }
      segStartWin = -1;
      segPeak = -100;
    }
  }

  const speechDetected = activeSpeechSegments.length > 0 && rmsDb > -48;

  return {
    durationSec,
    sampleRate,
    channels,
    bitsPerSample,
    peakDb,
    rmsDb,
    speechDetected,
    activeSpeechSegments,
  };
}

// ---------------------------------------------------------------------------
// Desktop Notification Helper (shared by `os_notify` and `autonomy_schedule`)
// ---------------------------------------------------------------------------

interface StoredNotificationRecord {
  id: string;
  title: string;
  message: string;
  urgency: 'low' | 'normal' | 'critical';
  sound: boolean;
  createdAt: string;
  platform: string;
  desktopDispatched: boolean;
  desktopError?: string;
  webhookDelivered?: boolean;
}

async function persistAndDispatchNotification(params: {
  projectRoot: string;
  title: string;
  message: string;
  urgency: 'low' | 'normal' | 'critical';
  sound: boolean;
  webhookUrl?: string;
  platform: NodeJS.Platform;
  execFileFn: EmbodimentExecFileFn;
  fetchFn: typeof fetch;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<{
  record: StoredNotificationRecord;
  totalStored: number;
}> {
  const {
    projectRoot,
    title,
    message,
    urgency,
    sound,
    webhookUrl,
    platform,
    execFileFn,
    fetchFn,
    env,
    signal,
  } = params;

  let desktopDispatched = false;
  let desktopError: string | undefined;

  try {
    if (platform === 'win32') {
      const psScript = [
        '$ErrorActionPreference = "Stop"',
        '$title = $env:FF_NOTIFY_TITLE',
        '$msg = $env:FF_NOTIFY_MSG',
        'if ($env:FF_NOTIFY_SOUND -eq "1") { try { [System.Media.SystemSounds]::Asterisk.Play() } catch {} }',
        'try {',
        '  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
        '  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
        '  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
        '  $escapedTitle = [System.Security.SecurityElement]::Escape($title)',
        '  $escapedMsg = [System.Security.SecurityElement]::Escape($msg)',
        '  $xml.LoadXml("<toast><visual><binding template=`"ToastGeneric`"><text>$escapedTitle</text><text>$escapedMsg</text></binding></visual></toast>")',
        '  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
        '  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("FolderForge").Show($toast)',
        '} catch {',
        '  Add-Type -AssemblyName System.Windows.Forms',
        '  Add-Type -AssemblyName System.Drawing',
        '  $ni = New-Object System.Windows.Forms.NotifyIcon',
        '  $ni.Icon = [System.Drawing.SystemIcons]::Information',
        '  $ni.Visible = $true',
        '  $ni.ShowBalloonTip(4000, $title, $msg, [System.Windows.Forms.ToolTipIcon]::Info)',
        '  Start-Sleep -Milliseconds 250',
        '  $ni.Dispose()',
        '}',
      ].join('; ');
      await execFileFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        timeout: 10_000,
        ...(signal ? { signal } : {}),
        env: {
          ...env,
          FF_NOTIFY_TITLE: title,
          FF_NOTIFY_MSG: message,
          FF_NOTIFY_URGENCY: urgency,
          FF_NOTIFY_SOUND: sound ? '1' : '0',
        },
      });
      desktopDispatched = true;
    } else if (platform === 'darwin') {
      const soundClause = sound ? ' sound name "Glass"' : '';
      await execFileFn(
        'osascript',
        [
          '-e',
          'on run argv',
          '-e',
          `display notification (item 2 of argv) with title (item 1 of argv)${soundClause}`,
          '-e',
          'end run',
          '--',
          title,
          message,
        ],
        {
          timeout: 8_000,
          ...(signal ? { signal } : {}),
          env,
        },
      );
      desktopDispatched = true;
    } else {
      await execFileFn('notify-send', ['-u', urgency, '-a', 'FolderForge', '--', title, message], {
        timeout: 8_000,
        ...(signal ? { signal } : {}),
        env,
      });
      desktopDispatched = true;
    }
  } catch (err) {
    desktopDispatched = false;
    desktopError = err instanceof Error ? err.message : String(err);
  }

  let webhookDelivered: boolean | undefined;
  if (webhookUrl !== undefined) {
    const parsedUrl = new URL(webhookUrl);
    const createdAtIso = new Date().toISOString();
    const formattedLine = `[${urgency.toUpperCase()}] ${title}\n${message}`;
    const telegramChatId = parsedUrl.searchParams.get('chat_id');
    const bodyPayload: Record<string, unknown> =
      parsedUrl.hostname === 'api.telegram.org'
        ? {
            ...(telegramChatId !== null ? { chat_id: telegramChatId } : {}),
            text: formattedLine,
          }
        : {
            content: `**[${urgency.toUpperCase()}] ${title}**\n${message}`,
            text: formattedLine,
            title,
            message,
            urgency,
            timestamp: createdAtIso,
          };

    const resp = await fetchFn(webhookUrl, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodyPayload),
      ...(signal ? { signal } : {}),
    });
    webhookDelivered = resp.ok;
  }

  const record: StoredNotificationRecord = {
    id: randomUUID(),
    title,
    message,
    urgency,
    sound,
    createdAt: new Date().toISOString(),
    platform,
    desktopDispatched,
    ...(desktopError !== undefined ? { desktopError } : {}),
    ...(webhookDelivered !== undefined ? { webhookDelivered } : {}),
  };

  const notificationsPath = join(projectRoot, '.folderforge', 'notifications.json');
  const existing = readJsonFileOrDefault<StoredNotificationRecord[]>(notificationsPath, []);
  const safeArray = Array.isArray(existing) ? existing : [];
  safeArray.push(record);
  const bounded = safeArray.slice(-MAX_NOTIFICATIONS_HISTORY);
  writeFileAtomic(notificationsPath, `${JSON.stringify(bounded, null, 2)}\n`, { mode: 0o600 });

  return {
    record,
    totalStored: bounded.length,
  };
}

// ---------------------------------------------------------------------------
// Autonomous Biological Clock & File-Watcher Registry (`autonomy_schedule`)
// ---------------------------------------------------------------------------

export interface AutonomyScheduleDefinition {
  id: string;
  name: string;
  kind: 'timer' | 'watch';
  status: 'active' | 'completed' | 'cancelled';
  intervalSec?: number;
  watchTargetPath?: string;
  maxRuns: number;
  runCount: number;
  noteOrCommandHint?: string;
  notifyDesktop: boolean;
  createdAt: string;
  lastFiredAt?: string;
  cancelledAt?: string;
}

export interface AutonomyReflexEvent {
  eventId: string;
  scheduleId: string;
  scheduleName: string;
  kind: 'timer' | 'watch';
  firedAt: string;
  runNumber: number;
  noteOrCommandHint?: string;
  fsEventType?: string;
  changedFilename?: string;
  polled?: boolean;
}

interface ActiveAutonomyHandle {
  key: string;
  projectRoot: string;
  scheduleId: string;
  kind: 'timer' | 'watch';
  dispose: () => void;
}

const activeAutonomyRegistry = new Map<string, ActiveAutonomyHandle>();

function makeScheduleRegistryKey(projectRoot: string, scheduleId: string): string {
  return `${normalizeProjectKey(projectRoot)}::${scheduleId}`;
}

/**
 * Cleanly disposes all active `setInterval` and `fs.watch` autonomy handles
 * across all workspaces (used for deterministic test teardown and graceful shutdown).
 */
export function disposeAllAutonomySchedules(): number {
  let count = 0;
  for (const [key, handle] of activeAutonomyRegistry.entries()) {
    try {
      handle.dispose();
    } catch {
      // Ignore close errors during teardown.
    }
    activeAutonomyRegistry.delete(key);
    count += 1;
  }
  disposeAllBrainSqliteDbs();
  return count;
}

function schedulesFilePath(projectRoot: string): string {
  return join(projectRoot, '.folderforge', 'autonomy-schedules.json');
}

function eventsFilePath(projectRoot: string): string {
  return join(projectRoot, '.folderforge', 'autonomy-events.json');
}

function loadSchedules(projectRoot: string): AutonomyScheduleDefinition[] {
  const raw = readJsonFileOrDefault<AutonomyScheduleDefinition[]>(
    schedulesFilePath(projectRoot),
    [],
  );
  return Array.isArray(raw) ? raw : [];
}

function saveSchedules(projectRoot: string, schedules: AutonomyScheduleDefinition[]): void {
  writeFileAtomic(schedulesFilePath(projectRoot), `${JSON.stringify(schedules, null, 2)}\n`, {
    mode: 0o600,
  });
}

function loadAutonomyEvents(projectRoot: string): AutonomyReflexEvent[] {
  const raw = readJsonFileOrDefault<AutonomyReflexEvent[]>(eventsFilePath(projectRoot), []);
  return Array.isArray(raw) ? raw : [];
}

function saveAutonomyEvents(projectRoot: string, events: AutonomyReflexEvent[]): void {
  const bounded = events.slice(-MAX_AUTONOMY_EVENTS_HISTORY);
  writeFileAtomic(eventsFilePath(projectRoot), `${JSON.stringify(bounded, null, 2)}\n`, {
    mode: 0o600,
  });
}

function emitReflexFireInternal(
  projectRoot: string,
  scheduleId: string,
  extra?: {
    fsEventType?: string;
    changedFilename?: string;
    onReflexEvent?: (ev: AutonomyReflexEvent) => void;
  },
): void {
  try {
    const schedules = loadSchedules(projectRoot);
    const target = schedules.find((s) => s.id === scheduleId);
    if (!target || target.status !== 'active') {
      return;
    }

    target.runCount += 1;
    const nowIso = new Date().toISOString();
    target.lastFiredAt = nowIso;

    const events = loadAutonomyEvents(projectRoot);
    const eventEntry: AutonomyReflexEvent = {
      eventId: randomUUID(),
      scheduleId: target.id,
      scheduleName: target.name,
      kind: target.kind,
      firedAt: nowIso,
      runNumber: target.runCount,
      ...(target.noteOrCommandHint !== undefined
        ? { noteOrCommandHint: target.noteOrCommandHint }
        : {}),
      ...(extra?.fsEventType !== undefined ? { fsEventType: extra.fsEventType } : {}),
      ...(extra?.changedFilename !== undefined
        ? { changedFilename: extra.changedFilename }
        : {}),
      polled: false,
    };
    events.push(eventEntry);
    saveAutonomyEvents(projectRoot, events);

    if (target.runCount >= target.maxRuns) {
      target.status = 'completed';
      const regKey = makeScheduleRegistryKey(projectRoot, scheduleId);
      const active = activeAutonomyRegistry.get(regKey);
      if (active) {
        try {
          active.dispose();
        } catch {
          // Ignore handle cleanup error.
        }
        activeAutonomyRegistry.delete(regKey);
      }
    }

    saveSchedules(projectRoot, schedules);
    extra?.onReflexEvent?.(eventEntry);
  } catch {
    // Guard background setInterval / fs.watch callback against transient Windows EPERM/EBUSY locks.
  }
}

/**
 * Rehydrates persisted `status: 'active'` timers and file watchers from
 * `.folderforge/autonomy-schedules.json` when FolderForge starts up so scheduled
 * reflexes survive host and terminal restarts cleanly.
 */
export function rehydrateAutonomySchedules(
  projectRoot: string,
  options?: { onReflexEvent?: (ev: AutonomyReflexEvent) => void },
): { rehydratedCount: number; skippedCount: number } {
  let rehydratedCount = 0;
  let skippedCount = 0;
  const schedules = loadSchedules(projectRoot);
  for (const sched of schedules) {
    if (sched.status !== 'active' || sched.runCount >= sched.maxRuns) {
      continue;
    }
    const regKey = makeScheduleRegistryKey(projectRoot, sched.id);
    if (activeAutonomyRegistry.has(regKey)) {
      continue;
    }
    if (sched.kind === 'timer' && typeof sched.intervalSec === 'number' && sched.intervalSec >= 5) {
      const timerHandle = setInterval(() => {
        emitReflexFireInternal(projectRoot, sched.id, {
          ...(options?.onReflexEvent !== undefined ? { onReflexEvent: options.onReflexEvent } : {}),
        });
      }, Math.round(sched.intervalSec * 1000));
      if (typeof timerHandle.unref === 'function') {
        timerHandle.unref();
      }
      activeAutonomyRegistry.set(regKey, {
        key: regKey,
        projectRoot,
        scheduleId: sched.id,
        kind: 'timer',
        dispose: () => {
          clearInterval(timerHandle);
        },
      });
      rehydratedCount += 1;
      continue;
    }
    if (sched.kind === 'watch' && typeof sched.watchTargetPath === 'string' && sched.watchTargetPath.length > 0) {
      const absTarget = isAbsolute(sched.watchTargetPath)
        ? sched.watchTargetPath
        : resolve(projectRoot, sched.watchTargetPath);
      if (!existsSync(absTarget)) {
        skippedCount += 1;
        continue;
      }
      try {
        let lastFp = '';
        let lastMs = 0;
        const watcher: FSWatcher = fsWatch(absTarget, { persistent: false }, (eventType, filename) => {
          const nameStr =
            typeof filename === 'string'
              ? filename
              : filename !== null && filename !== undefined
                ? String(filename)
                : '';
          const nowMs = Date.now();
          const fp = `${eventType}:${nameStr}`;
          if (fp === lastFp && nowMs - lastMs < 20) return;
          lastFp = fp;
          lastMs = nowMs;
          emitReflexFireInternal(projectRoot, sched.id, {
            fsEventType: eventType,
            ...(nameStr.length > 0 ? { changedFilename: nameStr } : {}),
            ...(options?.onReflexEvent !== undefined ? { onReflexEvent: options.onReflexEvent } : {}),
          });
        });
        watcher.on('error', () => undefined);
        if (typeof watcher.unref === 'function') {
          watcher.unref();
        }
        activeAutonomyRegistry.set(regKey, {
          key: regKey,
          projectRoot,
          scheduleId: sched.id,
          kind: 'watch',
          dispose: () => {
            watcher.close();
          },
        });
        rehydratedCount += 1;
      } catch {
        skippedCount += 1;
      }
      continue;
    }
    skippedCount += 1;
  }
  return { rehydratedCount, skippedCount };
}

export function getAutonomyDashboardSnapshot(projectRoot: string): {
  schedules: Array<AutonomyScheduleDefinition & { activeInMemory: boolean }>;
  events: AutonomyReflexEvent[];
  activeCount: number;
} {
  const schedules = loadSchedules(projectRoot).map((s) => ({
    ...s,
    activeInMemory: activeAutonomyRegistry.has(makeScheduleRegistryKey(projectRoot, s.id)),
  }));
  const events = loadAutonomyEvents(projectRoot).slice(-50).reverse();
  return {
    schedules,
    events,
    activeCount: schedules.filter((s) => s.activeInMemory).length,
  };
}

export function cancelAutonomyScheduleDirect(
  projectRoot: string,
  scheduleId: string,
): { ok: boolean; cancelled: boolean } {
  const regKey = makeScheduleRegistryKey(projectRoot, scheduleId);
  const active = activeAutonomyRegistry.get(regKey);
  if (active) {
    try {
      active.dispose();
    } catch {
      /* ignore */
    }
    activeAutonomyRegistry.delete(regKey);
  }
  const schedules = loadSchedules(projectRoot);
  const target = schedules.find((s) => s.id === scheduleId);
  if (!target && !active) {
    return { ok: false, cancelled: false };
  }
  if (target) {
    target.status = 'cancelled';
    target.cancelledAt = new Date().toISOString();
    saveSchedules(projectRoot, schedules);
  }
  return { ok: true, cancelled: true };
}

// ---------------------------------------------------------------------------
// Long-Term Cross-Project Semantic Brain (`node:sqlite` FTS5 + JSONL BM25)
// ---------------------------------------------------------------------------

const BILINGUAL_CONCEPT_GROUPS: ReadonlyArray<readonly string[]> = [
  ['auth', 'authentication', 'authorize', 'authorization', 'login', 'credential', 'jwt', 'oauth', 'token', 'xac thuc', 'dang nhap', 'uy quyen', 'phan quyen', 'bao mat', 'security'],
  ['database', 'db', 'sqlite', 'postgres', 'sql', 'table', 'schema', 'migration', 'query', 'co so du lieu', 'csdl', 'truy van', 'bang du lieu', 'luu tru', 'storage'],
  ['cache', 'caching', 'redis', 'memoize', 'buffer', 'bo nho dem', 'dem', 'luu dem'],
  ['performance', 'optimize', 'optimization', 'latency', 'throughput', 'fast', 'hieu nang', 'toi uu', 'toc do', 'do tre'],
  ['audio', 'sound', 'voice', 'speech', 'tts', 'stt', 'microphone', 'record', 'transcribe', 'wav', 'am thanh', 'giong noi', 'ghi am', 'phat am', 'phien am', 'nghe', 'noi'],
  ['notify', 'notification', 'alert', 'toast', 'desktop', 'webhook', 'thong bao', 'canh bao', 'nhac nho'],
  ['schedule', 'timer', 'cron', 'heartbeat', 'watch', 'watcher', 'autonomy', 'reflex', 'lich trinh', 'hen gio', 'tu dong', 'theo doi tep'],
  ['memory', 'remember', 'recall', 'semantic', 'brain', 'knowledge', 'note', 'search', 'bo nho', 'ghi nho', 'ngu nghia', 'tri nho', 'tim kiem', 'ghi chu'],
  ['user', 'account', 'profile', 'member', 'customer', 'nguoi dung', 'tai khoan', 'ho so', 'khach hang'],
  ['architecture', 'system', 'design', 'structure', 'pattern', 'module', 'kien truc', 'he thong', 'thiet ke', 'cau truc', 'mo dun'],
  ['deploy', 'deployment', 'release', 'production', 'server', 'tunnel', 'endpoint', 'network', 'trien khai', 'phat hanh', 'may chu', 'duong ham', 'mang'],
  ['test', 'testing', 'unit', 'verify', 'verification', 'bug', 'error', 'debug', 'fix', 'kiem thu', 'xac minh', 'loi', 'go loi', 'sua loi'],
  ['file', 'folder', 'directory', 'path', 'workspace', 'project', 'tep', 'thu muc', 'duong dan', 'du an'],
  ['ui', 'ux', 'frontend', 'interface', 'layout', 'theme', 'color', 'giao dien', 'bo cuc', 'mau sac', 'chu de'],
  ['game', 'sprite', 'atlas', 'shader', 'physics', 'scene', 'tro choi', 'do hoa', 'vat ly', 'canh'],
];

function tokenizeNormalizedWords(input: string): string[] {
  const folded = stripDiacriticsLower(input);
  const rawLower = input.toLowerCase();
  const rawWords = rawLower.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const foldedWords = folded.match(/[a-z0-9_-]+/g) ?? [];
  const combined = new Set<string>();
  for (const w of rawWords) {
    if (w.length >= 2) combined.add(w);
  }
  for (const w of foldedWords) {
    if (w.length >= 2) combined.add(w);
  }
  return [...combined];
}

function expandBilingualSemanticTokens(text: string): string[] {
  const foldedText = ` ${stripDiacriticsLower(text).replace(/[^a-z0-9]+/g, ' ')} `;
  const wordSet = new Set<string>(tokenizeNormalizedWords(text));

  for (const group of BILINGUAL_CONCEPT_GROUPS) {
    let matched = false;
    for (const phrase of group) {
      if (phrase.includes(' ')) {
        if (foldedText.includes(` ${phrase} `)) {
          matched = true;
          break;
        }
      } else if (wordSet.has(phrase)) {
        matched = true;
        break;
      }
    }
    if (matched) {
      for (const synonym of group) {
        for (const subWord of synonym.split(' ')) {
          if (subWord.length >= 2) {
            wordSet.add(subWord);
          }
        }
      }
    }
  }

  return [...wordSet];
}

async function loadNodeSqlite(disableSqlite?: boolean): Promise<SqliteModuleLike | null> {
  if (disableSqlite === true) {
    return null;
  }
  try {
    // Dynamic import wrapped in try/catch and typed against minimal local interface
    // so it compiles cleanly on every @types/node version and degrades gracefully.
    const sqliteModuleSpecifier: string = 'node:sqlite';
    const mod = (await import(sqliteModuleSpecifier)) as unknown as Partial<SqliteModuleLike>;
    if (typeof mod.DatabaseSync === 'function') {
      return mod as SqliteModuleLike;
    }
    return null;
  } catch {
    return null;
  }
}

interface SemanticBrainRecord {
  docId: string;
  key: string;
  content: string;
  tags: string[];
  expandedTerms: string;
  projectRoot: string;
  source: 'remember' | 'markdown_file';
  contentSha256: string;
  updatedAt: string;
}

interface SemanticSearchHit {
  key: string;
  content: string;
  tags: string[];
  projectRoot: string;
  source: 'remember' | 'markdown_file';
  updatedAt: string;
  score: number;
}

function buildSafeFts5MatchExpression(query: string): string {
  const expanded = expandBilingualSemanticTokens(query);
  const safeTerms: string[] = [];
  for (const token of expanded) {
    const cleaned = token.replace(/[^\p{L}\p{N}_]/gu, '');
    if (cleaned.length >= 2) {
      safeTerms.push(`"${cleaned}"*`);
    }
    if (safeTerms.length >= 48) break;
  }
  return safeTerms.join(' OR ');
}

function collectWorkspaceMarkdownMemories(projectRoot: string): Array<{
  key: string;
  content: string;
  sha256: string;
  updatedAt: string;
}> {
  const memDir = join(projectRoot, '.folderforge', 'memory');
  if (!existsSync(memDir)) return [];
  try {
    if (!statSync(memDir).isDirectory()) return [];
  } catch {
    return [];
  }

  const entries: Array<{ key: string; content: string; sha256: string; updatedAt: string }> = [];
  let names: string[] = [];
  try {
    names = readdirSync(memDir)
      .filter((f) => f.toLowerCase().endsWith('.md'))
      .sort();
  } catch {
    return [];
  }

  for (const fileName of names) {
    const fullPath = join(memDir, fileName);
    try {
      const st = statSync(fullPath);
      if (!st.isFile()) continue;
      const content = readFileSync(fullPath, 'utf8');
      if (content.trim().length === 0) continue;
      const key = basename(fileName, extname(fileName));
      const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
      entries.push({
        key,
        content,
        sha256,
        updatedAt: st.mtime.toISOString(),
      });
    } catch {
      // Skip unreadable markdown files.
    }
  }
  return entries;
}

function computeLexicalBm25Boost(
  queryTokens: readonly string[],
  record: { key: string; content: string; tags: readonly string[]; expandedTerms: string },
  avgDocLen: number,
  docFreqMap?: ReadonlyMap<string, number>,
  totalDocs = 1,
): number {
  const docTokens = tokenizeNormalizedWords(
    `${record.key} ${record.key} ${record.tags.join(' ')} ${record.content} ${record.expandedTerms}`,
  );
  if (docTokens.length === 0 || queryTokens.length === 0) return 0;

  const tf = new Map<string, number>();
  for (const t of docTokens) {
    tf.set(t, (tf.get(t) ?? 0) + 1);
  }

  const k1 = 1.2;
  const b = 0.75;
  const dl = docTokens.length;
  const safeAvgDl = Math.max(1, avgDocLen);

  let score = 0;
  for (const qt of queryTokens) {
    let freq = tf.get(qt) ?? 0;
    if (freq === 0) {
      for (const [dt, count] of tf.entries()) {
        if (dt.startsWith(qt) || qt.startsWith(dt)) {
          freq += count * 0.5;
        }
      }
    }
    if (freq <= 0) continue;
    const df = docFreqMap?.get(qt) ?? 1;
    const idf = Math.log(1 + (Math.max(1, totalDocs) - df + 0.5) / (df + 0.5));
    const tfNorm = (freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (dl / safeAvgDl)));
    score += idf * tfNorm;
  }
  return Number(score.toFixed(4));
}

const cachedBrainSqliteDbs = new Map<string, SqliteDatabaseSyncLike>();

export function disposeAllBrainSqliteDbs(): number {
  let closed = 0;
  for (const [key, db] of cachedBrainSqliteDbs.entries()) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    cachedBrainSqliteDbs.delete(key);
    closed += 1;
  }
  return closed;
}

function getOrOpenBrainSqliteDb(
  sqliteMod: SqliteModuleLike,
  brainDbPath: string,
): SqliteDatabaseSyncLike {
  const normKey = resolve(brainDbPath);
  const existing = cachedBrainSqliteDbs.get(normKey);
  if (existing) {
    if (existsSync(normKey)) {
      return existing;
    }
    try {
      existing.close();
    } catch {
      /* ignore */
    }
    cachedBrainSqliteDbs.delete(normKey);
  }
  if (cachedBrainSqliteDbs.size >= 6) {
    const oldestKey = cachedBrainSqliteDbs.keys().next().value;
    if (typeof oldestKey === 'string') {
      const oldestDb = cachedBrainSqliteDbs.get(oldestKey);
      try {
        oldestDb?.close();
      } catch {
        /* ignore */
      }
      cachedBrainSqliteDbs.delete(oldestKey);
    }
  }
  const db = new sqliteMod.DatabaseSync(normKey);
  initSqliteSchema(db);
  cachedBrainSqliteDbs.set(normKey, db);
  return db;
}

function initSqliteSchema(db: SqliteDatabaseSyncLike): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS memory_meta (
      doc_id TEXT PRIMARY KEY,
      fts_rowid INTEGER NOT NULL,
      key TEXT NOT NULL,
      content TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      expanded_terms TEXT NOT NULL,
      project_root TEXT NOT NULL,
      source TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_meta_project_key
      ON memory_meta(project_root, key);
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
      key,
      content,
      tags,
      project_root,
      updated_at
    );
  `);
}

function upsertSqliteRecord(db: SqliteDatabaseSyncLike, rec: SemanticBrainRecord): void {
  const existing = db
    .prepare('SELECT fts_rowid, content_sha256 FROM memory_meta WHERE doc_id = ?')
    .get(rec.docId);

  if (existing && String(existing['content_sha256'] ?? '') === rec.contentSha256) {
    return;
  }

  if (existing && existing['fts_rowid'] !== undefined) {
    db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(Number(existing['fts_rowid']));
    db.prepare('DELETE FROM memory_meta WHERE doc_id = ?').run(rec.docId);
  }

  const ftsTagsBlob = `${rec.tags.join(' ')} ${rec.expandedTerms}`.trim();
  const insFts = db
    .prepare(
      'INSERT INTO memory_fts (key, content, tags, project_root, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(rec.key, rec.content, ftsTagsBlob, rec.projectRoot, rec.updatedAt);

  const ftsRowid = Number(insFts.lastInsertRowid);
  db.prepare(
    `INSERT INTO memory_meta (
      doc_id, fts_rowid, key, content, tags_json, expanded_terms, project_root, source, content_sha256, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    rec.docId,
    ftsRowid,
    rec.key,
    rec.content,
    JSON.stringify(rec.tags),
    rec.expandedTerms,
    rec.projectRoot,
    rec.source,
    rec.contentSha256,
    rec.updatedAt,
  );
}

function syncMarkdownToSqlite(db: SqliteDatabaseSyncLike, projectRoot: string): number {
  const normRoot = normalizeProjectKey(projectRoot);
  const mdNotes = collectWorkspaceMarkdownMemories(projectRoot);
  const activeDocIds = new Set<string>();

  for (const note of mdNotes) {
    const docId = `${normRoot}::md::${note.key}`;
    activeDocIds.add(docId);
    const expanded = expandBilingualSemanticTokens(`${note.key} ${note.content}`).join(' ');
    upsertSqliteRecord(db, {
      docId,
      key: note.key,
      content: note.content,
      tags: ['markdown-memory'],
      expandedTerms: expanded,
      projectRoot: normRoot,
      source: 'markdown_file',
      contentSha256: note.sha256,
      updatedAt: note.updatedAt,
    });
  }

  // Prune deleted markdown notes for this projectRoot
  const existingMdRows = db
    .prepare("SELECT doc_id, fts_rowid FROM memory_meta WHERE project_root = ? AND source = 'markdown_file'")
    .all(normRoot);

  for (const row of existingMdRows) {
    const docId = String(row['doc_id'] ?? '');
    if (docId && !activeDocIds.has(docId)) {
      db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(Number(row['fts_rowid'] ?? 0));
      db.prepare('DELETE FROM memory_meta WHERE doc_id = ?').run(docId);
    }
  }

  return mdNotes.length;
}

// Pure-TS JSONL + BM25 Fallback Store
function jsonlFallbackPath(brainDbPath: string): string {
  return `${brainDbPath}.jsonl`;
}

function loadJsonlBrainRecords(filePath: string): Map<string, SemanticBrainRecord> {
  const map = new Map<string, SemanticBrainRecord>();
  if (!existsSync(filePath)) return map;
  try {
    const lines = readFileSync(filePath, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed) as SemanticBrainRecord;
      if (parsed && typeof parsed.docId === 'string') {
        map.set(parsed.docId, parsed);
      }
    }
  } catch {
    // Return partial/empty map on corrupt fallback file.
  }
  return map;
}

function saveJsonlBrainRecords(filePath: string, records: Map<string, SemanticBrainRecord>): void {
  const serialized = [...records.values()].map((r) => JSON.stringify(r)).join('\n');
  writeFileAtomic(filePath, serialized.length > 0 ? `${serialized}\n` : '', { mode: 0o600 });
}

function syncMarkdownToJsonl(
  records: Map<string, SemanticBrainRecord>,
  projectRoot: string,
): boolean {
  const normRoot = normalizeProjectKey(projectRoot);
  const mdNotes = collectWorkspaceMarkdownMemories(projectRoot);
  const activeDocIds = new Set<string>();
  let mutated = false;

  for (const note of mdNotes) {
    const docId = `${normRoot}::md::${note.key}`;
    activeDocIds.add(docId);
    const existing = records.get(docId);
    if (!existing || existing.contentSha256 !== note.sha256) {
      records.set(docId, {
        docId,
        key: note.key,
        content: note.content,
        tags: ['markdown-memory'],
        expandedTerms: expandBilingualSemanticTokens(`${note.key} ${note.content}`).join(' '),
        projectRoot: normRoot,
        source: 'markdown_file',
        contentSha256: note.sha256,
        updatedAt: note.updatedAt,
      });
      mutated = true;
    }
  }

  for (const [docId, rec] of records.entries()) {
    if (
      rec.projectRoot === normRoot &&
      rec.source === 'markdown_file' &&
      !activeDocIds.has(docId)
    ) {
      records.delete(docId);
      mutated = true;
    }
  }

  return mutated;
}

// ---------------------------------------------------------------------------
// Input Schemas (Zod -> JSON Schema Draft-7 with additionalProperties: false)
// ---------------------------------------------------------------------------

const ttsSpeakInputSchema = z.strictObject({
  text: z.string().min(1).max(10_000),
  voice: z.string().min(1).max(256).optional(),
  rate: z.number().min(0.5).max(2.0).optional(),
  outputPath: z.string().min(1).max(1024).optional(),
  speakAloud: z.boolean().optional(),
  attachAudioBlock: z.boolean().optional(),
});

const audioListenInputSchema = z.strictObject({
  action: z.enum(['record', 'list_devices']).optional(),
  durationSec: z.number().min(1).max(120).optional(),
  outputPath: z.string().min(1).max(1024).optional(),
  source: z.enum(['microphone', 'system_loopback']).optional(),
  deviceName: z.string().min(1).max(256).optional(),
  sampleRate: z.number().int().min(8000).max(48_000).optional(),
});

const sttTranscribeInputSchema = z.strictObject({
  audioPath: z.string().min(1).max(1024),
  language: z.string().min(2).max(16).optional(),
  model: z.string().min(1).max(256).optional(),
});

const osNotifyInputSchema = z.strictObject({
  title: z.string().min(1).max(256),
  message: z.string().min(1).max(4000),
  urgency: z.enum(['low', 'normal', 'critical']).optional(),
  sound: z.boolean().optional(),
  webhookUrl: z.string().min(1).max(2048).optional(),
});

const autonomyScheduleInputSchema = z.strictObject({
  action: z.enum(['create_timer', 'watch_path', 'list', 'poll_events', 'cancel']),
  id: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(256).optional(),
  intervalSec: z.number().min(5).max(86_400).optional(),
  maxRuns: z.number().int().min(1).max(1000).optional(),
  watchTargetPath: z.string().min(1).max(1024).optional(),
  noteOrCommandHint: z.string().max(4000).optional(),
  notifyDesktop: z.boolean().optional(),
});

const memorySemanticSearchInputSchema = z.strictObject({
  action: z.enum(['search', 'remember', 'forget', 'stats', 'list']).optional(),
  query: z.string().min(1).max(2000).optional(),
  key: z.string().min(1).max(256).optional(),
  content: z.string().min(1).max(100_000).optional(),
  tags: z.array(z.string().min(1).max(64)).max(32).optional(),
  projectScope: z.enum(['current', 'all']).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

// ---------------------------------------------------------------------------
// FFmpeg Device Discovery Parser (`audio_listen` -> `list_devices`)
// ---------------------------------------------------------------------------

interface DiscoveredAudioDevice {
  id: string;
  name: string;
  kind: 'microphone' | 'system_loopback' | 'audio';
  backend: string;
}

function classifyDeviceKind(name: string): 'microphone' | 'system_loopback' | 'audio' {
  const lowered = name.toLowerCase();
  if (
    lowered.includes('loopback') ||
    lowered.includes('stereo mix') ||
    lowered.includes('.monitor') ||
    lowered.includes('what u hear')
  ) {
    return 'system_loopback';
  }
  if (lowered.includes('mic') || lowered.includes('input') || lowered.includes('capture')) {
    return 'microphone';
  }
  return 'audio';
}

function parseDshowAudioDevices(rawOutput: string): DiscoveredAudioDevice[] {
  const devices: DiscoveredAudioDevice[] = [];
  const lines = rawOutput.split(/\r?\n/);
  let inAudioSection = false;
  for (const line of lines) {
    if (/DirectShow video devices/i.test(line)) {
      inAudioSection = false;
      continue;
    }
    if (/DirectShow audio devices/i.test(line)) {
      inAudioSection = true;
      continue;
    }
    if (/Alternative name/i.test(line)) {
      continue;
    }
    const audioTagged = /"([^"]+)"\s*\(audio\)/i.exec(line);
    if (audioTagged?.[1]) {
      const name = audioTagged[1];
      devices.push({
        id: name,
        name,
        kind: classifyDeviceKind(name),
        backend: 'dshow',
      });
      continue;
    }
    if (inAudioSection) {
      const quoted = /"([^"]+)"/.exec(line);
      if (quoted?.[1]) {
        const name = quoted[1];
        devices.push({
          id: name,
          name,
          kind: classifyDeviceKind(name),
          backend: 'dshow',
        });
      }
    }
  }
  return devices;
}

function parseAvFoundationAudioDevices(rawOutput: string): DiscoveredAudioDevice[] {
  const devices: DiscoveredAudioDevice[] = [];
  const lines = rawOutput.split(/\r?\n/);
  let inAudio = false;
  for (const line of lines) {
    if (/AVFoundation audio devices:/i.test(line)) {
      inAudio = true;
      continue;
    }
    if (/AVFoundation video devices:/i.test(line)) {
      inAudio = false;
      continue;
    }
    if (inAudio) {
      const m = /\[(\d+)\]\s+(.+)$/.exec(line.trim());
      if (m?.[1] && m[2]) {
        const idx = m[1];
        const name = m[2].trim();
        devices.push({
          id: `:${idx}`,
          name,
          kind: classifyDeviceKind(name),
          backend: 'avfoundation',
        });
      }
    }
  }
  return devices;
}

function parsePulseShortSources(rawOutput: string): DiscoveredAudioDevice[] {
  const devices: DiscoveredAudioDevice[] = [];
  for (const line of rawOutput.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    const sourceName = parts[1];
    if (sourceName) {
      devices.push({
        id: sourceName,
        name: sourceName,
        kind: classifyDeviceKind(sourceName),
        backend: 'pulse',
      });
    }
  }
  return devices;
}

// ---------------------------------------------------------------------------
// Main Tool Factory: `embodimentAudioAutonomyTools`
// ---------------------------------------------------------------------------

export function embodimentAudioAutonomyTools(deps: EmbodimentToolsDeps = {}): ToolDefinition[] {
  const execFileFn: EmbodimentExecFileFn = deps.execFile ?? defaultEmbodimentExecFile;
  const fetchFn: typeof fetch = deps.fetchFn ?? globalThis.fetch;
  const effectiveDnsLookup: DnsLookupFn | undefined =
    deps.dnsLookupFn ??
    (deps.fetchFn === undefined
      ? (hostname: string) => dnsLookup(hostname, { all: true, verbatim: true })
      : undefined);
  const platform: NodeJS.Platform = deps.platform ?? process.platform;
  const env: NodeJS.ProcessEnv = deps.env ?? process.env;
  const ffmpegBin = (deps.ffmpegBin ?? env['FFMPEG_BIN'] ?? 'ffmpeg').trim() || 'ffmpeg';
  const pythonBin =
    (deps.pythonBin ?? env['PYTHON_BIN'] ?? (platform === 'win32' ? 'python' : 'python3')).trim() ||
    'python3';
  const tmpRoot = deps.tmpRoot ?? tmpdir();
  const setIntervalImpl: (callback: () => void, ms: number) => ReturnType<typeof setInterval> =
    deps.setIntervalFn ?? ((callback, ms) => setInterval(callback, ms));
  const clearIntervalImpl: (handle: ReturnType<typeof setInterval>) => void =
    deps.clearIntervalFn ?? ((handle) => clearInterval(handle));

  return [
    // =========================================================================
    // 1. tts_speak
    // =========================================================================
    defineTool({
      name: 'tts_speak',
      description:
        'Synthesize speech from text across Windows (System.Speech), macOS (say), Linux (espeak-ng/espeak/spd-say), or a zero-dependency pure-TypeScript formant cadence WAV fallback, optionally saving a .wav file and attaching an MCP audio/wav block.',
      group: 'sensory',
      mutates: true,
      risk: 'LOW',
      inputSchema: z.toJSONSchema(ttsSpeakInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
        const parsed = ttsSpeakInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid tts_speak input: ${parsed.error.message}` };
        }

        const { text, voice } = parsed.data;
        const rate = parsed.data.rate ?? 1.0;
        const speakAloud = parsed.data.speakAloud ?? true;
        const attachAudioBlock = parsed.data.attachAudioBlock ?? true;
        const needWav = parsed.data.outputPath !== undefined || attachAudioBlock !== false;

        let safeOutputPath: string | undefined;
        try {
          if (parsed.data.outputPath !== undefined) {
            safeOutputPath = resolveSafePath(parsed.data.outputPath, ctx);
          }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }

        const workTmpDir = mkdtempSync(join(tmpRoot, 'ff-tts-'));
        const tempWavPath = join(workTmpDir, 'speech.wav');
        const targetWavPath = safeOutputPath ?? (needWav ? tempWavPath : undefined);

        try {
          if (safeOutputPath !== undefined) {
            mkdirSync(dirname(safeOutputPath), { recursive: true });
          }

          let engine = 'pure-ts-cadence-fallback';
          let osSucceeded = false;
          let spokeAloud = false;

          if (platform === 'win32') {
            try {
              const sapiRate = Math.max(-10, Math.min(10, Math.round((rate - 1.0) * 10)));
              const psScript = [
                'Add-Type -AssemblyName System.Speech',
                '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
                '$s.Rate = [int]$env:FF_TTS_RATE',
                'if ($env:FF_TTS_VOICE) { try { $s.SelectVoice($env:FF_TTS_VOICE) } catch {} }',
                'if ($env:FF_TTS_WAV) {',
                '  $s.SetOutputToWaveFile($env:FF_TTS_WAV)',
                '  $s.Speak($env:FF_TTS_TEXT)',
                '  $s.SetOutputToNull()',
                '}',
                'if ($env:FF_TTS_ALOUD -eq "1") {',
                '  try { $s.SetOutputToDefaultAudioDevice(); $s.Speak($env:FF_TTS_TEXT) } catch {}',
                '}',
                '$s.Dispose()',
              ].join('; ');

              await execFileFn(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', psScript],
                {
                  timeout: 45_000,
                  ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                  env: {
                    ...env,
                    FF_TTS_TEXT: text,
                    FF_TTS_RATE: String(sapiRate),
                    FF_TTS_ALOUD: speakAloud ? '1' : '0',
                    ...(voice !== undefined ? { FF_TTS_VOICE: voice } : {}),
                    ...(targetWavPath !== undefined ? { FF_TTS_WAV: targetWavPath } : {}),
                  },
                },
              );
              if (!needWav || (targetWavPath !== undefined && existsSync(targetWavPath))) {
                osSucceeded = true;
                spokeAloud = speakAloud;
                engine = 'win32-system-speech';
              }
            } catch {
              osSucceeded = false;
            }
          } else if (platform === 'darwin') {
            const wpm = String(Math.max(80, Math.min(400, Math.round(175 * rate))));
            try {
              if (needWav && targetWavPath !== undefined) {
                const tmpAiff = join(workTmpDir, 'speech.aiff');
                const sayFileArgs = [
                  '-r',
                  wpm,
                  ...(voice !== undefined ? ['-v', voice] : []),
                  '-o',
                  tmpAiff,
                  '--',
                  text,
                ];
                await execFileFn('say', sayFileArgs, {
                  timeout: 45_000,
                  ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                  env,
                });
                await execFileFn(
                  ffmpegBin,
                  [
                    '-nostdin',
                    '-y',
                    '-i',
                    tmpAiff,
                    '-ar',
                    '22050',
                    '-ac',
                    '1',
                    '-c:a',
                    'pcm_s16le',
                    targetWavPath,
                  ],
                  {
                    timeout: 30_000,
                    ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                    env,
                  },
                );
                if (existsSync(targetWavPath)) {
                  osSucceeded = true;
                  engine = 'darwin-say';
                }
              }
              if (speakAloud && (osSucceeded || !needWav)) {
                try {
                  await execFileFn(
                    'say',
                    ['-r', wpm, ...(voice !== undefined ? ['-v', voice] : []), '--', text],
                    {
                      timeout: 45_000,
                      ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                      env,
                    },
                  );
                  spokeAloud = true;
                  if (!needWav) {
                    osSucceeded = true;
                    engine = 'darwin-say';
                  }
                } catch {
                  // Headless macOS runner without audio output device still keeps WAV.
                }
              }
            } catch {
              osSucceeded = false;
            }
          } else {
            const wpm = String(Math.max(80, Math.min(400, Math.round(175 * rate))));
            for (const candidateBin of ['espeak-ng', 'espeak'] as const) {
              try {
                if (needWav && targetWavPath !== undefined) {
                  await execFileFn(
                    candidateBin,
                    [
                      '-s',
                      wpm,
                      ...(voice !== undefined ? ['-v', voice] : []),
                      '-w',
                      targetWavPath,
                      '--',
                      text,
                    ],
                    {
                      timeout: 30_000,
                      ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                      env,
                    },
                  );
                  if (existsSync(targetWavPath) && statSync(targetWavPath).size >= 44) {
                    osSucceeded = true;
                    engine = `linux-${candidateBin}`;
                  }
                }
                if (speakAloud && (osSucceeded || !needWav)) {
                  try {
                    await execFileFn(
                      candidateBin,
                      ['-s', wpm, ...(voice !== undefined ? ['-v', voice] : []), '--', text],
                      {
                        timeout: 30_000,
                        ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                        env,
                      },
                    );
                    spokeAloud = true;
                    if (!needWav) {
                      osSucceeded = true;
                      engine = `linux-${candidateBin}`;
                    }
                  } catch {
                    // Keep synthesized WAV even when container has no ALSA/Pulse sink.
                  }
                }
                if (osSucceeded) break;
              } catch {
                // Try next Linux TTS candidate.
              }
            }

            if (!osSucceeded && !needWav && speakAloud) {
              try {
                const spdRate = String(Math.max(-100, Math.min(100, Math.round((rate - 1.0) * 100))));
                await execFileFn('spd-say', ['-w', '-r', spdRate, '--', text], {
                  timeout: 30_000,
                  ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                  env,
                });
                osSucceeded = true;
                spokeAloud = true;
                engine = 'linux-spd-say';
              } catch {
                osSucceeded = false;
              }
            }
          }

          let wavBuf: Buffer | undefined;
          if (osSucceeded && targetWavPath !== undefined && existsSync(targetWavPath)) {
            wavBuf = readFileSync(targetWavPath);
          }

          if (!osSucceeded || (needWav && (wavBuf === undefined || wavBuf.byteLength < 44))) {
            engine = 'pure-ts-cadence-fallback';
            wavBuf = synthesizeCadenceSpeechWav(text, rate, voice);
            if (safeOutputPath !== undefined) {
              writeFileAtomic(safeOutputPath, wavBuf);
            }
          }

          let acoustic: WavAcousticAnalysis | undefined;
          if (wavBuf !== undefined && wavBuf.byteLength >= 44) {
            try {
              acoustic = analyzeWavBuffer(wavBuf);
            } catch {
              acoustic = undefined;
            }
          }

          const contentBlocks: ToolContentBlock[] = [];
          if (
            attachAudioBlock &&
            wavBuf !== undefined &&
            wavBuf.byteLength <= MAX_INLINE_AUDIO_BYTES
          ) {
            contentBlocks.push(toAudioToolContentBlock(wavBuf));
          }

          return {
            ok: true,
            data: {
              engine,
              spokeAloud,
              rate,
              textLength: text.length,
              ...(voice !== undefined ? { voice } : {}),
              ...(safeOutputPath !== undefined
                ? { outputPath: workspaceRel(safeOutputPath, ctx.projectRoot) }
                : {}),
              ...(wavBuf !== undefined ? { bytes: wavBuf.byteLength } : {}),
              ...(acoustic !== undefined
                ? {
                    sampleRate: acoustic.sampleRate,
                    durationSec: acoustic.durationSec,
                    peakDb: acoustic.peakDb,
                    rmsDb: acoustic.rmsDb,
                  }
                : {}),
            },
            ...(contentBlocks.length > 0 ? { content: contentBlocks } : {}),
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        } finally {
          rmSync(workTmpDir, { recursive: true, force: true });
        }
      },
    }),

    // =========================================================================
    // 2. audio_listen
    // =========================================================================
    defineTool({
      name: 'audio_listen',
      description:
        'List audio input/loopback devices or capture mono WAV audio via cross-platform FFmpeg (dshow/wasapi on Windows, avfoundation on macOS, pulse/alsa on Linux) with automatic RMS speech-activity detection and inline MCP AudioContent.',
      group: 'sensory',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(audioListenInputSchema, { target: 'draft-7' }),
      classifyCall: (args) => {
        const action = typeof args['action'] === 'string' ? args['action'] : 'record';
        if (action === 'list_devices') {
          return {
            name: 'audio_listen',
            group: 'sensory',
            risk: 'LOW',
            mutates: false,
            governanceArgs: args,
          };
        }
        return {
          name: 'audio_listen',
          group: 'sensory',
          risk: 'MEDIUM',
          mutates: true,
          governanceArgs: args,
        };
      },
      handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
        const parsed = audioListenInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid audio_listen input: ${parsed.error.message}` };
        }

        const action = parsed.data.action ?? 'record';

        if (action === 'list_devices') {
          try {
            let devices: DiscoveredAudioDevice[] = [];
            let rawProbeText = '';

            const runAllowNonZero = async (
              bin: string,
              cmdArgs: readonly string[],
            ): Promise<string> => {
              try {
                const res = await execFileFn(bin, cmdArgs, {
                  timeout: 12_000,
                  ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                  env,
                });
                return `${res.stdout}\n${res.stderr}`.trim();
              } catch (err) {
                const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
                if (e.code === 'ENOENT') {
                  throw err;
                }
                return `${e.stdout ?? ''}\n${e.stderr ?? ''}`.trim();
              }
            };

            if (platform === 'win32') {
              rawProbeText = await runAllowNonZero(ffmpegBin, [
                '-hide_banner',
                '-list_devices',
                'true',
                '-f',
                'dshow',
                '-i',
                'dummy',
              ]);
              devices = parseDshowAudioDevices(rawProbeText);
            } else if (platform === 'darwin') {
              rawProbeText = await runAllowNonZero(ffmpegBin, [
                '-hide_banner',
                '-f',
                'avfoundation',
                '-list_devices',
                'true',
                '-i',
                '',
              ]);
              devices = parseAvFoundationAudioDevices(rawProbeText);
            } else {
              try {
                const pactlOut = await execFileFn('pactl', ['list', 'short', 'sources'], {
                  timeout: 8_000,
                  ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                  env,
                });
                rawProbeText = pactlOut.stdout;
                devices = parsePulseShortSources(pactlOut.stdout);
              } catch {
                rawProbeText = await runAllowNonZero(ffmpegBin, [
                  '-hide_banner',
                  '-sources',
                  'pulse',
                ]);
                for (const line of rawProbeText.split(/\r?\n/)) {
                  const m = /^\s*\*?\s*([A-Za-z0-9_.:-]+)\s+\[(.+)\]$/.exec(line);
                  if (m?.[1] && m[2]) {
                    devices.push({
                      id: m[1],
                      name: m[2].trim(),
                      kind: classifyDeviceKind(`${m[1]} ${m[2]}`),
                      backend: 'pulse',
                    });
                  }
                }
              }
            }

            return {
              ok: true,
              data: {
                action: 'list_devices',
                platform,
                devices,
              },
            };
          } catch (err) {
            return {
              ok: false,
              error:
                err instanceof Error
                  ? `Audio device discovery failed: ${err.message}`
                  : String(err),
            };
          }
        }

        // action === 'record'
        const durationSec = parsed.data.durationSec ?? 5;
        const sampleRate = parsed.data.sampleRate ?? 16000;
        const source = parsed.data.source ?? 'microphone';
        const rawOutPath =
          parsed.data.outputPath ?? `.folderforge/audio/listen-${Date.now()}.wav`;

        try {
          const safeOutPath = resolveSafePath(rawOutPath, ctx);
          mkdirSync(dirname(safeOutPath), { recursive: true });
          const timeoutMs = Math.max(15_000, Math.ceil((durationSec + 15) * 1000));

          let backendUsed = '';
          if (platform === 'win32') {
            if (source === 'system_loopback' && parsed.data.deviceName === undefined) {
              try {
                await execFileFn(
                  ffmpegBin,
                  [
                    '-nostdin',
                    '-y',
                    '-f',
                    'wasapi',
                    '-loopback',
                    '1',
                    '-i',
                    'default',
                    '-t',
                    String(durationSec),
                    '-ar',
                    String(sampleRate),
                    '-ac',
                    '1',
                    '-c:a',
                    'pcm_s16le',
                    safeOutPath,
                  ],
                  {
                    timeout: timeoutMs,
                    ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                    env,
                  },
                );
                backendUsed = 'wasapi';
              } catch {
                backendUsed = '';
              }
            }

            if (!backendUsed) {
              let targetDevice = parsed.data.deviceName;
              if (targetDevice === undefined) {
                try {
                  let probeOut = '';
                  try {
                    const pr = await execFileFn(
                      ffmpegBin,
                      ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'],
                      { timeout: 8_000, env },
                    );
                    probeOut = `${pr.stdout}\n${pr.stderr}`;
                  } catch (probeErr) {
                    const pe = probeErr as { stdout?: string; stderr?: string };
                    probeOut = `${pe.stdout ?? ''}\n${pe.stderr ?? ''}`;
                  }
                  const discovered = parseDshowAudioDevices(probeOut);
                  const preferred =
                    source === 'system_loopback'
                      ? discovered.find((d) => d.kind === 'system_loopback') ?? discovered[0]
                      : discovered.find((d) => d.kind !== 'system_loopback') ?? discovered[0];
                  targetDevice = preferred?.name ?? 'default';
                } catch {
                  targetDevice = 'default';
                }
              }

              await execFileFn(
                ffmpegBin,
                [
                  '-nostdin',
                  '-y',
                  '-f',
                  'dshow',
                  '-i',
                  `audio=${targetDevice}`,
                  '-t',
                  String(durationSec),
                  '-ar',
                  String(sampleRate),
                  '-ac',
                  '1',
                  '-c:a',
                  'pcm_s16le',
                  safeOutPath,
                ],
                {
                  timeout: timeoutMs,
                  ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                  env,
                },
              );
              backendUsed = 'dshow';
            }
          } else if (platform === 'darwin') {
            const devArg =
              parsed.data.deviceName !== undefined
                ? parsed.data.deviceName.startsWith(':')
                  ? parsed.data.deviceName
                  : `:${parsed.data.deviceName}`
                : ':0';
            await execFileFn(
              ffmpegBin,
              [
                '-nostdin',
                '-y',
                '-f',
                'avfoundation',
                '-i',
                devArg,
                '-t',
                String(durationSec),
                '-ar',
                String(sampleRate),
                '-ac',
                '1',
                '-c:a',
                'pcm_s16le',
                safeOutPath,
              ],
              {
                timeout: timeoutMs,
                ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                env,
              },
            );
            backendUsed = 'avfoundation';
          } else {
            const pulseDevice =
              parsed.data.deviceName ??
              (source === 'system_loopback' ? 'default.monitor' : 'default');
            try {
              await execFileFn(
                ffmpegBin,
                [
                  '-nostdin',
                  '-y',
                  '-f',
                  'pulse',
                  '-i',
                  pulseDevice,
                  '-t',
                  String(durationSec),
                  '-ar',
                  String(sampleRate),
                  '-ac',
                  '1',
                  '-c:a',
                  'pcm_s16le',
                  safeOutPath,
                ],
                {
                  timeout: timeoutMs,
                  ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                  env,
                },
              );
              backendUsed = 'pulse';
            } catch {
              const alsaDevice = parsed.data.deviceName ?? 'default';
              await execFileFn(
                ffmpegBin,
                [
                  '-nostdin',
                  '-y',
                  '-f',
                  'alsa',
                  '-i',
                  alsaDevice,
                  '-t',
                  String(durationSec),
                  '-ar',
                  String(sampleRate),
                  '-ac',
                  '1',
                  '-c:a',
                  'pcm_s16le',
                  safeOutPath,
                ],
                {
                  timeout: timeoutMs,
                  ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                  env,
                },
              );
              backendUsed = 'alsa';
            }
          }

          if (!existsSync(safeOutPath)) {
            return {
              ok: false,
              error: `FFmpeg capture completed without producing output WAV: ${rawOutPath}`,
            };
          }

          const wavBuf = readFileSync(safeOutPath);
          const metrics = analyzeWavBuffer(wavBuf);
          const contentBlocks: ToolContentBlock[] =
            wavBuf.byteLength <= MAX_INLINE_AUDIO_BYTES
              ? [toAudioToolContentBlock(wavBuf)]
              : [];

          return {
            ok: true,
            data: {
              action: 'record',
              outputPath: workspaceRel(safeOutPath, ctx.projectRoot),
              source,
              backend: backendUsed,
              durationSec: metrics.durationSec,
              sampleRate: metrics.sampleRate,
              channels: metrics.channels,
              bytes: wavBuf.byteLength,
              peakDb: metrics.peakDb,
              rmsDb: metrics.rmsDb,
              speechDetected: metrics.speechDetected,
            },
            ...(contentBlocks.length > 0 ? { content: contentBlocks } : {}),
          };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    }),

    // =========================================================================
    // 3. stt_transcribe
    // =========================================================================
    defineTool({
      name: 'stt_transcribe',
      description:
        'Multi-tier offline Speech-to-Text: tries whisper-cli/whisper (Tier 1), Python faster_whisper/speech_recognition (Tier 2), Windows native System.Speech.Recognition (Tier 3), and falls back to Pure-TS PCM WAV Voice Activity Detection with exact speech segment timestamps (Tier 4).',
      group: 'sensory',
      mutates: false,
      risk: 'LOW',
      inputSchema: z.toJSONSchema(sttTranscribeInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
        const parsed = sttTranscribeInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid stt_transcribe input: ${parsed.error.message}` };
        }

        const language = parsed.data.language ?? 'auto';
        const { model } = parsed.data;

        try {
          const safeAudioPath = resolveSafePath(parsed.data.audioPath, ctx);
          if (!existsSync(safeAudioPath) || !statSync(safeAudioPath).isFile()) {
            return {
              ok: false,
              error: `Audio file does not exist: ${parsed.data.audioPath}`,
            };
          }

          const relAudioPath = workspaceRel(safeAudioPath, ctx.projectRoot);
          const rawBuf = readFileSync(safeAudioPath);
          let wavAnalysis: WavAcousticAnalysis | undefined;
          if (
            rawBuf.byteLength >= 44 &&
            rawBuf.subarray(0, 4).toString('ascii') === 'RIFF' &&
            rawBuf.subarray(8, 12).toString('ascii') === 'WAVE'
          ) {
            try {
              wavAnalysis = analyzeWavBuffer(rawBuf);
            } catch {
              wavAnalysis = undefined;
            }
          }

          // Tier 1: whisper-cli / whisper CLI
          const whisperCandidates = deps.whisperBin
            ? [deps.whisperBin]
            : ['whisper-cli', 'whisper'];

          for (const candidate of whisperCandidates) {
            const isWhisperCpp = candidate.includes('whisper-cli');
            const whisperTmpDir = mkdtempSync(join(tmpRoot, 'ff-whisper-'));
            try {
              const cliArgs = isWhisperCpp
                ? [
                    '-f',
                    safeAudioPath,
                    '-nt',
                    ...(language !== 'auto' ? ['-l', language] : []),
                    ...(model !== undefined ? ['-m', model] : []),
                  ]
                : [
                    safeAudioPath,
                    '--output_format',
                    'txt',
                    '--output_dir',
                    whisperTmpDir,
                    ...(language !== 'auto' ? ['--language', language] : []),
                    '--model',
                    model ?? 'base',
                  ];

              const res = await execFileFn(candidate, cliArgs, {
                timeout: 120_000,
                ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                env,
              });

              let transcriptText = res.stdout
                .split(/\r?\n/)
                .map((line) =>
                  line
                    .replace(/^\[\d{2}:\d{2}(?::\d{2})?\.\d{3}\s*-->\s*\d{2}:\d{2}(?::\d{2})?\.\d{3}\]\s*/, '')
                    .trim(),
                )
                .filter((line) => line.length > 0)
                .join(' ')
                .trim();

              if (!transcriptText) {
                const txtFiles = readdirSync(whisperTmpDir).filter((f) =>
                  f.toLowerCase().endsWith('.txt'),
                );
                const firstTxt = txtFiles[0];
                if (firstTxt !== undefined) {
                  transcriptText = readFileSync(join(whisperTmpDir, firstTxt), 'utf8').trim();
                }
              }

              return {
                ok: true,
                data: {
                  audioPath: relAudioPath,
                  transcriptionAvailable: true,
                  tier: 1,
                  engine: candidate,
                  language,
                  text: transcriptText,
                  ...(wavAnalysis !== undefined
                    ? {
                        durationSec: wavAnalysis.durationSec,
                        sampleRate: wavAnalysis.sampleRate,
                        channels: wavAnalysis.channels,
                        rmsDb: wavAnalysis.rmsDb,
                        activeSpeechSegments: wavAnalysis.activeSpeechSegments,
                      }
                    : {}),
                },
              };
            } catch {
              // Move to next candidate / tier
            } finally {
              rmSync(whisperTmpDir, { recursive: true, force: true });
            }
          }

          // Tier 2: Offline Python `faster_whisper` or `speech_recognition` (PocketSphinx)
          try {
            const pyScript = [
              'import json, os, sys',
              'audio = os.environ["FF_STT_AUDIO"]',
              'lang = os.environ.get("FF_STT_LANG", "auto")',
              'model_name = os.environ.get("FF_STT_MODEL", "base")',
              'try:',
              '    from faster_whisper import WhisperModel',
              '    m = WhisperModel(model_name, device="cpu", compute_type="int8", local_files_only=True)',
              '    segs, info = m.transcribe(audio, language=None if lang == "auto" else lang)',
              '    text = " ".join(s.text.strip() for s in segs).strip()',
              '    print(json.dumps({"ok": True, "engine": "python-faster-whisper", "text": text}))',
              '    sys.exit(0)',
              'except Exception:',
              '    pass',
              'try:',
              '    import speech_recognition as sr',
              '    r = sr.Recognizer()',
              '    with sr.AudioFile(audio) as src:',
              '        aud = r.record(src)',
              '    text = r.recognize_sphinx(aud)',
              '    print(json.dumps({"ok": True, "engine": "python-speech-recognition-sphinx", "text": text}))',
              '    sys.exit(0)',
              'except Exception:',
              '    sys.exit(2)',
            ].join('\n');

            const pyRes = await execFileFn(pythonBin, ['-c', pyScript], {
              timeout: 90_000,
              ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
              env: {
                ...env,
                FF_STT_AUDIO: safeAudioPath,
                FF_STT_LANG: language,
                ...(model !== undefined ? { FF_STT_MODEL: model } : {}),
              },
            });

            const parsedPy = JSON.parse(pyRes.stdout.trim()) as {
              ok?: boolean;
              engine?: string;
              text?: string;
            };
            if (parsedPy.ok === true && typeof parsedPy.text === 'string') {
              return {
                ok: true,
                data: {
                  audioPath: relAudioPath,
                  transcriptionAvailable: true,
                  tier: 2,
                  engine: parsedPy.engine ?? 'python-offline-asr',
                  language,
                  text: parsedPy.text,
                  ...(wavAnalysis !== undefined
                    ? {
                        durationSec: wavAnalysis.durationSec,
                        sampleRate: wavAnalysis.sampleRate,
                        channels: wavAnalysis.channels,
                        rmsDb: wavAnalysis.rmsDb,
                        activeSpeechSegments: wavAnalysis.activeSpeechSegments,
                      }
                    : {}),
                },
              };
            }
          } catch {
            // Fall through to Tier 3 / Tier 4
          }

          // Tier 3: Windows zero-install native System.Speech.Recognition.SpeechRecognitionEngine
          if (platform === 'win32') {
            try {
              const psSttScript = [
                'Add-Type -AssemblyName System.Speech',
                '$lang = $env:FF_STT_LANG',
                '$rec = $null',
                'if ($lang -and $lang -ne "auto") {',
                '  try { $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine([System.Globalization.CultureInfo]::GetCultureInfo($lang)) } catch { $rec = $null }',
                '}',
                'if ($null -eq $rec) { $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine }',
                '$rec.SetInputToWaveFile($env:FF_STT_AUDIO)',
                '$rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))',
                '$parts = New-Object System.Collections.Generic.List[string]',
                'while ($true) {',
                '  $r = $rec.Recognize()',
                '  if ($null -eq $r) { break }',
                '  if ($r.Text) { $parts.Add($r.Text) }',
                '}',
                '$rec.Dispose()',
                '@{ ok = $true; text = ($parts -join " ") } | ConvertTo-Json -Compress',
              ].join('; ');

              const winRes = await execFileFn(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', psSttScript],
                {
                  timeout: 60_000,
                  ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                  env: {
                    ...env,
                    FF_STT_AUDIO: safeAudioPath,
                    FF_STT_LANG: language,
                  },
                },
              );

              const winJson = JSON.parse(winRes.stdout.trim()) as {
                ok?: boolean;
                text?: string;
              };
              if (winJson.ok === true && typeof winJson.text === 'string') {
                return {
                  ok: true,
                  data: {
                    audioPath: relAudioPath,
                    transcriptionAvailable: true,
                    tier: 3,
                    engine: 'win32-system-speech-recognition',
                    language,
                    text: winJson.text.trim(),
                    ...(wavAnalysis !== undefined
                      ? {
                          durationSec: wavAnalysis.durationSec,
                          sampleRate: wavAnalysis.sampleRate,
                          channels: wavAnalysis.channels,
                          rmsDb: wavAnalysis.rmsDb,
                          activeSpeechSegments: wavAnalysis.activeSpeechSegments,
                        }
                      : {}),
                  },
                };
              }
            } catch {
              // Fall through to Tier 4 pure-TS WAV VAD fallback
            }
          }

          // Tier 4: Pure-TS WAV VAD & Acoustic Timeline Fallback
          const vad = wavAnalysis ?? analyzeWavBuffer(rawBuf);
          return {
            ok: true,
            data: {
              audioPath: relAudioPath,
              transcriptionAvailable: false,
              tier: 4,
              engine: 'pure-ts-wav-vad-fallback',
              language,
              durationSec: vad.durationSec,
              sampleRate: vad.sampleRate,
              channels: vad.channels,
              rmsDb: vad.rmsDb,
              peakDb: vad.peakDb,
              activeSpeechSegments: vad.activeSpeechSegments,
              setupInstructions:
                'No offline ASR binary was found on PATH. Install whisper.cpp (`whisper-cli` on PATH + a GGML model) or Python `faster-whisper` (`pip install faster-whisper`) to enable full offline lexical transcription. Exact voice-activity timestamps were computed in pure TypeScript.',
            },
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    }),

    // =========================================================================
    // 4. os_notify
    // =========================================================================
    defineTool({
      name: 'os_notify',
      description:
        'Persist bounded notification history in .folderforge/notifications.json (max 200 items, mode 0o600), dispatch native OS desktop notifications (Windows Toast/NotifyIcon, macOS osascript, Linux notify-send), and optionally POST to an explicit HTTPS webhook (requires HIGH-risk policy approval when webhookUrl is supplied).',
      group: 'sensory',
      mutates: true,
      risk: 'LOW',
      inputSchema: z.toJSONSchema(osNotifyInputSchema, { target: 'draft-7' }),
      classifyCall: (args) => {
        const rawWebhook = args['webhookUrl'];
        const hasWebhook = typeof rawWebhook === 'string' && rawWebhook.trim().length > 0;
        return {
          name: 'os_notify',
          group: 'sensory',
          risk: hasWebhook ? 'HIGH' : 'LOW',
          mutates: true,
          governanceArgs: args,
        };
      },
      handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
        const parsed = osNotifyInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid os_notify input: ${parsed.error.message}` };
        }

        const { title, message, webhookUrl } = parsed.data;
        const urgency = parsed.data.urgency ?? 'normal';
        const sound = parsed.data.sound ?? false;

        if (webhookUrl !== undefined) {
          let parsedUrl: URL;
          try {
            parsedUrl = new URL(webhookUrl);
          } catch {
            return { ok: false, error: 'Invalid webhookUrl: must be a valid https:// URL.' };
          }
          if (parsedUrl.protocol !== 'https:') {
            return { ok: false, error: 'Insecure webhookUrl rejected: webhookUrl must use https://.' };
          }
          if (parsedUrl.username || parsedUrl.password) {
            return {
              ok: false,
              error: 'webhookUrl must not contain embedded userinfo credentials.',
            };
          }
          const ssrfCheck = await assertSafeOutboundUrl(
            webhookUrl,
            false,
            effectiveDnsLookup,
          );
          if (ssrfCheck.blocked) {
            return {
              ok: false,
              error: ssrfCheck.reason ?? 'SSRF guard blocked private/internal webhookUrl.',
            };
          }
        }

        try {
          const outcome = await persistAndDispatchNotification({
            projectRoot: ctx.projectRoot,
            title,
            message,
            urgency,
            sound,
            ...(webhookUrl !== undefined ? { webhookUrl } : {}),
            platform,
            execFileFn,
            fetchFn,
            env,
            ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
          });

          return {
            ok: true,
            data: {
              id: outcome.record.id,
              title: outcome.record.title,
              urgency: outcome.record.urgency,
              createdAt: outcome.record.createdAt,
              desktopDispatched: outcome.record.desktopDispatched,
              ...(outcome.record.webhookDelivered !== undefined
                ? { webhookDelivered: outcome.record.webhookDelivered }
                : {}),
              storedCount: outcome.totalStored,
              notificationsFile: '.folderforge/notifications.json',
            },
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    }),

    // =========================================================================
    // 5. autonomy_schedule
    // =========================================================================
    defineTool({
      name: 'autonomy_schedule',
      description:
        'Autonomous biological clock & file-watcher reflexes: schedule unref-safe interval timers or non-persistent fs.watch path monitors, durably persisting schedules and fired reflex events in .folderforge/.',
      group: 'workflow',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(autonomyScheduleInputSchema, { target: 'draft-7' }),
      classifyCall: (args) => {
        const action = typeof args['action'] === 'string' ? args['action'] : '';
        if (action === 'list' || action === 'poll_events') {
          return {
            name: 'autonomy_schedule',
            group: 'workflow',
            risk: 'LOW',
            mutates: false,
            governanceArgs: args,
          };
        }
        return {
          name: 'autonomy_schedule',
          group: 'workflow',
          risk: 'MEDIUM',
          mutates: true,
          governanceArgs: args,
        };
      },
      handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
        const parsed = autonomyScheduleInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid autonomy_schedule input: ${parsed.error.message}` };
        }

        const { action } = parsed.data;
        const projectRoot = ctx.projectRoot;

        const recordReflexFire = (
          scheduleId: string,
          extra?: { fsEventType?: string; changedFilename?: string },
        ): void => {
          try {
            const schedules = loadSchedules(projectRoot);
            const target = schedules.find((s) => s.id === scheduleId);
            if (!target || target.status !== 'active') {
              return;
            }

            target.runCount += 1;
            const nowIso = new Date().toISOString();
            target.lastFiredAt = nowIso;

            const events = loadAutonomyEvents(projectRoot);
            const eventEntry: AutonomyReflexEvent = {
              eventId: randomUUID(),
              scheduleId: target.id,
              scheduleName: target.name,
              kind: target.kind,
              firedAt: nowIso,
              runNumber: target.runCount,
              ...(target.noteOrCommandHint !== undefined
                ? { noteOrCommandHint: target.noteOrCommandHint }
                : {}),
              ...(extra?.fsEventType !== undefined ? { fsEventType: extra.fsEventType } : {}),
              ...(extra?.changedFilename !== undefined
                ? { changedFilename: extra.changedFilename }
                : {}),
              polled: false,
            };
            events.push(eventEntry);
            saveAutonomyEvents(projectRoot, events);

            if (target.runCount >= target.maxRuns) {
              target.status = 'completed';
              const regKey = makeScheduleRegistryKey(projectRoot, scheduleId);
              const active = activeAutonomyRegistry.get(regKey);
              if (active) {
                try {
                  active.dispose();
                } catch {
                  // Ignore handle cleanup error.
                }
                activeAutonomyRegistry.delete(regKey);
              }
            }

            saveSchedules(projectRoot, schedules);

            if (target.notifyDesktop) {
              void persistAndDispatchNotification({
                projectRoot,
                title: `FolderForge Reflex: ${target.name}`,
                message:
                  target.noteOrCommandHint ??
                  `${target.kind === 'timer' ? 'Timer' : 'File watch'} "${target.name}" fired (#${target.runCount}).`,
                urgency: 'normal',
                sound: false,
                platform,
                execFileFn,
                fetchFn,
                env,
              }).catch(() => {
                // Best-effort desktop alert on background reflex fire.
              });
            }
          } catch {
            // Guard background setInterval / fs.watch callback against transient Windows EPERM/EBUSY locks.
          }
        };

        try {
          if (action === 'list') {
            const schedules = loadSchedules(projectRoot).map((s) => ({
              ...s,
              activeInMemory: activeAutonomyRegistry.has(makeScheduleRegistryKey(projectRoot, s.id)),
            }));
            return {
              ok: true,
              data: {
                action: 'list',
                schedules,
                activeCount: schedules.filter((s) => s.activeInMemory).length,
              },
            };
          }

          if (action === 'poll_events') {
            const allEvents = loadAutonomyEvents(projectRoot);
            const filterId = parsed.data.id;
            let unpolledCount = 0;
            for (const ev of allEvents) {
              if (filterId === undefined || ev.scheduleId === filterId) {
                if (ev.polled !== true) {
                  unpolledCount += 1;
                  ev.polled = true;
                }
              }
            }
            if (unpolledCount > 0) {
              saveAutonomyEvents(projectRoot, allEvents);
            }
            const matching =
              filterId !== undefined
                ? allEvents.filter((ev) => ev.scheduleId === filterId)
                : allEvents;
            return {
              ok: true,
              data: {
                action: 'poll_events',
                events: matching,
                newEventCount: unpolledCount,
                totalEvents: matching.length,
              },
            };
          }

          if (action === 'cancel') {
            const scheduleId = parsed.data.id;
            if (!scheduleId) {
              return { ok: false, error: 'autonomy_schedule "cancel" requires an id.' };
            }
            const regKey = makeScheduleRegistryKey(projectRoot, scheduleId);
            const active = activeAutonomyRegistry.get(regKey);
            if (active) {
              try {
                active.dispose();
              } catch {
                // Ignore close error.
              }
              activeAutonomyRegistry.delete(regKey);
            }

            const schedules = loadSchedules(projectRoot);
            const target = schedules.find((s) => s.id === scheduleId);
            if (!target && !active) {
              return { ok: false, error: `Autonomy schedule not found: ${scheduleId}` };
            }
            if (target) {
              target.status = 'cancelled';
              target.cancelledAt = new Date().toISOString();
              saveSchedules(projectRoot, schedules);
            }
            return {
              ok: true,
              data: {
                action: 'cancel',
                id: scheduleId,
                cancelled: true,
              },
            };
          }

          if (action === 'create_timer') {
            const intervalSec = parsed.data.intervalSec;
            if (intervalSec === undefined || intervalSec < 5 || intervalSec > 86_400) {
              return {
                ok: false,
                error: 'autonomy_schedule "create_timer" requires intervalSec between 5 and 86400.',
              };
            }
            const scheduleId = parsed.data.id ?? `timer_${randomUUID().slice(0, 8)}`;
            const scheduleName = parsed.data.name ?? scheduleId;
            const maxRuns = parsed.data.maxRuns ?? 10;
            const notifyDesktop = parsed.data.notifyDesktop ?? false;

            const regKey = makeScheduleRegistryKey(projectRoot, scheduleId);
            const existingHandle = activeAutonomyRegistry.get(regKey);
            if (existingHandle) {
              existingHandle.dispose();
              activeAutonomyRegistry.delete(regKey);
            }

            const def: AutonomyScheduleDefinition = {
              id: scheduleId,
              name: scheduleName,
              kind: 'timer',
              status: 'active',
              intervalSec,
              maxRuns,
              runCount: 0,
              ...(parsed.data.noteOrCommandHint !== undefined
                ? { noteOrCommandHint: parsed.data.noteOrCommandHint }
                : {}),
              notifyDesktop,
              createdAt: new Date().toISOString(),
            };

            const schedules = loadSchedules(projectRoot).filter((s) => s.id !== scheduleId);
            schedules.push(def);
            saveSchedules(projectRoot, schedules);

            const timerHandle = setIntervalImpl(() => {
              recordReflexFire(scheduleId);
            }, Math.round(intervalSec * 1000));
            if (typeof timerHandle.unref === 'function') {
              timerHandle.unref();
            }

            activeAutonomyRegistry.set(regKey, {
              key: regKey,
              projectRoot,
              scheduleId,
              kind: 'timer',
              dispose: () => {
                clearIntervalImpl(timerHandle);
              },
            });

            return {
              ok: true,
              data: {
                action: 'create_timer',
                schedule: def,
              },
            };
          }

          // action === 'watch_path'
          const rawWatchTarget = parsed.data.watchTargetPath;
          if (!rawWatchTarget) {
            return {
              ok: false,
              error: 'autonomy_schedule "watch_path" requires watchTargetPath.',
            };
          }

          const safeWatchTarget = resolveSafePath(rawWatchTarget, ctx);
          if (!existsSync(safeWatchTarget)) {
            return {
              ok: false,
              error: `watchTargetPath does not exist: ${rawWatchTarget}`,
            };
          }

          const scheduleId = parsed.data.id ?? `watch_${randomUUID().slice(0, 8)}`;
          const scheduleName = parsed.data.name ?? scheduleId;
          const maxRuns = parsed.data.maxRuns ?? 10;
          const notifyDesktop = parsed.data.notifyDesktop ?? false;
          const relWatchTarget = workspaceRel(safeWatchTarget, projectRoot);

          const regKey = makeScheduleRegistryKey(projectRoot, scheduleId);
          const existingHandle = activeAutonomyRegistry.get(regKey);
          if (existingHandle) {
            existingHandle.dispose();
            activeAutonomyRegistry.delete(regKey);
          }

          const def: AutonomyScheduleDefinition = {
            id: scheduleId,
            name: scheduleName,
            kind: 'watch',
            status: 'active',
            watchTargetPath: relWatchTarget,
            maxRuns,
            runCount: 0,
            ...(parsed.data.noteOrCommandHint !== undefined
              ? { noteOrCommandHint: parsed.data.noteOrCommandHint }
              : {}),
            notifyDesktop,
            createdAt: new Date().toISOString(),
          };

          const schedules = loadSchedules(projectRoot).filter((s) => s.id !== scheduleId);
          schedules.push(def);
          saveSchedules(projectRoot, schedules);

          let lastEventFingerprint = '';
          let lastEventMs = 0;

          const watcher: FSWatcher = fsWatch(
            safeWatchTarget,
            { persistent: false },
            (eventType, filename) => {
              const nameStr =
                typeof filename === 'string'
                  ? filename
                  : filename !== null && filename !== undefined
                    ? String(filename)
                    : '';
              const nowMs = Date.now();
              const fp = `${eventType}:${nameStr}`;
              if (fp === lastEventFingerprint && nowMs - lastEventMs < 20) {
                return;
              }
              lastEventFingerprint = fp;
              lastEventMs = nowMs;

              recordReflexFire(scheduleId, {
                fsEventType: eventType,
                ...(nameStr.length > 0 ? { changedFilename: nameStr } : {}),
              });
            },
          );

          watcher.on('error', () => {
            // Prevent unhandled error crashes if watched path is moved/deleted externally.
          });
          if (typeof watcher.unref === 'function') {
            watcher.unref();
          }

          activeAutonomyRegistry.set(regKey, {
            key: regKey,
            projectRoot,
            scheduleId,
            kind: 'watch',
            dispose: () => {
              watcher.close();
            },
          });

          return {
            ok: true,
            data: {
              action: 'watch_path',
              schedule: def,
            },
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    }),

    // =========================================================================
    // 6. memory_semantic_search
    // =========================================================================
    defineTool({
      name: 'memory_semantic_search',
      description:
        'Cross-project long-term semantic memory powered by node:sqlite FTS5 + BM25 (with automatic pure-TS JSONL + BM25 fallback), bilingual Vietnamese/English query expansion, and live auto-indexing of .folderforge/memory/*.md notes.',
      group: 'memory',
      mutates: false,
      risk: 'LOW',
      inputSchema: z.toJSONSchema(memorySemanticSearchInputSchema, { target: 'draft-7' }),
      classifyCall: (args) => {
        const action = typeof args['action'] === 'string' ? args['action'] : 'search';
        if (action === 'remember' || action === 'forget') {
          return {
            name: 'memory_semantic_search',
            group: 'memory',
            risk: 'MEDIUM',
            mutates: true,
            governanceArgs: args,
          };
        }
        return {
          name: 'memory_semantic_search',
          group: 'memory',
          risk: 'LOW',
          mutates: false,
          governanceArgs: args,
        };
      },
      handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
        const parsed = memorySemanticSearchInputSchema.safeParse(args);
        if (!parsed.success) {
          return {
            ok: false,
            error: `Invalid memory_semantic_search input: ${parsed.error.message}`,
          };
        }

        const action = parsed.data.action ?? 'search';
        const projectScope = parsed.data.projectScope ?? 'all';
        const limit = parsed.data.limit ?? 10;
        const currentNormRoot = normalizeProjectKey(ctx.projectRoot);
        const brainDbPath =
          deps.brainDbPath ??
          env['FF_BRAIN_DB_PATH'] ??
          join(homedir(), '.folderforge', 'brain.sqlite');

        try {
          mkdirSync(dirname(brainDbPath), { recursive: true });
          const sqliteMod = await loadNodeSqlite(deps.disableSqlite);

          // -------------------------------------------------------------------
          // Engine Path A: Native `node:sqlite` FTS5 + Metadata Table
          // -------------------------------------------------------------------
          if (sqliteMod !== null) {
            const db = getOrOpenBrainSqliteDb(sqliteMod, brainDbPath);

            if (action === 'remember') {
              const { key, content } = parsed.data;
              if (!key || !content) {
                return {
                  ok: false,
                  error: 'memory_semantic_search "remember" requires both key and content.',
                };
              }
              const tags = parsed.data.tags ?? [];
              const nowIso = new Date().toISOString();
              const sha256 = createHash('sha256')
                .update(`${key}\n${content}\n${tags.join(',')}`, 'utf8')
                .digest('hex');
              const expandedTerms = expandBilingualSemanticTokens(
                `${key} ${content} ${tags.join(' ')}`,
              ).join(' ');

              upsertSqliteRecord(db, {
                docId: `${currentNormRoot}::mem::${key}`,
                key,
                content,
                tags,
                expandedTerms,
                projectRoot: currentNormRoot,
                source: 'remember',
                contentSha256: sha256,
                updatedAt: nowIso,
              });

              return {
                ok: true,
                data: {
                  action: 'remember',
                  engine: 'node:sqlite-fts5',
                  key,
                  tags,
                  projectRoot: currentNormRoot,
                  updatedAt: nowIso,
                },
              };
            }

            if (action === 'forget') {
              const { key } = parsed.data;
              if (!key) {
                return {
                  ok: false,
                  error: 'memory_semantic_search "forget" requires key.',
                };
              }

              const targetRows =
                projectScope === 'current'
                  ? db
                      .prepare(
                        'SELECT doc_id, fts_rowid FROM memory_meta WHERE key = ? AND project_root = ?',
                      )
                      .all(key, currentNormRoot)
                  : db
                      .prepare('SELECT doc_id, fts_rowid FROM memory_meta WHERE key = ?')
                      .all(key);

              for (const row of targetRows) {
                db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(
                  Number(row['fts_rowid'] ?? 0),
                );
                db.prepare('DELETE FROM memory_meta WHERE doc_id = ?').run(
                  String(row['doc_id'] ?? ''),
                );
              }

              return {
                ok: true,
                data: {
                  action: 'forget',
                  engine: 'node:sqlite-fts5',
                  key,
                  projectScope,
                  deletedCount: targetRows.length,
                  removed: targetRows.length > 0,
                },
              };
            }

            // Auto-index <ctx.projectRoot>/.folderforge/memory/*.md before stats/list/search
            syncMarkdownToSqlite(db, ctx.projectRoot);

            if (action === 'stats') {
              const totalRow = db
                .prepare('SELECT COUNT(*) AS cnt FROM memory_meta')
                .get();
              const currentRow = db
                .prepare('SELECT COUNT(*) AS cnt FROM memory_meta WHERE project_root = ?')
                .get(currentNormRoot);
              const projRow = db
                .prepare('SELECT COUNT(DISTINCT project_root) AS cnt FROM memory_meta')
                .get();
              const mdRow = db
                .prepare(
                  "SELECT COUNT(*) AS cnt FROM memory_meta WHERE source = 'markdown_file'",
                )
                .get();

              return {
                ok: true,
                data: {
                  action: 'stats',
                  engine: 'node:sqlite-fts5',
                  dbPath: brainDbPath,
                  totalEntries: Number(totalRow?.['cnt'] ?? 0),
                  currentProjectEntries: Number(currentRow?.['cnt'] ?? 0),
                  distinctProjects: Number(projRow?.['cnt'] ?? 0),
                  markdownIndexedEntries: Number(mdRow?.['cnt'] ?? 0),
                },
              };
            }

            if (action === 'list') {
              const listRows =
                projectScope === 'current'
                  ? db
                      .prepare(
                        `SELECT key, content, tags_json, project_root, source, updated_at
                         FROM memory_meta
                         WHERE project_root = ?
                         ORDER BY updated_at DESC
                         LIMIT ?`,
                      )
                      .all(currentNormRoot, limit)
                  : db
                      .prepare(
                        `SELECT key, content, tags_json, project_root, source, updated_at
                         FROM memory_meta
                         ORDER BY updated_at DESC
                         LIMIT ?`,
                      )
                      .all(limit);

              const items: SemanticSearchHit[] = listRows.map((r) => {
                let parsedTags: string[] = [];
                try {
                  const arr = JSON.parse(String(r['tags_json'] ?? '[]')) as unknown;
                  if (Array.isArray(arr)) {
                    parsedTags = arr.map((item) => String(item));
                  }
                } catch {
                  parsedTags = [];
                }
                const rawSrc = String(r['source'] ?? 'remember');
                const source: 'remember' | 'markdown_file' =
                  rawSrc === 'markdown_file' ? 'markdown_file' : 'remember';
                return {
                  key: String(r['key'] ?? ''),
                  content: String(r['content'] ?? ''),
                  tags: parsedTags,
                  projectRoot: String(r['project_root'] ?? ''),
                  source,
                  updatedAt: String(r['updated_at'] ?? ''),
                  score: 1,
                };
              });

              return {
                ok: true,
                data: {
                  action: 'list',
                  engine: 'node:sqlite-fts5',
                  projectScope,
                  results: items,
                },
              };
            }

            // action === 'search'
            const query = parsed.data.query?.trim() ?? '';
            if (!query) {
              return {
                ok: false,
                error: 'memory_semantic_search "search" requires a non-empty query.',
              };
            }

            const matchExpr = buildSafeFts5MatchExpression(query);
            if (!matchExpr) {
              return {
                ok: true,
                data: {
                  action: 'search',
                  engine: 'node:sqlite-fts5',
                  query,
                  projectScope,
                  results: [] as SemanticSearchHit[],
                },
              };
            }

            const rawRows =
              projectScope === 'current'
                ? db
                    .prepare(
                      `SELECT
                        m.key AS key,
                        m.content AS content,
                        m.tags_json AS tags_json,
                        m.expanded_terms AS expanded_terms,
                        m.project_root AS project_root,
                        m.source AS source,
                        m.updated_at AS updated_at,
                        bm25(memory_fts, 3.0, 2.0, 2.5, 0.2, 0.1) AS fts_rank
                      FROM memory_fts
                      JOIN memory_meta m ON m.fts_rowid = memory_fts.rowid
                      WHERE memory_fts MATCH ? AND m.project_root = ?
                      ORDER BY fts_rank ASC
                      LIMIT ?`,
                    )
                    .all(matchExpr, currentNormRoot, limit * 3)
                : db
                    .prepare(
                      `SELECT
                        m.key AS key,
                        m.content AS content,
                        m.tags_json AS tags_json,
                        m.expanded_terms AS expanded_terms,
                        m.project_root AS project_root,
                        m.source AS source,
                        m.updated_at AS updated_at,
                        bm25(memory_fts, 3.0, 2.0, 2.5, 0.2, 0.1) AS fts_rank
                      FROM memory_fts
                      JOIN memory_meta m ON m.fts_rowid = memory_fts.rowid
                      WHERE memory_fts MATCH ?
                      ORDER BY fts_rank ASC
                      LIMIT ?`,
                    )
                    .all(matchExpr, limit * 3);

            const queryExpandedTokens = expandBilingualSemanticTokens(query);
            const hits: SemanticSearchHit[] = rawRows.map((r) => {
              let parsedTags: string[] = [];
              try {
                const arr = JSON.parse(String(r['tags_json'] ?? '[]')) as unknown;
                if (Array.isArray(arr)) {
                  parsedTags = arr.map((item) => String(item));
                }
              } catch {
                parsedTags = [];
              }

              const ftsScore = Math.abs(Number(r['fts_rank'] ?? 0));
              const keyStr = String(r['key'] ?? '');
              const contentStr = String(r['content'] ?? '');
              const expandedStr = String(r['expanded_terms'] ?? '');
              const lexicalBoost = computeLexicalBm25Boost(
                queryExpandedTokens,
                {
                  key: keyStr,
                  content: contentStr,
                  tags: parsedTags,
                  expandedTerms: expandedStr,
                },
                64,
              );
              const combinedScore = Number((ftsScore * 10 + lexicalBoost).toFixed(4));
              const rawSrc = String(r['source'] ?? 'remember');
              const source: 'remember' | 'markdown_file' =
                rawSrc === 'markdown_file' ? 'markdown_file' : 'remember';

              return {
                key: keyStr,
                content: contentStr,
                tags: parsedTags,
                projectRoot: String(r['project_root'] ?? ''),
                source,
                updatedAt: String(r['updated_at'] ?? ''),
                score: combinedScore,
              };
            });

            hits.sort((a, b) => b.score - a.score);

            return {
              ok: true,
              data: {
                action: 'search',
                engine: 'node:sqlite-fts5',
                query,
                projectScope,
                results: hits.slice(0, limit),
              },
            };
          }

          // -------------------------------------------------------------------
          // Engine Path B: Pure-TypeScript Persistent JSONL + BM25 Fallback
          // -------------------------------------------------------------------
          const fallbackFile = jsonlFallbackPath(brainDbPath);
          const records = loadJsonlBrainRecords(fallbackFile);

          if (action === 'remember') {
            const { key, content } = parsed.data;
            if (!key || !content) {
              return {
                ok: false,
                error: 'memory_semantic_search "remember" requires both key and content.',
              };
            }
            const tags = parsed.data.tags ?? [];
            const nowIso = new Date().toISOString();
            const docId = `${currentNormRoot}::mem::${key}`;
            const sha256 = createHash('sha256')
              .update(`${key}\n${content}\n${tags.join(',')}`, 'utf8')
              .digest('hex');

            records.set(docId, {
              docId,
              key,
              content,
              tags,
              expandedTerms: expandBilingualSemanticTokens(
                `${key} ${content} ${tags.join(' ')}`,
              ).join(' '),
              projectRoot: currentNormRoot,
              source: 'remember',
              contentSha256: sha256,
              updatedAt: nowIso,
            });
            saveJsonlBrainRecords(fallbackFile, records);

            return {
              ok: true,
              data: {
                action: 'remember',
                engine: 'pure-ts-jsonl-bm25',
                key,
                tags,
                projectRoot: currentNormRoot,
                updatedAt: nowIso,
              },
            };
          }

          if (action === 'forget') {
            const { key } = parsed.data;
            if (!key) {
              return {
                ok: false,
                error: 'memory_semantic_search "forget" requires key.',
              };
            }
            let deletedCount = 0;
            for (const [docId, rec] of records.entries()) {
              if (
                rec.key === key &&
                (projectScope === 'all' || rec.projectRoot === currentNormRoot)
              ) {
                records.delete(docId);
                deletedCount += 1;
              }
            }
            if (deletedCount > 0) {
              saveJsonlBrainRecords(fallbackFile, records);
            }

            return {
              ok: true,
              data: {
                action: 'forget',
                engine: 'pure-ts-jsonl-bm25',
                key,
                projectScope,
                deletedCount,
                removed: deletedCount > 0,
              },
            };
          }

          if (syncMarkdownToJsonl(records, ctx.projectRoot)) {
            saveJsonlBrainRecords(fallbackFile, records);
          }

          const allList = [...records.values()];
          if (action === 'stats') {
            const distinctProjects = new Set(allList.map((r) => r.projectRoot)).size;
            return {
              ok: true,
              data: {
                action: 'stats',
                engine: 'pure-ts-jsonl-bm25',
                dbPath: fallbackFile,
                totalEntries: allList.length,
                currentProjectEntries: allList.filter((r) => r.projectRoot === currentNormRoot)
                  .length,
                distinctProjects,
                markdownIndexedEntries: allList.filter((r) => r.source === 'markdown_file').length,
              },
            };
          }

          if (action === 'list') {
            const scopedList =
              projectScope === 'current'
                ? allList.filter((r) => r.projectRoot === currentNormRoot)
                : [...allList];
            scopedList.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
            const items: SemanticSearchHit[] = scopedList.slice(0, limit).map((rec) => ({
              key: rec.key,
              content: rec.content,
              tags: rec.tags,
              projectRoot: rec.projectRoot,
              source: rec.source,
              updatedAt: rec.updatedAt,
              score: 1,
            }));
            return {
              ok: true,
              data: {
                action: 'list',
                engine: 'pure-ts-jsonl-bm25',
                projectScope,
                results: items,
              },
            };
          }

          // action === 'search'
          const query = parsed.data.query?.trim() ?? '';
          if (!query) {
            return {
              ok: false,
              error: 'memory_semantic_search "search" requires a non-empty query.',
            };
          }

          const scopedRecords =
            projectScope === 'current'
              ? allList.filter((r) => r.projectRoot === currentNormRoot)
              : allList;

          const queryTokens = expandBilingualSemanticTokens(query);
          const docFreq = new Map<string, number>();
          let totalTokenCount = 0;

          for (const rec of scopedRecords) {
            const docWords = new Set(
              tokenizeNormalizedWords(
                `${rec.key} ${rec.tags.join(' ')} ${rec.content} ${rec.expandedTerms}`,
              ),
            );
            totalTokenCount += docWords.size;
            for (const qt of queryTokens) {
              if (docWords.has(qt)) {
                docFreq.set(qt, (docFreq.get(qt) ?? 0) + 1);
              }
            }
          }

          const avgDocLen =
            scopedRecords.length > 0 ? totalTokenCount / scopedRecords.length : 32;

          const scoredHits: SemanticSearchHit[] = [];
          for (const rec of scopedRecords) {
            const score = computeLexicalBm25Boost(
              queryTokens,
              rec,
              avgDocLen,
              docFreq,
              scopedRecords.length,
            );
            if (score > 0) {
              scoredHits.push({
                key: rec.key,
                content: rec.content,
                tags: rec.tags,
                projectRoot: rec.projectRoot,
                source: rec.source,
                updatedAt: rec.updatedAt,
                score,
              });
            }
          }

          scoredHits.sort((a, b) => b.score - a.score);

          return {
            ok: true,
            data: {
              action: 'search',
              engine: 'pure-ts-jsonl-bm25',
              query,
              projectScope,
              results: scoredHits.slice(0, limit),
            },
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    }),
  ];
}
