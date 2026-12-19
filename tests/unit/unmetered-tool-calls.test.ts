import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';

// Use previously supported restrictive settings so RED exercises real quota
// enforcement rather than inspecting a field name or a mock.
describe('owner-authorized unmetered tool execution', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ff-unmetered-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('ignores retired call quotas without rewriting the owner configuration', async () => {
    const yaml = 'policy:\n  defaultMode: readonly\nrateLimit:\n  enabled: true\n  default: { maxCalls: 1, windowMs: 60000, dailyQuota: 1 }\n';
    const path = join(root, 'folderforge.yaml');
    writeFileSync(path, yaml);
    const config = loadConfig({ projectRoot: root });
    const container = new Container(config);
    const registry = buildRegistry(container);
    for (let i = 0; i < 3; i++) {
      const result = await registry.call('policy_get', {});
      expect(result.ok, result.error).toBe(true);
      expect((await registry.call('workspace_status', {})).ok).toBe(true);
    }
    expect(config).not.toHaveProperty('rateLimit');
    expect(readFileSync(path, 'utf8')).toBe(yaml);
    expect(registry.listAll().some(tool => tool.name === 'policy_ratelimits')).toBe(false);
    const denied = await registry.call('file_write', { path: 'not-written.txt', content: 'deny' });
    expect(denied.error).toMatch(/readonly/i);
    expect(container.audit.recent(20)).toContainEqual(expect.objectContaining({ type: 'policy_deny', tool: 'file_write' }));
  });

  it('dispatches beyond the former default sliding window without disabling security or audit', async () => {
    const config = loadConfig({ projectRoot: root });
    const container = new Container(config);
    const registry = buildRegistry(container);
    // Former default limited 60 calls per ten seconds. Concurrent issue of
    // read calls avoids relying on host execution speed or shell commands.
    const results = await Promise.all(Array.from({ length: 65 }, () => registry.call('policy_get', {})));
    expect(results.map(result => result.error).filter(Boolean)).toEqual([]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(container.audit.recent(200).filter(event => event.type === 'tool_result' && event.tool === 'policy_get')).toHaveLength(65);
  });

  it('does not read, mutate or expose retired persisted operator settings', () => {
    const dir = join(root, '.folderforge');
    mkdirSync(dir);
    const path = join(dir, 'rate-limit-settings.json');
    const legacy = 'old operator record preserved even when malformed';
    writeFileSync(path, legacy);
    const config = loadConfig({ projectRoot: root });
    const container = new Container(config);
    expect(container).not.toHaveProperty('rateLimitSettings');
    expect(readFileSync(path, 'utf8')).toBe(legacy);
    expect(config.workspace.deniedGlobs).toContain('**/.folderforge/rate-limit-settings.json');
  });
});
