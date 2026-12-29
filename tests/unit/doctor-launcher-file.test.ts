import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDoctor } from '../../src/doctor/index.js';

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawnSync: vi.fn(),
}));

describe('Doctor launcher file resolution', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'folderforge-launcher-'));
    vi.mocked(spawnSync).mockReset().mockReturnValue({
      pid: 0, output: [], stdout: 'fixture-version', stderr: '', status: 0, signal: null,
    });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function inspect(command: string, path = '') {
    writeFileSync(join(root, 'folderforge.yaml'), [
      'adapters:', '  desktopCommander:', '    enabled: true', `    command: ${JSON.stringify(command)}`, '    args: []',
    ].join('\n'));
    const report = await runDoctor({
      projectRoot: root, env: { PATH: path, PATHEXT: '.CMD' },
      // The capability inventory has its own probes, independent of launcher resolution.
      capabilityDeps: { exec: () => ({ ok: false, stdout: '', stderr: '', status: 1 }) },
      portProbe: async () => ({ ok: true, evidence: 'fixture' }), binaryProbe: () => false,
      playwrightProbe: () => ({ packagePath: '', executablePath: '', exists: false }),
      adapterProbe: async () => ({ command, args: [], cwd: root, source: 'custom', tools: 1 }),
    });
    return (id: string) => report.findings.find((item) => item.id === id);
  }

  it('rejects an explicit directory even with a separately successful handshake fixture', async () => {
    const dir = join(root, 'launcher');
    mkdirSync(dir);
    const item = await inspect(dir);
    expect(item('adapter.desktopCommander')).toMatchObject({ status: 'fail', severity: 'error' });
    expect(item('adapter.desktopCommander.handshake')).toMatchObject({ status: 'pass' });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('accepts an executable regular file', async () => {
    const file = join(root, 'launcher');
    writeFileSync(file, 'fixture', { mode: 0o700 });
    expect((await inspect(file))('adapter.desktopCommander')?.status).toBe('pass');
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('still rejects a regular file without execute permission', async () => {
    const file = join(root, 'launcher');
    writeFileSync(file, 'fixture', { mode: 0o600 });
    expect((await inspect(file))('adapter.desktopCommander')?.status).toBe('fail');
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('accepts a symlink to an executable regular file', async ({ skip }) => {
    const file = join(root, 'target'), link = join(root, 'launcher');
    writeFileSync(file, 'fixture', { mode: 0o700 });
    try {
      symlinkSync(file, link, 'file');
    } catch (error) {
      if (process.platform === 'win32' && ['EACCES', 'EPERM', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        skip('File symlinks unavailable');
        return;
      }
      throw error;
    }
    expect((await inspect(link))('adapter.desktopCommander')?.status).toBe('pass');
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('skips a directory on PATH and keeps the first regular executable in PATH order', async () => {
    const dirs = ['first', 'second', 'third'].map((entry) => join(root, entry));
    for (const dir of dirs) mkdirSync(dir);
    const launcher = process.platform === 'win32' ? 'npm.CMD' : 'npm';
    const expected = join(root, 'second', launcher);
    mkdirSync(join(root, 'first', launcher));
    writeFileSync(expected, 'fixture', { mode: 0o700 });
    writeFileSync(join(root, 'third', launcher), 'fixture', { mode: 0o700 });
    const item = await inspect('npm', dirs.join(delimiter));
    expect(item('adapter.desktopCommander')?.status).toBe('pass');
    expect(item('package-manager.npm')?.evidence).toContain(expected);
    // The real version probe is mocked; its selected path observes resolution without executing a fixture.
    expect(spawnSync).toHaveBeenCalledTimes(1);
    if (process.platform === 'win32') {
      expect(spawnSync).toHaveBeenCalledWith(
        'cmd.exe', ['/d', '/s', '/c', `""${expected}" "--version""`],
        expect.objectContaining({ windowsVerbatimArguments: true }),
      );
    } else {
      expect(spawnSync).toHaveBeenCalledWith(expected, ['--version'], expect.any(Object));
    }
  });
});
