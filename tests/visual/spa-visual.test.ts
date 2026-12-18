/**
 * Visual regression suite for the Mission Control SPA (proposal 018, debt
 * #21/#24): boots the REAL dashboard harness (fixture data, no auth) serving
 * the BUILT SPA at /app/, drives headless Chromium via playwright-core
 * (cached binary, offline), and pixel-diffs every screen against committed
 * baselines in tests/visual/baselines/.
 *
 * Regenerate baselines intentionally (never as a reflex):
 *   FF_VISUAL_UPDATE=1 npx vitest run tests/visual
 * Host-locked pixel baselines run ONLY in the pinned visual CI job via
 * FF_VISUAL_SNAPSHOTS=1. Ordinary npm test/release:check keeps browser
 * behavioral and mobile-overflow tests but never compares a developer's
 * locally installed Chromium/fonts to Linux CI golden images.
 * FF_VISUAL_REQUIRE_BROWSER=1 fails closed when the pinned browser is missing.
 */
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Server as NetServer } from 'node:net';
import type { Server } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { execFileSync } from 'node:child_process';

import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { startDashboard } from '../../src/dashboard/server.js';
import { buildRegistry } from '../../src/tools/index.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';
import { stoppedFleetPorts, withLoopbackListener } from '../fixtures/fleet-ports.js';
import { resolveChromiumExecutable } from './lib/chromium-executable.js';
import { diffPngs, MAX_DIFF_RATIO } from './lib/pixel-diff.js';
import { reportSnapshotFailure } from './lib/sidebar-diagnostics.js';

const UPDATE = process.env.FF_VISUAL_UPDATE === '1';
const SNAPSHOTS = process.env.FF_VISUAL_SNAPSHOTS === '1' || UPDATE;
const BASELINES = fileURLToPath(new URL('./baselines', import.meta.url));
const DESKTOP = { width: 1280, height: 900 } as const;
const MOBILE = { width: 390, height: 844 } as const;

const ROUTES: ReadonlyArray<{ name: string; path: string }> = [
  { name: 'overview', path: '/' },
  { name: 'fleet', path: '/fleet' },
  { name: 'tools', path: '/tools' },
  { name: 'tunnels', path: '/tunnels' },
  { name: 'workspaces', path: '/workspaces' },
  { name: 'plugins', path: '/plugins' },
  { name: 'approvals', path: '/approvals' },
  { name: 'audit', path: '/audit' },
  { name: 'settings', path: '/settings' },
];
/** Responsive spot-checks (the two screens audited at 390px in #17). */
const MOBILE_ROUTES: ReadonlySet<string> = new Set(['overview', 'fleet']);

// The test setup isolates HOME. Playwright reads its cache path on import,
// so keep an explicit CI path or recover the local cache before loading it.
const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(userInfo().homedir, '.cache', 'ms-playwright');
const { chromium } = await import('playwright-core');
const requirePinned = process.env.FF_VISUAL_REQUIRE_BROWSER === '1' || SNAPSHOTS;
const CHROMIUM = resolveChromiumExecutable(cache, () => chromium.executablePath(), requirePinned);
if (requirePinned && !CHROMIUM) {
  throw new Error('VISUAL_BROWSER_REQUIRED: Pinned Chromium unavailable. A visual release test must not skip.');
}

interface VisualHarness {
  root: string;
  server: Server;
  baseUrl: string;
  container: Container;
}

async function startHarness(withGit = false, auth: { token?: string; requireAuth?: boolean } = {}): Promise<VisualHarness> {
  const root = mkdtempSync(join(tmpdir(), 'folderforge-visual-'));
  if (withGit) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Visual Fixture'], { cwd: root });
    writeFileSync(join(root, 'tracked.txt'), 'baseline\n');
    execFileSync('git', ['add', 'tracked.txt'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'fixture'], { cwd: root });
  }
  const config = defaultConfig(root);
  config.policy.defaultMode = 'dev';
  const container = new Container(config);
  const registry = buildRegistry(container);
  const server = startDashboard(container, registry, { host: '127.0.0.1', port: 0, ...auth });
  if (!server.listening) await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return { root, server, container, baseUrl: `http://127.0.0.1:${address.port}` };
}

// Earlier screens make audited reads; the empty Audit golden must not depend on their order or poll timing.
async function startAuditHarness(): Promise<VisualHarness> {
  const local = await startHarness();
  onTestFinished(async () => {
    local.server.closeAllConnections();
    await new Promise<void>(resolve => local.server.close(() => resolve()));
    rmSync(local.root, { recursive: true, force: true });
  });
  expect(local.container.audit.recent(1)).toEqual([]);
  return local;
}

/** Navigate, stabilize, and capture a full-page screenshot. Security
 * amendment: any request off 127.0.0.1 is aborted AND fails the test — the
 * SPA must be fully self-contained (bundled icons, system fonts). */
async function checkSnapshot(context: BrowserContext, url: string, name: string, viewport: 'desktop' | 'mobile'): Promise<void> {
  const page = await context.newPage();
  let comparisonFailed = false;
  const external: string[] = [];
  await page.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
      void route.continue();
    } else {
      external.push(u.toString());
      void route.abort();
    }
  });
  try {
    await page.goto(url, { waitUntil: 'networkidle' });
    // Kill animations/transitions so pixels are stable (animate-pulse-dot,
    // animate-fade-in, hover transitions) — the #1 flake source for SPA shots.
    await page.addStyleTag({
      content: '* { animation: none !important; transition: none !important; }',
    });
    await page.waitForTimeout(300); // one beat past the first data paint
    expect(external).toEqual([]);
    // Normalize only the deliberately dynamic default folder and its CTA
    // state in the anonymous snapshot fixture: random temp paths and whether
    // one was resolved are not visual layout regressions. Separate real-browser
    // tests assert both the actual selected path and signed-owner CTA readiness.
    if (new URL(url).pathname.endsWith('/fleet')) {
      await page.locator('[data-visual-dynamic-path]').evaluateAll(elements => {
        for (const element of elements) element.textContent = '/workspace';
      });
      await page.locator('input[aria-label="Folder path to provision"]').evaluateAll(elements => {
        for (const element of elements) (element as HTMLInputElement).value = '';
      });
      await page.getByRole('button', { name: 'Secure Dashboard access required' }).evaluate(
        element => { (element as HTMLButtonElement).disabled = true; },
      );
    }
    const shot = await page.screenshot({ fullPage: true });
    try {
      compare(name, viewport, shot);
    } catch (error) {
      comparisonFailed = true;
      await reportSnapshotFailure(page, error);
    }
  } finally {
    // Cleanup must not mask the original comparison failure.
    if (comparisonFailed) await page.close().catch(() => undefined);
    else await page.close();
  }
}

