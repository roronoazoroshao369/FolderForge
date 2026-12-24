/**
 * FolderForge Wave 8 — Embodied OS Tools (`archive_bundle` + `desktop_ground_and_act`).
 *
 * Pure Node.js cross-platform implementation (`win32`, `darwin`, `linux`) with:
 * - Zero external CLI dependencies for `.zip`, `.tar.gz`, and WAF-safe chunked binary I/O.
 * - Strict PathPolicy (`resolveSafe` + `assertNoSymlinkEscape`), Zip-Slip / Tar-Slip,
 *   symlink, and 128 MB / 2,000-entry decompression bomb defenses.
 * - Single-roundtrip DPI-aware UI grounding + actuation across OS Accessibility trees
 *   and OCR bounding-box fallbacks.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  deflateRawSync,
  gunzipSync,
  gzipSync,
  inflateRawSync,
} from 'node:zlib';

import type { FrozenTool } from './schema-lock.js';
import type {
  RiskLevel,
  ToolContentBlock,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from '../core/types.js';
import { defineTool } from './registry.js';
import {
  DesktopController,
  type AccessibilityNode,
  type DesktopInputAction,
  type WindowBounds,
} from '../desktop/desktop-controller.js';
import type { OcrBoundingBox } from './sensory-vision-web-office-tools.js';

export const FROZEN_WAVE8_EMBODIED_OS_TOOLS: readonly FrozenTool[] = [
  { name: 'archive_bundle', mutates: true, risk: 'MEDIUM' },
  { name: 'desktop_ground_and_act', mutates: true, risk: 'HIGH' },
] as const;

export type ArchiveBundleAction =
  | 'zip_pack'
  | 'zip_unpack'
  | 'targz_pack'
  | 'targz_unpack'
  | 'stage_chunk_write'
  | 'read_chunk_base64'
  | 'list_entries';

export type DesktopGroundMode =
  | 'inspect_targets'
  | 'click_target'
  | 'double_click_target'
  | 'right_click_target'
  | 'type_into_target';

export interface OcrBoxCandidateInput {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly confidence?: number;
}

export interface Wave8OcrFallbackParams {
  readonly png?: Buffer;
  readonly windowId?: string;
  readonly display?: string;
  readonly signal?: AbortSignal;
}

export type Wave8OcrFallbackFn = (
  params: Wave8OcrFallbackParams,
) => Promise<readonly (OcrBoundingBox | OcrBoxCandidateInput)[]>;

export interface Wave8EmbodiedDeps {
  readonly desktopController?: DesktopController;
  readonly ocrFallbackFn?: Wave8OcrFallbackFn;
  readonly defaultDpiScale?: number;
  readonly platform?: NodeJS.Platform;
}

export interface ArchiveEntrySummary {
  readonly name: string;
  readonly size: number;
  readonly compressedSize: number;
}

export interface GroundedPointDetails {
  readonly logicalX: number;
  readonly logicalY: number;
  readonly scaledX: number;
  readonly scaledY: number;
  readonly dpiScale: number;
}

export interface GroundedTargetCandidate {
  readonly source: 'a11y' | 'ocr';
  readonly text: string;
  readonly role: string;
  readonly id?: string;
  readonly bounds: WindowBounds;
  readonly point: GroundedPointDetails;
  readonly score: number;
}

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024; // 128 MB max uncompressed / decompressed
const MAX_ARCHIVE_ENTRIES = 2_000;
const MAX_TAR_STREAM_BYTES =
  MAX_ARCHIVE_BYTES + MAX_ARCHIVE_ENTRIES * 1_536 + 65_536;
const DEFAULT_READ_CHUNK_BYTES = 524_288; // 512 KB
const MAX_READ_CHUNK_BYTES = 2_097_152; // 2 MB
const MAX_STAGE_CHUNKS = 512;
const MAX_SINGLE_STAGE_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB per chunk cap
const DEFAULT_IGNORED_SEGMENTS = new Set<string>(['.git', 'node_modules']);

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_UTF8_FLAG = 0x0800;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const INTERACTIVE_ROLE_KEYWORDS = [
  'button',
  'pushbutton',
  'link',
  'menuitem',
  'textfield',
  'textbox',
  'edit',
  'entry',
  'searchbox',
  'combobox',
  'checkbox',
  'radiobutton',
  'switch',
  'tab',
  'listitem',
  'treeitem',
  'slider',
  'spinbutton',
] as const;

const fallbackDesktopControllers = new WeakMap<object, DesktopController>();

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Buffer(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.byteLength; i += 1) {
    const byte = buf[i] ?? 0;
    const lookup = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = lookup ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function computeFileSha256Bounded(fd: number, totalBytes: number): string {
  const hash = createHash('sha256');
  const sliceBuf = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, totalBytes)));
  let offset = 0;
  while (offset < totalBytes) {
    const toRead = Math.min(sliceBuf.byteLength, totalBytes - offset);
    const bytesRead = readSync(fd, sliceBuf, 0, toRead, offset);
    if (bytesRead <= 0) break;
    hash.update(Buffer.from(sliceBuf.subarray(0, bytesRead)));
    offset += bytesRead;
  }
  return hash.digest('hex');
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error('Operation cancelled via AbortSignal.');
  }
}

function failTool(error: unknown): ToolResult {
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  };
}

function buildResourceLinkBlock(
  absPath: string,
  mimeType: string,
  sizeBytes: number,
): ToolContentBlock {
  return {
    kind: 'resource_link',
    uri: pathToFileURL(absPath).href,
    name: basename(absPath),
    mimeType,
    size: sizeBytes,
  };
}

function buildTextSummaryBlock(text: string): ToolContentBlock {
  return {
    kind: 'text',
    text,
  };
}

interface PolicyPathContract {
  resolveSafe?: (rawPath: string, projectRoot: string) => string;
  assertNoSymlinkEscape?: (absPath: string) => void;
}

function getPolicyPath(ctx: ToolContext): PolicyPathContract | undefined {
  const container = ctx.container as
    | {
        policy?: {
          path?: PolicyPathContract;
        };
      }
    | undefined;
  return container?.policy?.path;
}

function isReadonlyMode(ctx: ToolContext): boolean {
  const cfg = ctx.config as
    | { policy?: { defaultMode?: string; mode?: string } }
    | undefined;
  return cfg?.policy?.defaultMode === 'readonly' || cfg?.policy?.mode === 'readonly';
}

function resolveSafePolicyPath(
  rawPath: string,
  ctx: ToolContext,
  isWrite: boolean,
): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new Error('Path must be a non-empty string.');
  }
  if (rawPath.includes('\0')) {
    throw new Error('Invalid path: NUL bytes are forbidden.');
  }
  if (isWrite && isReadonlyMode(ctx)) {
    throw new Error('Operation denied: workspace policy mode is readonly.');
  }

  const policyPath = getPolicyPath(ctx);
  let resolved: string;
  if (policyPath && typeof policyPath.resolveSafe === 'function') {
    resolved = policyPath.resolveSafe(rawPath, ctx.projectRoot);
  } else {
    const candidate = isAbsolute(rawPath)
      ? resolve(rawPath)
      : resolve(ctx.projectRoot, rawPath);
    const rel = relative(ctx.projectRoot, candidate);
    if (
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      rel.startsWith('../') ||
      isAbsolute(rel)
    ) {
      throw new Error(`Path escapes workspace boundary: ${rawPath}`);
    }
    resolved = candidate;
  }

  if (policyPath && typeof policyPath.assertNoSymlinkEscape === 'function') {
    policyPath.assertNoSymlinkEscape(resolved);
  }
  return resolved;
}

function assertNoExistingSymlinkChainWithin(
  rootDirAbs: string,
  targetAbs: string,
  ctx: ToolContext,
): void {
  const rel = relative(rootDirAbs, targetAbs);
  if (
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  ) {
    throw new Error(`Archive target escapes destination directory: ${targetAbs}`);
  }

  const parts = rel.split(sep).filter((segment) => segment.length > 0 && segment !== '.');
  let cursor = rootDirAbs;
  if (existsSync(cursor)) {
    const rootStat = lstatSync(cursor);
    if (rootStat.isSymbolicLink()) {
      throw new Error(`Destination directory must not be a symlink: ${cursor}`);
    }
  }
  for (const part of parts) {
    cursor = join(cursor, part);
    if (existsSync(cursor)) {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to traverse or overwrite symlink path: ${cursor}`);
      }
    }
  }

  const policyPath = getPolicyPath(ctx);
  if (policyPath && typeof policyPath.assertNoSymlinkEscape === 'function') {
    policyPath.assertNoSymlinkEscape(targetAbs);
  }
}

function writeFileAtomic(
  absPath: string,
  payload: Buffer,
  platform: NodeJS.Platform = process.platform,
): void {
  const parentDir = dirname(absPath);
  mkdirSync(parentDir, { recursive: true });
  const tmpPath = join(
    parentDir,
    `.${basename(absPath)}.fftmp-${process.pid}-${randomUUID()}`,
  );
  try {
    writeFileSync(tmpPath, payload, { mode: 0o644 });
    try {
      renameSync(tmpPath, absPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        copyFileSync(tmpPath, absPath);
        rmSync(tmpPath, { force: true });
      } else {
        throw err;
      }
    }
  } finally {
    if (existsSync(tmpPath)) {
      rmSync(tmpPath, { force: true });
    }
  }
}

/**
 * Validate and normalize an untrusted archive entry path (`Zip-Slip` / `Tar-Slip` guard).
 * Rejects NUL bytes, Windows drive letters, UNC paths, leading slashes, and `..` segments.
 */
const WIN32_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

