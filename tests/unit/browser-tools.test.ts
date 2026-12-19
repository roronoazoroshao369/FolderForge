import { describe, expect, it } from 'vitest';
import { browserTools } from '../../src/tools/browser-tools.js';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry, resolveActiveTools, TASK_PRESETS } from '../../src/tools/index.js';
import { isolatedFixture } from '../integration/fixtures.js';

describe('browser tool surface', () => {
  const tools = browserTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  it('exposes viewport resizing for responsive UI tests', () => {
    const tool = byName.get('browser_set_viewport');
    expect(tool).toBeDefined();
    expect(tool?.risk).toBe('MEDIUM');
    expect(tool?.mutates).toBe(true);
    expect(tool?.inputSchema).toMatchObject({
      type: 'object',
      required: ['width', 'height'],
      properties: {
        width: { type: 'integer', minimum: 1, maximum: 10000 },
        height: { type: 'integer', minimum: 1, maximum: 10000 },
      },
    });
  });

  it('advertises the complete Playwright screenshot inputs', () => {
    const properties = byName.get('browser_screenshot')?.inputSchema.properties as
      | Record<string, unknown>
      | undefined;
    expect(properties).toBeDefined();
    expect(Object.keys(properties ?? {})).toEqual([
      'type',
      'filename',
      'element',
      'ref',
      'fullPage',
    ]);
  });

  it('advertises every tool in selected vibe-lite groups without dropping tools by count', () => {
    const config = loadConfig({ projectRoot: isolatedFixture() });
    const registry = buildRegistry(new Container(config));
    const active = resolveActiveTools(registry, { preset: 'vibe-lite' });

    expect(active).not.toBeNull();
    expect(active!.length).toBeGreaterThan(50);
    const selectedGroups = new Set(['workflow', 'agent', 'file', 'search', 'code', 'terminal', 'build', 'git', 'process', 'browser']);
    const selected = registry.listAll().filter((tool) => selectedGroups.has(tool.group));
    for (const tool of selected) {
      expect(active, `${tool.name} missing from vibe-lite`).toContain(tool.name);
    }
    expect(active).toEqual(expect.arrayContaining(['workspace_status', 'workspace_activate']));

    // Explicit enable/disable remains an owner-selected scope, not a count quota.
    const scoped = resolveActiveTools(registry, {
      preset: 'vibe-lite',
      enabled: ['run_coverage'],
      disabled: ['file_write'],
    });
    expect(scoped).toContain('run_coverage');
    expect(scoped).not.toContain('file_write');
    for (const tool of selected.filter((tool) => tool.name !== 'file_write')) {
      expect(scoped, `${tool.name} evicted`).toContain(tool.name);
    }
    expect(scoped).not.toContain('db_write');
  });

  it('routes the complete browser workflow through the run_ui task preset', () => {
    for (const tool of tools) {
      expect(TASK_PRESETS.run_ui, `${tool.name} missing from run_ui`).toContain(tool.name);
    }
    expect(TASK_PRESETS.run_ui).toEqual(
      expect.arrayContaining(['process_start', 'process_read', 'process_stop'])
    );
  });
});
