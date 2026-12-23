import { execFile as nodeExecFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateRawSync, inflateRawSync, inflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { z } from 'zod';
import { defineTool } from './registry.js';
import type { FrozenTool } from './schema-lock.js';
import type { ToolContentBlock, ToolContext, ToolDefinition, ToolResult } from '../core/types.js';

export const FROZEN_SENSORY_VISION_WEB_OFFICE_TOOLS: readonly FrozenTool[] = [
  { name: 'vision_ocr', mutates: false, risk: 'LOW' },
  { name: 'web_search', mutates: false, risk: 'LOW' },
  { name: 'web_fetch_clean', mutates: false, risk: 'LOW' },
  { name: 'pdf_read_deep', mutates: false, risk: 'LOW' },
  { name: 'office_workbook_pro', mutates: true, risk: 'MEDIUM' },
] as const;

export interface SensoryExecOptions {
  timeout: number;
  maxBuffer: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface SensoryExecResult {
  stdout: string;
  stderr: string;
}

export type SensoryExecFileFn = (
  file: string,
  args: readonly string[],
  options: SensoryExecOptions,
) => Promise<SensoryExecResult>;

export type SensoryFetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export type DnsLookupFn = (
  hostname: string,
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export interface SensoryVisionWebOfficeDeps {
  execFile?: SensoryExecFileFn;
  fetchFn?: SensoryFetchFn;
  dnsLookupFn?: DnsLookupFn;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  tesseractBin?: string;
  powershellBin?: string;
  pdftotextBin?: string;
  pythonBin?: string;
}

export interface OcrBoundingBox {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
  confidence: number;
}

export interface OcrTargetMatch extends OcrBoundingBox {
  score: number;
}

export interface PngVisualRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
  contrastScore: number;
  area: number;
}

export interface WebSearchResultItem {
  rank: number;
  title: string;
  url: string;
  snippet: string;
}

export interface ExtractedWebLink {
  text: string;
  url: string;
}

export interface PdfExtractedPage {
  pageNumber: number;
  text: string;
}

export type XlsxCellInput =
  | string
  | number
  | boolean
  | null
  | { formula: string; value?: number | string };

export type XlsxCellValue = string | number | boolean | null;

export interface XlsxFormulaEntry {
  cell: string;
  row: number;
  column: number;
  formula: string;
  expression: string;
  value?: XlsxCellValue;
}

export interface XlsxSheetReadResult {
  name: string;
  rowCount: number;
  rows: XlsxCellValue[][];
  formulas: XlsxFormulaEntry[];
}

export type DocxBlockInput =
  | { type: 'heading'; level?: 1 | 2 | 3; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'table'; headers?: string[]; rows: string[][] };

export interface DocxReadTable {
  headers?: string[];
  rows: string[][];
  rowCount: number;
  columnCount: number;
}

export interface DocxReadResult {
  text: string;
  paragraphs: string[];
  headings: Array<{ level: number; text: string }>;
  tables: DocxReadTable[];
}

const DEFAULT_OCR_TIMEOUT_MS = 20_000;
const MAX_OCR_TIMEOUT_MS = 120_000;
const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 12_000;
const DEFAULT_WEB_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_PDF_TIMEOUT_MS = 30_000;
const MAX_FETCH_BYTES = 2 * 1024 * 1024; // 2 MB cap
const MAX_ZIP_UNCOMPRESSED_BYTES = 128 * 1024 * 1024; // 128 MB Zip-bomb guard
const MAX_REDIRECT_HOPS = 5;

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function defaultSensoryExecFile(
  file: string,
  args: readonly string[],
  options: SensoryExecOptions,
): Promise<SensoryExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    nodeExecFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const enriched = error as NodeJS.ErrnoException & {
            stdout?: string;
            stderr?: string;
          };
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

function failResult(message: string): ToolResult {
  return { ok: false, error: message };
}

function workspaceRel(absPath: string, projectRoot: string): string {
  const rel = relative(projectRoot, absPath).split(sep).join('/').replaceAll('\\', '/');
  return rel === '' ? '.' : rel;
}

function isReadonlyPolicy(ctx: ToolContext): boolean {
  const cfg = ctx.config as
    | { policy?: { defaultMode?: string; mode?: string } }
    | undefined;
  return cfg?.policy?.defaultMode === 'readonly' || cfg?.policy?.mode === 'readonly';
}

function resolveWorkspacePath(rawPath: string, ctx: ToolContext, isWrite: boolean): string {
  if (rawPath.trim().length === 0) {
    throw new Error('Path must be a non-empty string.');
  }
  if (rawPath.includes('\0')) {
    throw new Error('Invalid path: NUL bytes are forbidden.');
  }
  if (isWrite && isReadonlyPolicy(ctx)) {
    throw new Error('Operation denied: workspace policy mode is readonly.');
  }

  const containerPolicy = (
    ctx.container as
      | {
          policy?: {
            path?: {
              resolveSafe?: (inputPath: string, root: string) => string;
              assertAllowed?: (absPath: string, write: boolean) => void;
            };
          };
        }
      | undefined
  )?.policy?.path;

  if (containerPolicy && typeof containerPolicy.resolveSafe === 'function') {
    const safe = containerPolicy.resolveSafe(rawPath, ctx.projectRoot);
    if (typeof containerPolicy.assertAllowed === 'function') {
      containerPolicy.assertAllowed(safe, isWrite);
    }
    return safe;
  }

  const absPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(ctx.projectRoot, rawPath);
  const rel = relative(ctx.projectRoot, absPath);
  if (
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  ) {
    throw new Error(`Path escapes workspace root: ${rawPath}`);
  }
  if (containerPolicy && typeof containerPolicy.assertAllowed === 'function') {
    containerPolicy.assertAllowed(absPath, isWrite);
  }
  return absPath;
}

function writeFileAtomic(absPath: string, payload: Buffer): void {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmpPath, payload, { mode: 0o644 });
    renameSync(tmpPath, absPath);
  } finally {
    if (existsSync(tmpPath)) {
      rmSync(tmpPath, { force: true });
    }
  }
}

function buildTimeoutSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timerSignal = AbortSignal.timeout(timeoutMs);
  if (externalSignal !== undefined && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timerSignal, externalSignal]);
  }
  return timerSignal;
}

// ============================================================================
// 1. VISION OCR + UI GROUNDING HELPERS (Tesseract + WinRT + Pure-TS PNG Grid)
// ============================================================================

export function normalizeDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

interface IndexedOcrLine {
  box: OcrBoundingBox;
  words: OcrBoundingBox[];
}

export function parseTesseractTsv(tsvText: string): {
  text: string;
  words: OcrBoundingBox[];
  lines: OcrBoundingBox[];
  indexedLines: IndexedOcrLine[];
} {
  const rawLines = tsvText.replace(/\r\n/g, '\n').split('\n');
  const words: OcrBoundingBox[] = [];
  const lineGroups = new Map<string, OcrBoundingBox[]>();
  const lineOrder: string[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i];
    if (rawLine === undefined || rawLine.trim().length === 0) continue;
    const cols = rawLine.split('\t');
    if (cols.length < 12) continue;
    if (cols[0] === 'level') continue;

    const level = Number.parseInt(cols[0] ?? '', 10);
    if (level !== 5) continue;

    const pageNum = cols[1] ?? '1';
    const blockNum = cols[2] ?? '0';
    const parNum = cols[3] ?? '0';
    const lineNum = cols[4] ?? '0';
    const left = Number.parseInt(cols[6] ?? '0', 10);
    const top = Number.parseInt(cols[7] ?? '0', 10);
    const width = Number.parseInt(cols[8] ?? '0', 10);
    const height = Number.parseInt(cols[9] ?? '0', 10);
    const rawConf = Number.parseFloat(cols[10] ?? '0');
    const tokenText = cols.slice(11).join('\t').trim();

    if (tokenText.length === 0) continue;
    if (!Number.isFinite(left) || !Number.isFinite(top) || width <= 0 || height <= 0) {
      continue;
    }

    const confidence = Number.isFinite(rawConf) && rawConf >= 0 ? Number(rawConf.toFixed(2)) : 0;
    const wordBox: OcrBoundingBox = {
      text: tokenText,
      x: left,
      y: top,
      width,
      height,
      centerX: Math.round(left + width / 2),
      centerY: Math.round(top + height / 2),
      confidence,
    };
    words.push(wordBox);

    const groupKey = `${pageNum}:${blockNum}:${parNum}:${lineNum}`;
    let bucket = lineGroups.get(groupKey);
    if (bucket === undefined) {
      bucket = [];
      lineGroups.set(groupKey, bucket);
      lineOrder.push(groupKey);
    }
    bucket.push(wordBox);
  }

  const lines: OcrBoundingBox[] = [];
  const indexedLines: IndexedOcrLine[] = [];

  for (const key of lineOrder) {
    const group = lineGroups.get(key);
    if (group === undefined || group.length === 0) continue;
    const merged = mergeWordBoxes(group);
    lines.push(merged);
    indexedLines.push({ box: merged, words: group });
  }

  const fullText = lines.map((l) => l.text).join('\n');
  return { text: fullText, words, lines, indexedLines };
}

function mergeWordBoxes(group: readonly OcrBoundingBox[]): OcrBoundingBox {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let confSum = 0;
  const parts: string[] = [];

  for (const w of group) {
    parts.push(w.text);
    if (w.x < minX) minX = w.x;
    if (w.y < minY) minY = w.y;
    if (w.x + w.width > maxX) maxX = w.x + w.width;
    if (w.y + w.height > maxY) maxY = w.y + w.height;
    confSum += w.confidence;
  }

  const x = Number.isFinite(minX) ? minX : 0;
  const y = Number.isFinite(minY) ? minY : 0;
  const width = Number.isFinite(maxX) ? Math.max(1, maxX - x) : 1;
  const height = Number.isFinite(maxY) ? Math.max(1, maxY - y) : 1;
  const avgConf = group.length > 0 ? Number((confSum / group.length).toFixed(2)) : 0;

  return {
    text: parts.join(' '),
    x,
    y,
    width,
    height,
    centerX: Math.round(x + width / 2),
    centerY: Math.round(y + height / 2),
    confidence: avgConf,
  };
}

