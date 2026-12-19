import { execFile as nodeExecFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { defineTool } from './registry.js';
import type { FrozenTool } from './schema-lock.js';
import type { ToolContentBlock, ToolContext, ToolDefinition } from '../core/types.js';

export const FROZEN_MEDIA_OFFICE_TOOLS: readonly FrozenTool[] = [
  { name: 'media_probe', mutates: false, risk: 'LOW' },
  { name: 'media_ffmpeg_process', mutates: true, risk: 'MEDIUM' },
  { name: 'office_document_convert', mutates: true, risk: 'MEDIUM' },
] as const;

export interface MediaOfficeExecResult {
  stdout: string;
  stderr: string;
}

export interface MediaOfficeExecOptions {
  timeout: number;
  maxBuffer: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export type MediaOfficeExecFileFn = (
  file: string,
  args: readonly string[],
  options: MediaOfficeExecOptions,
) => Promise<MediaOfficeExecResult>;

export interface MediaOfficeToolsDeps {
  execFile?: MediaOfficeExecFileFn;
  ffprobeBin?: string;
  ffmpegBin?: string;
  sofficeBin?: string;
  env?: NodeJS.ProcessEnv;
  tmpRoot?: string;
}

const DEFAULT_MEDIA_TIMEOUT_MS = 60_000;
const MAX_MEDIA_TIMEOUT_MS = 300_000;

const ALLOWED_OFFICE_INPUT_EXTS = new Set([
  '.docx',
  '.xlsx',
  '.pptx',
  '.odt',
  '.ods',
  '.html',
  '.md',
  '.csv',
  '.pdf',
]);

function defaultMediaOfficeExecFile(
  file: string,
  args: readonly string[],
  options: MediaOfficeExecOptions,
): Promise<MediaOfficeExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    nodeExecFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.env ? { env: options.env } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const enriched = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
          enriched.stdout = typeof stdout === 'string' ? stdout : String(stdout ?? '');
          enriched.stderr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
          rejectPromise(enriched);
          return;
        }
        resolvePromise({
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
        });
      },
    );
  });
}

function workspaceRel(absPath: string, projectRoot: string): string {
  return relative(projectRoot, absPath).split(sep).join('/');
}

function parseFrameRate(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Number(raw.toFixed(4));
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const ratioMatch = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(trimmed);
  if (ratioMatch) {
    const num = Number(ratioMatch[1]);
    const den = Number(ratioMatch[2]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return Number((num / den).toFixed(4));
    }
    return undefined;
  }
  const direct = Number(trimmed);
  return Number.isFinite(direct) && direct > 0 ? Number(direct.toFixed(4)) : undefined;
}

function parseOptionalNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function formatBinaryMissingError(code: string, binary: string, label: string): Error {
  return new Error(`${code}: ${label} binary ("${binary}") was not found on PATH.`);
}

const mediaProbeInputSchema = z.strictObject({
  inputPath: z.string().min(1).max(1024),
  timeoutMs: z.int().min(1).max(MAX_MEDIA_TIMEOUT_MS).optional(),
});

const mediaFfmpegInputSchema = z.strictObject({
  inputPath: z.string().min(1).max(1024),
  outputPath: z.string().min(1).max(1024),
  operation: z.enum(['transcode', 'trim', 'resize', 'extract_audio', 'extract_frame']),
  videoCodec: z.enum(['libx264', 'libx265', 'libvpx-vp9', 'copy']).optional(),
  audioCodec: z.enum(['aac', 'libmp3lame', 'libopus', 'pcm_s16le', 'copy']).optional(),
  crf: z.int().min(0).max(51).optional(),
  startSeconds: z.number().min(0).max(86_400).optional(),
  durationSeconds: z.number().positive().max(86_400).optional(),
  timestampSeconds: z.number().min(0).max(86_400).optional(),
  width: z.int().min(1).max(4096).optional(),
  height: z.int().min(1).max(4096).optional(),
  timeoutMs: z.int().min(1).max(MAX_MEDIA_TIMEOUT_MS).optional(),
});

