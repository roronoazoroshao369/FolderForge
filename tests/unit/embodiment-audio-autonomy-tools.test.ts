import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  FolderForgeConfig,
  ToolContentBlock,
  ToolContext,
  ToolDefinition,
} from '../../src/core/types.js';
import {
  disposeAllAutonomySchedules,
  embodimentAudioAutonomyTools,
  FROZEN_EMBODIMENT_AUDIO_AUTONOMY_TOOLS,
  type EmbodimentExecOptions,
  type EmbodimentExecResult,
  type EmbodimentToolsDeps,
} from '../../src/tools/embodiment-audio-autonomy-tools.js';

const tempDirs: string[] = [];

function createMockContext(projectRoot: string): ToolContext {
  return {
    config: {} as FolderForgeConfig,
    projectRoot,
    container: {
      policy: {
        path: {
          resolveSafe: (rawPath: string, root: string): string => {
            if (rawPath.includes('\0')) {
              throw new Error('Unsafe path: NUL byte forbidden');
            }
            const resolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
            const rel = relative(root, resolved);
            if (
              rel === '..' ||
              rel.startsWith(`..${sep}`) ||
              rel.startsWith('../') ||
              isAbsolute(rel)
            ) {
              throw new Error(`Path is outside allowed directories: ${resolved}`);
            }
            return resolved;
          },
        },
      },
    },
  };
}

function createWorkspace(deps?: EmbodimentToolsDeps): {
  projectRoot: string;
  ctx: ToolContext;
  tools: ToolDefinition[];
  getTool: (name: string) => ToolDefinition;
} {
  const projectRoot = mkdtempSync(join(tmpdir(), 'ff-embodiment-test-'));
  tempDirs.push(projectRoot);
  const ctx = createMockContext(projectRoot);
  const tools = embodimentAudioAutonomyTools(deps);
  const getTool = (name: string): ToolDefinition => {
    const found = tools.find((t) => t.name === name);
    if (!found) {
      throw new Error(`Tool not found: ${name}`);
    }
    return found;
  };
  return { projectRoot, ctx, tools, getTool };
}

/**
 * Synthesize a 16-bit PCM mono WAV buffer from time-domain segments
 * (for deterministic RMS / peak dBFS / VAD tests).
 */