export function locateOcrTargetMatches(
  targetQuery: string,
  words: readonly OcrBoundingBox[],
  indexedLines: readonly IndexedOcrLine[],
): OcrTargetMatch[] {
  const normQuery = normalizeDiacritics(targetQuery);
  if (normQuery.length === 0) return [];
  const queryTokens = normQuery.split(' ').filter((t) => t.length > 0);

  const candidates: OcrTargetMatch[] = [];
  const seenKeys = new Set<string>();

  const pushCandidate = (box: OcrBoundingBox, baseScore: number): void => {
    const key = `${box.x}:${box.y}:${box.width}:${box.height}:${normalizeDiacritics(box.text)}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    const confBoost = Math.min(0.049, Math.max(0, box.confidence / 2500));
    const score = Number((baseScore + confBoost).toFixed(4));
    candidates.push({ ...box, score });
  };

  // 1. Check multi-word consecutive spans inside each line for exact button/label grounding.
  if (queryTokens.length >= 1) {
    for (const line of indexedLines) {
      const lineWords = line.words;
      const spanLen = queryTokens.length;
      if (spanLen <= lineWords.length) {
        for (let start = 0; start <= lineWords.length - spanLen; start += 1) {
          const slice = lineWords.slice(start, start + spanLen);
          const merged = mergeWordBoxes(slice);
          const normSpan = normalizeDiacritics(merged.text);
          if (normSpan === normQuery) {
            pushCandidate(merged, 0.98);
          } else if (normSpan.includes(normQuery)) {
            pushCandidate(merged, 0.86);
          }
        }
      }
      const normLine = normalizeDiacritics(line.box.text);
      if (normLine === normQuery) {
        pushCandidate(line.box, 0.95);
      } else if (normLine.startsWith(normQuery) || normLine.endsWith(normQuery)) {
        pushCandidate(line.box, 0.82);
      } else if (normLine.includes(normQuery)) {
        pushCandidate(line.box, 0.72);
      }
    }
  }

  // 2. Check individual words for single-token or substring queries.
  for (const w of words) {
    const normWord = normalizeDiacritics(w.text);
    if (normWord.length === 0) continue;
    if (normWord === normQuery) {
      pushCandidate(w, 0.97);
    } else if (normWord.startsWith(normQuery)) {
      pushCandidate(w, 0.84);
    } else if (normWord.includes(normQuery)) {
      pushCandidate(w, 0.74);
    }
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.width * a.height - b.width * b.height;
  });

  return candidates.slice(0, 25);
}

const WINDOWS_WINRT_OCR_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]',
  '$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]',
  '$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]',
  "$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
  'function Await-WinRt($WinRtTask, $ResultType) {',
  '  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)',
  '  $netTask = $asTask.Invoke($null, @($WinRtTask))',
  '  $netTask.Wait(-1) | Out-Null',
  '  return $netTask.Result',
  '}',
  '$file = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:FF_OCR_IMAGE_PATH)) ([Windows.Storage.StorageFile])',
  '$stream = Await-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
  '$decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
  '$bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
  '$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
  'if ($null -eq $engine) {',
  "  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('en-US'))",
  '}',
  'if ($null -eq $engine) { throw "WINRT_OCR_ENGINE_UNAVAILABLE" }',
  '$ocrResult = Await-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])',
  '$words = @()',
  '$lines = @()',
  'foreach ($line in $ocrResult.Lines) {',
  '  $lineWords = @()',
  '  foreach ($w in $line.Words) {',
  '    $r = $w.BoundingRect',
  '    $obj = @{ text = [string]$w.Text; x = [int][math]::Round($r.X); y = [int][math]::Round($r.Y); width = [int][math]::Max(1, [math]::Round($r.Width)); height = [int][math]::Max(1, [math]::Round($r.Height)) }',
  '    $words += $obj',
  '    $lineWords += $obj',
  '  }',
  '  if ($lineWords.Count -gt 0) {',
  '    $lines += @{ text = [string]$line.Text; words = $lineWords }',
  '  }',
  '}',
  '@{ text = [string]$ocrResult.Text; width = [int]$decoder.PixelWidth; height = [int]$decoder.PixelHeight; words = $words; lines = $lines } | ConvertTo-Json -Depth 6 -Compress',
].join('\n');

function parseWinRtOcrJson(rawJson: string): {
  text: string;
  words: OcrBoundingBox[];
  lines: OcrBoundingBox[];
  indexedLines: IndexedOcrLine[];
} {
  const parsed = JSON.parse(rawJson.trim()) as {
    text?: unknown;
    words?: Array<Record<string, unknown>>;
    lines?: Array<{ text?: unknown; words?: Array<Record<string, unknown>> }>;
  };

  const toBox = (item: Record<string, unknown>): OcrBoundingBox | null => {
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    const x = typeof item.x === 'number' ? Math.round(item.x) : 0;
    const y = typeof item.y === 'number' ? Math.round(item.y) : 0;
    const width = typeof item.width === 'number' ? Math.max(1, Math.round(item.width)) : 0;
    const height = typeof item.height === 'number' ? Math.max(1, Math.round(item.height)) : 0;
    if (text.length === 0 || width <= 0 || height <= 0) return null;
    return {
      text,
      x,
      y,
      width,
      height,
      centerX: Math.round(x + width / 2),
      centerY: Math.round(y + height / 2),
      confidence: 90,
    };
  };

  const words: OcrBoundingBox[] = [];
  for (const w of Array.isArray(parsed.words) ? parsed.words : []) {
    const box = toBox(w);
    if (box !== null) words.push(box);
  }

  const lines: OcrBoundingBox[] = [];
  const indexedLines: IndexedOcrLine[] = [];
  for (const lineEntry of Array.isArray(parsed.lines) ? parsed.lines : []) {
    const lineWords: OcrBoundingBox[] = [];
    for (const w of Array.isArray(lineEntry.words) ? lineEntry.words : []) {
      const box = toBox(w);
      if (box !== null) lineWords.push(box);
    }
    if (lineWords.length > 0) {
      const merged = mergeWordBoxes(lineWords);
      const customText =
        typeof lineEntry.text === 'string' && lineEntry.text.trim().length > 0
          ? lineEntry.text.trim()
          : merged.text;
      const finalBox: OcrBoundingBox = { ...merged, text: customText };
      lines.push(finalBox);
      indexedLines.push({ box: finalBox, words: lineWords });
    }
  }

  const fullText =
    typeof parsed.text === 'string' && parsed.text.trim().length > 0
      ? parsed.text.trim()
      : lines.map((l) => l.text).join('\n');

  return { text: fullText, words, lines, indexedLines };
}

export function inspectPngLayoutFallback(pngBuffer: Buffer): {
  width: number;
  height: number;
  regions: PngVisualRegion[];
} {
  const decoded = PNG.sync.read(pngBuffer);
  const { width, height, data } = decoded;
  if (width <= 0 || height <= 0) {
    return { width: 0, height: 0, regions: [] };
  }

  // Estimate dominant background RGB from perimeter samples.
  let bgR = 0;
  let bgG = 0;
  let bgB = 0;
  let borderSamples = 0;

  const samplePixel = (px: number, py: number): void => {
    const idx = (py * width + px) * 4;
    const r = data[idx] ?? 0;
    const g = data[idx + 1] ?? 0;
    const b = data[idx + 2] ?? 0;
    bgR += r;
    bgG += g;
    bgB += b;
    borderSamples += 1;
  };

  const stepX = Math.max(1, Math.floor(width / 32));
  const stepY = Math.max(1, Math.floor(height / 32));
  for (let x = 0; x < width; x += stepX) {
    samplePixel(x, 0);
    if (height > 1) samplePixel(x, height - 1);
  }
  for (let y = 0; y < height; y += stepY) {
    samplePixel(0, y);
    if (width > 1) samplePixel(width - 1, y);
  }

  if (borderSamples > 0) {
    bgR /= borderSamples;
    bgG /= borderSamples;
    bgB /= borderSamples;
  }

  const cellSize = Math.max(4, Math.min(32, Math.floor(Math.min(width, height) / 16) || 4));
  const cols = Math.max(1, Math.ceil(width / cellSize));
  const rows = Math.max(1, Math.ceil(height / cellSize));
  const cellContrast = new Float32Array(cols * rows);
  const activeMask = new Uint8Array(cols * rows);
  const CONTRAST_THRESHOLD = 28;

  for (let gy = 0; gy < rows; gy += 1) {
    const y0 = gy * cellSize;
    const y1 = Math.min(height, y0 + cellSize);
    for (let gx = 0; gx < cols; gx += 1) {
      const x0 = gx * cellSize;
      const x1 = Math.min(width, x0 + cellSize);
      let sumDelta = 0;
      let maxDelta = 0;
      let count = 0;

      for (let py = y0; py < y1; py += 1) {
        for (let px = x0; px < x1; px += 1) {
          const idx = (py * width + px) * 4;
          const a = data[idx + 3] ?? 255;
          if (a < 16) continue;
          const r = data[idx] ?? 0;
          const g = data[idx + 1] ?? 0;
          const b = data[idx + 2] ?? 0;
          const delta =
            (Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB)) / 3;
          sumDelta += delta;
          if (delta > maxDelta) maxDelta = delta;
          count += 1;
        }
      }

      const meanDelta = count > 0 ? sumDelta / count : 0;
      const score = meanDelta * 0.65 + maxDelta * 0.35;
      const cellIdx = gy * cols + gx;
      cellContrast[cellIdx] = score;
      if (score >= CONTRAST_THRESHOLD) {
        activeMask[cellIdx] = 1;
      }
    }
  }

  // Connected-components clustering (8-connectivity) over active high-contrast cells.
  const visited = new Uint8Array(cols * rows);
  const regions: PngVisualRegion[] = [];
  const queue: number[] = [];

  for (let startIdx = 0; startIdx < cols * rows; startIdx += 1) {
    if (activeMask[startIdx] !== 1 || visited[startIdx] === 1) continue;
    visited[startIdx] = 1;
    queue.length = 0;
    queue.push(startIdx);

    let minGx = cols;
    let minGy = rows;
    let maxGx = 0;
    let maxGy = 0;
    let contrastSum = 0;
    let cellCount = 0;

    while (queue.length > 0) {
      const curr = queue.pop();
      if (curr === undefined) break;
      const cy = Math.floor(curr / cols);
      const cx = curr % cols;
      if (cx < minGx) minGx = cx;
      if (cy < minGy) minGy = cy;
      if (cx > maxGx) maxGx = cx;
      if (cy > maxGy) maxGy = cy;
      contrastSum += cellContrast[curr] ?? 0;
      cellCount += 1;

      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
          const nIdx = ny * cols + nx;
          if (activeMask[nIdx] === 1 && visited[nIdx] === 0) {
            visited[nIdx] = 1;
            queue.push(nIdx);
          }
        }
      }
    }

    if (cellCount === 0) continue;
    const rx = minGx * cellSize;
    const ry = minGy * cellSize;
    const rRight = Math.min(width, (maxGx + 1) * cellSize);
    const rBottom = Math.min(height, (maxGy + 1) * cellSize);
    const rw = Math.max(1, rRight - rx);
    const rh = Math.max(1, rBottom - ry);
    const area = rw * rh;
    const avgContrast = Math.min(100, Number(((contrastSum / cellCount / 255) * 100).toFixed(2)));

    regions.push({
      x: rx,
      y: ry,
      width: rw,
      height: rh,
      centerX: Math.round(rx + rw / 2),
      centerY: Math.round(ry + rh / 2),
      contrastScore: avgContrast,
      area,
    });
  }

  regions.sort((a, b) => {
    const rankA = a.contrastScore * Math.log2(a.area + 2);
    const rankB = b.contrastScore * Math.log2(b.area + 2);
    return rankB - rankA;
  });

  return {
    width,
    height,
    regions: regions.slice(0, 24),
  };
}

// ============================================================================
// 2. HTML ENTITIES, DUCKDUCKGO SEARCH PARSER, SSRF GUARD & HTML->MARKDOWN
// ============================================================================

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  rarr: '→',
  larr: '←',
  bull: '•',
};

export function decodeHtmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const cp = Number.parseInt(entity.slice(2), 16);
      if (Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return full;
        }
      }
      return full;
    }
    if (entity.startsWith('#')) {
      const cp = Number.parseInt(entity.slice(1), 10);
      if (Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return full;
        }
      }
      return full;
    }
    const mapped = NAMED_HTML_ENTITIES[entity] ?? NAMED_HTML_ENTITIES[entity.toLowerCase()];
    return mapped !== undefined ? mapped : full;
  });
}

function stripTagsToPlain(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function unwrapDuckDuckGoUrl(rawHref: string): string | null {
  const decodedHref = decodeHtmlEntities(rawHref).trim();
  if (decodedHref.length === 0) return null;

  const normalized = decodedHref.startsWith('//')
    ? `https:${decodedHref}`
    : decodedHref.startsWith('/')
      ? `https://duckduckgo.com${decodedHref}`
      : decodedHref;

  try {
    const parsed = new URL(normalized);
    if (parsed.hostname.endsWith('duckduckgo.com')) {
      if (parsed.pathname === '/y.js' || parsed.searchParams.has('ad_provider')) {
        return null;
      }
      const uddg = parsed.searchParams.get('uddg');
      if (uddg !== null && uddg.trim().length > 0) {
        const target = new URL(uddg.trim());
        if (target.protocol === 'http:' || target.protocol === 'https:') {
          return target.href;
        }
        return null;
      }
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseDuckDuckGoHtml(html: string, maxResults: number): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const seenUrls = new Set<string>();

  // Match every anchor carrying result__a in its class attribute.
  const anchorRegex = /<a\b([^>]*\bclass\s*=\s*["'][^"']*\bresult__a\b[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi;
  const anchors: Array<{ index: number; endIndex: number; attrs: string; innerHtml: string }> = [];

  for (const match of html.matchAll(anchorRegex)) {
    const attrs = match[1] ?? '';
    const innerHtml = match[2] ?? '';
    const idx = match.index ?? 0;
    anchors.push({
      index: idx,
      endIndex: idx + match[0].length,
      attrs,
      innerHtml,
    });
  }

  for (let i = 0; i < anchors.length && results.length < maxResults; i += 1) {
    const current = anchors[i];
    if (current === undefined) continue;
    const nextStart = anchors[i + 1]?.index ?? Math.min(html.length, current.endIndex + 4000);
    const cardWindow = html.slice(current.endIndex, nextStart);

    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(current.attrs);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '';
    const cleanUrl = unwrapDuckDuckGoUrl(rawHref);
    if (cleanUrl === null || seenUrls.has(cleanUrl)) continue;

    const title = stripTagsToPlain(current.innerHtml);
    if (title.length === 0) continue;

    let snippet = '';
    const snippetMatch =
      /<(?:a|div|span|p)\b[^>]*\bclass\s*=\s*["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span|p)>/i.exec(
        cardWindow,
      );
    if (snippetMatch?.[1] !== undefined) {
      snippet = stripTagsToPlain(snippetMatch[1]);
    }

    seenUrls.add(cleanUrl);
    results.push({
      rank: results.length + 1,
      title,
      url: cleanUrl,
      snippet,
    });
  }

  return results;
}

function isBlockedIpv4Octets(a: number, b: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a >= 224) return true; // multicast & broadcast
  return false;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const octets = parts.map((p) => Number.parseInt(p, 10));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return isBlockedIpv4Octets(octets[0] ?? 0, octets[1] ?? 0);
}

function isPrivateOrReservedIpv6(rawIpv6: string): boolean {
  const zoneStripped = (rawIpv6.split('%')[0] ?? '').toLowerCase();
  if (zoneStripped === '::' || zoneStripped === '::1' || zoneStripped === '0:0:0:0:0:0:0:1' || zoneStripped === '0:0:0:0:0:0:0:0') {
    return true;
  }

  // Dotted IPv4-mapped or compatible IPv6 (e.g., ::ffff:127.0.0.1 or ::ffff:169.254.169.254)
  const dottedMatch = /:(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(zoneStripped);
  if (dottedMatch?.[1] !== undefined) {
    return isPrivateOrReservedIpv4(dottedMatch[1]);
  }

  // Hex-normalized IPv4-mapped IPv6 (Node URL turns [::ffff:127.0.0.1] into [::ffff:7f00:1])
  const hexMappedMatch = /^(?:0*:)*ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(zoneStripped);
  if (hexMappedMatch?.[1] !== undefined && hexMappedMatch[2] !== undefined) {
    const hi = Number.parseInt(hexMappedMatch[1], 16);
    const lo = Number.parseInt(hexMappedMatch[2], 16);
    const a = (hi >>> 8) & 0xff;
    const b = hi & 0xff;
    return isBlockedIpv4Octets(a, b) || (hi === 0 && lo <= 1);
  }

  // Unique local fc00::/7 (including AWS IPv6 IMDS fd00:ec2::254) & link-local fe80::/10
  if (/^f[cd][0-9a-f]{0,2}:/i.test(zoneStripped)) return true;
  if (/^fe[89ab][0-9a-f]?:/i.test(zoneStripped)) return true;
  if (/^ff[0-9a-f]{2}:/i.test(zoneStripped)) return true; // multicast

  return false;
}

export function isBlockedSsrfTarget(rawUrl: string, allowLocalhost = false): {
  blocked: boolean;
  reason?: string;
  parsedUrl?: URL;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { blocked: true, reason: `Invalid URL: ${rawUrl}` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      blocked: true,
      reason: `SSRF guard rejected unsupported URL scheme "${parsed.protocol}" (only http: and https: are allowed).`,
    };
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const bareHost =
    rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;

  if (bareHost.length === 0) {
    return { blocked: true, reason: 'URL hostname cannot be empty.' };
  }

  // Cloud metadata endpoints are ALWAYS blocked even when allowLocalhost is true.
  if (
    bareHost === '169.254.169.254' ||
    bareHost === 'metadata.google.internal' ||
    bareHost === 'metadata.goog' ||
    bareHost === 'instance-data' ||
    bareHost === 'fd00:ec2::254'
  ) {
    return {
      blocked: true,
      reason: `SSRF guard blocked cloud metadata host "${bareHost}".`,
    };
  }

  if (!allowLocalhost) {
    if (
      bareHost === 'localhost' ||
      bareHost.endsWith('.localhost') ||
      bareHost === 'ip6-localhost' ||
      bareHost === 'ip6-loopback' ||
      bareHost === 'metadata' ||
      bareHost.endsWith('.internal')
    ) {
      return {
        blocked: true,
        reason: `SSRF guard blocked internal/loopback hostname "${bareHost}".`,
      };
    }

    const ipKind = isIP(bareHost);
    if (ipKind === 4 && isPrivateOrReservedIpv4(bareHost)) {
      return {
        blocked: true,
        reason: `SSRF guard blocked private/loopback/reserved IPv4 address "${bareHost}".`,
      };
    }
    if (ipKind === 6 && isPrivateOrReservedIpv6(bareHost)) {
      return {
        blocked: true,
        reason: `SSRF guard blocked private/loopback/reserved IPv6 address "${bareHost}".`,
      };
    }
  }

  return { blocked: false, parsedUrl: parsed };
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  allowLocalhost = false,
  lookupFn?: DnsLookupFn,
): Promise<{
  blocked: boolean;
  reason?: string;
  parsedUrl?: URL;
}> {
  const syncCheck = isBlockedSsrfTarget(rawUrl, allowLocalhost);
  if (syncCheck.blocked || syncCheck.parsedUrl === undefined) {
    return syncCheck;
  }

  if (lookupFn !== undefined) {
    const rawHost = syncCheck.parsedUrl.hostname.toLowerCase().replace(/\.+$/, '');
    const bareHost =
      rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (isIP(bareHost) === 0) {
      let records: ReadonlyArray<{ address: string; family: number }>;
      try {
        records = await lookupFn(bareHost);
      } catch (err) {
        return {
          blocked: true,
          reason: `SSRF guard failed DNS lookup for "${bareHost}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (!Array.isArray(records) || records.length === 0) {
        return {
          blocked: true,
          reason: `SSRF guard rejected hostname "${bareHost}" with zero DNS records.`,
        };
      }
      for (const rec of records) {
        const addr = rec.address.trim().toLowerCase();
        if (addr === '169.254.169.254' || addr === 'fd00:ec2::254') {
          return {
            blocked: true,
            reason: `SSRF guard blocked DNS resolution of "${bareHost}" to cloud metadata IP "${addr}".`,
          };
        }
        if (!allowLocalhost) {
          const family = isIP(addr);
          if (
            (family === 4 && isPrivateOrReservedIpv4(addr)) ||
            (family === 6 && isPrivateOrReservedIpv6(addr))
          ) {
            return {
              blocked: true,
              reason: `SSRF guard blocked DNS resolution of "${bareHost}" to private/loopback/reserved IP "${addr}".`,
            };
          }
        }
      }
    }
  }

  return syncCheck;
}

async function readResponseBytesCapped(
  response: Response,
  maxBytes: number,
): Promise<{ buffer: Buffer; byteCapReached: boolean }> {
  if (response.body !== null && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    let byteCapReached = false;

    try {
      while (true) {
        const step = await reader.read();
        if (step.done) break;
        const val = step.value;
        if (val === undefined || val.byteLength === 0) continue;
        const remaining = maxBytes - total;
        if (val.byteLength > remaining) {
          chunks.push(Buffer.from(val.subarray(0, remaining)));
          total += remaining;
          byteCapReached = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(Buffer.from(val));
        total += val.byteLength;
      }
    } finally {
      reader.releaseLock();
    }

    return { buffer: Buffer.concat(chunks), byteCapReached };
  }

  const ab = await response.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    return { buffer: Buffer.from(new Uint8Array(ab, 0, maxBytes)), byteCapReached: true };
  }
  return { buffer: Buffer.from(new Uint8Array(ab)), byteCapReached: false };
}

function resolveRelativeLink(rawHref: string, baseUrl: string): string | null {
  const trimmed = decodeHtmlEntities(rawHref).trim();
  if (trimmed.length === 0 || trimmed.startsWith('#')) return null;
  if (/^(?:javascript|vbscript|data|mailto|tel):/i.test(trimmed)) return null;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
      return resolved.href;
    }
    return null;
  } catch {
    return null;
  }
}

function convertHtmlInline(
  fragment: string,
  baseUrl: string,
  collectedLinks?: ExtractedWebLink[],
  seenLinks?: Set<string>,
): string {
  let out = fragment;

  // Inline <code>
  out = out.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const text = stripTagsToPlain(inner).replace(/`/g, "'");
    return text.length > 0 ? `\`${text}\`` : '';
  });

  // Links <a href="...">...</a>
  out = out.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_m, attrs: string, inner: string) => {
    const label = stripTagsToPlain(inner);
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '';
    const resolved = resolveRelativeLink(rawHref, baseUrl);
    if (resolved === null) return label;
    if (collectedLinks !== undefined && seenLinks !== undefined && !seenLinks.has(resolved)) {
      seenLinks.add(resolved);
      collectedLinks.push({ text: label || resolved, url: resolved });
    }
    return label.length > 0 ? `[${label}](${resolved})` : resolved;
  });

  // Bold & italic
  out = out.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, inner: string) => {
    const clean = stripTagsToPlain(inner);
    return clean.length > 0 ? `**${clean}**` : '';
  });
  out = out.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_m, inner: string) => {
    const clean = stripTagsToPlain(inner);
    return clean.length > 0 ? `*${clean}*` : '';
  });

  out = out.replace(/<br\s*\/?>/gi, '\n');
  out = out.replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(out);
}