const officeConvertInputSchema = z.strictObject({
  inputPath: z.string().min(1).max(1024),
  outputPath: z.string().min(1).max(1024),
  targetFormat: z.enum(['pdf', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'html', 'csv', 'txt', 'png']),
  timeoutMs: z.int().min(1).max(MAX_MEDIA_TIMEOUT_MS).optional(),
});

function buildFfmpegArgs(
  data: z.infer<typeof mediaFfmpegInputSchema>,
  safeInputPath: string,
  safeOutputPath: string,
): string[] {
  switch (data.operation) {
    case 'transcode': {
      return [
        '-nostdin',
        '-y',
        '-i',
        safeInputPath,
        ...(data.videoCodec !== undefined ? ['-c:v', data.videoCodec] : []),
        ...(data.crf !== undefined ? ['-crf', String(data.crf)] : []),
        ...(data.audioCodec !== undefined ? ['-c:a', data.audioCodec] : []),
        safeOutputPath,
      ];
    }
    case 'trim': {
      const start = data.startSeconds ?? 0;
      if (data.durationSeconds === undefined) {
        throw new Error('media_ffmpeg_process "trim" requires durationSeconds > 0.');
      }
      return [
        '-nostdin',
        '-y',
        '-ss',
        String(start),
        '-i',
        safeInputPath,
        '-t',
        String(data.durationSeconds),
        safeOutputPath,
      ];
    }
    case 'resize': {
      if (data.width === undefined || data.height === undefined) {
        throw new Error('media_ffmpeg_process "resize" requires integer width and height.');
      }
      return [
        '-nostdin',
        '-y',
        '-i',
        safeInputPath,
        '-vf',
        `scale=${data.width}:${data.height}`,
        safeOutputPath,
      ];
    }
    case 'extract_audio': {
      return [
        '-nostdin',
        '-y',
        '-i',
        safeInputPath,
        '-vn',
        ...(data.audioCodec !== undefined ? ['-acodec', data.audioCodec] : []),
        safeOutputPath,
      ];
    }
    case 'extract_frame': {
      const ts = data.timestampSeconds ?? data.startSeconds ?? 0;
      const scaleFilter =
        data.width !== undefined && data.height !== undefined
          ? ['-vf', `scale=${data.width}:${data.height}`]
          : [];
      return [
        '-nostdin',
        '-y',
        '-ss',
        String(ts),
        '-i',
        safeInputPath,
        '-frames:v',
        '1',
        ...scaleFilter,
        safeOutputPath,
      ];
    }
  }
}

