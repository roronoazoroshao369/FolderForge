import { defineTool } from './registry.js';
import type { ToolContentBlock, ToolDefinition, ToolContext, ToolResult } from '../core/types.js';
import { childCallToToolResult } from '../adapters/child-mcp/result.js';
import type { ChildToolDescriptor } from '../adapters/child-mcp/client.js';
import type { BrowserEmulationInput } from '../browser/emulation-manager.js';

const PW_MAP: Record<string, string> = {
  browser_open: 'browser_navigate',
  browser_snapshot: 'browser_snapshot',
  browser_click: 'browser_click',
  browser_type: 'browser_type',
  browser_console: 'browser_console_messages',
  browser_network: 'browser_network_requests',
  browser_screenshot: 'browser_take_screenshot',
  browser_set_viewport: 'browser_resize',
  browser_resize: 'browser_resize',
  browser_tabs: 'browser_tabs',
  browser_pdf: 'browser_pdf_save',
  browser_pdf_save: 'browser_pdf_save',
  browser_close: 'browser_close',
  browser_eval: 'browser_evaluate',
};

/**
 * Capability groups introduced in @playwright/mcp@0.0.87.
 * Multi-tab workflows (`browser_tabs` list/new/select/close) and viewport
 * resizing (`browser_resize`) are core; `vision`, `pdf`, and `testing` tools
 * require enabling their respective `--caps` flag on the Playwright adapter.
 */
export const PLAYWRIGHT_MCP_CAPABILITIES = {
  core: [
    'browser_navigate',
    'browser_snapshot',
    'browser_click',
    'browser_type',
    'browser_console_messages',
    'browser_network_requests',
    'browser_take_screenshot',
    'browser_resize',
    'browser_tabs',
    'browser_close',
    'browser_evaluate',
  ],
  vision: [
    'browser_mouse_click_xy',
    'browser_mouse_move_xy',
    'browser_mouse_drag_xy',
  ],
  pdf: ['browser_pdf_save'],
  testing: [
    'browser_verify_element_visible',
    'browser_verify_text_visible',
    'browser_verify_list_visible',
    'browser_verify_value',
    'browser_generate_locator',
  ],
} as const;

export type PlaywrightCapability = keyof typeof PLAYWRIGHT_MCP_CAPABILITIES;

export function playwrightCapabilityHint(childTool: string): PlaywrightCapability | null {
  for (const capability of ['vision', 'pdf', 'testing'] as const) {
    if ((PLAYWRIGHT_MCP_CAPABILITIES[capability] as readonly string[]).includes(childTool)) {
      return capability;
    }
  }
  return null;
}

export function resolvePlaywrightToolName(toolName: string): string {
  return PW_MAP[toolName] ?? toolName;
}