function convertHtmlTableToMarkdown(
  tableHtml: string,
  baseUrl: string,
  collectedLinks?: ExtractedWebLink[],
  seenLinks?: Set<string>,
): string {
  const rowMatches = [...tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  if (rowMatches.length === 0) return '';

  const matrix: string[][] = [];
  let maxCols = 0;

  for (const rowMatch of rowMatches) {
    const rowInner = rowMatch[1] ?? '';
    const cellMatches = [...rowInner.matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi)];
    if (cellMatches.length === 0) continue;
    const cells = cellMatches.map((cm) =>
      convertHtmlInline(cm[2] ?? '', baseUrl, collectedLinks, seenLinks)
        .replace(/\r?\n+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/\|/g, '\\|')
        .trim(),
    );
    if (cells.length > maxCols) maxCols = cells.length;
    matrix.push(cells);
  }

  if (matrix.length === 0 || maxCols === 0) return '';

  const padRow = (r: string[]): string[] => {
    const padded = [...r];
    while (padded.length < maxCols) padded.push('');
    return padded;
  };

  const header = padRow(matrix[0] ?? []);
  const separator = Array.from({ length: maxCols }, () => '---');
  const lines: string[] = [
    `| ${header.join(' | ')} |`,
    `| ${separator.join(' | ')} |`,
  ];

  for (let r = 1; r < matrix.length; r += 1) {
    const row = padRow(matrix[r] ?? []);
    lines.push(`| ${row.join(' | ')} |`);
  }

  return `\n\n${lines.join('\n')}\n\n`;
}

export function htmlToCleanMarkdown(
  rawHtml: string,
  baseUrl: string,
  extractLinks = false,
): {
  title: string;
  markdown: string;
  links: ExtractedWebLink[];
} {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(rawHtml);
  const title = titleMatch?.[1] !== undefined ? stripTagsToPlain(titleMatch[1]) : '';

  // Strip comments and non-content noise containers.
  let cleaned = rawHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, '')
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<iframe\b[^>]*\/?>/gi, '')
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, '')
    .replace(/<canvas\b[^>]*>[\s\S]*?<\/canvas>/gi, '');

  // Prefer <main> or <article> when it carries meaningful body content.
  const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(cleaned);
  const articleMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(cleaned);
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(cleaned);

  if (mainMatch?.[1] !== undefined && stripTagsToPlain(mainMatch[1]).length >= 80) {
    cleaned = mainMatch[1];
  } else if (articleMatch?.[1] !== undefined && stripTagsToPlain(articleMatch[1]).length >= 80) {
    cleaned = articleMatch[1];
  } else if (bodyMatch?.[1] !== undefined) {
    cleaned = bodyMatch[1];
  }

  const collectedLinks: ExtractedWebLink[] | undefined = extractLinks ? [] : undefined;
  const seenLinks: Set<string> | undefined = extractLinks ? new Set<string>() : undefined;

  // Protect <pre> blocks before whitespace collapsing.
  const preBlocks: string[] = [];
  cleaned = cleaned.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, preInner: string) => {
    let lang = '';
    let codeBody = preInner;
    const codeMatch = /^[\s]*<code\b([^>]*)>([\s\S]*?)<\/code>[\s]*$/i.exec(preInner);
    if (codeMatch !== null) {
      const attrs = codeMatch[1] ?? '';
      codeBody = codeMatch[2] ?? '';
      const langMatch = /\blanguage-([a-zA-Z0-9_+-]+)/i.exec(attrs);
      if (langMatch?.[1] !== undefined) lang = langMatch[1];
    }
    const decodedCode = decodeHtmlEntities(codeBody.replace(/<[^>]+>/g, ''))
      .replace(/\r\n/g, '\n')
      .replace(/^\n+|\n+$/g, '');
    const idx = preBlocks.length;
    preBlocks.push(`\n\n\`\`\`${lang}\n${decodedCode}\n\`\`\`\n\n`);
    return `@@FF_PRE_BLOCK_${idx}@@`;
  });

  // Convert HTML tables into Markdown tables.
  cleaned = cleaned.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (tableHtml) =>
    convertHtmlTableToMarkdown(tableHtml, baseUrl, collectedLinks, seenLinks),
  );

  // Convert headings <h1>..<h6>
  cleaned = cleaned.replace(
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_m, levelStr: string, inner: string) => {
      const level = Math.min(6, Math.max(1, Number.parseInt(levelStr, 10) || 1));
      const text = convertHtmlInline(inner, baseUrl, collectedLinks, seenLinks)
        .replace(/\s+/g, ' ')
        .trim();
      return text.length > 0 ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
    },
  );

  // Convert list items <li>
  cleaned = cleaned.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
    const text = convertHtmlInline(inner, baseUrl, collectedLinks, seenLinks)
      .replace(/\s+/g, ' ')
      .trim();
    return text.length > 0 ? `\n- ${text}` : '';
  });

  // Convert blockquotes & horizontal rules
  cleaned = cleaned.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
    const text = convertHtmlInline(inner, baseUrl, collectedLinks, seenLinks)
      .replace(/\s+/g, ' ')
      .trim();
    return text.length > 0 ? `\n\n> ${text}\n\n` : '';
  });
  cleaned = cleaned.replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n');

  // Paragraph / block boundaries
  cleaned = cleaned.replace(
    /<\/?(?:p|div|section|article|header|aside|ul|ol|dl|dt|dd|figure|figcaption)\b[^>]*>/gi,
    '\n\n',
  );

  // Remaining inline elements (links, code, strong, em, br)
  cleaned = convertHtmlInline(cleaned, baseUrl, collectedLinks, seenLinks);

  // Collapse horizontal whitespace while keeping Markdown structure
  cleaned = cleaned
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');

  // Restore fenced <pre> blocks
  cleaned = cleaned.replace(/@@FF_PRE_BLOCK_(\d+)@@/g, (_m, idxStr: string) => {
    const idx = Number.parseInt(idxStr, 10);
    return preBlocks[idx] ?? '';
  });

  const markdown = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return {
    title,
    markdown,
    links: collectedLinks ?? [],
  };
}

// ============================================================================
// 3. PURE-TYPESCRIPT PDF PARSER FALLBACK (FlateDecode + Text Operators)
// ============================================================================

function decodePdfBytesToText(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    // UTF-16BE BOM
    const codeUnits: number[] = [];
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      const hi = bytes[i] ?? 0;
      const lo = bytes[i + 1] ?? 0;
      codeUnits.push((hi << 8) | lo);
    }
    return String.fromCharCode(...codeUnits);
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    // UTF-16LE BOM
    const codeUnits: number[] = [];
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      const lo = bytes[i] ?? 0;
      const hi = bytes[i + 1] ?? 0;
      codeUnits.push((hi << 8) | lo);
    }
    return String.fromCharCode(...codeUnits);
  }
  // Try UTF-8 if valid multi-byte sequences exist, otherwise Latin-1 / WinAnsi.
  const utf8 = bytes.toString('utf8');
  if (!utf8.includes('\ufffd')) {
    return utf8;
  }
  return bytes.toString('latin1');
}

function parsePdfLiteralString(src: string, startPos: number): { value: string; nextPos: number } {
  const bytes: number[] = [];
  let depth = 0;
  let i = startPos;

  if (src[i] === '(') {
    depth = 1;
    i += 1;
  }

  while (i < src.length && depth > 0) {
    const ch = src[i] ?? '';
    if (ch === '\\') {
      i += 1;
      if (i >= src.length) break;
      const esc = src[i] ?? '';
      if (esc === 'n') {
        bytes.push(0x0a);
        i += 1;
      } else if (esc === 'r') {
        bytes.push(0x0d);
        i += 1;
      } else if (esc === 't') {
        bytes.push(0x09);
        i += 1;
      } else if (esc === 'b') {
        bytes.push(0x08);
        i += 1;
      } else if (esc === 'f') {
        bytes.push(0x0c);
        i += 1;
      } else if (esc === '(' || esc === ')' || esc === '\\') {
        bytes.push(esc.charCodeAt(0));
        i += 1;
      } else if (esc === '\r') {
        i += 1;
        if (src[i] === '\n') i += 1;
      } else if (esc === '\n') {
        i += 1;
      } else if (esc >= '0' && esc <= '7') {
        let oct = esc;
        i += 1;
        for (let k = 0; k < 2 && i < src.length; k += 1) {
          const next = src[i] ?? '';
          if (next >= '0' && next <= '7') {
            oct += next;
            i += 1;
          } else {
            break;
          }
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
      } else {
        bytes.push(esc.charCodeAt(0) & 0xff);
        i += 1;
      }
      continue;
    }

    if (ch === '(') {
      depth += 1;
      bytes.push(0x28);
      i += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth > 0) {
        bytes.push(0x29);
      }
      i += 1;
      continue;
    }

    bytes.push(ch.charCodeAt(0) & 0xff);
    i += 1;
  }

  return {
    value: decodePdfBytesToText(Buffer.from(bytes)),
    nextPos: i,
  };
}

function parsePdfHexString(src: string, startPos: number): { value: string; nextPos: number } {
  let i = startPos;
  if (src[i] === '<') i += 1;
  let hexDigits = '';
  while (i < src.length) {
    const ch = src[i] ?? '';
    i += 1;
    if (ch === '>') break;
    if (/[0-9a-fA-F]/.test(ch)) {
      hexDigits += ch;
    }
  }
  if (hexDigits.length % 2 === 1) {
    hexDigits += '0';
  }
  const bytes = Buffer.from(hexDigits, 'hex');
  return {
    value: decodePdfBytesToText(bytes),
    nextPos: i,
  };
}

