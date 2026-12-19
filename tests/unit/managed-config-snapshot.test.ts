import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../../src/runtime/config.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
describe('managed config exact snapshot', () => {
  it('loads the supplied immutable bytes, never a replaced path or env credential', () => {
    const root = mkdtempSync(join(tmpdir(), 'ff-config-snapshot-')); roots.push(root);
    const path = join(root, 'managed.yaml');
    writeFileSync(path, 'server:\n  http:\n    token: replaced\n');
    const prev = process.env.FOLDERFORGE_HTTP_API_KEYS;
    process.env.FOLDERFORGE_HTTP_API_KEYS = 'injected-key';
    try {
      const cfg = loadConfig({ projectRoot: root, configPath: path, managedConfigSnapshot: 'server:\n  http:\n    token: original\n' });
      expect(cfg.server.http.token).toBe('original');
      expect(cfg.server.http.apiKeys ?? []).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.FOLDERFORGE_HTTP_API_KEYS;
      else process.env.FOLDERFORGE_HTTP_API_KEYS = prev;
    }
  });
  it('refuses malformed managed snapshot rather than falling back to default config', () => {
    const root = mkdtempSync(join(tmpdir(), 'ff-config-snapshot-')); roots.push(root);
    expect(() => loadConfig({ projectRoot: root, managedConfigSnapshot: 'server: [unclosed' })).toThrow('FLEET_MANAGED_CONFIG_INVALID');
  });
});
