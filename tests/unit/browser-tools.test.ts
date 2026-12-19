import { describe, expect, it, vi } from 'vitest';
import {
  browserTools,
  playwrightCapabilityHint,
  resolvePlaywrightToolName,
} from '../../src/tools/browser-tools.js';
import type { ToolContext } from '../../src/core/types.js';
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

  it('caches listTools with single-flight deduplication and invalidates on args change or tool errors', async () => {
    const clickTool = byName.get('browser_click')!;
    let currentArgs = ['playwright.mjs', '--isolated'];
    let failNextCall = false;

    const listTools = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return [
        {
          name: 'browser_click',
          inputSchema: {
            type: 'object',
            properties: {
              element: { type: 'string' },
              target: { type: 'string' },
            },
          },
        },
      ];
    });
    const callTool = vi.fn(async () => {
      if (failNextCall) {
        failNextCall = false;
        throw new Error('Unknown tool: browser_click');
      }
      return { content: [{ type: 'text', text: 'clicked' }] };
    });

    const mockClient = { listTools, callTool };
    const mockAdapters = {
      isEnabled: vi.fn(() => true),
      definition: vi.fn(() => ({ enabled: true, command: 'node', args: [...currentArgs] })),
      ensure: vi.fn(async () => mockClient),
    };
    const ctx: ToolContext = {
      projectRoot: '/tmp/test',
      config: {} as ToolContext['config'],
      container: { adapters: mockAdapters },
    };

    // 3 parallel targeted calls share a single in-flight listTools request.
    const parallel = await Promise.all([
      clickTool.handler({ element: 'Submit 1', ref: 'e1' }, ctx),
      clickTool.handler({ element: 'Submit 2', ref: 'e2' }, ctx),
      clickTool.handler({ element: 'Submit 3', ref: 'e3' }, ctx),
    ]);
    expect(parallel.every((item) => item.ok)).toBe(true);
    expect(listTools).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledTimes(3);

    // Subsequent sequential call hits the TTL cache.
    const cached = await clickTool.handler({ element: 'Submit 4', ref: 'e4' }, ctx);
    expect(cached.ok).toBe(true);
    expect(listTools).toHaveBeenCalledTimes(1);

    // Changing adapter args invalidates the cache.
    currentArgs = ['playwright.mjs', '--isolated', '--device', 'iPhone 15'];
    const afterArgsChange = await clickTool.handler({ element: 'Submit 5', ref: 'e5' }, ctx);
    expect(afterArgsChange.ok).toBe(true);
    expect(listTools).toHaveBeenCalledTimes(2);

    // A tool-not-found / connection error invalidates the cache for the next call.
    failNextCall = true;
    const failed = await clickTool.handler({ element: 'Submit 6', ref: 'e6' }, ctx);
    expect(failed.ok).toBe(false);
    const recovered = await clickTool.handler({ element: 'Submit 7', ref: 'e7' }, ctx);
    expect(recovered.ok).toBe(true);
    expect(listTools).toHaveBeenCalledTimes(3);
  });

  it('cancels browser calls immediately on an aborted signal and propagates live signals to callTool', async () => {
    const snapshotTool = byName.get('browser_snapshot')!;
    const auditTool = byName.get('browser_accessibility_audit')!;
    const visualCompareTool = byName.get('browser_visual_compare')!;
    const emulateTool = byName.get('browser_emulate')!;

    const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'snapshot-ok' }] }));
    const ensure = vi.fn(async () => ({ listTools: vi.fn(), callTool }));
    const applyEmulation = vi.fn();
    const mockAdapters = {
      isEnabled: vi.fn(() => true),
      definition: vi.fn(() => ({ enabled: true, command: 'node', args: ['playwright.mjs'] })),
      ensure,
    };

    const abortedController = new AbortController();
    abortedController.abort();
    const abortedCtx: ToolContext = {
      projectRoot: '/tmp/test',
      config: {} as ToolContext['config'],
      control: { signal: abortedController.signal },
      container: { adapters: mockAdapters, browserEmulation: { apply: applyEmulation } },
    };

    for (const result of [
      await snapshotTool.handler({}, abortedCtx),
      await auditTool.handler({}, abortedCtx),
      await visualCompareTool.handler({ baselineId: `art_${'a'.repeat(64)}` }, abortedCtx),
      await emulateTool.handler({ preset: 'desktop' }, abortedCtx),
    ]) {
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/cancelled/i);
    }
    expect(ensure).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
    expect(applyEmulation).not.toHaveBeenCalled();

    // Live signal is threaded into client.callTool(..., { signal }).
    const liveController = new AbortController();
    const liveCtx: ToolContext = {
      projectRoot: '/tmp/test',
      config: {} as ToolContext['config'],
      control: { signal: liveController.signal },
      container: { adapters: mockAdapters },
    };
    const liveResult = await snapshotTool.handler({}, liveCtx);
    expect(liveResult.ok).toBe(true);
    expect(callTool).toHaveBeenCalledWith('browser_snapshot', {}, { signal: liveController.signal });
  });

  it('resolves @playwright/mcp@0.0.87 tool aliases and capability hints without breaking legacy names', () => {
    expect(resolvePlaywrightToolName('browser_set_viewport')).toBe('browser_resize');
    expect(resolvePlaywrightToolName('browser_resize')).toBe('browser_resize');
    expect(resolvePlaywrightToolName('browser_tabs')).toBe('browser_tabs');
    expect(resolvePlaywrightToolName('browser_pdf')).toBe('browser_pdf_save');
    expect(resolvePlaywrightToolName('browser_screenshot')).toBe('browser_take_screenshot');
    expect(playwrightCapabilityHint('browser_pdf_save')).toBe('pdf');
    expect(playwrightCapabilityHint('browser_mouse_click_xy')).toBe('vision');
    expect(playwrightCapabilityHint('browser_verify_element_visible')).toBe('testing');
    expect(playwrightCapabilityHint('browser_tabs')).toBeNull();
  });
});