let localFailureDir: string | undefined;
function failurePath(name: string, viewportLabel: string, kind: 'actual' | 'diff'): string {
  const directory = process.env.FF_VISUAL_FAILURE_DIR ??
    (localFailureDir ??= mkdtempSync(join(tmpdir(), 'ff-visual-evidence-')));
  mkdirSync(directory, { recursive: true });
  return join(directory, `ff-visual-${name}.${viewportLabel}.${kind}.png`);
}

function compare(name: string, viewportLabel: string, actual: Buffer): void {
  const baselinePath = join(BASELINES, `${name}.${viewportLabel}.png`);
  if (UPDATE) {
    mkdirSync(BASELINES, { recursive: true });
    writeFileSync(baselinePath, actual);
    console.log(`[visual] baseline written: ${name}.${viewportLabel}.png (${actual.length} bytes)`);
    return;
  }
  if (!existsSync(baselinePath)) {
    throw new Error(
      `Missing baseline ${name}.${viewportLabel}.png — regenerate intentionally with FF_VISUAL_UPDATE=1`,
    );
  }
  const result = diffPngs(readFileSync(baselinePath), actual);
  const pct = (result.ratio * 100).toFixed(3);
  if (!result.sameDimensions) {
    const actualPath = failurePath(name, viewportLabel, 'actual');
    writeFileSync(actualPath, actual);
    throw new Error(
      `Dimension mismatch for ${name}.${viewportLabel}: baseline is ${result.width}x${result.height} ` +
        `(actual written to ${actualPath})`,
    );
  }
  if (result.ratio > MAX_DIFF_RATIO) {
    const actualPath = failurePath(name, viewportLabel, 'actual');
    writeFileSync(actualPath, actual);
    const diffPath = result.diffPng ? failurePath(name, viewportLabel, 'diff') : null;
    if (diffPath && result.diffPng) writeFileSync(diffPath, result.diffPng);
    throw new Error(
      `Visual regression on ${name}.${viewportLabel}: ${result.diffPixels}/${result.totalPixels} px ` +
        `(${pct}%) exceeds ${MAX_DIFF_RATIO * 100}% — artifacts: ` +
        `${actualPath}${diffPath ? ` and ${diffPath}` : ''}`,
    );
  }
  console.log(`[visual] ${name}.${viewportLabel}: ${result.diffPixels}/${result.totalPixels} px (${pct}%)`);
}

