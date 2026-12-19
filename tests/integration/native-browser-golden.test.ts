import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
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

function childText(result: CallToolResult): string {
  // Ignore the parent's JSON wrapper; inspect only promoted Playwright child output.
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

type Attempt = 'before' | 'after' | 'desktop' | 'mobile';

// The pinned child's YAML serializes span text containing ": " as a quoted
// value. Do not treat a prefix, a previous attempt or two markers as completion.
function observedAttempt(snapshot: string): string | undefined {
  const rows = snapshot.split(/\r?\n/).filter(line => line.includes('Probe finished:'));
  return rows.length === 1
    ? rows[0]?.match(/^\s*- \w+(?: \[[^\]]+\])*: "Probe finished: ([^"]+)"$/)?.[1]
    : undefined;
}

// The pinned child returns numbered network rows and level-prefixed console rows.
// Keep all matches (including incomplete/duplicate ones) so contradictory evidence fails.
function readProbe(origin: string, attempt: Attempt, snapshot: string, network: string, consoleText: string) {
  const endpoint = origin + '/api/status?attempt=' + attempt;
  const page = origin + '/?attempt=' + attempt;
  const statuses = network.split('\n').flatMap(line => {
    const row = line.match(/^\d+\. \[GET\] (\S+)(?: => \[(\d{3}|FAILED)\](?: .*)?)?$/);
    return row && row[1] === endpoint ? [row[2] ?? 'pending'] : [];
  });
  const messages = consoleText.split('\n').flatMap(line => {
    const row = line.match(/^\[(\w+)\] probe:(\w+) (\S+) @ (\S+):\d+$/);
    return row && row[2] === attempt && row[4] === page ? [row[1] + ':' + row[3]] : [];
  });
  const errors = consoleText.match(/^Total messages: \d+ \(Errors: (\d+), Warnings: \d+\)$/m)?.[1];
  return { dom: observedState(snapshot), completed: observedAttempt(snapshot), statuses, messages, errors };
}

function assertHealthy(probe: ReturnType<typeof readProbe>, attempt: Attempt): void {
  expect(probe).toEqual({ dom: 'READY', completed: attempt, statuses: ['200'], messages: ['INFO:READY'], errors: '0' });
}

