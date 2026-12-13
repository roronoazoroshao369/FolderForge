// Real signed Dashboard against a persisted v1 Fleet, not an intercepted API.
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright-core';
import { startDashboard } from '../../src/dashboard/server.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';
import { stoppedFleetPorts } from '../fixtures/fleet-ports.js';
import { withLegacyFleetRuntime } from '../fixtures/fleet-legacy-runtime.js';
import { resolveChromiumExecutable } from './lib/chromium-executable.js';

const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(userInfo().homedir, '.cache', 'ms-playwright');
const { chromium } = await import('playwright-core');
const required = process.env.FF_VISUAL_REQUIRE_BROWSER === '1' ||
  process.env.FF_VISUAL_SNAPSHOTS === '1' || process.env.FF_VISUAL_UPDATE === '1';
const executablePath = resolveChromiumExecutable(cache, () => chromium.executablePath(), required);
if (required && !executablePath) throw new Error('VISUAL_BROWSER_REQUIRED: Pinned Chromium unavailable.');

async function withDashboard<T>(
  browser: Browser, root: string, use: (page: Page, container: Container) => Promise<T>,
  fixtureEpoch?: { host: string; boot: string },
): Promise<T> {
  const config = defaultConfig(root);
  config.policy.defaultMode = 'dev';
  const container = new Container(config);
  if (fixtureEpoch) {
    Object.assign(container, {
      fleet: new FleetManager(root, {
        runtimeEpoch: () => fixtureEpoch,
        // Only the isolated simulator supplies this explicit trust input.
        runtimeProofProtected: () => true,
      }),
    });
  }
  const dashboardCredential = 'local-synthetic-legacy-fleet';
  const server = startDashboard(container, buildRegistry(container), {
    host: '127.0.0.1', port: 0, token: dashboardCredential, requireAuth: true,
  });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    if (!server.listening) await once(server, 'listening');
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    const page = await context.newPage();
    const url = new URL('/app/fleet', origin);
    url.searchParams.set('token', dashboardCredential);
    await page.goto(url.href, { waitUntil: 'networkidle' });
    return await use(page, container);
  } finally {
    await context.close();
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }
}

