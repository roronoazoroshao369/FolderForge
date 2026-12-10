import { mkdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import { workspaceTools } from '../../src/tools/workspace-tools.js';
import { cleanupIsolatedFixtures, isolatedFixture } from '../integration/fixtures.js';

afterEach(cleanupIsolatedFixtures);

function setup(root: string) {
  const config = loadConfig({ projectRoot: root });
  config.adapters.serena.enabled = false;
  config.adapters.playwright.enabled = false;
  const container = new Container(config);
  const registry = new ToolRegistry(container);
  registry.registerAll(workspaceTools());
  return {
    registry, workspace: container.workspace,
    health: () => registry.callAgent('workspace_health', {}),
  };
}

describe('workspace_health gitRepo provenance', () => {
  it('labels the cached marker, fallback and limits in the agent-facing description', () => {
    const { registry } = setup(isolatedFixture());
    const description = registry.listAgentActive().find(tool => tool.name === 'workspace_health')?.description;
    expect(description).toMatch(/gitRepo.*\.git.*first activation/i);
    expect(description).toMatch(/false.*no active workspace/i);
    expect(description).toMatch(/not a live Git check/i);
  });

  it('keeps the first activation observation until a new session, not the current marker', async () => {
    const root = isolatedFixture();
    const marker = join(root, '.git');
    const { workspace, health } = setup(root);
    mkdirSync(marker);
    workspace.activate(root); // Re-selecting the live session does not refresh it.
    expect(await health()).toMatchObject({ ok: true, data: { gitRepo: false } });

    workspace.deactivate(root);
    workspace.activate(root); // New session observes the ordinary directory.
    rmdirSync(marker);
    expect(await health()).toMatchObject({ ok: true, data: { gitRepo: true } });

    workspace.deactivate(root);
    writeFileSync(marker, 'synthetic marker, not a Git repository');
    expect(await health()).toMatchObject({ ok: true, data: { gitRepo: false } });
    workspace.activate(root);
    expect(await health()).toMatchObject({ ok: true, data: { gitRepo: true } });
  });
});
