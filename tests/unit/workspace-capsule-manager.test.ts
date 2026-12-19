import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkspaceCapsuleManager } from '../../src/capsule/workspace-capsule-manager.js';
import { projectPrincipalId } from '../../src/core/principal.js';
import type { ToolPrincipal } from '../../src/core/types.js';

const roots: string[] = [];

function root(): string {
  const value = mkdtempSync(join(tmpdir(), 'folderforge-capsule-'));
  roots.push(value);
  return value;
}

function manager(projectRoot: string, enforcement: 'optional' | 'remote' | 'all' = 'optional') {
  return new WorkspaceCapsuleManager(
    [projectRoot],
    enforcement,
    60_000,
    3_600_000,
    projectRoot,
  );
}

function principal(projectRoot: string, overrides: Partial<ToolPrincipal> = {}): ToolPrincipal {
  return {
    id: 'principal:agent-a',
    role: 'agent',
    authMode: 'token',
    projectId: projectPrincipalId(projectRoot),
    sessionId: 'session:a',
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
});

describe('WorkspaceCapsuleManager', () => {
  it('denies ambiguous roots for their own principal without denying unrelated authorized principals', () => {
    const projectRoot = root();
    const capsules = manager(projectRoot);
    const staleRoot = join(projectRoot, 'stale-root');
    const missingRoot = join(projectRoot, 'missing-root');
    mkdirSync(staleRoot);
    mkdirSync(missingRoot);
    const allowedCapsule = capsules.create({ workspaceRoot: projectRoot, principalId: 'principal:agent-a', profile: 'develop' });
    const staleCapsule = capsules.create({ workspaceRoot: staleRoot, principalId: 'principal:stale', profile: 'develop' });
    rmSync(staleRoot, { recursive: true });
    symlinkSync(missingRoot, staleRoot, process.platform === 'win32' ? 'junction' : 'dir');
    rmSync(missingRoot, { recursive: true });

    const read = { name: 'file_read', risk: 'LOW' as const, mutates: false, args: {} };
    // An invalid own binding must not fall through to optional unscoped access.
    expect(capsules.check(principal(projectRoot, { id: staleCapsule.principalId }), projectRoot, read))
      .toMatchObject({ kind: 'deny', capsule: { id: staleCapsule.id }, reason: expect.stringMatching(/identity cannot be verified/) });
    expect(capsules.check(principal(projectRoot), projectRoot, read)).toMatchObject({ kind: 'allow', capsule: { id: allowedCapsule.id } });
  });

  it('persists an exact workspace/principal/session binding and reloads it', () => {
    const projectRoot = root();
    const first = manager(projectRoot);
    const capsule = first.create({
      workspaceRoot: projectRoot,
      principalId: 'principal:agent-a',
      sessionId: 'session:a',
      profile: 'develop',
      clientCompatibility: 'chatgpt',
    });

    const allowed = first.check(principal(projectRoot), projectRoot, {
      name: 'file_read',
      risk: 'LOW',
      mutates: false,
      args: { path: 'README.md' },
    });
    expect(allowed).toMatchObject({ kind: 'allow', capsule: { id: capsule.id } });

    const reloaded = manager(projectRoot);
    expect(reloaded.get(capsule.id)).toMatchObject({
      id: capsule.id,
      workspaceRoot: realpathSync.native(projectRoot),
      profile: 'develop',
      clientCompatibility: 'chatgpt',
    });
  });

  it('fails closed for session mismatch, expiry, and revocation', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-21T00:00:00.000Z'));
    const projectRoot = root();
    const capsules = manager(projectRoot);
    const capsule = capsules.create({
      workspaceRoot: projectRoot,
      principalId: 'principal:agent-a',
      sessionId: 'session:a',
      profile: 'develop',
      ttlMs: 1_000,
    });

    expect(
      capsules.check(principal(projectRoot, { sessionId: 'session:b' }), projectRoot, {
        name: 'file_read',
        risk: 'LOW',
        mutates: false,
        args: {},
      }),
    ).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/binding/) });

    vi.advanceTimersByTime(1_001);
    expect(
      capsules.check(principal(projectRoot), projectRoot, {
        name: 'file_read',
        risk: 'LOW',
        mutates: false,
        args: {},
      }),
    ).toMatchObject({ kind: 'deny', capsule: { id: capsule.id }, reason: expect.stringMatching(/expired/) });

    vi.setSystemTime(new Date('2026-07-21T00:00:00.000Z'));
    const active = capsules.create({
      workspaceRoot: projectRoot,
      principalId: 'principal:agent-b',
      profile: 'develop',
    });
    capsules.revoke(active.id, 'admin:operator');
    expect(
      capsules.check(principal(projectRoot, { id: 'principal:agent-b' }), projectRoot, {
        name: 'file_read',
        risk: 'LOW',
        mutates: false,
        args: {},
      }),
    ).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/revoked/) });
  });

  it('enforces permission profiles, network policy, and hard autonomous exclusions', () => {
    const projectRoot = root();
    const capsules = manager(projectRoot);
    capsules.create({
      workspaceRoot: projectRoot,
      principalId: 'principal:observe',
      profile: 'observe',
    });
    expect(
      capsules.check(principal(projectRoot, { id: 'principal:observe' }), projectRoot, {
        name: 'file_write',
        risk: 'MEDIUM',
        mutates: true,
        args: { path: 'a.txt' },
      }),
    ).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/Observe/) });

    capsules.create({
      workspaceRoot: projectRoot,
      principalId: 'principal:propose',
      profile: 'develop',
      networkPolicy: 'none',
    });
    expect(
      capsules.check(principal(projectRoot, { id: 'principal:propose' }), projectRoot, {
        name: 'shell_exec',
        risk: 'MEDIUM',
        mutates: true,
        args: { command: 'curl https://example.com' },
      }),
    ).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/network|process sandbox/) });

    capsules.create({
      workspaceRoot: projectRoot,
      principalId: 'principal:develop',
      profile: 'develop',
    });
    expect(
      capsules.check(principal(projectRoot, { id: 'principal:develop' }), projectRoot, {
        name: 'git_push',
        risk: 'CRITICAL',
        mutates: true,
        args: {},
      }),
    ).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/outside/) });
  });

  it('requires remote authorization and safely migrates exhausted legacy call and mutation quotas', () => {
    const projectRoot = root();
    const capsules = manager(projectRoot, 'remote');
    const agent = principal(projectRoot);
    const read = { name: 'file_read', risk: 'LOW' as const, mutates: false, args: {} };
    const mutate = { name: 'file_write', risk: 'MEDIUM' as const, mutates: true, args: {} };
    expect(capsules.check(agent, projectRoot, read)).toMatchObject({
      kind: 'deny', reason: expect.stringMatching(/required/),
    });
    const capsule = capsules.create({
      workspaceRoot: projectRoot,
      principalId: agent.id,
      sessionId: agent.sessionId,
      profile: 'develop',
      grantedScopes: ['tool:file_read', 'tool:file_write'],
    });
    const path = join(projectRoot, '.folderforge', 'capsules.json');
    const legacy = JSON.parse(readFileSync(path, 'utf8'));
    legacy.capsules[0].limits.maxCalls = 2;
    legacy.capsules[0].limits.maxMutations = 1;
    legacy.capsules[0].usage = { calls: 2, mutations: 1, lastUsedAt: capsule.createdAt };
    legacy.digest = `sha256:${createHash('sha256').update(JSON.stringify(legacy.capsules)).digest('hex')}`;
    writeFileSync(path, JSON.stringify(legacy));
    const migrated = manager(projectRoot, 'remote');
    expect(migrated.check(agent, projectRoot, read).kind).toBe('allow');
    expect(migrated.check(agent, projectRoot, mutate).kind).toBe('allow');
    expect(migrated.get(capsule.id)?.limits).toEqual({ maxFilesPerCall: 100, maxCommandLength: 8000 });
    expect(migrated.get(capsule.id)?.usage).toEqual(legacy.capsules[0].usage);
    migrated.reserve(capsule.id, false);
    migrated.reserve(capsule.id, true);
    const reloaded = manager(projectRoot, 'remote');
    expect(reloaded.get(capsule.id)).toMatchObject({
      id: capsule.id, principalId: agent.id, grantedScopes: ['tool:file_read', 'tool:file_write'],
      usage: { calls: 4, mutations: 2 },
    });
    expect(reloaded.check(agent, projectRoot, {
      name: 'git_commit', risk: 'HIGH', mutates: true, args: {},
    })).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/scope/) });
    expect(reloaded.get(capsule.id)?.limits).not.toHaveProperty('maxCalls');
    expect(reloaded.get(capsule.id)?.limits).not.toHaveProperty('maxMutations');
  });

  it('preserves a legacy complete deny and read-only authority when retiring zero count settings', () => {
    const projectRoot = root();
    const capsules = manager(projectRoot);
    const blocked = capsules.create({ workspaceRoot: projectRoot, principalId: 'principal:blocked', profile: 'develop' });
    const reader = capsules.create({ workspaceRoot: projectRoot, principalId: 'principal:reader', profile: 'develop' });
    const path = join(projectRoot, '.folderforge', 'capsules.json');
    const legacy = JSON.parse(readFileSync(path, 'utf8'));
    for (const capsule of legacy.capsules) {
      capsule.limits.maxCalls = capsule.id === blocked.id ? 0 : 100;
      capsule.limits.maxMutations = capsule.id === reader.id ? 0 : 100;
    }
    legacy.digest = `sha256:${createHash('sha256').update(JSON.stringify(legacy.capsules)).digest('hex')}`;
    writeFileSync(path, JSON.stringify(legacy));
    const read = { name: 'file_read', risk: 'LOW' as const, mutates: false, args: {} };
    const mutate = { name: 'file_write', risk: 'MEDIUM' as const, mutates: true, args: {} };
    let migrated = manager(projectRoot);
    const blockedPrincipal = principal(projectRoot, { id: blocked.principalId });
    const readerPrincipal = principal(projectRoot, { id: reader.principalId });
    expect(migrated.describe()).toMatchObject({ total: 2, active: 1, blocked: 1 });
    expect(migrated.check(blockedPrincipal, projectRoot, read).kind).toBe('deny');
    expect(migrated.check(blockedPrincipal, projectRoot, mutate).kind).toBe('deny');
    expect(migrated.check(readerPrincipal, projectRoot, read).kind).toBe('allow');
    expect(migrated.check(readerPrincipal, projectRoot, mutate).kind).toBe('deny');
    expect(() => migrated.reserve(blocked.id, false)).toThrow();
    expect(() => migrated.reserve(reader.id, true)).toThrow();
    migrated.reserve(reader.id, false);
    migrated = manager(projectRoot);
    expect(migrated.check(blockedPrincipal, projectRoot, read).kind).toBe('deny');
    expect(migrated.check(readerPrincipal, projectRoot, mutate).kind).toBe('deny');
    expect(migrated.get(blocked.id)?.limits).not.toHaveProperty('maxCalls');
    expect(migrated.get(reader.id)?.limits).not.toHaveProperty('maxMutations');
  });

  it('rejects legacy zero count creation inputs instead of silently broadening the requested authority', () => {
    const projectRoot = root();
    const capsules = manager(projectRoot);
    const input = { workspaceRoot: projectRoot, principalId: 'principal:blocked', profile: 'develop' as const };
    expect(() => capsules.create({ ...input, limits: { maxCalls: 0 } as never })).toThrow(/authority|authorization/i);
    expect(() => capsules.create({ ...input, limits: { maxMutations: 0 } as never })).toThrow(/authority|authorization/i);
    expect(capsules.list()).toEqual([]);
  });

  it('retains observe, expiry, and revoke enforcement at reservation', () => {
    vi.useFakeTimers();
    const projectRoot = root();
    const capsules = manager(projectRoot);
    const capsule = capsules.create({ workspaceRoot: projectRoot, principalId: 'principal:a', profile: 'observe', ttlMs: 1000 });
    expect(() => capsules.reserve(capsule.id, true)).toThrow(/Observe/);
    vi.advanceTimersByTime(1001);
    expect(() => capsules.reserve(capsule.id, false)).toThrow(/expired/);
    const active = capsules.create({ workspaceRoot: projectRoot, principalId: 'principal:a', profile: 'develop' });
    capsules.revoke(active.id, 'admin:operator');
    expect(() => capsules.reserve(active.id, false)).toThrow(/revoked/);
  });

  it('rejects boundary escapes and invalid runtime enum values', () => {
    const projectRoot = root();
    const capsules = manager(projectRoot);
    expect(() =>
      capsules.create({
        workspaceRoot: projectRoot,
        principalId: 'principal:a',
        profile: 'develop',
        evidenceDestination: '../outside',
      }),
    ).toThrow(/inside the workspace/);
    expect(() =>
      capsules.create({
        workspaceRoot: projectRoot,
        principalId: 'principal:a',
        profile: 'develop',
        networkPolicy: 'open' as never,
      }),
    ).toThrow(/network policy/);
  });
  it('enforces granted tool/group scopes and denies all unsandboxed command tools', () => {
    const projectRoot = root();
    const capsules = manager(projectRoot);
    capsules.create({
      workspaceRoot: projectRoot,
      principalId: 'principal:scoped',
      profile: 'develop',
      grantedScopes: ['tools:read', 'tool:file_write'],
    });
    const scoped = principal(projectRoot, { id: 'principal:scoped' });

    expect(
      capsules.check(scoped, projectRoot, {
        name: 'file_read',
        group: 'files',
        risk: 'LOW',
        mutates: false,
        args: { path: 'README.md' },
      }).kind,
    ).toBe('allow');
    expect(
      capsules.check(scoped, projectRoot, {
        name: 'file_write',
        group: 'files',
        risk: 'MEDIUM',
        mutates: true,
        args: { path: 'README.md' },
      }).kind,
    ).toBe('allow');
    expect(
      capsules.check(scoped, projectRoot, {
        name: 'git_commit',
        group: 'git',
        risk: 'HIGH',
        mutates: true,
        args: {},
      }),
    ).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/scope/) });
    expect(
      capsules.check(scoped, projectRoot, {
        name: 'shell_exec',
        group: 'terminal',
        risk: 'MEDIUM',
        mutates: true,
        args: { command: 'pwd' },
      }),
    ).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/scope|sandbox/) });

    capsules.create({
      workspaceRoot: projectRoot,
      principalId: 'principal:command',
      profile: 'develop',
      grantedScopes: ['group:terminal'],
    });
    expect(
      capsules.check(principal(projectRoot, { id: 'principal:command' }), projectRoot, {
        name: 'shell_exec',
        group: 'terminal',
        risk: 'MEDIUM',
        mutates: true,
        args: { command: 'pwd' },
      }),
    ).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/process sandbox/) });
  });

  it('fails closed when persisted capsule state is corrupted or schema-tampered', () => {
    const projectRoot = root();
    const capsules = manager(projectRoot);
    capsules.create({
      workspaceRoot: projectRoot,
      principalId: 'principal:integrity',
      profile: 'develop',
    });
    const statePath = join(projectRoot, '.folderforge', 'capsules.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      capsules: Array<{ principalId: string }>;
      digest: string;
    };
    state.capsules[0]!.principalId = 'principal:tampered';
    writeFileSync(statePath, `${JSON.stringify(state)}\n`);
    expect(() => manager(projectRoot)).toThrow(/integrity/);
  });

  it('unlocks only sandboxed command tools when docker/podman sandbox is active while preserving network and length limits', () => {
    const projectRoot = root();
    const dockerCapsules = new WorkspaceCapsuleManager(
      [projectRoot], 'optional', 60_000, 3_600_000, projectRoot,
      () => false, () => undefined, 'docker',
    );
    dockerCapsules.create({
      workspaceRoot: projectRoot,
      principalId: 'principal:docker',
      profile: 'develop',
      grantedScopes: ['group:terminal', 'group:process', 'group:build'],
    });
    const p = principal(projectRoot, { id: 'principal:docker' });
    expect(dockerCapsules.check(p, projectRoot, {
      name: 'shell_exec', group: 'terminal', risk: 'HIGH', mutates: true, args: { command: 'pwd' },
    }).kind).toBe('allow');
    expect(dockerCapsules.check(p, projectRoot, {
      name: 'process_start', group: 'process', risk: 'MEDIUM', mutates: true, args: { command: 'echo ok' },
    }).kind).toBe('allow');
    // Unsandboxed build-tools commands remain strictly denied inside capsules.
    expect(dockerCapsules.check(p, projectRoot, {
      name: 'run_test', group: 'build', risk: 'LOW', mutates: false, args: {},
    })).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/process sandbox/) });
    expect(dockerCapsules.check(p, projectRoot, {
      name: 'shell_exec', group: 'terminal', risk: 'HIGH', mutates: true, args: { command: 'x'.repeat(8001) },
    })).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/length/) });

    dockerCapsules.create({
      workspaceRoot: projectRoot,
      principalId: 'principal:offline',
      profile: 'develop',
      networkPolicy: 'none',
      grantedScopes: ['group:terminal'],
    });
    expect(dockerCapsules.check(principal(projectRoot, { id: 'principal:offline' }), projectRoot, {
      name: 'shell_exec', group: 'terminal', risk: 'HIGH', mutates: true, args: { command: 'curl https://example.com' },
    })).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/network/) });
  });

  it('prevents a stale manager instance from resurrecting a capsule revoked by another instance', () => {
    const projectRoot = root();
    const writer = manager(projectRoot);
    const revoker = manager(projectRoot);
    const capsule = writer.create({
      workspaceRoot: projectRoot,
      principalId: 'principal:race',
      profile: 'develop',
    });
    expect(revoker.revoke(capsule.id, 'admin:operator')?.revokedAt).toBeDefined();
    expect(() => writer.reserve(capsule.id, false)).toThrow(/revoked/i);
    const reloaded = manager(projectRoot);
    expect(reloaded.get(capsule.id)?.revokedAt).toBeDefined();
  });

});