function extractTextFromPdfStreamOps(streamLatin1: string): string {
  // Collect BT ... ET text blocks; if none exist, scan the whole content stream.
  const btBlocks: string[] = [];
  const btRegex = /\bBT\b([\s\S]*?)\bET\b/g;
  for (const m of streamLatin1.matchAll(btRegex)) {
    if (m[1] !== undefined) btBlocks.push(m[1]);
  }
  const segments = btBlocks.length > 0 ? btBlocks : [streamLatin1];
  const blockOutputs: string[] = [];

  for (const seg of segments) {
    let out = '';
    const operands: Array<
      | { kind: 'str'; text: string }
      | { kind: 'arr'; text: string }
      | { kind: 'num'; num: number }
    > = [];

    let i = 0;
    while (i < seg.length) {
      const ch = seg[i] ?? '';
      // Skip whitespace
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\0') {
        i += 1;
        continue;
      }
      // Skip PDF comments
      if (ch === '%') {
        while (i < seg.length && seg[i] !== '\n' && seg[i] !== '\r') i += 1;
        continue;
      }
      // Skip dictionary << ... >>
      if (ch === '<' && seg[i + 1] === '<') {
        i += 2;
        let dictDepth = 1;
        while (i < seg.length && dictDepth > 0) {
          if (seg[i] === '<' && seg[i + 1] === '<') {
            dictDepth += 1;
            i += 2;
          } else if (seg[i] === '>' && seg[i + 1] === '>') {
            dictDepth -= 1;
            i += 2;
          } else {
            i += 1;
          }
        }
        continue;
      }
      // Literal string (...)
      if (ch === '(') {
        const parsed = parsePdfLiteralString(seg, i);
        operands.push({ kind: 'str', text: parsed.value });
        i = parsed.nextPos;
        continue;
      }
      // Hex string <...>
      if (ch === '<') {
        const parsed = parsePdfHexString(seg, i);
        operands.push({ kind: 'str', text: parsed.value });
        i = parsed.nextPos;
        continue;
      }
      // Array [...] (for TJ)
      if (ch === '[') {
        i += 1;
        let arrText = '';
        while (i < seg.length && seg[i] !== ']') {
          const c = seg[i] ?? '';
          if (c === '(') {
            const p = parsePdfLiteralString(seg, i);
            arrText += p.value;
            i = p.nextPos;
          } else if (c === '<' && seg[i + 1] !== '<') {
            const p = parsePdfHexString(seg, i);
            arrText += p.value;
            i = p.nextPos;
          } else if (c === '-' || c === '+' || c === '.' || (c >= '0' && c <= '9')) {
            let numStr = '';
            while (
              i < seg.length &&
              /[0-9eE.+-]/.test(seg[i] ?? '')
            ) {
              numStr += seg[i] ?? '';
              i += 1;
            }
            const kern = Number.parseFloat(numStr);
            if (Number.isFinite(kern) && kern <= -120 && !arrText.endsWith(' ')) {
              arrText += ' ';
            }
          } else {
            i += 1;
          }
        }
        if (seg[i] === ']') i += 1;
        operands.push({ kind: 'arr', text: arrText });
        continue;
      }
      // Name /Foo
      if (ch === '/') {
        i += 1;
        while (i < seg.length && !/[\s()<>[\]{}/%]/.test(seg[i] ?? '')) i += 1;
        continue;
      }
      // Number or Operator token
      let token = '';
      while (i < seg.length && !/[\s()<>[\]{}/%]/.test(seg[i] ?? '')) {
        token += seg[i] ?? '';
        i += 1;
      }
      if (token.length === 0) {
        i += 1;
        continue;
      }

      const asNum = Number(token);
      if (Number.isFinite(asNum) && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) {
        operands.push({ kind: 'num', num: asNum });
        continue;
      }

      // Handle PDF text operators
      if (token === 'Tj') {
        const last = operands.pop();
        if (last !== undefined && (last.kind === 'str' || last.kind === 'arr')) {
          out += last.text;
        }
        operands.length = 0;
      } else if (token === 'TJ') {
        const last = operands.pop();
        if (last !== undefined && (last.kind === 'arr' || last.kind === 'str')) {
          out += last.text;
        }
        operands.length = 0;
      } else if (token === "'" || token === '"') {
        const last = operands.pop();
        if (!out.endsWith('\n') && out.length > 0) out += '\n';
        if (last !== undefined && (last.kind === 'str' || last.kind === 'arr')) {
          out += last.text;
        }
        operands.length = 0;
      } else if (token === 'T*') {
        if (!out.endsWith('\n') && out.length > 0) out += '\n';
        operands.length = 0;
      } else if (token === 'Td' || token === 'TD') {
        const ty = operands.pop();
        const tx = operands.pop();
        if (ty?.kind === 'num' && Math.abs(ty.num) > 0.5) {
          if (!out.endsWith('\n') && out.length > 0) out += '\n';
        } else if (tx?.kind === 'num' && tx.num > 10 && !out.endsWith(' ') && !out.endsWith('\n')) {
          out += ' ';
        }
        operands.length = 0;
      } else {
        operands.length = 0;
      }
    }

    const trimmed = out
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .filter((l) => l.length > 0)
      .join('\n');
    if (trimmed.length > 0) {
      blockOutputs.push(trimmed);
    }
  }

  return blockOutputs.join('\n');
}

function decodePdfAscii85(input: Buffer): Buffer | null {
  const out: number[] = [];
  const tuple: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const b = input[i] ?? 0;
    // End-of-data marker ~>
    if (b === 0x7e) break;
    // Skip PDF whitespace
    if (b === 0x00 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d || b === 0x20) {
      continue;
    }
    if (b === 0x7a && tuple.length === 0) {
      // 'z' stands for 4 zero bytes
      out.push(0, 0, 0, 0);
      continue;
    }
    if (b < 0x21 || b > 0x75) {
      return null;
    }
    tuple.push(b - 0x21);
    if (tuple.length === 5) {
      const v =
        ((((tuple[0] ?? 0) * 85 + (tuple[1] ?? 0)) * 85 + (tuple[2] ?? 0)) * 85 +
          (tuple[3] ?? 0)) *
          85 +
        (tuple[4] ?? 0);
      out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
      tuple.length = 0;
    }
  }

  if (tuple.length >= 2) {
    const count = tuple.length;
    while (tuple.length < 5) tuple.push(84); // pad with 'u' (84)
    const v =
      ((((tuple[0] ?? 0) * 85 + (tuple[1] ?? 0)) * 85 + (tuple[2] ?? 0)) * 85 +
        (tuple[3] ?? 0)) *
        85 +
      (tuple[4] ?? 0);
    const tailBytes = [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
    for (let k = 0; k < count - 1; k += 1) {
      out.push(tailBytes[k] ?? 0);
    }
  }

  return Buffer.from(out);
}

function decodePdfAsciiHex(input: Buffer): Buffer {
  let hex = '';
  for (let i = 0; i < input.length; i += 1) {
    const b = input[i] ?? 0;
    if (b === 0x3e) break; // '>' EOD
    const ch = String.fromCharCode(b);
    if (/[0-9a-fA-F]/.test(ch)) hex += ch;
  }
  if (hex.length % 2 === 1) hex += '0';
  return Buffer.from(hex, 'hex');
}

function inflatePdfFlate(input: Buffer): Buffer | null {
  const candidates: Buffer[] = [input];
  if (
    input.length > 2 &&
    (input[input.length - 1] === 0x0a || input[input.length - 1] === 0x0d)
  ) {
    let end = input.length;
    if (input[end - 1] === 0x0a) end -= 1;
    if (end > 0 && input[end - 1] === 0x0d) end -= 1;
    candidates.push(input.subarray(0, end));
  }

  for (const candidate of candidates) {
    try {
      return inflateSync(candidate);
    } catch {
      try {
        return inflateRawSync(candidate);
      } catch {
        // Try next candidate slice.
      }
    }
  }
  return null;
}

function parsePdfFilters(dictHeader: string): string[] {
  const arrayFilterMatch = /\/Filter\s*\[([\s\S]*?)\]/.exec(dictHeader);
  if (arrayFilterMatch?.[1] !== undefined) {
    return [...arrayFilterMatch[1].matchAll(/\/([A-Za-z0-9]+)/g)].map((m) => m[1] ?? '');
  }
  const singleFilterMatch = /\/Filter\s*\/([A-Za-z0-9]+)/.exec(dictHeader);
  if (singleFilterMatch?.[1] !== undefined) {
    return [singleFilterMatch[1]];
  }
  return [];
}

function decompressPdfStream(rawStream: Buffer, dictHeader: string): Buffer | null {
  const filters = parsePdfFilters(dictHeader);
  if (filters.length === 0) {
    return rawStream;
  }

  let current: Buffer | null = rawStream;
  for (const filter of filters) {
    if (current === null) return null;
    if (filter === 'ASCII85Decode' || filter === 'A85') {
      current = decodePdfAscii85(current);
    } else if (filter === 'ASCIIHexDecode' || filter === 'AHx') {
      current = decodePdfAsciiHex(current);
    } else if (filter === 'FlateDecode' || filter === 'Fl') {
      current = inflatePdfFlate(current);
    } else {
      // Binary image/fax filters (DCTDecode, JPXDecode, JBIG2Decode, CCITTFaxDecode, LZWDecode)
      return null;
    }
  }
  return current;
}

export function extractPdfPureTs(
  pdfBuffer: Buffer,
  startPage: number,
  endPage: number,
): {
  pageCount: number;
  pages: PdfExtractedPage[];
} {
  const latin1 = pdfBuffer.toString('latin1');

  interface ParsedPdfObject {
    objNum: number;
    dictText: string;
    decodedStream?: string;
  }

  const objects = new Map<number, ParsedPdfObject>();
  const pageObjNums: number[] = [];
  const allDecodedStreams: Array<{ objNum: number; text: string }> = [];

  const objRegex = /(\d+)\s+(\d+)\s+obj\b/g;
  for (const match of latin1.matchAll(objRegex)) {
    const objNum = Number.parseInt(match[1] ?? '0', 10);
    const bodyStart = (match.index ?? 0) + match[0].length;
    const endObjPos = latin1.indexOf('endobj', bodyStart);
    if (endObjPos === -1) continue;

    const objSlice = latin1.slice(bodyStart, endObjPos);
    const streamPosInObj = objSlice.indexOf('stream');
    const dictText = streamPosInObj >= 0 ? objSlice.slice(0, streamPosInObj) : objSlice;

    if (/\/Type\s*\/Page(?![A-Za-z])/.test(dictText)) {
      pageObjNums.push(objNum);
    }

    let decodedStream: string | undefined;
    if (streamPosInObj >= 0 && !/\/Subtype\s*\/(?:Image|XML)\b/.test(dictText)) {
      const absStreamKeyword = bodyStart + streamPosInObj;
      let dataStart = absStreamKeyword + 'stream'.length;
      if (latin1[dataStart] === '\r' && latin1[dataStart + 1] === '\n') {
        dataStart += 2;
      } else if (latin1[dataStart] === '\n' || latin1[dataStart] === '\r') {
        dataStart += 1;
      }
      const absEndStream = latin1.indexOf('endstream', dataStart);
      if (absEndStream !== -1 && absEndStream <= endObjPos) {
        let dataEnd = absEndStream;
        if (dataEnd > dataStart && latin1[dataEnd - 1] === '\n') dataEnd -= 1;
        if (dataEnd > dataStart && latin1[dataEnd - 1] === '\r') dataEnd -= 1;
        const rawBytes = pdfBuffer.subarray(dataStart, dataEnd);
        const inflated = decompressPdfStream(rawBytes, dictText);
        if (inflated !== null) {
          decodedStream = inflated.toString('latin1');
          allDecodedStreams.push({ objNum, text: decodedStream });
        }
      }
    }

    objects.set(objNum, {
      objNum,
      dictText,
      ...(decodedStream !== undefined ? { decodedStream } : {}),
    });
  }

  const pageTexts: string[] = [];

  if (pageObjNums.length > 0) {
    for (const pNum of pageObjNums) {
      const pageObj = objects.get(pNum);
      if (pageObj === undefined) continue;
      const contentObjIds: number[] = [];

      const arrayContents = /\/Contents\s*\[([\s\S]*?)\]/.exec(pageObj.dictText);
      if (arrayContents?.[1] !== undefined) {
        for (const rm of arrayContents[1].matchAll(/(\d+)\s+\d+\s+R\b/g)) {
          contentObjIds.push(Number.parseInt(rm[1] ?? '0', 10));
        }
      } else {
        const singleContents = /\/Contents\s+(\d+)\s+\d+\s+R\b/.exec(pageObj.dictText);
        if (singleContents?.[1] !== undefined) {
          contentObjIds.push(Number.parseInt(singleContents[1], 10));
        }
      }

      const streamParts: string[] = [];
      if (pageObj.decodedStream !== undefined) {
        streamParts.push(pageObj.decodedStream);
      }
      for (const cid of contentObjIds) {
        const cObj = objects.get(cid);
        if (cObj?.decodedStream !== undefined) {
          streamParts.push(cObj.decodedStream);
        }
      }

      const extracted = extractTextFromPdfStreamOps(streamParts.join('\n'));
      pageTexts.push(extracted);
    }
  }

  // Fallback when PDF uses compressed object streams or omits explicit /Contents links.
  if (pageTexts.length === 0 && allDecodedStreams.length > 0) {
    for (const st of allDecodedStreams) {
      if (/\b(?:Tj|TJ|BT)\b/.test(st.text)) {
        const extracted = extractTextFromPdfStreamOps(st.text);
        if (extracted.length > 0) pageTexts.push(extracted);
      }
    }
  }

  let declaredCount = pageObjNums.length;
  if (declaredCount === 0) {
    const countMatches = [...latin1.matchAll(/\/Count\s+(\d+)\b/g)];
    for (const cm of countMatches) {
      const n = Number.parseInt(cm[1] ?? '0', 10);
      if (n > declaredCount) declaredCount = n;
    }
  }
  const pageCount = Math.max(declaredCount, pageTexts.length);
  const clampedStart = Math.max(1, startPage);
  const clampedEnd = Math.min(Math.max(pageCount, pageTexts.length), endPage);

  const pages: PdfExtractedPage[] = [];
  for (let p = clampedStart; p <= clampedEnd; p += 1) {
    pages.push({
      pageNumber: p,
      text: pageTexts[p - 1] ?? '',
    });
  }

  return { pageCount, pages };
}

