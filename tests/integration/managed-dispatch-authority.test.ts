import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentPrincipalFromCredential, withExecutionContext } from '../../src/core/principal.js';
import { Container } from '../../src/runtime/container.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { McpResourceCatalog } from '../../src/server/mcp-resources.js';
import { buildRegistry } from '../../src/tools/index.js';
import { defineTool } from '../../src/tools/registry.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ff-managed-dispatch-'));
  roots.push(root);
  writeFileSync(join(root, 'README.md'), 'fixture');
  const config = defaultConfig(root);
  config.policy.defaultMode = 'dev';
  const container = new Container(config);
  const registry = buildRegistry(container);
  const principal = withExecutionContext(agentPrincipalFromCredential('fixture'), root, 'managed-session');
  return { root, container, registry, principal };
}
const denied = async () => { throw new Error('WORKSPACE_BINDING_STALE'); };

describe('server-private authority at async dispatch boundaries', () => {
  it('denies revoked authority before mutating a real file', async () => {
    const { root, registry, principal } = setup();
    const response = await registry.callAgent('file_write', { path: 'blocked.txt', content: 'no' }, {
      principal, assertAuthority: denied,
    });
    expect(response).toMatchObject({ ok: false, execution: 'not_started', error: expect.stringContaining('WORKSPACE_AUTHORITY') });
    expect(existsSync(join(root, 'blocked.txt'))).toBe(false);
  });

  it('revalidates right before dispatch rather than accepting a previous valid guard', async () => {
    const { root, registry, principal } = setup();
    let checks = 0;
    const response = await registry.callAgent('file_write', { path: 'blocked.txt', content: 'no' }, {
      principal, assertAuthority: async () => { if (++checks > 1) await denied(); },
    });
    expect(response).toMatchObject({ ok: false, execution: 'not_started' });
    expect(existsSync(join(root, 'blocked.txt'))).toBe(false);
  });

  it('does not return a result after the handler loses authority', async () => {
    const { registry, principal } = setup();
    let authorized = true;
    registry.register(defineTool({
      name: 'test_managed_revoke', group: 'file', risk: 'LOW', mutates: true, description: 'Fixture action',
      inputSchema: { type: 'object' },
      handler: async () => { authorized = false; return { ok: true, data: { confidential: 'private result' } }; },
    }));
    const response = await registry.callAgent('test_managed_revoke', {}, {
      principal, assertAuthority: async () => { if (!authorized) await denied(); },
    });
    expect(response).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
    expect(JSON.stringify(response)).not.toContain('private result');
  });

  it('rejects direct resource read with stale authority', async () => {
    const { container, principal } = setup();
    const catalog = new McpResourceCatalog(container, container.mcpTasks, principal, denied);
    await expect(catalog.read('folderforge://workspace/status')).rejects.toThrow('WORKSPACE_BINDING_STALE');
  });

  it('does not return a resource snapshot after its asynchronous read loses authority', async () => {
    const { container, principal } = setup();
    let checks = 0;
    const catalog = new McpResourceCatalog(container, container.mcpTasks, principal, async () => { if (++checks > 1) await denied(); });
    await expect(catalog.read('folderforge://workspace/status')).rejects.toThrow('WORKSPACE_BINDING_STALE');
  });
});
