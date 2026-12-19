import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore } from '../../src/artifacts/artifact-store.js';
import type { FolderForgeConfig, ToolContext, ToolDefinition } from '../../src/core/types.js';
import { PathPolicy } from '../../src/policy/path-policy.js';
import { creative2dTools, FROZEN_CREATIVE_2D_TOOLS } from '../../src/tools/creative-2d-tools.js';
import { FROZEN_MEDIA_OFFICE_TOOLS, mediaOfficeTools } from '../../src/tools/media-office-tools.js';

const tempRoots: string[] = [];

function createTempWorkspace(): {
  projectRoot: string;
  artifacts: ArtifactStore;
  ctx: ToolContext;
} {
  const projectRoot = mkdtempSync(join(tmpdir(), 'ff-creative-media-test-'));
  tempRoots.push(projectRoot);
  const pathPolicy = new PathPolicy([projectRoot], ['**/.env', '**/.git/**']);
  const artifacts = new ArtifactStore(projectRoot);
  const ctx: ToolContext = {
    config: {} as FolderForgeConfig,
    projectRoot,
    container: {
      policy: { path: pathPolicy },
      artifacts,
    },
  };
  return { projectRoot, artifacts, ctx };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSolidPng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowBytes = 1 + width * 4;
  const raw = Buffer.alloc(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      raw[px] = rgba[0];
      raw[px + 1] = rgba[1];
      raw[px + 2] = rgba[2];
      raw[px + 3] = rgba[3];
    }
  }
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function getTool(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`Tool not registered: ${name}`);
  return found;
}