export function mediaOfficeTools(deps: MediaOfficeToolsDeps = {}): ToolDefinition[] {
  const execFileFn = deps.execFile ?? defaultMediaOfficeExecFile;
  const env = deps.env ?? process.env;
  const ffprobeBin = (deps.ffprobeBin ?? env.FFPROBE_BIN ?? 'ffprobe').trim() || 'ffprobe';
  const ffmpegBin = (deps.ffmpegBin ?? env.FFMPEG_BIN ?? 'ffmpeg').trim() || 'ffmpeg';
  const sofficeBin = (deps.sofficeBin ?? env.SOFFICE_BIN ?? 'soffice').trim() || 'soffice';
  const tmpRoot = deps.tmpRoot ?? tmpdir();

  return [
    defineTool({
      name: 'media_probe',
      description:
        'Inspect a workspace audio/video/image file via ffprobe and return format metadata, duration, and stream details (codec, dimensions, fps, sampleRate, channels).',
      group: 'creative',
      mutates: false,
      risk: 'LOW',
      inputSchema: z.toJSONSchema(mediaProbeInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = mediaProbeInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid media_probe input: ${parsed.error.message}` };
        }
        try {
          const safeInputPath = ctx.container.policy.path.resolveSafe(
            parsed.data.inputPath,
            ctx.projectRoot,
          );
          if (!existsSync(safeInputPath) || !statSync(safeInputPath).isFile()) {
            return { ok: false, error: `Media file does not exist: ${parsed.data.inputPath}` };
          }
          const timeout = parsed.data.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS;
          let stdout = '';
          try {
            const res = await execFileFn(
              ffprobeBin,
              [
                '-v',
                'quiet',
                '-print_format',
                'json',
                '-show_format',
                '-show_streams',
                safeInputPath,
              ],
              {
                timeout,
                maxBuffer: 8 * 1024 * 1024,
                ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                env,
              },
            );
            stdout = res.stdout;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              throw formatBinaryMissingError('FFPROBE_UNAVAILABLE', ffprobeBin, 'ffprobe');
            }
            throw error;
          }

          const rawProbe = JSON.parse(stdout) as {
            format?: Record<string, unknown>;
            streams?: Array<Record<string, unknown>>;
          };
          const fmt = rawProbe.format ?? {};
          const rawStreams = Array.isArray(rawProbe.streams) ? rawProbe.streams : [];

          const streams = rawStreams.map((s, index) => {
            const fps = parseFrameRate(s.avg_frame_rate) ?? parseFrameRate(s.r_frame_rate);
            const width = parseOptionalNumber(s.width);
            const height = parseOptionalNumber(s.height);
            const sampleRate = parseOptionalNumber(s.sample_rate);
            const channels = parseOptionalNumber(s.channels);
            return {
              index: typeof s.index === 'number' ? s.index : index,
              codecType: String(s.codec_type ?? 'unknown'),
              codec: String(s.codec_name ?? 'unknown'),
              ...(width !== undefined ? { width: Math.trunc(width) } : {}),
              ...(height !== undefined ? { height: Math.trunc(height) } : {}),
              ...(fps !== undefined ? { fps } : {}),
              ...(sampleRate !== undefined ? { sampleRate: Math.trunc(sampleRate) } : {}),
              ...(channels !== undefined ? { channels: Math.trunc(channels) } : {}),
            };
          });

          const formatDuration = parseOptionalNumber(fmt.duration);
          const streamDurations = rawStreams
            .map((s) => parseOptionalNumber(s.duration))
            .filter((d): d is number => d !== undefined);
          const duration =
            formatDuration ?? (streamDurations.length > 0 ? Math.max(...streamDurations) : 0);
          const sizeBytes = parseOptionalNumber(fmt.size) ?? statSync(safeInputPath).size;
          const bitRate = parseOptionalNumber(fmt.bit_rate);

          return {
            ok: true,
            data: {
              inputPath: workspaceRel(safeInputPath, ctx.projectRoot),
              duration,
              format: {
                name: String(fmt.format_name ?? 'unknown'),
                ...(typeof fmt.format_long_name === 'string'
                  ? { longName: fmt.format_long_name }
                  : {}),
                sizeBytes: Math.trunc(sizeBytes),
                ...(bitRate !== undefined ? { bitRate: Math.trunc(bitRate) } : {}),
              },
              streams,
            },
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    defineTool({
      name: 'media_ffmpeg_process',
      description:
        'Execute safe, structured media operations (transcode, trim, resize, extract_audio, extract_frame) via ffmpeg without shell interpolation. Ingests extracted PNG frames into ArtifactStore with an inline image/png block.',
      group: 'creative',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(mediaFfmpegInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = mediaFfmpegInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid media_ffmpeg_process input: ${parsed.error.message}` };
        }
        try {
          const safeInputPath = ctx.container.policy.path.resolveSafe(
            parsed.data.inputPath,
            ctx.projectRoot,
          );
          const safeOutputPath = ctx.container.policy.path.resolveSafe(
            parsed.data.outputPath,
            ctx.projectRoot,
          );
          if (safeInputPath === safeOutputPath) {
            return { ok: false, error: 'inputPath and outputPath must be distinct files.' };
          }
          if (!existsSync(safeInputPath) || !statSync(safeInputPath).isFile()) {
            return { ok: false, error: `Input media file does not exist: ${parsed.data.inputPath}` };
          }

          const ffmpegArgs = buildFfmpegArgs(parsed.data, safeInputPath, safeOutputPath);
          mkdirSync(dirname(safeOutputPath), { recursive: true });
          const timeout = parsed.data.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS;
          try {
            await execFileFn(ffmpegBin, ffmpegArgs, {
              timeout,
              maxBuffer: 16 * 1024 * 1024,
              ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
              env,
            });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              throw formatBinaryMissingError('FFMPEG_UNAVAILABLE', ffmpegBin, 'ffmpeg');
            }
            throw error;
          }

          if (!existsSync(safeOutputPath)) {
            return { ok: false, error: `ffmpeg did not create output file: ${parsed.data.outputPath}` };
          }
          const outBuf = readFileSync(safeOutputPath);
          if (outBuf.byteLength < 1) {
            return { ok: false, error: `ffmpeg produced an empty output file: ${parsed.data.outputPath}` };
          }

          const sha256 = createHash('sha256').update(outBuf).digest('hex');
          const relOut = workspaceRel(safeOutputPath, ctx.projectRoot);
          const isPngFrame =
            parsed.data.operation === 'extract_frame' &&
            extname(safeOutputPath).toLowerCase() === '.png';

          if (isPngFrame) {
            const artifact = ctx.container.artifacts.put(outBuf, 'image/png', {
              sourceTool: 'media_ffmpeg_process',
              label: relOut,
              requireValidPng: true,
            });
            const content: ToolContentBlock[] = [
              {
                kind: 'image',
                mimeType: 'image/png',
                data: outBuf.toString('base64'),
              },
            ];
            return {
              ok: true,
              data: {
                operation: parsed.data.operation,
                inputPath: workspaceRel(safeInputPath, ctx.projectRoot),
                outputPath: relOut,
                bytes: outBuf.byteLength,
                sha256,
                artifact,
              },
              content,
            };
          }

          return {
            ok: true,
            data: {
              operation: parsed.data.operation,
              inputPath: workspaceRel(safeInputPath, ctx.projectRoot),
              outputPath: relOut,
              bytes: outBuf.byteLength,
              sha256,
            },
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    defineTool({
      name: 'office_document_convert',
      description:
        'Convert workspace documents (.docx, .xlsx, .pptx, .odt, .ods, .html, .md, .csv, .pdf) via headless LibreOffice with per-call isolated UserInstallation profiles so unlimited conversions run concurrently without lock collisions.',
      group: 'creative',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(officeConvertInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = officeConvertInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid office_document_convert input: ${parsed.error.message}` };
        }
        try {
          const { inputPath, outputPath, targetFormat } = parsed.data;
          const inExt = extname(inputPath).toLowerCase();
          if (!ALLOWED_OFFICE_INPUT_EXTS.has(inExt)) {
            return {
              ok: false,
              error: `Unsupported input document extension "${inExt}": expected one of ${[...ALLOWED_OFFICE_INPUT_EXTS].join(', ')}.`,
            };
          }
          const outExt = extname(outputPath).toLowerCase();
          if (outExt !== `.${targetFormat}`) {
            return {
              ok: false,
              error: `outputPath "${outputPath}" must match targetFormat ".${targetFormat}".`,
            };
          }

          const safeInputPath = ctx.container.policy.path.resolveSafe(inputPath, ctx.projectRoot);
          const safeOutputPath = ctx.container.policy.path.resolveSafe(outputPath, ctx.projectRoot);
          if (safeInputPath === safeOutputPath) {
            return { ok: false, error: 'inputPath and outputPath must be distinct files.' };
          }
          if (!existsSync(safeInputPath) || !statSync(safeInputPath).isFile()) {
            return { ok: false, error: `Input document does not exist: ${inputPath}` };
          }

          const uniqueTmpDir = mkdtempSync(join(tmpRoot, `ff-soffice-${randomUUID().slice(0, 8)}-`));
          const profileDir = join(uniqueTmpDir, 'profile');
          const tmpOutDir = join(uniqueTmpDir, 'out');
          const xdgConfigDir = join(uniqueTmpDir, 'xdg-config');
          const xdgCacheDir = join(uniqueTmpDir, 'xdg-cache');
          mkdirSync(tmpOutDir, { recursive: true, mode: 0o700 });
          mkdirSync(xdgConfigDir, { recursive: true, mode: 0o700 });
          mkdirSync(xdgCacheDir, { recursive: true, mode: 0o700 });

          const userInstallUri = pathToFileURL(profileDir).href;
          const timeout = parsed.data.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS;
          const isolatedEnv: NodeJS.ProcessEnv = {
            ...env,
            HOME: uniqueTmpDir,
            XDG_CONFIG_HOME: xdgConfigDir,
            XDG_CACHE_HOME: xdgCacheDir,
          };

          try {
            let lastSofficeErr: unknown;
            for (let attempt = 0; attempt < 2; attempt += 1) {
              const attemptProfileUri =
                attempt === 0
                  ? userInstallUri
                  : pathToFileURL(join(uniqueTmpDir, `profile-retry-${attempt}`)).href;
              try {
                await execFileFn(
                  sofficeBin,
                  [
                    '--headless',
                    '--norestore',
                    `-env:UserInstallation=${attemptProfileUri}`,
                    '--convert-to',
                    targetFormat,
                    '--outdir',
                    tmpOutDir,
                    safeInputPath,
                  ],
                  {
                    timeout,
                    maxBuffer: 16 * 1024 * 1024,
                    ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
                    env: isolatedEnv,
                  },
                );
                lastSofficeErr = undefined;
                break;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                  throw formatBinaryMissingError('LIBREOFFICE_UNAVAILABLE', sofficeBin, 'LibreOffice (soffice)');
                }
                lastSofficeErr = error;
                const msg = error instanceof Error ? error.message : String(error);
                if (
                  attempt === 0 &&
                  !ctx.control?.signal?.aborted &&
                  /WrappedTargetRuntimeException|Unspecified Application Error/i.test(msg)
                ) {
                  await new Promise((r) => setTimeout(r, 150 + Math.floor(Math.random() * 150)));
                  continue;
                }
                throw error;
              }
            }
            if (lastSofficeErr !== undefined) throw lastSofficeErr;

            const stem = basename(safeInputPath, extname(safeInputPath));
            const expectedCandidate = join(tmpOutDir, `${stem}.${targetFormat}`);
            let producedPath: string | undefined;
            if (existsSync(expectedCandidate)) {
              producedPath = expectedCandidate;
            } else {
              const fallback = readdirSync(tmpOutDir).find(
                (entry) => extname(entry).toLowerCase() === `.${targetFormat}`,
              );
              if (fallback !== undefined) {
                producedPath = join(tmpOutDir, fallback);
              }
            }

            if (producedPath === undefined || !existsSync(producedPath)) {
              return {
                ok: false,
                error: `LibreOffice conversion completed without producing a .${targetFormat} output file.`,
              };
            }

            mkdirSync(dirname(safeOutputPath), { recursive: true });
            const atomicDestTmp = `${safeOutputPath}.tmp-${process.pid}-${randomUUID()}`;
            try {
              copyFileSync(producedPath, atomicDestTmp);
              renameSync(atomicDestTmp, safeOutputPath);
            } finally {
              if (existsSync(atomicDestTmp)) {
                rmSync(atomicDestTmp, { force: true });
              }
            }

            const outBytes = readFileSync(safeOutputPath);
            if (outBytes.byteLength < 1) {
              return { ok: false, error: `Converted .${targetFormat} output file is empty.` };
            }
            const sha256 = createHash('sha256').update(outBytes).digest('hex');

            return {
              ok: true,
              data: {
                inputPath: workspaceRel(safeInputPath, ctx.projectRoot),
                outputPath: workspaceRel(safeOutputPath, ctx.projectRoot),
                targetFormat,
                bytes: outBytes.byteLength,
                sha256,
              },
            };
          } finally {
            rmSync(uniqueTmpDir, { recursive: true, force: true });
          }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),
  ];
}