export const A11Y_AUDIT_FUNCTION = String.raw`() => {
  const violations = [];
  const selector = (element) => {
    if (!(element instanceof Element)) return '';
    if (element.id) return '#' + CSS.escape(element.id);
    const parts = [];
    let current = element;
    while (current && current.nodeType === 1 && parts.length < 5) {
      let part = current.tagName.toLowerCase();
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((item) => item.tagName === current.tagName);
        if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(current) + 1) + ')';
      }
      parts.unshift(part);
      current = parent;
    }
    return parts.join(' > ');
  };
  const visible = (element) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
  };
  const accessibleName = (element) => {
    const valueContent = element.tagName === 'SELECT' || element.tagName === 'TEXTAREA';
    // Option text and initial textarea content are values, not labels, even
    // when the control is nested in the label. Only test for non-blank text.
    const labelText = (label) => {
      if (!label) return '';
      if (!valueContent || !label.contains(element)) return label.textContent || '';
      const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!element.contains(node) && node.textContent.trim()) return node.textContent;
      }
      return '';
    };
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) {
      const value = labelledBy.split(/\s+/).map((id) => labelText(document.getElementById(id))).join(' ').trim();
      if (value) return value;
    }
    const aria = element.getAttribute('aria-label')?.trim();
    if (aria) return aria;
    if ((valueContent || element instanceof HTMLInputElement) && element.labels?.length) {
      const value = Array.from(element.labels).map(labelText).join(' ').trim();
      if (value) return value;
    }
    const title = element.getAttribute('title')?.trim();
    if (title) return title;
    // Only button-like inputs display their value as a caption. For image
    // inputs use the explicit alternative, never the submitted value.
    if (element instanceof HTMLInputElement) {
      if (element.type === 'image') return element.getAttribute('alt')?.trim() || '';
      if (['button', 'submit', 'reset'].includes(element.type)) return element.getAttribute('value')?.trim() || '';
    }
    return valueContent ? '' : (element.textContent || '').trim();
  };
  const parseRgb = (value) => {
    const match = value.match(/rgba?\((\d+(?:\.\d+)?)[, ]+(\d+(?:\.\d+)?)[, ]+(\d+(?:\.\d+)?)(?:[, /]+([\d.]+))?\)/i);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? 1 : Number(match[4])] : null;
  };
  const luminance = (rgb) => {
    const channels = rgb.slice(0, 3).map((channel) => {
      const value = channel / 255;
      return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const background = (element) => {
    let current = element;
    while (current) {
      const color = parseRgb(getComputedStyle(current).backgroundColor);
      if (color && color[3] > 0.01) return color;
      current = current.parentElement;
    }
    return [255, 255, 255, 1];
  };
  const add = (rule, impact, message, element, actual) => violations.push({
    rule,
    impact,
    message,
    selector: selector(element),
    ...(actual === undefined ? {} : { actual }),
  });

  if (!document.documentElement.lang.trim()) {
    add('html-lang', 'serious', 'The html element must declare a language.', document.documentElement);
  }
  if (!document.title.trim()) {
    add('document-title', 'serious', 'The document must have a non-empty title.', document.head || document.documentElement);
  }

  document.querySelectorAll('img').forEach((image) => {
    if (image.getAttribute('role') === 'presentation' || image.getAttribute('aria-hidden') === 'true') return;
    if (!image.hasAttribute('alt')) add('image-alt', 'critical', 'Image is missing an alt attribute.', image);
  });

  document.querySelectorAll('input:not([type="hidden"]), select, textarea').forEach((control) => {
    if (!visible(control) || control.getAttribute('aria-hidden') === 'true') return;
    if (!accessibleName(control)) add('form-label', 'critical', 'Form control has no accessible name.', control);
  });

  document.querySelectorAll('button, a[href], [role="button"], [role="link"]').forEach((control) => {
    if (!visible(control) || control.getAttribute('aria-hidden') === 'true') return;
    if (!accessibleName(control)) add('interactive-name', 'critical', 'Interactive element has no accessible name.', control);
  });

  const ids = new Map();
  document.querySelectorAll('[id]').forEach((element) => {
    const id = element.id;
    if (!id) return;
    const prior = ids.get(id);
    if (prior) add('duplicate-id', 'serious', 'Document contains a duplicate id.', element, id);
    else ids.set(id, element);
  });

  let previousHeading = 0;
  document.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach((heading) => {
    const level = Number(heading.tagName.slice(1));
    if (previousHeading > 0 && level > previousHeading + 1) {
      add('heading-order', 'moderate', 'Heading levels should not skip ranks.', heading, { previous: previousHeading, current: level });
    }
    previousHeading = level;
  });

  let contrastChecked = 0;
  document.querySelectorAll('body *').forEach((element) => {
    if (contrastChecked >= 500 || !visible(element)) return;
    const text = Array.from(element.childNodes).filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent || '').join('').trim();
    if (!text) return;
    contrastChecked += 1;
    const style = getComputedStyle(element);
    const foreground = parseRgb(style.color);
    const bg = background(element);
    if (!foreground) return;
    const alpha = foreground[3];
    let textRgb = foreground;
    if (alpha < 1) {
      // Composite in sRGB before computing relative luminance. Only extend the
      // approximation to a solid opaque background on the text element itself.
      const surface = parseRgb(style.backgroundColor);
      // A text-clipped background paints the glyph, not its backdrop. An
      // explicit text-fill override can likewise differ from computed color.
      const paintsText = style.backgroundClip?.includes('text') || style.webkitBackgroundClip?.includes('text');
      const fill = style.webkitTextFillColor;
      const usesColor = !fill || fill === 'currentcolor' || fill === style.color;
      let solid = surface && surface[3] === 1 && style.backgroundImage === 'none' &&
        !paintsText && usesColor && Number(style.opacity) === 1;
      for (let parent = element.parentElement; solid && parent; parent = parent.parentElement) {
        solid = Number(getComputedStyle(parent).opacity) === 1;
      }
      if (solid) {
        textRgb = foreground.slice(0, 3).map((channel, i) => channel * alpha + surface[i] * (1 - alpha));
      } else if (alpha < 0.99) {
        return; // Preserve the previous behavior for unresolved surfaces.
      }
    }
    const light = Math.max(luminance(textRgb), luminance(bg));
    const dark = Math.min(luminance(textRgb), luminance(bg));
    const ratio = (light + 0.05) / (dark + 0.05);
    const fontSize = Number.parseFloat(style.fontSize);
    const fontWeight = Number.parseInt(style.fontWeight, 10) || 400;
    const large = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
    const required = large ? 3 : 4.5;
    if (ratio + 0.001 < required) {
      add('color-contrast', 'serious', 'Text contrast is below the WCAG AA threshold.', element, {
        ratio: Number(ratio.toFixed(2)),
        required,
        foreground: style.color,
        background: getComputedStyle(element).backgroundColor,
      });
    }
  });

  const byImpact = violations.reduce((summary, violation) => {
    summary[violation.impact] = (summary[violation.impact] || 0) + 1;
    return summary;
  }, {});
  return JSON.stringify({
    url: location.href,
    title: document.title,
    scanned: {
      elements: document.querySelectorAll('*').length,
      contrastTextNodes: contrastChecked,
    },
    summary: { violations: violations.length, byImpact },
    violations,
  });
}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLocalOrAllowed(url: string, _ctx: ToolContext): boolean {
  try {
    const parsed = new URL(url);
    if (['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(parsed.hostname)) return true;
    if (parsed.protocol === 'file:') return true;
    return false;
  } catch {
    return false;
  }
}

const PLAYWRIGHT_TOOLS_CACHE_TTL_MS = 30_000;
const CACHE_INVALIDATION_ERROR = /not found|unknown tool|closed|disconnected|connection|broken pipe|not started|epipe|reset|terminated|crashed/i;

interface PlaywrightCatalogCacheEntry {
  tools: ChildToolDescriptor[];
  argsKey: string;
  client: object;
  expiresAt: number;
}

interface PlaywrightCatalogInFlight {
  argsKey: string;
  client: object;
  promise: Promise<ChildToolDescriptor[]>;
}

const playwrightToolsCache = new WeakMap<object, PlaywrightCatalogCacheEntry>();
const playwrightToolsInFlight = new WeakMap<object, PlaywrightCatalogInFlight>();

export function invalidatePlaywrightToolsCache(adapters: object | null | undefined): void {
  if (!adapters || typeof adapters !== 'object') return;
  playwrightToolsCache.delete(adapters);
  playwrightToolsInFlight.delete(adapters);
}

function getAbortSignal(ctx: ToolContext): AbortSignal | undefined {
  return ctx.control?.signal ?? (ctx as { signal?: AbortSignal }).signal;
}

function playwrightArgsKey(adapters: { definition?: (name: string) => { args?: string[] } | null }): string {
  const def = typeof adapters.definition === 'function' ? adapters.definition('playwright') : null;
  return JSON.stringify(def?.args ?? []);
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('Browser action cancelled before dispatch.'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Browser action cancelled.'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

async function getPlaywrightToolCatalog(
  adapters: object & { definition?: (name: string) => { args?: string[] } | null },
  client: object & { listTools: (options?: { signal?: AbortSignal }) => Promise<ChildToolDescriptor[]> },
  signal: AbortSignal | undefined
): Promise<ChildToolDescriptor[]> {
  if (signal?.aborted) {
    throw new Error('Browser action cancelled before dispatch.');
  }
  const argsKey = playwrightArgsKey(adapters);
  const now = Date.now();
  const cached = playwrightToolsCache.get(adapters);
  if (cached && cached.argsKey === argsKey && cached.client === client && cached.expiresAt > now) {
    return cached.tools;
  }

  const inFlight = playwrightToolsInFlight.get(adapters);
  if (inFlight && inFlight.argsKey === argsKey && inFlight.client === client) {
    return raceWithAbort(inFlight.promise, signal);
  }

  const fetchPromise = client.listTools().then((tools) => {
    playwrightToolsCache.set(adapters, {
      tools,
      argsKey,
      client,
      expiresAt: Date.now() + PLAYWRIGHT_TOOLS_CACHE_TTL_MS,
    });
    return tools;
  }).finally(() => {
    const current = playwrightToolsInFlight.get(adapters);
    if (current?.promise === fetchPromise) {
      playwrightToolsInFlight.delete(adapters);
    }
  });
  playwrightToolsInFlight.set(adapters, { argsKey, client, promise: fetchPromise });
  return raceWithAbort(fetchPromise, signal);
}

async function callPlaywright(
  ctx: ToolContext,
  childTool: string,
  args: Record<string, unknown>,
  label: string
): Promise<ToolResult> {
  if (!ctx.container.adapters.isEnabled('playwright')) {
    return { ok: false, error: 'Playwright adapter is disabled. Enable adapters.playwright in config.' };
  }
  const signal = getAbortSignal(ctx);
  if (signal?.aborted) {
    return { ok: false, error: 'Browser action cancelled before dispatch.' };
  }
  try {
    const targetedAction = childTool === 'browser_click' || childTool === 'browser_type';
    const screenshot = childTool === 'browser_take_screenshot';
    const targeted = targetedAction || (screenshot && (args.ref !== undefined || args.element !== undefined));
    const childArgs = { ...args };
    if ((targetedAction || screenshot) && args.target !== undefined) {
      throw new Error('Use the FolderForge element and ref inputs, not the child target key.');
    }
    const ref = childArgs.ref;
    if (targeted) {
      // The pinned child accepts arbitrary selectors in target, whereas the
      // FolderForge facade promises an exact accessibility snapshot ref.
      if (typeof ref !== 'string' || ref.trim() !== ref || !/^(?:f\d+)?e\d+$/.test(ref) ||
          typeof childArgs.element !== 'string' || !childArgs.element.trim()) {
        throw new Error('Element targeting requires a non-empty element description and exact browser_snapshot ref.');
      }
      if (screenshot && childArgs.fullPage === true) {
        throw new Error('fullPage cannot be combined with an element screenshot.');
      }
    }
    const client = await ctx.container.adapters.ensure('playwright');
    if (signal?.aborted) {
      throw new Error('Browser action cancelled before dispatch.');
    }
    if (targeted) {
      // Discover on the same client we will call (cached per registry + args
      // with single-flight deduplication). Modern pinned Playwright uses target;
      // configured older children may still use ref. Do not guess, send both,
      // retry a mutation or silently capture the viewport.
      const catalog: ChildToolDescriptor[] = await getPlaywrightToolCatalog(
        ctx.container.adapters,
        client,
        signal
      );
      const descriptors = catalog.filter((tool) => tool.name === childTool);
      const schema = descriptors.length === 1 ? descriptors[0]?.inputSchema : undefined;
      const properties = schema?.type === 'object' && isRecord(schema.properties) ? schema.properties : {};
      const hasRef = Object.hasOwn(properties, 'ref');
      const hasTarget = Object.hasOwn(properties, 'target');
      const key = hasRef ? 'ref' : 'target';
      const targetSchema = properties[key];
      if (hasRef === hasTarget || !isRecord(targetSchema) || targetSchema.type !== 'string') {
        throw new Error('Playwright child does not advertise an unambiguous element target schema.');
      }
      if (signal?.aborted) throw new Error('Browser action cancelled before dispatch.');
      delete childArgs.ref;
      childArgs[key] = ref;
    }
    const result = signal
      ? await client.callTool(childTool, childArgs, { signal })
      : await client.callTool(childTool, childArgs);
    return childCallToToolResult(result, label);
  } catch (error) {
    const message = String(error);
    if (CACHE_INVALIDATION_ERROR.test(message)) {
      invalidatePlaywrightToolsCache(ctx.container.adapters);
    }
    const capability = playwrightCapabilityHint(childTool);
    const hint = capability && /not found|unknown tool/i.test(message)
      ? ` (Hint: enable --caps=${capability} on the Playwright adapter for ${childTool}.)`
      : '';
    return { ok: false, error: `Playwright call failed: ${message}${hint}` };
  }
}

/** JPEG screenshots must have a frame, a scan, and a complete marker stream.
 * This checks framing, not the decoded pixel contents (Playwright owns rendering).
 */
function hasJpegFrame(data: Buffer): boolean {
  if (data.length < 4 || data.readUInt16BE(0) !== 0xffd8) return false;
  let offset = 2;
  let hasFrame = false;
  let hasScan = false;
  while (offset < data.length) {
    if (data[offset++] !== 0xff) return false;
    while (data[offset] === 0xff) offset++;
    if (offset >= data.length) return false;
    const marker = data[offset++]!;
    if (marker === 0xd9) return hasFrame && hasScan && offset === data.length;
    if (marker === 0xd8 || marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) return false;
    if (offset + 2 > data.length) return false;
    const segmentLength = data.readUInt16BE(offset);
    const end = offset + segmentLength;
    if (segmentLength < 2 || end > data.length) return false;
    // Start-of-frame markers; exclude Huffman tables, extensions and arithmetic tables.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (segmentLength < 11 || data.readUInt16BE(offset + 3) === 0 || data.readUInt16BE(offset + 5) === 0 ||
        segmentLength !== 8 + data[offset + 7]! * 3) return false;
      hasFrame = true;
    }
    if (marker !== 0xda) {
      offset = end;
      continue;
    }
    if (!hasFrame || segmentLength < 8 || segmentLength !== 6 + data[offset + 2]! * 2) return false;
    offset = end;
    // Entropy-coded data escapes 0xff and may contain restart markers. The
    // first other marker ends the scan, and is processed by the outer loop.
    let scanBytes = 0;
    while (offset < data.length) {
      if (data[offset] !== 0xff) {
        scanBytes++;
        offset++;
        continue;
      }
      const next = data[offset + 1];
      if (next === 0x00) { scanBytes++; offset += 2; continue; }
      if (next !== undefined && next >= 0xd0 && next <= 0xd7) { offset += 2; continue; }
      break;
    }
    if (scanBytes === 0) return false;
    hasScan = true;
  }
  return false;
}

function decodeScreenshot(image: Extract<ToolContentBlock, { kind: 'image' }>): Buffer {
  // The child transport already bounds JSON messages; keep the additional
  // decode/re-encoding copies within actual available memory as well.
  const availableMemory = process.availableMemory();
  if (!Number.isFinite(availableMemory) || availableMemory <= 0 ||
    image.data.length * 4 > availableMemory) {
    throw new Error('Screenshot image exceeds available decode memory.');
  }
  const data = Buffer.from(image.data, 'base64');
  if (data.length === 0 || data.toString('base64') !== image.data) {
    throw new Error('Invalid base64 screenshot image.');
  }
  if (image.mimeType === 'image/jpeg') {
    if (!hasJpegFrame(data)) throw new Error('Invalid JPEG screenshot image framing.');
  } else if (image.mimeType !== 'image/png') {
    throw new Error('Unsupported screenshot image MIME type.');
  }
  return data;
}

/** A screenshot's rich image already carries the bytes. Keep the remaining
 * child diagnostics without a duplicate raw MCP image in structured data
 * (which is nested by visual_compare and browser_flow_run). Only the parent
 * artifact store and comparator may populate the evidence fields.
 */
function screenshotChildData(data: unknown): unknown {
  if (!isRecord(data)) return data;
  const diagnostics = { ...data };
  delete diagnostics.artifact;
  delete diagnostics.comparison;
  if (Array.isArray(diagnostics.content)) {
    diagnostics.content = diagnostics.content.filter((block) => !isRecord(block) || block.type !== 'image');
  }
  return diagnostics;
}

function screenshotFailure(result: ToolResult, error: string): ToolResult {
  const diagnostics = result.content?.filter((block) => block.kind !== 'image');
  const data = screenshotChildData(result.data);
  return { ok: false, error, data, ...(diagnostics?.length ? { content: diagnostics } : {}) };
}

export function persistBrowserImage(
  result: ToolResult,
  ctx: ToolContext,
  sourceTool: string,
  label?: string,
  requestedFormat?: 'png' | 'jpeg',
): ToolResult {
  if (!result.ok) return screenshotFailure(result, result.error ?? 'Screenshot capture failed.');
  const images = result.content?.filter(
    (block): block is Extract<ToolContentBlock, { kind: 'image' }> => block.kind === 'image'
  );
  const image = images?.[0];
  if (!image) return screenshotFailure(result, 'Screenshot returned no MCP image block.');
  if (images?.length !== 1) return screenshotFailure(result, 'Expected one image block for a single screenshot.');
  if (requestedFormat && image.mimeType !== `image/${requestedFormat}`) {
    return screenshotFailure(result, `Screenshot image does not match the requested format (${requestedFormat}).`);
  }
  let data: Buffer;
  try {
    data = decodeScreenshot(image);
  } catch (error) {
    return screenshotFailure(result, `Screenshot image validation failed: ${String(error)}`);
  }
  try {
    const artifact = ctx.container.artifacts.put(data, image.mimeType, {
      sourceTool,
      ...(label ? { label } : {}),
      ...(image.mimeType === 'image/png' ? { requireValidPng: true } : {}),
    });
    if (artifact.mimeType !== image.mimeType) throw new Error('Artifact metadata does not describe the screenshot image.');
    // PNG's strict put already checks a deduplicated object. Verify the
    // JPEG object's content address too; never certify a corrupt legacy blob.
    if (image.mimeType === 'image/jpeg') ctx.container.artifacts.read(artifact.id);
    const childData = screenshotChildData(result.data);
    return {
      ...result,
      data: isRecord(childData)
        ? { ...childData, artifact }
        : { childResult: childData, artifact },
    };
  } catch (error) {
    return screenshotFailure(result, `Screenshot image validation or artifact persistence failed: ${String(error)}`);
  }
}

function stringCandidates(value: unknown, output: string[], depth = 0): void {
  if (depth > 8 || output.length > 100) return;
  if (typeof value === 'string') {
    output.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) stringCandidates(item, output, depth + 1);
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) stringCandidates(item, output, depth + 1);
  }
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    let parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'string') parsed = JSON.parse(parsed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function extractJsonReport(value: unknown): Record<string, unknown> | null {
  const candidates: string[] = [];
  stringCandidates(value, candidates);
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    const attempts = [trimmed];
    const first = trimmed.indexOf('{');
    const last = trimmed.lastIndexOf('}');
    if (first >= 0 && last > first) attempts.push(trimmed.slice(first, last + 1));
    for (const attempt of attempts) {
      const parsed = parseJsonObject(attempt);
      if (parsed) return parsed;
    }
  }
  return null;
}

function accessibilityReport(content: ToolResult['content']): Record<string, unknown> | null {
  // The fixed script returns a JSON string; browser_evaluate stringifies it
  // again. Read only its result, never the generated code or page metadata.
  const texts = content?.filter(block => block.kind === 'text');
  if (texts?.length !== 1) return null;
  let text = texts[0]!.text.trim();
  const markdown = /^### Result\r?\n/.test(text);
  if (markdown) {
    text = text.slice(text.indexOf('\n') + 1);
    if (/\n### (?:Result|Error)(?:\r?\n|$)/.test(text)) return null;
    text = text.split(/\r?\n### /, 1)[0]!;
  }
  // Do not salvage JSON substrings from a failed evaluation or alternate
  // text block. Only JSON mode wraps the actual result in another object.
  let report = parseJsonObject(text);
  if (!markdown && report && typeof report.result === 'string') {
    if (report.isError === true || 'summary' in report || 'violations' in report) return null;
    report = parseJsonObject(report.result);
  }
  if (!report || report.isError === true || typeof report.url !== 'string' || typeof report.title !== 'string' ||
      !isRecord(report.scanned) || !isRecord(report.summary) || !Array.isArray(report.violations)) return null;
  const { elements, contrastTextNodes } = report.scanned;
  if (typeof elements !== 'number' || !Number.isSafeInteger(elements) || elements < 0 ||
      typeof contrastTextNodes !== 'number' || !Number.isSafeInteger(contrastTextNodes) ||
      contrastTextNodes < 0 || contrastTextNodes > elements || contrastTextNodes > 500) return null;

  // A successful audit may contain findings. Its counts must describe the
  // returned records, not a different (or stale) clean run.
  const { byImpact, violations } = report.summary;
  if (!isRecord(byImpact) || violations !== report.violations.length) return null;
  const counts = new Map<string, number>();
  for (const item of report.violations) {
    if (!isRecord(item) || typeof item.rule !== 'string' || typeof item.impact !== 'string' ||
        typeof item.selector !== 'string') return null;
    counts.set(item.impact, (counts.get(item.impact) ?? 0) + 1);
  }
  if (Object.keys(byImpact).length !== counts.size) return null;
  for (const [impact, count] of counts) if (byImpact[impact] !== count) return null;
  return report;
}

async function routeToPlaywright(
  ctx: ToolContext,
  toolName: string,
  args: Record<string, unknown>
): Promise<ToolResult> {
  if (getAbortSignal(ctx)?.aborted) {
    return { ok: false, error: 'Browser action cancelled before dispatch.' };
  }
  if (toolName === 'browser_open' && typeof args.url === 'string') {
    if (!isLocalOrAllowed(args.url, ctx) && ctx.container.policy.getMode() !== 'danger') {
      return {
        ok: false,
        error: `External URL blocked by policy: ${args.url}. Only localhost is allowed by default.`,
      };
    }
  }
  const result = await callPlaywright(ctx, resolvePlaywrightToolName(toolName), args, toolName);
  if (toolName === 'browser_screenshot' && getAbortSignal(ctx)?.aborted) {
    return { ok: false, error: 'Browser screenshot cancelled.' };
  }
  return toolName === 'browser_screenshot'
    ? persistBrowserImage(
      result, ctx, toolName, typeof args.filename === 'string' ? args.filename : undefined,
      args.type === 'png' || args.type === 'jpeg' ? args.type : undefined,
    )
    : result;
}


const FLOW_ACTIONS = new Set([
  'browser_open',
  'browser_set_viewport',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_console',
  'browser_network',
  'browser_screenshot',
  'browser_visual_compare',
  'browser_accessibility_audit',
  'browser_close',
]);

function flowPrefix(text: string, limit: number): string {
  // Never encode a second full copy or split a UTF-8 character at the boundary.
  const prefix = Buffer.alloc(limit);
  const written = prefix.write(text, 'utf8');
  return prefix.toString('utf8', 0, written);
}

function flowError(message: string): string {
  const suffix = ' [truncated]';
  return Buffer.byteLength(message) <= 4000 ? message : flowPrefix(message, 4000 - suffix.length) + suffix;
}

function boundedFlowContent(blocks: NonNullable<ToolResult['content']>) {
  const content: object[] = [];
  let remaining = 100_000 - 2; // Serialized array brackets.
  let contentTruncated = false;
  const append = (block: object) => {
    // Rich evidence blocks are flat. Reject oversized fields before escaping them.
    if (Object.values(block).some((value) => typeof value === 'string' && value.length > remaining)) return false;
    const bytes = Buffer.byteLength(JSON.stringify(block)) + (content.length ? 1 : 0);
    if (bytes > remaining) return false;
    remaining -= bytes;
    content.push(block);
    return true;
  };
  for (const block of blocks) {
    const item = block.kind === 'image'
      ? { kind: 'image', mimeType: block.mimeType, bytes: Buffer.byteLength(block.data, 'base64') }
      : block;
    if (append(item)) continue;
    contentTruncated = true;
    // Keep URIs and metadata intact or omit the block. Never imply a partial
    // reference is usable. A later small link or image summary may still fit.
    if ((block.kind === 'text' || block.kind === 'resource') && remaining > 0) {
      const bytes = Buffer.byteLength(block.text);
      const limit = Math.min(20_000, remaining);
      if (bytes > limit) append({ ...block, text: flowPrefix(block.text, limit), truncated: true, bytes });
    }
  }
  return { content, ...(contentTruncated ? { contentTruncated: true } : {}) };
}

function boundedFlowResult(action: string, result: ToolResult): Record<string, unknown> {
  const dataText = result.data === undefined ? '' : JSON.stringify(result.data);
  let data = result.data;
  const bytes = Buffer.byteLength(dataText);
  if (bytes > 100_000) {
    const truncated = { truncated: true, bytes, preview: flowPrefix(dataText, 20_000) };
    data = truncated;
    // These handlers attach a rich image only after validating and persisting
    // it. Retain their artifact reference even when the accompanying child
    // diagnostics exceed the existing bound. An unsuccessful comparison may
    // still have a successfully captured artifact; failed captures do not.
    if ((action === 'browser_screenshot' || action === 'browser_visual_compare') &&
        result.content?.some((block) => block.kind === 'image') && isRecord(result.data) && isRecord(result.data.artifact)) {
      const withArtifact = { ...truncated, artifact: result.data.artifact };
      if (Buffer.byteLength(JSON.stringify(withArtifact)) <= 100_000) {
        data = withArtifact;
        if (action === 'browser_visual_compare' && isRecord(result.data.comparison)) {
          const withComparison = { ...withArtifact, comparison: result.data.comparison };
          if (Buffer.byteLength(JSON.stringify(withComparison)) <= 100_000) data = withComparison;
        }
      }
    }
  }
  return {
    ok: result.ok,
    ...(result.error ? { error: flowError(result.error) } : {}),
    data,
    ...(result.content ? boundedFlowContent(result.content) : {}),
  };
}

async function runBrowserFlow(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const steps = args.steps;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 50) {
    return { ok: false, error: 'browser_flow_run.steps must contain 1-50 steps.' };
  }
  const evidence: Array<Record<string, unknown>> = [];
  let continuedFailure: string | undefined;
  const startedAt = Date.now();
  for (let index = 0; index < steps.length; index += 1) {
    if (ctx.control?.signal?.aborted) return { ok: false, error: 'Browser flow cancelled.', data: { evidence } };
    const raw = steps[index];
    if (!isRecord(raw)) return { ok: false, error: `Browser flow step ${index + 1} must be an object.`, data: { evidence } };
    const action = String(raw.action ?? '');
    if (action === 'wait') {
      const ms = Number(raw.ms ?? 0);
      if (!Number.isSafeInteger(ms) || ms < 0 || ms > 30_000) {
        return { ok: false, error: `Browser flow wait step ${index + 1} must be 0-30000ms.`, data: { evidence } };
      }
      await new Promise<void>((resolveWait) => {
        const signal = ctx.control?.signal;
        const finish = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', finish);
          resolveWait();
        };
        const timer = setTimeout(finish, ms);
        timer.unref();
        signal?.addEventListener('abort', finish, { once: true });
        if (signal?.aborted) finish();
      });
      const item = { index, name: raw.name ?? `wait-${index + 1}`, action, ok: !ctx.control?.signal?.aborted, durationMs: ms };
      evidence.push(item);
      ctx.container.audit.record({ type: 'process_event', tool: 'browser_flow_run:wait', ok: item.ok, durationMs: ms, summary: `step=${index + 1} wait=${ms}ms` });
      if (!item.ok) return { ok: false, error: 'Browser flow cancelled.', data: { evidence } };
      continue;
    }
    if (!FLOW_ACTIONS.has(action)) {
      return { ok: false, error: `Browser flow action is not allowed at step ${index + 1}: ${action}`, data: { evidence } };
    }
    const stepArgs = isRecord(raw.args) ? raw.args : {};
    const stepStart = Date.now();
    const result = await ctx.container.registry.callAgent(action, stepArgs, ctx.control);
    const item = {
      index,
      name: raw.name ?? `${action}-${index + 1}`,
      action,
      durationMs: Date.now() - stepStart,
      result: boundedFlowResult(action, result),
    };
    evidence.push(item);
    // Cancellation may arrive while a child action is in flight. Preserve the
    // observed step result but never report a cancelled flow as successful.
    if (ctx.control?.signal?.aborted) return { ok: false, error: 'Browser flow cancelled.', data: { evidence } };
    if (!result.ok) {
      const failure = `step ${index + 1} (${action}): ${flowError(result.error ?? 'unknown error')}`;
      if (raw.continueOnError !== true) {
        return {
          ok: false,
          error: `Browser flow stopped at ${failure}`,
          data: { completedSteps: index + 1, totalSteps: steps.length, durationMs: Date.now() - startedAt, evidence },
        };
      }
      continuedFailure ??= failure;
    }
  }
  return {
    ok: continuedFailure === undefined,
    ...(continuedFailure !== undefined ? { error: `Browser flow completed with failed ${continuedFailure}` } : {}),
    data: { completedSteps: steps.length, totalSteps: steps.length, durationMs: Date.now() - startedAt, evidence },
  };
}

function bTool(
  name: string,
  description: string,
  mutates: boolean,
  props: Record<string, unknown>,
  required: string[] = []
): ToolDefinition {
  return defineTool({
    name,
    description,
    group: 'browser',
    mutates,
    inputSchema: { type: 'object', properties: props, ...(required.length ? { required } : {}) },
    handler: (args, ctx) => routeToPlaywright(ctx, name, args),
  });
}

const screenshotProperties = {
  type: {
    type: 'string',
    enum: ['png', 'jpeg'],
    description: 'Image format. Defaults to png.',
  },
  filename: {
    type: 'string',
    description: 'Optional output filename used by the Playwright child server.',
  },
  element: {
    type: 'string',
    description: 'Human-readable target description. Requires ref.',
  },
  ref: {
    type: 'string',
    description: 'Exact target ref from browser_snapshot. Requires element.',
  },
  fullPage: {
    type: 'boolean',
    description: 'Capture the full scrollable page. Cannot be combined with an element target.',
  },
} as const;

export function browserTools(): ToolDefinition[] {
  return [
    bTool(
      'browser_open',
      'Navigate the browser to a URL (localhost only by default).',
      true,
      { url: { type: 'string', description: 'The URL to navigate to.' } },
      ['url']
    ),
    bTool('browser_snapshot', 'Return the accessibility tree snapshot of the page.', false, {}),
    bTool(
      'browser_click',
      'Click an element on the page. Take a browser_snapshot first to obtain the element ref.',
      true,
      {
        element: {
          type: 'string',
          description: 'Human-readable description of the element, used for logging.',
        },
        ref: {
          type: 'string',
          description: 'Exact element ref from the latest browser_snapshot.',
        },
      },
      ['element', 'ref']
    ),
    bTool(
      'browser_type',
      'Type text into an editable element. Take a browser_snapshot first to obtain the element ref.',
      true,
      {
        element: { type: 'string', description: 'Human-readable description of the field.' },
        ref: { type: 'string', description: 'Exact element ref from browser_snapshot.' },
        text: { type: 'string', description: 'Text to type into the element.' },
        submit: { type: 'boolean', description: 'Press Enter after typing.' },
        slowly: { type: 'boolean', description: 'Type one character at a time.' },
      },
      ['element', 'ref', 'text']
    ),
    bTool('browser_console', 'Read browser console messages.', false, {}),
    bTool('browser_network', 'List network requests made by the page.', false, {}),
    bTool(
      'browser_screenshot',
      'Capture the viewport, page, or element; return an MCP image and persist a content-addressed artifact.',
      true,
      screenshotProperties
    ),
    bTool(
      'browser_set_viewport',
      'Resize the browser viewport for responsive UI testing.',
      true,
      {
        width: { type: 'integer', minimum: 1, maximum: 10000, description: 'Viewport width.' },
        height: { type: 'integer', minimum: 1, maximum: 10000, description: 'Viewport height.' },
      },
      ['width', 'height']
    ),
    defineTool({
      name: 'browser_visual_compare',
      description: 'Capture a PNG, store it, and compare it with a baseline artifact using deterministic pixel metrics.',
      group: 'browser',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: {
          baselineId: { type: 'string', pattern: '^art_[a-f0-9]{64}$' },
          threshold: { type: 'integer', minimum: 0, maximum: 255, default: 0 },
          storeDiff: { type: 'boolean', default: true },
          element: screenshotProperties.element,
          ref: screenshotProperties.ref,
          fullPage: screenshotProperties.fullPage,
        },
        required: ['baselineId'],
      },
      handler: async (args, ctx) => {
        if (getAbortSignal(ctx)?.aborted) {
          return { ok: false, error: 'Browser visual comparison cancelled before dispatch.' };
        }
        const type = 'png';
        const screenshotArgs: Record<string, unknown> = { type };
        for (const key of ['element', 'ref', 'fullPage', 'target'] as const) {
          if (args[key] !== undefined) screenshotArgs[key] = args[key];
        }
        const captured = persistBrowserImage(
          await callPlaywright(ctx, 'browser_take_screenshot', screenshotArgs, 'browser_visual_compare'),
          ctx,
          'browser_visual_compare',
          `Visual comparison against ${String(args.baselineId ?? '')}`,
          type,
        );
        if (!captured.ok) return captured;
        if (getAbortSignal(ctx)?.aborted) {
          return { ok: false, error: 'Browser visual comparison cancelled.', data: captured.data };
        }
        const artifact = isRecord(captured.data) && isRecord(captured.data.artifact)
          ? captured.data.artifact
          : null;
        if (!artifact || typeof artifact.id !== 'string') {
          return { ok: false, error: 'Visual comparison screenshot did not produce an artifact.', data: captured.data };
        }
        try {
          const comparison = ctx.container.artifacts.comparePng(
            String(args.baselineId ?? ''),
            artifact.id,
            {
              threshold: Number(args.threshold ?? 0),
              storeDiff: args.storeDiff !== false,
            }
          );
          return {
            ok: comparison.comparable,
            data: { artifact, comparison, childResult: captured.data },
            ...(captured.content ? { content: captured.content } : {}),
            ...(!comparison.comparable ? { error: comparison.reason ?? 'Images are not comparable.' } : {}),
          };
        } catch (error) {
          return {
            ok: false,
            error: `Visual comparison failed: ${String(error)}`,
            data: { artifact, childResult: captured.data },
            ...(captured.content ? { content: captured.content } : {}),
          };
        }
      },
    }),
    defineTool({
      name: 'browser_accessibility_audit',
      description: 'Run a bounded read-only DOM audit for names, labels, language, headings, duplicate IDs, and WCAG AA contrast. ' +
        'Requires Playwright adapter (adapters.playwright in config). ' +
        'First navigate with browser_open, then call this tool.',
      group: 'browser',
      mutates: false,
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args, ctx) => {
        if (getAbortSignal(ctx)?.aborted) {
          return { ok: false, error: 'Browser accessibility audit cancelled before dispatch.' };
        }
        const raw = await callPlaywright(
          ctx,
          'browser_evaluate',
          { function: A11Y_AUDIT_FUNCTION },
          'browser_accessibility_audit'
        );
        if (!raw.ok) return raw;
        if (getAbortSignal(ctx)?.aborted) {
          return { ok: false, error: 'Browser accessibility audit cancelled.' };
        }
        const report = accessibilityReport(raw.content);
        if (!report) {
          return {
            ok: false,
            error: 'Accessibility audit returned no valid, consistent report.',
            data: { childResult: raw.data },
          };
        }
        return { ok: true, data: report };
      },
    }),

    defineTool({
      name: 'browser_emulation_status',
      description: 'Read the active device, viewport, user-agent, and loopback network-shaping profile.',
      group: 'browser',
      mutates: false,
      risk: 'LOW',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', additionalProperties: true },
      handler: async (_args, ctx) => ({ ok: true, data: ctx.container.browserEmulation.status() }),
    }),
    defineTool({
      name: 'browser_emulate',
      description: 'Apply a bounded device/viewport/user-agent profile and optional loopback offline/latency/bandwidth shaping, resizing in place when possible and restarting the Playwright child only when launch flags change.',
      group: 'browser',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: {
        type: 'object',
        properties: {
          preset: { type: 'string', enum: ['desktop', 'mobile', 'tablet', 'slow3g', 'fast3g', 'offline', 'reset'] },
          device: { type: 'string', maxLength: 128 },
          viewport: {
            type: 'object',
            properties: {
              width: { type: 'integer', minimum: 1, maximum: 10000 },
              height: { type: 'integer', minimum: 1, maximum: 10000 },
            },
            required: ['width', 'height'],
            additionalProperties: false,
          },
          userAgent: { type: 'string', maxLength: 1024 },
          network: {
            type: 'object',
            properties: {
              offline: { type: 'boolean' },
              latencyMs: { type: 'integer', minimum: 0, maximum: 60000 },
              downloadBytesPerSecond: { type: 'integer', minimum: 0, maximum: 1073741824 },
              uploadBytesPerSecond: { type: 'integer', minimum: 0, maximum: 1073741824 },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
      outputSchema: { type: 'object', additionalProperties: true },
      handler: async (args, ctx) => {
        if (getAbortSignal(ctx)?.aborted) {
          return { ok: false, error: 'Browser emulation cancelled before dispatch.' };
        }
        try {
          const status = await ctx.container.browserEmulation.apply(args as BrowserEmulationInput, {
            inPlaceResize: async (vp: { width: number; height: number }) => {
              const resized = await callPlaywright(ctx, 'browser_resize', vp, 'browser_emulate');
              return resized.ok;
            },
          });
          if (status.restartedAdapter) {
            invalidatePlaywrightToolsCache(ctx.container.adapters);
          }
          return { ok: true, data: status };
        } catch (error) {
          return { ok: false, error: `Browser emulation failed: ${String(error)}` };
        }
      },
    }),
    defineTool({
      name: 'browser_flow_run',
      description: 'Run a bounded composed UI flow. Every fixed browser action re-enters the governance/audit pipeline; arbitrary JavaScript is forbidden.',
      group: 'browser',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', maxLength: 256 },
                action: {
                  type: 'string',
                  enum: [
                    'browser_open', 'browser_set_viewport', 'browser_snapshot', 'browser_click',
                    'browser_type', 'browser_console', 'browser_network', 'browser_screenshot',
                    'browser_visual_compare', 'browser_accessibility_audit', 'browser_close', 'wait',
                  ],
                },
                args: { type: 'object', additionalProperties: true },
                ms: { type: 'integer', minimum: 0, maximum: 30000 },
                continueOnError: { type: 'boolean' },
              },
              required: ['action'],
              additionalProperties: false,
            },
          },
        },
        required: ['steps'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object', additionalProperties: true },
      handler: runBrowserFlow,
    }),
    bTool('browser_close', 'Close the browser session.', true, {}),
    bTool(
      'browser_eval',
      'Evaluate a JavaScript expression in the page context. HIGH risk.',
      true,
      { function: { type: 'string', description: 'A JavaScript function to evaluate.' } },
      ['function']
    ),
  ];
}
