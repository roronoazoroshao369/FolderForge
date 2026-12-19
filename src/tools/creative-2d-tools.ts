import { execFile as nodeExecFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, relative, sep } from 'node:path';
import { z } from 'zod';
import { defineTool } from './registry.js';
import type { FrozenTool } from './schema-lock.js';
import type { ToolContentBlock, ToolContext, ToolDefinition } from '../core/types.js';

export const FROZEN_CREATIVE_2D_TOOLS: readonly FrozenTool[] = [
  { name: 'creative_generate_svg', mutates: false, risk: 'LOW' },
  { name: 'creative_svg_document', mutates: true, risk: 'MEDIUM' },
  { name: 'creative_svg_inspect', mutates: false, risk: 'LOW' },
  { name: 'creative_vector_raster_export', mutates: true, risk: 'MEDIUM' },
] as const;

// ---------------------------------------------------------------------------
// 1. Legacy v1 in-memory deterministic SVG tool (100% backward-compatible)
// ---------------------------------------------------------------------------

const MAX_SIDE = 4096;
const MAX_SHAPES = 32;
const size = z.int().min(1).max(MAX_SIDE);
const coordinate = z.int().min(0).max(MAX_SIDE);
const fill = z.string().length(7).regex(/^#[0-9A-Fa-f]{6}$/);
const shape = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('rect'), x: coordinate, y: coordinate, width: size, height: size, fill }),
  z.strictObject({ kind: z.literal('circle'), cx: coordinate, cy: coordinate, r: size, fill }),
]);
const scene = z.strictObject({
  width: size, height: size, shapes: z.array(shape).min(1).max(MAX_SHAPES),
});

function invalid(reason: string) {
  return { ok: false, error: 'Invalid SVG scene: ' + reason };
}

function generate(args: Record<string, unknown>) {
  // Reject oversized arrays before validation walks any of their elements.
  if (!Array.isArray(args.shapes) || args.shapes.length < 1 || args.shapes.length > MAX_SHAPES) {
    return invalid('expected 1–32 ordered shapes.');
  }
  const parsed = scene.safeParse(args);
  if (!parsed.success) return invalid('expected bounded integer geometry and six-digit hex fills only.');
  const { width, height, shapes } = parsed.data;
  const lines = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
  ];
  for (const item of shapes) {
    if (item.kind === 'rect') {
      const { x, y, width: w, height: h } = item;
      if (x + w > width || y + h > height) return invalid('rectangle falls outside the canvas.');
      lines.push(`  <rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${item.fill.toLowerCase()}"/>`);
    } else {
      const { cx, cy, r } = item;
      if (cx - r < 0 || cy - r < 0 || cx + r > width || cy + r > height) {
        return invalid('circle falls outside the canvas.');
      }
      lines.push(`  <circle cx="${cx}" cy="${cy}" r="${r}" fill="${item.fill.toLowerCase()}"/>`);
    }
  }
  // All interpolated values are bounded integers or ASCII hex. Even 32
  // maximum-width rectangles fit comfortably inside 4 KiB of SVG source.
  return { ok: true, data: { svg: [...lines, '</svg>', ''].join('\n'), width, height, shapeCount: shapes.length } };
}

// ---------------------------------------------------------------------------
// 2. Creative 2D v2: Layered SVG Document Model, Inspector & Raster/PDF Export
// ---------------------------------------------------------------------------

const MAX_DOC_ELEMENTS = 512;
const MAX_DOC_SIDE = 16_384;
const MAX_SVG_FILE_BYTES = 2 * 1024 * 1024;
const MAX_EXPORT_SIDE = 8192;

const ALLOWED_ELEMENT_TAGS = new Set([
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'path',
  'text',
] as const);

export type SvgElementTag =
  | 'rect'
  | 'circle'
  | 'ellipse'
  | 'line'
  | 'polyline'
  | 'polygon'
  | 'path'
  | 'text';

export interface SvgGradientStopModel {
  offset: string;
  color: string;
  opacity?: number;
}

export interface SvgLinearGradientModel {
  id: string;
  x1: string;
  y1: string;
  x2: string;
  y2: string;
  stops: SvgGradientStopModel[];
}

export interface SvgLayerModel {
  id: string;
  name: string;
}

export interface SvgElementModel {
  id: string;
  tag: SvgElementTag;
  layer?: string;
  attributes: Record<string, string>;
  text?: string;
}

export interface SvgDocumentModel {
  width: number;
  height: number;
  viewBox: string;
  gradients: SvgLinearGradientModel[];
  layers: SvgLayerModel[];
  elements: SvgElementModel[];
}

export interface CreativeExecResult {
  stdout: string;
  stderr: string;
}

export interface CreativeExecOptions {
  timeout: number;
  maxBuffer: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export type CreativeExecFileFn = (
  file: string,
  args: readonly string[],
  options: CreativeExecOptions,
) => Promise<CreativeExecResult>;

export interface Creative2dToolsDeps {
  execFile?: CreativeExecFileFn;
  env?: NodeJS.ProcessEnv;
}

const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;
const SAFE_ATTR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;
const SAFE_PATH_D_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,+\-\s]{1,8192}$/;

