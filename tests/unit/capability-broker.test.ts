import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FolderForgeConfig, ToolContext, ToolPrincipal } from '../../src/core/types.js';
import {
  DEFAULT_CAPABILITY_TTL_MS,
  MAX_CAPABILITY_TTL_MS,
  MIN_CAPABILITY_TTL_MS,
  ScopedCapabilityBroker,
} from '../../src/operator/capability-broker.js';
import {
  BROKER_FROZEN_TOOLS,
  BROKER_TOOL_METADATA,
  brokerTools,
} from '../../src/tools/broker-tools.js';

function makeCtx(
  projectRoot: string,
  capabilityBroker: ScopedCapabilityBroker,
  principal: ToolPrincipal,
): ToolContext {
  return {
    config: {} as FolderForgeConfig,
    projectRoot,
    control: { principal },
    container: { capabilityBroker },
  };
}

describe('ScopedCapabilityBroker & brokerTools (UA-015)', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'ff-cap-broker-test-'));
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('validates finite ttlMs bounds and persists grants atomically with 0o600 permissions', () => {
    const nowMs = Date.parse('2026-12-19T11:00:00.000Z');
    const broker = new ScopedCapabilityBroker(tempRoot, { now: () => nowMs });

    expect(() =>
      broker.grant({
        principalId: 'agent:1',
        capabilities: ['display'],
        ttlMs: MIN_CAPABILITY_TTL_MS - 1,
      }),
    ).toThrow(/ttlMs/i);

    expect(() =>
      broker.grant({
        principalId: 'agent:1',
        capabilities: ['display'],
        ttlMs: MAX_CAPABILITY_TTL_MS + 1,
      }),
    ).toThrow(/ttlMs/i);

    expect(() =>
      broker.grant({
        principalId: 'agent:1',
        capabilities: ['display'],
        ttlMs: Number.POSITIVE_INFINITY,
      }),
    ).toThrow(/ttlMs/i);

    const created = broker.grant({
      principalId: 'agent:blender',
      capabilities: ['gpu', 'blender', 'display'],
      constraints: {
        displayIds: [':100'],
        allowedWindowIds: ['0x0200'],
        maxConcurrency: 2,
      },
      reason: 'Render 3D asset turntable',
    });

    expect(created.id).toMatch(/^cap_[a-f0-9]{20}$/);
    expect(Date.parse(created.expiresAt) - Date.parse(created.createdAt)).toBe(
      DEFAULT_CAPABILITY_TTL_MS,
    );
    expect(existsSync(broker.persistPath)).toBe(true);

    if (process.platform !== 'win32') {
      const mode = statSync(broker.persistPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Reload from disk into a brand-new broker instance
    const reloaded = new ScopedCapabilityBroker(tempRoot, { now: () => nowMs });
    const allowedCheck = reloaded.check({
      principalId: 'agent:blender',
      capability: 'blender',
      displayId: ':100',
      windowId: '0x0200',
    });
    expect(allowedCheck.allowed).toBe(true);
    expect(allowedCheck.grantId).toBe(created.id);
    expect(allowedCheck.constraints).toEqual({
      displayIds: [':100'],
      allowedWindowIds: ['0x0200'],
      maxConcurrency: 2,
    });

    // Wrong display or wrong window is denied
    expect(
      reloaded.check({
        principalId: 'agent:blender',
        capability: 'blender',
        displayId: ':101',
        windowId: '0x0200',
      }).allowed,
    ).toBe(false);

    expect(
      reloaded.check({
        principalId: 'agent:blender',
        capability: 'blender',
        displayId: ':100',
        windowId: '0x0999',
      }).allowed,
    ).toBe(false);
  });

  it('expires grants deterministically after ttlMs and supports instant persisted revocation', () => {
    let clockMs = Date.parse('2026-12-19T12:00:00.000Z');
    const broker = new ScopedCapabilityBroker(tempRoot, { now: () => clockMs });

    const shortGrant = broker.grant({
      principalId: 'agent:ephemeral',
      capabilities: ['desktop-input'],
      ttlMs: 5_000,
    });
    const wildcardGrant = broker.grant({
      principalId: '*',
      capabilities: ['media', 'docker'],
      ttlMs: 60_000,
    });

    expect(
      broker.check({ principalId: 'agent:ephemeral', capability: 'desktop-input' }).allowed,
    ).toBe(true);
    expect(broker.check({ principalId: 'agent:any', capability: 'media' }).allowed).toBe(true);

    // Advance past 5s TTL
    clockMs += 5_001;
    const expiredDecision = broker.check({
      principalId: 'agent:ephemeral',
      capability: 'desktop-input',
    });
    expect(expiredDecision.allowed).toBe(false);
    expect(expiredDecision.reason).toMatch(/expired/i);

    // Default list() prunes expired grants; includeExpired: true flags them
    expect(broker.list().map((g) => g.id)).toEqual([wildcardGrant.id]);
    const allViews = broker.list({ includeExpired: true });
    const expiredView = allViews.find((g) => g.id === shortGrant.id);
    expect(expiredView?.expired).toBe(true);
    expect(expiredView?.active).toBe(false);

    // Instant revocation persists immediately across instances
    const revoked = broker.revoke(wildcardGrant.id, 'Operator emergency stop');
    expect(revoked?.revokedAt).toBeDefined();
    expect(revoked?.reason).toBe('Operator emergency stop');

    const immediateCheck = broker.check({ principalId: 'agent:any', capability: 'media' });
    expect(immediateCheck.allowed).toBe(false);
    expect(immediateCheck.reason).toMatch(/revoked/i);

    const reloaded = new ScopedCapabilityBroker(tempRoot, { now: () => clockMs });
    expect(reloaded.check({ principalId: 'agent:any', capability: 'media' }).allowed).toBe(false);
  });

  it('fails closed when capability-grants.json is tampered with on disk', () => {
    const broker = new ScopedCapabilityBroker(tempRoot);
    broker.grant({
      principalId: 'agent:test',
      capabilities: ['godot'],
      ttlMs: 10_000,
    });

    writeFileSync(
      broker.persistPath,
      JSON.stringify({ version: 1, grants: [], digest: 'sha256:0000' }),
      { mode: 0o600 },
    );

    expect(() => new ScopedCapabilityBroker(tempRoot)).toThrow(/digest mismatch/i);
  });

  it('exposes strict admin-gated and agent-safe brokerTools() with frozen metadata', async () => {
    const tools = brokerTools();
    expect(tools).toHaveLength(4);
    expect(BROKER_FROZEN_TOOLS).toHaveLength(4);
    expect(BROKER_TOOL_METADATA).toHaveLength(4);

    for (const tool of tools) {
      expect(tool.group).toBe('security');
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }

    const createTool = tools.find((t) => t.name === 'capability_grant_create')!;
    const listTool = tools.find((t) => t.name === 'capability_grant_list')!;
    const checkTool = tools.find((t) => t.name === 'capability_grant_check')!;
    const revokeTool = tools.find((t) => t.name === 'capability_grant_revoke')!;

    expect(createTool.audience).toBe('admin');
    expect(revokeTool.audience).toBe('admin');
    expect(listTool.audience).toBe('agent');
    expect(checkTool.audience).toBe('agent');

    const broker = new ScopedCapabilityBroker(tempRoot);
    const adminCtx = makeCtx(tempRoot, broker, { id: 'admin:owner', role: 'admin' });
    const agentCtx = makeCtx(tempRoot, broker, { id: 'agent:worker', role: 'agent' });

    // Non-admin cannot create or revoke grants even if invoking handler directly
    const deniedCreate = await createTool.handler(
      { principalId: 'agent:worker', capabilities: ['gpu'] },
      agentCtx,
    );
    expect(deniedCreate.ok).toBe(false);

    // Admin creates grant
    const createdRes = await createTool.handler(
      {
        principalId: 'agent:worker',
        capabilities: ['gpu', 'media'],
        ttlMs: 30_000,
        reason: 'Video transcode batch',
      },
      adminCtx,
    );
    expect(createdRes.ok).toBe(true);
    const grantId = (createdRes.data as { grant: { id: string } }).grant.id;

    // Agent checks & lists own grant
    const checkRes = await checkTool.handler({ capability: 'gpu' }, agentCtx);
    expect(checkRes.ok).toBe(true);
    expect((checkRes.data as { allowed: boolean }).allowed).toBe(true);

    const listRes = await listTool.handler({}, agentCtx);
    expect(listRes.ok).toBe(true);
    expect((listRes.data as { grants: unknown[] }).grants).toHaveLength(1);

    // Non-admin cannot revoke
    const deniedRevoke = await revokeTool.handler({ grantId }, agentCtx);
    expect(deniedRevoke.ok).toBe(false);

    // Admin revokes immediately
    const revokeRes = await revokeTool.handler(
      { grantId, reason: 'Batch completed' },
      adminCtx,
    );
    expect(revokeRes.ok).toBe(true);

    const postRevokeCheck = await checkTool.handler({ capability: 'gpu' }, agentCtx);
    expect((postRevokeCheck.data as { allowed: boolean }).allowed).toBe(false);
  });
});
