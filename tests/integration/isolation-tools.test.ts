import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL } from '../../src/core/principal.js';

const roots: string[] = [];

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'folderforge-isolation-tools-'));
  roots.push(root);
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'FolderForge Test');
  writeFileSync(join(root, 'file.txt'), 'before\n');
  git(root, 'add', 'file.txt');
  git(root, 'commit', '-m', 'initial');
  const config = defaultConfig(root);
  config.policy.defaultMode = 'danger';
  const container = new Container(config);
  const registry = buildRegistry(container);
  return { root, container, registry };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('isolation tools', () => {
  it('exposes committed-only task delta separately from HEAD-relative state through the registry', async () => {
    const { root, registry } = setup();
    const created = await registry.callAgent('isolation_create', { taskId: 'status-contract' });
    expect(created.ok).toBe(true);
    const isolation = (created.data as { isolation: { id: string; worktreeRoot: string; baseCommit: string } }).isolation;
    writeFileSync(join(isolation.worktreeRoot, 'file.txt'), 'committed\n');
    git(isolation.worktreeRoot, 'add', 'file.txt');
    git(isolation.worktreeRoot, 'commit', '-m', 'committed task');
    const head = git(isolation.worktreeRoot, 'rev-parse', 'HEAD').trim();
    const result = await registry.callAgent('isolation_status', { id: isolation.id });
    expect(result).toMatchObject({
      ok: true,
      data: {
        clean: false, changed: ['file.txt'], untracked: [], conflicts: [],
        comparison: { target: 'worktree', baseCommit: isolation.baseCommit },
        workingTree: { headCommit: head, clean: true, staged: [], unstaged: [], untracked: [], conflicts: [] },
      },
    });
    expect(await registry.callAgent('isolation_apply', { id: isolation.id })).toMatchObject({
      ok: false, error: expect.stringMatching(/Admin-only/),
    });
    expect(readFileSync(join(root, 'file.txt'), 'utf8')).toBe('before\n');
  });

  it('isolation_list exposes health without write', async () => {
    const { root, container, registry } = setup();
    const created = await registry.callAgent('isolation_create', { taskId: 'observed-missing' });
    expect(created.ok).toBe(true);
    const isolation = (created.data as { isolation: { id: string; worktreeRoot: string } }).isolation;
    const statePath = join(root, '.git', 'folderforge', 'isolations.json');
    const stateBefore = readFileSync(statePath, 'utf8');
    git(root, 'worktree', 'remove', '--force', isolation.worktreeRoot);

    const result = await registry.callAgent('isolation_list', {});
    expect(result).toMatchObject({
      ok: true,
      data: {
        isolations: [{
          id: isolation.id,
          state: 'active',
          observedHealth: 'missing_worktree',
          branchRef: 'present',
        }],
      },
    });
    expect((result.data as { isolations: Array<{ observedAt: string }> }).isolations[0]?.observedAt).toMatch(/^\d{4}-/);
    expect(container.isolation.list()[0]?.state).toBe('active');
    expect(readFileSync(statePath, 'utf8')).toBe(stateBefore);
    const restarted = new Container(defaultConfig(root));
    expect(restarted.isolation.list()[0]?.state).toBe('active');
    expect(readFileSync(statePath, 'utf8')).toBe(stateBefore);
  });

  it('public forensic observations preserve an active record when both worktree and branch disappeared', async () => {
    const { root, container, registry } = setup();
    const created = await registry.callAgent('isolation_create', { taskId: 'forensic-no-ref' });
    expect(created.ok).toBe(true);
    const isolation = (created.data as { isolation: { id: string; branch: string; worktreeRoot: string } }).isolation;
    const statePath = join(root, '.git', 'folderforge', 'isolations.json');
    const originalBytes = readFileSync(statePath);
    const originalSource = readFileSync(join(root, 'file.txt'));
    git(root, 'worktree', 'remove', '--force', isolation.worktreeRoot);
    git(root, 'update-ref', '-d', `refs/heads/${isolation.branch}`);

    for (let attempt = 0; attempt < 2; attempt++) {
      const observed = await registry.callAgent('isolation_list', {});
      expect(observed).toMatchObject({
        ok: true,
        data: { isolations: [{
          id: isolation.id,
          state: 'active',
          observedHealth: 'missing_worktree',
          branchRef: 'absent',
        }] },
      });
      for (const tool of ['isolation_status', 'isolation_diff']) {
        expect(await registry.callAgent(tool, { id: isolation.id })).toMatchObject({
          ok: false,
          error: expect.stringContaining('ISOLATION_WORKTREE_MISSING'),
          data: { code: 'ISOLATION_WORKTREE_MISSING' },
        });
      }
      expect(await registry.callAgent('isolation_discard', { id: isolation.id })).toMatchObject({
        ok: false, error: expect.stringMatching(/Admin-only/),
      });
    }
    expect(readFileSync(statePath)).toEqual(originalBytes);
    expect(readFileSync(join(root, 'file.txt'))).toEqual(originalSource);
    expect(container.isolation.list()[0]?.state).toBe('active');
    expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(isolation.worktreeRoot);
  });

  it('status and diff expose structured health errors for a missing task worktree', async () => {
    const { root, registry } = setup();
    const created = await registry.callAgent('isolation_create', { taskId: 'structured-missing' });
    expect(created.ok).toBe(true);
    const isolation = (created.data as { isolation: { id: string; worktreeRoot: string } }).isolation;
    git(root, 'worktree', 'remove', '--force', isolation.worktreeRoot);
    for (const name of ['isolation_status', 'isolation_diff']) {
      const result = await registry.callAgent(name, { id: isolation.id });
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining('ISOLATION_WORKTREE_MISSING'),
        data: { code: 'ISOLATION_WORKTREE_MISSING', observedHealth: 'missing_worktree' },
      });
    }
  });

  it('admin mutation errors retain structured health code without changing policy', async () => {
    const { root, registry } = setup();
    const created = await registry.callAgent('isolation_create', { taskId: 'missing-mutation-error' });
    const isolation = (created.data as { isolation: { id: string; worktreeRoot: string } }).isolation;
    git(root, 'worktree', 'remove', '--force', isolation.worktreeRoot);
    const result = await registry.call(
      'isolation_discard',
      { id: isolation.id },
      { principal: LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL },
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('ISOLATION_WORKTREE_MISSING'),
      data: { code: 'ISOLATION_WORKTREE_MISSING', observedHealth: 'missing_worktree' },
    });
  });

  it('new reconciliation surface is admin-only, defaults dry-run and does not mutate any Git ref', async () => {
    const { root, registry, container } = setup();
    const created = await registry.callAgent('isolation_create', { taskId: 'reconcile-admin' });
    expect(created.ok).toBe(true);
    const iso = (created.data as { isolation: { id: string; worktreeRoot: string; branch: string } }).isolation;
    // Preserve commit ancestry while simulating a missing, clean fixture worktree.
    git(root, 'worktree', 'remove', iso.worktreeRoot);
    git(root, 'branch', '-d', iso.branch);
    const registryPath = join(root, '.git', 'folderforge', 'isolations.json');
    const sha = (await import('node:crypto')).createHash('sha256')
      .update(readFileSync(registryPath)).digest('hex');
    const before = readFileSync(registryPath);
    const denied = await registry.callAgent('isolation_reconcile_missing', {
      id: iso.id, expectedSha256: sha,
    });
    expect(denied).toMatchObject({ ok: false, error: expect.stringMatching(/Admin-only/) });
    const preview = await registry.call('isolation_reconcile_missing', {
      id: iso.id, expectedSha256: sha,
    }, { principal: LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL });
    expect(preview).toMatchObject({ ok: true, data: { status: 'DRY_RUN' } });
    expect(readFileSync(registryPath)).toEqual(before);
    expect(container.isolation.get(iso.id)?.state).toBe('active');
  });

  it('creates and reviews through the agent plane, but applies only through admin authority', async () => {
    const { root, registry } = setup();
    const created = await registry.callAgent('isolation_create', { taskId: 'tool-task' });
    expect(created.ok).toBe(true);
    const isolation = (created.data as { isolation: { id: string; worktreeRoot: string } }).isolation;
    writeFileSync(join(isolation.worktreeRoot, 'file.txt'), 'after\n');

    const diff = await registry.callAgent('isolation_diff', { id: isolation.id });
    expect(diff).toMatchObject({ ok: true, diff: expect.stringContaining('after') });

    const denied = await registry.callAgent('isolation_apply', { id: isolation.id });
    expect(denied).toMatchObject({ ok: false, error: expect.stringMatching(/Admin-only/) });
    expect(readFileSync(join(root, 'file.txt'), 'utf8')).toBe('before\n');

    const applied = await registry.call(
      'isolation_apply',
      { id: isolation.id },
      { principal: LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL },
    );
    expect(applied.ok).toBe(true);
    expect(readFileSync(join(root, 'file.txt'), 'utf8')).toBe('after\n');

    const prematureDiscard = await registry.call(
      'isolation_discard',
      { id: isolation.id },
      { principal: LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL },
    );
    expect(prematureDiscard).toMatchObject({ ok: false, error: expect.stringMatching(/Rollback/) });

    const rolledBack = await registry.call(
      'isolation_rollback',
      { id: isolation.id },
      { principal: LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL },
    );
    expect(rolledBack).toMatchObject({ ok: true, data: { isolation: { state: 'rolled_back' }, clean: true } });
    expect(readFileSync(join(root, 'file.txt'), 'utf8')).toBe('before\n');
    const blocked = await registry.call(
      'isolation_discard',
      { id: isolation.id },
      { principal: LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL },
    );
    expect(blocked).toMatchObject({ ok: false, error: expect.stringMatching(/ISOLATION_TASK_WORKTREE_DIRTY/) });
    expect(readFileSync(join(isolation.worktreeRoot, 'file.txt'), 'utf8')).toBe('after\n');
    // Rollback restores the source, not disposable task worktree edits.
    git(isolation.worktreeRoot, 'checkout', '--', 'file.txt');

    const discarded = await registry.call(
      'isolation_discard',
      { id: isolation.id },
      { principal: LOOPBACK_DASHBOARD_ADMIN_PRINCIPAL },
    );
    expect(discarded).toMatchObject({ ok: true, data: { isolation: { state: 'discarded' } } });
  });
});
