import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';

describe('package manager discovery without a scripts field', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'folderforge-manager-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it.each([
    { manager: 'npm', lock: '' },
    { manager: 'npm', lock: 'package-lock.json' },
    { manager: 'yarn', lock: 'yarn.lock' },
    { manager: 'pnpm', lock: 'pnpm-lock.yaml' },
  ])('reports $manager with lock "$lock" without offering a test command', async ({ manager, lock }) => {
    if (lock) writeFileSync(join(root, lock), '');
    const manifest = join(root, 'package.json');
    writeFileSync(manifest, JSON.stringify({ name: 'fixture' }));
    const registry = buildRegistry(new Container(defaultConfig(root)));
    expect((await registry.call('workspace_activate', { path: root })).ok).toBe(true);
    const commands = { packageManager: manager, scripts: {} };
    const analysis = await registry.call('project_analyze', {});
    expect(analysis).toMatchObject({ ok: true, data: { packageManagers: [manager], git: { repository: false } } });
    expect.soft(analysis.data).toMatchObject({ commands });
    expect.soft(await registry.call('workspace_health', {})).toMatchObject({
      ok: true, data: { packageManager: manager, commandsDetected: [] },
    });
    const detected = await registry.call('project_detect_commands', {});
    expect(detected.ok).toBe(true);
    expect.soft(detected.data).toEqual(commands);
    expect.soft(await registry.call('project_verify', { action: 'plan', checks: ['test'] })).toMatchObject({
      ok: true, data: {
        dryRun: true, packageManager: manager,
        plan: [{ check: 'test', command: null, status: 'unavailable' }],
      },
    });

    writeFileSync(manifest, JSON.stringify({ name: 'fixture', scripts: {} }));
    expect(await registry.call('project_detect_commands', {})).toMatchObject({ ok: true, data: commands });
  });

  it.each([
    ['pyproject.toml', 'pip', 'pytest'],
    ['requirements.txt', 'pip', 'pytest'],
    ['go.mod', 'go', 'go test ./...'],
    ['Cargo.toml', 'cargo', 'cargo test'],
    ['Makefile', 'make', 'make test'],
  ])('preserves the existing %s command fallback', async (marker, manager, test) => {
    writeFileSync(join(root, 'package.json'), '{}');
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    writeFileSync(join(root, marker), '');
    const registry = buildRegistry(new Container(defaultConfig(root)));
    expect(await registry.call('project_detect_commands', {})).toMatchObject({
      ok: true, data: { packageManager: manager, scripts: { test } },
    });
  });

  it.each(['{', 'null', 'true', '[]', '"test"'])('ignores invalid package object %s', async manifest => {
    writeFileSync(join(root, 'package.json'), manifest);
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    const registry = buildRegistry(new Container(defaultConfig(root)));
    expect(await registry.call('project_detect_commands', {})).toMatchObject({
      ok: true, data: { packageManager: null, scripts: {} },
    });
  });
});
