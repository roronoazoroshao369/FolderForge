import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it } from 'vitest';
import type { FolderForgeConfig, ToolContext, ToolDefinition } from '../../src/core/types.js';
import { PathPolicy } from '../../src/policy/path-policy.js';
import {
  createZipArchive,
  FROZEN_SENSORY_VISION_WEB_OFFICE_TOOLS,
  readZipArchive,
  sensoryVisionWebOfficeTools,
  type SensoryExecFileFn,
  type SensoryFetchFn,
  type SensoryVisionWebOfficeDeps,
} from '../../src/tools/sensory-vision-web-office-tools.js';

const tempRoots: string[] = [];

function createTestWorkspace(
  deps: SensoryVisionWebOfficeDeps = {},
  policyMode: 'safe' | 'readonly' = 'safe',
): {
  projectRoot: string;
  ctx: ToolContext;
  tools: ToolDefinition[];
  getTool: (name: string) => ToolDefinition;
} {
  const projectRoot = mkdtempSync(join(tmpdir(), 'ff-sensory-vision-web-office-'));
  tempRoots.push(projectRoot);
  const pathPolicy = new PathPolicy([projectRoot], ['**/.env', '**/.git/**']);

  const ctx: ToolContext = {
    config: {
      policy: {
        defaultMode: policyMode,
      },
    } as unknown as FolderForgeConfig,
    projectRoot,
    container: {
      policy: {
        path: pathPolicy,
      },
    },
  };

  const tools = sensoryVisionWebOfficeTools(deps);
  const getTool = (name: string): ToolDefinition => {
    const found = tools.find((t) => t.name === name);
    if (!found) {
      throw new Error(`Expected tool "${name}" to be registered.`);
    }
    return found;
  };

  return { projectRoot, ctx, tools, getTool };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function buildUiMockupPng(width: number, height: number): Buffer {
  const image = new PNG({ width, height });
  // Dark slate background (#0F172A)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      image.data[idx] = 15;
      image.data[idx + 1] = 23;
      image.data[idx + 2] = 42;
      image.data[idx + 3] = 255;
    }
  }

  // High-contrast emerald CTA button rectangle at (40, 50) size 80x28 (#10B981)
  for (let y = 50; y < Math.min(height, 78); y += 1) {
    for (let x = 40; x < Math.min(width, 120); x += 1) {
      const idx = (y * width + x) * 4;
      image.data[idx] = 16;
      image.data[idx + 1] = 185;
      image.data[idx + 2] = 129;
      image.data[idx + 3] = 255;
    }
  }

  return PNG.sync.write(image);
}

function encodeUtf16BeHexWithBom(text: string): string {
  const bytes: number[] = [0xfe, 0xff];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    bytes.push((code >>> 8) & 0xff, code & 0xff);
  }
  return Buffer.from(bytes).toString('hex').toUpperCase();
}