describe.skipIf(!CHROMIUM)('Mission Control SPA visual regression (proposal 018)', () => {
  let harness: VisualHarness;
  let browser: Browser;
  let desktop: BrowserContext;
  let mobile: BrowserContext;

  beforeAll(async () => {
    harness = await startHarness();
    // Preflight: the suite reads the BUILT SPA — fail loudly if it is stale/missing.
    const probe = await fetch(`${harness.baseUrl}/app/`);
    const html = await probe.text();
    if (probe.status !== 200 || !html.includes('id="root"')) {
      throw new Error('SPA bundle not served at /app/ — run `npm run build` first.');
    }
    browser = await chromium.launch({ executablePath: CHROMIUM!, headless: true });
    desktop = await browser.newContext({ viewport: DESKTOP, deviceScaleFactor: 1 });
    mobile = await browser.newContext({ viewport: MOBILE, deviceScaleFactor: 1, isMobile: true });
  }, 60_000);

  afterAll(async () => {
    await desktop?.close().catch(() => undefined);
    await mobile?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    if (harness?.server.listening) {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
    }
    if (harness) rmSync(harness.root, { recursive: true, force: true });
  });

  for (const route of ROUTES) {
    (SNAPSHOTS ? it : it.skip)(`matches the baseline for ${route.name} (desktop)`, { timeout: 30_000 }, async () => {
      const target = route.name === 'audit' ? await startAuditHarness() : harness;
      await checkSnapshot(desktop, `${target.baseUrl}/app${route.path}`, route.name, 'desktop');
    });
    if (MOBILE_ROUTES.has(route.name)) {
      (SNAPSHOTS ? it : it.skip)(`matches the baseline for ${route.name} (mobile)`, { timeout: 30_000 }, async () => {
        await checkSnapshot(mobile, `${harness.baseUrl}/app${route.path}`, route.name, 'mobile');
      });
    }
  }

  it('renders real Audit receipts newest first after a governed read', { timeout: 30_000 }, async () => {
    const local = await startAuditHarness();
    const page = await desktop.newPage();
    let offOrigin = 0;
    try {
      await page.route('**/*', route => {
        if (new URL(route.request().url()).origin === local.baseUrl) return route.continue();
        offOrigin++;
        return route.abort();
      });
      await page.goto(local.baseUrl + '/app/audit', { waitUntil: 'networkidle' });
      await page.getByText('0 events', { exact: true }).waitFor({ state: 'visible' });
      const rows = page.locator('tbody tr');
      expect(await rows.count()).toBe(0);

      expect((await fetch(local.baseUrl + '/tunnels')).status).toBe(200);
      const events = local.container.audit.recent(50);
      expect(events).toMatchObject([
        { type: 'tool_result', tool: 'tunnel_list', summary: 'ok' },
        { type: 'tool_call', tool: 'tunnel_list', summary: 'tunnel_list' },
      ]);
      const [response] = await Promise.all([
        page.waitForResponse(local.baseUrl + '/audit?limit=50'),
        page.reload({ waitUntil: 'networkidle' }),
      ]);
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({
        entries: events.map(({ ts, type, summary }) => ({ ts, type, summary })),
      });
      await page.getByText('2 events', { exact: true }).waitFor({ state: 'visible' });
      expect(await rows.count()).toBe(2);
      for (const [index, event] of events.entries()) {
        expect(new Date(event.ts).toISOString()).toBe(event.ts);
        const cells = await rows.nth(index).locator('td').allTextContents();
        expect(cells.slice(0, 3)).toEqual([event.ts, event.type, event.summary]);
      }
      expect(offOrigin).toBe(0);
    } finally {
      await page.close();
    }
  });

  // Network idle can precede the client-side React Router redirect.
  async function waitForFleetRedirect(page: Page): Promise<void> {
    await page.waitForURL(`${harness.baseUrl}/app/fleet`, { timeout: 10_000 });
    await page.getByText('AI workspace', { exact: true }).waitFor({ state: 'visible' });
    expect(new URL(page.url()).pathname).toBe('/app/fleet');
  }

  it('redirects the retired Agent Loops route to Fleet without invoking legacy APIs', { timeout: 30_000 }, async () => {
    const page = await desktop.newPage();
    const legacyRequests: string[] = [];
    const pageErrors: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path === '/agent-loops' || path.startsWith('/agent-loops/')) {
        legacyRequests.push(request.method() + ' ' + path);
      }
    });
    page.on('pageerror', error => pageErrors.push(error.message));
    try {
      await page.goto(`${harness.baseUrl}/app/agent-loops`, { waitUntil: 'networkidle' });
      await waitForFleetRedirect(page);
      expect(legacyRequests).toEqual([]);
      expect(await page.getByRole('button', { name: /Create loop|Run autonomous loop|Decide council/ }).count()).toBe(0);
      expect(legacyRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('redirects the retired Responses route to Fleet without invoking gateway APIs', { timeout: 30_000 }, async () => {
    const page = await desktop.newPage();
    const legacyRequests: string[] = [];
    const pageErrors: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path === '/responses/status' || path === '/responses/config') {
        legacyRequests.push(request.method() + ' ' + path);
      }
    });
    page.on('pageerror', error => pageErrors.push(error.message));
    try {
      await page.goto(`${harness.baseUrl}/app/responses`, { waitUntil: 'networkidle' });
      await waitForFleetRedirect(page);
      expect(legacyRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('removes retired Agent Loops and Responses navigation on desktop and mobile', { timeout: 30_000 }, async () => {
    for (const context of [desktop, mobile]) {
      const page = await context.newPage();
      try {
        await page.goto(`${harness.baseUrl}/app/`, { waitUntil: 'networkidle' });
        const nav = page.getByRole('navigation');
        await nav.getByRole('link', { name: 'Fleet', exact: true }).waitFor({ state: 'visible' });
        expect(await nav.locator('a[href="/app/agent-loops"], a[href="/app/responses"]').count()).toBe(0);
        expect(await nav.getByRole('link', { name: 'Agent loops', exact: true }).count()).toBe(0);
        expect(await nav.getByRole('link', { name: 'OpenAI API', exact: true }).count()).toBe(0);
        await nav.getByRole('link', { name: 'Fleet', exact: true }).click();
        await page.getByText('AI workspace', { exact: true }).waitFor({ state: 'visible' });
      } finally {
        await page.close();
      }
    }
  });

  it('retires the legacy Responses UI without invoking gateway APIs or exposing obsolete controls', { timeout: 30_000 }, async () => {
    const page = await desktop.newPage();
    const legacyRequests: string[] = [];
    const pageErrors: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path === '/responses/status' || path === '/responses/config') {
        legacyRequests.push(request.method() + ' ' + path);
      }
    });
    page.on('pageerror', error => pageErrors.push(error.message));
    try {
      await page.goto(`${harness.baseUrl}/app/responses`, { waitUntil: 'networkidle' });
      await waitForFleetRedirect(page);
      expect(legacyRequests).toEqual([]);
      expect(await page.getByRole('heading', { name: 'Responses gateway retired', exact: true }).count()).toBe(0);
      expect(await page.getByText(/folderforge-agent|Governed default for \/v1|Codex connection/).count()).toBe(0);
      expect(await page.getByRole('button', { name: /Save workflow|Start HTTPS tunnel|Stop tunnel|Refresh tunnel/ }).count()).toBe(0);
      expect(await page.getByRole('combobox', { name: /workflow/i }).count()).toBe(0);
      expect(await page.getByRole('link', { name: 'Go to Fleet', exact: true }).count()).toBe(0);
      expect(legacyRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('shows the first-run AI setup link only without Fleet and preserves owner verification', { timeout: 30_000 }, async () => {
    const page = await desktop.newPage();
    try {
      await page.goto(`${harness.baseUrl}/app/`, { waitUntil: 'networkidle' });
      const setup = page.getByRole('link', { name: 'Set up AI access' });
      await setup.waitFor({ state: 'visible', timeout: 5_000 });
      expect(harness.container.fleet.list()).toHaveLength(0);
      await setup.click();
      await page.getByText('AI workspace', { exact: true }).waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'Secure Dashboard access required' })
        .waitFor({ state: 'visible', timeout: 6_000 });
      expect(harness.container.fleet.list()).toHaveLength(0);

      // The Overview first-run prompt disappears once an instance exists.
      await page.route('**/fleet', route => route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ instances: [{ id: 'existing', port: 10001, state: 'stopped' }] }),
      }));
      await page.goto(`${harness.baseUrl}/app/`, { waitUntil: 'networkidle' });
      await page.getByText('folders provisioned', { exact: true }).waitFor();
      expect(await page.getByRole('link', { name: 'Set up AI access' }).count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('prefills the allowed project folder without Browse while keeping owner auth required', { timeout: 30_000 }, async () => {
    const page = await desktop.newPage();
    try {
      await page.goto(`${harness.baseUrl}/app/fleet`, { waitUntil: 'networkidle' });
      await page.getByText('AI workspace', { exact: true }).waitFor({ state: 'visible' });
      await page.getByText(harness.root, { exact: true }).waitFor({ state: 'visible' });
      const folder = page.getByRole('textbox', { name: 'Folder path to provision' });
      expect(await folder.count()).toBe(0);
      expect(await page.getByRole('button', { name: 'Browse', exact: true }).count()).toBe(0);
      await page.getByRole('button', { name: 'Change folder' }).click();
      await folder.waitFor({ state: 'visible' });
      expect(await folder.inputValue()).toBe(harness.root);
      await page.getByRole('button', { name: 'Use selected folder' }).click();
      expect(await folder.count()).toBe(0);
      const action = page.getByRole('button', { name: 'Secure Dashboard access required' });
      expect(await action.isEnabled()).toBe(true);
      await action.click();
      await page.getByText(/If the running Dashboard has no token, use control auth token/).waitFor();
      expect(await page.getByRole('dialog').count()).toBe(0);
      expect(harness.container.fleet.list()).toHaveLength(0);
    } finally {
      await page.close();
    }
  });

  it('browses and selects a workspace beyond the first 200 folders', { timeout: 30_000 }, async () => {
    const local = await startHarness();
    const page = await desktop.newPage();
    try {
      for (let i = 0; i < 205; i++) mkdirSync(join(local.root, 'workspace-' + String(i).padStart(3, '0')));
      await page.goto(local.baseUrl + '/app/fleet', { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Change folder' }).click();
      await page.getByRole('button', { name: 'Browse', exact: true }).click();
      const modal = page.getByRole('dialog');
      const more = modal.getByRole('button', { name: /Load more folders/ });
      await more.waitFor({ state: 'visible' });
      expect(await modal.getByRole('button', { name: 'workspace-204/' }).count()).toBe(0);
      await more.click();
      await modal.getByRole('button', { name: 'workspace-204/' }).click();
      await modal.getByRole('button', { name: 'Select this folder' }).click();
      expect(await page.getByRole('textbox', { name: 'Folder path to provision' }).inputValue())
        .toBe(join(local.root, 'workspace-204'));
    } finally {
      await page.close();
      local.server.closeAllConnections();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

  it.each(['overview', 'fleet', 'settings'])('keeps %s inside the 390px mobile viewport', { timeout: 30_000 }, async name => {
    const path = name === 'overview' ? '/' : `/${name}`;
    const page = await mobile.newPage();
    try {
      await page.goto(`${harness.baseUrl}/app${path}`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(300);
      const dimensions = await page.evaluate(() => ({
        viewport: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth,
      }));
      expect(dimensions.viewport).toBe(MOBILE.width);
      expect(dimensions.documentWidth).toBeLessThanOrEqual(MOBILE.width);
      expect(dimensions.bodyWidth).toBeLessThanOrEqual(MOBILE.width);
    } finally {
      await page.close();
    }
  });

  it.each(['mobile', 'desktop'])('keeps Overview policy and version readable beside a long workspace on %s', { timeout: 30_000 }, async size => {
    const local = await startHarness();
    const page = await (size === 'mobile' ? mobile : desktop).newPage();
    try {
      const project = join(local.root, 'long-workspace-name-'.repeat(4));
      mkdirSync(project);
      local.container.workspace.activate(project);
      const status = await (await page.request.get(`${local.baseUrl}/status`)).json();
      expect(status.workspace.projectRoot).toBe(project);
      await page.goto(`${local.baseUrl}/app/`, { waitUntil: 'networkidle' });
      const card = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Control plane' }) });
      await card.getByText(project, { exact: true }).waitFor();
      expect(await card.locator('code').allTextContents()).toEqual([status.policy.mode, project, status.server.version]);

      // The card clips its children, so document width alone misses hidden values.
      const fields = await card.evaluate(section => {
        const bounds = section.getBoundingClientRect();
        return Array.from(section.querySelectorAll('code'), code => {
          const box = code.getBoundingClientRect();
          return {
            inside: box.width > 0 && box.left >= bounds.left && box.right <= Math.min(bounds.right, innerWidth),
            clipped: code.scrollWidth > code.clientWidth,
          };
        });
      });
      expect(fields).toEqual([
        { inside: true, clipped: false },
        { inside: true, clipped: true }, // only the workspace may ellipsize
        { inside: true, clipped: false },
      ]);
    } finally {
      await page.close();
      local.server.closeAllConnections();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

  it.each([false, true])('shows terminal and policy settings without quota controls (signed=%s)', { timeout: 30_000 }, async signed => {
    const token = 'retired-quota-test-signed-owner';
    const local = await startHarness(false, signed ? { token, requireAuth: true } : {});
    const context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    try {
      const retiredRequests: string[] = [];
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith('/operator/config')) retiredRequests.push(path);
      });
      await page.goto(`${local.baseUrl}/app/settings${signed ? '?token=' + token : ''}`, { waitUntil: 'networkidle' });
      await page.getByText('Terminal execution', { exact: true }).waitFor({ state: 'visible' });
      await page.getByLabel('Terminal timeout in milliseconds').waitFor({ state: 'visible' });
      expect(await page.getByLabel('Policy mode').isVisible()).toBe(true);
      expect(await page.getByRole('button', { name: 'Save terminal limits' }).isVisible()).toBe(true);
      expect(await page.getByText(/shell_exec quota|daily quota|rate limiting enabled|calls per window/i).count()).toBe(0);
      expect(retiredRequests).toEqual([]);
    } finally {
      await context.close();
      local.server.closeAllConnections();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

  it('renders a signed token-authenticated Dashboard directly through a normal forwarded browser port', { timeout: 25_000 }, async () => {
    const token = 'test-authenticated-dashboard-' + 'a'.repeat(40);
    const local = await startHarness(false, { token, requireAuth: true });
    const context = await browser.newContext({ viewport: DESKTOP, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    try {
      const signed = await fetch(`${local.baseUrl}/app/?token=${encodeURIComponent(token)}`);
      expect(signed.status).toBe(200);
      const htmlSession = signed.headers.get('set-cookie');
      expect(htmlSession).toMatch(/^ff_dashboard_html=[^;]+; HttpOnly; SameSite=Strict; Path=\/app;/);
      const htmlTicketCookie = htmlSession!.split(';')[0]!;
      // Reload ticket works ONLY for HTML; it cannot authorize API/host writes.
      expect((await fetch(`${local.baseUrl}/app/fleet`, {
        headers: { cookie: htmlTicketCookie },
      })).status).toBe(200);
      expect((await fetch(`${local.baseUrl}/fleet`, {
        headers: { cookie: htmlTicketCookie },
      })).status).toBe(401);
      expect((await fetch(`${local.baseUrl}/app/fleet`, {
        headers: { cookie: 'ff_dashboard_html=invalid' },
      })).status).toBe(401);
      const html = await signed.text();
      const jsFile = html.match(/src="\.\/assets\/([^"]+\.js)"/)?.[1];
      expect(jsFile).toBeTruthy();
      // Build assets are publicly readable and never contain a host grant.
      const asset = await fetch(`${local.baseUrl}/app/assets/${jsFile}`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get('content-type')).toMatch(/javascript/);
      const missingAsset = await fetch(`${local.baseUrl}/app/assets/does-not-exist.js`);
      expect(missingAsset.status).toBe(404);
      // Unauthenticated HTML and APIs remain protected.
      expect((await fetch(`${local.baseUrl}/app/`)).status).toBe(401);
      expect((await fetch(`${local.baseUrl}/fleet`)).status).toBe(401);
      console.log('[signed-dashboard-test] public asset and auth gates verified');
      const response = await page.goto(`${local.baseUrl}/app/?token=${encodeURIComponent(token)}`,
        { waitUntil: 'domcontentloaded', timeout: 8_000 });
      expect(response?.status()).toBe(200);
      await page.getByRole('link', { name: 'Fleet' }).waitFor({ state: 'visible', timeout: 6_000 });
      console.log('[signed-dashboard-test] SPA mounted and Fleet link visible');
      // The credential must not disappear on BrowserRouter navigation and reload.
      const fleetResponse = page.waitForResponse(r =>
        new URL(r.url()).pathname === '/fleet' && r.request().method() === 'GET', { timeout: 7_000 });
      await page.getByRole('link', { name: 'Fleet' }).click();
      expect((await fleetResponse).status()).toBe(200);
      console.log('[signed-dashboard-test] Fleet API authorized after navigation');
      await page.getByText('AI workspace', { exact: true }).waitFor({ state: 'visible' });
      await page.getByText(local.root, { exact: true }).waitFor({ state: 'visible' });
      expect(await page.getByRole('textbox', { name: 'Folder path to provision' }).count()).toBe(0);
      expect(await page.getByRole('button', { name: 'Create & Start AI Fleet' }).isEnabled()).toBe(true);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 8_000 });
      await page.getByRole('link', { name: 'Fleet' }).waitFor({ state: 'visible', timeout: 5_000 });
      console.log('[signed-dashboard-test] reload restored SPA');
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      local.server.closeAllConnections();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

  it('requires confirmation before deleting one Fleet from the signed Dashboard', { timeout: 30_000 }, async () => {
    const local = await startHarness(false, { token: 'single-deletion-visual-token', requireAuth: true });
    const project = join(local.root, 'single-delete-project');
    mkdirSync(project);
    const marker = join(project, 'keep.txt');
    writeFileSync(marker, 'keep');
    const [firstPort, secondPort] = await stoppedFleetPorts();
    const first = local.container.fleet.create({ projectPath: project, port: firstPort }).instance;
    const second = local.container.fleet.create({ projectPath: local.root, port: secondPort }).instance;
    const context = await browser.newContext({ viewport: { width: 390, height: 700 } });
    const page = await context.newPage();
    try {
      await page.goto(`${local.baseUrl}/app/fleet?token=single-deletion-visual-token`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: `Delete Fleet ${first.id}`, exact: true }).click();
      const modal = page.getByRole('dialog', { name: 'Delete Fleet' });
      await modal.getByText(first.id, { exact: false }).waitFor();
      expect(await modal.getByRole('button', { name: 'Confirm delete Fleet' }).isDisabled()).toBe(true);
      expect(local.container.fleet.list()).toHaveLength(2);
      await modal.getByRole('textbox', { name: 'Fleet deletion confirmation' }).fill('DELETE FLEET');
      const response = page.waitForResponse(r => new URL(r.url()).pathname === `/fleet/${first.id}/delete`);
      await modal.getByRole('button', { name: 'Confirm delete Fleet' }).click();
      expect((await response).status()).toBe(200);
      await page.getByRole('button', { name: `Delete Fleet ${first.id}`, exact: true }).waitFor({ state: 'detached' });
      await page.getByRole('button', { name: `Delete Fleet ${second.id}`, exact: true }).waitFor();
      expect(local.container.fleet.list().map(item => item.id)).toEqual([second.id]);
      expect(existsSync(marker)).toBe(true);
    } finally {
      await context.close();
      local.server.closeAllConnections();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

  it('keeps an open Connect dialog tied to the latest Fleet and tunnel observations', { timeout: 30_000 }, async () => {
    const local = await startHarness();
    const page = await browser.newPage({ viewport: DESKTOP });
    try {
      const [port, nextPort] = await stoppedFleetPorts();
      const { fleet } = local.container;
      const { id } = fleet.create({ projectPath: local.root, port }).instance;
      const publicUrl = 'https://changed.example.invalid';
      let tunnelsStale = false;
      await page.route('**/tunnels', route => route.fulfill(tunnelsStale
        ? { status: 503 }
        : { json: { tunnels: [{ targetPort: nextPort, publicUrl, state: 'running' }] } }));
      // Advance the normal polling interval in this page's private browser context.
      await page.clock.install();
      await page.goto(`${local.baseUrl}/app/fleet`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Connect', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: `Connect a client — ${id}` });
      const snippet = dialog.locator('pre');
      expect(await snippet.textContent()).toContain('Authorization');

      fleet.setAuth(id, { mode: 'api-key' });
      await page.clock.fastForward(5_000);
      await page.getByRole('button', { name: 'Rotate API key' }).waitFor();
      expect(await snippet.textContent()).toContain('X-API-Key');
      expect(await snippet.textContent()).not.toContain('Authorization');

      const list = vi.spyOn(fleet, 'list').mockReturnValue([{ ...fleet.get(id), name: 'renamed', port: nextPort }]);
      await page.clock.fastForward(5_000);
      await dialog.getByText(`http://127.0.0.1:${nextPort}/mcp`, { exact: true }).waitFor();
      expect(await snippet.textContent()).toContain(publicUrl + '/mcp');
      const publicLink = page.getByRole('link', { name: publicUrl + '/mcp' });
      expect(await publicLink.count()).toBe(1);

      tunnelsStale = true;
      await page.clock.fastForward(5_000);
      await dialog.getByText(/Tunnel status unavailable/).waitFor();
      expect(await snippet.textContent()).toContain(`http://127.0.0.1:${nextPort}/mcp`);
      expect(await snippet.textContent()).not.toContain(publicUrl);
      expect(await publicLink.count()).toBe(0);

      tunnelsStale = false;
      await page.route('**/fleet', route => route.fulfill({ status: 503 }));
      await page.clock.fastForward(5_000);
      await dialog.getByText(/Fleet status unavailable/).waitFor();
      expect(await snippet.count()).toBe(0);
      expect(await dialog.getByRole('button', { name: 'Copy config' }).count()).toBe(0);
      expect(await publicLink.count()).toBe(0);

      await page.unroute('**/fleet');
      await page.clock.fastForward(5_000);
      await publicLink.waitFor();
      expect(await snippet.textContent()).toContain(publicUrl + '/mcp');

      // A refreshed loopback-only instance cannot use a leftover tunnel record.
      list.mockReturnValue([{ ...fleet.get(id), port: nextPort, authMode: 'none' }]);
      await page.clock.fastForward(5_000);
      await dialog.getByText(/intentionally loopback-only/).waitFor();
      expect(await snippet.textContent()).not.toContain(publicUrl);
      expect(await publicLink.count()).toBe(0);

      list.mockRestore();
      fleet.destroy(id);
      await page.clock.fastForward(5_000);
      await page.getByText('Nothing provisioned yet').waitFor();
      expect(await dialog.count()).toBe(0);
    } finally {
      await page.close();
      local.server.closeAllConnections();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

  it('switches between local Fleet and retained OpenAI tunnel logs', { timeout: 30_000 }, async () => {
    const local = await startHarness();
    const instance = local.container.fleet.create({ projectPath: local.root }).instance;
    vi.spyOn(local.container.fleet, 'list').mockReturnValue([{
      ...instance,
      openAiTunnel: { state: 'failed', tunnelId: 'fixture', apiKeyEnv: 'FIXTURE', oauth: false, updatedAt: instance.updatedAt },
    }]);
    const context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    const calls: string[] = [];
    let releaseRefresh!: () => void;
    const delayedRefresh = new Promise<void>(resolve => { releaseRefresh = resolve; });
    try {
      await page.route('**/fleet/*/**logs', async route => {
        const path = new URL(route.request().url()).pathname;
        calls.push(path);
        if (calls.length === 3) await delayedRefresh;
        const output = path.endsWith('/openai-tunnel/logs') ? 'Retained supervisor diagnostic' : 'Local process diagnostic';
        await route.fulfill({ json: { output } });
      });
      await page.goto(`${local.baseUrl}/app/fleet`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Logs', exact: true }).click();
      const modal = page.getByRole('dialog', { name: `Logs — ${instance.id}` });
      const source = modal.getByRole('combobox', { name: 'Log source' });
      await source.waitFor({ timeout: 3000 });
      await modal.getByText('Local process diagnostic', { exact: true }).waitFor();
      await source.selectOption({ label: 'OpenAI tunnel supervisor' });
      await modal.getByText('Retained supervisor diagnostic', { exact: true }).waitFor();
      await modal.getByRole('button', { name: 'Refresh' }).click();
      await vi.waitFor(() => expect(calls).toHaveLength(3));
      await source.selectOption({ label: 'Local Fleet process' });
      await modal.getByText('Local process diagnostic', { exact: true }).waitFor();
      const refreshFinished = page.waitForEvent('requestfinished', request =>
        new URL(request.url()).pathname.endsWith('/openai-tunnel/logs'));
      releaseRefresh();
      await refreshFinished;
      expect(await modal.locator('pre').textContent()).toBe('Local process diagnostic');
      expect(calls).toEqual(['logs', 'openai-tunnel/logs', 'openai-tunnel/logs', 'logs']
        .map(path => `/fleet/${instance.id}/${path}`));
    } finally {
      releaseRefresh();
      await context.close();
      local.server.closeAllConnections();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

  it('shows retry and disables startup while a Fleet OpenAI supervisor stop is unverified', { timeout: 30_000 }, async () => {
    const local = await startHarness();
    let alive = true;
    const fleet = new FleetManager(local.root, {
      mainJs: fileURLToPath(import.meta.url),
      spawn: () => ({ sessionId: 'openai-fixture-session', pid: 912345 }),
      isAlive: () => alive,
      stopSession: () => {},
    });
    Object.assign(local.container, { fleet });
    const instance = fleet.create({ projectPath: local.root }).instance;
    fleet.startOpenAiTunnel(instance.id, { tunnelId: 'tunnel_' + '1'.repeat(32), apiKey: 'fixture-key' });
    const context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    try {
      await page.goto(`${local.baseUrl}/app/fleet`, { waitUntil: 'networkidle' });
      const initialStop = page.getByRole('button', { name: 'Stop OpenAI', exact: true });
      await initialStop.waitFor();
      const startLocal = page.getByRole('button', { name: 'Start local', exact: true });
      expect(await startLocal.isDisabled()).toBe(true);
      const stopResponse = () => page.waitForResponse(r => new URL(r.url()).pathname === `/fleet/${instance.id}/openai-tunnel/stop`);
      const pending = stopResponse();
      await initialStop.click();
      expect((await pending).status()).toBe(200);
      await page.getByText(`OpenAI tunnel stop requested for ${instance.id}; supervisor termination unverified. Retry stop to verify.`, { exact: true }).waitFor();
      const retry = page.getByRole('button', { name: 'Retry Stop OpenAI', exact: true });
      await retry.waitFor();
      expect(await retry.isEnabled()).toBe(true);
      expect(await startLocal.isDisabled()).toBe(true);
      expect(await page.getByRole('button', { name: 'OpenAI Tunnel', exact: true }).count()).toBe(0);
      expect(await page.getByText(`OpenAI tunnel stopped for ${instance.id}`, { exact: true }).count()).toBe(0);

      alive = false;
      const settled = stopResponse();
      await retry.click();
      expect((await settled).status()).toBe(200);
      await page.getByText(`OpenAI tunnel stopped for ${instance.id}`, { exact: true }).waitFor();
      await page.getByRole('button', { name: 'OpenAI Tunnel', exact: true }).waitFor();
      expect(await startLocal.isEnabled()).toBe(true);
      expect(fleet.get(instance.id).openAiTunnel?.state).toBe('stopped');
    } finally {
      await context.close();
      local.server.closeAllConnections();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

  it('requires confirmation before deleting all Fleet instances from the signed Dashboard', { timeout: 30_000 }, async () => {
    const local = await startHarness(false, { token: 'bulk-deletion-visual-token', requireAuth: true });
    const project = join(local.root, 'bulk-delete-project');
    mkdirSync(project);
    const marker = join(project, 'keep.txt');
    writeFileSync(marker, 'keep');
    const [firstPort, secondPort] = await stoppedFleetPorts();
    local.container.fleet.create({ projectPath: project, port: firstPort });
    local.container.fleet.create({ projectPath: local.root, port: secondPort });
    const context = await browser.newContext({ viewport: { width: 390, height: 700 } });
    const page = await context.newPage();
    try {
      await page.goto(`${local.baseUrl}/app/fleet?token=bulk-deletion-visual-token`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Delete all Fleets', exact: true }).click();
      const modal = page.getByRole('dialog', { name: 'Delete all Fleets' });
      expect(await modal.getByRole('button', { name: 'Confirm delete all' }).isDisabled()).toBe(true);
      expect(local.container.fleet.list()).toHaveLength(2);
      await modal.getByRole('textbox', { name: 'Fleet deletion confirmation' }).fill('DELETE ALL FLEETS');
      const response = page.waitForResponse(r => new URL(r.url()).pathname === '/fleet/delete-all');
      await modal.getByRole('button', { name: 'Confirm delete all' }).click();
      expect((await response).status()).toBe(200);
      await page.getByText('Nothing provisioned yet').waitFor();
      expect(local.container.fleet.list()).toEqual([]);
      expect(existsSync(marker)).toBe(true);
    } finally {
      await context.close();
      local.server.closeAllConnections();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

  it('retries only explicitly selected failed Fleet deletions after a real partial failure', { timeout: 30_000 }, async () => {
    const token = 'local-test-' + 'p'.repeat(40);
    const local = await startHarness(false, { token, requireAuth: true });
    const busyA = createServer();
    const busyB = createServer();
    const context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    const close = (listener: NetServer) => listener.listening
      ? new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
      : Promise.resolve();
    try {
      const ports = await withLoopbackListener(first => withLoopbackListener(second =>
        withLoopbackListener(async third => [first, second, third] as const)));
      const create = (name: string, port?: number) => {
        const project = join(local.root, name);
        mkdirSync(project);
        writeFileSync(join(project, 'keep.txt'), 'keep ' + name);
        return local.container.fleet.create({ projectPath: project, port }).instance;
      };
      const first = create('delete-first', ports[0]);
      const retry = create('retry-selected', ports[1]);
      const unselected = create('retry-unselected', ports[2]);
      const bind = async (listener: NetServer, port: number) => {
        listener.listen({ host: '127.0.0.1', port, exclusive: true });
        await once(listener, 'listening');
      };
      await bind(busyA, retry.port);
      await bind(busyB, unselected.port);
      await page.goto(`${local.baseUrl}/app/fleet?token=${token}`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Delete all Fleets', exact: true }).click();
      const bulk = page.getByRole('dialog', { name: 'Delete all Fleets' });
      await bulk.getByRole('textbox', { name: 'Fleet deletion confirmation' }).fill('DELETE ALL FLEETS');
      await bulk.getByRole('button', { name: 'Confirm delete all' }).click();
      const retryButton = page.getByRole('button', { name: 'Retry failed deletions' });
      await retryButton.waitFor();
      expect(local.container.fleet.list().map(item => item.id)).not.toContain(first.id);
      expect(local.container.fleet.list().map(item => item.id)).toEqual([retry.id, unselected.id]);

      await close(busyA); // Resolve only the selected Fleet's legitimate refusal.
      const newer = create('created-after-confirmation');
      const sends: string[] = [];
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (request.method() === 'POST' && path.startsWith('/fleet/')) sends.push(path);
      });
      await retryButton.click();
      const modal = page.getByRole('dialog', { name: 'Retry failed deletions' });
      const selected = modal.getByRole('checkbox', { name: new RegExp(retry.id) });
      const confirm = modal.getByRole('button', { name: 'Confirm retry' });
      const phrase = modal.getByRole('textbox', { name: 'Fleet deletion confirmation' });
      expect(await modal.getByRole('checkbox').count()).toBe(2);
      expect(await selected.isChecked()).toBe(false);
      await phrase.fill('DELETE FAILED FLEETS');
      expect(await confirm.isDisabled()).toBe(true); // Phrase without selection is not permission.
      await selected.check();
      expect(await phrase.inputValue()).toBe('');
      expect(await confirm.isDisabled()).toBe(true); // Selection changed; reconfirm.
      await phrase.fill('DELETE FAILED FLEETS');
      await confirm.click();
      await modal.waitFor({ state: 'hidden' });
      expect(sends).toEqual([`/fleet/${retry.id}/delete`]);
      expect(local.container.fleet.list().map(item => item.id)).toEqual([unselected.id, newer.id]);
      expect(busyB.listening).toBe(true);
      for (const item of [first, retry, unselected, newer]) {
        expect(existsSync(join(item.projectPath, 'keep.txt'))).toBe(true);
      }
    } finally {
      await Promise.all([close(busyA), close(busyB)]);
      await context.close();
      local.server.closeAllConnections();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

  it('keeps the advanced AI access modal inside a short mobile viewport with scrollable actions', { timeout: 30_000 }, async () => {
    const local = await startHarness();
    // Exercise a long instance path independently of the machine's temporary directory.
    const project = join(local.root, 'modal-project-' + 'w'.repeat(32));
    mkdirSync(project);
    local.container.fleet.create({ projectPath: project, authMode: 'api-key' });
    const context = await browser.newContext({
      viewport: { width: 390, height: 560 }, deviceScaleFactor: 1, isMobile: true,
    });
    const page = await context.newPage();
    try {
      await page.route('**/operator/ssh-session/status', route => route.fulfill({
        status: 200, contentType: 'application/json', body: '{"verified":false}',
      }));
      await page.goto(`${local.baseUrl}/app/fleet?token=local-preview-token`, { waitUntil: 'networkidle' });
      const configure = page.getByRole('button', { name: 'Configure', exact: true }).first();
      expect(await configure.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(MOBILE.width);
      await configure.click();
      const modal = page.getByRole('dialog', { name: 'AI access to this computer' });
      await modal.getByRole('button', { name: 'Advanced settings', exact: true }).click();
      const dimensions = await modal.evaluate(element => {
        const rect = element.getBoundingClientRect();
        const body = element.querySelector('[data-modal-scroll-content]') as HTMLElement | null;
        return {
          top: rect.top, bottom: rect.bottom, viewport: window.innerHeight,
          pageWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
          scrollHeight: body?.scrollHeight ?? 0, clientHeight: body?.clientHeight ?? 0,
        };
      });
      expect(dimensions.pageWidth).toBeLessThanOrEqual(dimensions.clientWidth);
      expect(dimensions.top).toBeGreaterThanOrEqual(0);
      expect(dimensions.bottom).toBeLessThanOrEqual(dimensions.viewport);
      expect(dimensions.scrollHeight).toBeGreaterThan(dimensions.clientHeight);
      await modal.locator('[data-modal-scroll-content]').evaluate(element => {
        element.scrollTop = element.scrollHeight;
      });
      expect(await modal.getByRole('button', { name: 'Save advanced settings' }).isVisible()).toBe(true);
      // Close must remain accessible even while the long content scrolls.
      await modal.getByRole('button', { name: 'Close dialog' }).click();
      expect(await modal.count()).toBe(0);
    } finally {
      await context.close();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

  it('rejects one-click host enrollment in Fleet Configure without an OS-verified owner session', { timeout: 30_000 }, async () => {
    const local = await startHarness();
    const page = await desktop.newPage();
    const project = join(local.root, 'fleet-project');
    mkdirSync(project);
    const { instance } = local.container.fleet.create({ projectPath: project, authMode: 'api-key' });
    let statusReads = 0;
    let privilegedWrites = 0;
    let legacyWrites = 0;
    try {
      // This ordinary browser has NO OS-owner session. Model an explicit
      // unverified status response rather than issuing a fake bootstrap grant.
      await page.route('**/operator/ssh-session/status', async route => {
        statusReads++;
        await route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ verified: false }),
        });
      });
      await page.route('**/fleet/*/one-click-trusted-host', async route => {
        if (route.request().method() !== 'GET') {
          privilegedWrites++;
          return route.fulfill({ status: 403, body: '{"error":"VERIFIED_OWNER_SESSION_REQUIRED"}' });
        }
        return route.continue();
      });
      await page.route(/\/fleet\/[^/]+\/(profile-intents|preset|policy|terminal)$/, async route => {
        if (route.request().method() !== 'GET') legacyWrites++;
        await route.fulfill({ status: 403, body: 'legacy host authorization route must not run' });
      });
      await page.goto(`${local.baseUrl}/app/fleet?token=local-preview-token`, { waitUntil: 'networkidle' });
      // Quickstart is prominent; manual sandbox settings stay collapsed.
      await page.getByRole('button', { name: 'Change folder' }).click();
      await page.getByRole('textbox', { name: 'Folder path to provision' }).fill(project);
      await page.getByRole('button', { name: 'Use selected folder' }).click();
      const quickStartCta = page.getByRole('button', {
        name: 'Secure Dashboard access required', exact: true,
      });
      await quickStartCta.waitFor({ state: 'visible', timeout: 6_000 });
      expect(await quickStartCta.isEnabled()).toBe(true);
      expect(await page.getByText('Advanced: manual Fleet setup', { exact: false }).isVisible()).toBe(true);
      expect(await page.getByRole('button', { name: 'Provision manually' }).isVisible()).toBe(false);
      // An ordinary localhost/forwarded browser can initiate a verified owner
      // handoff without gaining authority or invoking any privileged mutation.
      const verifyCta = page.getByRole('button', {
        name: 'Set up owner access to enable AI', exact: true,
      });
      await verifyCta.waitFor({ state: 'visible', timeout: 6_000 });
      expect(await verifyCta.isEnabled()).toBe(false);
      await page.getByRole('button', { name: 'Configure', exact: true }).first().click();
      const modal = page.getByRole('dialog');
      await modal.getByText('Allow AI to work on this computer').waitFor({ timeout: 6_000 });
      // No profile-intent CLI flow should ever be surfaced as a prerequisite.
      expect(await modal.getByText(/folderforge operator trusted-host approve/).count()).toBe(0);
      // Unauthenticated browser must offer an owner setup path, not a host mutation.
      expect(await modal.getByRole('button', { name: 'Allow AI access', exact: true }).count()).toBe(0);
      const verifyInModal = modal.getByRole('button', {
        name: 'Set up Dashboard owner access', exact: true,
      });
      await verifyInModal.waitFor({ state: 'visible', timeout: 6_000 });
      expect(await verifyInModal.isEnabled()).toBe(false);

      // Advanced trusted-host changes also require an authenticated owner.
      await modal.getByRole('button', { name: 'Advanced settings', exact: true }).click();
      await modal.getByRole('combobox', { name: 'Terminal execution' }).selectOption('trusted-host');
      const verifyAdvanced = modal.getByRole('button', {
        name: 'Set up Dashboard owner access to save', exact: true,
      });
      await verifyAdvanced.waitFor({ state: 'visible', timeout: 6_000 });
      expect(await verifyAdvanced.isEnabled()).toBe(false);

      // Polling may repeat owner status reads, but no privileged/legacy mutation occurs.
      expect(statusReads).toBeGreaterThanOrEqual(1);
      expect(privilegedWrites).toBe(0);
      expect(legacyWrites).toBe(0);
      expect(local.container.fleet.get(instance.id)).toMatchObject({
        authMode: 'api-key',
        terminalExecution: 'sandbox-required',
      });
    } finally {
      await page.close();
      // The owner-capability GET may have an in-flight keepalive connection.
      // Drain it so an assertion failure isn't obscured by an outer 30s timeout.
      local.server.closeAllConnections();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

  it('labels an unavailable task worktree without exposing discard action', { timeout: 30_000 }, async () => {
    const gitHarness = await startHarness(true);
    const page = await desktop.newPage();
    try {
      const isolation = gitHarness.container.isolation.create('visual-missing-health');
      execFileSync('git', ['worktree', 'remove', '--force', isolation.worktreeRoot], { cwd: gitHarness.root });
      await page.goto(`${gitHarness.baseUrl}/app/`, { waitUntil: 'networkidle' });
      await page.getByText('Health: Worktree missing').waitFor({ state: 'visible' });
      expect(await page.getByRole('button', { name: /Discard/ }).count()).toBe(0);
      expect(await page.getByText(isolation.taskId).count()).toBeGreaterThan(0);
    } finally {
      await page.close();
      await new Promise<void>((resolve) => gitHarness.server.close(() => resolve()));
      rmSync(gitHarness.root, { recursive: true, force: true });
    }
  });

  it('rejects stale discard confirmation without erasing task metadata or branch', { timeout: 30_000 }, async () => {
    const gitHarness = await startHarness(true);
    const page = await desktop.newPage();
    try {
      const isolation = gitHarness.container.isolation.create('visual-confirm-race');
      const statePath = join(gitHarness.root, '.git', 'folderforge', 'isolations.json');
      const before = readFileSync(statePath);
      await page.goto(`${gitHarness.baseUrl}/app/`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Discard…' }).click();
      await page.getByRole('button', { name: 'Confirm discard' }).waitFor({ state: 'visible' });
      execFileSync('git', ['worktree', 'remove', '--force', isolation.worktreeRoot], { cwd: gitHarness.root });
      await page.getByRole('button', { name: 'Confirm discard' }).click();
      await page.getByText(/ISOLATION_WORKTREE_MISSING/).waitFor({ state: 'visible' });
      expect(readFileSync(statePath)).toEqual(before);
      expect(execFileSync('git', ['show-ref', '--verify', `refs/heads/${isolation.branch}`], { cwd: gitHarness.root, encoding: 'utf8' })).toContain(isolation.branch);
    } finally {
      await page.close();
      await new Promise<void>((resolve) => gitHarness.server.close(() => resolve()));
      rmSync(gitHarness.root, { recursive: true, force: true });
    }
  });
  it('creates the default Full/danger Fleet from the manual Create action with Dashboard owner access', { timeout: 30_000 }, async () => {
    const token = 'test-default-owner-' + 'f'.repeat(40);
    const local = await startHarness(false, { token, requireAuth: true });
    const context = await browser.newContext({ viewport: DESKTOP, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const project = join(local.root, 'default-full-access-project');
    mkdirSync(project);
    // The visual job builds the SPA but intentionally does not build dist/main.js.
    // Stub only the process-start boundary; the owner grant and Fleet profile stay real.
    vi.spyOn(local.container.fleet, 'start').mockImplementation(id =>
      local.container.fleet.get(id),
    );
    try {
      await page.goto(`${local.baseUrl}/app/?token=${encodeURIComponent(token)}`, { waitUntil: 'networkidle' });
      await page.getByRole('link', { name: 'Fleet', exact: true }).click();
      await page.getByText('AI workspace', { exact: true }).waitFor({ state: 'visible' });
      const quickStart = page.getByRole('button', { name: 'Create & Start AI Fleet', exact: true });
      await quickStart.waitFor({ state: 'visible' });
      expect(await quickStart.isEnabled()).toBe(true);
      await page.getByRole('button', { name: 'Change folder' }).click();
      await page.getByRole('textbox', { name: 'Folder path to provision' }).fill(project);
      await page.getByRole('button', { name: 'Use selected folder' }).click();

      const advanced = page.locator('details').filter({ hasText: 'Advanced: manual Fleet setup' });
      await advanced.locator('summary').click();
      expect(await page.getByRole('combobox', { name: 'Tool preset' }).inputValue()).toBe('full');
      expect(await page.getByRole('combobox', { name: 'Policy mode' }).inputValue()).toBe('danger');

      const provision = page.getByRole('button', { name: 'Provision manually', exact: true });
      const created = page.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === 'POST' &&
          (url.pathname === '/fleet' || url.pathname === '/fleet/quickstart');
      });
      await provision.click();
      const response = await created;
      expect(new URL(response.url()).pathname).toBe('/fleet/quickstart');
      expect(response.status()).toBe(201);
      const payload = await response.json() as {
        data?: { activation?: { status?: string } };
      };
      expect(payload.data?.activation?.status, JSON.stringify(payload)).toBe('start_requested');
      await page.getByText('Full AI Fleet created and startup requested. Check health before use.').waitFor();

      const instance = local.container.fleet.list().find(item => item.projectPath === project);
      expect(instance).toMatchObject({
        projectPath: project,
        toolsPreset: 'full',
        policyMode: 'danger',
        terminalExecution: 'trusted-host',
        authMode: 'token',
        state: 'stopped',
      });
      expect(local.container.trustedHostConsentService()?.status(instance!.id).status).toBe('approved');
    } finally {
      await context.close();
      local.server.closeAllConnections();
      await new Promise<void>(resolve => local.server.close(() => resolve()));
      rmSync(local.root, { recursive: true, force: true });
    }
  });

});