// Keep the original application contract independent of Chromium's fetch/log oracle.
function assertAppState(directApi: { status: number; body: unknown }, snapshot: string, expected: 'BROKEN' | 'READY') {
  const rendered = [...snapshot.matchAll(/heading "Service detail: (BROKEN|READY)"/g)].map(match => match[1]);
  const evidence = { directApi, rendered };
  expect(evidence).toEqual({
    directApi: { status: expected === 'READY' ? 200 : 500, body: { state: expected } }, rendered: [expected],
  });
  return evidence;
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
  it('requires the same attempt’s complete network and console evidence, not just a READY heading', () => {
    const origin = 'http://127.0.0.1:1234';
    const attempt = 'after';
    const endpoint = origin + '/api/status?attempt=after';
    const page = origin + '/?attempt=after';
    const marker = '- generic [ref=e3]: "Probe finished: after"';
    const snapshot = '- heading "State: READY" [ref=e1]\n' + marker;
    const net = '2. [GET] ' + endpoint + ' => [200] OK';
    const ok = '[INFO] probe:after READY @ ' + page + ':8';
    const log = 'Total messages: 1 (Errors: 0, Warnings: 0)\n\n' + ok;
    const read = (network: string, consoleText: string, dom = snapshot) =>
      readProbe(origin, attempt, dom, network, consoleText);
    expect(() => assertHealthy(read(net, log), attempt)).not.toThrow();
    expect(() => assertHealthy(read(net, log, snapshot.replace('\n- generic [ref=e3]', '\r\n- text')), attempt)).not.toThrow();
    for (const [network, consoleText] of [
      ['', log], [net, ''], [net.replace('after', 'before'), log], [net, log.replaceAll('after', 'before')],
      [net.replace('[200]', '[500]'), log], [net + '\n' + net, log],
      [net, log.replace('Errors: 0', 'Errors: 1')], [net, log + '\n[ERROR] probe:after BROKEN @ ' + page + ':9'],
    ] as const) {
      expect(() => assertHealthy(read(network, consoleText), attempt)).toThrow();
    }
    expect(() => assertHealthy(read(net, log, ''), attempt)).toThrow();
    expect(() => assertHealthy(read(net, log, marker), attempt)).toThrow();
    expect(() => assertHealthy(read(net, log, snapshot.replace('State: READY', 'State: BROKEN')), attempt)).toThrow();
  });
  it.each([
    ['no marker', ''],
    ['different attempt', '- text: "Probe finished: before"'],
    ['suffix', '- text: "Probe finished: after-old"'],
    ['trailing text', '- text: "Probe finished: after retry"'],
    ['duplicate', '- text: "Probe finished: after"\n- text: "Probe finished: after"'],
    ['conflicting', '- text: "Probe finished: before"\n- generic [ref=e4]: "Probe finished: after"'],
  ])('rejects ambiguous DOM completion (%s) even with healthy same-attempt API and browser signals', (_, markers) => {
    const origin = 'http://127.0.0.1:1234';
    const snapshot = [
      '- heading "State: READY" [ref=e1]', markers, '- heading "Service detail: READY" [ref=e5]',
    ].join('\n');
    assertAppState({ status: 200, body: { state: 'READY' } }, snapshot, 'READY');
    const probe = readProbe(origin, 'after', snapshot,
      `2. [GET] ${origin}/api/status?attempt=after => [200] OK`,
      `Total messages: 1 (Errors: 0, Warnings: 0)\n\n[INFO] probe:after READY @ ${origin}/?attempt=after:8`);
    expect(() => assertHealthy(probe, 'after')).toThrow();
  });

  it('checks the independent direct API and rendered service detail, not the static shell', () => {
    const shell = '- heading "State: READY"';
    const broken = shell + '\n- heading "Service detail: BROKEN"';
    const ready = shell + '\n- heading "Service detail: READY"';
    const red = { status: 500, body: { state: 'BROKEN' } };
    const green = { status: 200, body: { state: 'READY' } };
    expect(() => assertAppState(red, broken, 'BROKEN')).not.toThrow();
    expect(() => assertAppState(green, ready, 'READY')).not.toThrow();
    expect(() => assertAppState(red, ready, 'READY')).toThrow();
    expect(() => assertAppState(green, broken, 'READY')).toThrow();
    expect(() => assertAppState(green, shell, 'READY')).toThrow();
    expect(() => assertAppState(green, ready + '\n' + broken, 'READY')).toThrow();
  });
  it('uses an exact observed snapshot ref for the repair form', () => {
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
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname === '/api/status') {
          res.statusCode = state.state === 'READY' ? 200 : 500;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(state));
        } else if (url.pathname === '/') {
          // The shell title is deliberately misleading. Its separate service detail
          // exposes the original DOM contract without standing in for fetch/log evidence.
          const safeState = state.state === 'READY' ? 'READY' : 'BROKEN';
          res.setHeader('content-type', 'text/html; charset=utf-8');
          res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Golden A fixture</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,"><body><h1>State: READY</h1><label>Repair note <input id="note"></label>
<button id="apply" style="position:absolute;left:${BUTTON_POSITION.left}px;top:${BUTTON_POSITION.top}px;box-sizing:border-box;width:${BUTTON.width}px;height:${BUTTON.height}px;background:#075985;color:white">Apply repair note</button>
<p id="result" role="status"></p><span id="probe"></span>
<h2 style="position:absolute;left:20px;top:220px">Service detail: ${safeState}</h2><script>
const attempt = new URLSearchParams(location.search).get('attempt');
async function probe() {
  const response = await fetch('/api/status?attempt=' + encodeURIComponent(attempt));
  const body = await response.json();
  const message = 'probe:' + attempt + ' ' + body.state;
  if (response.ok) console.info(message); else console.error(message);
  document.querySelector('#probe').textContent = 'Probe finished: ' + attempt;
}
void probe();
const button=document.querySelector('#apply');button.onclick=()=>{const r=button.getBoundingClientRect();document.querySelector('#result').textContent='Applied: '+document.querySelector('#note').value+'; Button bounds: '+[r.x,r.y,r.width,r.height].join(',');};</script></body></html>`);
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
        return createMcpServer(registry, { name: 'native-browser-golden-fixture', version: '1', roots: [root], container: container!, principal: bound });
      }, {
        host: '127.0.0.1', port: 0, authMode: 'token', token,
        workspaceBinding: { root, currentRoot: () => container!.projectRoot() },
      });
      client = new Client({ name: 'native-browser-golden-sdk', version: '1' }, { capabilities: {} });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${urlOf(server)}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }));
      const listed = (await client.listTools()).tools.map(tool => tool.name);
      expect(listed).toEqual(expect.arrayContaining(['file_read', 'file_write', 'browser_network', 'browser_console', 'browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_set_viewport', 'browser_screenshot', 'artifact_get']));
      expect(connectedPrincipal?.id).toBe(credentialPrincipalId(token));
      if (!connectedPrincipal?.sessionId) throw new Error('Missing authenticated fixture session');
      container.capsules.create({ workspaceRoot: root, principalId: credentialPrincipalId(token), sessionId: connectedPrincipal.sessionId,
        profile: 'develop', grantedScopes: ['group:file', 'group:browser', 'group:artifact'] });
      const call = async (name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> => {
        const result = CallToolResultSchema.parse(await client!.callTool({ name, arguments: args }, undefined, { timeout: 45_000 }));
        expect(result.isError, `${name}: ${JSON.stringify(result.content.filter(block => block.type === 'text'))}`).not.toBe(true);
        return result;
      };
      const observe = async (attempt: Attempt) => {
        // A separate runner-side API read carries no browser-attempt marker. It
        // cannot match a browser_network row and never substitutes for one.
        const response = await fetch(appUrl + '/api/status');
        const directApi = { status: response.status, body: await response.json() as unknown };
        await call('browser_open', { url: appUrl + '/?attempt=' + attempt });
        // Synchronize on an attempt-specific completion, not a rendering delay.
        let snapshot = '';
        await expect.poll(async () => {
          snapshot = childText(await call('browser_snapshot'));
          return observedAttempt(snapshot);
        }, { timeout: 8_000 }).toBe(attempt);
        const network = childText(await call('browser_network'));
        const consoleText = childText(await call('browser_console'));
        return { directApi, snapshot, probe: readProbe(appUrl, attempt, snapshot, network, consoleText) };
      };
      const source = await call('file_read', { path: SOURCE });
      expect(JSON.stringify(source)).toContain('BROKEN');
      // Required mode must fail closed, not skip or fall back to a host browser.
      expect(existsSync(runtime.chromiumExecutablePath), `Install exact child Chromium: ${runtime.chromiumExecutablePath}`).toBe(true);
      const before = await observe('before');
      const redApp = assertAppState(before.directApi, before.snapshot, 'BROKEN');
      expect(before.probe).toMatchObject({ dom: 'READY', completed: 'before', statuses: ['500'], messages: ['ERROR:BROKEN'] });
      expect(() => assertHealthy(before.probe, 'before')).toThrow();
      await call('file_write', { path: SOURCE, content: JSON.stringify({ state: 'READY' }) });
      expect(JSON.parse(readFileSync(join(root, SOURCE), 'utf8'))).toEqual({ state: 'READY' });
      const after = await observe('after');
      const greenApp = assertAppState(after.directApi, after.snapshot, 'READY');
      assertHealthy(after.probe, 'after');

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
        const typed = childText(await call('browser_snapshot'));
        await call('browser_click', { element: 'Apply repair note', ref: snapshotRef(typed, 'button', 'Apply repair note') });
        const result = childText(await call('browser_snapshot'));
        expect(result).toContain(`Applied: ${note}; Button bounds:`);
        return result;
      };
      await call('browser_set_viewport', DESKTOP);
      const desktop = await observe('desktop');
      assertAppState(desktop.directApi, desktop.snapshot, 'READY');
      assertHealthy(desktop.probe, 'desktop');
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
      const mobile = await observe('mobile');
      assertAppState(mobile.directApi, mobile.snapshot, 'READY');
      assertHealthy(mobile.probe, 'mobile');
      expect(mobile.snapshot).not.toContain('verified');
      await applyRepairNote(mobile.snapshot, 'mobile-verified');
      await capture('mobile', {}, MOBILE);
      const launch = container.adapters.status().find(status => status.name === 'playwright');
      expect(launch).toMatchObject({ state: 'ready', launch: { source: 'package-local', packageVersion: runtime.mcpVersion } });
      await call('browser_close');
      console.log(JSON.stringify({ evidence: 'native-child-sdk-fixture-not-external-chat', mcpVersion: runtime.mcpVersion,
        playwrightVersion: runtime.playwrightVersion, source: SOURCE, red: { app: redApp, browser: before.probe },
        green: { app: greenApp, browser: after.probe }, buttonBounds, snapshots }));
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
