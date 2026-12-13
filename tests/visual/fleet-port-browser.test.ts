// Drive the signed Fleet dashboard against a real disposable local server.
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright-core';
import { startDashboard } from '../../src/dashboard/server.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { stoppedFleetPorts } from '../fixtures/fleet-ports.js';
import { resolveChromiumExecutable } from './lib/chromium-executable.js';

const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(userInfo().homedir, '.cache', 'ms-playwright');
const { chromium } = await import('playwright-core');
const required = process.env.FF_VISUAL_REQUIRE_BROWSER === '1' ||
  process.env.FF_VISUAL_SNAPSHOTS === '1' || process.env.FF_VISUAL_UPDATE === '1';
const executablePath = resolveChromiumExecutable(cache, () => chromium.executablePath(), required);
if (required && !executablePath) throw new Error('VISUAL_BROWSER_REQUIRED: Pinned Chromium unavailable.');

function close(server: ReturnType<typeof createServer>): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

describe.skipIf(!executablePath)('Fleet MCP port browser behavior', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: executablePath!, headless: true });
  }, 45_000);
  afterAll(async () => { await browser?.close(); });

  it('offers automatic by default and never submits an invalid custom port', { timeout: 45_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'ff-fleet-port-ui-'));
    const config = defaultConfig(root);
    config.policy.defaultMode = 'dev';
    const container = new Container(config);
    const fixtureBearer = 'test-signed-dashboard-fleet-port';
    const server = startDashboard(container, buildRegistry(container), {
      host: '127.0.0.1', port: 0, token: fixtureBearer, requireAuth: true,
    });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
      if (!server.listening) await once(server, 'listening');
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await context.route('**/*', route => new URL(route.request().url()).origin === base
        ? route.continue() : route.abort());
      const page = await context.newPage();
      let provisioningRequests = 0;
      page.on('request', req => {
        if (req.method() === 'POST' && ['/fleet', '/fleet/quickstart'].includes(new URL(req.url()).pathname)) {
          provisioningRequests++;
        }
      });
      await page.goto(`${base}/app/fleet?token=${fixtureBearer}`, { waitUntil: 'networkidle' });
      const select = page.getByRole('combobox', { name: 'MCP port assignment' });
      await select.waitFor({ state: 'visible', timeout: 6000 });
      expect(await select.inputValue()).toBe('automatic');
      await select.selectOption('custom');
      const custom = page.getByRole('textbox', { name: 'Custom MCP port' });
      for (const bad of ['1023', '65536', '1024.5', '1e4']) {
        await custom.fill(bad);
        await page.getByText('Enter a whole number from 1024 to 65535.').waitFor();
        expect(await page.getByRole('button', { name: 'Check availability' }).isDisabled()).toBe(true);
        expect(await page.getByRole('button', { name: 'Create & Start AI Fleet' }).isDisabled()).toBe(true);
      }
      await select.selectOption('automatic');
      expect(await custom.count()).toBe(0);
      expect(await page.getByRole('button', { name: 'Create & Start AI Fleet' }).isEnabled()).toBe(true);
      expect(provisioningRequests).toBe(0);
    } finally {
      await context.close();
      if (server.listening) await close(server);
      if (existsSync(root)) rmSync(root, { recursive: true, force: true });
    }
  });

  it('validates, checks, suggests, creates, edits, and refreshes an explicit port', { timeout: 45_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'ff-fleet-port-ui-'));
    const project = join(root, 'project');
    mkdirSync(project);
    const config = defaultConfig(root);
    config.policy.defaultMode = 'dev';
    const container = new Container(config);
    const fixtureBearer = 'test-signed-dashboard-fleet-port';
    const server = startDashboard(container, buildRegistry(container), {
      host: '127.0.0.1', port: 0, token: fixtureBearer, requireAuth: true,
    });
    const dummy = createServer((_request, response) => response.end('unrelated listener intact'));
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
      if (!server.listening) await once(server, 'listening');
      dummy.listen({ host: '127.0.0.1', port: 0 });
      await once(dummy, 'listening');
      const occupied = (dummy.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await context.route('**/*', route => new URL(route.request().url()).origin === base
        ? route.continue() : route.abort());
      const page = await context.newPage();
      let provisioningRequests = 0;
      page.on('request', req => {
        if (req.method() === 'POST' && ['/fleet', '/fleet/quickstart'].includes(new URL(req.url()).pathname)) {
          provisioningRequests++;
        }
      });
      await page.goto(`${base}/app/fleet?token=${fixtureBearer}`, { waitUntil: 'networkidle' });
      const select = page.getByRole('combobox', { name: 'MCP port assignment' });
      await select.waitFor({ state: 'visible', timeout: 6000 });
      expect(await select.inputValue()).toBe('automatic');
      await select.selectOption('custom');
      const custom = page.getByRole('textbox', { name: 'Custom MCP port' });
      await custom.fill('1023');
      expect(await page.getByRole('button', { name: 'Check availability' }).isDisabled()).toBe(true);
      expect(await page.getByRole('button', { name: 'Create & Start AI Fleet' }).isDisabled()).toBe(true);
      expect(provisioningRequests).toBe(0);
      await custom.fill(String(occupied));
      await page.getByRole('button', { name: 'Check availability' }).click();
      await page.getByText(/is already in use|is not available/i).waitFor();
      await page.getByRole('button', { name: 'Suggest available port' }).click();
      await page.getByText(/suggested port/i).waitFor();
      const suggested = Number(await custom.inputValue());
      expect(suggested).toBeGreaterThanOrEqual(1024);
      expect(suggested).toBeLessThanOrEqual(65535);
      expect(suggested).not.toBe(occupied);
      // Avoid fighting parallel tests for the default suggestion range.
      const [selected, changed] = await stoppedFleetPorts();
      await custom.fill(String(selected));
      await page.getByText(/^Advanced: manual Fleet setup/).click();
      await page.getByRole('combobox', { name: 'Tool preset' }).selectOption('readonly');
      const createResponse = page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname === '/fleet');
      await page.getByRole('button', { name: 'Provision manually' }).click();
      const created = await createResponse;
      expect(created.status()).toBe(201);
      expect(created.request().postDataJSON()).toMatchObject({ port: selected });
      const instance = container.fleet.list()[0]!;
      expect(instance.port).toBe(selected);
      expect(instance.state).toBe('stopped');
      await page.getByRole('dialog', { name: `New bearer token for ${instance.id}` })
        .getByRole('button', { name: 'Done', exact: true }).click();

      const edit = page.getByRole('button', { name: 'Edit MCP port' });
      await edit.click();
      const modal = page.getByRole('dialog', { name: 'Edit MCP port' });
      const newPort = modal.getByRole('textbox', { name: 'New MCP port' });
      expect(await newPort.inputValue()).toBe(String(selected));
      await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
      expect(container.fleet.get(instance.id).port).toBe(selected);
      await edit.click();
      await newPort.fill(String(occupied));
      await modal.getByRole('button', { name: 'Check availability' }).click();
      await modal.getByText(/is already in use|is not available/i).waitFor();
      await modal.getByRole('button', { name: 'Suggest available port' }).click();
      await modal.getByText(/suggested port/i).waitFor();
      const editSuggestion = Number(await newPort.inputValue());
      expect(editSuggestion).not.toBe(selected);
      expect(editSuggestion).not.toBe(occupied);
      await newPort.fill(String(changed));
      await modal.getByRole('button', { name: 'Check availability' }).click();
      await modal.getByText(`Port ${changed} is available now. It is not reserved.`, { exact: true }).waitFor();
      const waitForSave = () => page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname === `/fleet/${instance.id}/port`);
      const save = modal.getByRole('button', { name: 'Save MCP port' });

      // Advisory availability is not a reservation. A different local owner
      // can bind after it succeeds, and an explicit edit must not substitute.
      const lateListener = createServer((_request, response) => response.end('later listener intact'));
      try {
        lateListener.listen({ host: '127.0.0.1', port: changed });
        await once(lateListener, 'listening');
        const conflictResponse = waitForSave();
        await save.click();
        expect((await conflictResponse).status()).toBe(409);
        await modal.getByRole('button', { name: 'Reload Fleet state' }).waitFor();
        expect(container.fleet.get(instance.id).port).toBe(selected);
        expect(await (await fetch(`http://127.0.0.1:${changed}`)).text()).toBe('later listener intact');
      } finally {
        if (lateListener.listening) await close(lateListener);
      }

      const reloaded = page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname === '/fleet/reload');
      await modal.getByRole('button', { name: 'Reload Fleet state' }).click();
      expect((await reloaded).status()).toBe(200);
      await modal.getByRole('button', { name: 'Reload Fleet state' }).waitFor({ state: 'detached' });
      expect(await newPort.inputValue()).toBe(String(selected));
      await newPort.fill(String(changed));
      const saveResponse = waitForSave();
      await save.click();
      const saved = await saveResponse;
      expect(saved.status()).toBe(200);
      expect(saved.request().postDataJSON()).toEqual({ port: changed, expectedPort: selected });
      await page.getByText(`http://127.0.0.1:${changed}/mcp`, { exact: true }).waitFor();
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByText(`http://127.0.0.1:${changed}/mcp`, { exact: true }).waitFor();
      expect(container.fleet.get(instance.id).port).toBe(changed);
      expect(await (await fetch(`http://127.0.0.1:${occupied}`)).text()).toBe('unrelated listener intact');
    } finally {
      await context.close();
      if (dummy.listening) await close(dummy);
      if (server.listening) await close(server);
      if (existsSync(root)) rmSync(root, { recursive: true, force: true });
    }
  });
});
