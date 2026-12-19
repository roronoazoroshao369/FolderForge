import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { startDashboard } from '../../src/dashboard/server.js';
import type { ToolPrincipal } from '../../src/core/types.js';

const cleanup: Array<{ root: string; server?: Server }> = [];
const token = 'inventory-discovery-test';
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
const owner: ToolPrincipal = { id: 'agent:owner', role: 'agent', projectId: 'project:one' };
const other: ToolPrincipal = { id: 'agent:other', role: 'agent', projectId: 'project:one' };
const definition = {
  name: 'Inventory fixture',
  roles: { reader: { allowedTools: ['file_read'] } },
  steps: [{ id: 'read', role: 'reader', tool: 'file_read', args: { path: 'README.md' } }],
};
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ff-inventory-discovery-'));
  const item: { root: string; server?: Server } = { root };
  cleanup.push(item);
  const config = defaultConfig(root);
  config.policy.defaultMode = 'danger';
  const container = new Container(config);
  const registry = buildRegistry(container);
  async function dashboard() {
    const server = startDashboard(container, registry, {
      host: '127.0.0.1', port: 0, token, requireAuth: true,
    });
    item.server = server;
    if (!server.listening) await once(server, 'listening');
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  }
  return { root, container, registry, dashboard };
}

afterEach(async () => {
  for (const item of cleanup.splice(0)) {
    if (item.server?.listening) await new Promise<void>((resolve, reject) =>
      item.server!.close(err => err ? reject(err) : resolve()));
    rmSync(item.root, { recursive: true, force: true });
  }
});

describe('authorized inventory can be fully enumerated beyond page sizes', () => {
  function seed(container: Container) {
    const ids = { workflow: new Set<string>(), verify: new Set<string>() };
    for (const principal of [...Array.from({ length: 205 }, () => owner), other]) {
      const workflow = container.workflows.create(definition, principal);
      const verification = container.verifications.create({
        principal, packageManager: 'npm', requested: ['test'], commands: {}, stopOnFailure: true,
      });
      if (principal === owner) {
        ids.workflow.add(workflow.id);
        ids.verify.add(verification.id);
      }
    }
    return ids;
  }

  it.each([
    ['workflow_list', {}, 'workflow'],
    ['project_verify', { action: 'list' }, 'verify'],
  ] as const)('pages all %s runs without leaking another principal', async (tool, args, key) => {
    const { container, registry } = setup();
    const expected = seed(container)[key];
    let offset: number | null = 0;
    const observed = new Set<string>();
    while (offset !== null) {
      const result: Awaited<ReturnType<typeof registry.callAgent>> = await registry.callAgent(tool, { ...args, limit: 200, offset }, { principal: owner });
      expect(result.ok, result.error).toBe(true);
      const page = result.data as { runs: Array<{ id: string }>; total: number; nextOffset: number | null };
      expect(page.total).toBe(205);
      for (const run of page.runs) {
        expect(observed.has(run.id)).toBe(false);
        observed.add(run.id);
      }
      if (page.nextOffset !== null) expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
    }
    expect(observed).toEqual(expected);
    const foreignPage = await registry.callAgent(tool, { ...args, limit: 200, offset: 200 }, { principal: other });
    expect(foreignPage).toMatchObject({ ok: true, data: { total: 1, runs: [], nextOffset: null } });
  });

  it('reports whole-inventory counts rather than latest-page counts', async () => {
    const { container, dashboard } = setup();
    seed(container);
    const base = await dashboard();
    const response = await fetch(base + '/mission-control', { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      summary: { tasks: 206, verificationRuns: 206, runningVerifications: 206 },
      taskPage: { total: 206, nextOffset: 100, count: 100, truncated: true },
      verificationPage: { total: 206, nextOffset: 100, count: 100, truncated: true },
    });
    const last = await fetch(base + '/mission-control?taskOffset=200&verificationOffset=200', { headers });
    expect(last.status).toBe(200);
    const finalPage = await last.json() as { tasks: unknown[]; verifications: unknown[] };
    expect(finalPage.tasks).toHaveLength(6);
    expect(finalPage.verifications).toHaveLength(6);
    expect(finalPage).toMatchObject({
      summary: { tasks: 206, verificationRuns: 206, runningVerifications: 206 },
      taskPage: { total: 206, nextOffset: null, count: 6, truncated: false },
      verificationPage: { total: 206, nextOffset: null, count: 6, truncated: false },
    });
    expect((await fetch(base + '/mission-control?taskOffset=-1', { headers })).status).toBe(400);
  });

  it('rejects direct browsing and folder creation through an out-of-grant symlink', async () => {
    const { root, dashboard } = setup();
    const external = mkdtempSync(join(tmpdir(), 'ff-ungranted-folder-'));
    cleanup.push({ root: external });
    mkdirSync(join(external, 'private-metadata'));
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    const alias = join(root, 'escape');
    symlinkSync(external, alias, type);
    const internal = join(root, 'inside');
    mkdirSync(internal);
    const allowedAlias = join(root, 'inside-alias');
    symlinkSync(internal, allowedAlias, type);

    const base = await dashboard();
    async function post(path: string, body: Record<string, unknown>) {
      return fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
    }
    const deniedBrowse = await post('/fs/browse', { path: alias, offset: 0 });
    const deniedCreate = await post('/fs/mkdir', { path: alias, name: 'not-authorized' });
    expect([deniedBrowse.status, deniedCreate.status]).toEqual([403, 403]);
    expect(await deniedBrowse.text()).not.toContain('private-metadata');
    expect(existsSync(join(external, 'not-authorized'))).toBe(false);
    expect((await post('/fs/browse', { path: allowedAlias, offset: 0 })).status).toBe(200);
  });

  it('pages all allowed sibling folders without allowing traversal outside the workspace', async () => {
    const { root, dashboard } = setup();
    const names = Array.from({ length: 205 }, (_, i) => 'workspace-' + String(i).padStart(3, '0'));
    for (const name of names) mkdirSync(join(root, name));
    mkdirSync(join(root, '.hidden'));
    mkdirSync(join(root, 'node_modules'));
    const base = await dashboard();
    const observed: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const response: Response = await fetch(base + '/fs/browse', {
        method: 'POST', headers, body: JSON.stringify({ path: root, offset }),
      });
      expect(response.status).toBe(200);
      const page = await response.json() as { directories: Array<{ name: string }>; total: number; nextOffset: number | null };
      expect(page.total).toBe(205);
      observed.push(...page.directories.map(directory => directory.name));
      if (page.nextOffset !== null) expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
    }
    expect(observed).toEqual(names);
    const denied = await fetch(base + '/fs/browse', {
      method: 'POST', headers, body: JSON.stringify({ path: tmpdir(), offset: 200 }),
    });
    expect(denied.status).toBe(403);
  });
});