function buildFlateMiniPdf(pageStreams: readonly string[]): Buffer {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  // Object 1: Catalog, Object 2: Pages, Object 3: Font
  // For each page i (0-based): pageObj = 4 + i * 2, contentObj = 5 + i * 2
  const kidsRefs = pageStreams.map((_s, i) => `${4 + i * 2} 0 R`).join(' ');

  chunks.push(
    Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
    Buffer.from(
      `2 0 obj\n<< /Type /Pages /Kids [ ${kidsRefs} ] /Count ${pageStreams.length} >>\nendobj\n`,
      'latin1',
    ),
    Buffer.from(
      '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
      'latin1',
    ),
  );

  for (let i = 0; i < pageStreams.length; i += 1) {
    const pageObjId = 4 + i * 2;
    const contentObjId = 5 + i * 2;
    const streamContent = pageStreams[i] ?? '';
    const compressed = deflateSync(Buffer.from(streamContent, 'latin1'));

    chunks.push(
      Buffer.from(
        `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
        'latin1',
      ),
      Buffer.from(
        `${contentObjId} 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\r\n`,
        'latin1',
      ),
      compressed,
      Buffer.from('\r\nendstream\nendobj\n', 'latin1'),
    );
  }

  chunks.push(Buffer.from('%%EOF\n', 'latin1'));
  return Buffer.concat(chunks);
}

function makeEnoentError(bin: string): NodeJS.ErrnoException {
  const err = new Error(`spawn ${bin} ENOENT`) as NodeJS.ErrnoException;
  err.code = 'ENOENT';
  return err;
}

describe('Sensory Vision, Fast Web Research & Pro Office Tools', () => {
  it('exports exact frozen contracts, groups, and MCP annotations', () => {
    const { tools, getTool } = createTestWorkspace();

    expect(
      tools.map((t) => ({ name: t.name, mutates: t.mutates, risk: t.risk })),
    ).toEqual(FROZEN_SENSORY_VISION_WEB_OFFICE_TOOLS);

    expect(getTool('vision_ocr').group).toBe('sensory');
    expect(getTool('web_search').group).toBe('search');
    expect(getTool('web_search').annotations?.openWorldHint).toBe(true);
    expect(getTool('web_fetch_clean').group).toBe('search');
    expect(getTool('web_fetch_clean').annotations?.openWorldHint).toBe(true);
    expect(getTool('pdf_read_deep').group).toBe('media');
    expect(getTool('office_workbook_pro').group).toBe('media');
  });

  describe('1. vision_ocr', () => {
    it('parses tesseract TSV rows, falls back from eng+vie to eng if needed, and grounds diacritic-insensitive targetQuery click coordinates', async () => {
      const invokedArgs: Array<{ file: string; args: readonly string[] }> = [];
      const mockTsv = [
        'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
        '1\t1\t0\t0\t0\t0\t0\t0\t800\t600\t-1\t',
        '4\t1\t1\t1\t1\t0\t100\t200\t260\t36\t-1\t',
        '5\t1\t1\t1\t1\t1\t100\t200\t90\t36\t95.40\tChào',
        '5\t1\t1\t1\t1\t2\t200\t200\t70\t36\t94.10\tMừng',
        '4\t1\t2\t1\t1\t0\t320\t410\t160\t40\t-1\t',
        '5\t1\t2\t1\t1\t1\t320\t410\t74\t40\t96.50\tĐăng',
        '5\t1\t2\t1\t1\t2\t404\t410\t76\t40\t97.50\tnhập',
      ].join('\n');

      const mockExec: SensoryExecFileFn = async (file, args) => {
        invokedArgs.push({ file, args });
        if (args.includes('eng+vie')) {
          throw new Error("Failed loading language 'vie'");
        }
        return { stdout: mockTsv, stderr: '' };
      };

      const { projectRoot, ctx, getTool } = createTestWorkspace({
        execFile: mockExec,
        platform: 'linux',
      });

      const imgPath = join(projectRoot, 'login-screen.png');
      writeFileSync(imgPath, buildUiMockupPng(200, 120));

      const result = await getTool('vision_ocr').handler(
        {
          imagePath: 'login-screen.png',
          targetQuery: 'dang nhap',
        },
        ctx,
      );

      expect(result.ok).toBe(true);
      expect(invokedArgs).toHaveLength(2);
      expect(invokedArgs[0]?.args).toContain('eng+vie');
      expect(invokedArgs[1]?.args).toContain('eng');

      const data = result.data as {
        engine: string;
        ocrAvailable: boolean;
        language: string;
        text: string;
        wordCount: number;
        lineCount: number;
        clickX: number;
        clickY: number;
        matches: Array<{ text: string; x: number; y: number; width: number; height: number }>;
      };

      expect(data.engine).toBe('tesseract');
      expect(data.ocrAvailable).toBe(true);
      expect(data.language).toBe('eng');
      expect(data.wordCount).toBe(4);
      expect(data.lineCount).toBe(2);
      expect(data.text).toContain('Đăng nhập');
      // Merged box for "Đăng nhập": x=320..(404+76=480) => width=160, centerX=400; y=410, height=40 => centerY=430
      expect(data.clickX).toBe(400);
      expect(data.clickY).toBe(430);
      expect(data.matches[0]?.text).toBe('Đăng nhập');
    });

    it('uses Windows.Media.Ocr via PowerShell when platform is win32 and tesseract is absent', async () => {
      const mockExec: SensoryExecFileFn = async (file) => {
        if (file === 'tesseract') {
          throw makeEnoentError('tesseract');
        }
        return {
          stdout: JSON.stringify({
            text: 'Save Project',
            width: 640,
            height: 480,
            words: [
              { text: 'Save', x: 500, y: 40, width: 48, height: 24 },
              { text: 'Project', x: 554, y: 40, width: 66, height: 24 },
            ],
            lines: [
              {
                text: 'Save Project',
                words: [
                  { text: 'Save', x: 500, y: 40, width: 48, height: 24 },
                  { text: 'Project', x: 554, y: 40, width: 66, height: 24 },
                ],
              },
            ],
          }),
          stderr: '',
        };
      };

      const { projectRoot, ctx, getTool } = createTestWorkspace({
        execFile: mockExec,
        platform: 'win32',
      });
      writeFileSync(join(projectRoot, 'win.png'), buildUiMockupPng(160, 100));

      const res = await getTool('vision_ocr').handler(
        { imagePath: 'win.png', targetQuery: 'Save Project' },
        ctx,
      );

      expect(res.ok).toBe(true);
      const data = res.data as {
        engine: string;
        ocrAvailable: boolean;
        clickX: number;
        clickY: number;
      };
      expect(data.engine).toBe('windows-media-ocr');
      expect(data.ocrAvailable).toBe(true);
      // x=500..(554+66=620) => width=120 => centerX=560; y=40, h=24 => centerY=52
      expect(data.clickX).toBe(560);
      expect(data.clickY).toBe(52);
    });

    it('gracefully falls back to pure-TS PNG visual layout grid when no OCR binary is installed', async () => {
      const mockExec: SensoryExecFileFn = async (file) => {
        throw makeEnoentError(file);
      };

      const { projectRoot, ctx, getTool } = createTestWorkspace({
        execFile: mockExec,
        platform: 'linux',
      });

      writeFileSync(join(projectRoot, 'ui-card.png'), buildUiMockupPng(180, 120));

      const res = await getTool('vision_ocr').handler({ imagePath: 'ui-card.png' }, ctx);
      expect(res.ok).toBe(true);

      const data = res.data as {
        engine: string;
        ocrAvailable: boolean;
        width: number;
        height: number;
        regions: Array<{ x: number; y: number; width: number; height: number; centerX: number; centerY: number }>;
        hint: string;
      };

      expect(data.engine).toBe('png-layout-fallback');
      expect(data.ocrAvailable).toBe(false);
      expect(data.width).toBe(180);
      expect(data.height).toBe(120);
      expect(data.regions.length).toBeGreaterThanOrEqual(1);
      expect(data.hint).toBe('Install tesseract-ocr for text recognition');
      // Button was drawn around (40..120, 50..78) => center near (80, 64)
      const topRegion = data.regions[0];
      expect(topRegion).toBeDefined();
      expect(Math.abs((topRegion?.centerX ?? 0) - 80)).toBeLessThanOrEqual(12);
      expect(Math.abs((topRegion?.centerY ?? 0) - 64)).toBeLessThanOrEqual(12);
    });
  });

  describe('2. web_search', () => {
    it('parses DuckDuckGo HTML result cards, unwraps uddg redirect URLs, and decodes HTML entities', async () => {
      const mockDdgHtml = `
        <!DOCTYPE html>
        <html>
          <body>
            <div class="results">
              <div class="result results_links results_links_deep web-result">
                <h2 class="result__title">
                  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fapi%2Fzlib.html%3Ffoo%3D1%26bar%3D2&amp;rut=abc123">
                    Node.js &amp; <b>Zlib</b> &#x1ED9; Documentation
                  </a>
                </h2>
                <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fapi%2Fzlib.html">
                  Fast compression using <b>deflateRawSync</b> &amp; &#39;inflateRawSync&#39; APIs.
                </a>
              </div>
              <div class="result results_links">
                <h2 class="result__title">
                  <a class="result__a" href="https://duckduckgo.com/y.js?ad_provider=bingv7aa">Sponsored Ad</a>
                </h2>
                <div class="result__snippet">Should be skipped</div>
              </div>
              <div class="result results_links">
                <h2 class="result__title">
                  <a class="result__a" href="https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API">
                    MDN Fetch API Guide
                  </a>
                </h2>
                <div class="result__snippet">Modern HTTP requests in TypeScript &amp; Node.js.</div>
              </div>
            </div>
          </body>
        </html>
      `;

      let capturedUrl = '';
      const mockFetch: SensoryFetchFn = async (input) => {
        capturedUrl = String(input);
        return new Response(mockDdgHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      };

      const { ctx, getTool } = createTestWorkspace({ fetchFn: mockFetch, env: {} });
      const res = await getTool('web_search').handler(
        { query: 'nodejs zlib', region: 'vn-vi', maxResults: 5 },
        ctx,
      );

      expect(res.ok).toBe(true);
      expect(capturedUrl).toContain('html.duckduckgo.com/html/');
      expect(capturedUrl).toContain('kl=vn-vi');

      const data = res.data as {
        query: string;
        engine: string;
        count: number;
        results: Array<{ rank: number; title: string; url: string; snippet: string }>;
      };

      expect(data.engine).toBe('duckduckgo-html');
      expect(data.count).toBe(2);
      expect(data.results[0]).toEqual({
        rank: 1,
        title: 'Node.js & Zlib ộ Documentation',
        url: 'https://nodejs.org/api/zlib.html?foo=1&bar=2',
        snippet: "Fast compression using deflateRawSync & 'inflateRawSync' APIs.",
      });
      expect(data.results[1]).toEqual({
        rank: 2,
        title: 'MDN Fetch API Guide',
        url: 'https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API',
        snippet: 'Modern HTTP requests in TypeScript & Node.js.',
      });
    });

    it('queries SearXNG JSON endpoint when searxngUrl or FF_SEARXNG_URL is configured', async () => {
      const mockFetch: SensoryFetchFn = async (input) => {
        expect(String(input)).toContain('https://searx.example.org/search?');
        expect(String(input)).toContain('format=json');
        return new Response(
          JSON.stringify({
            results: [
              {
                title: 'FolderForge <b>MCP</b>',
                url: 'https://example.org/folderforge',
                content: 'Self-hosted MCP control plane &amp; sensory tools.',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const { ctx, getTool } = createTestWorkspace({
        fetchFn: mockFetch,
        env: { FF_SEARXNG_URL: 'https://searx.example.org/' },
      });

      const res = await getTool('web_search').handler({ query: 'folderforge mcp' }, ctx);
      expect(res.ok).toBe(true);
      const data = res.data as { engine: string; count: number; results: Array<{ title: string }> };
      expect(data.engine).toBe('searxng');
      expect(data.count).toBe(1);
      expect(data.results[0]?.title).toBe('FolderForge MCP');
    });
  });

  describe('3. web_fetch_clean', () => {
    it('blocks cloud metadata, loopback, private IPs, non-http schemes, and SSRF open redirects', async () => {
      const mockFetch: SensoryFetchFn = async (input) => {
        if (String(input) === 'https://public.example.com/jump') {
          return new Response('', {
            status: 302,
            headers: { location: 'http://169.254.169.254/latest/meta-data/' },
          });
        }
        return new Response('ok', { status: 200 });
      };

      const { ctx, getTool } = createTestWorkspace({ fetchFn: mockFetch });
      const tool = getTool('web_fetch_clean');

      const blockedUrls = [
        'http://169.254.169.254/latest/meta-data/',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://127.0.0.1:8080/secret',
        'http://localhost:3000/api',
        'http://0.0.0.0:9000/',
        'http://[::1]:8080/',
        'http://10.1.2.3/admin',
        'http://192.168.1.10/router',
        'http://172.20.0.5/internal',
        'file:///etc/passwd',
        'https://public.example.com/jump',
      ];

      for (const badUrl of blockedUrls) {
        const res = await tool.handler({ url: badUrl }, ctx);
        expect(res.ok).toBe(false);
        expect(res.error).toMatch(/SSRF|scheme/i);
      }

      // Even with allowLocalhost: true, cloud metadata 169.254.169.254 stays blocked!
      const metaEvenLocal = await tool.handler(
        { url: 'http://169.254.169.254/latest/meta-data/', allowLocalhost: true },
        ctx,
      );
      expect(metaEvenLocal.ok).toBe(false);
    });

    it('converts HTML headings, links, lists, code blocks, and tables into clean Markdown while stripping scripts/nav/footer', async () => {
      const sampleHtml = `
        <!DOCTYPE html>
        <html>
          <head>
            <title>FolderForge Architecture &amp; Specs</title>
            <style>.hidden { display: none; }</style>
            <script>window.__SECRET__ = "ignore_me";</script>
          </head>
          <body>
            <nav><a href="/home">Navigation Noise</a></nav>
            <main>
              <h1>Kiến trúc Hệ thống</h1>
              <p>Read the <a href="/docs/guide">Developer Guide</a> for <code>vision_ocr</code>.</p>
              <ul>
                <li>Cross-platform Windows, macOS &amp; Linux</li>
                <li>Zero Playwright overhead</li>
              </ul>
              <pre><code class="language-ts">const x: number = 42;</code></pre>
              <table>
                <tr><th>Tool</th><th>Risk</th></tr>
                <tr><td>vision_ocr</td><td>LOW</td></tr>
                <tr><td>office_workbook_pro</td><td>MEDIUM</td></tr>
              </table>
            </main>
            <footer>Copyright Footer Noise</footer>
          </body>
        </html>
      `;

      const mockFetch: SensoryFetchFn = async () =>
        new Response(sampleHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });

      const { ctx, getTool } = createTestWorkspace({ fetchFn: mockFetch });
      const res = await getTool('web_fetch_clean').handler(
        { url: 'https://docs.example.com/arch/overview', extractLinks: true },
        ctx,
      );

      expect(res.ok).toBe(true);
      const data = res.data as {
        title: string;
        content: string;
        truncated: boolean;
        links: Array<{ text: string; url: string }>;
      };

      expect(data.title).toBe('FolderForge Architecture & Specs');
      expect(data.truncated).toBe(false);
      expect(data.content).not.toContain('ignore_me');
      expect(data.content).not.toContain('Navigation Noise');
      expect(data.content).not.toContain('Copyright Footer Noise');
      expect(data.content).toContain('# Kiến trúc Hệ thống');
      expect(data.content).toContain('[Developer Guide](https://docs.example.com/docs/guide)');
      expect(data.content).toContain('`vision_ocr`');
      expect(data.content).toContain('- Cross-platform Windows, macOS & Linux');
      expect(data.content).toContain('```ts\nconst x: number = 42;\n```');
      expect(data.content).toContain('| Tool | Risk |');
      expect(data.content).toContain('| vision_ocr | LOW |');
      expect(data.links).toEqual([
        { text: 'Developer Guide', url: 'https://docs.example.com/docs/guide' },
      ]);
    });

    it('pretty-prints JSON responses when allowLocalhost is explicitly enabled', async () => {
      const mockFetch: SensoryFetchFn = async () =>
        new Response('{"ok":true,"items":[1,2]}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });

      const { ctx, getTool } = createTestWorkspace({ fetchFn: mockFetch });
      const res = await getTool('web_fetch_clean').handler(
        { url: 'http://127.0.0.1:4321/status', allowLocalhost: true },
        ctx,
      );

      expect(res.ok).toBe(true);
      const data = res.data as { content: string };
      expect(data.content).toBe('{\n  "ok": true,\n  "items": [\n    1,\n    2\n  ]\n}');
    });

    it('blocks searxngUrl SSRF in web_search and DNS-rebinding to 127.0.0.1 / metadata IPs in web_fetch_clean', async () => {
      let fetchCalled = false;
      const mockFetch: SensoryFetchFn = async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      };

      const { ctx, getTool } = createTestWorkspace({
        fetchFn: mockFetch,
        dnsLookupFn: async (hostname: string) => {
          if (hostname === 'rebind.attacker.test') {
            return [{ address: '127.0.0.1', family: 4 }];
          }
          if (hostname === 'imds.attacker.test') {
            return [{ address: '169.254.169.254', family: 4 }];
          }
          return [{ address: '93.184.216.34', family: 4 }];
        },
      });

      const searxLoopback = await getTool('web_search').handler(
        { query: 'folderforge', searxngUrl: 'http://127.0.0.1:7420' },
        ctx,
      );
      expect(searxLoopback.ok).toBe(false);
      expect(searxLoopback.error).toMatch(/SSRF guard/i);

      const searxMetadata = await getTool('web_search').handler(
        { query: 'folderforge', searxngUrl: 'http://169.254.169.254/latest' },
        ctx,
      );
      expect(searxMetadata.ok).toBe(false);
      expect(searxMetadata.error).toMatch(/SSRF guard/i);

      const rebindRes = await getTool('web_fetch_clean').handler(
        { url: 'https://rebind.attacker.test/secret' },
        ctx,
      );
      expect(rebindRes.ok).toBe(false);
      expect(rebindRes.error).toMatch(/DNS resolution.*127\.0\.0\.1/i);

      const imdsRebind = await getTool('web_fetch_clean').handler(
        { url: 'https://imds.attacker.test/meta', allowLocalhost: true },
        ctx,
      );
      expect(imdsRebind.ok).toBe(false);
      expect(imdsRebind.error).toMatch(/metadata IP/i);
      expect(fetchCalled).toBe(false);
    });
  });

  describe('4. pdf_read_deep', () => {
    it('extracts multi-page FlateDecode PDF streams (Tj, TJ, and UTF-16BE Unicode) via pure-TypeScript Tier 3 fallback with zero external binaries', async () => {
      const mockExec: SensoryExecFileFn = async (file) => {
        throw makeEnoentError(file);
      };

      const { projectRoot, ctx, getTool } = createTestWorkspace({
        execFile: mockExec,
        platform: 'win32',
      });

      const vietHex = encodeUtf16BeHexWithBom('Báo cáo Tài chính Năm 2026');
      const pdfBytes = buildFlateMiniPdf([
        `BT /F1 12 Tf 72 720 Td (FolderForge Specification Page 1) Tj 0 -24 Td <${vietHex}> Tj ET`,
        'BT /F1 12 Tf 72 720 Td [(Quarterly) -220 (Revenue:) -200 ($125,000)] TJ ET',
      ]);

      writeFileSync(join(projectRoot, 'report.pdf'), pdfBytes);

      const res = await getTool('pdf_read_deep').handler(
        { path: 'report.pdf', startPage: 1, endPage: 2 },
        ctx,
      );

      expect(res.ok).toBe(true);
      const data = res.data as {
        engine: string;
        pageCount: number;
        pages: Array<{ pageNumber: number; text: string }>;
        text: string;
      };

      expect(data.engine).toBe('pure-ts');
      expect(data.pageCount).toBe(2);
      expect(data.pages).toHaveLength(2);
      expect(data.pages[0]?.text).toContain('FolderForge Specification Page 1');
      expect(data.pages[0]?.text).toContain('Báo cáo Tài chính Năm 2026');
      expect(data.pages[1]?.text).toContain('Quarterly Revenue: $125,000');
    });

    it('splits pdftotext Tier 1 stdout cleanly on form-feed (\\f)', async () => {
      const mockExec: SensoryExecFileFn = async (file, args) => {
        expect(file).toBe('pdftotext');
        expect(args.slice(0, 5)).toEqual(['-layout', '-f', '2', '-l', '3']);
        return { stdout: 'Page Two Text\fPage Three Text\f', stderr: '' };
      };

      const { projectRoot, ctx, getTool } = createTestWorkspace({ execFile: mockExec });
      writeFileSync(join(projectRoot, 'sample.pdf'), buildFlateMiniPdf(['P1', 'P2', 'P3']));

      const res = await getTool('pdf_read_deep').handler(
        { path: 'sample.pdf', startPage: 2, endPage: 3 },
        ctx,
      );

      expect(res.ok).toBe(true);
      const data = res.data as {
        engine: string;
        pages: Array<{ pageNumber: number; text: string }>;
      };
      expect(data.engine).toBe('pdftotext');
      expect(data.pages).toEqual([
        { pageNumber: 2, text: 'Page Two Text' },
        { pageNumber: 3, text: 'Page Three Text' },
      ]);
    });

    it('falls back to Tier 2 Python pypdf when pdftotext is absent and decodes chained [/ASCIIHexDecode /FlateDecode] in Tier 3', async () => {
      const tier2Exec: SensoryExecFileFn = async (file) => {
        if (file === 'pdftotext') throw makeEnoentError('pdftotext');
        return {
          stdout: JSON.stringify({
            pageCount: 2,
            pages: [{ pageNumber: 1, text: 'Extracted via PyPDF Tier 2' }],
          }),
          stderr: '',
        };
      };

      const { projectRoot, ctx, getTool } = createTestWorkspace({
        execFile: tier2Exec,
        platform: 'linux',
      });
      writeFileSync(join(projectRoot, 'tier2.pdf'), buildFlateMiniPdf(['BT (Hello) Tj ET']));

      const tier2Res = await getTool('pdf_read_deep').handler(
        { path: 'tier2.pdf', startPage: 1, endPage: 1 },
        ctx,
      );
      expect(tier2Res.ok).toBe(true);
      expect((tier2Res.data as { engine: string }).engine).toBe('pypdf');

      // Chained [/ASCIIHexDecode /FlateDecode] PDF stream in Tier 3
      const rawFlate = deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td (Chained Filter PDF OK) Tj ET', 'latin1'));
      const hexEncoded = `${rawFlate.toString('hex').toUpperCase()}>`;
      const chainedPdf = Buffer.concat([
        Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
        Buffer.from('2 0 obj\n<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>\nendobj\n', 'latin1'),
        Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n', 'latin1'),
        Buffer.from(
          `4 0 obj\n<< /Filter [ /ASCIIHexDecode /FlateDecode ] /Length ${hexEncoded.length} >>\nstream\n${hexEncoded}\nendstream\nendobj\n%%EOF\n`,
          'latin1',
        ),
      ]);
      writeFileSync(join(projectRoot, 'chained.pdf'), chainedPdf);

      const { getTool: getTier3Tool } = createTestWorkspace({
        execFile: async (f) => {
          throw makeEnoentError(f);
        },
      });
      const chainedRes = await getTier3Tool('pdf_read_deep').handler({ path: 'chained.pdf' }, ctx);
      expect(chainedRes.ok).toBe(true);
      expect((chainedRes.data as { text: string }).text).toContain('Chained Filter PDF OK');
    });
  });

  describe('5. office_workbook_pro', () => {
    it('dynamically classifies read actions as LOW/non-mutating and write actions as MEDIUM/mutating', async () => {
      const { ctx: readonlyCtx, getTool } = createTestWorkspace({}, 'readonly');
      const officeTool = getTool('office_workbook_pro');

      expect(officeTool.classifyCall?.({ action: 'xlsx_read', path: 'a.xlsx' })).toEqual({
        name: 'office_workbook_pro',
        group: 'media',
        risk: 'LOW',
        mutates: false,
        governanceArgs: { action: 'xlsx_read', path: 'a.xlsx' },
      });
      expect(officeTool.classifyCall?.({ action: 'docx_read', path: 'a.docx' })).toEqual({
        name: 'office_workbook_pro',
        group: 'media',
        risk: 'LOW',
        mutates: false,
        governanceArgs: { action: 'docx_read', path: 'a.docx' },
      });
      expect(officeTool.classifyCall?.({ action: 'xlsx_write', path: 'a.xlsx' })).toEqual({
        name: 'office_workbook_pro',
        group: 'media',
        risk: 'MEDIUM',
        mutates: true,
        governanceArgs: { action: 'xlsx_write', path: 'a.xlsx' },
      });
      expect(officeTool.classifyCall?.({ action: 'docx_write', path: 'a.docx' })).toEqual({
        name: 'office_workbook_pro',
        group: 'media',
        risk: 'MEDIUM',
        mutates: true,
        governanceArgs: { action: 'docx_write', path: 'a.docx' },
      });

      // Readonly mode blocks writes
      const deniedWrite = await officeTool.handler(
        {
          action: 'xlsx_write',
          path: 'blocked.xlsx',
          sheets: [{ name: 'S1', rows: [['x']] }],
        },
        readonlyCtx,
      );
      expect(deniedWrite.ok).toBe(false);
      expect(deniedWrite.error).toMatch(/readonly/i);
    });

    it('performs a full pure-TS .xlsx write -> read roundtrip preserving numbers, booleans, Vietnamese Unicode, and =SUM(B2:B4) formulas', async () => {
      const { projectRoot, ctx, getTool } = createTestWorkspace();
      const officeTool = getTool('office_workbook_pro');

      const writeRes = await officeTool.handler(
        {
          action: 'xlsx_write',
          path: 'finance/bao-cao-q4.xlsx',
          sheets: [
            {
              name: 'Doanh Thu Q4',
              rows: [
                ['Khu vực', 'Doanh thu (triệu VND)', 'Đạt KPI'],
                ['Hà Nội', 450.5, true],
                ['Đà Nẵng', 220, true],
                ['TP. Hồ Chí Minh', 630.25, false],
                ['Tổng cộng', { formula: '=SUM(B2:B4)', value: 1300.75 }, null],
                ['Dự báo ròng', { formula: 'AVERAGE(B2:B4)' }, null],
              ],
            },
          ],
        },
        ctx,
      );

      expect(writeRes.ok).toBe(true);
      expect(writeRes.content?.[0]?.kind).toBe('resource_link');

      // Inspect raw OpenXML inside the written ZIP to confirm leading '=' was stripped inside <f>...</f>
      const rawZip = readZipArchive(readFileSync(join(projectRoot, 'finance/bao-cao-q4.xlsx')));
      const sheet1Xml = rawZip.get('xl/worksheets/sheet1.xml')?.toString('utf8') ?? '';
      expect(sheet1Xml).toContain('<f>SUM(B2:B4)</f>');
      expect(sheet1Xml).not.toContain('<f>=SUM');
      expect(rawZip.has('[Content_Types].xml')).toBe(true);
      expect(rawZip.has('_rels/.rels')).toBe(true);
      expect(rawZip.has('xl/styles.xml')).toBe(true);

      const readRes = await officeTool.handler(
        {
          action: 'xlsx_read',
          path: 'finance/bao-cao-q4.xlsx',
        },
        ctx,
      );

      expect(readRes.ok).toBe(true);
      const data = readRes.data as {
        sheetCount: number;
        sheets: Array<{
          name: string;
          rowCount: number;
          rows: unknown[][];
          formulas: Array<{
            cell: string;
            formula: string;
            expression: string;
            value?: unknown;
          }>;
        }>;
      };

      expect(data.sheetCount).toBe(1);
      const sheet = data.sheets[0];
      expect(sheet?.name).toBe('Doanh Thu Q4');
      expect(sheet?.rowCount).toBe(6);
      expect(sheet?.rows[0]).toEqual(['Khu vực', 'Doanh thu (triệu VND)', 'Đạt KPI']);
      expect(sheet?.rows[1]).toEqual(['Hà Nội', 450.5, true]);
      expect(sheet?.rows[2]).toEqual(['Đà Nẵng', 220, true]);
      expect(sheet?.rows[3]).toEqual(['TP. Hồ Chí Minh', 630.25, false]);
      expect(sheet?.rows[4]).toEqual(['Tổng cộng', 1300.75]);
      expect(sheet?.rows[5]).toEqual(['Dự báo ròng', '=AVERAGE(B2:B4)']);
      expect(sheet?.formulas).toEqual([
        {
          cell: 'B5',
          row: 5,
          column: 2,
          formula: '=SUM(B2:B4)',
          expression: 'SUM(B2:B4)',
          value: 1300.75,
        },
        {
          cell: 'B6',
          row: 6,
          column: 2,
          formula: '=AVERAGE(B2:B4)',
          expression: 'AVERAGE(B2:B4)',
        },
      ]);
    });

    it('reads third-party .xlsx files that store text in xl/sharedStrings.xml', async () => {
      const { projectRoot, ctx, getTool } = createTestWorkspace();
      const sharedWorkbookZip = createZipArchive([
        {
          name: 'xl/workbook.xml',
          data: Buffer.from(
            '<workbook><sheets><sheet name="Shared" sheetId="1" r:id="rId1"/></sheets></workbook>',
            'utf8',
          ),
        },
        {
          name: 'xl/_rels/workbook.xml.rels',
          data: Buffer.from(
            '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
            'utf8',
          ),
        },
        {
          name: 'xl/sharedStrings.xml',
          data: Buffer.from(
            '<sst><si><t>Xin chào Việt Nam</t></si><si><r><t>Phần </t></r><r><t>Hai</t></r></si></sst>',
            'utf8',
          ),
        },
        {
          name: 'xl/worksheets/sheet1.xml',
          data: Buffer.from(
            '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row></sheetData></worksheet>',
            'utf8',
          ),
        },
      ]);

      writeFileSync(join(projectRoot, 'shared.xlsx'), sharedWorkbookZip);
      const res = await getTool('office_workbook_pro').handler(
        { action: 'xlsx_read', path: 'shared.xlsx' },
        ctx,
      );

      expect(res.ok).toBe(true);
      const data = res.data as { sheets: Array<{ rows: unknown[][] }> };
      expect(data.sheets[0]?.rows[0]).toEqual(['Xin chào Việt Nam', null, 'Phần Hai']);
    });

    it('performs a full pure-TS .docx write -> read roundtrip preserving Vietnamese headings, paragraphs, and bordered tables', async () => {
      const { ctx, getTool } = createTestWorkspace();
      const officeTool = getTool('office_workbook_pro');

      const writeRes = await officeTool.handler(
        {
          action: 'docx_write',
          path: 'docs/ke-hoach-trien-khai.docx',
          title: 'Kế hoạch Triển khai FolderForge 2026',
          blocks: [
            { type: 'heading', level: 2, text: '1. Mục tiêu Chiến lược' },
            {
              type: 'paragraph',
              text: 'Trang bị thị giác OCR đa nền tảng, đọc tài liệu PDF/Office tốc độ cao mà không cần LibreOffice.',
            },
            {
              type: 'table',
              headers: ['Phân hệ', 'Trạng thái', 'Độ trễ mục tiêu'],
              rows: [
                ['Thị giác OCR', 'Hoàn thành', '< 150ms'],
                ['OpenXML Office', 'Hoàn thành', '< 25ms'],
              ],
            },
          ],
        },
        ctx,
      );

      expect(writeRes.ok).toBe(true);
      expect(writeRes.content?.[0]?.kind).toBe('resource_link');

      const readRes = await officeTool.handler(
        {
          action: 'docx_read',
          path: 'docs/ke-hoach-trien-khai.docx',
        },
        ctx,
      );

      expect(readRes.ok).toBe(true);
      const doc = readRes.data as {
        text: string;
        paragraphs: string[];
        headings: Array<{ level: number; text: string }>;
        tables: Array<{
          headers?: string[];
          rows: string[][];
          rowCount: number;
          columnCount: number;
        }>;
      };

      expect(doc.paragraphs).toEqual([
        'Kế hoạch Triển khai FolderForge 2026',
        '1. Mục tiêu Chiến lược',
        'Trang bị thị giác OCR đa nền tảng, đọc tài liệu PDF/Office tốc độ cao mà không cần LibreOffice.',
      ]);
      expect(doc.headings).toEqual([
        { level: 1, text: 'Kế hoạch Triển khai FolderForge 2026' },
        { level: 2, text: '1. Mục tiêu Chiến lược' },
      ]);
      expect(doc.tables).toEqual([
        {
          headers: ['Phân hệ', 'Trạng thái', 'Độ trễ mục tiêu'],
          rows: [
            ['Thị giác OCR', 'Hoàn thành', '< 150ms'],
            ['OpenXML Office', 'Hoàn thành', '< 25ms'],
          ],
          rowCount: 3,
          columnCount: 3,
        },
      ]);
      expect(doc.text).toContain('Trang bị thị giác OCR đa nền tảng');
      expect(doc.text).toContain('Thị giác OCR\tHoàn thành\t< 150ms');
    });
  });
});
