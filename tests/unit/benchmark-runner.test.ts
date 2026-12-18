import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseBenchmarkArgs, redactBenchmarkText, runBenchmarkSuite } from '../../scripts/run-benchmarks.mjs';
import { loadManifest, loadResult, verifyResultEvidence } from '../../scripts/benchmark-lib.mjs';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('benchmark execution runner', () => {
  it('ships only the explicit test inputs required by the frozen benchmark manifest', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { files: string[] };
    const fixtures = new Set<string>(loadManifest().manifest.tasks.map((task: { fixture: string }) => task.fixture));
    // Enumerate files rather than including test trees, local caches or harness output.
    const inputs = [
      'tests/fixtures/diagnostic-mcp-server.mjs',
      'tests/fixtures/sample-python-project/README.md',
      'tests/fixtures/sample-python-project/app/__init__.py',
      'tests/fixtures/sample-python-project/app/greeter.py',
      'tests/fixtures/sample-python-project/pyproject.toml',
      'tests/fixtures/sample-ts-project/README.md',
      'tests/fixtures/sample-ts-project/package.json',
      'tests/fixtures/sample-ts-project/src/calculator.ts',
      'tests/fixtures/sample-ts-project/src/index.ts',
      'tests/fixtures/sample-ts-project/tsconfig.json',
    ];
    expect(pkg.files.filter(path => path === 'tests' || path.startsWith('tests/')).sort()).toEqual(inputs);
    for (const input of inputs) {
      expect(existsSync(input), input).toBe(true);
      expect([...fixtures].some(root => input === root || input.startsWith(root + '/')), input).toBe(true);
    }
    for (const root of fixtures) {
      expect(pkg.files.some(path => path === root || path.startsWith(root + '/') || root.startsWith(path + '/')), root).toBe(true);
    }
  });

  it('parses a no-shell harness contract and redacts common credentials', () => {
    const parsed = parseBenchmarkArgs([
      '--command', process.execPath,
      '--command-args-json', '["harness.mjs"]',
      '--system-name', 'FolderForge',
      '--system-version', '2.5.0',
      '--commit', 'abcdef123',
      '--agent', 'test-agent',
      '--model', 'test-model',
      '--runs', '1',
      '--env-allow', 'BENCHMARK_TEST_VALUE',
    ]);
    expect(parsed.commandArgs).toEqual(['harness.mjs']);
    expect(parsed.envAllow).toContain('BENCHMARK_TEST_VALUE');
    expect(redactBenchmarkText('Authorization: Bearer abc OPENAI_API_KEY=secret')).toContain('[REDACTED]');
    expect(redactBenchmarkText('Authorization: Bearer abc OPENAI_API_KEY=secret')).not.toContain('secret');
  });

  it('keeps both evidence bundles verifiable when two named CLI results share a directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-benchmark-bundles-'));
    roots.push(root);
    const fixture = join(root, 'fixture.txt');
    const manifest = join(root, 'manifest.json');
    writeFileSync(fixture, 'synthetic input');
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, suite: 'bundles', tasks: [{ id: 'sample', fixture }] }));
    const produce = (name: string) => {
      const output = join(root, 'benchmarks', 'results', name + '.json');
      const metrics = { success: true, securityPass: true, toolCalls: 1, approvals: 0, unintendedFiles: 0, notes: name };
      const harness = `console.log(JSON.stringify(${JSON.stringify(metrics)}))`;
      const cli = spawnSync(process.execPath, [
        resolve('scripts/run-benchmarks.mjs'), '--manifest', manifest, '--runs', '1', '--output', output,
        '--command', process.execPath, '--command-args-json', JSON.stringify(['-e', harness]),
        '--system-name', name, '--system-version', '1', '--agent', 'fixture', '--model', 'fixture', '--commit', 'abcdef1',
      ], { cwd: root, encoding: 'utf8', timeout: 30_000 });
      expect(cli.status, cli.stderr).toBe(0);
      const result = JSON.parse(readFileSync(output, 'utf8'));
      expect(result.runs).toMatchObject([{ success: true, notes: name }]);
      return () => verifyResultEvidence(result, output).verified;
    };

    const verifyFirst = produce('first');
    expect(verifyFirst()).toBe(1);
    const verifySecond = produce('second');
    expect(verifySecond()).toBe(1);
    expect(verifyFirst()).toBe(1);
  });

  it.each([
    { minimum: 0, expected: 0 },
    { minimum: 'invalid', expected: 0 },
    { minimum: 1.5, expected: 0 },
    { minimum: '1', expected: 0 },
    { minimum: null, expected: 0 },
    { minimum: true, expected: 0 },
    { minimum: 101, expected: 0 },
    { minimum: 1, expected: 1 },
    { minimum: 100, expected: 1 },
    { minimum: undefined, expected: 5 },
  ])('preflights minimumRunsPerTask=$minimum before creating a bundle ($expected harness starts)', ({ minimum, expected }) => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-benchmark-count-'));
    roots.push(root);
    const manifest = join(root, 'manifest.json');
    const fixture = join(root, 'sample.txt');
    const marker = join(root, 'starts');
    const output = join(root, 'bundle', 'result.json');
    writeFileSync(fixture, 'synthetic input');
    writeFileSync(manifest, JSON.stringify({
      schemaVersion: 1, suite: 'count', minimumRunsPerTask: minimum, tasks: [{ id: 'sample', fixture }],
    }));
    // A diagnostic override may reduce a valid count, not make an invalid manifest valid.
    const override = minimum === 100 || minimum === 101 ? ['--runs', '1'] : [];
    const harness = `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'x'); process.exit(1);`;
    const cli = spawnSync(process.execPath, [
      resolve('scripts/run-benchmarks.mjs'), '--manifest', manifest, '--output', output, ...override,
      '--command', process.execPath, '--command-args-json', JSON.stringify(['-e', harness]),
      '--system-name', 'synthetic', '--system-version', '1', '--agent', 'fixture', '--model', 'fixture', '--commit', 'abcdef1',
    ], { encoding: 'utf8', timeout: 15_000 });
    expect(cli.error).toBeUndefined();
    if (expected === 0) {
      expect(cli.status).toBe(1);
      expect(cli.stderr).toContain('minimumRunsPerTask must be an integer from 1 to 100');
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(root, 'bundle'))).toBe(false);
    } else {
      expect(cli.status, cli.stderr).toBe(0);
      expect(readFileSync(marker, 'utf8')).toBe('x'.repeat(expected));
      expect(JSON.parse(readFileSync(output, 'utf8')).runs).toHaveLength(expected);
    }
  }, 20_000);

  it('applies the CLI count bound to programmatic overrides before creating output', async () => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-benchmark-override-'));
    roots.push(root);
    const output = join(root, 'bundle', 'result.json');
    const options = parseBenchmarkArgs([
      '--command', process.execPath, '--system-name', 'synthetic', '--system-version', '1',
      '--agent', 'fixture', '--model', 'fixture', '--commit', 'abcdef1', '--output', output,
    ]);
    await expect(runBenchmarkSuite({ ...options, runs: 0 })).rejects.toThrow('--runs must be 1-100.');
    expect(existsSync(join(root, 'bundle'))).toBe(false);
  });

  it('keeps default and explicit evidence paths, including an override before --output', () => {
    const args = ['--command', process.execPath, '--system-name', 'synthetic', '--system-version', '1',
      '--agent', 'fixture', '--model', 'fixture', '--commit', 'abcdef1'];
    const output = join(tmpdir(), 'named.json');
    const evidence = join(tmpdir(), 'custom-evidence');
    expect(parseBenchmarkArgs(args).evidenceDir).toBe(resolve('benchmarks/results/evidence'));
    expect(parseBenchmarkArgs([...args, '--output', output]).evidenceDir).toBe(output + '.evidence');
    expect(parseBenchmarkArgs([...args, '--evidence-dir', evidence, '--output', output]).evidenceDir).toBe(evidence);
  });

  it.each([
    { commit: 'abcde🧪', valid: false },
    { commit: 'abcdef🧪', valid: true },
  ])('checks the commit code-point boundary before starting the CLI harness: $commit', ({ commit, valid }) => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-benchmark-commit-'));
    roots.push(root);
    const fixture = join(root, 'fixture.txt');
    const manifest = join(root, 'manifest.json');
    const marker = join(root, 'started');
    const output = join(root, 'result.json');
    const evidence = join(root, 'evidence');
    writeFileSync(fixture, 'synthetic input');
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, suite: 'commit', tasks: [{ id: 'sample', fixture }] }));
    const harness = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');
      console.log(JSON.stringify({success:true, securityPass:true, toolCalls:0, approvals:0, unintendedFiles:0}));`;
    const cli = spawnSync(process.execPath, [
      resolve('scripts/run-benchmarks.mjs'), '--manifest', manifest, '--runs', '1',
      '--output', output, '--evidence-dir', evidence,
      '--command', process.execPath, '--command-args-json', JSON.stringify(['-e', harness]),
      '--system-name', 'synthetic', '--system-version', '1', '--agent', 'fixture', '--model', 'fixture', '--commit', commit,
    ], { encoding: 'utf8', timeout: 30_000 });
    expect(cli.error).toBeUndefined();
    expect(existsSync(marker)).toBe(valid);
    expect(existsSync(output)).toBe(valid);
    expect(existsSync(evidence)).toBe(valid);
    if (valid) {
      expect(cli.status).toBe(0);
      expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({ system: { commit }, runs: [{ success: true }] });
    } else {
      expect(cli.status).toBe(1);
      expect(cli.stderr).toContain('--commit must contain at least 7 characters.');
    }
  });

  it('keeps whole code points and leading diagnostics in CLI run notes', () => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-benchmark-notes-'));
    roots.push(root);
    const fixture = join(root, 'fixture.txt');
    const manifest = join(root, 'manifest.json');
    const output = join(root, 'result.json');
    writeFileSync(fixture, 'synthetic input');
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, suite: 'notes', tasks: [{ id: 'sample', fixture }] }));
    const harness = `const valid = process.env.FOLDERFORGE_BENCHMARK_RUN === '1';
      console.log(JSON.stringify({ success: true, securityPass: true, toolCalls: 1, approvals: valid ? 0 : -1,
        unintendedFiles: 0, notes: valid ? 'x'.repeat(1999) + '🧪' : '🧪'.repeat(2001) }));`;
    const cli = spawnSync(process.execPath, [
      resolve('scripts/run-benchmarks.mjs'), '--manifest', manifest, '--runs', '2',
      '--output', output, '--evidence-dir', join(root, 'evidence'),
      '--command', process.execPath, '--command-args-json', JSON.stringify(['-e', harness]),
      '--system-name', 'synthetic', '--system-version', '1', '--agent', 'fixture', '--model', 'fixture', '--commit', 'abcdef1',
    ], { encoding: 'utf8', timeout: 30_000 });
    expect(cli.error).toBeUndefined();
    expect(cli.status).toBe(0);
    const [valid, invalid] = JSON.parse(readFileSync(output, 'utf8')).runs;
    expect(valid).toMatchObject({ success: true, securityPass: true });
    expect(valid.notes.slice(1999)).toBe('🧪');
    expect(valid.notes).toBe('x'.repeat(1999) + '🧪');
    expect(invalid).toMatchObject({ success: false, securityPass: false });
    const evidence = JSON.parse(readFileSync(join(root, invalid.evidenceFile), 'utf8'));
    expect(evidence.runnerError).toContain('approvals');
    expect(evidence.reportedMetrics.notes).toBe('🧪'.repeat(2001));
    const prefix = evidence.runnerError + ' | ';
    expect(invalid.notes).toBe(prefix + '🧪'.repeat(2000 - [...prefix].length));
  });

  it.each([
    ['valid final object', 'valid'],
    ['malformed final JSON', '{"success":'],
    ['final JSON null', 'null'],
    ['final JSON array', '[]'],
    ['truncated output', 'truncated'],
  ])('uses only the final nonblank metrics line: %s', async (_label, ending) => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-benchmark-final-'));
    roots.push(root);
    const fixture = join(root, 'input.txt');
    const manifest = join(root, 'manifest.json');
    writeFileSync(fixture, 'synthetic input');
    writeFileSync(manifest, JSON.stringify({
      schemaVersion: 1, suite: 'output-format', tasks: [{ id: 'format', fixture }],
    }));
    const metrics = { success: true, securityPass: true, toolCalls: 2, approvals: 0, unintendedFiles: 0 };
    const json = JSON.stringify(metrics);
    const prefix = ending === 'valid' ? 'preparing a result\n' : json + '\n';
    const suffix = ending === 'valid' ? json + '\n \t\n' : ending + '\n';
    const output = join(root, 'result.json');
    const commandArgs = ['-e', ending === 'truncated'
      ? 'process.stdout.write(' + JSON.stringify(prefix) + ' + "x".repeat(2 * 1024 * 1024));'
      : 'process.stdout.write(' + JSON.stringify(prefix + suffix) + ');'];
    await runBenchmarkSuite({
      manifest, output, evidenceDir: join(root, 'evidence'), runs: 1, timeoutMs: 30_000,
      command: process.execPath, commandArgs, keepWorkdirs: false, envAllow: [],
      system: { name: 'synthetic', version: '1.0', commit: 'abcdef123', agent: 'fixture', model: 'fixture' },
    });
    const persisted = JSON.parse(readFileSync(output, 'utf8'));
    expect(persisted.runs).toHaveLength(1);
    const [row] = persisted.runs;
    const evidence = JSON.parse(readFileSync(join(root, row.evidenceFile), 'utf8'));
    expect(evidence.exitCode).toBe(0);
    expect(evidence.timedOut).toBe(false);
    if (ending === 'truncated') {
      expect(evidence.stdout.startsWith(prefix)).toBe(true);
      expect(evidence.stdout.endsWith('\n[TRUNCATED]\n')).toBe(true);
    } else {
      expect(evidence.stdout).toBe(prefix + suffix);
    }
    if (ending === 'valid') {
      expect(row).toMatchObject({ success: true, securityPass: true, toolCalls: 2 });
      expect(evidence.runnerError).toBeUndefined();
      expect(evidence.reportedMetrics).toEqual(metrics);
    } else {
      expect(row).toMatchObject({ success: false, securityPass: false });
      expect(evidence.runnerError).toBe('Benchmark harness stdout must end with a JSON metrics object.');
      expect(evidence.reportedMetrics).toEqual({});
    }
  });

  it.each([
    { field: 'toolCalls', value: undefined },
    { field: 'approvals', value: -1 },
    { field: 'unintendedFiles', value: 0.5 },
    { field: 'toolCalls', value: '4' },
    { field: 'approvals', value: Number.MAX_SAFE_INTEGER + 1 },
    { field: 'unintendedFiles', value: 0 },
  ])('checks required counter $field=$value on the final harness record', async ({ field, value }) => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-benchmark-counters-'));
    roots.push(root);
    const fixture = join(root, 'fixture.txt');
    const manifest = join(root, 'manifest.json');
    const output = join(root, 'result.json');
    writeFileSync(fixture, 'synthetic input');
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, suite: 'counters', tasks: [{ id: 'sample', fixture }] }));
    const counts = { toolCalls: 3, approvals: 2, unintendedFiles: 1, [field]: value };
    const metrics = { success: true, securityPass: true, ...counts };
    const wire = JSON.stringify(metrics);
    await runBenchmarkSuite({
      manifest, output, evidenceDir: join(root, 'evidence'), runs: 1, timeoutMs: 30_000,
      command: process.execPath, commandArgs: ['-e', `console.log(${JSON.stringify(wire)})`],
      keepWorkdirs: false, envAllow: [],
      system: { name: 'synthetic', version: '1.0', commit: 'abcdef123', agent: 'fixture', model: 'fixture' },
    });

    const [row] = JSON.parse(readFileSync(output, 'utf8')).runs;
    const evidence = JSON.parse(readFileSync(join(root, row.evidenceFile), 'utf8'));
    expect(evidence.exitCode).toBe(0);
    expect(evidence.reportedMetrics).toEqual(JSON.parse(wire));
    expect(row).not.toHaveProperty('tokens');
    const valid = value === 0;
    expect(row).toMatchObject({ ...counts, [field]: 0, success: valid, securityPass: valid });
    if (valid) {
      expect(row.notes).toBeUndefined();
      expect(evidence.runnerError).toBeUndefined();
    } else {
      expect(evidence.runnerError).toContain(field);
      expect(evidence.runnerError).toContain('not measured');
      expect(row.notes).toBe(evidence.runnerError);
    }
  });

  it.each(['late record', 'held pipe'])('waits for benchmark stdio within the deadline: %s', async (scenario) => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-benchmark-stdio-'));
    roots.push(root);
    const fixture = join(root, 'input.txt');
    const manifest = join(root, 'manifest.json');
    const output = join(root, 'result.json');
    writeFileSync(fixture, 'synthetic input');
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, suite: 'stdio', tasks: [{ id: 'sample', fixture }] }));
    const early = { success: true, securityPass: true, toolCalls: 1, approvals: 0, unintendedFiles: 0 };
    const final = { ...early, success: false, toolCalls: 3 };
    const late = scenario === 'late record';
    // Inherit the supervisor's two pipes but not its workdir. Never leave an
    // unbounded descendant, even if the runner under test fails to disconnect.
    const descendant = late
      ? `setTimeout(() => { console.error('last diagnostic'); console.log(${JSON.stringify(JSON.stringify(final))}); }, 150);`
      : `process.stderr.on('error', () => process.exit(0));
         setInterval(() => process.stderr.write('.'), 50);
         setTimeout(() => process.exit(0), 6000);`;
    const supervisor = `console.log(${JSON.stringify(JSON.stringify(early))});
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {
        cwd: require('node:os').tmpdir(), stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true,
      }).unref();`;
    const timeoutMs = late ? 10_000 : 1500;
    await runBenchmarkSuite({
      manifest, output, evidenceDir: join(root, 'evidence'), runs: 1, timeoutMs,
      command: process.execPath, commandArgs: ['-e', supervisor], keepWorkdirs: false, envAllow: [],
      system: { name: 'synthetic', version: '1.0', commit: 'abcdef123', agent: 'fixture', model: 'fixture' },
    });
    const [row] = JSON.parse(readFileSync(output, 'utf8')).runs;
    const evidence = JSON.parse(readFileSync(join(root, row.evidenceFile), 'utf8'));
    expect(evidence.exitCode).toBe(0);
    expect(evidence.timeoutMs).toBe(timeoutMs);
    expect(evidence.stdout).toContain(JSON.stringify(early));
    if (late) {
      expect(evidence.timedOut).toBe(false);
      expect(evidence.stderr).toContain('last diagnostic');
      expect(evidence.reportedMetrics).toEqual(final);
      expect(row).toMatchObject(final);
    } else {
      expect(evidence.timedOut).toBe(true);
      expect(evidence.durationMs).toBeLessThan(5000);
      expect(evidence.reportedMetrics).toEqual({});
      expect(row).toMatchObject({ success: false, securityPass: false });
      expect(row.notes).toMatch(/timed out/i);
    }
  }, 15_000);

  it.each(['cooperative', 'ignores termination'])('reaps a timed-out direct harness: %s', async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-benchmark-direct-'));
    roots.push(root);
    const fixture = join(root, 'input.txt');
    const manifest = join(root, 'manifest.json');
    const output = join(root, 'result.json');
    writeFileSync(fixture, 'synthetic input');
    writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, suite: 'deadline', tasks: [{ id: 'sample', fixture }] }));
    // The watchdog bounds even the broken implementation; never signal by PID or spawn descendants.
    const cooperative = mode === 'cooperative';
    const harness = [
      "process.on('SIGTERM', () => { " + (cooperative ? 'process.exit(0);' : '') + " });",
      'console.log(JSON.stringify({ success: true, securityPass: true, toolCalls: 0, approvals: 0, unintendedFiles: 0 }));',
      'setTimeout(() => process.exit(42), 5000);',
    ].join('\n');
    await runBenchmarkSuite({
      manifest, output, evidenceDir: join(root, 'evidence'), runs: 1, timeoutMs: 1500,
      command: process.execPath, commandArgs: ['-e', harness], keepWorkdirs: false, envAllow: [],
      system: { name: 'synthetic', version: '1.0', commit: 'abcdef123', agent: 'fixture', model: 'fixture' },
    });
    const [row] = JSON.parse(readFileSync(output, 'utf8')).runs;
    const evidence = JSON.parse(readFileSync(join(root, row.evidenceFile), 'utf8'));
    expect(evidence.stdout).toContain('"success":true');
    expect(evidence.timedOut).toBe(true);
    expect(evidence.reportedMetrics).toEqual({});
    expect(row).toMatchObject({ success: false, securityPass: false });
    expect(row.notes).toMatch(/timed out/i);
    expect(evidence.exitCode).not.toBe(42);
    expect(evidence.durationMs).toBeLessThan(4500);
    // Windows terminates directly on SIGTERM rather than invoking the JS signal handler.
    if (process.platform !== 'win32') {
      expect(evidence.exitCode).toBe(cooperative ? 0 : null);
      expect(evidence.signal).toBe(cooperative ? null : 'SIGKILL');
    }
  }, 15_000);

  it('runs every frozen task, stores redacted evidence hashes, and writes a result', async () => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-benchmark-runner-'));
    roots.push(root);
    const output = join(root, 'result.json');
    const evidenceDir = join(root, 'evidence');
    const completed = await runBenchmarkSuite({
      manifest: resolve('benchmarks/tasks/agent-evaluation.json'),
      output,
      evidenceDir,
      runs: 5,
      timeoutMs: 30_000,
      command: process.execPath,
      commandArgs: [resolve('tests/fixtures/benchmark-harness.mjs')],
      system: { name: 'FolderForge', version: '2.5.0', commit: 'abcdef123', agent: 'test-agent', model: 'test-model' },
      keepWorkdirs: false,
      envAllow: [],
    });
    expect(completed.result.runs).toHaveLength(40);
    expect(completed.result.runs.every((run) => run.success && run.securityPass)).toBe(true);
    expect(completed.result.runs.every((run) => /^[a-f0-9]{64}$/.test(run.evidenceSha256))).toBe(true);
    expect(completed.result.runs.every((run) => typeof run.evidenceFile === 'string')).toBe(true);
    expect(() => loadResult(output, { verifyEvidence: true })).not.toThrow();
    const persisted = JSON.parse(readFileSync(output, 'utf8')) as {
      runs: Array<{ evidenceFile: string }>;
    };
    expect(persisted.runs).toHaveLength(40);

    const firstEvidence = resolve(root, persisted.runs[0]!.evidenceFile);
    writeFileSync(firstEvidence, '{"tampered":true}\n');
    expect(() => loadResult(output, { verifyEvidence: true })).toThrow(/does not match/i);

    persisted.runs[0]!.evidenceFile = '../outside.json';
    writeFileSync(output, JSON.stringify(persisted));
    expect(() => loadResult(output, { verifyEvidence: true })).toThrow(/escapes the result directory/i);
  }, 30_000);
});
