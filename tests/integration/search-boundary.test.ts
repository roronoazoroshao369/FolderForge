import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import type { ToolResult } from '../../src/core/types.js';

function setup(projectRoot: string) {
  const config = loadConfig({ projectRoot });
  config.policy.defaultMode = 'dev';
  const container = new Container(config);
  container.policy.setMode('dev');
  return buildRegistry(container);
}

function data<T>(result: ToolResult): T {
  expect(result.ok).toBe(true);
  return result.data as T;
}

describe('search_ast declaration names', () => {
  it.each([
    { path: 'legacy.rs', kind: 'type', text: '#[deprecated] pub type OldName = NewName;', exact: 'OldName', partial: 'ldNa' },
    { path: 'cache.js', kind: 'const', text: 'class Cache { #value = 1; count() { const visibleCount = this.#value; return visibleCount; } }', exact: 'visibleCount', partial: 'ibleC' },
    { path: 'math.py', kind: 'function', text: 'def computeValue(): pass  # def commentGhost()', exact: 'computeValue', partial: 'puteV' },
    { path: 'math.rb', kind: 'function', text: 'def computeValue(); end  # def commentGhost()', exact: 'computeValue', partial: 'puteV' },
    { path: 'math.sh', kind: 'function', text: 'function computeValue() { :; }  # function commentGhost()', exact: 'computeValue', partial: 'puteV' },
  ])('interprets hash markers for the language in $path', async ({ path, kind, text, exact, partial }) => {
    const workspace = mkdtempSync(join(tmpdir(), 'ff-search-ast-hash-'));
    try {
      writeFileSync(join(workspace, path), text);
      const registry = setup(workspace);
      const find = async (name: string) => data(await registry.call('search_ast', { name, kind, glob: path }));
      for (const name of [exact, partial]) {
        expect(await find(name)).toEqual({ count: 1, matches: [{ file: path, line: 1, kind, text }] });
      }
      expect(await find('Ghost')).toEqual({ count: 0, matches: [] });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });


  it('matches exact and partial names literally and case-sensitively on declarations only', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'ff-search-ast-names-'));
    try {
      const lines = [
        'export function renderFrame() {}',
        'export function update() {} // function noteFrame() {}',
        '// function commentedFrame() {}',
        'export const FrameCount = 2;',
        'function preview() {} function drawFrame() {}',
        'const sample = "function stringFrame() {}";',
      ];
      writeFileSync(join(workspace, 'scene.ts'), lines.join('\n'));
      const registry = setup(workspace);
      const find = async (name: string, kind = 'function') => data<{
        count: number; matches: Array<{ file: string; line: number; kind: string; text: string }>;
      }>(await registry.call('search_ast', { name, kind, glob: 'scene.ts' }));
      const hit = (line: number, kind = 'function') => ({ file: 'scene.ts', line, kind, text: lines[line - 1] });
      expect(await find('renderFrame')).toEqual({ count: 1, matches: [hit(1)] });
      expect(await find('Frame')).toEqual({ count: 2, matches: [hit(1), hit(5)] });
      expect(await find('rameC', 'const')).toEqual({ count: 1, matches: [hit(4, 'const')] });
      for (const name of ['frame', 'missing', 'commentedFrame', 'Fr.me']) {
        expect(await find(name)).toEqual({ count: 0, matches: [] });
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('search tool workspace boundary', () => {
  let workspace: string;
  let outside: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ff-search-workspace-'));
    outside = mkdtempSync(join(tmpdir(), 'ff-search-outside-'));
    mkdirSync(join(workspace, 'src'), { recursive: true });
    writeFileSync(join(workspace, 'src', 'local.ts'), 'export const LOCAL_MARKER = true;\n');
    writeFileSync(
      join(outside, 'outside.ts'),
      'export const OUTSIDE_ESCAPE_MARKER = true;\n'
    );
    symlinkSync(
      outside,
      join(workspace, 'linked-outside'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('does not enumerate or read files through nested symlinks', async () => {
    const registry = setup(workspace);
    await registry.call('workspace_activate', { path: workspace });

    const files = data<{ matches: string[] }>(
      await registry.call('search_files', { glob: '**/*.ts' })
    );
    expect(files.matches).toContain('src/local.ts');
    expect(files.matches).not.toContain('linked-outside/outside.ts');

    const text = data<{ count: number }>(
      await registry.call('search_text', {
        query: 'OUTSIDE_ESCAPE_MARKER',
        glob: '**/*.ts',
      })
    );
    expect(text.count).toBe(0);

    const ast = data<{ count: number }>(
      await registry.call('search_ast', {
        name: 'OUTSIDE_ESCAPE_MARKER',
        kind: 'const',
        glob: '**/*.ts',
      })
    );
    expect(ast.count).toBe(0);

    const context = data<{ results: Array<{ path: string; snippets: string[] }> }>(
      await registry.call('code_context', {
        query: 'OUTSIDE_ESCAPE_MARKER',
        glob: '**/*.ts',
      })
    );
    expect(context.results.every((entry) => !entry.path.startsWith('linked-outside/'))).toBe(true);
    expect(JSON.stringify(context.results)).not.toContain('OUTSIDE_ESCAPE_MARKER');
  });

  it.skipIf(process.platform === 'win32')(
    'ignores symlinked project manifests and verification scripts',
    async () => {
      writeFileSync(
        join(outside, 'package.json'),
        JSON.stringify({
          name: 'outside-injected-project',
          scripts: { test: 'node outside-payload.js' },
        })
      );
      symlinkSync(join(outside, 'package.json'), join(workspace, 'package.json'), 'file');
      const registry = setup(workspace);
      await registry.call('workspace_activate', { path: workspace });

      const analysis = data<{
        name: string;
        commands: { packageManager: string | null; scripts: Record<string, string> };
        manifests: string[];
      }>(await registry.call('project_analyze', {}));
      expect(analysis.name).not.toBe('outside-injected-project');
      expect(analysis.commands).toEqual({ packageManager: null, scripts: {} });
      expect(analysis.manifests).not.toContain('package.json');

      const verification = data<{
        packageManager: string | null;
        plan: Array<{ check: string; command: string | null; status: string }>;
      }>(
        await registry.call('project_verify', {
          action: 'plan',
          checks: ['test'],
        })
      );
      expect(verification.packageManager).toBeNull();
      expect(verification.plan).toContainEqual({
        check: 'test',
        command: null,
        status: 'unavailable',
      });
    }
  );
});