function sanitizeArchiveEntryPath(rawEntryName: string): string {
  if (!rawEntryName || rawEntryName.includes('\0')) {
    throw new Error('Unsafe archive entry: empty or contains NUL byte.');
  }
  if (rawEntryName.includes(':')) {
    throw new Error(
      `Unsafe archive entry containing colon / drive / NTFS Alternate Data Stream: "${rawEntryName}"`,
    );
  }
  if (rawEntryName.startsWith('/') || rawEntryName.startsWith('\\')) {
    throw new Error(`Unsafe absolute archive entry: "${rawEntryName}"`);
  }

  const unified = rawEntryName.replaceAll('\\', '/');
  const rawSegments = unified.split('/');
  const cleanSegments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      throw new Error(`Unsafe path traversal ("..") in archive entry: "${rawEntryName}"`);
    }
    if (/[. ]$/.test(segment)) {
      throw new Error(`Unsafe trailing dot or space in archive entry segment: "${rawEntryName}"`);
    }
    if (WIN32_RESERVED_DEVICE_RE.test(segment)) {
      throw new Error(`Unsafe reserved device name in archive entry: "${rawEntryName}"`);
    }
    cleanSegments.push(segment);
  }
  if (cleanSegments.length === 0) {
    throw new Error(`Archive entry resolves to empty relative path: "${rawEntryName}"`);
  }
  return cleanSegments.join('/');
}

interface PackableSourceEntry {
  readonly archiveName: string;
  readonly absPath: string;
  readonly size: number;
  readonly mtime: Date;
  readonly mode: number;
}

function shouldSkipSegment(segmentName: string, includeIgnored: boolean): boolean {
  if (includeIgnored) return false;
  return DEFAULT_IGNORED_SEGMENTS.has(segmentName);
}

function collectPackableEntries(
  rawSources: readonly string[],
  excludeArchiveAbs: string,
  includeIgnored: boolean,
  ctx: ToolContext,
): PackableSourceEntry[] {
  if (rawSources.length === 0) {
    throw new Error('At least one sourcePath / sourcePaths item is required.');
  }

  const resolvedRoots: string[] = [];
  const seenRoots = new Set<string>();
  for (const raw of rawSources) {
    const safeAbs = resolveSafePolicyPath(raw, ctx, false);
    if (!seenRoots.has(safeAbs)) {
      seenRoots.add(safeAbs);
      resolvedRoots.push(safeAbs);
    }
  }

  const entries: PackableSourceEntry[] = [];
  const seenArchiveNames = new Set<string>();
  let totalBytes = 0;

  const addFileEntry = (absFile: string, archiveRelPosix: string, st: ReturnType<typeof lstatSync>): void => {
    assertNotAborted(ctx.control?.signal);
    if (absFile === excludeArchiveAbs) return;
    const cleanName = sanitizeArchiveEntryPath(archiveRelPosix);
    if (seenArchiveNames.has(cleanName)) return;

    if (entries.length + 1 > MAX_ARCHIVE_ENTRIES) {
      throw new Error(
        `Archive entry limit exceeded: max ${MAX_ARCHIVE_ENTRIES} files allowed.`,
      );
    }
    if (totalBytes + st.size > MAX_ARCHIVE_BYTES) {
      throw new Error(
        `Archive uncompressed size limit exceeded: max ${MAX_ARCHIVE_BYTES} bytes (128 MB).`,
      );
    }

    seenArchiveNames.add(cleanName);
    totalBytes += st.size;
    entries.push({
      archiveName: cleanName,
      absPath: absFile,
      size: st.size,
      mtime: st.mtime,
      mode: st.mode & 0o777,
    });
  };

  const walkDirectory = (dirAbs: string, prefixPosix: string): void => {
    assertNotAborted(ctx.control?.signal);
    const dirEntries = readdirSync(dirAbs).sort((a, b) => a.localeCompare(b));
    for (const childName of dirEntries) {
      if (shouldSkipSegment(childName, includeIgnored)) continue;
      const childAbs = join(dirAbs, childName);
      if (childAbs === excludeArchiveAbs) continue;

      let childSafeAbs: string;
      try {
        childSafeAbs = resolveSafePolicyPath(childAbs, ctx, false);
      } catch {
        // Policy-denied child globs (e.g. secret files) are skipped when walking a directory
        continue;
      }

      const st = lstatSync(childSafeAbs);
      if (st.isSymbolicLink()) {
        continue;
      }
      const nextPosix = prefixPosix ? `${prefixPosix}/${childName}` : childName;
      if (st.isDirectory()) {
        walkDirectory(childSafeAbs, nextPosix);
      } else if (st.isFile()) {
        addFileEntry(childSafeAbs, nextPosix, st);
      }
    }
  };

  const singleRoot = resolvedRoots.length === 1 ? resolvedRoots[0] : undefined;
  if (singleRoot !== undefined) {
    const st = lstatSync(singleRoot);
    if (st.isSymbolicLink()) {
      return [];
    }
    if (st.isFile()) {
      addFileEntry(singleRoot, basename(singleRoot), st);
      return entries;
    }
    if (st.isDirectory()) {
      walkDirectory(singleRoot, '');
      return entries;
    }
    throw new Error(`Unsupported filesystem entry type: ${singleRoot}`);
  }

  for (const rootAbs of resolvedRoots) {
    const st = lstatSync(rootAbs);
    if (st.isSymbolicLink()) continue;

    const relToProject = relative(ctx.projectRoot, rootAbs);
    const insideProject =
      relToProject !== '' &&
      relToProject !== '..' &&
      !relToProject.startsWith(`..${sep}`) &&
      !relToProject.startsWith('../') &&
      !isAbsolute(relToProject);

    const basePosix = insideProject
      ? relToProject.split(sep).join('/')
      : basename(rootAbs);

    if (st.isFile()) {
      const segments = basePosix.split('/');
      if (segments.some((seg) => shouldSkipSegment(seg, includeIgnored))) continue;
      addFileEntry(rootAbs, basePosix, st);
    } else if (st.isDirectory()) {
      const segments = basePosix.split('/');
      if (segments.some((seg) => shouldSkipSegment(seg, includeIgnored))) continue;
      walkDirectory(rootAbs, basePosix);
    }
  }

  return entries;
}

function encodeDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function buildZipBuffer(
  entries: readonly PackableSourceEntry[],
  signal?: AbortSignal,
): { zipBuffer: Buffer; totalBytes: number } {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  let totalBytes = 0;

  for (const entry of entries) {
    assertNotAborted(signal);
    const rawData = readFileSync(entry.absPath);
    if (totalBytes + rawData.byteLength > MAX_ARCHIVE_BYTES) {
      throw new Error(`Archive uncompressed size limit exceeded (${MAX_ARCHIVE_BYTES} bytes).`);
    }
    totalBytes += rawData.byteLength;

    const nameBytes = Buffer.from(entry.archiveName, 'utf8');
    const crc = crc32Buffer(rawData);
    const deflated = rawData.byteLength > 0 ? deflateRawSync(rawData, { level: 6 }) : rawData;
    const useDeflate = rawData.byteLength > 0 && deflated.byteLength < rawData.byteLength;
    const payload = useDeflate ? Buffer.from(deflated) : rawData;
    const method = useDeflate ? 8 : 0;
    const { dosTime, dosDate } = encodeDosDateTime(entry.mtime);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(ZIP_LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(20, 4); // version needed 2.0
    localHeader.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.byteLength, 18);
    localHeader.writeUInt32LE(rawData.byteLength, 22);
    localHeader.writeUInt16LE(nameBytes.byteLength, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    const unixMode = ((0o100000 | (entry.mode || 0o644)) << 16) >>> 0;
    centralHeader.writeUInt32LE(ZIP_CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(0x0314, 4); // Unix + 2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.byteLength, 20);
    centralHeader.writeUInt32LE(rawData.byteLength, 24);
    centralHeader.writeUInt16LE(nameBytes.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(unixMode, 38); // external attrs
    centralHeader.writeUInt32LE(localOffset, 42);

    centralParts.push(centralHeader, nameBytes);
    localOffset += localHeader.byteLength + nameBytes.byteLength + payload.byteLength;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.byteLength, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  const finalChunks: Buffer[] = [...localParts, centralDirBuf, eocd];
  return {
    zipBuffer: Buffer.concat(finalChunks),
    totalBytes,
  };
}

interface ParsedZipEntry {
  readonly rawName: string;
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

function findZipEocdOffset(buf: Buffer): number {
  if (buf.byteLength < 22) {
    throw new Error('Invalid ZIP archive: file is smaller than 22-byte EOCD record.');
  }
  const minOffset = Math.max(0, buf.byteLength - 65_557);
  for (let offset = buf.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) === ZIP_EOCD_SIG) {
      const commentLen = buf.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buf.byteLength) {
        return offset;
      }
    }
  }
  // Fallback if trailing padding exists
  for (let offset = buf.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) === ZIP_EOCD_SIG) {
      return offset;
    }
  }
  throw new Error('Invalid ZIP archive: End of Central Directory (EOCD) signature not found.');
}

function parseZipCentralDirectory(buf: Buffer): ParsedZipEntry[] {
  const eocdOffset = findZipEocdOffset(buf);
  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const centralDisk = buf.readUInt16LE(eocdOffset + 6);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNum !== 0 || centralDisk !== 0) {
    throw new Error('Multi-disk ZIP archives are not supported.');
  }
  if (
    totalEntries === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff
  ) {
    throw new Error('ZIP64 archives are not supported; max archive size is 128 MB.');
  }
  if (totalEntries > MAX_ARCHIVE_ENTRIES) {
    throw new Error(
      `ZIP bomb guard triggered: entry count (${totalEntries}) exceeds max ${MAX_ARCHIVE_ENTRIES}.`,
    );
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new Error('Corrupt ZIP archive: central directory bounds exceed EOCD offset.');
  }

  const entries: ParsedZipEntry[] = [];
  let cursor = centralDirOffset;
  let advertisedBytes = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > eocdOffset) {
      throw new Error('Corrupt ZIP archive: truncated central directory header.');
    }
    const sig = buf.readUInt32LE(cursor);
    if (sig !== ZIP_CENTRAL_DIR_HEADER_SIG) {
      throw new Error(`Corrupt ZIP central directory signature at offset ${cursor}.`);
    }

    const method = buf.readUInt16LE(cursor + 10);
    const crc32 = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttrs = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > eocdOffset) {
      throw new Error('Corrupt ZIP central directory entry bounds.');
    }

    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    const unixFileType = (externalAttrs >>> 16) & 0o170000;
    const isSymlink = unixFileType === 0o120000;
    const isDosDir = (externalAttrs & 0x10) !== 0;
    const isUnixDir = unixFileType === 0o040000;
    const isDirectory =
      rawName.endsWith('/') || rawName.endsWith('\\') || ((isDosDir || isUnixDir) && uncompressedSize === 0);

    if (!isDirectory) {
      advertisedBytes += uncompressedSize;
      if (advertisedBytes > MAX_ARCHIVE_BYTES) {
        throw new Error(
          `ZIP bomb guard triggered: advertised uncompressed size (${advertisedBytes}) exceeds ${MAX_ARCHIVE_BYTES} bytes.`,
        );
      }
    }

    entries.push({
      rawName,
      isDirectory,
      isSymlink,
      method,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    cursor = headerEnd;
  }

  return entries;
}