async function deleteThroughDashboard(page: Page, id: string, bulk: boolean) {
  const title = bulk ? 'Delete all Fleets' : 'Delete Fleet';
  await page.getByRole('button', { name: bulk ? title : `Delete Fleet ${id}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: title });
  const confirm = dialog.getByRole('button', { name: bulk ? 'Confirm delete all' : 'Confirm delete Fleet', exact: true });
  expect(await confirm.isDisabled()).toBe(true);
  await dialog.getByRole('textbox', { name: 'Fleet deletion confirmation' }).fill(bulk ? 'DELETE ALL FLEETS' : 'DELETE FLEET');
  const response = page.waitForResponse(r => r.request().method() === 'POST'
    && new URL(r.url()).pathname === (bulk ? '/fleet/delete-all' : `/fleet/${id}/delete`));
  await confirm.click();
  const result = await response;
  expect(result.status()).toBe(200);
  await dialog.waitFor({ state: 'detached' });
  return await result.json() as { ok: boolean; deleted: string[]; remaining: string[]; failed: Array<{ id: string; error: string }> };
}

async function recoverThroughDashboard(page: Page, id: string, port: number) {
  const label = 'Recover Fleet runtime';
  await page.getByRole('button', { name: label + ' ' + id, exact: true }).click({ timeout: 5_000 });
  const dialog = page.getByRole('dialog', { name: label, exact: true });
  const response = page.waitForResponse(r => r.request().method() === 'POST'
    && new URL(r.url()).pathname === `/fleet/${id}/recover`);
  await dialog.getByRole('button', { name: 'Confirm recovery', exact: true }).click();
  const result = await response;
  expect(result.request().postDataJSON()).toEqual({ expectedPort: port });
  return result;
}

describe.skipIf(!executablePath)('legacy Fleet runtime browser recovery', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: executablePath!, headless: true });
  }, 45_000);
  afterAll(async () => { await browser?.close(); });

  it('retains persisted failed/stopped Fleet when no teardown evidence has been established', { timeout: 45_000 }, async () => {
    await withLegacyFleetRuntime(async fixture => {
      const marker = join(fixture.project, 'keep.txt');
      writeFileSync(marker, 'keep legacy workspace');
      const config = readFileSync(fixture.configPath, 'utf8');
      const key = readFileSync(fixture.tunnelKeyPath, 'utf8');
      await withDashboard(browser, fixture.root, async (page, container) => {
        const { id, port } = fixture;
        expect(container.fleet.get(id)).toMatchObject({ port, state: 'failed', openAiTunnel: { state: 'stopped' } });
        await page.getByText(`http://127.0.0.1:${port}/mcp`, { exact: true }).waitFor();
        const edit = page.getByRole('button', { name: 'Edit MCP port', exact: true });
        await edit.waitFor();
        expect(await edit.isDisabled()).toBe(true);
        for (const bulk of [false, true]) {
          const retained = await deleteThroughDashboard(page, id, bulk);
          expect(retained).toMatchObject({
            ok: false, deleted: [], remaining: [id],
            failed: [{ id, error: expect.stringMatching(/OpenAI tunnel teardown is not verified/i) }],
          });
          await fixture.assertForeignAlive();
        }
        expect(readFileSync(marker, 'utf8')).toBe('keep legacy workspace');
        expect(readFileSync(fixture.configPath, 'utf8')).toBe(config);
        expect(readFileSync(fixture.tunnelKeyPath, 'utf8')).toBe(key);
        // Native boot evidence, if supported, may register an initial witness,
        // never turn an unverified legacy record into a clean runtime.
        const recover = await recoverThroughDashboard(page, id, port);
        expect(recover.status()).toBe(409);
        expect(await recover.json()).toMatchObject({ error: expect.stringMatching(
          /^FLEET_RUNTIME_(BOOT_WITNESS_RECORDED|TEARDOWN_UNVERIFIED)$/,
        ) });
        expect(container.fleet.get(id)).toMatchObject({ state: 'failed', port });
        expect(await edit.isDisabled()).toBe(true);
        await fixture.assertForeignAlive();
      });
    });
  });
  it.each([false, true])('reconciles a persisted v1 Fleet after a simulated new boot and permits deletion (bulk=%s)',
    { timeout: 60_000 }, async bulk => {
      await withLegacyFleetRuntime(async fixture => {
        const { id, port, root } = fixture;
        const marker = join(fixture.project, 'keep.txt');
        writeFileSync(marker, 'keep legacy workspace');
        const yamlBefore = readFileSync(fixture.configPath, 'utf8');
        const tunnelKeyBefore = readFileSync(fixture.tunnelKeyPath, 'utf8');
        const observedHost = 'a'.repeat(64);
        const observedBoot = 'b'.repeat(64);

        // Only the kernel epoch input is simulated. Dashboard, recovery
        // transaction, reread of v1 inventory, disk writes and TCP are real.
        await withDashboard(browser, root, async (page, container) => {
          const recorded = await recoverThroughDashboard(page, id, port);
          expect(recorded.status()).toBe(409);
          expect(await recorded.json()).toMatchObject({ error: 'FLEET_RUNTIME_BOOT_WITNESS_RECORDED' });
          expect(container.fleet.get(id)).toMatchObject({ state: 'failed', port });
          await fixture.assertForeignAlive();
        }, { host: observedHost, boot: observedBoot });

        // Restarting the Dashboard alone in the same boot must not unlock.
        await withDashboard(browser, root, async (page, container) => {
          const sameBoot = await recoverThroughDashboard(page, id, port);
          expect(sameBoot.status()).toBe(409);
          expect(container.fleet.get(id)).toMatchObject({ state: 'failed', port });
          expect(await page.getByRole('button', { name: 'Edit MCP port', exact: true }).isDisabled()).toBe(true);
        }, { host: observedHost, boot: observedBoot });

        await withDashboard(browser, root, async (page, container) => {
          const recovered = await recoverThroughDashboard(page, id, port);
          expect(recovered.status()).toBe(200);
          const receipt = await recovered.json() as { data: { openAiTunnel?: Record<string, unknown> } };
          expect(receipt).toMatchObject({ data: { id, port, state: 'stopped', runtimeRecovered: true } });
          expect(receipt.data.openAiTunnel).not.toHaveProperty('apiKey');
          expect(receipt.data.openAiTunnel).not.toHaveProperty('apiKeyFile');
          const saved = container.fleet.get(id);
          expect(saved).toMatchObject({
            id, projectPath: fixture.project, port, state: 'stopped',
            tokenSha256: fixture.instance.tokenSha256,
            openAiTunnel: { tunnelId: fixture.instance.openAiTunnel!.tunnelId, state: 'stopped' },
          });
          expect(readFileSync(fixture.configPath, 'utf8')).toBe(yamlBefore);
          expect(readFileSync(fixture.tunnelKeyPath, 'utf8')).toBe(tunnelKeyBefore);
          await fixture.assertForeignAlive();

          if (!bulk) {
            const [newPort] = await stoppedFleetPorts();
            const edit = page.getByRole('button', { name: 'Edit MCP port', exact: true });
            await edit.click();
            const dialog = page.getByRole('dialog', { name: 'Edit MCP port', exact: true });
            await dialog.getByRole('textbox', { name: 'New MCP port' }).fill(String(newPort));
            const response = page.waitForResponse(r => r.request().method() === 'POST'
              && new URL(r.url()).pathname === `/fleet/${id}/port`);
            await dialog.getByRole('button', { name: 'Save MCP port' }).click();
            expect((await response).status()).toBe(200);
            await page.getByText(`http://127.0.0.1:${newPort}/mcp`, { exact: true }).waitFor();
            await page.reload({ waitUntil: 'networkidle' });
            await page.getByText(`http://127.0.0.1:${newPort}/mcp`, { exact: true }).waitFor();
            expect(new FleetManager(root).get(id)).toMatchObject({
              port: newPort, tokenSha256: fixture.instance.tokenSha256,
              openAiTunnel: { tunnelId: fixture.instance.openAiTunnel!.tunnelId },
            });
            expect(readFileSync(fixture.tunnelKeyPath, 'utf8')).toBe(tunnelKeyBefore);
          }
          // Bulk case exercises deletion directly on the occupied OLD port.
          const deleted = await deleteThroughDashboard(page, id, bulk);
          expect(deleted).toEqual({ ok: true, deleted: [id], failed: [], remaining: [] });
          await page.getByText('Nothing provisioned yet', { exact: true }).waitFor();
          await fixture.assertForeignAlive();
          expect(readFileSync(marker, 'utf8')).toBe('keep legacy workspace');
        }, { host: observedHost, boot: 'c'.repeat(64) });
      });
    });
});