function buildTestPcm16Wav(
  sampleRate: number,
  segments: ReadonlyArray<{ durationSec: number; freqHz: number; amplitude: number }>,
): Buffer {
  const totalSamples = segments.reduce(
    (sum, seg) => sum + Math.max(0, Math.round(seg.durationSec * sampleRate)),
    0,
  );
  const pcmData = Buffer.alloc(totalSamples * 2);
  let sampleOffset = 0;
  for (const seg of segments) {
    const count = Math.max(0, Math.round(seg.durationSec * sampleRate));
    for (let i = 0; i < count; i += 1) {
      const sample =
        seg.amplitude > 0 && seg.freqHz > 0
          ? Math.sin((2 * Math.PI * seg.freqHz * i) / sampleRate) * seg.amplitude
          : 0;
      const clamped = Math.max(-1, Math.min(1, sample));
      const int16 = Math.round(clamped * 32767);
      pcmData.writeInt16LE(int16, sampleOffset * 2);
      sampleOffset += 1;
    }
  }

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(36 + pcmData.byteLength, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // audioFormat = 1 (PCM)
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byteRate
  header.writeUInt16LE(2, 32); // blockAlign
  header.writeUInt16LE(16, 34); // bitsPerSample
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(pcmData.byteLength, 40);

  const chunks: Buffer[] = [header, pcmData];
  return Buffer.concat(chunks);
}

afterEach(() => {
  disposeAllAutonomySchedules();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('embodiment-audio-autonomy-tools', () => {
  it('exports exact FROZEN_EMBODIMENT_AUDIO_AUTONOMY_TOOLS metadata, groups, schemas, and classifyCall contracts', () => {
    expect(FROZEN_EMBODIMENT_AUDIO_AUTONOMY_TOOLS).toEqual([
      { name: 'tts_speak', mutates: true, risk: 'LOW' },
      { name: 'audio_listen', mutates: true, risk: 'MEDIUM' },
      { name: 'stt_transcribe', mutates: false, risk: 'LOW' },
      { name: 'os_notify', mutates: true, risk: 'LOW' },
      { name: 'autonomy_schedule', mutates: true, risk: 'MEDIUM' },
      { name: 'memory_semantic_search', mutates: false, risk: 'LOW' },
    ]);

    const { tools, getTool } = createWorkspace();
    expect(tools).toHaveLength(6);
    expect(tools.map((t) => ({ name: t.name, mutates: t.mutates, risk: t.risk }))).toEqual(
      FROZEN_EMBODIMENT_AUDIO_AUTONOMY_TOOLS,
    );

    expect(getTool('tts_speak').group).toBe('sensory');
    expect(getTool('audio_listen').group).toBe('sensory');
    expect(getTool('stt_transcribe').group).toBe('sensory');
    expect(getTool('os_notify').group).toBe('sensory');
    expect(getTool('autonomy_schedule').group).toBe('workflow');
    expect(getTool('memory_semantic_search').group).toBe('memory');

    for (const def of tools) {
      expect(def.inputSchema['type']).toBe('object');
      expect(def.inputSchema['additionalProperties']).toBe(false);
    }

    // Dynamic classifyCall checks:
    const audioListenClassify = getTool('audio_listen').classifyCall;
    expect(audioListenClassify).toBeDefined();
    if (audioListenClassify) {
      expect(audioListenClassify({ action: 'list_devices' })).toMatchObject({
        name: 'audio_listen',
        mutates: false,
        risk: 'LOW',
      });
      expect(audioListenClassify({ action: 'record', durationSec: 3 })).toMatchObject({
        name: 'audio_listen',
        mutates: true,
        risk: 'MEDIUM',
      });
      expect(audioListenClassify({})).toMatchObject({
        name: 'audio_listen',
        mutates: true,
        risk: 'MEDIUM',
      });
    }

    const scheduleClassify = getTool('autonomy_schedule').classifyCall;
    expect(scheduleClassify).toBeDefined();
    if (scheduleClassify) {
      expect(scheduleClassify({ action: 'list' })).toMatchObject({
        name: 'autonomy_schedule',
        mutates: false,
        risk: 'LOW',
      });
      expect(scheduleClassify({ action: 'poll_events' })).toMatchObject({
        name: 'autonomy_schedule',
        mutates: false,
        risk: 'LOW',
      });
      expect(scheduleClassify({ action: 'create_timer', intervalSec: 10 })).toMatchObject({
        name: 'autonomy_schedule',
        mutates: true,
        risk: 'MEDIUM',
      });
      expect(scheduleClassify({ action: 'cancel', id: 'abc' })).toMatchObject({
        name: 'autonomy_schedule',
        mutates: true,
        risk: 'MEDIUM',
      });
    }

    const memoryClassify = getTool('memory_semantic_search').classifyCall;
    expect(memoryClassify).toBeDefined();
    if (memoryClassify) {
      const rememberArgs = { action: 'remember', key: 'k1', content: 'v1' };
      expect(memoryClassify(rememberArgs)).toEqual({
        name: 'memory_semantic_search',
        group: 'memory',
        risk: 'MEDIUM',
        mutates: true,
        governanceArgs: rememberArgs,
      });
      const forgetArgs = { action: 'forget', key: 'k1' };
      expect(memoryClassify(forgetArgs)).toEqual({
        name: 'memory_semantic_search',
        group: 'memory',
        risk: 'MEDIUM',
        mutates: true,
        governanceArgs: forgetArgs,
      });
      expect(memoryClassify({ action: 'search', query: 'hello' })).toMatchObject({
        name: 'memory_semantic_search',
        group: 'memory',
        risk: 'LOW',
        mutates: false,
      });
      expect(memoryClassify({ action: 'stats' })).toMatchObject({
        name: 'memory_semantic_search',
        group: 'memory',
        risk: 'LOW',
        mutates: false,
      });
    }
  });

  describe('1. tts_speak', () => {
    it('falls back seamlessly to pure-TS cadence WAV synthesis with valid RIFF/WAVE header and AudioContent block when no OS TTS binary is installed', async () => {
      const { projectRoot, ctx, getTool } = createWorkspace({
        platform: 'linux',
        execFile: async (bin): Promise<EmbodimentExecResult> => {
          const err = new Error(`spawn ${bin} ENOENT`) as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        },
      });

      const tts = getTool('tts_speak');
      const res = await tts.handler(
        {
          text: 'Xin chào FolderForge! Embodiment voice synthesis is active.',
          rate: 1.2,
          outputPath: 'audio/greeting.wav',
          speakAloud: true,
          attachAudioBlock: true,
        },
        ctx,
      );

      expect(res.ok).toBe(true);
      const data = res.data as {
        engine: string;
        outputPath: string;
        sampleRate: number;
        durationSec: number;
        bytes: number;
        peakDb: number;
      };
      expect(data.engine).toBe('pure-ts-cadence-fallback');
      expect(data.outputPath).toBe('audio/greeting.wav');
      expect(data.sampleRate).toBe(22050);
      expect(data.durationSec).toBeGreaterThan(0.2);
      expect(data.peakDb).toBeGreaterThan(-25);

      const diskWav = readFileSync(join(projectRoot, 'audio/greeting.wav'));
      expect(diskWav.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(diskWav.subarray(8, 12).toString('ascii')).toBe('WAVE');
      expect(diskWav.subarray(12, 16).toString('ascii')).toBe('fmt ');
      expect(diskWav.readUInt16LE(20)).toBe(1); // PCM
      expect(diskWav.readUInt16LE(22)).toBe(1); // mono
      expect(diskWav.readUInt32LE(24)).toBe(22050);
      expect(diskWav.readUInt16LE(34)).toBe(16);

      expect(res.content).toBeDefined();
      const rawBlock = (res.content ?? [])[0] as unknown as
        | { kind: string; mimeType: string; data: string }
        | undefined;
      expect(rawBlock).toBeDefined();
      if (rawBlock) {
        expect(rawBlock.kind).toBe('audio');
        expect(rawBlock.mimeType).toBe('audio/wav');
        const decoded = Buffer.from(rawBlock.data, 'base64');
        expect(decoded.equals(diskWav)).toBe(true);
      }
    });

    it('dispatches native win32 System.Speech.Synthesis when running on win32', async () => {
      const observedCalls: Array<{ bin: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> =
        [];
      const mockWav = buildTestPcm16Wav(22050, [{ durationSec: 0.25, freqHz: 440, amplitude: 0.5 }]);

      const { ctx, getTool } = createWorkspace({
        platform: 'win32',
        execFile: async (
          bin: string,
          args: readonly string[],
          opts?: EmbodimentExecOptions,
        ): Promise<EmbodimentExecResult> => {
          observedCalls.push({ bin, args, ...(opts?.env ? { env: opts.env } : {}) });
          const wavTarget = opts?.env?.['FF_TTS_WAV'];
          if (wavTarget) {
            mkdirSync(dirname(wavTarget), { recursive: true });
            writeFileSync(wavTarget, mockWav);
          }
          return { stdout: '', stderr: '' };
        },
      });

      const res = await getTool('tts_speak').handler(
        {
          text: 'Hello Windows Speech',
          voice: 'Microsoft Zira Desktop',
          rate: 1.5,
          outputPath: 'out/win-voice.wav',
          speakAloud: false,
          attachAudioBlock: true,
        },
        ctx,
      );

      expect(res.ok).toBe(true);
      expect((res.data as { engine: string }).engine).toBe('win32-system-speech');
      expect(observedCalls.length).toBeGreaterThanOrEqual(1);
      expect(observedCalls[0]?.bin.toLowerCase()).toContain('powershell');
    });
  });

  describe('2. audio_listen', () => {
    it('discovers audio devices via ffmpeg list_devices and records WAV computing duration, peak dBFS, RMS speechDetected, and AudioContent', async () => {
      const recordedWav = buildTestPcm16Wav(16000, [
        { durationSec: 0.2, freqHz: 0, amplitude: 0 },
        { durationSec: 0.6, freqHz: 320, amplitude: 0.45 },
        { durationSec: 0.2, freqHz: 0, amplitude: 0 },
      ]);

      const ffmpegInvocations: Array<readonly string[]> = [];

      const { projectRoot, ctx, getTool } = createWorkspace({
        platform: 'win32',
        execFile: async (bin: string, args: readonly string[]): Promise<EmbodimentExecResult> => {
          if (bin === 'ffmpeg') {
            ffmpegInvocations.push(args);
            if (args.includes('-list_devices')) {
              const err = new Error('Immediate exit requested') as NodeJS.ErrnoException & {
                stdout?: string;
                stderr?: string;
              };
              err.stdout = '';
              err.stderr = [
                '[dshow @ 000001] DirectShow audio devices',
                '[dshow @ 000001]  "Microphone Array (Realtek Audio)" (audio)',
                '[dshow @ 000001]     Alternative name "@device_cm_1"',
                '[dshow @ 000001]  "Stereo Mix (Loopback)" (audio)',
              ].join('\n');
              throw err;
            }
            const outFile = args[args.length - 1];
            if (outFile !== undefined) {
              mkdirSync(dirname(outFile), { recursive: true });
              writeFileSync(outFile, recordedWav);
            }
            return { stdout: '', stderr: '' };
          }
          throw new Error(`Unexpected binary: ${bin}`);
        },
      });

      const listenTool = getTool('audio_listen');

      // 1. list_devices
      const listRes = await listenTool.handler({ action: 'list_devices' }, ctx);
      expect(listRes.ok).toBe(true);
      const listData = listRes.data as {
        devices: Array<{ name: string; kind: string; backend: string }>;
      };
      expect(listData.devices).toHaveLength(2);
      expect(listData.devices[0]?.name).toBe('Microphone Array (Realtek Audio)');
      expect(listData.devices[1]?.name).toBe('Stereo Mix (Loopback)');

      // 2. record
      const recRes = await listenTool.handler(
        {
          action: 'record',
          durationSec: 1,
          deviceName: 'Microphone Array (Realtek Audio)',
          sampleRate: 16000,
        },
        ctx,
      );
      expect(recRes.ok).toBe(true);
      const recData = recRes.data as {
        outputPath: string;
        durationSec: number;
        sampleRate: number;
        peakDb: number;
        rmsDb: number;
        speechDetected: boolean;
      };
      expect(recData.outputPath).toMatch(/^\.folderforge\/audio\/listen-\d+\.wav$/);
      expect(existsSync(join(projectRoot, recData.outputPath))).toBe(true);
      expect(recData.durationSec).toBeCloseTo(1.0, 1);
      expect(recData.sampleRate).toBe(16000);
      expect(recData.peakDb).toBeGreaterThan(-10);
      expect(recData.rmsDb).toBeGreaterThan(-20);
      expect(recData.speechDetected).toBe(true);

      const audioBlock = (recRes.content as ToolContentBlock[] | undefined)?.[0] as unknown as
        | { kind: string; mimeType: string; data: string }
        | undefined;
      expect(audioBlock?.kind).toBe('audio');
      expect(audioBlock?.mimeType).toBe('audio/wav');
    });
  });

  describe('3. stt_transcribe', () => {
    it('detects exact active speech segments via Pure-TS WAV VAD fallback when no ASR CLI is available', async () => {
      const { projectRoot, ctx, getTool } = createWorkspace({
        platform: 'linux',
        execFile: async (bin): Promise<EmbodimentExecResult> => {
          const err = new Error(`spawn ${bin} ENOENT`) as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        },
      });

      // 0.0..0.3s silence | 0.3..0.8s speech tone | 0.8..1.2s silence | 1.2..1.6s speech tone | 1.6..1.9s silence
      const testWav = buildTestPcm16Wav(16000, [
        { durationSec: 0.3, freqHz: 0, amplitude: 0 },
        { durationSec: 0.5, freqHz: 300, amplitude: 0.6 },
        { durationSec: 0.4, freqHz: 0, amplitude: 0 },
        { durationSec: 0.4, freqHz: 420, amplitude: 0.5 },
        { durationSec: 0.3, freqHz: 0, amplitude: 0 },
      ]);
      mkdirSync(join(projectRoot, 'samples'), { recursive: true });
      writeFileSync(join(projectRoot, 'samples/utterance.wav'), testWav);

      const stt = getTool('stt_transcribe');
      const res = await stt.handler({ audioPath: 'samples/utterance.wav', language: 'vi' }, ctx);
      expect(res.ok).toBe(true);

      const data = res.data as {
        transcriptionAvailable: boolean;
        durationSec: number;
        sampleRate: number;
        channels: number;
        rmsDb: number;
        activeSpeechSegments: Array<{ startSec: number; endSec: number; peakDb: number }>;
        setupInstructions: string;
      };
      expect(data.transcriptionAvailable).toBe(false);
      expect(data.sampleRate).toBe(16000);
      expect(data.channels).toBe(1);
      expect(data.durationSec).toBeCloseTo(1.9, 1);
      expect(data.activeSpeechSegments).toHaveLength(2);

      const seg1 = data.activeSpeechSegments[0];
      const seg2 = data.activeSpeechSegments[1];
      expect(seg1).toBeDefined();
      expect(seg2).toBeDefined();
      if (seg1 && seg2) {
        expect(seg1.startSec).toBeGreaterThanOrEqual(0.25);
        expect(seg1.startSec).toBeLessThanOrEqual(0.36);
        expect(seg1.endSec).toBeGreaterThanOrEqual(0.76);
        expect(seg1.endSec).toBeLessThanOrEqual(0.86);
        expect(seg1.peakDb).toBeGreaterThan(-8);

        expect(seg2.startSec).toBeGreaterThanOrEqual(1.15);
        expect(seg2.startSec).toBeLessThanOrEqual(1.26);
        expect(seg2.endSec).toBeGreaterThanOrEqual(1.55);
        expect(seg2.endSec).toBeLessThanOrEqual(1.66);
      }
      expect(data.setupInstructions.length).toBeGreaterThan(15);
    });

    it('transcribes offline via Tier 1 whisper-cli when available on PATH', async () => {
      const { projectRoot, ctx, getTool } = createWorkspace({
        execFile: async (bin: string, args: readonly string[]): Promise<EmbodimentExecResult> => {
          if (bin === 'whisper-cli') {
            expect(args).toContain('-l');
            expect(args).toContain('vi');
            return {
              stdout: '[00:00.000 --> 00:01.200]  Xin chào thế giới từ Whisper CLI! \n',
              stderr: '',
            };
          }
          throw new Error(`Unexpected binary ${bin}`);
        },
      });

      const wav = buildTestPcm16Wav(16000, [{ durationSec: 0.5, freqHz: 350, amplitude: 0.4 }]);
      writeFileSync(join(projectRoot, 'voice.wav'), wav);

      const res = await getTool('stt_transcribe').handler(
        { audioPath: 'voice.wav', language: 'vi', model: 'ggml-base.bin' },
        ctx,
      );
      expect(res.ok).toBe(true);
      const data = res.data as {
        transcriptionAvailable: boolean;
        tier: number;
        engine: string;
        text: string;
      };
      expect(data.transcriptionAvailable).toBe(true);
      expect(data.tier).toBe(1);
      expect(data.engine).toBe('whisper-cli');
      expect(data.text).toBe('Xin chào thế giới từ Whisper CLI!');
    });
  });

  describe('4. os_notify', () => {
    it('persists notifications to .folderforge/notifications.json (bounded to 200, mode 0o600), dispatches OS notification, and validates HTTPS webhooks', async () => {
      const dispatchedCmds: Array<{ bin: string; args: readonly string[] }> = [];
      const webhookPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];

      const { projectRoot, ctx, getTool } = createWorkspace({
        platform: 'darwin',
        execFile: async (bin: string, args: readonly string[]): Promise<EmbodimentExecResult> => {
          dispatchedCmds.push({ bin, args });
          return { stdout: '', stderr: '' };
        },
        fetchFn: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = typeof input === 'string' ? input : input.toString();
          const rawBody = typeof init?.body === 'string' ? init.body : '{}';
          webhookPayloads.push({
            url,
            body: JSON.parse(rawBody) as Record<string, unknown>,
          });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      });

      const notify = getTool('os_notify');

      // Pre-seed 205 items to verify 200-item bounded ring buffer
      const notifPath = join(projectRoot, '.folderforge', 'notifications.json');
      mkdirSync(dirname(notifPath), { recursive: true });
      const seed = Array.from({ length: 205 }, (_, idx) => ({
        id: `seed-${idx}`,
        title: `Old ${idx}`,
        message: 'msg',
        urgency: 'low',
        sound: false,
        createdAt: '2026-01-01T00:00:00.000Z',
      }));
      writeFileSync(notifPath, JSON.stringify(seed), 'utf8');

      // Reject insecure http:// webhookUrl
      const badWebhook = await notify.handler(
        {
          title: 'Build Alert',
          message: 'Test',
          webhookUrl: 'http://insecure.example.test/hook',
        },
        ctx,
      );
      expect(badWebhook.ok).toBe(false);
      expect(badWebhook.error).toMatch(/https:\/\//i);

      // Valid OS notification + HTTPS webhook
      const res = await notify.handler(
        {
          title: 'Deploy Ready',
          message: 'All 6 embodiment tools passed verification.',
          urgency: 'critical',
          sound: true,
          webhookUrl: 'https://hooks.example.test/webhook/123',
        },
        ctx,
      );
      expect(res.ok).toBe(true);
      expect(dispatchedCmds[0]?.bin).toBe('osascript');
      expect(webhookPayloads).toHaveLength(1);
      expect(webhookPayloads[0]?.url).toBe('https://hooks.example.test/webhook/123');
      expect(String(webhookPayloads[0]?.body['content'] ?? '')).toContain('Deploy Ready');

      const stored = JSON.parse(readFileSync(notifPath, 'utf8')) as Array<{
        title: string;
        urgency: string;
      }>;
      expect(stored).toHaveLength(200);
      expect(stored[stored.length - 1]?.title).toBe('Deploy Ready');
      expect(stored[stored.length - 1]?.urgency).toBe('critical');

      if (process.platform !== 'win32') {
        const mode = statSync(notifPath).mode & 0o777;
        expect(mode).toBe(0o600);
      }

      // Verify classifyCall elevates risk to HIGH when webhookUrl is present (Security Mandate 4a)
      expect(notify.classifyCall?.({ title: 'Local', message: 'ok' })?.risk).toBe('LOW');
      expect(
        notify.classifyCall?.({
          title: 'External',
          message: 'exfil check',
          webhookUrl: 'https://hooks.example.test/webhook/123',
        })?.risk,
      ).toBe('HIGH');

      // Verify private/loopback and DNS-rebound webhookUrls are blocked by SSRF guard
      const { ctx: ssrfCtx, getTool: getSsrfTool } = createWorkspace({
        platform: 'linux',
        execFile: async (): Promise<EmbodimentExecResult> => ({ stdout: '', stderr: '' }),
        fetchFn: (async () => new Response('{}', { status: 200 })) as typeof fetch,
        dnsLookupFn: async (hostname: string) =>
          hostname === 'rebind-hook.attacker.test'
            ? [{ address: '10.0.0.5', family: 4 }]
            : [{ address: '93.184.216.34', family: 4 }],
      });
      const ssrfNotify = getSsrfTool('os_notify');
      const loopbackHook = await ssrfNotify.handler(
        { title: 'Alert', message: 'Test', webhookUrl: 'https://127.0.0.1/hook' },
        ssrfCtx,
      );
      expect(loopbackHook.ok).toBe(false);
      expect(loopbackHook.error).toMatch(/SSRF guard/i);

      const reboundHook = await ssrfNotify.handler(
        { title: 'Alert', message: 'Test', webhookUrl: 'https://rebind-hook.attacker.test/hook' },
        ssrfCtx,
      );
      expect(reboundHook.ok).toBe(false);
      expect(reboundHook.error).toMatch(/DNS resolution.*10\.0\.0\.5/i);
    });
  });

  describe('5. autonomy_schedule', () => {
    it('supports create_timer, watch_path firing on real file write, list, poll_events, cancel, and disposeAllAutonomySchedules()', async () => {
      const { projectRoot, ctx, getTool } = createWorkspace({
        platform: 'linux',
        execFile: async (): Promise<EmbodimentExecResult> => ({ stdout: '', stderr: '' }),
      });

      const sched = getTool('autonomy_schedule');

      // Prepare watched directory and target file
      const watchDir = join(projectRoot, 'watched');
      mkdirSync(watchDir, { recursive: true });
      const watchedFile = join(watchDir, 'inbox.txt');
      writeFileSync(watchedFile, 'initial\n', 'utf8');

      // 1. create_timer (unref'd so it never blocks Node exit)
      const timerRes = await sched.handler(
        {
          action: 'create_timer',
          id: 'heartbeat-1',
          name: 'Biological Heartbeat',
          intervalSec: 5,
          maxRuns: 3,
          noteOrCommandHint: 'Check pending PR reviews',
          notifyDesktop: false,
        },
        ctx,
      );
      expect(timerRes.ok).toBe(true);

      // 2. watch_path on watched directory
      const watchRes = await sched.handler(
        {
          action: 'watch_path',
          id: 'watch-inbox',
          name: 'Inbox File Reflex',
          watchTargetPath: 'watched',
          maxRuns: 5,
          noteOrCommandHint: 'New drop in watched/ directory',
          notifyDesktop: false,
        },
        ctx,
      );
      expect(watchRes.ok).toBe(true);

      // 3. list schedules
      const listRes = await sched.handler({ action: 'list' }, ctx);
      expect(listRes.ok).toBe(true);
      const listData = listRes.data as {
        schedules: Array<{ id: string; status: string; activeInMemory: boolean }>;
      };
      expect(listData.schedules).toHaveLength(2);
      expect(listData.schedules.every((s) => s.status === 'active' && s.activeInMemory)).toBe(true);

      // Trigger fs.watch by writing a file inside watched/
      await new Promise((r) => setTimeout(r, 40));
      writeFileSync(join(watchDir, 'signal.json'), '{"hello":"world"}\n', 'utf8');

      // Wait briefly for OS fs.watch callback to fire and persist event
      let polledEvents: Array<{ scheduleId: string; kind: string; noteOrCommandHint?: string }> =
        [];
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await new Promise((r) => setTimeout(r, 40));
        const pollRes = await sched.handler({ action: 'poll_events' }, ctx);
        expect(pollRes.ok).toBe(true);
        polledEvents = (
          pollRes.data as {
            events: Array<{ scheduleId: string; kind: string; noteOrCommandHint?: string }>;
          }
        ).events;
        if (polledEvents.some((e) => e.scheduleId === 'watch-inbox')) {
          break;
        }
      }

      expect(polledEvents.some((e) => e.scheduleId === 'watch-inbox' && e.kind === 'watch')).toBe(
        true,
      );
      expect(existsSync(join(projectRoot, '.folderforge', 'autonomy-schedules.json'))).toBe(true);
      expect(existsSync(join(projectRoot, '.folderforge', 'autonomy-events.json'))).toBe(true);

      // 4. cancel watch-inbox
      const cancelRes = await sched.handler({ action: 'cancel', id: 'watch-inbox' }, ctx);
      expect(cancelRes.ok).toBe(true);
      expect((cancelRes.data as { cancelled: boolean }).cancelled).toBe(true);

      // 5. disposeAllAutonomySchedules cleans remaining heartbeat-1 timer
      const disposedCount = disposeAllAutonomySchedules();
      expect(disposedCount).toBe(1);
    });
  });

  describe('6. memory_semantic_search', () => {
    it('executes remember -> cross-project FTS5 search (node:sqlite) -> bilingual Vi/En auto-indexing of .folderforge/memory/*.md -> forget -> stats', async () => {
      const brainDir = mkdtempSync(join(tmpdir(), 'ff-brain-sqlite-'));
      tempDirs.push(brainDir);
      const brainDbPath = join(brainDir, 'brain.sqlite');

      const wsAlpha = createWorkspace({ brainDbPath });
      const wsBeta = createWorkspace({ brainDbPath });

      const memAlpha = wsAlpha.getTool('memory_semantic_search');
      const memBeta = wsBeta.getTool('memory_semantic_search');

      // 1. Remember in Project Alpha
      const rem1 = await memAlpha.handler(
        {
          action: 'remember',
          key: 'oauth-gemini-redirect',
          content:
            'Always allowlist vertexaisearch.cloud.google.com/oauth-redirect with offline_access refresh tokens.',
          tags: ['oauth', 'gemini', 'security'],
        },
        wsAlpha.ctx,
      );
      expect(rem1.ok).toBe(true);
      expect((rem1.data as { engine: string }).engine).toBe('node:sqlite-fts5');

      // 2. Write a Vietnamese markdown note in Project Beta's .folderforge/memory/*.md
      const betaMemDir = join(wsBeta.projectRoot, '.folderforge', 'memory');
      mkdirSync(betaMemDir, { recursive: true });
      writeFileSync(
        join(betaMemDir, 'kien-truc-xac-thuc.md'),
        '# Kiến trúc bảo mật\nHệ thống xác thực người dùng và cơ sở dữ liệu bộ nhớ đệm cho ứng dụng.',
        'utf8',
      );

      // 3. Cross-project search from Project Beta finding Project Alpha's memory!
      const crossSearch = await memBeta.handler(
        {
          action: 'search',
          query: 'gemini oauth refresh token',
          projectScope: 'all',
          limit: 5,
        },
        wsBeta.ctx,
      );
      expect(crossSearch.ok).toBe(true);
      const crossHits = (
        crossSearch.data as {
          results: Array<{ key: string; projectRoot: string; score: number }>;
        }
      ).results;
      expect(crossHits.some((h) => h.key === 'oauth-gemini-redirect')).toBe(true);

      // 4. Current-project search from Project Beta excludes Project Alpha's memory,
      //    AND recalls the auto-indexed Vietnamese .md note using an ENGLISH semantic query!
      const bilingualSearch = await memBeta.handler(
        {
          action: 'search',
          query: 'user authentication database cache',
          projectScope: 'current',
          limit: 5,
        },
        wsBeta.ctx,
      );
      expect(bilingualSearch.ok).toBe(true);
      const biHits = (
        bilingualSearch.data as {
          results: Array<{ key: string; content: string; source: string }>;
        }
      ).results;
      expect(biHits.some((h) => h.key === 'oauth-gemini-redirect')).toBe(false);
      expect(biHits.some((h) => h.key === 'kien-truc-xac-thuc')).toBe(true);

      // 5. Stats check
      const statsBeforeForget = await memBeta.handler({ action: 'stats' }, wsBeta.ctx);
      expect(statsBeforeForget.ok).toBe(true);
      const statsData = statsBeforeForget.data as {
        engine: string;
        totalEntries: number;
        distinctProjects: number;
        markdownIndexedEntries: number;
      };
      expect(statsData.engine).toBe('node:sqlite-fts5');
      expect(statsData.totalEntries).toBeGreaterThanOrEqual(2);
      expect(statsData.distinctProjects).toBe(2);
      expect(statsData.markdownIndexedEntries).toBeGreaterThanOrEqual(1);

      // 6. Forget Project Alpha's key
      const forgetRes = await memAlpha.handler(
        {
          action: 'forget',
          key: 'oauth-gemini-redirect',
          projectScope: 'current',
        },
        wsAlpha.ctx,
      );
      expect(forgetRes.ok).toBe(true);
      expect((forgetRes.data as { removed: boolean; deletedCount: number }).removed).toBe(true);

      const afterForgetSearch = await memBeta.handler(
        {
          action: 'search',
          query: 'gemini oauth refresh token',
          projectScope: 'all',
        },
        wsBeta.ctx,
      );
      const remainingHits = (
        afterForgetSearch.data as { results: Array<{ key: string }> }
      ).results;
      expect(remainingHits.some((h) => h.key === 'oauth-gemini-redirect')).toBe(false);
    });

    it('falls back seamlessly to pure-TS persistent JSONL + BM25 engine when node:sqlite is disabled or unavailable', async () => {
      const brainDir = mkdtempSync(join(tmpdir(), 'ff-brain-jsonl-'));
      tempDirs.push(brainDir);
      const brainDbPath = join(brainDir, 'brain.sqlite');

      const ws = createWorkspace({ brainDbPath, disableSqlite: true });
      const mem = ws.getTool('memory_semantic_search');

      const rem = await mem.handler(
        {
          action: 'remember',
          key: 'voice-synth-fallback',
          content: 'Pure TypeScript formant cadence speech synthesis outputs 22050Hz WAV.',
          tags: ['audio', 'tts'],
        },
        ws.ctx,
      );
      expect(rem.ok).toBe(true);
      expect((rem.data as { engine: string }).engine).toBe('pure-ts-jsonl-bm25');

      // Search in Vietnamese for the English entry!
      const searchRes = await mem.handler(
        {
          action: 'search',
          query: 'âm thanh giọng nói',
          projectScope: 'all',
        },
        ws.ctx,
      );
      expect(searchRes.ok).toBe(true);
      const hits = (searchRes.data as { results: Array<{ key: string }> }).results;
      expect(hits.some((h) => h.key === 'voice-synth-fallback')).toBe(true);
    });

    it('auto-prunes deleted .folderforge/memory/*.md notes on subsequent search/stats', async () => {
      const brainDir = mkdtempSync(join(tmpdir(), 'ff-brain-prune-'));
      tempDirs.push(brainDir);
      const brainDbPath = join(brainDir, 'brain.sqlite');

      const ws = createWorkspace({ brainDbPath });
      const mem = ws.getTool('memory_semantic_search');
      const memFolder = join(ws.projectRoot, '.folderforge', 'memory');
      mkdirSync(memFolder, { recursive: true });
      const noteFile = join(memFolder, 'ephemeral-plan.md');
      writeFileSync(noteFile, 'Unique quartz-falcon-99 deployment architecture note', 'utf8');

      const firstSearch = await mem.handler(
        { action: 'search', query: 'quartz falcon', projectScope: 'current' },
        ws.ctx,
      );
      expect(
        ((firstSearch.data as { results: Array<{ key: string }> }).results ?? []).some(
          (r) => r.key === 'ephemeral-plan',
        ),
      ).toBe(true);

      // Remove markdown file and re-query
      rmSync(noteFile, { force: true });
      const secondSearch = await mem.handler(
        { action: 'search', query: 'quartz falcon', projectScope: 'current' },
        ws.ctx,
      );
      expect((secondSearch.data as { results: Array<{ key: string }> }).results).toHaveLength(0);
    });
  });

  describe('7. Cross-Platform Dispatch & Timer Reflex Edge Cases', () => {
    it('supports darwin say+ffmpeg and linux espeak-ng in tts_speak, plus linux pulse->alsa fallback in audio_listen', async () => {
      const mockWav = buildTestPcm16Wav(22050, [{ durationSec: 0.3, freqHz: 440, amplitude: 0.4 }]);

      // macOS say + ffmpeg
      const darwinWs = createWorkspace({
        platform: 'darwin',
        execFile: async (bin: string, args: readonly string[]): Promise<EmbodimentExecResult> => {
          if (bin === 'say') {
            const oIdx = args.indexOf('-o');
            if (oIdx >= 0 && args[oIdx + 1]) {
              writeFileSync(args[oIdx + 1] ?? '', 'FORM-AIFF-MOCK', 'utf8');
            }
            return { stdout: '', stderr: '' };
          }
          if (bin === 'ffmpeg') {
            const target = args[args.length - 1];
            if (target) writeFileSync(target, mockWav);
            return { stdout: '', stderr: '' };
          }
          throw new Error(`Unexpected darwin binary: ${bin}`);
        },
      });
      const darwinRes = await darwinWs.getTool('tts_speak').handler(
        { text: 'Hello macOS', outputPath: 'mac.wav', speakAloud: false },
        darwinWs.ctx,
      );
      expect(darwinRes.ok).toBe(true);
      expect((darwinRes.data as { engine: string }).engine).toBe('darwin-say');

      // Linux pulse -> alsa fallback in audio_listen
      const linuxListenCalls: string[] = [];
      const linuxWs = createWorkspace({
        platform: 'linux',
        execFile: async (bin: string, args: readonly string[]): Promise<EmbodimentExecResult> => {
          if (bin === 'ffmpeg') {
            const fmtIdx = args.indexOf('-f');
            const fmt = fmtIdx >= 0 ? (args[fmtIdx + 1] ?? '') : '';
            linuxListenCalls.push(fmt);
            if (fmt === 'pulse') {
              throw new Error('PulseAudio server connection failure');
            }
            const out = args[args.length - 1];
            if (out) {
              mkdirSync(dirname(out), { recursive: true });
              writeFileSync(out, mockWav);
            }
            return { stdout: '', stderr: '' };
          }
          throw new Error(`Unexpected linux binary: ${bin}`);
        },
      });
      const linuxListenRes = await linuxWs.getTool('audio_listen').handler(
        { action: 'record', durationSec: 1, outputPath: 'alsa-cap.wav' },
        linuxWs.ctx,
      );
      expect(linuxListenRes.ok).toBe(true);
      expect(linuxListenCalls).toEqual(['pulse', 'alsa']);
      expect((linuxListenRes.data as { backend: string }).backend).toBe('alsa');
    });

    it('supports win32 Tier 3 System.Speech.Recognition in stt_transcribe and rejects workspace path escapes', async () => {
      const { projectRoot, ctx, getTool } = createWorkspace({
        platform: 'win32',
        execFile: async (bin: string): Promise<EmbodimentExecResult> => {
          if (bin === 'whisper-cli' || bin === 'whisper' || bin === 'python') {
            const err = new Error('ENOENT') as NodeJS.ErrnoException;
            err.code = 'ENOENT';
            throw err;
          }
          if (bin.toLowerCase().includes('powershell')) {
            return {
              stdout: JSON.stringify({ ok: true, text: 'Recognized via Windows SAPI engine' }),
              stderr: '',
            };
          }
          throw new Error(`Unexpected binary: ${bin}`);
        },
      });

      const wav = buildTestPcm16Wav(16000, [{ durationSec: 0.4, freqHz: 300, amplitude: 0.5 }]);
      writeFileSync(join(projectRoot, 'sapi.wav'), wav);

      const stt = getTool('stt_transcribe');
      const winRes = await stt.handler({ audioPath: 'sapi.wav', language: 'en-US' }, ctx);
      expect(winRes.ok).toBe(true);
      expect(winRes.data).toMatchObject({
        transcriptionAvailable: true,
        tier: 3,
        engine: 'win32-system-speech-recognition',
        text: 'Recognized via Windows SAPI engine',
      });

      const escapeRes = await stt.handler({ audioPath: '../escape.wav' }, ctx);
      expect(escapeRes.ok).toBe(false);
    });

    it('fires create_timer callbacks deterministically, calls .unref(), dispatches notifyDesktop, and auto-completes at maxRuns', async () => {
      let capturedCallback: (() => void) | undefined;
      let capturedIntervalMs = 0;
      let unrefCalled = false;
      let clearCalled = false;
      const notifyCalls: string[] = [];

      const { projectRoot, ctx, getTool } = createWorkspace({
        platform: 'linux',
        execFile: async (bin: string): Promise<EmbodimentExecResult> => {
          notifyCalls.push(bin);
          return { stdout: '', stderr: '' };
        },
        setIntervalFn: ((cb: () => void, ms: number) => {
          capturedCallback = cb;
          capturedIntervalMs = ms;
          return {
            unref: () => {
              unrefCalled = true;
            },
          } as unknown as ReturnType<typeof setInterval>;
        }) as EmbodimentToolsDeps['setIntervalFn'],
        clearIntervalFn: (() => {
          clearCalled = true;
        }) as EmbodimentToolsDeps['clearIntervalFn'],
      });

      const sched = getTool('autonomy_schedule');
      const created = await sched.handler(
        {
          action: 'create_timer',
          id: 'auto-stop-timer',
          name: 'Sprint Standup Ping',
          intervalSec: 15,
          maxRuns: 2,
          noteOrCommandHint: 'Summarize workspace git status',
          notifyDesktop: true,
        },
        ctx,
      );
      expect(created.ok).toBe(true);
      expect(capturedIntervalMs).toBe(15_000);
      expect(unrefCalled).toBe(true);

      // Fire run #1 and run #2
      capturedCallback?.();
      capturedCallback?.();
      await new Promise((r) => setTimeout(r, 20));

      expect(clearCalled).toBe(true);
      expect(notifyCalls).toContain('notify-send');

      const poll = await sched.handler({ action: 'poll_events', id: 'auto-stop-timer' }, ctx);
      expect(poll.ok).toBe(true);
      const pollData = poll.data as {
        events: Array<{ runNumber: number; noteOrCommandHint?: string }>;
        newEventCount: number;
      };
      expect(pollData.events).toHaveLength(2);
      expect(pollData.newEventCount).toBe(2);
      expect(pollData.events[0]?.noteOrCommandHint).toBe('Summarize workspace git status');

      const listed = await sched.handler({ action: 'list' }, ctx);
      const schedules = (
        listed.data as { schedules: Array<{ id: string; status: string; activeInMemory: boolean }> }
      ).schedules;
      expect(schedules[0]).toMatchObject({
        id: 'auto-stop-timer',
        status: 'completed',
        activeInMemory: false,
      });

      expect(existsSync(join(projectRoot, '.folderforge', 'notifications.json'))).toBe(true);
    });
  });
});