function extractZipEntryPayload(
  archiveBuf: Buffer,
  entry: ParsedZipEntry,
  remainingBudget: number,
): Buffer {
  const offset = entry.localHeaderOffset;
  if (offset + 30 > archiveBuf.byteLength) {
    throw new Error(`Corrupt ZIP local header offset for "${entry.rawName}".`);
  }
  if (archiveBuf.readUInt32LE(offset) !== ZIP_LOCAL_FILE_HEADER_SIG) {
    throw new Error(`Invalid ZIP local file header signature for "${entry.rawName}".`);
  }

  const localNameLen = archiveBuf.readUInt16LE(offset + 26);
  const localExtraLen = archiveBuf.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > archiveBuf.byteLength) {
    throw new Error(`Corrupt ZIP compressed payload bounds for "${entry.rawName}".`);
  }

  const compressedSlice = archiveBuf.subarray(dataStart, dataEnd);
  let outBuf: Buffer;

  if (entry.method === 0) {
    if (compressedSlice.byteLength > remainingBudget) {
      throw new Error(
        `ZIP bomb guard triggered while reading stored entry "${entry.rawName}".`,
      );
    }
    outBuf = Buffer.from(compressedSlice);
  } else if (entry.method === 8) {
    const inflated = inflateRawSync(compressedSlice, {
      maxOutputLength: Math.max(0, remainingBudget),
    });
    outBuf = Buffer.from(inflated);
  } else {
    throw new Error(
      `Unsupported ZIP compression method (${entry.method}) for "${entry.rawName}". Supported: 0 (store), 8 (deflate).`,
    );
  }

  if (outBuf.byteLength !== entry.uncompressedSize) {
    throw new Error(
      `ZIP size mismatch for "${entry.rawName}": expected ${entry.uncompressedSize}, got ${outBuf.byteLength}.`,
    );
  }
  const actualCrc = crc32Buffer(outBuf);
  if (actualCrc !== entry.crc32) {
    throw new Error(
      `ZIP CRC32 mismatch for "${entry.rawName}": expected 0x${entry.crc32.toString(16)}, got 0x${actualCrc.toString(16)}.`,
    );
  }
  return outBuf;
}

function writeOctalField(header: Buffer, offset: number, length: number, value: number): void {
  const maxDigits = length - 1;
  const octal = Math.max(0, Math.floor(value)).toString(8).padStart(maxDigits, '0');
  if (octal.length > maxDigits) {
    throw new Error(`Value ${value} overflows ${length}-byte POSIX tar octal field.`);
  }
  header.write(octal, offset, maxDigits, 'ascii');
  header[offset + maxDigits] = 0;
}

function splitUstarNameAndPrefix(
  cleanName: string,
): { name: string; prefix: string } | null {
  const fullBytes = Buffer.byteLength(cleanName, 'utf8');
  if (fullBytes <= 100) {
    return { name: cleanName, prefix: '' };
  }
  const slashIndices: number[] = [];
  for (let i = 0; i < cleanName.length; i += 1) {
    if (cleanName[i] === '/') slashIndices.push(i);
  }
  for (let k = slashIndices.length - 1; k >= 0; k -= 1) {
    const idx = slashIndices[k];
    if (idx === undefined) continue;
    const candidatePrefix = cleanName.slice(0, idx);
    const candidateName = cleanName.slice(idx + 1);
    if (
      candidateName.length > 0 &&
      Buffer.byteLength(candidateName, 'utf8') <= 100 &&
      Buffer.byteLength(candidatePrefix, 'utf8') <= 155
    ) {
      return { name: candidateName, prefix: candidatePrefix };
    }
  }
  return null;
}

function finalizeTarHeaderChecksum(header: Buffer): void {
  header.fill(0x20, 148, 156); // 8 spaces
  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += header[i] ?? 0;
  }
  const octal = sum.toString(8).padStart(6, '0');
  header.write(octal, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
}

function buildPaxRecord(key: string, value: string): Buffer {
  const suffix = ` ${key}=${value}\n`;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  let digits = String(suffixBytes + 1).length;
  let totalLen = digits + suffixBytes;
  while (String(totalLen).length !== digits) {
    digits = String(totalLen).length;
    totalLen = digits + suffixBytes;
  }
  return Buffer.from(`${totalLen}${suffix}`, 'utf8');
}

