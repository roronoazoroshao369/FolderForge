import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import { workspaceTools } from '../../src/tools/workspace-tools.js';
import { cleanupIsolatedFixtures, isolatedFixture } from '../integration/fixtures.js';

afterEach(cleanupIsolatedFixtures);

describe('workspace_list Python package-manager hints', () => {
  it.each([
    { label: 'requirements file', markers: ['requirements.txt'], pip: true },
    { label: 'both Python package markers', markers: ['requirements.txt', 'pyproject.toml'], pip: true },
    { label: 'directory named requirements.txt', markers: [], pip: false },
  ])('reports the marker hint once for $label', async ({ markers, pip }) => {
    const root = join(isolatedFixture(), 'project-under-test');
    mkdirSync(root);
    for (const marker of markers) writeFileSync(join(root, marker), '');
    if (!markers.length) mkdirSync(join(root, 'requirements.txt'));
    const container = new Container(defaultConfig(root));
    const registry = new ToolRegistry(container);
    registry.registerAll(workspaceTools());
    expect((await registry.call('workspace_activate', { path: root })).ok).toBe(true);

    const result = await registry.call('workspace_list', {});
    expect(result).toMatchObject({
      ok: true,
      data: { workspaces: [{
        root, current: true,
        languageHints: pip ? ['python'] : [],
        packageManagers: pip ? ['pip'] : [],
      }] },
    });
  });
});
