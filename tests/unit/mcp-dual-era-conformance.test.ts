import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

const runner = 'scripts/mcp-dual-era-conformance.mjs';

it('credits only the named conformance file with every assertion executed', () => {
  const root = mkdtempSync(join(tmpdir(), 'ff-g59-evidence-'));
  try {
    const write = (file: string, contents: string) => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), contents);
    };
    mkdirSync(join(root, 'scripts'));
    copyFileSync(runner, join(root, runner));
    copyFileSync('package-lock.json', join(root, 'package-lock.json'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.com',
      'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'fixture'], { cwd: root });

    // Run the pinned Vitest on tiny inputs. The last two cases simulate a
    // launcher silently exiting and selecting a different passing file.
    write('vitest.config.mjs', 'export default { test: { globals: true } };');
    write('node_modules/vitest/vitest.mjs', [
      "if (process.argv[3].endsWith('oauth-http.test.ts')) process.exit(0);",
      "if (process.argv[3].endsWith('mcp-modern-http-headers.test.ts')) process.argv[3] = 'tests/integration/mcp-dual-era-client.test.ts';",
      "await import(" + JSON.stringify(pathToFileURL(resolve('node_modules/vitest/vitest.mjs')).href) + ");",
    ].join('\n'));
    const pass = "test('reads', () => console.log('Tests PRIVATE_FIXTURE_LOG'));";
    const skip = "test.skip('not executed', () => {});";
    write('tests/integration/mcp-dual-era-client.test.ts', pass);
    write('tests/integration/mcp-modern-http.test.ts', pass + skip);
    write('tests/integration/mcp-modern-core.test.ts', skip);
    write('tests/integration/http-session-lifecycle.test.ts', "test.todo('not executed');");
    const result = spawnSync(process.execPath, [runner, '--output', 'receipt.json'], { cwd: root, encoding: 'utf8' });
    if (result.error) throw result.error;
    const raw = readFileSync(join(root, 'receipt.json'), 'utf8');
    const report = JSON.parse(raw);
    expect(report.source.workingTreeDirty).toBe(true);
    expect(report.checks.map((row: { evidence: { exitCode: number } }) => row.evidence.exitCode))
      .toEqual([0, 0, 0, 0, 0, 0]);
    expect(report.checks.map((row: { status: string }) => row.status))
      .toEqual(['PASS', 'SKIP', 'SKIP', 'SKIP', 'UNAVAILABLE', 'UNAVAILABLE']);
    expect(report.summary).toEqual({ passed: 1, failed: 0, skipped: 3, unavailable: 2, notRun: 6 });
    expect(result.status).toBe(1);
    expect(raw + result.stdout + result.stderr).not.toContain('PRIVATE_FIXTURE_LOG');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it('never attributes an archive to the enclosing checkout or launches suites without its own HEAD', () => {
  const parent = mkdtempSync(join(tmpdir(), 'ff-g59-outer-'));
  try {
    const root = join(parent, 'archive');
    mkdirSync(join(root, 'scripts'), { recursive: true });
    copyFileSync(runner, join(root, runner));
    copyFileSync('package-lock.json', join(root, 'package-lock.json'));
    const marker = join(root, 'started');
    const receipt = join(root, 'receipt.json');
    mkdirSync(join(root, 'node_modules/vitest'), { recursive: true });
    writeFileSync(join(root, 'node_modules/vitest/vitest.mjs'),
      "import { writeFileSync } from 'node:fs'; writeFileSync('started', 'yes');");
    const missing = spawnSync(process.execPath, [runner, '--output', receipt], {
      cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: parent },
    });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('requires its own Git checkout');
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(receipt)).toBe(false);
    execFileSync('git', ['init', '-q'], { cwd: parent });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.com',
      'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'outer'], { cwd: parent });
    writeFileSync(receipt, 'prior receipt');
    const nested = spawnSync(process.execPath, [runner, '--output', receipt], { cwd: root, encoding: 'utf8' });
    expect(nested.status).toBe(1);
    expect(nested.stderr).toContain('requires its own Git checkout');
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(receipt, 'utf8')).toBe('prior receipt');
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

it('accepts linked worktree aliases, records checkout dirtiness and rejects moving HEAD', () => {
  const parent = mkdtempSync(join(tmpdir(), 'ff-g59-linked-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: parent, encoding: 'utf8' }).trim();
    git('init', '-q');
    mkdirSync(join(parent, 'scripts'));
    copyFileSync(runner, join(parent, runner));
    copyFileSync('package-lock.json', join(parent, 'package-lock.json'));
    writeFileSync(join(parent, '.gitignore'), 'node_modules/\n');
    git('add', '.gitignore', runner, 'package-lock.json');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qm', 'fixture');
    const commit = git('rev-parse', 'HEAD');
    const linked = join(parent, 'linked');
    git('worktree', 'add', '-q', '--detach', linked, commit);
    const alias = join(parent, 'alias');
    symlinkSync(linked, alias, process.platform === 'win32' ? 'junction' : 'dir');
    mkdirSync(join(linked, 'node_modules/vitest'), { recursive: true });
    writeFileSync(join(linked, 'node_modules/vitest/vitest.mjs'), [
      "import { execFileSync } from 'node:child_process';",
      "if (process.env.TEST_MOVE_HEAD && process.argv[3].endsWith('mcp-dual-era-client.test.ts'))",
      "  execFileSync('git', ['-c','user.name=Fixture','-c','user.email=test@example.com',",
      "    'commit','--allow-empty','--no-gpg-sign','-qm','newer']);",
    ].join('\n'));
    const receipt = join(parent, 'receipt.json');
    const run = (move: boolean, output = receipt) => spawnSync(process.execPath, [
      '--preserve-symlinks-main', join(alias, runner), '--output', output,
    ], { cwd: parent, encoding: 'utf8', env: { ...process.env, TEST_MOVE_HEAD: move ? 'yes' : '' } });
    for (const invalid of ['   ', '--output']) expect(run(false, invalid).status).toBe(2);
    expect(run(false).status).toBe(1); // no test reports: all unavailable, not PASS
    const original = readFileSync(receipt, 'utf8');
    expect(JSON.parse(original)).toMatchObject({ source: { commit, workingTreeDirty: false }, summary: { unavailable: 6 } });
    const moved = run(true);
    expect(git('-C', linked, 'rev-parse', 'HEAD')).not.toBe(commit);
    expect(moved.status).toBe(1);
    expect(moved.stderr).toContain('checkout changed');
    expect(readFileSync(receipt, 'utf8')).toBe(original);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