// ============================================================================
// 4. PURE-TYPESCRIPT OPENXML (ZIP + XLSX + DOCX) READER & WRITER
// ============================================================================

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    const byte = buf[i] ?? 0;
    c = ((CRC32_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipWriteEntry {
  name: string;
  data: Buffer;
}

export function createZipArchive(entries: readonly ZipWriteEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  // Valid MS-DOS date/time: 2026-01-01 00:00:00
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of entries) {
    const cleanName = entry.name.replaceAll('\\', '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const uncompressed = entry.data;
    const crc = computeCrc32(uncompressed);
    const useDeflate = uncompressed.length > 0;
    const compressed = useDeflate ? deflateRawSync(uncompressed, { level: 6 }) : uncompressed;
    const method = useDeflate ? 8 : 0;
    const gpFlags = /[^\x20-\x7e]/.test(cleanName) ? 0x0800 : 0x0000;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
    localHeader.writeUInt16LE(gpFlags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central file header signature
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(gpFlags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra field length
    centralHeader.writeUInt16LE(0, 32); // File comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE(0, 38); // External file attributes
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header

    localParts.push(localHeader, nameBuf, compressed);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Number of this disk
  eocd.writeUInt16LE(0, 6); // Disk where CD starts
  eocd.writeUInt16LE(entries.length, 8); // Entries on this disk
  eocd.writeUInt16LE(entries.length, 10); // Total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12); // Size of central directory
  eocd.writeUInt32LE(offset, 16); // Offset of start of central directory
  eocd.writeUInt16LE(0, 20); // Comment length

  const archiveParts: Buffer[] = [...localParts, centralDirBuf, eocd];
  return Buffer.concat(archiveParts);
}

export function readZipArchive(zipBuffer: Buffer): Map<string, Buffer> {
  if (zipBuffer.length < 22) {
    throw new Error('Invalid ZIP/OpenXML archive: file is smaller than 22 bytes.');
  }

  // Locate End of Central Directory (0x06054b50) scanning backwards from the end.
  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBuffer.length - 65557);
  for (let pos = zipBuffer.length - 22; pos >= minSearch; pos -= 1) {
    if (zipBuffer.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = zipBuffer.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen <= zipBuffer.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP/OpenXML archive: End of Central Directory signature not found.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const files = new Map<string, Buffer>();
  let totalUncompressed = 0;
  let ptr = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (ptr + 46 > zipBuffer.length || zipBuffer.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('Invalid ZIP/OpenXML Central Directory entry header.');
    }
    const method = zipBuffer.readUInt16LE(ptr + 10);
    const compressedSize = zipBuffer.readUInt32LE(ptr + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(ptr + 24);
    const nameLen = zipBuffer.readUInt16LE(ptr + 28);
    const extraLen = zipBuffer.readUInt16LE(ptr + 30);
    const commentLen = zipBuffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(ptr + 42);

    const nameEnd = ptr + 46 + nameLen;
    if (nameEnd > zipBuffer.length) {
      throw new Error('Truncated ZIP Central Directory entry filename.');
    }
    const rawName = zipBuffer.toString('utf8', ptr + 46, nameEnd).replaceAll('\\', '/').replace(/^\/+/, '');
    ptr = nameEnd + extraLen + commentLen;

    if (rawName.endsWith('/') || rawName.length === 0) continue;
    if (rawName.split('/').includes('..')) {
      throw new Error(`Unsafe ZIP entry path rejected: ${rawName}`);
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP archive exceeds 128 MB uncompressed safety limit.');
    }

    if (localHeaderOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP Local File Header for entry "${rawName}".`);
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) {
      throw new Error(`Truncated compressed payload for ZIP entry "${rawName}".`);
    }

    const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      content = Buffer.from(compressedSlice);
    } else if (method === 8) {
      content = inflateRawSync(compressedSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} in "${rawName}".`);
    }
    if (content.length > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error('Decompressed ZIP entry exceeds safety limit.');
    }
    files.set(rawName, content);
  }

  return files;
}

function escapeXml(value: string): string {
  // Strip illegal XML 1.0 control characters (preserve \t, \n, \r).
  let cleaned = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd)
    ) {
      cleaned += value[i] ?? '';
    }
  }
  return cleaned
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function unescapeXml(value: string): string {
  const decodedEntities = decodeHtmlEntities(value);
  // Decode OpenXML _xHHHH_ escaped sequences
  return decodedEntities.replace(/_x([0-9a-fA-F]{4})_/g, (_m, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function colIndexToLetters(col0: number): string {
  let n = col0 + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function colLettersToIndex(letters: string): number {
  let col = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    const code = upper.charCodeAt(i);
    if (code < 65 || code > 90) continue;
    col = col * 26 + (code - 64);
  }
  return Math.max(0, col - 1);
}

function parseCellRef(ref: string): { col: number; row: number } | null {
  const m = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
  if (m?.[1] === undefined || m[2] === undefined) return null;
  const col = colLettersToIndex(m[1]);
  const row = Number.parseInt(m[2], 10);
  if (!Number.isInteger(row) || row < 1) return null;
  return { col, row };
}

function sanitizeSheetName(rawName: string, index: number, used: Set<string>): string {
  const cleaned = rawName
    .replace(/[:\\/?*[\]]/g, '_')
    .trim()
    .slice(0, 31);
  const base = cleaned.length > 0 ? cleaned : `Sheet${index + 1}`;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    const tag = `_${suffix}`;
    candidate = `${base.slice(0, Math.max(1, 31 - tag.length))}${tag}`;
    suffix += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

export function writeXlsxBuffer(
  sheets: ReadonlyArray<{ name: string; rows: ReadonlyArray<ReadonlyArray<XlsxCellInput>> }>,
): Buffer {
  if (sheets.length === 0) {
    throw new Error('xlsx_write requires at least one sheet in `sheets`.');
  }

  const usedNames = new Set<string>();
  const normalizedSheets = sheets.map((s, idx) => ({
    name: sanitizeSheetName(s.name, idx, usedNames),
    rows: s.rows,
  }));

  const entries: ZipWriteEntry[] = [];

  const worksheetOverrides = normalizedSheets
    .map(
      (_s, idx) =>
        `  <Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
    .join('\n');

  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '  <Default Extension="xml" ContentType="application/xml"/>',
    '  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    worksheetOverrides,
    '</Types>',
  ].join('\n');

  const rootRelsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>',
    '</Relationships>',
  ].join('\n');

  const workbookSheetNodes = normalizedSheets
    .map(
      (s, idx) =>
        `    <sheet name="${escapeXml(s.name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`,
    )
    .join('\n');

  const workbookXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
    '  <sheets>',
    workbookSheetNodes,
    '  </sheets>',
    '</workbook>',
  ].join('\n');

  const workbookRelNodes = [
    ...normalizedSheets.map(
      (_s, idx) =>
        `  <Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`,
    ),
    `  <Relationship Id="rId${normalizedSheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
  ].join('\n');

  const workbookRelsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    workbookRelNodes,
    '</Relationships>',
  ].join('\n');

  const stylesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>',
    '  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>',
    '  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>',
    '  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
    '  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>',
    '</styleSheet>',
  ].join('\n');

  entries.push(
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRelsXml, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
  );

  for (let sIdx = 0; sIdx < normalizedSheets.length; sIdx += 1) {
    const sheet = normalizedSheets[sIdx];
    if (sheet === undefined) continue;
    let maxColIndex = 0;
    const rowXmlLines: string[] = [];

    for (let rIdx = 0; rIdx < sheet.rows.length; rIdx += 1) {
      const row = sheet.rows[rIdx];
      if (row === undefined) continue;
      const rowNum = rIdx + 1;
      const cellXmlParts: string[] = [];

      for (let cIdx = 0; cIdx < row.length; cIdx += 1) {
        if (cIdx > maxColIndex) maxColIndex = cIdx;
        const cell = row[cIdx];
        if (cell === null || cell === undefined) continue;

        const ref = `${colIndexToLetters(cIdx)}${rowNum}`;
        if (typeof cell === 'string') {
          cellXmlParts.push(
            `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell)}</t></is></c>`,
          );
        } else if (typeof cell === 'number') {
          if (Number.isFinite(cell)) {
            cellXmlParts.push(`<c r="${ref}"><v>${cell}</v></c>`);
          } else {
            cellXmlParts.push(
              `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(cell))}</t></is></c>`,
            );
          }
        } else if (typeof cell === 'boolean') {
          cellXmlParts.push(`<c r="${ref}" t="b"><v>${cell ? 1 : 0}</v></c>`);
        } else if (typeof cell === 'object' && typeof cell.formula === 'string') {
          const cleanExpr = cell.formula.trim().replace(/^=+/, '');
          if (typeof cell.value === 'string') {
            cellXmlParts.push(
              `<c r="${ref}" t="str"><f>${escapeXml(cleanExpr)}</f><v>${escapeXml(cell.value)}</v></c>`,
            );
          } else if (typeof cell.value === 'number' && Number.isFinite(cell.value)) {
            cellXmlParts.push(`<c r="${ref}"><f>${escapeXml(cleanExpr)}</f><v>${cell.value}</v></c>`);
          } else {
            cellXmlParts.push(`<c r="${ref}"><f>${escapeXml(cleanExpr)}</f></c>`);
          }
        }
      }

      rowXmlLines.push(`    <row r="${rowNum}">${cellXmlParts.join('')}</row>`);
    }

    const lastRef =
      sheet.rows.length > 0
        ? `${colIndexToLetters(maxColIndex)}${sheet.rows.length}`
        : 'A1';
    const dimRef = lastRef === 'A1' ? 'A1' : `A1:${lastRef}`;

    const sheetXml = [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
      `  <dimension ref="${dimRef}"/>`,
      '  <sheetData>',
      ...rowXmlLines,
      '  </sheetData>',
      '</worksheet>',
    ].join('\n');

    entries.push({
      name: `xl/worksheets/sheet${sIdx + 1}.xml`,
      data: Buffer.from(sheetXml, 'utf8'),
    });
  }

  return createZipArchive(entries);
}

function parseXmlAttr(attrs: string, attrName: string): string | undefined {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const m = re.exec(attrs);
  const val = m?.[1] ?? m?.[2];
  return val !== undefined ? unescapeXml(val) : undefined;
}

function extractXmlTextRuns(xmlFragment: string, tagLocalName: string): string {
  const re = new RegExp(
    `<(?:[A-Za-z0-9_]+:)?${tagLocalName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_]+:)?${tagLocalName}>`,
    'g',
  );
  const parts: string[] = [];
  for (const m of xmlFragment.matchAll(re)) {
    if (m[1] !== undefined) {
      parts.push(unescapeXml(m[1]));
    }
  }
  return parts.join('');
}

export function readXlsxBuffer(xlsxBuffer: Buffer): {
  sheets: XlsxSheetReadResult[];
} {
  const archive = readZipArchive(xlsxBuffer);

  // Parse sharedStrings.xml if present.
  const sharedStrings: string[] = [];
  const sharedStringsBuf = archive.get('xl/sharedStrings.xml');
  if (sharedStringsBuf !== undefined) {
    const ssXml = sharedStringsBuf.toString('utf8');
    const siRegex = /<(?:[A-Za-z0-9_]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?si>/g;
    for (const m of ssXml.matchAll(siRegex)) {
      sharedStrings.push(extractXmlTextRuns(m[1] ?? '', 't'));
    }
  }

  // Parse xl/_rels/workbook.xml.rels to map rId -> worksheet archive path.
  const relTargets = new Map<string, string>();
  const relsBuf = archive.get('xl/_rels/workbook.xml.rels');
  if (relsBuf !== undefined) {
    const relsXml = relsBuf.toString('utf8');
    const relRegex = /<(?:\w+:)?Relationship\b([^>]*)\/?>/g;
    for (const m of relsXml.matchAll(relRegex)) {
      const attrs = m[1] ?? '';
      const id = parseXmlAttr(attrs, 'Id');
      const target = parseXmlAttr(attrs, 'Target');
      if (id !== undefined && target !== undefined) {
        const cleanTarget = target.startsWith('/')
          ? target.replace(/^\/+/, '')
          : `xl/${target.replace(/^\.\//, '')}`;
        relTargets.set(id, cleanTarget);
      }
    }
  }

  // Parse xl/workbook.xml for ordered sheet names & relationship IDs.
  const workbookBuf = archive.get('xl/workbook.xml');
  const sheetEntries: Array<{ name: string; path: string }> = [];

  if (workbookBuf !== undefined) {
    const wbXml = workbookBuf.toString('utf8');
    const sheetRegex = /<(?:\w+:)?sheet\b([^>]*)\/?>/g;
    let idx = 0;
    for (const m of wbXml.matchAll(sheetRegex)) {
      const attrs = m[1] ?? '';
      const name = parseXmlAttr(attrs, 'name') ?? `Sheet${idx + 1}`;
      const rId = parseXmlAttr(attrs, 'r:id') ?? parseXmlAttr(attrs, 'id');
      const resolvedPath =
        (rId !== undefined ? relTargets.get(rId) : undefined) ??
        `xl/worksheets/sheet${idx + 1}.xml`;
      sheetEntries.push({ name, path: resolvedPath });
      idx += 1;
    }
  }

  if (sheetEntries.length === 0) {
    const fallbackPaths = [...archive.keys()]
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort();
    for (const [idx, path] of fallbackPaths.entries()) {
      sheetEntries.push({ name: `Sheet${idx + 1}`, path });
    }
  }

  const sheets: XlsxSheetReadResult[] = [];

  for (const sheetMeta of sheetEntries) {
    const wsBuf = archive.get(sheetMeta.path);
    if (wsBuf === undefined) {
      sheets.push({ name: sheetMeta.name, rowCount: 0, rows: [], formulas: [] });
      continue;
    }

    const wsXml = wsBuf.toString('utf8');
    const rows: XlsxCellValue[][] = [];
    const formulas: XlsxFormulaEntry[] = [];

    const rowRegex = /<(?:\w+:)?row\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?row>/g;
    let autoRow = 0;
    for (const rowMatch of wsXml.matchAll(rowRegex)) {
      const rowAttrs = rowMatch[1] ?? '';
      const rowBody = rowMatch[2] ?? '';
      const explicitRow = Number.parseInt(parseXmlAttr(rowAttrs, 'r') ?? '', 10);
      const rowNum = Number.isInteger(explicitRow) && explicitRow >= 1 ? explicitRow : autoRow + 1;
      autoRow = rowNum;

      while (rows.length < rowNum) {
        rows.push([]);
      }
      const currentRow = rows[rowNum - 1];
      if (currentRow === undefined) continue;

      // Match both self-closing <c .../> and <c ...>...</c>
      const cellRegex = /<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g;
      let autoCol = 0;
      for (const cellMatch of rowBody.matchAll(cellRegex)) {
        const cellAttrs = cellMatch[1] ?? '';
        const cellInner = cellMatch[2] ?? '';
        const refAttr = parseXmlAttr(cellAttrs, 'r');
        const parsedRef = refAttr !== undefined ? parseCellRef(refAttr) : null;
        const colIdx = parsedRef !== null ? parsedRef.col : autoCol;
        autoCol = colIdx + 1;
        const cellRef = refAttr ?? `${colIndexToLetters(colIdx)}${rowNum}`;
        const cellType = parseXmlAttr(cellAttrs, 't') ?? '';

        while (currentRow.length <= colIdx) {
          currentRow.push(null);
        }

        const fMatch = /<(?:\w+:)?f\b[^>]*>([\s\S]*?)<\/(?:\w+:)?f>/.exec(cellInner);
        const vMatch = /<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/.exec(cellInner);
        const isMatch = /<(?:\w+:)?is\b[^>]*>([\s\S]*?)<\/(?:\w+:)?is>/.exec(cellInner);

        const rawFormula = fMatch?.[1] !== undefined ? unescapeXml(fMatch[1]).trim() : undefined;
        const rawValue = vMatch?.[1] !== undefined ? unescapeXml(vMatch[1]) : undefined;

        let parsedVal: XlsxCellValue = null;
        if (cellType === 'inlineStr') {
          parsedVal = isMatch?.[1] !== undefined ? extractXmlTextRuns(isMatch[1], 't') : '';
        } else if (cellType === 's') {
          const ssIndex = Number.parseInt(rawValue ?? '', 10);
          parsedVal = Number.isInteger(ssIndex) ? (sharedStrings[ssIndex] ?? '') : '';
        } else if (cellType === 'b') {
          const trimmedV = (rawValue ?? '').trim().toLowerCase();
          parsedVal = trimmedV === '1' || trimmedV === 'true';
        } else if (cellType === 'str' || cellType === 'e') {
          parsedVal = rawValue ?? '';
        } else if (rawValue !== undefined) {
          const num = Number(rawValue.trim());
          parsedVal = Number.isFinite(num) && rawValue.trim().length > 0 ? num : rawValue;
        }

        if (rawFormula !== undefined && rawFormula.length > 0) {
          const cleanExpr = rawFormula.replace(/^=+/, '');
          const normalizedFormula = `=${cleanExpr}`;
          formulas.push({
            cell: cellRef,
            row: rowNum,
            column: colIdx + 1,
            formula: normalizedFormula,
            expression: cleanExpr,
            ...(parsedVal !== null ? { value: parsedVal } : {}),
          });
          currentRow[colIdx] = parsedVal !== null ? parsedVal : normalizedFormula;
        } else {
          currentRow[colIdx] = parsedVal;
        }
      }
    }

    sheets.push({
      name: sheetMeta.name,
      rowCount: rows.length,
      rows,
      formulas,
    });
  }

  return { sheets };
}

function buildWordRunXml(text: string, opts?: { bold?: boolean; halfPtSize?: number }): string {
  const rPrParts: string[] = [];
  if (opts?.bold === true) rPrParts.push('<w:b/><w:bCs/>');
  if (opts?.halfPtSize !== undefined) {
    rPrParts.push(`<w:sz w:val="${opts.halfPtSize}"/><w:szCs w:val="${opts.halfPtSize}"/>`);
  }
  const rPr = rPrParts.length > 0 ? `<w:rPr>${rPrParts.join('')}</w:rPr>` : '';

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const innerParts: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) innerParts.push('<w:br/>');
    const lineText = lines[i] ?? '';
    innerParts.push(`<w:t xml:space="preserve">${escapeXml(lineText)}</w:t>`);
  }
  return `<w:r>${rPr}${innerParts.join('')}</w:r>`;
}