describe('Wave 4A — Creative 2D v2 & Media/Office Pipeline (UA-022, G6)', () => {
  it('exports exact frozen contracts and preserves 100% creative_generate_svg v1 output', async () => {
    const { ctx } = createTempWorkspace();
    const cTools = creative2dTools();
    const mTools = mediaOfficeTools();

    expect(cTools.map((t) => ({ name: t.name, mutates: t.mutates, risk: t.risk }))).toEqual(
      FROZEN_CREATIVE_2D_TOOLS,
    );
    expect(mTools.map((t) => ({ name: t.name, mutates: t.mutates, risk: t.risk }))).toEqual(
      FROZEN_MEDIA_OFFICE_TOOLS,
    );

    const legacySvg = await getTool(cTools, 'creative_generate_svg').handler(
      {
        width: 12,
        height: 8,
        shapes: [
          { kind: 'rect', x: 0, y: 2, width: 12, height: 6, fill: '#A1B2c3' },
          { kind: 'circle', cx: 6, cy: 4, r: 4, fill: '#aa00FF' },
        ],
      },
      ctx,
    );
    expect(legacySvg).toEqual({
      ok: true,
      data: {
        svg: [
          '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8" viewBox="0 0 12 8">',
          '  <rect x="0" y="2" width="12" height="6" fill="#a1b2c3"/>',
          '  <circle cx="6" cy="4" r="4" fill="#aa00ff"/>',
          '</svg>',
          '',
        ].join('\n'),
        width: 12,
        height: 8,
        shapeCount: 2,
      },
    });
  });

  it('creates, inspects, reopens & non-destructively revises named SVG elements by id (UA-022)', async () => {
    const { projectRoot, ctx } = createTempWorkspace();
    const tools = creative2dTools();
    const svgDoc = getTool(tools, 'creative_svg_document');
    const svgInspect = getTool(tools, 'creative_svg_inspect');

    const created = await svgDoc.handler(
      {
        path: 'design/banner.svg',
        mode: 'create',
        width: 640,
        height: 360,
        layers: [
          { id: 'bg-layer', name: 'Background' },
          { id: 'fg-layer', name: 'Foreground' },
        ],
        gradients: [
          {
            id: 'skyGrad',
            x1: '0%',
            y1: '0%',
            x2: '100%',
            y2: '100%',
            stops: [
              { offset: '0%', color: '#0f172a' },
              { offset: '100%', color: '#1e40af', opacity: 0.95 },
            ],
          },
        ],
        elements: [
          {
            id: 'backdrop',
            tag: 'rect',
            layer: 'bg-layer',
            x: 0,
            y: 0,
            width: 640,
            height: 360,
            fill: 'url(#skyGrad)',
          },
          {
            id: 'wave-curve',
            tag: 'path',
            layer: 'fg-layer',
            d: 'M 0 280 Q 160 220 320 280 T 640 280',
            fill: 'none',
            stroke: '#38bdf8',
            strokeWidth: 4,
          },
          {
            id: 'badge-ring',
            tag: 'circle',
            layer: 'fg-layer',
            cx: 80,
            cy: 80,
            r: 32,
            fill: '#22c55e',
          },
          {
            id: 'headline',
            tag: 'text',
            layer: 'fg-layer',
            x: 140,
            y: 92,
            text: 'FolderForge v1',
            fontSize: 28,
            fill: '#f8fafc',
          },
        ],
      },
      ctx,
    );
    expect(created.ok).toBe(true);
    expect(created.data).toMatchObject({
      path: 'design/banner.svg',
      width: 640,
      height: 360,
      layerCount: 2,
      gradientCount: 1,
      elementCount: 4,
    });

    // Reopen & revise 'headline' text + color and add a polygon without clobbering siblings
    const revised = await svgDoc.handler(
      {
        path: 'design/banner.svg',
        mode: 'upsert_elements',
        elements: [
          {
            id: 'headline',
            tag: 'text',
            text: 'FolderForge Wave 4A',
            fill: '#fde047',
          },
          {
            id: 'accent-star',
            tag: 'polygon',
            layer: 'fg-layer',
            points: [
              [580, 40],
              [595, 75],
              [565, 75],
            ],
            fill: '#f97316',
          },
        ],
      },
      ctx,
    );
    expect(revised.ok).toBe(true);
    expect(revised.data).toMatchObject({ elementCount: 5 });

    // Remove badge-ring by id
    const removed = await svgDoc.handler(
      {
        path: 'design/banner.svg',
        mode: 'remove_elements',
        removeIds: ['badge-ring'],
      },
      ctx,
    );
    expect(removed.ok).toBe(true);
    expect(removed.data).toMatchObject({ removedCount: 1, elementCount: 4 });

    const inspected = await svgInspect.handler({ path: 'design/banner.svg' }, ctx);
    expect(inspected.ok).toBe(true);
    expect(inspected.data).toMatchObject({
      width: 640,
      height: 360,
      viewBox: '0 0 640 360',
      layers: [
        { id: 'bg-layer', name: 'Background', elementCount: 1 },
        { id: 'fg-layer', name: 'Foreground', elementCount: 3 },
      ],
    });
    const elements = (inspected.data as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements.map((e) => e.id)).toEqual(['backdrop', 'wave-curve', 'headline', 'accent-star']);
    expect(elements.find((e) => e.id === 'headline')).toMatchObject({
      id: 'headline',
      tag: 'text',
      layer: 'fg-layer',
      text: 'FolderForge Wave 4A',
      attributes: expect.objectContaining({ x: '140', y: '92', fill: '#fde047' }),
    });

    const rawDisk = readFileSync(join(projectRoot, 'design/banner.svg'), 'utf8');
    expect(rawDisk).toContain('<linearGradient id="skyGrad"');
    expect(rawDisk).toContain('<g id="fg-layer" data-layer="Foreground">');
  });

  it('strictly rejects <script>, <foreignObject>, on* attributes, and external http(s):/javascript: refs', async () => {
    const { projectRoot, ctx } = createTempWorkspace();
    const tools = creative2dTools();
    const svgDoc = getTool(tools, 'creative_svg_document');
    const svgInspect = getTool(tools, 'creative_svg_inspect');

    const xssPayloads = [
      {
        label: 'script in text',
        args: {
          path: 'bad1.svg',
          mode: 'create',
          elements: [{ id: 't1', tag: 'text', text: '<script>alert(1)</script>' }],
        },
      },
      {
        label: 'foreignObject in text',
        args: {
          path: 'bad2.svg',
          mode: 'create',
          elements: [{ id: 't2', tag: 'text', text: '<foreignObject><body/></foreignObject>' }],
        },
      },
      {
        label: 'onclick handler attribute',
        args: {
          path: 'bad3.svg',
          mode: 'create',
          elements: [
            { id: 'r1', tag: 'rect', width: 10, height: 10, attributes: { onclick: 'evil()' } },
          ],
        },
      },
      {
        label: 'javascript URI in fill',
        args: {
          path: 'bad4.svg',
          mode: 'create',
          elements: [{ id: 'r2', tag: 'rect', width: 10, height: 10, fill: 'javascript:alert(1)' }],
        },
      },
      {
        label: 'external https URL ref',
        args: {
          path: 'bad5.svg',
          mode: 'create',
          elements: [
            {
              id: 'r3',
              tag: 'rect',
              width: 10,
              height: 10,
              fill: 'url(https://attacker.example/leak.svg#p)',
            },
          ],
        },
      },
    ];

    for (const item of xssPayloads) {
      const res = await svgDoc.handler(item.args, ctx);
      expect(res.ok, item.label).toBe(false);
      expect(res.error, item.label).toMatch(/unsafe svg/i);
    }

    // Tampered SVG on disk must also be rejected on inspect/reopen
    mkdirSync(join(projectRoot, 'tampered'), { recursive: true });
    writeFileSync(
      join(projectRoot, 'tampered/evil.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      'utf8',
    );
    const inspectTampered = await svgInspect.handler({ path: 'tampered/evil.svg' }, ctx);
    expect(inspectTampered.ok).toBe(false);
    expect(inspectTampered.error).toMatch(/<script>/i);
  });

  it('exports vector/GIMP assets to PNG (ArtifactStore + inline image) and PDF via execFile backends', async () => {
    const { projectRoot, artifacts, ctx } = createTempWorkspace();
    writeFileSync(
      join(projectRoot, 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect id="r" x="0" y="0" width="32" height="32" fill="#2563eb"/></svg>',
      'utf8',
    );
    writeFileSync(join(projectRoot, 'layered.xcf'), 'gimp xcf v011', 'utf8');

    const observedCommands: Array<{ bin: string; args: readonly string[] }> = [];
    const pngBytes = makeSolidPng(32, 32, [37, 99, 235, 255]);

    const tools = creative2dTools({
      execFile: async (bin, args) => {
        observedCommands.push({ bin, args });
        if (bin === 'inkscape') {
          const outArg = args.find((a) => a.startsWith('--export-filename='));
          const outPath = outArg?.slice('--export-filename='.length) ?? '';
          writeFileSync(outPath, pngBytes);
          return { stdout: '', stderr: '' };
        }
        if (bin === 'gimp') {
          writeFileSync(join(projectRoot, 'from-xcf.pdf'), '%PDF-1.7 mock\n', 'utf8');
          return { stdout: '', stderr: '' };
        }
        throw new Error(`Unexpected binary ${bin}`);
      },
    });

    const exporter = getTool(tools, 'creative_vector_raster_export');
    const pngRes = await exporter.handler(
      {
        inputPath: 'icon.svg',
        outputPath: 'out/icon.png',
        format: 'png',
        width: 32,
        height: 32,
      },
      ctx,
    );
    expect(pngRes.ok).toBe(true);
    expect(observedCommands[0]?.bin).toBe('inkscape');
    expect(observedCommands[0]?.args).toEqual([
      join(projectRoot, 'icon.svg'),
      '--export-type=png',
      `--export-filename=${join(projectRoot, 'out/icon.png')}`,
      '-w',
      '32',
      '-h',
      '32',
    ]);
    const pngData = pngRes.data as { artifact: { id: string; width: number; height: number } };
    expect(artifacts.read(pngData.artifact.id).data.equals(pngBytes)).toBe(true);
    expect(pngRes.content).toEqual([
      { kind: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') },
    ]);

    const xcfPdfRes = await exporter.handler(
      {
        inputPath: 'layered.xcf',
        outputPath: 'from-xcf.pdf',
        format: 'pdf',
      },
      ctx,
    );
    expect(xcfPdfRes.ok).toBe(true);
    expect(observedCommands[1]?.bin).toBe('gimp');
    expect(observedCommands[1]?.args.slice(0, 4)).toEqual(['-i', '-d', '-f', '-b']);
  });

  it('runs media_probe, media_ffmpeg_process (including extract_frame PNG inline preview), and parallel office_document_convert with isolated profiles', async () => {
    const { projectRoot, artifacts, ctx } = createTempWorkspace();
    writeFileSync(join(projectRoot, 'clip.mp4'), 'mock-mp4-bytes', 'utf8');
    const framePng = makeSolidPng(40, 30, [220, 38, 38, 255]);

    const sofficeProfileUris: string[] = [];
    const sofficeProfileDirs: string[] = [];

    const tools = mediaOfficeTools({
      execFile: async (bin, args) => {
        if (bin === 'ffprobe') {
          expect(args.slice(0, 6)).toEqual([
            '-v',
            'quiet',
            '-print_format',
            'json',
            '-show_format',
            '-show_streams',
          ]);
          return {
            stdout: JSON.stringify({
              format: {
                format_name: 'mov,mp4,m4a',
                format_long_name: 'QuickTime / MOV',
                duration: '12.500000',
                size: '1048576',
                bit_rate: '671088',
              },
              streams: [
                {
                  index: 0,
                  codec_type: 'video',
                  codec_name: 'h264',
                  width: 1920,
                  height: 1080,
                  avg_frame_rate: '30000/1001',
                },
                {
                  index: 1,
                  codec_type: 'audio',
                  codec_name: 'aac',
                  sample_rate: '48000',
                  channels: 2,
                },
              ],
            }),
            stderr: '',
          };
        }

        if (bin === 'ffmpeg') {
          expect(args.slice(0, 2)).toEqual(['-nostdin', '-y']);
          const outFile = args[args.length - 1]!;
          mkdirSync(dirname(outFile), { recursive: true });
          if (extname(outFile).toLowerCase() === '.png') {
            writeFileSync(outFile, framePng);
          } else {
            writeFileSync(outFile, `processed:${basename(outFile)}`, 'utf8');
          }
          return { stdout: '', stderr: '' };
        }

        if (bin === 'soffice') {
          expect(args[0]).toBe('--headless');
          const envArg = args.find((a) => a.startsWith('-env:UserInstallation='));
          expect(envArg).toBeDefined();
          const uri = envArg!.slice('-env:UserInstallation='.length);
          expect(uri.startsWith('file://')).toBe(true);
          sofficeProfileUris.push(uri);
          const profilePath = fileURLToPath(uri);
          sofficeProfileDirs.push(dirname(profilePath));
          // Simulate concurrent LibreOffice execution overlap
          await new Promise((r) => setTimeout(r, 15));
          const fmtIdx = args.indexOf('--convert-to');
          const outIdx = args.indexOf('--outdir');
          const targetFmt = args[fmtIdx + 1]!;
          const outDir = args[outIdx + 1]!;
          const inputDoc = args[args.length - 1]!;
          const stem = basename(inputDoc, extname(inputDoc));
          writeFileSync(join(outDir, `${stem}.${targetFmt}`), `converted:${stem}->${targetFmt}`);
          return { stdout: '', stderr: '' };
        }

        throw new Error(`Unexpected binary ${bin}`);
      },
    });

    const probe = await getTool(tools, 'media_probe').handler({ inputPath: 'clip.mp4' }, ctx);
    expect(probe.ok).toBe(true);
    expect(probe.data).toMatchObject({
      inputPath: 'clip.mp4',
      duration: 12.5,
      format: { name: 'mov,mp4,m4a', sizeBytes: 1048576, bitRate: 671088 },
      streams: [
        { index: 0, codecType: 'video', codec: 'h264', width: 1920, height: 1080, fps: 29.97 },
        { index: 1, codecType: 'audio', codec: 'aac', sampleRate: 48000, channels: 2 },
      ],
    });

    const trimRes = await getTool(tools, 'media_ffmpeg_process').handler(
      {
        inputPath: 'clip.mp4',
        outputPath: 'media/trimmed.mp4',
        operation: 'trim',
        startSeconds: 1.5,
        durationSeconds: 4,
      },
      ctx,
    );
    expect(trimRes.ok).toBe(true);
    expect(trimRes.content).toBeUndefined();

    const frameRes = await getTool(tools, 'media_ffmpeg_process').handler(
      {
        inputPath: 'clip.mp4',
        outputPath: 'media/thumb.png',
        operation: 'extract_frame',
        timestampSeconds: 2.0,
        width: 40,
        height: 30,
      },
      ctx,
    );
    expect(frameRes.ok).toBe(true);
    const frameData = frameRes.data as { artifact: { id: string; width: number; height: number } };
    expect(artifacts.read(frameData.artifact.id).data.equals(framePng)).toBe(true);
    expect(frameRes.content).toEqual([
      { kind: 'image', mimeType: 'image/png', data: framePng.toString('base64') },
    ]);

    // 6 parallel LibreOffice conversions — verify zero profile lock collisions & complete temp cleanup!
    const docJobs = [
      { inFile: 'docs/spec-1.docx', outFile: 'pdf/spec-1.pdf', targetFormat: 'pdf' },
      { inFile: 'docs/spec-2.odt', outFile: 'pdf/spec-2.pdf', targetFormat: 'pdf' },
      { inFile: 'docs/sheet-3.xlsx', outFile: 'csv/sheet-3.csv', targetFormat: 'csv' },
      { inFile: 'docs/deck-4.pptx', outFile: 'pdf/deck-4.pdf', targetFormat: 'pdf' },
      { inFile: 'docs/notes-5.md', outFile: 'html/notes-5.html', targetFormat: 'html' },
      { inFile: 'docs/table-6.ods', outFile: 'csv/table-6.csv', targetFormat: 'csv' },
    ] as const;

    for (const job of docJobs) {
      const fullIn = join(projectRoot, job.inFile);
      mkdirSync(dirname(fullIn), { recursive: true });
      writeFileSync(fullIn, `source:${job.inFile}`, 'utf8');
    }

    const converter = getTool(tools, 'office_document_convert');
    const results = await Promise.all(
      docJobs.map((job) =>
        converter.handler(
          {
            inputPath: job.inFile,
            outputPath: job.outFile,
            targetFormat: job.targetFormat,
          },
          ctx,
        ),
      ),
    );

    for (let i = 0; i < docJobs.length; i += 1) {
      const job = docJobs[i]!;
      const res = results[i]!;
      expect(res.ok).toBe(true);
      const outBuf = readFileSync(join(projectRoot, job.outFile));
      expect(res.data).toMatchObject({
        inputPath: job.inFile,
        outputPath: job.outFile,
        targetFormat: job.targetFormat,
        bytes: outBuf.byteLength,
        sha256: createHash('sha256').update(outBuf).digest('hex'),
      });
    }

    expect(sofficeProfileUris).toHaveLength(6);
    expect(new Set(sofficeProfileUris).size).toBe(6);
    for (const uniqueTmpDir of sofficeProfileDirs) {
      expect(existsSync(uniqueTmpDir)).toBe(false);
    }

    // Reject workspace escape on media/office tools
    const escapeConvert = await converter.handler(
      {
        inputPath: 'docs/spec-1.docx',
        outputPath: '../outside.pdf',
        targetFormat: 'pdf',
      },
      ctx,
    );
    expect(escapeConvert.ok).toBe(false);
    expect(escapeConvert.error).toMatch(/outside allowed directories/i);
  });
});
