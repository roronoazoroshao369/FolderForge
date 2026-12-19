import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { defaultConfig } from '../../src/runtime/config.js';
import { deriveManagedChildReady } from '../../src/provisioner/managed-child-config.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const parent = mkdtempSync(join(tmpdir(), 'ff-child-ready-')); roots.push(parent);
  const root = join(parent, 'project'); mkdirSync(root);
  const cfg = defaultConfig(root);
  cfg.server.transport = 'http';
  cfg.server.http.host = '127.0.0.1';
  cfg.server.http.port = 12345;
  cfg.server.http.auth = { mode: 'token' };
  cfg.server.http.requireAuth = true;
  cfg.server.http.token = 'fixture-secret';
  cfg.server.dashboard.enabled = false;
  cfg.terminal.sandbox = { mode: 'process', requireInDanger: false };
  cfg.policy.defaultMode = 'dev';
  const effective = { projectRoot: root, policyMode: 'dev', toolsPreset: 'full', dashboardEnabled: false, toolOverrides: false, gatewayGuard: false, configSha256: 'a'.repeat(64) };
  return { parent, root, cfg, effective };
}
describe('managed child READY derives from applied configuration', () => {
  it('returns full digest and actual closed-over scope without raw credential', () => {
    const { cfg, root, effective } = fixture();
    const ready = deriveManagedChildReady(cfg, effective);
    expect(ready).toMatchObject({ pid: process.pid, projectRoot: realpathSync(root), authMode: 'token', allowedDirectories: [realpathSync(root)], tokenSha256: createHash('sha256').update('fixture-secret').digest('hex') });
    expect(JSON.stringify(ready)).not.toContain('fixture-secret');
  });
  it('derives sole API key identity and rejects an extra credential', () => {
    const { cfg, effective } = fixture();
    delete cfg.server.http.token;
    cfg.server.http.apiKeys = ['fixture-key'];
    expect(deriveManagedChildReady(cfg, effective).authMode).toBe('api-key');
    cfg.server.http.apiKeys.push('additional-key');
    expect(() => deriveManagedChildReady(cfg, effective)).toThrow('FLEET_MANAGED_PROFILE_MISMATCH');
  });
  it('rejects expanded scope, dashboard, tool overrides and policy drift', () => {
    const { cfg, parent, effective } = fixture();
    cfg.workspace.allowedDirectories.push(parent);
    expect(() => deriveManagedChildReady(cfg, effective)).toThrow('FLEET_MANAGED_PROFILE_MISMATCH');
    cfg.workspace.allowedDirectories.pop();
    expect(() => deriveManagedChildReady(cfg, { ...effective, dashboardEnabled: true })).toThrow('FLEET_MANAGED_PROFILE_MISMATCH');
    expect(() => deriveManagedChildReady(cfg, { ...effective, toolOverrides: true })).toThrow('FLEET_MANAGED_PROFILE_MISMATCH');
    expect(() => deriveManagedChildReady(cfg, { ...effective, policyMode: 'danger' })).toThrow('FLEET_MANAGED_PROFILE_MISMATCH');
  });
});