export function writeDocxBuffer(options: {
  title?: string;
  blocks?: readonly DocxBlockInput[];
}): Buffer {
  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '  <Default Extension="xml" ContentType="application/xml"/>',
    '  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    '  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
    '</Types>',
  ].join('\n');

  const rootRelsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
    '</Relationships>',
  ].join('\n');

  const docRelsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    '</Relationships>',
  ].join('\n');

  const stylesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    '  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>',
    '  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>',
    '  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>',
    '  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>',
    '</w:styles>',
  ].join('\n');

  const bodyElements: string[] = [];

  if (options.title !== undefined && options.title.trim().length > 0) {
    bodyElements.push(
      `    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${buildWordRunXml(options.title, { bold: true, halfPtSize: 36 })}</w:p>`,
    );
  }

  for (const block of options.blocks ?? []) {
    if (block.type === 'heading') {
      const level = block.level ?? 1;
      const halfPtSize = level === 1 ? 32 : level === 2 ? 28 : 24;
      bodyElements.push(
        `    <w:p><w:pPr><w:pStyle w:val="Heading${level}"/></w:pPr>${buildWordRunXml(block.text, { bold: true, halfPtSize })}</w:p>`,
      );
    } else if (block.type === 'paragraph') {
      bodyElements.push(`    <w:p>${buildWordRunXml(block.text)}</w:p>`);
    } else if (block.type === 'table') {
      const colCount = Math.max(
        1,
        block.headers?.length ?? 0,
        ...block.rows.map((r) => r.length),
      );

      const bordersXml = [
        '<w:tblPr>',
        '  <w:tblW w:w="5000" w:type="pct"/>',
        '  <w:tblBorders>',
        '    <w:top w:val="single" w:sz="4" w:space="0" w:color="94A3B8"/>',
        '    <w:left w:val="single" w:sz="4" w:space="0" w:color="94A3B8"/>',
        '    <w:bottom w:val="single" w:sz="4" w:space="0" w:color="94A3B8"/>',
        '    <w:right w:val="single" w:sz="4" w:space="0" w:color="94A3B8"/>',
        '    <w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>',
        '    <w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>',
        '  </w:tblBorders>',
        '</w:tblPr>',
      ].join('');

      const tableRowsXml: string[] = [];
      if (block.headers !== undefined && block.headers.length > 0) {
        const headerCells: string[] = [];
        for (let c = 0; c < colCount; c += 1) {
          const cellText = block.headers[c] ?? '';
          headerCells.push(
            `<w:tc><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/></w:tcPr><w:p>${buildWordRunXml(cellText, { bold: true })}</w:p></w:tc>`,
          );
        }
        tableRowsXml.push(`<w:tr><w:trPr><w:tblHeader/></w:trPr>${headerCells.join('')}</w:tr>`);
      }

      for (const row of block.rows) {
        const dataCells: string[] = [];
        for (let c = 0; c < colCount; c += 1) {
          const cellText = row[c] ?? '';
          dataCells.push(`<w:tc><w:p>${buildWordRunXml(cellText)}</w:p></w:tc>`);
        }
        tableRowsXml.push(`<w:tr>${dataCells.join('')}</w:tr>`);
      }

      if (tableRowsXml.length === 0) {
        tableRowsXml.push('<w:tr><w:tc><w:p/></w:tc></w:tr>');
      }

      bodyElements.push(`    <w:tbl>${bordersXml}${tableRowsXml.join('')}</w:tbl>`);
    }
  }

  if (bodyElements.length === 0) {
    bodyElements.push('    <w:p/>');
  }

  const documentXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    '  <w:body>',
    ...bodyElements,
    '    <w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>',
    '  </w:body>',
    '</w:document>',
  ].join('\n');

  return createZipArchive([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(docRelsXml, 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
  ]);
}

function extractParagraphText(pInnerXml: string): string {
  // Preserve inline <w:t>, <w:tab/>, and <w:br/> / <w:cr/> tokens in document order.
  const tokenRegex =
    /<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>|<(?:\w+:)?(tab|br|cr)\b[^>]*\/?>/g;
  let out = '';
  for (const m of pInnerXml.matchAll(tokenRegex)) {
    if (m[1] !== undefined) {
      out += unescapeXml(m[1]);
    } else if (m[2] === 'tab') {
      out += '\t';
    } else if (m[2] === 'br' || m[2] === 'cr') {
      out += '\n';
    }
  }
  return out;
}

export function readDocxBuffer(docxBuffer: Buffer): DocxReadResult {
  const archive = readZipArchive(docxBuffer);
  const docBuf = archive.get('word/document.xml');
  if (docBuf === undefined) {
    throw new Error('Invalid .docx archive: missing word/document.xml.');
  }

  const docXml = docBuf.toString('utf8');
  const bodyMatch = /<(?:\w+:)?body\b[^>]*>([\s\S]*?)<\/(?:\w+:)?body>/.exec(docXml);
  const bodyXml = bodyMatch?.[1] ?? docXml;

  const paragraphs: string[] = [];
  const headings: Array<{ level: number; text: string }> = [];
  const tables: DocxReadTable[] = [];
  const fullTextBlocks: string[] = [];

  // Walk top-level <w:tbl> and <w:p> inside <w:body> without double-counting <w:p> inside table cells.
  let pos = 0;
  while (pos < bodyXml.length) {
    const nextP = bodyXml.slice(pos).search(/<(?:\w+:)?p(?:\s|>|\/)/);
    const nextTbl = bodyXml.slice(pos).search(/<(?:\w+:)?tbl(?:\s|>)/);

    if (nextP === -1 && nextTbl === -1) break;

    const absP = nextP === -1 ? Number.POSITIVE_INFINITY : pos + nextP;
    const absTbl = nextTbl === -1 ? Number.POSITIVE_INFINITY : pos + nextTbl;

    if (absTbl < absP) {
      // Find matching </w:tbl> supporting nested tables if any.
      let depth = 0;
      let cursor = absTbl;
      const tblTagRe = /<(\/?)(?:\w+:)?tbl(?:\s[^>]*)?>/g;
      tblTagRe.lastIndex = absTbl;
      let endTbl = bodyXml.length;

      for (let tm = tblTagRe.exec(bodyXml); tm !== null; tm = tblTagRe.exec(bodyXml)) {
        if (tm[1] === '/') {
          depth -= 1;
          if (depth <= 0) {
            endTbl = tm.index + tm[0].length;
            break;
          }
        } else if (!tm[0].endsWith('/>')) {
          depth += 1;
        }
        cursor = tm.index + tm[0].length;
      }
      void cursor;

      const tblXml = bodyXml.slice(absTbl, endTbl);
      const parsedTable = parseDocxTableXml(tblXml);
      if (parsedTable !== null) {
        tables.push(parsedTable);
        const mdLines: string[] = [];
        if (parsedTable.headers !== undefined) {
          mdLines.push(parsedTable.headers.join('\t'));
        }
        for (const r of parsedTable.rows) {
          mdLines.push(r.join('\t'));
        }
        if (mdLines.length > 0) fullTextBlocks.push(mdLines.join('\n'));
      }
      pos = endTbl;
    } else {
      // Parse single top-level <w:p .../> or <w:p ...>...</w:p>
      const selfCloseMatch = /^<(?:\w+:)?p(?:\s[^>]*)?\/>/.exec(bodyXml.slice(absP));
      if (selfCloseMatch !== null) {
        pos = absP + selfCloseMatch[0].length;
        continue;
      }
      const closeMatch = /<\/(?:\w+:)?p>/.exec(bodyXml.slice(absP));
      if (closeMatch === null) {
        break;
      }
      const endP = absP + closeMatch.index + closeMatch[0].length;
      const pXml = bodyXml.slice(absP, endP);
      const text = extractParagraphText(pXml).trim();

      if (text.length > 0) {
        paragraphs.push(text);
        fullTextBlocks.push(text);

        const styleMatch = /<(?:\w+:)?pStyle\b[^>]*\b(?:\w+:)?val\s*=\s*["']([^"']+)["']/i.exec(pXml);
        const styleVal = styleMatch?.[1] ?? '';
        const hMatch = /^heading\s*([1-6])$/i.exec(styleVal);
        if (hMatch?.[1] !== undefined) {
          headings.push({ level: Number.parseInt(hMatch[1], 10), text });
        }
      }
      pos = endP;
    }
  }

  return {
    text: fullTextBlocks.join('\n\n'),
    paragraphs,
    headings,
    tables,
  };
}

function parseDocxTableXml(tblXml: string): DocxReadTable | null {
  const trRegex = /<(?:\w+:)?tr\b[^>]*>([\s\S]*?)<\/(?:\w+:)?tr>/g;
  const allRows: Array<{ isHeader: boolean; cells: string[] }> = [];
  let maxCols = 0;

  for (const trMatch of tblXml.matchAll(trRegex)) {
    const trInner = trMatch[1] ?? '';
    const isHeader = /<(?:\w+:)?tblHeader\b/.test(trInner);
    const tcRegex = /<(?:\w+:)?tc\b[^>]*>([\s\S]*?)<\/(?:\w+:)?tc>/g;
    const cells: string[] = [];

    for (const tcMatch of trInner.matchAll(tcRegex)) {
      const tcInner = tcMatch[1] ?? '';
      const pMatches = [...tcInner.matchAll(/<(?:\w+:)?p\b[^>]*>([\s\S]*?)<\/(?:\w+:)?p>/g)];
      const cellLines = pMatches
        .map((pm) => extractParagraphText(pm[1] ?? '').trim())
        .filter((s) => s.length > 0);
      cells.push(cellLines.join('\n'));
    }

    if (cells.length > maxCols) maxCols = cells.length;
    allRows.push({ isHeader, cells });
  }

  if (allRows.length === 0) return null;

  const firstRow = allRows[0];
  const hasHeader = firstRow !== undefined && firstRow.isHeader;
  const headers = hasHeader ? firstRow.cells : undefined;
  const dataRows = (hasHeader ? allRows.slice(1) : allRows).map((r) => r.cells);

  return {
    ...(headers !== undefined ? { headers } : {}),
    rows: dataRows,
    rowCount: allRows.length,
    columnCount: maxCols,
  };
}

// ============================================================================
// 5. ZOD INPUT SCHEMAS & PUBLIC TOOL FACTORY
// ============================================================================

const visionOcrInputSchema = z.strictObject({
  imagePath: z.string().min(1).max(1024),
  language: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_+.-]+$/)
    .optional(),
  targetQuery: z.string().min(1).max(512).optional(),
  timeoutMs: z.int().min(100).max(MAX_OCR_TIMEOUT_MS).optional(),
});

