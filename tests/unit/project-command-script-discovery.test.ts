import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ToolContext } from '../../src/core/types.js';
import { buildTools } from '../../src/tools/build-tools.js';

describe('project_detect_commands package script discovery', () => {
  const detect = buildTools().find(tool => tool.name === 'project_detect_commands')!;
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'folderforge-script-discovery-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  async function report(scripts: Record<string, unknown>) {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts }));
    return detect.handler({}, { projectRoot: root } as ToolContext);
  }

  it('does not advertise blank or nonstring scripts as available commands', async () => {
    expect(await report({
      dev: ' \t\n', start: true, build: ['example'], lint: { command: 'example' },
      test: '', typecheck: '  tsc --noEmit ',
    })).toEqual({ ok: true, data: { packageManager: 'npm', scripts: { typecheck: 'npm run typecheck' } } });
  });

  it.each([
    ['npm', 'package-lock.json'],
    ['pnpm', 'pnpm-lock.yaml'],
    ['yarn', 'yarn.lock'],
  ])('keeps declared preview commands for %s without starting them', async (manager, lock) => {
    writeFileSync(join(root, lock), '');
    expect(await report({ start: '  start-preview  ', dev: 'dev-preview', unrelated: 'ignored' }))
      .toEqual({ ok: true, data: { packageManager: manager, scripts: {
        dev: `${manager} run dev`, start: `${manager} run start`,
      } } });
  });
});
