import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { Container } from '../../src/runtime/container.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { startDashboard } from '../../src/dashboard/server.js';
import { buildRegistry } from '../../src/tools/index.js';

describe('Dashboard retirement of artificial quota management', () => {
  const items: Array<{ root: string; server?: Server }> = [];
  afterEach(async () => {
    for (const { root, server } of items.splice(0)) {
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  async function start(root: string, token: string, item: { root: string; server?: Server }) {
    const container = new Container(defaultConfig(root));
    const server = startDashboard(container, buildRegistry(container), {
      host: '127.0.0.1', port: 0, token, requireAuth: true,
    });
    item.server = server;
    if (!server.listening) await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base, container };
  }

  it('does not expose or mutate retired quota settings, even for a signed owner', async () => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-config-api-'));
    const item = { root };
    items.push(item);
    const token = 'test-only-secret-token';
    const { base } = await start(root, token, item);
    const bearer = { authorization: `Bearer ${token}` };
    const owner = { ...bearer, origin: base, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
    const legacy = {
      scope: 'parent', key: 'rateLimit.overrides.shell_exec', expectedRevision: 'initial',
      value: { dailyQuota: 100, maxCalls: 5, windowMs: 5000 },
    };
    for (const route of ['/operator/config', '/operator/config/quota']) {
      expect((await fetch(base + route)).status).toBe(401);
      const response = await fetch(base + route, { headers: bearer });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: 'not_found' });
    }
    for (const route of ['/operator/config/validate', '/operator/config/apply']) {
      const response = await fetch(base + route, {
        method: 'POST', headers: owner, body: JSON.stringify(legacy),
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: 'not_found' });
    }
  });

  it('starts the Dashboard without reading, rewriting or deleting legacy quota records', async () => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-retired-settings-'));
    const item = { root };
    items.push(item);
    const dir = join(root, '.folderforge');
    mkdirSync(dir, { mode: 0o700 });
    const legacyPath = join(dir, 'rate-limit-settings.json');
    const lockPath = legacyPath + '.lock';
    // Old quota state may be corrupt or interrupted; it is no longer an
    // authority source, and the migration must leave the user's bytes intact.
    const legacy = 'old quota file, not parseable JSON';
    const oldLock = 'old interrupted operation';
    writeFileSync(legacyPath, legacy, { mode: 0o600 });
    writeFileSync(lockPath, oldLock, { mode: 0o600 });
    const token = 'legacy-fixture-owner';
    const { base } = await start(root, token, item);
    const response = await fetch(base + '/runtime/settings', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      terminal: { sandbox: { mode: 'process', requireInDanger: true } },
    });
    expect(readFileSync(legacyPath, 'utf8')).toBe(legacy);
    expect(readFileSync(lockPath, 'utf8')).toBe(oldLock);
  });
});