const webSearchInputSchema = z.strictObject({
  query: z.string().min(1).max(1000),
  maxResults: z.int().min(1).max(25).optional(),
  region: z.string().min(2).max(16).optional(),
  searxngUrl: z.string().min(1).max(2048).optional(),
});

const webFetchCleanInputSchema = z.strictObject({
  url: z.string().min(1).max(4096),
  maxChars: z.int().min(100).max(200_000).optional(),
  allowLocalhost: z.boolean().optional(),
  extractLinks: z.boolean().optional(),
});

const pdfReadDeepInputSchema = z.strictObject({
  path: z.string().min(1).max(1024),
  startPage: z.int().min(1).max(10_000).optional(),
  endPage: z.int().min(1).max(10_000).optional(),
  maxChars: z.int().min(100).max(500_000).optional(),
});

const xlsxCellSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.strictObject({
    formula: z.string().min(1).max(2048),
    value: z.union([z.number(), z.string()]).optional(),
  }),
]);

const docxBlockSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('heading'),
    level: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
    text: z.string().max(10_000),
  }),
  z.strictObject({
    type: z.literal('paragraph'),
    text: z.string().max(100_000),
  }),
  z.strictObject({
    type: z.literal('table'),
    headers: z.array(z.string().max(4000)).max(200).optional(),
    rows: z.array(z.array(z.string().max(10_000)).max(200)).max(5000),
  }),
]);

const officeWorkbookProInputSchema = z.strictObject({
  action: z.enum(['xlsx_read', 'xlsx_write', 'docx_read', 'docx_write']),
  path: z.string().min(1).max(1024),
  sheets: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(64),
        rows: z.array(z.array(xlsxCellSchema).max(512)).max(20_000),
      }),
    )
    .min(1)
    .max(64)
    .optional(),
  title: z.string().max(1000).optional(),
  blocks: z.array(docxBlockSchema).max(5000).optional(),
});

