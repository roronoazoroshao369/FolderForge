import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

it('credits only the named conformance file with every assertion executed', () => {
  const root = mkdtempSync(join(tmpdir(), 'ff-g59-evidence-'));
  try {
    const write = (file: string, contents: string) => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), contents);
    };
    const runner = 'scripts/mcp-dual-era-conformance.mjs';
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
