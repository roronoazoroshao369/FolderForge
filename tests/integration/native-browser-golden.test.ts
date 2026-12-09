import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { packageLocalPlaywrightDef, resolvePlaywrightMcpRuntime } from '../../src/adapters/child-mcp/resolve.js';
import { credentialPrincipalId, withExecutionContext } from '../../src/core/principal.js';
import type { ToolPrincipal } from '../../src/core/types.js';
import { Container } from '../../src/runtime/container.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import { startHttpTransport } from '../../src/server/transports/http.js';
import { buildRegistry } from '../../src/tools/index.js';

// Opt in explicitly: this fixture exercises the real package-local child, not
// Playwright's direct API or a fake MCP response. Its mandatory CI job installs
// the child's exact locked runtime (different from root playwright-core).
const REQUIRED = process.env.FF_NATIVE_BROWSER_GOLDEN === '1';
const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 390, height: 844 };
const BUTTON = { width: 120, height: 40 };
const BUTTON_POSITION = { left: 20, top: 160 };
const SOURCE = 'status.json';

function urlOf(server: Server): string {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected an owned loopback TCP listener');
  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(server: Server | undefined): Promise<void> {
  if (!server?.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

function snapshotText(result: CallToolResult): string {
  // The leading parent JSON block is not a browser snapshot; use promoted
  // child text, where Playwright reports the actual DOM accessibility tree.
  return result.content.slice(1).flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
}

function snapshotRef(snapshot: string, role: string, name: string): string {
  const matches = snapshot.split('\n').filter(line => line.includes(`${role} "${name}"`));
  if (matches.length !== 1) throw new Error(`Expected one snapshot element ${role} "${name}"; found ${matches.length}`);
  const ref = matches[0]?.match(/\[ref=((?:f\d+)?e\d+)\]/)?.[1];
  if (!ref) throw new Error(`Missing exact snapshot ref for ${role} "${name}"`);
  return ref;
}

function observedState(snapshot: string): string | undefined {
  return snapshot.match(/heading "State: (BROKEN|READY)"/g)?.length === 1
    ? snapshot.match(/heading "State: (BROKEN|READY)"/)?.[1]
    : undefined;
}

// Both RED and GREEN execute the identical oracle. A missing DOM heading,
// HTTP mismatch or a failed transport cannot manufacture a GREEN state.
function assertHealthy(api: unknown, snapshot: string): void {
  expect({ api, dom: observedState(snapshot) }).toEqual({ api: { state: 'READY' }, dom: 'READY' });
}

function hasDistinctPixels(image: PNG): boolean {
  const data = image.data;
  for (let i = 4; i < data.length; i += 4) {
    if (data[i] !== data[0] || data[i + 1] !== data[1] || data[i + 2] !== data[2]) return true;
  }
  return false;
}

describe('Golden A browser fixture oracle', () => {
  it('does not mistake a uniformly colored RGB placeholder for rendered content', () => {
    const image = new PNG({ width: 2, height: 1 });
    Buffer.from([7, 89, 133, 255, 7, 89, 133, 255]).copy(image.data);
    expect(hasDistinctPixels(image)).toBe(false);
    image.data[4] = 8;
    expect(hasDistinctPixels(image)).toBe(true);
  });
  it('rejects the seeded bug and API/DOM disagreement without accepting missing evidence', () => {
    expect(() => assertHealthy({ state: 'BROKEN' }, '- heading "State: BROKEN" [ref=e1]')).toThrow();
    expect(() => assertHealthy({ state: 'READY' }, '- heading "State: BROKEN" [ref=e1]')).toThrow();
    expect(() => assertHealthy({ state: 'READY' }, '')).toThrow();
    expect(() => assertHealthy({ state: 'READY' }, '- heading "State: READY" [ref=e1]')).not.toThrow();
    expect(snapshotRef('- button "Apply repair note" [ref=f2e3]', 'button', 'Apply repair note')).toBe('f2e3');
    expect(() => snapshotRef('- button "Apply repair note" [ref=#wrong]', 'button', 'Apply repair note')).toThrow();
  });
});

describe.skipIf(!REQUIRED)('Golden A native pinned child browser / authenticated SDK fixture', () => {
  it('reproduces API and browser RED, repairs through MCP, reruns GREEN and returns real cropped/viewport pixels', async () => {
    const runtime = resolvePlaywrightMcpRuntime();
    const root = mkdtempSync(join(tmpdir(), 'folderforge-native-browser-golden-'));
    let container: Container | undefined;
    let app: Server | undefined;
    let server: Server | undefined;
    let client: Client | undefined;
    try {
      writeFileSync(join(root, SOURCE), JSON.stringify({ state: 'BROKEN' }));
      app = createServer((req, res) => {
        const state = JSON.parse(readFileSync(join(root, SOURCE), 'utf8')) as { state: string };
        res.setHeader('cache-control', 'no-store');
        if (req.url === '/api/status') {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(state));
        } else if (req.url === '/') {
          // The deliberately tiny local app derives its API and rendered DOM
          // from the same repairable source file. No third-party requests.
          const safeState = state.state === 'READY' ? 'READY' : 'BROKEN';
          res.setHeader('content-type', 'text/html; charset=utf-8');
          res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Golden A fixture</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<body><h1>State: ${safeState}</h1><label>Repair note <input id="note"></label>
<button id="apply" style="position:absolute;left:${BUTTON_POSITION.left}px;top:${BUTTON_POSITION.top}px;box-sizing:border-box;width:${BUTTON.width}px;height:${BUTTON.height}px;background:#075985;color:white">Apply repair note</button>
<p id="result" role="status"></p><script>const button=document.querySelector('#apply');button.onclick=()=>{const r=button.getBoundingClientRect();document.querySelector('#result').textContent='Applied: '+document.querySelector('#note').value+'; Button bounds: '+[r.x,r.y,r.width,r.height].join(',');};</script></body></html>`);
        } else {
          res.statusCode = 404;
          res.end();
        }
      });
      await new Promise<void>((resolve, reject) => {
        app!.once('error', reject);
        app!.listen(0, '127.0.0.1', resolve);
      });
      const appUrl = urlOf(app);
      const config = defaultConfig(root);
      config.policy.defaultMode = 'dev';
      config.capsule.enforcement = 'remote';
      const adapter = packageLocalPlaywrightDef(true);
      config.adapters.playwright = {
        ...adapter,
        cwd: root,
        args: [...adapter.args, '--headless', '--executable-path', runtime.chromiumExecutablePath, '--allowed-origins', appUrl],
      };
      container = new Container(config);
      const registry = buildRegistry(container);
      const token = 'native-browser-golden-disposable-fixture';
      let connectedPrincipal: ToolPrincipal | undefined;
      server = await startHttpTransport(principal => {
        const bound = withExecutionContext(principal, root);
        connectedPrincipal = bound;
        return createMcpServer(registry, { name: 'native-browser-golden-fixture', version: '1', roots: [root], container, principal: bound });
      }, {
        host: '127.0.0.1', port: 0, authMode: 'token', token,
        workspaceBinding: { root, currentRoot: () => container!.projectRoot() },
      });
      client = new Client({ name: 'native-browser-golden-sdk', version: '1' }, { capabilities: {} });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${urlOf(server)}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }));
      const listed = (await client.listTools()).tools.map(tool => tool.name);
      expect(listed).toEqual(expect.arrayContaining(['file_write', 'browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_set_viewport', 'browser_screenshot', 'artifact_get']));
      expect(connectedPrincipal?.id).toBe(credentialPrincipalId(token));
      if (!connectedPrincipal?.sessionId) throw new Error('Missing authenticated fixture session');
      container.capsules.create({ workspaceRoot: root, principalId: credentialPrincipalId(token), sessionId: connectedPrincipal.sessionId,
        profile: 'develop', grantedScopes: ['group:file', 'group:browser', 'group:artifact'] });
      const call = async (name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> => {
        const result = await client!.callTool({ name, arguments: args }, undefined, { timeout: 45_000 });
        expect(result.isError, `${name}: ${JSON.stringify(result.content.filter(block => block.type === 'text'))}`).not.toBe(true);
        return result;
      };
      const observe = async () => {
        const response = await fetch(`${appUrl}/api/status`);
        expect(response.status).toBe(200);
        const api: unknown = await response.json();
        await call('browser_open', { url: appUrl });
        const snapshot = snapshotText(await call('browser_snapshot'));
        return { api, snapshot };
      };
      const source = await call('file_read', { path: SOURCE });
      expect(JSON.stringify(source)).toContain('BROKEN');
      // Required mode must fail closed, not skip or fall back to a host browser.
      expect(existsSync(runtime.chromiumExecutablePath), `Install exact child Chromium: ${runtime.chromiumExecutablePath}`).toBe(true);
      const before = await observe();
      expect(before.api).toEqual({ state: 'BROKEN' });
      expect(observedState(before.snapshot)).toBe('BROKEN');
      expect(() => assertHealthy(before.api, before.snapshot)).toThrow();
      await call('file_write', { path: SOURCE, content: JSON.stringify({ state: 'READY' }) });
      expect(JSON.parse(readFileSync(join(root, SOURCE), 'utf8'))).toEqual({ state: 'READY' });
      const after = await observe();
      assertHealthy(after.api, after.snapshot);

      const snapshots: Array<{ label: string; id: string; sha256: string; width: number; height: number }> = [];
      const capture = async (label: string, args: Record<string, unknown>, size: { width: number; height: number }) => {
        const result = await call('browser_screenshot', { type: 'png', ...args });
        const images = result.content.filter(block => block.type === 'image');
        expect(images).toHaveLength(1);
        const image = images[0]!;
        expect(image.mimeType).toBe('image/png');
        const bytes = Buffer.from(image.data, 'base64');
        const decoded = PNG.sync.read(bytes);
        expect({ width: decoded.width, height: decoded.height }).toEqual(size);
        // An empty monochrome placeholder cannot prove actual page rendering.
        expect(hasDistinctPixels(decoded)).toBe(true);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const id = `art_${sha256}`;
        const meta = result.content[0];
        if (meta?.type !== 'text') throw new Error('Missing parent artifact receipt');
        expect(JSON.parse(meta.text)).toMatchObject({ data: { artifact: { id, sha256, mimeType: 'image/png', bytes: bytes.length, ...size } } });
        expect(meta.text).not.toContain(image.data);
        const retrieved = await call('artifact_get', { id, includeContent: true });
        expect(retrieved.content.filter(block => block.type === 'image')).toEqual([image]);
        snapshots.push({ label, id, sha256, ...size });
      };
      const applyRepairNote = async (snapshot: string, note: string) => {
        await call('browser_type', { element: 'Repair note', ref: snapshotRef(snapshot, 'textbox', 'Repair note'), text: note });
        const typed = snapshotText(await call('browser_snapshot'));
        await call('browser_click', { element: 'Apply repair note', ref: snapshotRef(typed, 'button', 'Apply repair note') });
        const result = snapshotText(await call('browser_snapshot'));
        expect(result).toContain(`Applied: ${note}; Button bounds:`);
        return result;
      };
      await call('browser_set_viewport', DESKTOP);
      const desktop = await observe();
      assertHealthy(desktop.api, desktop.snapshot);
      const clicked = await applyRepairNote(desktop.snapshot, 'verified');
      // Playwright encloses the exact document rectangle in integer pixels.
      // A fractional origin can produce a 121x41 crop for a 120x40 button.
      // Check observed geometry as well as exact PNG dimensions, rather than
      // widening the screenshot assertion for platform font/layout rounding.
      const buttonBounds = clicked.match(/Button bounds: ([\d.,]+)/)?.[1];
      expect(buttonBounds).toBe([BUTTON_POSITION.left, BUTTON_POSITION.top, BUTTON.width, BUTTON.height].join(','));
      await capture('desktop-element', { element: 'Apply repair note', ref: snapshotRef(clicked, 'button', 'Apply repair note') }, BUTTON);
      // Read actual Node/OS memory on the clean runner, never spoof its value.
      // The ArtifactStore preflight deliberately rejects screenshots if its
      // estimated decode headroom cannot fit; expose that capacity in logs.
      console.log(JSON.stringify({ evidence: 'native-browser-memory-before-desktop',
        availableBytes: process.availableMemory(), rssBytes: process.memoryUsage().rss,
        estimatedMinimumPeakBytes: DESKTOP.width * DESKTOP.height * 64 + DESKTOP.height * 4 }));
      await capture('desktop', {}, DESKTOP);
      await call('browser_set_viewport', MOBILE);
      const mobile = await observe();
      assertHealthy(mobile.api, mobile.snapshot);
      expect(mobile.snapshot).not.toContain('verified');
      await applyRepairNote(mobile.snapshot, 'mobile-verified');
      await capture('mobile', {}, MOBILE);
      const launch = container.adapters.status().find(status => status.name === 'playwright');
      expect(launch).toMatchObject({ state: 'ready', launch: { source: 'package-local', packageVersion: runtime.mcpVersion } });
      await call('browser_close');
      console.log(JSON.stringify({ evidence: 'native-child-sdk-fixture-not-external-chat', mcpVersion: runtime.mcpVersion,
        playwrightVersion: runtime.playwrightVersion, source: SOURCE, red: observedState(before.snapshot), green: observedState(after.snapshot), buttonBounds, snapshots }));
    } finally {
      try {
        await client?.close();
      } finally {
        try {
          await container?.adapters.stopAllAndWait(5_000);
        } finally {
          try {
            await closeServer(server);
          } finally {
            try { await closeServer(app); } finally { rmSync(root, { recursive: true, force: true }); }
          }
        }
      }
    }
  }, 120_000);
});