export function sensoryVisionWebOfficeTools(
  deps: SensoryVisionWebOfficeDeps = {},
): ToolDefinition[] {
  const execFileFn = deps.execFile ?? defaultSensoryExecFile;
  const fetchFn: SensoryFetchFn = deps.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const effectiveDnsLookup: DnsLookupFn | undefined =
    deps.dnsLookupFn ??
    (deps.fetchFn === undefined
      ? (hostname: string) => dnsLookup(hostname, { all: true, verbatim: true })
      : undefined);
  const effectivePlatform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const tesseractBin = (deps.tesseractBin ?? env.TESSERACT_BIN ?? 'tesseract').trim() || 'tesseract';
  const powershellBin =
    (deps.powershellBin ?? env.POWERSHELL_BIN ?? 'powershell.exe').trim() || 'powershell.exe';
  const pdftotextBin = (deps.pdftotextBin ?? env.PDFTOTEXT_BIN ?? 'pdftotext').trim() || 'pdftotext';
  const pythonBin =
    (deps.pythonBin ?? (effectivePlatform === 'win32' ? 'python' : 'python3')).trim() ||
    (effectivePlatform === 'win32' ? 'python' : 'python3');

  return [
    // -------------------------------------------------------------------------
    // 1. vision_ocr
    // -------------------------------------------------------------------------
    defineTool({
      name: 'vision_ocr',
      description:
        'Multi-engine cross-platform OCR and UI coordinate grounding (Tesseract TSV -> Windows.Media.Ocr WinRT -> pure-TS PNG visual layout grid fallback). Returns word/line bounding boxes and clickX/clickY coordinates for targetQuery.',
      group: 'sensory',
      mutates: false,
      risk: 'LOW',
      inputSchema: z.toJSONSchema(visionOcrInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
        const parsed = visionOcrInputSchema.safeParse(args);
        if (!parsed.success) {
          return failResult(`Invalid vision_ocr input: ${parsed.error.message}`);
        }
        try {
          const absPath = resolveWorkspacePath(parsed.data.imagePath, ctx, false);
          if (!existsSync(absPath) || !statSync(absPath).isFile()) {
            return failResult(`Image file does not exist: ${parsed.data.imagePath}`);
          }

          const relPath = workspaceRel(absPath, ctx.projectRoot);
          const requestedLang = parsed.data.language ?? 'eng+vie';
          const timeout = parsed.data.timeoutMs ?? DEFAULT_OCR_TIMEOUT_MS;
          const execOpts: SensoryExecOptions = {
            timeout,
            maxBuffer: 16 * 1024 * 1024,
            ...(ctx.control?.signal !== undefined ? { signal: ctx.control.signal } : {}),
            env,
          };

          // Engine 1: Tesseract CLI (with fallback from eng+vie -> eng if vie language pack is absent)
          let ocrOutput: {
            engine: 'tesseract' | 'windows-media-ocr';
            languageUsed: string;
            text: string;
            words: OcrBoundingBox[];
            lines: OcrBoundingBox[];
            indexedLines: IndexedOcrLine[];
          } | null = null;

          try {
            const res = await execFileFn(
              tesseractBin,
              [absPath, 'stdout', '-l', requestedLang, 'tsv'],
              execOpts,
            );
            const parsedTsv = parseTesseractTsv(res.stdout);
            ocrOutput = {
              engine: 'tesseract',
              languageUsed: requestedLang,
              ...parsedTsv,
            };
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT' && requestedLang !== 'eng') {
              try {
                const retryRes = await execFileFn(
                  tesseractBin,
                  [absPath, 'stdout', '-l', 'eng', 'tsv'],
                  execOpts,
                );
                const parsedTsv = parseTesseractTsv(retryRes.stdout);
                ocrOutput = {
                  engine: 'tesseract',
                  languageUsed: 'eng',
                  ...parsedTsv,
                };
              } catch {
                // Fall through to Engine 2 / Engine 3.
              }
            }
          }

          // Engine 2: Windows Native Windows.Media.Ocr via PowerShell when platform === 'win32'
          if (ocrOutput === null && effectivePlatform === 'win32') {
            try {
              const psRes = await execFileFn(
                powershellBin,
                [
                  '-NoProfile',
                  '-NonInteractive',
                  '-ExecutionPolicy',
                  'Bypass',
                  '-Command',
                  WINDOWS_WINRT_OCR_PS_SCRIPT,
                ],
                {
                  ...execOpts,
                  env: {
                    ...env,
                    FF_OCR_IMAGE_PATH: absPath,
                  },
                },
              );
              const parsedWinRt = parseWinRtOcrJson(psRes.stdout);
              ocrOutput = {
                engine: 'windows-media-ocr',
                languageUsed: 'winrt-auto',
                ...parsedWinRt,
              };
            } catch {
              // Fall through to Engine 3.
            }
          }

          if (ocrOutput !== null) {
            const matches =
              parsed.data.targetQuery !== undefined
                ? locateOcrTargetMatches(
                    parsed.data.targetQuery,
                    ocrOutput.words,
                    ocrOutput.indexedLines,
                  )
                : [];
            const topMatch = matches[0];

            return {
              ok: true,
              data: {
                imagePath: relPath,
                engine: ocrOutput.engine,
                ocrAvailable: true,
                language: ocrOutput.languageUsed,
                text: ocrOutput.text,
                wordCount: ocrOutput.words.length,
                lineCount: ocrOutput.lines.length,
                words: ocrOutput.words,
                lines: ocrOutput.lines,
                ...(parsed.data.targetQuery !== undefined
                  ? {
                      targetQuery: parsed.data.targetQuery,
                      matches,
                      ...(topMatch !== undefined
                        ? {
                            topMatch,
                            clickX: topMatch.centerX,
                            clickY: topMatch.centerY,
                          }
                        : {}),
                    }
                  : {}),
              },
            };
          }

          // Engine 3: Pure-TS PNG Visual Region & Contrast Grid Fallback via pngjs
          const rawBytes = readFileSync(absPath);
          const isPngSignature =
            rawBytes.length >= 8 &&
            rawBytes[0] === 0x89 &&
            rawBytes[1] === 0x50 &&
            rawBytes[2] === 0x4e &&
            rawBytes[3] === 0x47;

          if (isPngSignature) {
            const fallbackLayout = inspectPngLayoutFallback(rawBytes);
            return {
              ok: true,
              data: {
                imagePath: relPath,
                engine: 'png-layout-fallback',
                ocrAvailable: false,
                width: fallbackLayout.width,
                height: fallbackLayout.height,
                text: '',
                words: [],
                lines: [],
                matches: [],
                regions: fallbackLayout.regions,
                hint: 'Install tesseract-ocr for text recognition',
              },
            };
          }

          return {
            ok: true,
            data: {
              imagePath: relPath,
              engine: 'png-layout-fallback',
              ocrAvailable: false,
              width: 0,
              height: 0,
              text: '',
              words: [],
              lines: [],
              matches: [],
              regions: [],
              hint: 'Install tesseract-ocr for text recognition',
            },
          };
        } catch (error) {
          return failResult(error instanceof Error ? error.message : String(error));
        }
      },
    }),

    // -------------------------------------------------------------------------
    // 2. web_search
    // -------------------------------------------------------------------------
    defineTool({
      name: 'web_search',
      description:
        'Fast zero-Playwright web search via SearXNG JSON (when searxngUrl or FF_SEARXNG_URL is configured) or DuckDuckGo HTML endpoint with automatic uddg redirect unwrapping and entity decoding.',
      group: 'search',
      mutates: false,
      risk: 'LOW',
      annotations: { openWorldHint: true },
      inputSchema: z.toJSONSchema(webSearchInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
        const parsed = webSearchInputSchema.safeParse(args);
        if (!parsed.success) {
          return failResult(`Invalid web_search input: ${parsed.error.message}`);
        }
        try {
          const query = parsed.data.query.trim();
          const maxResults = parsed.data.maxResults ?? 8;
          const region = parsed.data.region ?? 'wt-wt';
          const configuredSearxng = (parsed.data.searxngUrl ?? env.FF_SEARXNG_URL ?? '').trim();
          const signal = buildTimeoutSignal(DEFAULT_WEB_SEARCH_TIMEOUT_MS, ctx.control?.signal);

          if (configuredSearxng.length > 0) {
            const searxCheck = await assertSafeOutboundUrl(
              configuredSearxng,
              false,
              effectiveDnsLookup,
            );
            if (searxCheck.blocked || searxCheck.parsedUrl === undefined) {
              return failResult(searxCheck.reason ?? `Blocked searxngUrl: ${configuredSearxng}`);
            }
            const searxBase = searxCheck.parsedUrl;
            const endpoint = new URL(`${searxBase.href.replace(/\/+$/, '')}/search`);
            endpoint.searchParams.set('q', query);
            endpoint.searchParams.set('format', 'json');
            endpoint.searchParams.set('language', region);

            const res = await fetchFn(endpoint.href, {
              method: 'GET',
              redirect: 'error',
              headers: {
                Accept: 'application/json',
                'User-Agent': BROWSER_USER_AGENT,
              },
              signal,
            });
            if (!res.ok) {
              return failResult(`SearXNG search failed with HTTP ${res.status}.`);
            }
            const payload = (await res.json()) as {
              results?: Array<Record<string, unknown>>;
            };
            const rawResults = Array.isArray(payload.results) ? payload.results : [];
            const results: WebSearchResultItem[] = [];

            for (const item of rawResults) {
              if (results.length >= maxResults) break;
              const url = typeof item.url === 'string' ? item.url.trim() : '';
              const title = typeof item.title === 'string' ? stripTagsToPlain(item.title) : '';
              const snippet =
                typeof item.content === 'string'
                  ? stripTagsToPlain(item.content)
                  : typeof item.snippet === 'string'
                    ? stripTagsToPlain(item.snippet)
                    : '';
              if (url.length === 0 || title.length === 0) continue;
              results.push({
                rank: results.length + 1,
                title,
                url,
                snippet,
              });
            }

            return {
              ok: true,
              data: {
                query,
                engine: 'searxng',
                count: results.length,
                results,
              },
            };
          }

          const ddgUrl = new URL('https://html.duckduckgo.com/html/');
          ddgUrl.searchParams.set('q', query);
          ddgUrl.searchParams.set('kl', region);

          const res = await fetchFn(ddgUrl.href, {
            method: 'GET',
            headers: {
              Accept: 'text/html,application/xhtml+xml',
              'Accept-Language': 'en-US,en;q=0.9,vi;q=0.8',
              'User-Agent': BROWSER_USER_AGENT,
            },
            signal,
          });

          if (!res.ok) {
            return failResult(`DuckDuckGo HTML search failed with HTTP ${res.status}.`);
          }

          const { buffer } = await readResponseBytesCapped(res, MAX_FETCH_BYTES);
          const html = buffer.toString('utf8');
          const results = parseDuckDuckGoHtml(html, maxResults);

          return {
            ok: true,
            data: {
              query,
              engine: 'duckduckgo-html',
              count: results.length,
              results,
            },
          };
        } catch (error) {
          return failResult(error instanceof Error ? error.message : String(error));
        }
      },
    }),

    // -------------------------------------------------------------------------
    // 3. web_fetch_clean
    // -------------------------------------------------------------------------
    defineTool({
      name: 'web_fetch_clean',
      description:
        'SSRF-hardened fast HTTP/HTTPS reader with 2 MB cap and pure-TypeScript Readability-style HTML-to-Markdown conversion (headings, links, code blocks, Markdown tables, JSON pretty-printing).',
      group: 'search',
      mutates: false,
      risk: 'LOW',
      annotations: { openWorldHint: true },
      inputSchema: z.toJSONSchema(webFetchCleanInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
        const parsed = webFetchCleanInputSchema.safeParse(args);
        if (!parsed.success) {
          return failResult(`Invalid web_fetch_clean input: ${parsed.error.message}`);
        }
        try {
          const allowLocalhost = parsed.data.allowLocalhost === true;
          const maxChars = parsed.data.maxChars ?? 24_000;
          const extractLinks = parsed.data.extractLinks === true;

          const initialCheck = await assertSafeOutboundUrl(
            parsed.data.url,
            allowLocalhost,
            effectiveDnsLookup,
          );
          if (initialCheck.blocked || initialCheck.parsedUrl === undefined) {
            return failResult(initialCheck.reason ?? 'Blocked URL');
          }

          const signal = buildTimeoutSignal(DEFAULT_WEB_FETCH_TIMEOUT_MS, ctx.control?.signal);
          let currentUrl = initialCheck.parsedUrl.href;
          let response: Response | null = null;

          for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
            const res = await fetchFn(currentUrl, {
              method: 'GET',
              redirect: 'manual',
              headers: {
                Accept:
                  'text/markdown,text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
                'User-Agent': BROWSER_USER_AGENT,
              },
              signal,
            });

            if (res.status >= 300 && res.status < 400) {
              const location = res.headers.get('location');
              if (location === null || location.trim().length === 0) {
                response = res;
                break;
              }
              if (hop === MAX_REDIRECT_HOPS) {
                return failResult(`Too many HTTP redirects (exceeded ${MAX_REDIRECT_HOPS}).`);
              }
              const resolvedNext = new URL(location, currentUrl).href;
              const redirectCheck = await assertSafeOutboundUrl(
                resolvedNext,
                allowLocalhost,
                effectiveDnsLookup,
              );
              if (redirectCheck.blocked || redirectCheck.parsedUrl === undefined) {
                return failResult(
                  redirectCheck.reason ?? `SSRF guard blocked redirect target: ${resolvedNext}`,
                );
              }
              currentUrl = redirectCheck.parsedUrl.href;
              continue;
            }

            // Re-validate final response URL if runtime followed redirects internally.
            if (res.url && res.url.length > 0) {
              const finalCheck = await assertSafeOutboundUrl(
                res.url,
                allowLocalhost,
                effectiveDnsLookup,
              );
              if (finalCheck.blocked) {
                return failResult(finalCheck.reason ?? 'SSRF guard blocked final response URL.');
              }
              currentUrl = finalCheck.parsedUrl?.href ?? currentUrl;
            }

            response = res;
            break;
          }

          if (response === null) {
            return failResult('Failed to obtain HTTP response.');
          }
          if (!response.ok) {
            return failResult(`HTTP ${response.status} while fetching ${currentUrl}`);
          }

          const { buffer, byteCapReached } = await readResponseBytesCapped(response, MAX_FETCH_BYTES);
          const rawText = buffer.toString('utf8');
          const contentType = (response.headers.get('content-type') ?? 'text/html').toLowerCase();

          let title = '';
          let formatted = '';
          let links: ExtractedWebLink[] = [];

          if (contentType.includes('application/json') || contentType.includes('+json')) {
            try {
              const parsedJson: unknown = JSON.parse(rawText);
              formatted = JSON.stringify(parsedJson, null, 2);
            } catch {
              formatted = rawText.replace(/\r\n/g, '\n').trim();
            }
          } else if (
            contentType.includes('text/html') ||
            contentType.includes('application/xhtml+xml') ||
            (!contentType.includes('text/plain') &&
              !contentType.includes('text/markdown') &&
              /^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(rawText))
          ) {
            const converted = htmlToCleanMarkdown(rawText, currentUrl, extractLinks);
            title = converted.title;
            formatted = converted.markdown;
            links = converted.links;
          } else {
            formatted = rawText
              .replace(/\r\n/g, '\n')
              .replace(/\n{3,}/g, '\n\n')
              .trim();
          }

          const truncatedByChars = formatted.length > maxChars;
          const content = truncatedByChars ? formatted.slice(0, maxChars) : formatted;
          const truncated = byteCapReached || truncatedByChars;

          return {
            ok: true,
            data: {
              url: currentUrl,
              status: response.status,
              contentType,
              title,
              content,
              charCount: content.length,
              totalChars: formatted.length,
              byteLength: buffer.byteLength,
              truncated,
              ...(extractLinks ? { links } : {}),
            },
          };
        } catch (error) {
          return failResult(error instanceof Error ? error.message : String(error));
        }
      },
    }),

    // -------------------------------------------------------------------------
    // 4. pdf_read_deep
    // -------------------------------------------------------------------------
    defineTool({
      name: 'pdf_read_deep',
      description:
        'Cross-platform 3-tier PDF reader (Tier 1: pdftotext -layout -> Tier 2: Python pypdf/PyPDF2 -> Tier 3: 100% Pure-TypeScript FlateDecode stream & Tj/TJ/UTF-16BE parser requiring zero external binaries).',
      group: 'media',
      mutates: false,
      risk: 'LOW',
      inputSchema: z.toJSONSchema(pdfReadDeepInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
        const parsed = pdfReadDeepInputSchema.safeParse(args);
        if (!parsed.success) {
          return failResult(`Invalid pdf_read_deep input: ${parsed.error.message}`);
        }
        try {
          const startPage = parsed.data.startPage ?? 1;
          const endPage = parsed.data.endPage ?? Math.max(20, startPage);
          const maxChars = parsed.data.maxChars ?? 40_000;

          if (endPage < startPage) {
            return failResult(`endPage (${endPage}) must be >= startPage (${startPage}).`);
          }

          const absPath = resolveWorkspacePath(parsed.data.path, ctx, false);
          if (!existsSync(absPath) || !statSync(absPath).isFile()) {
            return failResult(`PDF file does not exist: ${parsed.data.path}`);
          }

          const pdfBuffer = readFileSync(absPath);
          const headerProbe = pdfBuffer.subarray(0, Math.min(1024, pdfBuffer.length)).toString('latin1');
          if (!headerProbe.includes('%PDF-')) {
            return failResult(`File is not a valid PDF header (%PDF- missing): ${parsed.data.path}`);
          }

          const relPath = workspaceRel(absPath, ctx.projectRoot);
          const execOpts: SensoryExecOptions = {
            timeout: DEFAULT_PDF_TIMEOUT_MS,
            maxBuffer: 32 * 1024 * 1024,
            ...(ctx.control?.signal !== undefined ? { signal: ctx.control.signal } : {}),
            env,
          };

          let engineUsed: 'pdftotext' | 'pypdf' | 'pure-ts' = 'pure-ts';
          let pages: PdfExtractedPage[] | null = null;
          let pageCount: number | undefined;

          // Tier 1: pdftotext -layout -f <start> -l <end> <path> -
          try {
            const res = await execFileFn(
              pdftotextBin,
              ['-layout', '-f', String(startPage), '-l', String(endPage), absPath, '-'],
              execOpts,
            );
            const splitPages = res.stdout.replace(/\r\n/g, '\n').split('\f');
            if (splitPages.length > 1 && (splitPages[splitPages.length - 1] ?? '').trim() === '') {
              splitPages.pop();
            }
            pages = splitPages.map((raw, idx) => ({
              pageNumber: startPage + idx,
              text: raw.trim(),
            }));
            engineUsed = 'pdftotext';
          } catch {
            // Fall through to Tier 2.
          }

          // Tier 2: Python pypdf / PyPDF2 one-liner
          if (pages === null) {
            const pyScript = [
              'import json, sys',
              'try:',
              '    from pypdf import PdfReader',
              'except ImportError:',
              '    from PyPDF2 import PdfReader',
              'reader = PdfReader(sys.argv[1])',
              'total = len(reader.pages)',
              's = max(1, int(sys.argv[2]))',
              'e = min(total, int(sys.argv[3]))',
              'pages = [{"pageNumber": i + 1, "text": (reader.pages[i].extract_text() or "").strip()} for i in range(s - 1, e)] if s <= e else []',
              'print(json.dumps({"pageCount": total, "pages": pages}, ensure_ascii=False))',
            ].join('\n');

            try {
              const pyRes = await execFileFn(
                pythonBin,
                ['-c', pyScript, absPath, String(startPage), String(endPage)],
                execOpts,
              );
              const pyPayload = JSON.parse(pyRes.stdout.trim()) as {
                pageCount?: number;
                pages?: Array<{ pageNumber?: number; text?: string }>;
              };
              if (Array.isArray(pyPayload.pages)) {
                pages = pyPayload.pages.map((p, idx) => ({
                  pageNumber: typeof p.pageNumber === 'number' ? p.pageNumber : startPage + idx,
                  text: typeof p.text === 'string' ? p.text : '',
                }));
                if (typeof pyPayload.pageCount === 'number') {
                  pageCount = pyPayload.pageCount;
                }
                engineUsed = 'pypdf';
              }
            } catch {
              // Fall through to Tier 3.
            }
          }

          // Tier 3: 100% Pure-TypeScript PDF Parser Fallback
          if (pages === null) {
            const fallback = extractPdfPureTs(pdfBuffer, startPage, endPage);
            pages = fallback.pages;
            pageCount = fallback.pageCount;
            engineUsed = 'pure-ts';
          } else if (pageCount === undefined) {
            pageCount = Math.max(extractPdfPureTs(pdfBuffer, 1, 1).pageCount, pages.length);
          }

          const combinedText = pages
            .map((p) => `--- Page ${p.pageNumber} ---\n${p.text}`.trim())
            .join('\n\n');
          const truncated = combinedText.length > maxChars;
          const slicedText = truncated ? combinedText.slice(0, maxChars) : combinedText;

          return {
            ok: true,
            data: {
              path: relPath,
              engine: engineUsed,
              pageCount,
              startPage,
              endPage,
              pages,
              text: slicedText,
              charCount: slicedText.length,
              truncated,
            },
          };
        } catch (error) {
          return failResult(error instanceof Error ? error.message : String(error));
        }
      },
    }),

    // -------------------------------------------------------------------------
    // 5. office_workbook_pro
    // -------------------------------------------------------------------------
    defineTool({
      name: 'office_workbook_pro',
      description:
        '100% Pure-TypeScript OpenXML (.xlsx & .docx) reader and writer with zero LibreOffice/Python dependencies. Supports multi-sheet Excel formulas, Unicode strings, numbers, booleans, and structured Word headings, paragraphs, and bordered tables.',
      group: 'media',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(officeWorkbookProInputSchema, { target: 'draft-7' }),
      classifyCall: (args: Record<string, unknown>) => {
        const action = typeof args.action === 'string' ? args.action : '';
        if (action === 'xlsx_read' || action === 'docx_read') {
          return {
            name: 'office_workbook_pro',
            group: 'media',
            risk: 'LOW',
            mutates: false,
            governanceArgs: args,
          };
        }
        return {
          name: 'office_workbook_pro',
          group: 'media',
          risk: 'MEDIUM',
          mutates: true,
          governanceArgs: args,
        };
      },
      handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
        const parsed = officeWorkbookProInputSchema.safeParse(args);
        if (!parsed.success) {
          return failResult(`Invalid office_workbook_pro input: ${parsed.error.message}`);
        }
        try {
          const { action, path: rawPath } = parsed.data;
          const isWrite = action === 'xlsx_write' || action === 'docx_write';
          const absPath = resolveWorkspacePath(rawPath, ctx, isWrite);
          const relPath = workspaceRel(absPath, ctx.projectRoot);
          const ext = extname(absPath).toLowerCase();

          if (action === 'xlsx_write') {
            if (ext !== '.xlsx') {
              return failResult(`xlsx_write requires a ".xlsx" target path, got "${rawPath}".`);
            }
            if (parsed.data.sheets === undefined || parsed.data.sheets.length === 0) {
              return failResult('xlsx_write requires a non-empty `sheets` array.');
            }
            const normalizedInputSheets = parsed.data.sheets.map((s) => ({
              name: s.name,
              rows: s.rows.map((r) =>
                r.map((cell): XlsxCellInput => {
                  if (
                    cell !== null &&
                    typeof cell === 'object' &&
                    'formula' in cell
                  ) {
                    return {
                      formula: cell.formula,
                      ...(cell.value !== undefined ? { value: cell.value } : {}),
                    };
                  }
                  return cell;
                }),
              ),
            }));
            const xlsxBytes = writeXlsxBuffer(normalizedInputSheets);
            writeFileAtomic(absPath, xlsxBytes);
            const sha256 = createHash('sha256').update(xlsxBytes).digest('hex');
            const content: ToolContentBlock[] = [
              {
                kind: 'resource_link',
                uri: pathToFileURL(absPath).href,
                name: relPath,
                mimeType:
                  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                size: xlsxBytes.byteLength,
              },
            ];
            return {
              ok: true,
              data: {
                action,
                path: relPath,
                sheetCount: normalizedInputSheets.length,
                bytes: xlsxBytes.byteLength,
                sha256,
              },
              content,
            };
          }

          if (action === 'xlsx_read') {
            if (ext !== '.xlsx') {
              return failResult(`xlsx_read requires a ".xlsx" file path, got "${rawPath}".`);
            }
            if (!existsSync(absPath) || !statSync(absPath).isFile()) {
              return failResult(`Workbook file does not exist: ${rawPath}`);
            }
            const buf = readFileSync(absPath);
            const workbook = readXlsxBuffer(buf);
            return {
              ok: true,
              data: {
                action,
                path: relPath,
                sheetCount: workbook.sheets.length,
                sheets: workbook.sheets,
              },
            };
          }

          if (action === 'docx_write') {
            if (ext !== '.docx') {
              return failResult(`docx_write requires a ".docx" target path, got "${rawPath}".`);
            }
            const normalizedBlocks: DocxBlockInput[] = (parsed.data.blocks ?? []).map(
              (b): DocxBlockInput => {
                if (b.type === 'heading') {
                  return {
                    type: 'heading',
                    ...(b.level !== undefined ? { level: b.level } : {}),
                    text: b.text,
                  };
                }
                if (b.type === 'paragraph') {
                  return { type: 'paragraph', text: b.text };
                }
                return {
                  type: 'table',
                  ...(b.headers !== undefined ? { headers: b.headers } : {}),
                  rows: b.rows,
                };
              },
            );
            const docxBytes = writeDocxBuffer({
              ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
              blocks: normalizedBlocks,
            });
            writeFileAtomic(absPath, docxBytes);
            const sha256 = createHash('sha256').update(docxBytes).digest('hex');
            const content: ToolContentBlock[] = [
              {
                kind: 'resource_link',
                uri: pathToFileURL(absPath).href,
                name: relPath,
                mimeType:
                  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                size: docxBytes.byteLength,
              },
            ];
            return {
              ok: true,
              data: {
                action,
                path: relPath,
                blockCount: normalizedBlocks.length,
                bytes: docxBytes.byteLength,
                sha256,
              },
              content,
            };
          }

          // action === 'docx_read'
          if (ext !== '.docx') {
            return failResult(`docx_read requires a ".docx" file path, got "${rawPath}".`);
          }
          if (!existsSync(absPath) || !statSync(absPath).isFile()) {
            return failResult(`Document file does not exist: ${rawPath}`);
          }
          const buf = readFileSync(absPath);
          const doc = readDocxBuffer(buf);
          return {
            ok: true,
            data: {
              action,
              path: relPath,
              ...doc,
            },
          };
        } catch (error) {
          return failResult(error instanceof Error ? error.message : String(error));
        }
      },
    }),
  ];
}