function defaultCreativeExecFile(
  file: string,
  args: readonly string[],
  options: CreativeExecOptions,
): Promise<CreativeExecResult> {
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

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeXmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function unescapeXml(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

function assertSafeValueString(value: string, fieldName: string): void {
  if (value.includes('\0')) {
    throw new Error(`Unsafe SVG value in ${fieldName}: NUL bytes are forbidden.`);
  }
  if (/<\s*\/?\s*script\b/i.test(value)) {
    throw new Error(`Unsafe SVG content in ${fieldName}: <script> is forbidden.`);
  }
  if (/<\s*\/?\s*foreignObject\b/i.test(value)) {
    throw new Error(`Unsafe SVG content in ${fieldName}: <foreignObject> is forbidden.`);
  }
  if (/\bon[a-z0-9_-]*\s*=/i.test(value)) {
    throw new Error(`Unsafe SVG content in ${fieldName}: inline event handler attributes (on*) are forbidden.`);
  }
  if (/(?:javascript|vbscript|file)\s*:/i.test(value) || /data\s*:/i.test(value)) {
    throw new Error(`Unsafe SVG content in ${fieldName}: javascript:, vbscript:, file:, and data: URIs are forbidden.`);
  }
  if (/https?:\/\//i.test(value) || /^\s*\/\//.test(value) || /url\(\s*['"]?\s*(?:https?:|\/\/)/i.test(value)) {
    throw new Error(`Unsafe SVG content in ${fieldName}: external http(s) references are forbidden.`);
  }
  if (/expression\s*\(|@import\b/i.test(value)) {
    throw new Error(`Unsafe SVG content in ${fieldName}: CSS expressions and @import are forbidden.`);
  }
  // If url(...) is used, allow only local fragment references url(#safeId).
  for (const match of value.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi)) {
    const target = (match[2] ?? '').trim();
    if (!target.startsWith('#') || !SAFE_ID_RE.test(target.slice(1))) {
      throw new Error(`Unsafe SVG url() reference in ${fieldName}: only local fragment #id is permitted.`);
    }
  }
}

function assertSafeAttributePair(attrName: string, attrValue: string): void {
  if (!SAFE_ATTR_NAME_RE.test(attrName)) {
    throw new Error(`Invalid SVG attribute name: ${attrName}`);
  }
  const lower = attrName.toLowerCase();
  if (lower.startsWith('on') || lower.includes(':on')) {
    throw new Error(`Unsafe SVG attribute "${attrName}": on* event handler attributes are forbidden.`);
  }
  if (lower === 'href' || lower === 'xlink:href' || lower === 'src') {
    const trimmed = attrValue.trim();
    if (!trimmed.startsWith('#') || !SAFE_ID_RE.test(trimmed.slice(1))) {
      throw new Error(`Unsafe SVG reference in "${attrName}": external or non-fragment references are forbidden.`);
    }
    return;
  }
  assertSafeValueString(attrValue, attrName);
}

function assertSafeSvgMarkup(rawSvg: string): void {
  if (Buffer.byteLength(rawSvg, 'utf8') > MAX_SVG_FILE_BYTES) {
    throw new Error(`SVG exceeds maximum allowed size (${MAX_SVG_FILE_BYTES} bytes).`);
  }
  if (rawSvg.includes('\0')) {
    throw new Error('Unsafe SVG markup: NUL bytes are forbidden.');
  }
  if (/<\s*\/?\s*script\b/i.test(rawSvg)) {
    throw new Error('Unsafe SVG markup: <script> elements are forbidden.');
  }
  if (/<\s*\/?\s*foreignObject\b/i.test(rawSvg)) {
    throw new Error('Unsafe SVG markup: <foreignObject> elements are forbidden.');
  }
  if (/<\s*!ENTITY\b|<\s*!DOCTYPE\b/i.test(rawSvg)) {
    throw new Error('Unsafe SVG markup: DOCTYPE / XML ENTITY declarations are forbidden.');
  }
  if (/\s(?:[a-z0-9_-]+:)?on[a-z0-9_-]*\s*=/i.test(rawSvg)) {
    throw new Error('Unsafe SVG markup: on* event attributes are forbidden.');
  }
  if (/(?:javascript|vbscript)\s*:/i.test(rawSvg) || /data\s*:\s*text\/html/i.test(rawSvg)) {
    throw new Error('Unsafe SVG markup: javascript:/executable URIs are forbidden.');
  }
  // Strip standard XML namespace declarations before scanning for external http(s) URLs.
  const withoutStdXmlns = rawSvg
    .replace(/xmlns(?::svg)?\s*=\s*(['"])http:\/\/www\.w3\.org\/2000\/svg\1/gi, '')
    .replace(/xmlns:xlink\s*=\s*(['"])http:\/\/www\.w3\.org\/1999\/xlink\1/gi, '');
  if (/https?:\/\//i.test(withoutStdXmlns) || /(?:href|src)\s*=\s*(['"])\s*\/\//i.test(withoutStdXmlns)) {
    throw new Error('Unsafe SVG markup: external http(s) references are forbidden.');
  }
}

function parseAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of attrSource.matchAll(attrRegex)) {
    const key = match[1];
    const val = match[2] ?? match[3] ?? '';
    if (!key) continue;
    if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
    const unescaped = unescapeXml(val);
    assertSafeAttributePair(key, unescaped);
    attrs[key] = unescaped;
  }
  // Catch unquoted or malformed on* attributes that didn't match quoted syntax.
  if (/\bon[a-z0-9_-]*\s*=/i.test(attrSource)) {
    throw new Error('Unsafe SVG attribute: on* event attributes are forbidden.');
  }
  return attrs;
}

export function parseSvgDocument(rawSvg: string): SvgDocumentModel {
  assertSafeSvgMarkup(rawSvg);

  // Strip XML declaration and comments before tokenizing elements.
  const cleaned = rawSvg
    .replace(/^\uFEFF?<\?xml[\s\S]*?\?>/i, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();

  const svgOpenMatch = /^<svg\b([^>]*)>/i.exec(cleaned);
  if (!svgOpenMatch || !/<\/svg>\s*$/i.test(cleaned)) {
    throw new Error('Invalid SVG document: missing root <svg>...</svg> envelope.');
  }
  const rootAttrs = parseAttributes(svgOpenMatch[1] ?? '');
  const parsedWidth = Number.parseFloat(rootAttrs.width ?? '800');
  const parsedHeight = Number.parseFloat(rootAttrs.height ?? '600');
  const width = Number.isFinite(parsedWidth) && parsedWidth >= 1 ? Math.round(parsedWidth) : 800;
  const height = Number.isFinite(parsedHeight) && parsedHeight >= 1 ? Math.round(parsedHeight) : 600;
  const viewBox = rootAttrs.viewBox ?? `0 0 ${width} ${height}`;

  const inner = cleaned
    .slice(svgOpenMatch[0].length)
    .replace(/<\/svg>\s*$/i, '');

  const gradients: SvgLinearGradientModel[] = [];
  const layers: SvgLayerModel[] = [];
  const layerIds = new Set<string>();
  const elements: SvgElementModel[] = [];

  let currentLayerId: string | undefined;
  let inDefs = false;
  let currentGradient: SvgLinearGradientModel | null = null;

  // Tokenize XML tags and text segments in document order.
  const tokenRegex = /<\/?([A-Za-z_][A-Za-z0-9_.:-]*)([^>]*?)\s*(\/?)>|([^<]+)/g;
  let pendingTextTarget: SvgElementModel | null = null;

  for (const token of inner.matchAll(tokenRegex)) {
    const rawToken = token[0];
    const tagName = token[1];
    const attrText = token[2] ?? '';
    const selfClosing = token[3] === '/';
    const textChunk = token[4];

    if (textChunk !== undefined) {
      if (pendingTextTarget) {
        const decoded = unescapeXml(textChunk);
        assertSafeValueString(decoded, 'text');
        pendingTextTarget.text = (pendingTextTarget.text ?? '') + decoded;
      }
      continue;
    }
    if (!tagName) continue;
    const isClosing = rawToken.startsWith('</');
    const lowerTag = tagName.toLowerCase();

    if (lowerTag === 'script' || lowerTag === 'foreignobject') {
      throw new Error(`Unsafe SVG tag <${tagName}> is forbidden.`);
    }

    if (isClosing) {
      if (lowerTag === 'defs') {
        inDefs = false;
      } else if (lowerTag === 'lineargradient') {
        if (currentGradient) {
          gradients.push(currentGradient);
          currentGradient = null;
        }
      } else if (lowerTag === 'g') {
        currentLayerId = undefined;
      } else if (lowerTag === 'text') {
        pendingTextTarget = null;
      }
      continue;
    }

    const attrs = parseAttributes(attrText);

    if (lowerTag === 'defs') {
      if (!selfClosing) inDefs = true;
      continue;
    }

    if (lowerTag === 'lineargradient') {
      const gradId = attrs.id ?? `grad_${gradients.length + 1}`;
      if (!SAFE_ID_RE.test(gradId)) {
        throw new Error(`Invalid linearGradient id: ${gradId}`);
      }
      const grad: SvgLinearGradientModel = {
        id: gradId,
        x1: attrs.x1 ?? '0%',
        y1: attrs.y1 ?? '0%',
        x2: attrs.x2 ?? '100%',
        y2: attrs.y2 ?? '0%',
        stops: [],
      };
      if (selfClosing) {
        gradients.push(grad);
      } else {
        currentGradient = grad;
      }
      continue;
    }

    if (lowerTag === 'stop') {
      if (currentGradient) {
        const offset = attrs.offset ?? '0%';
        const color = attrs['stop-color'] ?? '#000000';
        const stopOpacityRaw = attrs['stop-opacity'];
        const parsedOpacity = stopOpacityRaw !== undefined ? Number(stopOpacityRaw) : undefined;
        currentGradient.stops.push({
          offset,
          color,
          ...(parsedOpacity !== undefined && Number.isFinite(parsedOpacity) ? { opacity: parsedOpacity } : {}),
        });
      }
      continue;
    }

    if (inDefs) continue;

    if (lowerTag === 'g') {
      const groupId = attrs.id ?? attrs['data-layer'] ?? `layer_${layers.length + 1}`;
      if (!SAFE_ID_RE.test(groupId)) {
        throw new Error(`Invalid SVG layer id: ${groupId}`);
      }
      const layerName = attrs['data-layer'] ?? groupId;
      if (!layerIds.has(groupId)) {
        layerIds.add(groupId);
        layers.push({ id: groupId, name: layerName });
      }
      if (!selfClosing) {
        currentLayerId = groupId;
      }
      continue;
    }

    if (!ALLOWED_ELEMENT_TAGS.has(lowerTag as SvgElementTag)) {
      throw new Error(`Unsupported or disallowed SVG tag: <${tagName}>`);
    }

    const elemId = attrs.id ?? `${lowerTag}_${elements.length + 1}`;
    if (!SAFE_ID_RE.test(elemId)) {
      throw new Error(`Invalid SVG element id: ${elemId}`);
    }
    const cleanAttrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'id') continue;
      cleanAttrs[k] = v;
    }
    const element: SvgElementModel = {
      id: elemId,
      tag: lowerTag as SvgElementTag,
      ...(currentLayerId !== undefined ? { layer: currentLayerId } : {}),
      attributes: cleanAttrs,
      ...(lowerTag === 'text' ? { text: '' } : {}),
    };
    elements.push(element);
    if (elements.length > MAX_DOC_ELEMENTS) {
      throw new Error(`SVG exceeds maximum of ${MAX_DOC_ELEMENTS} elements.`);
    }
    if (lowerTag === 'text' && !selfClosing) {
      pendingTextTarget = element;
    }
  }

  return { width, height, viewBox, gradients, layers, elements };
}

function renderElementXml(element: SvgElementModel, indent: string): string {
  const attrPairs: string[] = [`id="${escapeXmlAttr(element.id)}"`];
  for (const [key, val] of Object.entries(element.attributes)) {
    if (key === 'id') continue;
    assertSafeAttributePair(key, val);
    attrPairs.push(`${key}="${escapeXmlAttr(val)}"`);
  }
  const attrString = attrPairs.join(' ');
  if (element.tag === 'text') {
    const content = element.text ?? '';
    assertSafeValueString(content, 'text');
    return `${indent}<text ${attrString}>${escapeXmlText(content)}</text>`;
  }
  return `${indent}<${element.tag} ${attrString}/>`;
}

export function serializeSvgDocument(doc: SvgDocumentModel): string {
  if (doc.elements.length > MAX_DOC_ELEMENTS) {
    throw new Error(`SVG document exceeds maximum of ${MAX_DOC_ELEMENTS} elements.`);
  }
  assertSafeValueString(doc.viewBox, 'viewBox');
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${doc.width}" height="${doc.height}" viewBox="${escapeXmlAttr(doc.viewBox)}">`,
  ];

  if (doc.gradients.length > 0) {
    lines.push('  <defs>');
    for (const grad of doc.gradients) {
      if (!SAFE_ID_RE.test(grad.id)) throw new Error(`Invalid gradient id: ${grad.id}`);
      assertSafeValueString(grad.x1, 'gradient.x1');
      assertSafeValueString(grad.y1, 'gradient.y1');
      assertSafeValueString(grad.x2, 'gradient.x2');
      assertSafeValueString(grad.y2, 'gradient.y2');
      lines.push(
        `    <linearGradient id="${escapeXmlAttr(grad.id)}" x1="${escapeXmlAttr(grad.x1)}" y1="${escapeXmlAttr(grad.y1)}" x2="${escapeXmlAttr(grad.x2)}" y2="${escapeXmlAttr(grad.y2)}">`,
      );
      for (const stop of grad.stops) {
        assertSafeValueString(stop.offset, 'stop.offset');
        assertSafeValueString(stop.color, 'stop.color');
        const opAttr = stop.opacity !== undefined ? ` stop-opacity="${stop.opacity}"` : '';
        lines.push(
          `      <stop offset="${escapeXmlAttr(stop.offset)}" stop-color="${escapeXmlAttr(stop.color)}"${opAttr}/>`,
        );
      }
      lines.push('    </linearGradient>');
    }
    lines.push('  </defs>');
  }

  // Ensure every layer referenced by an element is registered in doc.layers.
  const orderedLayers: SvgLayerModel[] = [...doc.layers];
  const seenLayerIds = new Set(orderedLayers.map((l) => l.id));
  for (const elem of doc.elements) {
    if (elem.layer !== undefined && !seenLayerIds.has(elem.layer)) {
      seenLayerIds.add(elem.layer);
      orderedLayers.push({ id: elem.layer, name: elem.layer });
    }
  }

  // Unlayered root elements first, then each named `<g id="..." data-layer="...">` layer.
  for (const elem of doc.elements) {
    if (elem.layer === undefined) {
      lines.push(renderElementXml(elem, '  '));
    }
  }
  for (const layer of orderedLayers) {
    if (!SAFE_ID_RE.test(layer.id)) throw new Error(`Invalid layer id: ${layer.id}`);
    assertSafeValueString(layer.name, 'layer.name');
    const layerElements = doc.elements.filter((e) => e.layer === layer.id);
    lines.push(`  <g id="${escapeXmlAttr(layer.id)}" data-layer="${escapeXmlAttr(layer.name)}">`);
    for (const elem of layerElements) {
      lines.push(renderElementXml(elem, '    '));
    }
    lines.push('  </g>');
  }

  lines.push('</svg>', '');
  return lines.join('\n');
}

function writeFileAtomic(targetPath: string, data: string | Buffer): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tempPath, data, { mode: 0o644 });
    renameSync(tempPath, targetPath);
  } finally {
    if (existsSync(tempPath)) {
      rmSync(tempPath, { force: true });
    }
  }
}

const gradientStopInputSchema = z.strictObject({
  offset: z.union([z.string().min(1).max(32), z.number().min(0).max(100)]),
  color: z.string().min(1).max(64),
  opacity: z.number().min(0).max(1).optional(),
});

const linearGradientInputSchema = z.strictObject({
  id: z.string().min(1).max(128),
  x1: z.union([z.string().min(1).max(32), z.number().finite()]).optional(),
  y1: z.union([z.string().min(1).max(32), z.number().finite()]).optional(),
  x2: z.union([z.string().min(1).max(32), z.number().finite()]).optional(),
  y2: z.union([z.string().min(1).max(32), z.number().finite()]).optional(),
  stops: z.array(gradientStopInputSchema).min(1).max(32),
});

const layerInputSchema = z.strictObject({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(128).optional(),
});

const pointsInputSchema = z.union([
  z.string().min(1).max(8192),
  z.array(z.tuple([z.number().finite(), z.number().finite()])).min(2).max(2048),
]);

const svgElementInputSchema = z.strictObject({
  id: z.string().min(1).max(128),
  tag: z.enum(['rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path', 'text']),
  layer: z.string().min(1).max(128).optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  rx: z.number().min(0).optional(),
  ry: z.number().min(0).optional(),
  cx: z.number().finite().optional(),
  cy: z.number().finite().optional(),
  r: z.number().positive().optional(),
  x1: z.number().finite().optional(),
  y1: z.number().finite().optional(),
  x2: z.number().finite().optional(),
  y2: z.number().finite().optional(),
  points: pointsInputSchema.optional(),
  d: z.string().min(1).max(8192).optional(),
  text: z.string().max(4096).optional(),
  fontSize: z.number().positive().max(2048).optional(),
  fontFamily: z.string().min(1).max(128).optional(),
  fontWeight: z.union([z.string().min(1).max(32), z.int().min(100).max(900)]).optional(),
  textAnchor: z.enum(['start', 'middle', 'end']).optional(),
  fill: z.string().min(1).max(128).optional(),
  stroke: z.string().min(1).max(128).optional(),
  strokeWidth: z.number().min(0).max(1024).optional(),
  opacity: z.number().min(0).max(1).optional(),
  transform: z.string().min(1).max(512).optional(),
  attributes: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});

const svgDocumentInputSchema = z.strictObject({
  path: z.string().min(1).max(1024),
  mode: z.enum(['create', 'upsert_elements', 'remove_elements']),
  width: z.int().min(1).max(MAX_DOC_SIDE).optional(),
  height: z.int().min(1).max(MAX_DOC_SIDE).optional(),
  viewBox: z.string().min(1).max(128).optional(),
  layers: z.array(layerInputSchema).max(128).optional(),
  gradients: z.array(linearGradientInputSchema).max(64).optional(),
  elements: z.array(svgElementInputSchema).max(MAX_DOC_ELEMENTS).optional(),
  removeIds: z.array(z.string().min(1).max(128)).max(MAX_DOC_ELEMENTS).optional(),
});

const svgInspectInputSchema = z.strictObject({
  path: z.string().min(1).max(1024),
});

const vectorRasterExportInputSchema = z.strictObject({
  inputPath: z.string().min(1).max(1024),
  outputPath: z.string().min(1).max(1024),
  format: z.enum(['png', 'pdf']),
  width: z.int().min(1).max(MAX_EXPORT_SIDE).optional(),
  height: z.int().min(1).max(MAX_EXPORT_SIDE).optional(),
  backend: z.enum(['auto', 'inkscape', 'rsvg-convert', 'gimp']).optional(),
  timeoutMs: z.int().min(1).max(120_000).optional(),
});

type SvgElementInput = z.infer<typeof svgElementInputSchema>;

function normalizePoints(points: z.infer<typeof pointsInputSchema>): string {
  if (typeof points === 'string') {
    assertSafeValueString(points, 'points');
    if (!/^[0-9.,+\-\s]+$/.test(points.trim())) {
      throw new Error('Invalid SVG points string: expected numeric coordinate pairs.');
    }
    return points.trim().replace(/\s+/g, ' ');
  }
  return points.map(([px, py]) => `${px},${py}`).join(' ');
}

function buildElementAttributesFromInput(
  input: SvgElementInput,
  existing?: SvgElementModel,
): { attributes: Record<string, string>; text?: string } {
  const attrs: Record<string, string> = existing && existing.tag === input.tag
    ? { ...existing.attributes }
    : {};

  const setNum = (attrKey: string, val: number | undefined): void => {
    if (val !== undefined) attrs[attrKey] = String(val);
  };
  const setStr = (attrKey: string, val: string | undefined): void => {
    if (val !== undefined) {
      assertSafeAttributePair(attrKey, val);
      attrs[attrKey] = val;
    }
  };

  setNum('x', input.x);
  setNum('y', input.y);
  setNum('width', input.width);
  setNum('height', input.height);
  setNum('rx', input.rx);
  setNum('ry', input.ry);
  setNum('cx', input.cx);
  setNum('cy', input.cy);
  setNum('r', input.r);
  setNum('x1', input.x1);
  setNum('y1', input.y1);
  setNum('x2', input.x2);
  setNum('y2', input.y2);
  if (input.points !== undefined) {
    attrs.points = normalizePoints(input.points);
  }
  if (input.d !== undefined) {
    assertSafeValueString(input.d, 'd');
    if (!SAFE_PATH_D_RE.test(input.d)) {
      throw new Error('Invalid SVG <path> d attribute: contains disallowed characters.');
    }
    attrs.d = input.d.trim();
  }
  setNum('font-size', input.fontSize);
  setStr('font-family', input.fontFamily);
  if (input.fontWeight !== undefined) {
    setStr('font-weight', String(input.fontWeight));
  }
  setStr('text-anchor', input.textAnchor);
  setStr('fill', input.fill);
  setStr('stroke', input.stroke);
  setNum('stroke-width', input.strokeWidth);
  setNum('opacity', input.opacity);
  setStr('transform', input.transform);

  if (input.attributes) {
    for (const [key, rawVal] of Object.entries(input.attributes)) {
      if (key === 'id') continue;
      const strVal = String(rawVal);
      assertSafeAttributePair(key, strVal);
      attrs[key] = strVal;
    }
  }

  // Validate required geometry per SVG tag on final merged element.
  switch (input.tag) {
    case 'rect':
      if (attrs.x === undefined) attrs.x = '0';
      if (attrs.y === undefined) attrs.y = '0';
      if (attrs.width === undefined || attrs.height === undefined) {
        throw new Error(`SVG <rect id="${input.id}"> requires width and height.`);
      }
      break;
    case 'circle':
      if (attrs.cx === undefined) attrs.cx = '0';
      if (attrs.cy === undefined) attrs.cy = '0';
      if (attrs.r === undefined) {
        throw new Error(`SVG <circle id="${input.id}"> requires r.`);
      }
      break;
    case 'ellipse':
      if (attrs.cx === undefined) attrs.cx = '0';
      if (attrs.cy === undefined) attrs.cy = '0';
      if (attrs.rx === undefined || attrs.ry === undefined) {
        throw new Error(`SVG <ellipse id="${input.id}"> requires rx and ry.`);
      }
      break;
    case 'line':
      if (attrs.x1 === undefined || attrs.y1 === undefined || attrs.x2 === undefined || attrs.y2 === undefined) {
        throw new Error(`SVG <line id="${input.id}"> requires x1, y1, x2, and y2.`);
      }
      break;
    case 'polyline':
    case 'polygon':
      if (!attrs.points) {
        throw new Error(`SVG <${input.tag} id="${input.id}"> requires points.`);
      }
      break;
    case 'path':
      if (!attrs.d) {
        throw new Error(`SVG <path id="${input.id}"> requires d.`);
      }
      break;
    case 'text': {
      if (attrs.x === undefined) attrs.x = '0';
      if (attrs.y === undefined) attrs.y = '0';
      const resolvedText = input.text ?? (existing?.tag === 'text' ? existing.text : undefined);
      if (resolvedText === undefined) {
        throw new Error(`SVG <text id="${input.id}"> requires text.`);
      }
      assertSafeValueString(resolvedText, 'text');
      return { attributes: attrs, text: resolvedText };
    }
  }

  return { attributes: attrs };
}

function normalizeGradientInput(g: z.infer<typeof linearGradientInputSchema>): SvgLinearGradientModel {
  if (!SAFE_ID_RE.test(g.id)) {
    throw new Error(`Invalid gradient id "${g.id}": expected XML-safe identifier.`);
  }
  const x1 = g.x1 !== undefined ? String(g.x1) : '0%';
  const y1 = g.y1 !== undefined ? String(g.y1) : '0%';
  const x2 = g.x2 !== undefined ? String(g.x2) : '100%';
  const y2 = g.y2 !== undefined ? String(g.y2) : '0%';
  assertSafeValueString(x1, 'gradient.x1');
  assertSafeValueString(y1, 'gradient.y1');
  assertSafeValueString(x2, 'gradient.x2');
  assertSafeValueString(y2, 'gradient.y2');
  const stops: SvgGradientStopModel[] = g.stops.map((s) => {
    const offset = typeof s.offset === 'number' ? `${s.offset}%` : s.offset;
    assertSafeValueString(offset, 'stop.offset');
    assertSafeValueString(s.color, 'stop.color');
    return {
      offset,
      color: s.color,
      ...(s.opacity !== undefined ? { opacity: s.opacity } : {}),
    };
  });
  return { id: g.id, x1, y1, x2, y2, stops };
}

function workspaceRel(absPath: string, projectRoot: string): string {
  return relative(projectRoot, absPath).split(sep).join('/');
}

const GIMP_EXPORT_BATCH =
  '(let* ((in-path (getenv "FF_GIMP_IN")) (out-path (getenv "FF_GIMP_OUT")) ' +
  '(image (car (gimp-file-load RUN-NONINTERACTIVE in-path in-path))) ' +
  '(drawable (car (gimp-image-merge-visible-layers image CLIP-TO-IMAGE)))) ' +
  '(gimp-file-save RUN-NONINTERACTIVE image drawable out-path out-path) ' +
  '(gimp-image-delete image))';

async function runVectorRasterExport(
  execFileFn: CreativeExecFileFn,
  env: NodeJS.ProcessEnv,
  safeInputPath: string,
  safeOutputPath: string,
  format: 'png' | 'pdf',
  width: number | undefined,
  height: number | undefined,
  requestedBackend: 'auto' | 'inkscape' | 'rsvg-convert' | 'gimp',
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<string> {
  const inExt = extname(safeInputPath).toLowerCase();
  const execOpts: CreativeExecOptions = {
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    ...(signal ? { signal } : {}),
    env,
  };

  if (inExt === '.xcf' || requestedBackend === 'gimp') {
    const gimpEnv: NodeJS.ProcessEnv = {
      ...env,
      FF_GIMP_IN: safeInputPath,
      FF_GIMP_OUT: safeOutputPath,
    };
    try {
      await execFileFn(
        'gimp',
        ['-i', '-d', '-f', '-b', GIMP_EXPORT_BATCH, '-b', '(gimp-quit 0)'],
        { ...execOpts, env: gimpEnv },
      );
      return 'gimp';
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ENOENT') {
        throw new Error(
          'VECTOR_EXPORT_UNAVAILABLE: Headless GIMP ("gimp") binary not found on PATH for .xcf export.',
        );
      }
      throw error;
    }
  }

  const runInkscape = async (): Promise<string> => {
    const args: string[] = [
      safeInputPath,
      `--export-type=${format}`,
      `--export-filename=${safeOutputPath}`,
      ...(width !== undefined ? ['-w', String(width)] : []),
      ...(height !== undefined ? ['-h', String(height)] : []),
    ];
    await execFileFn('inkscape', args, execOpts);
    return 'inkscape';
  };

  const runRsvg = async (): Promise<string> => {
    const args: string[] = [
      '--format',
      format,
      ...(width !== undefined ? ['--width', String(width)] : []),
      ...(height !== undefined ? ['--height', String(height)] : []),
      '--output',
      safeOutputPath,
      safeInputPath,
    ];
    await execFileFn('rsvg-convert', args, execOpts);
    return 'rsvg-convert';
  };

  if (requestedBackend === 'inkscape') {
    try {
      return await runInkscape();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('VECTOR_EXPORT_UNAVAILABLE: "inkscape" binary not found on PATH.');
      }
      throw error;
    }
  }

  if (requestedBackend === 'rsvg-convert') {
    try {
      return await runRsvg();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('VECTOR_EXPORT_UNAVAILABLE: "rsvg-convert" binary not found on PATH.');
      }
      throw error;
    }
  }

  // requestedBackend === 'auto': try inkscape first, then fall back to rsvg-convert on ENOENT.
  try {
    return await runInkscape();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    return await runRsvg();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        'VECTOR_EXPORT_UNAVAILABLE: Neither "inkscape" nor "rsvg-convert" was found on PATH.',
      );
    }
    throw error;
  }
}