function buildUstarHeader(params: {
  name: string;
  prefix: string;
  size: number;
  mtimeSec: number;
  mode: number;
  typeflagChar: string;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(params.name, 0, Math.min(100, Buffer.byteLength(params.name, 'utf8')), 'utf8');
  writeOctalField(header, 100, 8, params.mode & 0o777);
  writeOctalField(header, 108, 8, 0); // uid
  writeOctalField(header, 116, 8, 0); // gid
  writeOctalField(header, 124, 12, params.size);
  writeOctalField(header, 136, 12, params.mtimeSec);
  header[156] = params.typeflagChar.charCodeAt(0) & 0xff;
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (params.prefix.length > 0) {
    header.write(
      params.prefix,
      345,
      Math.min(155, Buffer.byteLength(params.prefix, 'utf8')),
      'utf8',
    );
  }
  finalizeTarHeaderChecksum(header);
  return header;
}

function appendPaddedTarPayload(blocks: Buffer[], payload: Buffer): void {
  blocks.push(payload);
  const remainder = payload.byteLength % 512;
  if (remainder !== 0) {
    blocks.push(Buffer.alloc(512 - remainder, 0));
  }
}

function buildTarGzBuffer(
  entries: readonly PackableSourceEntry[],
  signal?: AbortSignal,
): { gzBuffer: Buffer; totalBytes: number } {
  const blocks: Buffer[] = [];
  let totalBytes = 0;

  for (let i = 0; i < entries.length; i += 1) {
    assertNotAborted(signal);
    const entry = entries[i];
    if (!entry) continue;

    const rawData = readFileSync(entry.absPath);
    if (totalBytes + rawData.byteLength > MAX_ARCHIVE_BYTES) {
      throw new Error(`Archive uncompressed size limit exceeded (${MAX_ARCHIVE_BYTES} bytes).`);
    }
    totalBytes += rawData.byteLength;

    const mtimeSec = Math.max(0, Math.floor(entry.mtime.getTime() / 1000));
    const ustarSplit = splitUstarNameAndPrefix(entry.archiveName);

    if (ustarSplit === null) {
      const paxPayload = buildPaxRecord('path', entry.archiveName);
      const paxHeader = buildUstarHeader({
        name: `PaxHeader/entry-${i}`,
        prefix: '',
        size: paxPayload.byteLength,
        mtimeSec,
        mode: 0o644,
        typeflagChar: 'x',
      });
      blocks.push(paxHeader);
      appendPaddedTarPayload(blocks, paxPayload);

      const fallbackShort = posix.basename(entry.archiveName).slice(0, 96) || `entry-${i}`;
      const fileHeader = buildUstarHeader({
        name: fallbackShort,
        prefix: '',
        size: rawData.byteLength,
        mtimeSec,
        mode: entry.mode || 0o644,
        typeflagChar: '0',
      });
      blocks.push(fileHeader);
      appendPaddedTarPayload(blocks, rawData);
    } else {
      const fileHeader = buildUstarHeader({
        name: ustarSplit.name,
        prefix: ustarSplit.prefix,
        size: rawData.byteLength,
        mtimeSec,
        mode: entry.mode || 0o644,
        typeflagChar: '0',
      });
      blocks.push(fileHeader);
      appendPaddedTarPayload(blocks, rawData);
    }
  }

  blocks.push(Buffer.alloc(1_024, 0)); // Standard two 512-byte EOF blocks
  const tarBuffer = Buffer.concat(blocks);
  const gz = gzipSync(tarBuffer, { level: 6 });
  return {
    gzBuffer: Buffer.from(gz),
    totalBytes,
  };
}

interface ParsedTarEntry {
  readonly rawName: string;
  readonly size: number;
  readonly dataOffset: number;
}

function readNullTerminatedUtf8(slice: Buffer): string {
  const zeroIdx = slice.indexOf(0);
  const end = zeroIdx === -1 ? slice.byteLength : zeroIdx;
  return slice.subarray(0, end).toString('utf8');
}

function parseTarOctal(slice: Buffer, fieldName: string): number {
  // Support base-256 GNU binary header fallback if high bit set
  const firstByte = slice[0] ?? 0;
  if ((firstByte & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < slice.byteLength; i += 1) {
      val = val * 256 + (slice[i] ?? 0);
    }
    if (!Number.isSafeInteger(val) || val < 0) {
      throw new Error(`Tar field "${fieldName}" overflows safe integer bounds.`);
    }
    return val;
  }

  const text = readNullTerminatedUtf8(slice).trim();
  if (text.length === 0) return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`Invalid octal value "${text}" in tar header field "${fieldName}".`);
  }
  const parsed = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Out-of-range octal value in tar field "${fieldName}".`);
  }
  return parsed;
}

function isAllZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.byteLength; i += 1) {
    if ((block[i] ?? 0) !== 0) return false;
  }
  return true;
}

function verifyTarChecksum(header: Buffer): boolean {
  const storedRaw = readNullTerminatedUtf8(header.subarray(148, 156)).trim();
  if (!/^[0-7]+$/.test(storedRaw)) return false;
  const expected = Number.parseInt(storedRaw, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    const b = i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
    unsignedSum += b;
    signedSum += b > 127 ? b - 256 : b;
  }
  return unsignedSum === expected || signedSum === expected;
}

function parsePaxPathAttribute(payload: Buffer): string | undefined {
  const text = payload.toString('utf8');
  let cursor = 0;
  while (cursor < text.length) {
    const spaceIdx = text.indexOf(' ', cursor);
    if (spaceIdx === -1) break;
    const lenStr = text.slice(cursor, spaceIdx);
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(recLen) || recLen <= 0) break;
    // PAX record length is in UTF-8 bytes; slice via Buffer for multibyte accuracy
    const byteStart = Buffer.byteLength(text.slice(0, cursor), 'utf8');
    const recordStr = payload.subarray(byteStart, byteStart + recLen).toString('utf8');
    const recordSpace = recordStr.indexOf(' ');
    if (recordSpace !== -1) {
      const kv = recordStr.endsWith('\n')
        ? recordStr.slice(recordSpace + 1, -1)
        : recordStr.slice(recordSpace + 1);
      const eqIdx = kv.indexOf('=');
      if (eqIdx !== -1) {
        const key = kv.slice(0, eqIdx);
        const val = kv.slice(eqIdx + 1);
        if (key === 'path') return val;
      }
    }
    cursor += recordStr.length;
  }
  return undefined;
}

function decompressAndParseTarGz(gzBuf: Buffer): {
  tarBuf: Buffer;
  entries: ParsedTarEntry[];
  totalBytes: number;
} {
  const gunzipped = gunzipSync(gzBuf, {
    maxOutputLength: MAX_TAR_STREAM_BYTES,
  });
  const tarBuf = Buffer.from(gunzipped);

  const entries: ParsedTarEntry[] = [];
  let cursor = 0;
  let totalBytes = 0;
  let nextOverridePath: string | undefined;

  while (cursor + 512 <= tarBuf.byteLength) {
    const header = tarBuf.subarray(cursor, cursor + 512);
    if (isAllZeroBlock(header)) {
      cursor += 512;
      continue;
    }
    if (!verifyTarChecksum(header)) {
      throw new Error(`Corrupt tar header checksum at byte offset ${cursor}.`);
    }

    const namePart = readNullTerminatedUtf8(header.subarray(0, 100));
    const prefixPart = readNullTerminatedUtf8(header.subarray(345, 500));
    const size = parseTarOctal(header.subarray(124, 136), 'size');
    const typeByte = header[156] ?? 0;
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);

    const dataOffset = cursor + 512;
    const paddedSize = Math.ceil(size / 512) * 512;
    if (dataOffset + size > tarBuf.byteLength) {
      throw new Error(`Truncated tar entry payload at offset ${dataOffset}.`);
    }

    if (typeFlag === 'x') {
      const paxPath = parsePaxPathAttribute(tarBuf.subarray(dataOffset, dataOffset + size));
      if (paxPath !== undefined) {
        nextOverridePath = paxPath;
      }
      cursor = dataOffset + paddedSize;
      continue;
    }

    if (typeFlag === 'L') {
      nextOverridePath = readNullTerminatedUtf8(tarBuf.subarray(dataOffset, dataOffset + size));
      cursor = dataOffset + paddedSize;
      continue;
    }

    if (typeFlag === 'g') {
      cursor = dataOffset + paddedSize;
      continue;
    }

    if (typeFlag === '2' || typeFlag === '1') {
      throw new Error(
        `Tar-Slip security block: symbolic/hard link entry ("${namePart}") is forbidden.`,
      );
    }

    if (typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      throw new Error(
        `Tar-Slip security block: special device/FIFO entry ("${namePart}") is forbidden.`,
      );
    }

    const combinedName =
      nextOverridePath ??
      (prefixPart.length > 0 ? `${prefixPart}/${namePart}` : namePart);
    nextOverridePath = undefined;

    if (typeFlag === '5' || combinedName.endsWith('/')) {
      // Directory entry — validated for path traversal even if empty
      if (combinedName.replace(/\/+$/, '').length > 0) {
        sanitizeArchiveEntryPath(combinedName);
      }
      cursor = dataOffset + paddedSize;
      continue;
    }

    if (typeFlag !== '0' && typeFlag !== '\0') {
      throw new Error(`Unsupported tar entry typeflag "${typeFlag}" for "${combinedName}".`);
    }

    if (entries.length + 1 > MAX_ARCHIVE_ENTRIES) {
      throw new Error(
        `Tar bomb guard triggered: entry count exceeds max ${MAX_ARCHIVE_ENTRIES}.`,
      );
    }
    totalBytes += size;
    if (totalBytes > MAX_ARCHIVE_BYTES) {
      throw new Error(
        `Tar bomb guard triggered: uncompressed size (${totalBytes}) exceeds ${MAX_ARCHIVE_BYTES} bytes.`,
      );
    }

    entries.push({
      rawName: combinedName,
      size,
      dataOffset,
    });

    cursor = dataOffset + paddedSize;
  }

  return { tarBuf, entries, totalBytes };
}

function detectArchiveFormat(
  buf: Buffer,
  archivePath: string,
): 'zip' | 'targz' {
  if (
    buf.byteLength >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05)
  ) {
    return 'zip';
  }
  if (buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return 'targz';
  }
  const lower = archivePath.toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'targz';
  if (lower.endsWith('.zip')) return 'zip';
  throw new Error(
    `Unable to recognize archive format for "${basename(archivePath)}" (expected .zip or .tar.gz).`,
  );
}

function decodeStrictBase64(rawBase64: string): Buffer {
  const stripped = rawBase64.replace(/\s+/g, '');
  if (stripped.length === 0) return Buffer.alloc(0);
  if (stripped.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) {
    throw new Error('Invalid chunkBase64: input is not valid standard base64.');
  }
  return Buffer.from(stripped, 'base64');
}

function classifyArchiveBundleCall(args: Record<string, unknown>): {
  name: string;
  group: string;
  risk: RiskLevel;
  mutates: boolean;
  governanceArgs: Record<string, unknown>;
} {
  const action = typeof args['action'] === 'string' ? args['action'] : '';
  const readOnly = action === 'read_chunk_base64' || action === 'list_entries';
  const risk: RiskLevel = readOnly ? 'LOW' : 'MEDIUM';
  return {
    name: 'archive_bundle',
    group: 'file',
    risk,
    mutates: !readOnly,
    governanceArgs: args,
  };
}

function normalizeDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'D')
    .toLowerCase()
    .trim();
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isInteractiveRole(role: string): boolean {
  const norm = normalizeDiacritics(role);
  return INTERACTIVE_ROLE_KEYWORDS.some((kw) => norm.includes(kw));
}

function matchesTargetRole(candidateRole: string, requestedRole: string): boolean {
  const cand = normalizeDiacritics(candidateRole);
  const req = normalizeDiacritics(requestedRole);
  if (!req) return true;
  if (cand === req || cand.includes(req) || req.includes(cand)) return true;

  // Cross-OS semantic role aliases (Win32 UIA / macOS AX / Linux AT-SPI2)
  const textfieldGroup = new Set([
    'textfield',
    'textbox',
    'edit',
    'entry',
    'searchbox',
    'text',
    'input',
    'axtextfield',
    'axtextarea',
  ]);
  if (textfieldGroup.has(req) && textfieldGroup.has(cand)) return true;

  const buttonGroup = new Set([
    'button',
    'pushbutton',
    'axbutton',
    'splitbutton',
    'togglebutton',
  ]);
  if (buttonGroup.has(req) && buttonGroup.has(cand)) return true;

  const menuItemGroup = new Set(['menuitem', 'axmenuitem', 'menu_item']);
  if (menuItemGroup.has(req) && menuItemGroup.has(cand)) return true;

  return false;
}

function scoreCandidateMatch(params: {
  source: 'a11y' | 'ocr';
  text: string;
  role: string;
  targetQuery: string | undefined;
  targetRole: string | undefined;
}): number {
  const { source, text, role, targetQuery, targetRole } = params;
  const trimmedRole = targetRole?.trim();
  const trimmedQuery = targetQuery?.trim();

  if (trimmedRole && trimmedRole.length > 0) {
    if (source === 'a11y' && !matchesTargetRole(role, trimmedRole)) {
      return 0;
    }
  }

  const sourceBonus = source === 'a11y' ? 50 : 0;
  const interactiveBonus = isInteractiveRole(role) ? 25 : 0;
  const roleBonus =
    trimmedRole && trimmedRole.length > 0 && matchesTargetRole(role, trimmedRole) ? 40 : 0;

  if (!trimmedQuery || trimmedQuery.length === 0) {
    if (trimmedRole && trimmedRole.length > 0) {
      return source === 'a11y' ? 500 + sourceBonus + interactiveBonus + roleBonus : 0;
    }
    const nonEmptyTextBonus = text.trim().length > 0 ? 100 : 20;
    return nonEmptyTextBonus + sourceBonus + interactiveBonus;
  }

  const rawTextLower = text.trim().toLowerCase();
  const rawQueryLower = trimmedQuery.toLowerCase();
  const normText = normalizeDiacritics(text);
  const normQuery = normalizeDiacritics(trimmedQuery);

  if (!normText || !normQuery) return 0;

  let textScore = 0;
  if (rawTextLower === rawQueryLower) {
    textScore = 1_000;
  } else if (normText === normQuery) {
    textScore = 950;
  } else if (rawTextLower.startsWith(rawQueryLower)) {
    textScore = 850;
  } else if (normText.startsWith(normQuery)) {
    textScore = 800;
  } else {
    const wordBoundaryRegex = new RegExp(`(?:^|\\s|\\b)${escapeRegExp(normQuery)}(?:$|\\s|\\b)`, 'i');
    if (wordBoundaryRegex.test(normText)) {
      textScore = 720;
    } else if (rawTextLower.includes(rawQueryLower)) {
      textScore = 650;
    } else if (normText.includes(normQuery)) {
      textScore = 600;
    }
  }

  if (textScore === 0) return 0;
  return textScore + sourceBonus + interactiveBonus + roleBonus;
}

function computePointDetails(
  bounds: WindowBounds,
  scale: number,
  source: 'a11y' | 'ocr',
  explicitScale?: number,
): GroundedPointDetails {
  const centerX = Math.round(bounds.x + bounds.width / 2);
  const centerY = Math.round(bounds.y + bounds.height / 2);
  // OCR bounding boxes are measured in physical screenshot pixels (divide by scale -> logical input).
  // Accessibility tree bounds match referenceWindowBounds logical space unless caller explicitly overrides dpiScale.
  const divisor = source === 'ocr' ? scale : (explicitScale ?? 1);
  const scaledX = Math.round(centerX / divisor);
  const scaledY = Math.round(centerY / divisor);
  return {
    logicalX: source === 'ocr' ? scaledX : centerX,
    logicalY: source === 'ocr' ? scaledY : centerY,
    scaledX,
    scaledY,
    dpiScale: scale,
  };
}

function clampDesktopCoord(value: number): number {
  return Math.max(0, Math.min(32_768, Math.round(value)));
}

function flattenAccessibilityNodes(
  node: AccessibilityNode,
  maxDepth: number,
  currentDepth = 0,
  out: Array<{ role: string; name: string; id?: string; bounds: WindowBounds }> = [],
): Array<{ role: string; name: string; id?: string; bounds: WindowBounds }> {
  if (
    node.bounds !== undefined &&
    Number.isFinite(node.bounds.x) &&
    Number.isFinite(node.bounds.y) &&
    Number.isFinite(node.bounds.width) &&
    Number.isFinite(node.bounds.height) &&
    node.bounds.width > 0 &&
    node.bounds.height > 0
  ) {
    out.push({
      role: node.role,
      name: node.name,
      ...(node.id !== undefined ? { id: node.id } : {}),
      bounds: {
        x: node.bounds.x,
        y: node.bounds.y,
        width: node.bounds.width,
        height: node.bounds.height,
      },
    });
  }

  if (currentDepth < maxDepth && Array.isArray(node.children)) {
    for (const child of node.children) {
      if (!child) continue;
      flattenAccessibilityNodes(child, maxDepth, currentDepth + 1, out);
    }
  }
  return out;
}

function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.byteLength < 24) return null;
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) return null;
  const chunkType = buf.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function normalizeOcrBox(
  raw: OcrBoundingBox | OcrBoxCandidateInput,
): OcrBoundingBox | null {
  if (
    typeof raw.text !== 'string' ||
    !Number.isFinite(raw.x) ||
    !Number.isFinite(raw.y) ||
    !Number.isFinite(raw.width) ||
    !Number.isFinite(raw.height) ||
    raw.width <= 0 ||
    raw.height <= 0
  ) {
    return null;
  }
  const centerX = Math.round(raw.x + raw.width / 2);
  const centerY = Math.round(raw.y + raw.height / 2);
  const confidence =
    'confidence' in raw && typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
      ? raw.confidence
      : 90;
  return {
    text: raw.text,
    x: raw.x,
    y: raw.y,
    width: raw.width,
    height: raw.height,
    centerX,
    centerY,
    confidence,
  };
}

function resolveDesktopController(
  ctx: ToolContext,
  deps?: Wave8EmbodiedDeps,
): DesktopController {
  if (deps?.desktopController) {
    return deps.desktopController;
  }
  const container = ctx.container as
    | {
        desktopController?: DesktopController;
        desktop?: DesktopController;
      }
    | undefined;

  if (container?.desktopController) {
    return container.desktopController;
  }
  if (container?.desktop) {
    return container.desktop;
  }
  if (container && typeof container === 'object') {
    let cached = fallbackDesktopControllers.get(container);
    if (!cached) {
      cached = new DesktopController();
      fallbackDesktopControllers.set(container, cached);
    }
    return cached;
  }
  return new DesktopController();
}

async function detectEffectiveDpiScale(params: {
  explicitScale: number | undefined;
  defaultScale: number | undefined;
  desktop: DesktopController;
  windowBounds: WindowBounds | undefined;
  windowId: string | undefined;
  display: string | undefined;
  signal: AbortSignal | undefined;
}): Promise<{ scale: number; capturedPng?: Buffer }> {
  if (params.explicitScale !== undefined) {
    if (
      !Number.isFinite(params.explicitScale) ||
      params.explicitScale < 0.5 ||
      params.explicitScale > 4.0
    ) {
      throw new Error('dpiScale must be a finite number between 0.5 and 4.0.');
    }
    return { scale: params.explicitScale };
  }

  if (params.windowBounds && params.windowBounds.width > 0 && params.windowBounds.height > 0) {
    try {
      const shot = await params.desktop.captureScreenshot({
        ...(params.windowId !== undefined ? { windowId: params.windowId } : {}),
        ...(params.display !== undefined ? { display: params.display } : {}),
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      });
      const dims = parsePngDimensions(shot.png);
      if (dims && params.windowId !== undefined) {
        const rawRatio = dims.width / params.windowBounds.width;
        if (rawRatio >= 0.5 && rawRatio <= 4.0) {
          const snapped = Math.round(rawRatio * 20) / 20;
          return {
            scale: Math.abs(snapped - 1) <= 0.04 ? 1 : snapped,
            capturedPng: shot.png,
          };
        }
      }
      return {
        scale: params.defaultScale ?? 1,
        capturedPng: shot.png,
      };
    } catch {
      // Headless / mock controller without screenshot binary degrades cleanly to 1.0
    }
  }

  const fallback = params.defaultScale ?? 1;
  return {
    scale: fallback >= 0.5 && fallback <= 4.0 ? fallback : 1,
  };
}

function classifyDesktopGroundAndActCall(args: Record<string, unknown>): {
  name: string;
  group: string;
  risk: RiskLevel;
  mutates: boolean;
  governanceArgs: Record<string, unknown>;
} {
  const mode = typeof args['mode'] === 'string' ? args['mode'] : '';
  if (mode === 'inspect_targets') {
    return {
      name: 'desktop_ground_and_act',
      group: 'desktop',
      risk: 'LOW',
      mutates: false,
      governanceArgs: args,
    };
  }
  return {
    name: 'desktop_ground_and_act',
    group: 'desktop',
    risk: 'HIGH',
    mutates: true,
    governanceArgs: args,
  };
}

export function wave8EmbodiedOsTools(deps?: Wave8EmbodiedDeps): ToolDefinition[] {
  const platform = deps?.platform ?? process.platform;

  const archiveBundleTool = defineTool({
    name: 'archive_bundle',
    description:
      'Pure Node.js cross-platform archive (.zip / .tar.gz) pack, Zip-Slip-safe unpack, archive listing, and Cloudflare WAF-safe chunked base64 file staging & slicing.',
    group: 'file',
    mutates: true,
    risk: 'MEDIUM',
    classifyCall: classifyArchiveBundleCall,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'zip_pack',
            'zip_unpack',
            'targz_pack',
            'targz_unpack',
            'stage_chunk_write',
            'read_chunk_base64',
            'list_entries',
          ],
          description: 'Archive or chunked binary transfer operation to execute.',
        },
        sourcePath: {
          type: 'string',
          description: 'Single source file or directory path (for pack or read_chunk_base64).',
        },
        sourcePaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Multiple source file or directory paths for zip_pack / targz_pack.',
        },
        archivePath: {
          type: 'string',
          description: 'Target or source .zip / .tar.gz archive file path.',
        },
        destDir: {
          type: 'string',
          description: 'Destination directory for zip_unpack or targz_unpack.',
        },
        includeIgnored: {
          type: 'boolean',
          description: 'Include .git and node_modules directories when packing (default false).',
        },
        targetPath: {
          type: 'string',
          description: 'Final destination file path for stage_chunk_write.',
        },
        chunkBase64: {
          type: 'string',
          description: 'Base64-encoded binary slice for stage_chunk_write.',
        },
        chunkIndex: {
          type: 'integer',
          minimum: 0,
          maximum: 511,
          description: '0-based chunk index for stage_chunk_write.',
        },
        totalChunks: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_STAGE_CHUNKS,
          description: 'Total expected chunk count (1..512) for stage_chunk_write.',
        },
        expectedSha256: {
          type: 'string',
          description: 'Optional 64-char hex SHA-256 checksum verified upon final chunk assembly.',
        },
        offsetBytes: {
          type: 'integer',
          minimum: 0,
          description: 'Byte offset for read_chunk_base64 (default 0).',
        },
        maxChunkBytes: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_READ_CHUNK_BYTES,
          description: 'Maximum slice byte size for read_chunk_base64 (default 524288, max 2097152).',
        },
      },
    },
    handler: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
      try {
        assertNotAborted(ctx.control?.signal);
        const action = typeof args['action'] === 'string' ? args['action'] : '';

        if (action === 'zip_pack' || action === 'targz_pack') {
          const rawArchivePath =
            typeof args['archivePath'] === 'string' ? args['archivePath'] : '';
          if (!rawArchivePath.trim()) {
            return failTool(`archivePath is required for "${action}".`);
          }
          const archiveAbs = resolveSafePolicyPath(rawArchivePath, ctx, true);

          const collectedRawSources: string[] = [];
          if (typeof args['sourcePath'] === 'string' && args['sourcePath'].trim().length > 0) {
            collectedRawSources.push(args['sourcePath']);
          }
          if (Array.isArray(args['sourcePaths'])) {
            for (const item of args['sourcePaths']) {
              if (typeof item === 'string' && item.trim().length > 0) {
                collectedRawSources.push(item);
              }
            }
          }
          const includeIgnored = args['includeIgnored'] === true;
          const entries = collectPackableEntries(
            collectedRawSources,
            archiveAbs,
            includeIgnored,
            ctx,
          );

          if (action === 'zip_pack') {
            const { zipBuffer, totalBytes } = buildZipBuffer(entries, ctx.control?.signal);
            writeFileAtomic(archiveAbs, zipBuffer, platform);
            const sha256 = sha256Hex(zipBuffer);
            return {
              ok: true,
              data: {
                action: 'zip_pack',
                archivePath: archiveAbs,
                entryCount: entries.length,
                totalBytes,
                compressedBytes: zipBuffer.byteLength,
                sha256,
              },
              content: [
                buildResourceLinkBlock(archiveAbs, 'application/zip', zipBuffer.byteLength),
              ],
            };
          }

          const { gzBuffer, totalBytes } = buildTarGzBuffer(entries, ctx.control?.signal);
          writeFileAtomic(archiveAbs, gzBuffer, platform);
          const sha256 = sha256Hex(gzBuffer);
          return {
            ok: true,
            data: {
              action: 'targz_pack',
              archivePath: archiveAbs,
              entryCount: entries.length,
              totalBytes,
              compressedBytes: gzBuffer.byteLength,
              sha256,
            },
            content: [
              buildResourceLinkBlock(archiveAbs, 'application/gzip', gzBuffer.byteLength),
            ],
          };
        }

        if (action === 'zip_unpack' || action === 'targz_unpack') {
          const rawArchivePath =
            typeof args['archivePath'] === 'string' ? args['archivePath'] : '';
          const rawDestDir = typeof args['destDir'] === 'string' ? args['destDir'] : '';
          if (!rawArchivePath.trim() || !rawDestDir.trim()) {
            return failTool(`archivePath and destDir are required for "${action}".`);
          }

          const archiveAbs = resolveSafePolicyPath(rawArchivePath, ctx, false);
          const destDirAbs = resolveSafePolicyPath(rawDestDir, ctx, true);

          const archiveStat = lstatSync(archiveAbs);
          if (archiveStat.isSymbolicLink() || !archiveStat.isFile()) {
            return failTool(`archivePath must be a regular file (symlinks not allowed): ${archiveAbs}`);
          }
          if (archiveStat.size > MAX_ARCHIVE_BYTES + 16 * 1024 * 1024) {
            return failTool(`Archive exceeds maximum compressed size safety threshold.`);
          }

          if (existsSync(destDirAbs) && lstatSync(destDirAbs).isSymbolicLink()) {
            return failTool(`destDir must not be a symbolic link: ${destDirAbs}`);
          }
          mkdirSync(destDirAbs, { recursive: true });

          const archiveBuf = readFileSync(archiveAbs);

          if (action === 'zip_unpack') {
            const parsedEntries = parseZipCentralDirectory(archiveBuf);
            let totalUncompressed = 0;
            const extractedFiles: string[] = [];

            // Pre-validate every entry path BEFORE writing anything to disk
            const validatedPlan: Array<{
              entry: ParsedZipEntry;
              cleanRelPath: string;
              targetAbs: string;
            }> = [];

            for (const entry of parsedEntries) {
              assertNotAborted(ctx.control?.signal);
              if (entry.isSymlink) {
                throw new Error(
                  `Zip-Slip security block: symlink entry "${entry.rawName}" is forbidden.`,
                );
              }
              if (entry.isDirectory) {
                const stripped = entry.rawName.replace(/[\\/]+$/, '');
                if (stripped.length > 0) {
                  const cleanDirRel = sanitizeArchiveEntryPath(stripped);
                  const dirTarget = resolve(destDirAbs, ...cleanDirRel.split('/'));
                  resolveSafePolicyPath(dirTarget, ctx, true);
                  assertNoExistingSymlinkChainWithin(destDirAbs, dirTarget, ctx);
                }
                continue;
              }
              const cleanRelPath = sanitizeArchiveEntryPath(entry.rawName);
              const targetAbs = resolve(destDirAbs, ...cleanRelPath.split('/'));
              const safeTarget = resolveSafePolicyPath(targetAbs, ctx, true);
              assertNoExistingSymlinkChainWithin(destDirAbs, safeTarget, ctx);
              validatedPlan.push({ entry, cleanRelPath, targetAbs: safeTarget });
            }

            for (const item of validatedPlan) {
              assertNotAborted(ctx.control?.signal);
              const remaining = MAX_ARCHIVE_BYTES - totalUncompressed;
              if (remaining < 0) {
                throw new Error(
                  `ZIP bomb guard triggered: cumulative extracted bytes exceed ${MAX_ARCHIVE_BYTES}.`,
                );
              }
              const filePayload = extractZipEntryPayload(archiveBuf, item.entry, remaining);
              totalUncompressed += filePayload.byteLength;
              if (totalUncompressed > MAX_ARCHIVE_BYTES) {
                throw new Error(
                  `ZIP bomb guard triggered: cumulative extracted bytes exceed ${MAX_ARCHIVE_BYTES}.`,
                );
              }
              assertNoExistingSymlinkChainWithin(destDirAbs, item.targetAbs, ctx);
              writeFileAtomic(item.targetAbs, filePayload, platform);
              extractedFiles.push(item.cleanRelPath);
            }

            return {
              ok: true,
              data: {
                action: 'zip_unpack',
                archivePath: archiveAbs,
                destDir: destDirAbs,
                entryCount: extractedFiles.length,
                totalBytes: totalUncompressed,
                files: extractedFiles,
              },
            };
          }

          // targz_unpack
          const { tarBuf, entries, totalBytes } = decompressAndParseTarGz(archiveBuf);
          const validatedTarPlan: Array<{
            entry: ParsedTarEntry;
            cleanRelPath: string;
            targetAbs: string;
          }> = [];

          for (const entry of entries) {
            assertNotAborted(ctx.control?.signal);
            const cleanRelPath = sanitizeArchiveEntryPath(entry.rawName);
            const targetAbs = resolve(destDirAbs, ...cleanRelPath.split('/'));
            const safeTarget = resolveSafePolicyPath(targetAbs, ctx, true);
            assertNoExistingSymlinkChainWithin(destDirAbs, safeTarget, ctx);
            validatedTarPlan.push({ entry, cleanRelPath, targetAbs: safeTarget });
          }

          const extractedFiles: string[] = [];
          for (const item of validatedTarPlan) {
            assertNotAborted(ctx.control?.signal);
            const slice = Buffer.from(
              tarBuf.subarray(item.entry.dataOffset, item.entry.dataOffset + item.entry.size),
            );
            assertNoExistingSymlinkChainWithin(destDirAbs, item.targetAbs, ctx);
            writeFileAtomic(item.targetAbs, slice, platform);
            extractedFiles.push(item.cleanRelPath);
          }

          return {
            ok: true,
            data: {
              action: 'targz_unpack',
              archivePath: archiveAbs,
              destDir: destDirAbs,
              entryCount: extractedFiles.length,
              totalBytes,
              files: extractedFiles,
            },
          };
        }

        if (action === 'list_entries') {
          const rawArchivePath =
            typeof args['archivePath'] === 'string'
              ? args['archivePath']
              : typeof args['sourcePath'] === 'string'
                ? args['sourcePath']
                : '';
          if (!rawArchivePath.trim()) {
            return failTool('archivePath is required for "list_entries".');
          }
          const archiveAbs = resolveSafePolicyPath(rawArchivePath, ctx, false);
          const st = lstatSync(archiveAbs);
          if (st.isSymbolicLink() || !st.isFile()) {
            return failTool(`archivePath must be a regular file: ${archiveAbs}`);
          }
          if (st.size > MAX_ARCHIVE_BYTES + 16 * 1024 * 1024) {
            return failTool('Archive exceeds maximum size limit for inspection.');
          }

          const buf = readFileSync(archiveAbs);
          const format = detectArchiveFormat(buf, archiveAbs);

          if (format === 'zip') {
            const parsed = parseZipCentralDirectory(buf);
            const summaries: ArchiveEntrySummary[] = [];
            let totalBytes = 0;
            for (const entry of parsed) {
              if (entry.isDirectory) continue;
              const cleanName = sanitizeArchiveEntryPath(entry.rawName);
              totalBytes += entry.uncompressedSize;
              summaries.push({
                name: cleanName,
                size: entry.uncompressedSize,
                compressedSize: entry.compressedSize,
              });
            }
            return {
              ok: true,
              data: {
                action: 'list_entries',
                format: 'zip',
                archivePath: archiveAbs,
                entryCount: summaries.length,
                totalBytes,
                entries: summaries,
              },
            };
          }

          const { entries, totalBytes } = decompressAndParseTarGz(buf);
          const summaries: ArchiveEntrySummary[] = entries.map((entry) => ({
            name: sanitizeArchiveEntryPath(entry.rawName),
            size: entry.size,
            compressedSize: entry.size,
          }));
          return {
            ok: true,
            data: {
              action: 'list_entries',
              format: 'targz',
              archivePath: archiveAbs,
              entryCount: summaries.length,
              totalBytes,
              entries: summaries,
            },
          };
        }

        if (action === 'stage_chunk_write') {
          const rawTargetPath =
            typeof args['targetPath'] === 'string' ? args['targetPath'] : '';
          const rawChunkBase64 =
            typeof args['chunkBase64'] === 'string' ? args['chunkBase64'] : undefined;
          const chunkIndex =
            typeof args['chunkIndex'] === 'number' ? args['chunkIndex'] : Number.NaN;
          const totalChunks =
            typeof args['totalChunks'] === 'number' ? args['totalChunks'] : Number.NaN;
          const expectedSha256 =
            typeof args['expectedSha256'] === 'string' && args['expectedSha256'].trim().length > 0
              ? args['expectedSha256'].trim().toLowerCase()
              : undefined;

          if (!rawTargetPath.trim()) {
            return failTool('targetPath is required for "stage_chunk_write".');
          }
          if (rawChunkBase64 === undefined) {
            return failTool('chunkBase64 is required for "stage_chunk_write".');
          }
          if (
            !Number.isSafeInteger(totalChunks) ||
            totalChunks < 1 ||
            totalChunks > MAX_STAGE_CHUNKS
          ) {
            return failTool(`totalChunks must be an integer between 1 and ${MAX_STAGE_CHUNKS}.`);
          }
          if (
            !Number.isSafeInteger(chunkIndex) ||
            chunkIndex < 0 ||
            chunkIndex >= totalChunks
          ) {
            return failTool(
              `chunkIndex must be an integer in 0..${totalChunks - 1} (got ${String(chunkIndex)}).`,
            );
          }
          if (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expectedSha256)) {
            return failTool('expectedSha256 must be a 64-character hexadecimal SHA-256 digest.');
          }

          const targetAbs = resolveSafePolicyPath(rawTargetPath, ctx, true);
          const chunkBuf = decodeStrictBase64(rawChunkBase64);
          if (chunkBuf.byteLength > MAX_SINGLE_STAGE_CHUNK_BYTES) {
            return failTool(
              `Decoded chunk exceeds single-chunk safety limit (${MAX_SINGLE_STAGE_CHUNK_BYTES} bytes).`,
            );
          }

          const targetHashPrefix = createHash('sha256')
            .update(targetAbs)
            .digest('hex')
            .slice(0, 16);
          const stageDir = join(
            dirname(targetAbs),
            `.${basename(targetAbs)}.part.${targetHashPrefix}.n${totalChunks}`,
          );
          resolveSafePolicyPath(stageDir, ctx, true);

          if (existsSync(stageDir) && lstatSync(stageDir).isSymbolicLink()) {
            return failTool(`Refusing to use symbolic link staging directory: ${stageDir}`);
          }
          mkdirSync(stageDir, { recursive: true });

          const partFile = join(stageDir, `part.${String(chunkIndex).padStart(4, '0')}`);
          writeFileAtomic(partFile, chunkBuf, platform);

          let receivedChunks = 0;
          for (let idx = 0; idx < totalChunks; idx += 1) {
            const candidatePart = join(stageDir, `part.${String(idx).padStart(4, '0')}`);
            if (existsSync(candidatePart)) {
              receivedChunks += 1;
            }
          }

          if (receivedChunks < totalChunks) {
            return {
              ok: true,
              data: {
                complete: false,
                receivedChunks,
                totalChunks,
              },
            };
          }

          // All 0..totalChunks-1 parts present: verify total size + optional SHA-256 and assemble atomically
          const partBuffers: Buffer[] = [];
          let assembledBytes = 0;
          const hash = createHash('sha256');

          try {
            for (let idx = 0; idx < totalChunks; idx += 1) {
              assertNotAborted(ctx.control?.signal);
              const candidatePart = join(stageDir, `part.${String(idx).padStart(4, '0')}`);
              const partData = readFileSync(candidatePart);
              assembledBytes += partData.byteLength;
              if (assembledBytes > MAX_ARCHIVE_BYTES) {
                rmSync(stageDir, { recursive: true, force: true });
                return failTool(
                  `Staged payload exceeds maximum allowed size (${MAX_ARCHIVE_BYTES} bytes).`,
                );
              }
              hash.update(partData);
              partBuffers.push(partData);
            }

            const actualSha256 = hash.digest('hex');
            if (expectedSha256 !== undefined && actualSha256 !== expectedSha256) {
              rmSync(stageDir, { recursive: true, force: true });
              return failTool(
                `SHA-256 verification failed for "${basename(targetAbs)}": expected ${expectedSha256}, got ${actualSha256}.`,
              );
            }

            const fullPayload = Buffer.concat(partBuffers);
            writeFileAtomic(targetAbs, fullPayload, platform);
            rmSync(stageDir, { recursive: true, force: true });

            return {
              ok: true,
              data: {
                complete: true,
                targetPath: targetAbs,
                bytes: assembledBytes,
                sha256: actualSha256,
              },
              content: [
                buildResourceLinkBlock(targetAbs, 'application/octet-stream', assembledBytes),
              ],
            };
          } catch (assembleErr) {
            rmSync(stageDir, { recursive: true, force: true });
            throw assembleErr;
          }
        }

        if (action === 'read_chunk_base64') {
          const rawSourcePath =
            typeof args['sourcePath'] === 'string' ? args['sourcePath'] : '';
          if (!rawSourcePath.trim()) {
            return failTool('sourcePath is required for "read_chunk_base64".');
          }
          const sourceAbs = resolveSafePolicyPath(rawSourcePath, ctx, false);
          const st = statSync(sourceAbs);
          if (!st.isFile()) {
            return failTool(`sourcePath must be a regular file: ${sourceAbs}`);
          }

          const offsetBytes =
            typeof args['offsetBytes'] === 'number' ? args['offsetBytes'] : 0;
          const maxChunkBytes =
            typeof args['maxChunkBytes'] === 'number'
              ? args['maxChunkBytes']
              : DEFAULT_READ_CHUNK_BYTES;

          if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0) {
            return failTool('offsetBytes must be a non-negative integer.');
          }
          if (
            !Number.isSafeInteger(maxChunkBytes) ||
            maxChunkBytes < 1 ||
            maxChunkBytes > MAX_READ_CHUNK_BYTES
          ) {
            return failTool(
              `maxChunkBytes must be an integer between 1 and ${MAX_READ_CHUNK_BYTES}.`,
            );
          }

          const totalBytes = st.size;
          const fd = openSync(sourceAbs, 'r');
          try {
            const sliceLength =
              offsetBytes >= totalBytes
                ? 0
                : Math.min(maxChunkBytes, totalBytes - offsetBytes);
            const rawSlice = Buffer.allocUnsafe(sliceLength);
            let readTotal = 0;
            while (readTotal < sliceLength) {
              const n = readSync(
                fd,
                rawSlice,
                readTotal,
                sliceLength - readTotal,
                offsetBytes + readTotal,
              );
              if (n <= 0) break;
              readTotal += n;
            }
            const chunkBuf = Buffer.from(rawSlice.subarray(0, readTotal));
            const chunkBytes = chunkBuf.byteLength;
            const eof = offsetBytes + chunkBytes >= totalBytes;
            const sha256 =
              totalBytes <= MAX_ARCHIVE_BYTES * 2
                ? computeFileSha256Bounded(fd, totalBytes)
                : sha256Hex(chunkBuf);

            return {
              ok: true,
              data: {
                sourcePath: sourceAbs,
                totalBytes,
                offsetBytes,
                chunkBytes,
                eof,
                sha256,
                chunkBase64: chunkBuf.toString('base64'),
              },
            };
          } finally {
            closeSync(fd);
          }
        }

        return failTool(
          `Unsupported archive_bundle action "${action}". Expected zip_pack, zip_unpack, targz_pack, targz_unpack, stage_chunk_write, read_chunk_base64, or list_entries.`,
        );
      } catch (err) {
        return failTool(err);
      }
    },
  });

  const desktopGroundAndActTool = defineTool({
    name: 'desktop_ground_and_act',
    description:
      'Unified 1-roundtrip DPI-aware OS UI Grounding + Action tool across Windows, macOS, and Linux. Matches targets against Accessibility UI trees first with OCR bounding-box fallback, computes logical-to-physical DPI scaling, and either lists interactive candidates or actuates click/double-click/right-click/type.',
    group: 'desktop',
    mutates: true,
    risk: 'HIGH',
    classifyCall: classifyDesktopGroundAndActCall,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['mode'],
      properties: {
        mode: {
          type: 'string',
          enum: [
            'inspect_targets',
            'click_target',
            'double_click_target',
            'right_click_target',
            'type_into_target',
          ],
          description: 'Grounding inspection or immediate UI actuation mode.',
        },
        targetQuery: {
          type: 'string',
          description:
            'Case-insensitive and diacritic-insensitive label/text query matched against Accessibility UI nodes first and OCR boxes fallback.',
        },
        targetRole: {
          type: 'string',
          description: 'Optional semantic role filter (e.g. "button", "textfield", "menuitem").',
        },
        textToType: {
          type: 'string',
          description: 'Text payload typed into the grounded element when mode is "type_into_target".',
        },
        pressEnterAfterType: {
          type: 'boolean',
          description: 'Press Return after typing text when mode is "type_into_target".',
        },
        dpiScale: {
          type: 'number',
          minimum: 0.5,
          maximum: 4.0,
          description:
            'Logical-to-physical DPI scale factor (0.5..4.0). Auto-detected from window bounds vs screenshot dimensions when omitted.',
        },
        windowId: {
          type: 'string',
          description: 'Optional OS window identifier to scope Accessibility inspection.',
        },
        display: {
          type: 'string',
          description: 'Optional X11/virtual display identifier (e.g. ":99" or "native:0").',
        },
        maxDepth: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: 'Accessibility tree traversal depth (1..10, default 5).',
        },
        ocrBoxes: {
          type: 'array',
          description: 'Optional pre-computed OCR bounding boxes from vision_ocr.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['text', 'x', 'y', 'width', 'height'],
            properties: {
              text: { type: 'string' },
              x: { type: 'number' },
              y: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
              confidence: { type: 'number' },
            },
          },
        },
      },
    },
    handler: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
      try {
        const signal = ctx.control?.signal;
        assertNotAborted(signal);

        const rawMode = typeof args['mode'] === 'string' ? args['mode'] : '';
        if (
          rawMode !== 'inspect_targets' &&
          rawMode !== 'click_target' &&
          rawMode !== 'double_click_target' &&
          rawMode !== 'right_click_target' &&
          rawMode !== 'type_into_target'
        ) {
          return failTool(
            `Invalid mode "${rawMode}". Expected inspect_targets, click_target, double_click_target, right_click_target, or type_into_target.`,
          );
        }
        const mode: DesktopGroundMode = rawMode;

        const targetQuery =
          typeof args['targetQuery'] === 'string' && args['targetQuery'].trim().length > 0
            ? args['targetQuery'].trim()
            : undefined;
        const targetRole =
          typeof args['targetRole'] === 'string' && args['targetRole'].trim().length > 0
            ? args['targetRole'].trim()
            : undefined;
        const textToType =
          typeof args['textToType'] === 'string' ? args['textToType'] : undefined;
        const pressEnterAfterType = args['pressEnterAfterType'] === true;
        const explicitDpiScale =
          typeof args['dpiScale'] === 'number' ? args['dpiScale'] : undefined;
        const windowId =
          typeof args['windowId'] === 'string' && args['windowId'].trim().length > 0
            ? args['windowId'].trim()
            : undefined;
        const display =
          typeof args['display'] === 'string' && args['display'].trim().length > 0
            ? args['display'].trim()
            : undefined;
        const maxDepth =
          typeof args['maxDepth'] === 'number' ? args['maxDepth'] : 5;

        if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 10) {
          return failTool('maxDepth must be an integer between 1 and 10.');
        }

        if (mode !== 'inspect_targets' && targetQuery === undefined && targetRole === undefined) {
          return failTool(
            `targetQuery or targetRole is required when mode is "${mode}".`,
          );
        }

        if (mode === 'type_into_target') {
          if (textToType === undefined || textToType.length === 0) {
            return failTool('textToType (non-empty string) is required when mode is "type_into_target".');
          }
          if (textToType.includes('\0')) {
            return failTool('textToType must not contain NUL bytes.');
          }
        }

        const desktop = resolveDesktopController(ctx, deps);
        const a11yTree = await desktop.inspectAccessibilityTree({
          maxDepth,
          ...(windowId !== undefined ? { windowId } : {}),
          ...(display !== undefined ? { display } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });

        const flatA11y = flattenAccessibilityNodes(a11yTree.root, maxDepth);

        // Locate reference window bounds for automatic logical-to-physical DPI scale computation
        let referenceWindowBounds: WindowBounds | undefined;
        if (windowId !== undefined) {
          const matchedWinNode = flatA11y.find((n) => n.id === windowId);
          if (matchedWinNode) {
            referenceWindowBounds = matchedWinNode.bounds;
          }
        }
        if (!referenceWindowBounds) {
          const firstWindow = flatA11y.find(
            (n) => normalizeDiacritics(n.role) === 'window' || normalizeDiacritics(n.role) === 'application',
          );
          if (firstWindow) {
            referenceWindowBounds = firstWindow.bounds;
          }
        }

        const { scale, capturedPng } = await detectEffectiveDpiScale({
          explicitScale: explicitDpiScale,
          defaultScale: deps?.defaultDpiScale,
          desktop,
          windowBounds: referenceWindowBounds,
          windowId,
          display,
          signal,
        });

        const normalizedOcrBoxes: OcrBoundingBox[] = [];
        if (Array.isArray(args['ocrBoxes'])) {
          for (const rawItem of args['ocrBoxes']) {
            if (!rawItem || typeof rawItem !== 'object') continue;
            const parsed = normalizeOcrBox(rawItem as OcrBoxCandidateInput);
            if (parsed) normalizedOcrBoxes.push(parsed);
          }
        }

        const buildScoredCandidates = (
          ocrList: readonly OcrBoundingBox[],
        ): GroundedTargetCandidate[] => {
          const candidates: GroundedTargetCandidate[] = [];

          for (const node of flatA11y) {
            const score = scoreCandidateMatch({
              source: 'a11y',
              text: node.name,
              role: node.role,
              targetQuery,
              targetRole,
            });
            if (score <= 0) continue;
            candidates.push({
              source: 'a11y',
              text: node.name,
              role: node.role,
              ...(node.id !== undefined ? { id: node.id } : {}),
              bounds: node.bounds,
              point: computePointDetails(node.bounds, scale, 'a11y', explicitDpiScale),
              score,
            });
          }

          for (const box of ocrList) {
            const bounds: WindowBounds = {
              x: box.x,
              y: box.y,
              width: box.width,
              height: box.height,
            };
            const score = scoreCandidateMatch({
              source: 'ocr',
              text: box.text,
              role: 'ocr_text',
              targetQuery,
              targetRole,
            });
            if (score <= 0) continue;
            candidates.push({
              source: 'ocr',
              text: box.text,
              role: 'ocr_text',
              bounds,
              point: computePointDetails(bounds, scale, 'ocr', explicitDpiScale),
              score,
            });
          }

          candidates.sort((left, right) => {
            if (right.score !== left.score) return right.score - left.score;
            if (left.source !== right.source) return left.source === 'a11y' ? -1 : 1;
            const leftArea = left.bounds.width * left.bounds.height;
            const rightArea = right.bounds.width * right.bounds.height;
            return leftArea - rightArea;
          });

          return candidates;
        };

        let candidates = buildScoredCandidates(normalizedOcrBoxes);

        // Invoke optional deps.ocrFallbackFn when Accessibility + provided ocrBoxes found no match
        const hasA11yMatch = candidates.some((c) => c.source === 'a11y');
        if (
          !hasA11yMatch &&
          normalizedOcrBoxes.length === 0 &&
          deps?.ocrFallbackFn !== undefined &&
          (mode === 'inspect_targets' || candidates.length === 0)
        ) {
          let fallbackPng = capturedPng;
          if (!fallbackPng) {
            try {
              const shot = await desktop.captureScreenshot({
                ...(windowId !== undefined ? { windowId } : {}),
                ...(display !== undefined ? { display } : {}),
                ...(signal !== undefined ? { signal } : {}),
              });
              fallbackPng = shot.png;
            } catch {
              // Ignore screenshot failure; ocrFallbackFn may still inspect by windowId/display
            }
          }
          const fallbackRawBoxes = await deps.ocrFallbackFn({
            ...(fallbackPng !== undefined ? { png: fallbackPng } : {}),
            ...(windowId !== undefined ? { windowId } : {}),
            ...(display !== undefined ? { display } : {}),
            ...(signal !== undefined ? { signal } : {}),
          });
          for (const rawItem of fallbackRawBoxes) {
            const parsed = normalizeOcrBox(rawItem);
            if (parsed) normalizedOcrBoxes.push(parsed);
          }
          candidates = buildScoredCandidates(normalizedOcrBoxes);
        }

        if (mode === 'inspect_targets') {
          const topCandidates = candidates.slice(0, 25);
          return {
            ok: true,
            data: {
              mode: 'inspect_targets',
              backend: a11yTree.backend,
              dpiScale: scale,
              totalMatched: candidates.length,
              returnedCount: topCandidates.length,
              candidates: topCandidates,
            },
            content: [
              buildTextSummaryBlock(
                `Inspected ${topCandidates.length} grounded UI target(s) via ${a11yTree.backend} (dpiScale=${scale}).`,
              ),
            ],
          };
        }

        const winner = candidates[0];
        if (!winner) {
          return failTool(
            `No UI target matched query=${JSON.stringify(targetQuery ?? '')} role=${JSON.stringify(targetRole ?? '')} across ${flatA11y.length} accessibility node(s) and ${normalizedOcrBoxes.length} OCR box(es).`,
          );
        }

        const actX = clampDesktopCoord(winner.point.scaledX);
        const actY = clampDesktopCoord(winner.point.scaledY);
        const sendOpts = {
          ...(display !== undefined ? { display } : {}),
          ...(signal !== undefined ? { signal } : {}),
        };
        const executedSteps: string[] = [];

        if (mode === 'click_target') {
          const clickAction: DesktopInputAction = {
            type: 'mouse_click',
            x: actX,
            y: actY,
            button: 'left',
            double: false,
          };
          await desktop.sendInput(clickAction, sendOpts);
          executedSteps.push(`mouse_click(left,${actX},${actY})`);
        } else if (mode === 'double_click_target') {
          const dblClickAction: DesktopInputAction = {
            type: 'mouse_click',
            x: actX,
            y: actY,
            button: 'left',
            double: true,
          };
          await desktop.sendInput(dblClickAction, sendOpts);
          executedSteps.push(`mouse_click(double-left,${actX},${actY})`);
        } else if (mode === 'right_click_target') {
          const rightClickAction: DesktopInputAction = {
            type: 'mouse_click',
            x: actX,
            y: actY,
            button: 'right',
            double: false,
          };
          await desktop.sendInput(rightClickAction, sendOpts);
          executedSteps.push(`mouse_click(right,${actX},${actY})`);
        } else if (mode === 'type_into_target') {
          const focusClickAction: DesktopInputAction = {
            type: 'mouse_click',
            x: actX,
            y: actY,
            button: 'left',
            double: false,
          };
          await desktop.sendInput(focusClickAction, sendOpts);
          executedSteps.push(`mouse_click(left,${actX},${actY})`);

          const keyTypeAction: DesktopInputAction = {
            type: 'key_type',
            text: textToType ?? '',
          };
          await desktop.sendInput(keyTypeAction, sendOpts);
          executedSteps.push(`key_type(${(textToType ?? '').length} chars)`);

          if (pressEnterAfterType) {
            const enterAction: DesktopInputAction = {
              type: 'key_press',
              combo: 'Return',
            };
            await desktop.sendInput(enterAction, sendOpts);
            executedSteps.push('key_press(Return)');
          }
        }

        const actionExecuted = executedSteps.join(' -> ');

        return {
          ok: true,
          data: {
            mode,
            backend: a11yTree.backend,
            matchedSource: winner.source,
            matchedText: winner.text,
            role: winner.role,
            ...(winner.id !== undefined ? { nodeId: winner.id } : {}),
            bounds: winner.bounds,
            point: winner.point,
            logicalPoint: {
              x: winner.point.logicalX,
              y: winner.point.logicalY,
            },
            actuatedPoint: {
              x: actX,
              y: actY,
            },
            dpiScale: scale,
            actionExecuted,
          },
          content: [
            buildTextSummaryBlock(
              `Grounded "${winner.text}" (${winner.source}/${winner.role}) -> ${actionExecuted} [dpiScale=${scale}].`,
            ),
          ],
        };
      } catch (err) {
        return failTool(err);
      }
    },
  });

  return [archiveBundleTool, desktopGroundAndActTool];
}