export function creative2dTools(deps: Creative2dToolsDeps = {}): ToolDefinition[] {
  const execFileFn = deps.execFile ?? defaultCreativeExecFile;
  const env = deps.env ?? process.env;

  return [
    defineTool({
      name: 'creative_generate_svg',
      description: 'Generate deterministic SVG source text in memory. Supply 1–32 ordered filled rectangles or ' +
        'circles fully inside an integer canvas of 1–4096 per side. Uses six-digit #RRGGBB fills; ' +
        'does not read, write, render, or publish an artifact.',
      group: 'creative',
      mutates: false,
      risk: 'LOW',
      inputSchema: z.toJSONSchema(scene, { target: 'draft-7' }),
      outputSchema: {
        type: 'object',
        properties: {
          svg: { type: 'string', maxLength: 4096 },
          width: { type: 'integer', minimum: 1, maximum: MAX_SIDE },
          height: { type: 'integer', minimum: 1, maximum: MAX_SIDE },
          shapeCount: { type: 'integer', minimum: 1, maximum: MAX_SHAPES },
        },
        required: ['svg', 'width', 'height', 'shapeCount'],
        additionalProperties: false,
      },
      handler: async args => generate(args),
    }),

    defineTool({
      name: 'creative_svg_document',
      description:
        'Create or reopen and non-destructively revise a layered SVG file on disk (up to 512 elements across named <g data-layer> layers, <rect>, <circle>, <ellipse>, <line>, <polyline>, <polygon>, <path>, <text>, and <defs><linearGradient>). Rejects <script>, <foreignObject>, on* handlers, and external refs.',
      group: 'creative',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(svgDocumentInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = svgDocumentInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid creative_svg_document input: ${parsed.error.message}` };
        }
        try {
          const data = parsed.data;
          if (!data.path.toLowerCase().endsWith('.svg')) {
            return { ok: false, error: `SVG document path must end with .svg: ${data.path}` };
          }
          const safePath = ctx.container.policy.path.resolveSafe(data.path, ctx.projectRoot);

          let doc: SvgDocumentModel;
          if (data.mode === 'create') {
            const width = data.width ?? 800;
            const height = data.height ?? 600;
            const viewBox = data.viewBox ?? `0 0 ${width} ${height}`;
            assertSafeValueString(viewBox, 'viewBox');
            doc = {
              width,
              height,
              viewBox,
              gradients: [],
              layers: [],
              elements: [],
            };
          } else {
            if (!existsSync(safePath) || !statSync(safePath).isFile()) {
              return { ok: false, error: `SVG file does not exist: ${data.path}` };
            }
            const existingRaw = readFileSync(safePath, 'utf8');
            doc = parseSvgDocument(existingRaw);
            if (data.width !== undefined) doc.width = data.width;
            if (data.height !== undefined) doc.height = data.height;
            if (data.viewBox !== undefined) {
              assertSafeValueString(data.viewBox, 'viewBox');
              doc.viewBox = data.viewBox;
            }
          }

          if (data.layers) {
            for (const layerSpec of data.layers) {
              if (!SAFE_ID_RE.test(layerSpec.id)) {
                throw new Error(`Invalid layer id "${layerSpec.id}": expected XML-safe identifier.`);
              }
              const layerName = layerSpec.name ?? layerSpec.id;
              assertSafeValueString(layerName, 'layer.name');
              const existingIdx = doc.layers.findIndex((l) => l.id === layerSpec.id);
              if (existingIdx >= 0) {
                doc.layers[existingIdx] = { id: layerSpec.id, name: layerName };
              } else {
                doc.layers.push({ id: layerSpec.id, name: layerName });
              }
            }
          }

          if (data.gradients) {
            for (const gradSpec of data.gradients) {
              const normalizedGrad = normalizeGradientInput(gradSpec);
              const existingIdx = doc.gradients.findIndex((g) => g.id === normalizedGrad.id);
              if (existingIdx >= 0) {
                doc.gradients[existingIdx] = normalizedGrad;
              } else {
                doc.gradients.push(normalizedGrad);
              }
            }
          }

          let removedCount = 0;
          if (data.mode === 'remove_elements') {
            if (!data.removeIds || data.removeIds.length === 0) {
              return { ok: false, error: 'remove_elements mode requires a non-empty removeIds array.' };
            }
            const removeSet = new Set(data.removeIds);
            const beforeCount = doc.elements.length;
            doc.elements = doc.elements.filter((el) => !removeSet.has(el.id));
            removedCount = beforeCount - doc.elements.length;
          } else if (data.elements) {
            if (data.mode === 'create') {
              const seenIds = new Set<string>();
              for (const el of data.elements) {
                if (!SAFE_ID_RE.test(el.id)) {
                  throw new Error(`Invalid element id "${el.id}": expected XML-safe identifier.`);
                }
                if (seenIds.has(el.id)) {
                  throw new Error(`Duplicate element id "${el.id}" in create request.`);
                }
                seenIds.add(el.id);
              }
            }

            for (const elemInput of data.elements) {
              if (!SAFE_ID_RE.test(elemInput.id)) {
                throw new Error(`Invalid element id "${elemInput.id}": expected XML-safe identifier.`);
              }
              if (elemInput.layer !== undefined) {
                if (!SAFE_ID_RE.test(elemInput.layer)) {
                  throw new Error(`Invalid element layer "${elemInput.layer}": expected XML-safe identifier.`);
                }
                if (!doc.layers.some((l) => l.id === elemInput.layer)) {
                  doc.layers.push({ id: elemInput.layer, name: elemInput.layer });
                }
              }
              const existingIdx = doc.elements.findIndex((e) => e.id === elemInput.id);
              const existingElem = existingIdx >= 0 ? doc.elements[existingIdx] : undefined;
              const built = buildElementAttributesFromInput(elemInput, existingElem);
              const resolvedLayer = elemInput.layer !== undefined ? elemInput.layer : existingElem?.layer;
              const nextElem: SvgElementModel = {
                id: elemInput.id,
                tag: elemInput.tag,
                ...(resolvedLayer !== undefined ? { layer: resolvedLayer } : {}),
                attributes: built.attributes,
                ...(built.text !== undefined ? { text: built.text } : {}),
              };
              if (existingIdx >= 0) {
                doc.elements[existingIdx] = nextElem;
              } else {
                doc.elements.push(nextElem);
              }
            }
          }

          if (doc.elements.length > MAX_DOC_ELEMENTS) {
            return {
              ok: false,
              error: `SVG document exceeds maximum allowed elements (${doc.elements.length} > ${MAX_DOC_ELEMENTS}).`,
            };
          }

          const serialized = serializeSvgDocument(doc);
          writeFileAtomic(safePath, serialized);

          return {
            ok: true,
            data: {
              path: workspaceRel(safePath, ctx.projectRoot),
              mode: data.mode,
              width: doc.width,
              height: doc.height,
              viewBox: doc.viewBox,
              layerCount: doc.layers.length,
              gradientCount: doc.gradients.length,
              elementCount: doc.elements.length,
              ...(data.mode === 'remove_elements' ? { removedCount } : {}),
              bytes: Buffer.byteLength(serialized, 'utf8'),
            },
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    defineTool({
      name: 'creative_svg_inspect',
      description:
        'Inspect a workspace .svg file and return its canvas dimensions, viewBox, named layers, gradients, and ordered elements with IDs and attributes.',
      group: 'creative',
      mutates: false,
      risk: 'LOW',
      inputSchema: z.toJSONSchema(svgInspectInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = svgInspectInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid creative_svg_inspect input: ${parsed.error.message}` };
        }
        try {
          if (!parsed.data.path.toLowerCase().endsWith('.svg')) {
            return { ok: false, error: `SVG path must end with .svg: ${parsed.data.path}` };
          }
          const safePath = ctx.container.policy.path.resolveSafe(parsed.data.path, ctx.projectRoot);
          if (!existsSync(safePath) || !statSync(safePath).isFile()) {
            return { ok: false, error: `SVG file does not exist: ${parsed.data.path}` };
          }
          const rawSvg = readFileSync(safePath, 'utf8');
          const doc = parseSvgDocument(rawSvg);
          return {
            ok: true,
            data: {
              path: workspaceRel(safePath, ctx.projectRoot),
              width: doc.width,
              height: doc.height,
              viewBox: doc.viewBox,
              gradients: doc.gradients,
              layers: doc.layers.map((layer) => ({
                id: layer.id,
                name: layer.name,
                elementCount: doc.elements.filter((el) => el.layer === layer.id).length,
              })),
              elements: doc.elements.map((el) => ({
                id: el.id,
                tag: el.tag,
                ...(el.layer !== undefined ? { layer: el.layer } : {}),
                attributes: el.attributes,
                ...(el.text !== undefined ? { text: el.text } : {}),
              })),
            },
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    defineTool({
      name: 'creative_vector_raster_export',
      description:
        'Export a workspace .svg or .xcf image to PNG or PDF via headless Inkscape, rsvg-convert, or GIMP. Stores PNG exports in ArtifactStore and attaches an inline image/png content block.',
      group: 'creative',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(vectorRasterExportInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx: ToolContext) => {
        const parsed = vectorRasterExportInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid creative_vector_raster_export input: ${parsed.error.message}` };
        }
        try {
          const { inputPath, outputPath, format, width, height } = parsed.data;
          const backend = parsed.data.backend ?? 'auto';
          const timeoutMs = parsed.data.timeoutMs ?? 60_000;

          const inExt = extname(inputPath).toLowerCase();
          if (inExt !== '.svg' && inExt !== '.xcf') {
            return { ok: false, error: `inputPath must be an .svg or .xcf file: ${inputPath}` };
          }
          const outExt = extname(outputPath).toLowerCase();
          if (outExt !== `.${format}`) {
            return { ok: false, error: `outputPath must end with .${format}: ${outputPath}` };
          }

          const safeInputPath = ctx.container.policy.path.resolveSafe(inputPath, ctx.projectRoot);
          const safeOutputPath = ctx.container.policy.path.resolveSafe(outputPath, ctx.projectRoot);
          if (!existsSync(safeInputPath) || !statSync(safeInputPath).isFile()) {
            return { ok: false, error: `Input file does not exist: ${inputPath}` };
          }

          if (inExt === '.svg') {
            assertSafeSvgMarkup(readFileSync(safeInputPath, 'utf8'));
          }

          mkdirSync(dirname(safeOutputPath), { recursive: true });
          const backendUsed = await runVectorRasterExport(
            execFileFn,
            env,
            safeInputPath,
            safeOutputPath,
            format,
            width,
            height,
            backend,
            timeoutMs,
            ctx.control?.signal,
          );

          if (!existsSync(safeOutputPath)) {
            return { ok: false, error: `Export backend (${backendUsed}) did not produce ${outputPath}.` };
          }
          const outBytes = readFileSync(safeOutputPath);
          if (outBytes.byteLength < 1) {
            return { ok: false, error: `Exported ${format} file is empty: ${outputPath}` };
          }

          const relOut = workspaceRel(safeOutputPath, ctx.projectRoot);
          if (format === 'png') {
            const artifact = ctx.container.artifacts.put(outBytes, 'image/png', {
              sourceTool: 'creative_vector_raster_export',
              label: relOut,
              requireValidPng: true,
            });
            const content: ToolContentBlock[] = [
              {
                kind: 'image',
                mimeType: 'image/png',
                data: outBytes.toString('base64'),
              },
            ];
            return {
              ok: true,
              data: {
                inputPath: workspaceRel(safeInputPath, ctx.projectRoot),
                outputPath: relOut,
                format: 'png',
                backendUsed,
                bytes: outBytes.byteLength,
                artifact,
              },
              content,
            };
          }

          return {
            ok: true,
            data: {
              inputPath: workspaceRel(safeInputPath, ctx.projectRoot),
              outputPath: relOut,
              format: 'pdf',
              backendUsed,
              bytes: outBytes.byteLength,
            },
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),
  ];
}
