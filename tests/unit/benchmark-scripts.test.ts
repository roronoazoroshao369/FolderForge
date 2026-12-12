import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateResult } from '../../scripts/benchmark-lib.mjs';

interface TaskManifest {
  suite: string;
  minimumRunsPerTask: number;
  tasks: Array<{ id: string }>;
}

function result(name: string, hardware: string): Record<string, unknown> {
  const manifestPath = resolve('benchmarks/tasks/agent-evaluation.json');
  const raw = readFileSync(manifestPath);
  const manifest = JSON.parse(raw.toString('utf8')) as TaskManifest;
  const runs = manifest.tasks.flatMap((task) =>
    Array.from({ length: manifest.minimumRunsPerTask }, (_, index) => ({
      taskId: task.id,
      run: index + 1,
      success: index !== 0,
      securityPass: true,
      durationMs: 1000 + index,
      toolCalls: 10 + index,
      tokens: 1000 + index,
      approvals: 1,
      unintendedFiles: 0,
      evidenceSha256: 'a'.repeat(64),
    }))
  );
  return {
    schemaVersion: 1,
    suite: manifest.suite,
    taskManifestSha256: createHash('sha256').update(raw).digest('hex'),
    system: {
      name,
      version: '1.0.0',
      commit: 'abcdef1234567890',
      agent: 'fixture-agent',
      model: 'fixture-model',
      os: 'linux',
      hardware,
    },
    runs,
  };
}

describe('benchmark result validation and comparison scripts', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'folderforge-benchmark-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('accepts complete immutable-manifest results and renders a comparison', () => {
    const first = join(root, 'first.json');
    const second = join(root, 'second.json');
    writeFileSync(first, JSON.stringify(result('FolderForge', 'same-machine')));
    writeFileSync(second, JSON.stringify(result('Comparator', 'same-machine')));

    const validated = spawnSync(
      process.execPath,
      ['scripts/validate-benchmark-results.mjs', first, second],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    expect(validated.status).toBe(0);
    expect(validated.stdout).toContain('valid (40 runs');

    const compared = spawnSync(
      process.execPath,
      ['scripts/compare-benchmarks.mjs', '--allow-unverified', first, second],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    expect(compared.status).toBe(0);
    expect(compared.stdout).toContain('| FolderForge 1.0.0 | 40 | 80.0% | 100.0% |');
    expect(compared.stdout).toContain('Latency is shown because all results declare the same');
  });

  it.each([
    ['result', 'extraMetadata'],
    ['system', 'modelVersion'],
    ['run', 'tokenCount'],
  ])('rejects an undeclared %s field through the validation CLI', (scope, unknownKey) => {
    const input = result('Fixture', 'same-machine') as {
      system: Record<string, unknown>;
      runs: Array<Record<string, unknown>>;
    };
    const target = scope === 'result' ? input : scope === 'system' ? input.system : input.runs[0]!;
    Object.assign(target, { [unknownKey]: 17 });
    const file = join(root, 'undeclared-field.json');
    writeFileSync(file, JSON.stringify(input));

    const executed = spawnSync(process.execPath, ['scripts/validate-benchmark-results.mjs', file], { encoding: 'utf8' });
    expect(executed.status).toBe(1);
    expect(executed.stdout).not.toContain('valid (');
    const location = scope === 'result' ? file : scope === 'system' ? `${file}: system` : `${file}: runs[0]`;
    expect(executed.stderr).toContain(`${location}: undeclared field "${unknownKey}"`);
  });

  it.each([
    ['abc123', 1],
    ['ab😀cde', 1],
    ['abc1234', 0],
    ['ab😀cdef', 0],
  ] as const)('enforces the schema commit length for %s through the validation CLI', (commit, exitCode) => {
    const input = result('Fixture', 'same-machine') as { system: { commit: string } };
    input.system.commit = commit;
    const file = join(root, 'commit-length.json');
    writeFileSync(file, JSON.stringify(input));
    const executed = spawnSync(process.execPath, ['scripts/validate-benchmark-results.mjs', file], { encoding: 'utf8' });
    expect(executed.status).toBe(exitCode);
    if (exitCode === 1) {
      expect(executed.stdout).not.toContain('valid (');
      expect(executed.stderr).toContain('system.commit must contain at least 7 characters');
    } else {
      expect(executed.stdout).toContain('valid (40 runs');
    }
  });

  it.each([
    { label: 'at limit', notes: '🧪'.repeat(2000), status: 0 },
    { label: 'over limit', notes: '🧪'.repeat(2001), status: 1 },
    { label: 'combining mark beyond limit', notes: 'e'.repeat(2000) + '\u0301', status: 1 },
    { label: 'non-string', notes: 42, status: 1 },
  ])('checks run notes by code point through the validation CLI: $label', ({ notes, status }) => {
    const input = result('Fixture', 'same-machine') as { runs: Array<{ notes?: unknown }> };
    input.runs[0]!.notes = notes;
    const file = join(root, 'notes.json');
    writeFileSync(file, JSON.stringify(input));
    const cli = spawnSync(process.execPath, ['scripts/validate-benchmark-results.mjs', file], { encoding: 'utf8' });
    expect(cli.status).toBe(status);
    if (status === 0) expect(cli.stdout).toContain('valid (40 runs');
    else expect(cli.stderr).toContain('runs[0].notes must be at most 2000 characters.');
  });

  it('keeps literal pipes, backslashes and multiline system labels in one Markdown cell', () => {
    const first = join(root, 'studio.json');
    const second = join(root, 'plain.json');
    const studio = result('Studio | Local \\ tools\\|beta', 'machine') as { system: { version: string } };
    studio.system.version = '1.0\r\nPreview\nA\rB';
    writeFileSync(first, JSON.stringify(studio));
    writeFileSync(second, JSON.stringify(result('Plain', 'machine')));

    const compared = spawnSync(process.execPath,
      ['scripts/compare-benchmarks.mjs', '--allow-unverified', first, second], { encoding: 'utf8' });
    expect(compared.status).toBe(0);
    const rows = compared.stdout.split('\n\n')[0]!.split('\n').slice(2);
    const measurements = ' | 40 | 80.0% | 100.0% | 1002 ms | 12.0 | 1002 | 1.0 | 0 |';
    expect(rows).toEqual([
      String.raw`| Studio \| Local \\ tools\\\|beta 1.0 Preview A B` + measurements,
      '| Plain 1.0.0' + measurements,
    ]);
  });

  it('rejects missing runs, duplicate identities, and stale manifest hashes', () => {
    const invalid = result('Invalid', 'machine') as {
      taskManifestSha256: string;
      runs: Array<Record<string, unknown>>;
    };
    invalid.taskManifestSha256 = 'b'.repeat(64);
    invalid.runs.push({ ...invalid.runs[0] });
    const path = join(root, 'invalid.json');
    writeFileSync(path, JSON.stringify(invalid));

    const executed = spawnSync(
      process.execPath,
      ['scripts/validate-benchmark-results.mjs', path],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    expect(executed.status).not.toBe(0);
    expect(executed.stderr).toMatch(/task manifest hash does not match/i);
  });

  it.each([1, 3])('rejects a missing numbered run %i even when that task still has the minimum number of measurements', (missing) => {
    const input = result('Fixture', 'machine') as { runs: Array<{ taskId: string; run: number; success: boolean }> };
    const first = input.runs[0]!;
    const last = Math.max(...input.runs.filter(row => row.taskId === first.taskId).map(row => row.run));
    input.runs.unshift({ ...first, run: last + 1, success: true });
    // Only this task has the extra run, and its measurements are not in time order.
    expect(() => validateResult(input)).not.toThrow();
    input.runs = input.runs.filter(row => row.taskId !== first.taskId || row.run !== missing);
    expect(() => validateResult(input)).toThrow(`${first.taskId} is missing run ${missing}`);
  });

  it('keeps host-sensitive cold startup informational while deterministic workloads gate releases', () => {
    const source = readFileSync(resolve('scripts/run-governance-benchmarks.mjs'), 'utf8');
    expect(source).toContain('releaseGate = {');
    expect(source).toContain('toolsList1000: checks.toolsList1000');
    expect(source).toContain('policyEvaluate500Rules: checks.policyEvaluate500Rules');
    expect(source).toContain('informational: {');
    expect(source).toContain('coldStdioInitializeAndToolsList: {');
    expect(source).toContain('Object.values(result.releaseGate).every(Boolean)');
    expect(source).not.toContain('Object.values(result.pass).every(Boolean)');
  });

  it('discloses the exact fixture harness marker before the table without changing any rows', () => {
    const fixture = spawnSync(process.execPath, ['tests/fixtures/benchmark-harness.mjs'], {
      encoding: 'utf8', env: { FOLDERFORGE_BENCHMARK_TASK_JSON: '{"id":"sample"}' },
    });
    expect(fixture.status).toBe(0);
    const marker = JSON.parse(fixture.stdout.trim().split('\n').at(-1)!).notes;
    expect(marker).toBe('fixture harness');

    const evidence = 'opaque local log';
    writeFileSync(join(root, 'local.log'), evidence);
    const bundle = (name: string) => {
      const input = result(name, 'same-machine') as {
        runs: Array<{ notes?: string; evidenceFile?: string; evidenceSha256: string }>;
      };
      for (const run of input.runs) {
        run.notes = 'private control: not fixture harness';
        run.evidenceFile = 'local.log';
        run.evidenceSha256 = createHash('sha256').update(evidence).digest('hex');
      }
      return input;
    };
    const first = join(root, 'first.json');
    const second = join(root, 'second.json');
    writeFileSync(first, JSON.stringify(bundle('First')));
    for (const flags of [[], ['--allow-unverified']]) {
      const compare = () => spawnSync(process.execPath,
        ['scripts/compare-benchmarks.mjs', ...flags, first, second], { encoding: 'utf8' });
      const input = bundle('Second');
      writeFileSync(second, JSON.stringify(input));
      const control = compare();
      expect(control.status).toBe(0);
      expect(control.stdout).not.toContain('fixture harness');
      input.runs.at(-1)!.notes = marker;
      writeFileSync(second, JSON.stringify(input));
      const mixed = compare();
      expect(mixed.status).toBe(0);
      const [warning] = mixed.stdout.split('| System |');
      expect(warning).toContain('labeled "fixture harness"');
      expect(warning).toContain('fixed metrics');
      expect(warning).toContain('diagnostic only');
      expect(mixed.stdout).not.toContain('private control');
      expect(mixed.stdout.slice(mixed.stdout.indexOf('| System |'))).toBe(control.stdout);
      expect(mixed.stdout).toContain(flags.length ? 'verification was explicitly disabled' : 'Every run evidence file was read');
    }
  });

  it('flags different per-task run counts even with equal verified totals and identical task outcomes', () => {
    const bundle = (name: string, extraTask: number, reverse = false) => {
      const input = result(name, 'same-machine') as {
        runs: Array<{ taskId: string; run: number; success: boolean; evidenceFile?: string; evidenceSha256: string }>;
      };
      const ids = [...new Set(input.runs.map(row => row.taskId))];
      const extra = input.runs.filter(row => row.taskId === ids[extraTask]);
      input.runs.push(...extra.map(row => ({ ...row, run: row.run + extra.length })));
      for (const row of input.runs) {
        row.success = row.taskId === ids[0];
        row.evidenceFile = `${name}-${row.taskId}-${row.run}.log`;
        const evidence = `${row.taskId} run ${row.run}: success=${row.success}`;
        writeFileSync(join(root, row.evidenceFile), evidence);
        row.evidenceSha256 = createHash('sha256').update(evidence).digest('hex');
      }
      if (reverse) input.runs.reverse();
      const file = join(root, name + '.json');
      writeFileSync(file, JSON.stringify(input));
      return file;
    };
    const first = bundle('First', 0);
    const reordered = bundle('Reordered', 0, true);
    const shifted = bundle('Shifted', 1);
    const compare = (...files: string[]) => spawnSync(process.execPath,
      ['scripts/compare-benchmarks.mjs', ...files], { encoding: 'utf8' });

    const matched = compare(first, reordered);
    expect(matched.status).toBe(0);
    expect(matched.stdout.match(/\| 45 \| 22\.2% \|/g)).toHaveLength(2);
    expect(matched.stdout).not.toContain('Not comparable');
    // The CLI reports per-system values, not winners or deltas. Doubling the
    // second task changes 22.2% to 11.1% without changing any task's outcome.
    for (const flags of [[], ['--allow-unverified']]) {
      const mismatch = compare(...flags, first, reordered, shifted);
      expect(mismatch.status).toBe(0);
      const [warning] = mismatch.stdout.split('| System |');
      expect(warning).toContain('**Not comparable:**');
      expect(warning).toContain('different per-task run counts');
      expect(warning).toContain('10 / 10 / 5');
      expect(warning).toContain('5 / 5 / 10');
      expect(mismatch.stdout).toContain('| Shifted 1.0.0 | 45 | 11.1% |');
      expect(mismatch.stdout).toContain(flags.length ? 'diagnostic only' : 'Every run evidence file was read');
    }
  });

  it('withholds cross-system token averages until every run reports tokens, including zero', () => {
    const first = join(root, 'complete-zero.json');
    const second = join(root, 'partial.json');
    const third = join(root, 'complete-nonzero.json');
    const measured = (name: string, count: number) => {
      const input = result(name, 'same-machine') as { runs: { tokens?: number }[] };
      input.runs.forEach(run => { run.tokens = count; });
      return input;
    };
    writeFileSync(first, JSON.stringify(measured('Zero', 0)));
    writeFileSync(third, JSON.stringify(measured('Nonzero', 20)));
    const partial = measured('Partial', 10);
    delete partial.runs[0]!.tokens;
    const compare = (...selected: string[]) => {
      writeFileSync(second, JSON.stringify(partial));
      const table = spawnSync(process.execPath,
        ['scripts/compare-benchmarks.mjs', '--allow-unverified', ...selected], { encoding: 'utf8' });
      expect(table.status).toBe(0);
      return table.stdout;
    };
    const tokenCells = (table: string) => table.split('\n')
      .filter(line => /^\| (?:Zero|Partial|Nonzero) 1\.0\.0 \|/.test(line))
      .map(line => line.split('|')[7]!.trim());

    const incomplete = compare(first, second, third);
    expect(tokenCells(incomplete)).toEqual(['withheld*', 'not fully reported', 'withheld*']);
    expect(incomplete).toContain('at least one run did not report tokens');

    partial.runs.forEach(run => { delete run.tokens; });
    expect(tokenCells(compare(first, second, third))).toEqual(['withheld*', 'not fully reported', 'withheld*']);
    expect(tokenCells(compare(first, third))).toEqual(['0', '20']);

    partial.runs.forEach(run => { run.tokens = 10; });
    const complete = compare(first, second, third);
    expect(tokenCells(complete)).toEqual(['0', '10', '20']);
    expect(complete).not.toContain('withheld');
  });

  it('rejects token claims not backed by a verified runner record, preserving measured zero', () => {
    const input = result('Control', 'machine') as {
      runs: Array<{ taskId: string; run: number; tokens?: number; evidenceFile?: string; evidenceSha256: string }>;
    };
    for (const [i, row] of input.runs.entries()) {
      if (i === 0) row.tokens = 0;
      if (i === 1) delete row.tokens;
      const raw = JSON.stringify({
        schemaVersion: 1, taskId: row.taskId, run: row.run, exitCode: 0, timedOut: false,
        durationMs: 999 + row.run, signal: null,
        reportedMetrics: {
          success: row.run !== 1, securityPass: true, tokens: row.tokens,
          toolCalls: 9 + row.run, approvals: 1, unintendedFiles: 0,
        },
      });
      row.evidenceFile = 'tokens-' + i + '.json';
      writeFileSync(join(root, row.evidenceFile), raw);
      row.evidenceSha256 = createHash('sha256').update(raw).digest('hex');
    }
    const control = join(root, 'control.json');
    const copy = join(root, 'copy.json');
    writeFileSync(control, JSON.stringify(input));
    const validate = (file: string) => spawnSync(process.execPath,
      ['scripts/validate-benchmark-results.mjs', '--verify-evidence', file], { encoding: 'utf8' });
    expect(validate(control).status).toBe(0);
    // Only the result changes: measured 0 to 1, missing to 0, or measured nonzero to 0.
    for (const [index, tokens] of [[0, 1], [1, 0], [2, 0]] as const) {
      const changed = structuredClone(input);
      changed.runs[index]!.tokens = tokens;
      writeFileSync(copy, JSON.stringify(changed));
      const checked = validate(copy);
      expect(checked.status).toBe(1);
      expect(checked.stderr).toContain('runs[' + index + '].tokens contradicts runner evidence');
      const compared = spawnSync(process.execPath, ['scripts/compare-benchmarks.mjs', control, copy], { encoding: 'utf8' });
      expect(compared.status).toBe(1);
      expect(compared.stdout).not.toContain('| System |');
    }
  });

  it('rejects summary verdicts that contradict verified runner outcomes before printing a comparison', () => {
    const input = result('Control', 'machine') as {
      runs: Array<{
        taskId: string; run: number; success: boolean; securityPass: boolean; durationMs: number;
        evidenceFile?: string; evidenceSha256: string;
      }>;
    };
    for (const [i, row] of input.runs.entries()) {
      // Runs 1 and 2 pass different criteria. A nonzero exit, timeout or runner
      // error overrides the harness on runs 3, 4 and 5, respectively.
      if (row.run === 4) row.durationMs = 5000;
      const metrics = {
        success: row.run !== 2, securityPass: row.run !== 1,
        toolCalls: 9 + row.run, tokens: 999 + row.run, approvals: 1, unintendedFiles: 0,
      };
      const raw = JSON.stringify({
        schemaVersion: 1, taskId: row.taskId, run: row.run, durationMs: row.durationMs, timeoutMs: 5000,
        exitCode: row.run === 3 ? 1 : 0, timedOut: row.run === 4, signal: null,
        runnerError: row.run === 5 ? 'synthetic runner error' : undefined, reportedMetrics: metrics,
      });
      row.success = row.run === 1;
      row.securityPass = row.run === 2;
      row.evidenceFile = `verdict-${i}.json`;
      writeFileSync(join(root, row.evidenceFile), raw);
      row.evidenceSha256 = createHash('sha256').update(raw).digest('hex');
    }
    const control = join(root, 'control.json');
    const copy = join(root, 'copy.json');
    writeFileSync(control, JSON.stringify(input));
    const execute = (...args: string[]) => spawnSync(process.execPath, args, { encoding: 'utf8' });
    const validate = (file: string) => execute('scripts/validate-benchmark-results.mjs', '--verify-evidence', file);
    expect(validate(control).status).toBe(0);
    for (const [i, field] of [[0, 'securityPass'], [1, 'success'], [2, 'success'], [3, 'securityPass'], [4, 'success'],
      [0, 'success']] as const) {
      const changed = structuredClone(input);
      changed.runs[i]![field] = !changed.runs[i]![field];
      writeFileSync(copy, JSON.stringify(changed));
      const checked = validate(copy);
      expect(checked.status).toBe(1);
      expect(checked.stderr).toContain(`runs[${i}].${field} contradicts runner evidence`);
      expect(checked.stdout).not.toContain('raw evidence verified');
    }
    const compared = execute('scripts/compare-benchmarks.mjs', control, copy);
    expect(compared.status).toBe(1);
    expect(compared.stdout).not.toContain('| System |');
    expect(compared.stderr).toContain('runs[0].success contradicts runner evidence');

    // Two failed rows can agree on verdicts but still reference the wrong trial.
    const { evidenceFile, evidenceSha256 } = input.runs[3]!;
    Object.assign(input.runs[2]!, { evidenceFile, evidenceSha256 });
    writeFileSync(copy, JSON.stringify(input));
    expect(validate(copy).stderr).toContain('runs[2].evidenceFile refers to a different task or run');
  });

  it('distinguishes placeholder counters from measured zeros in verified comparisons', () => {
    const bundle = (name: string, first: Record<string, unknown> | null, wrongRun = false) => {
      const input = result(name, 'machine') as { runs: Array<Record<string, unknown>> };
      for (const [i, run] of input.runs.entries()) {
        const counts = { toolCalls: 0, approvals: 0, unintendedFiles: 0 };
        Object.assign(run, counts, { success: false, securityPass: false });
        const evidenceFile = name + '-' + i + '.log';
        const evidence = first === null ? 'legacy raw log' : JSON.stringify({
          schemaVersion: 1, taskId: run.taskId, run: wrongRun && i === 0 ? 99 : run.run,
          reportedMetrics: i === 0 ? first : counts,
        });
        writeFileSync(join(root, evidenceFile), evidence);
        Object.assign(run, { evidenceFile, evidenceSha256: createHash('sha256').update(evidence).digest('hex') });
      }
      const file = join(root, name + '.json');
      writeFileSync(file, JSON.stringify(input));
      return file;
    };
    const files = [
      bundle('Partial', { toolCalls: '0', unintendedFiles: 0 }),
      bundle('Incomplete', { toolCalls: 0, approvals: 0, unintendedFiles: -1 }),
      bundle('Measured', { toolCalls: 0, approvals: 0, unintendedFiles: 0 }),
      bundle('Opaque', null),
      bundle('Mismatched', { toolCalls: 0, approvals: 0, unintendedFiles: 0 }, true),
    ];
    const compare = (flags: string[]) => {
      const table = spawnSync(process.execPath, ['scripts/compare-benchmarks.mjs', ...flags, ...files], { encoding: 'utf8' });
      expect(table.status).toBe(0);
      const cells = table.stdout.split('\n\n')[0]!.split('\n').slice(2)
        .map(line => line.split('|').slice(6, 10).map(cell => cell.trim()));
      return { cells, text: table.stdout };
    };
    const verified = compare([]);
    expect(verified.cells).toEqual([
      ['not fully reported', '1002', 'not fully reported', '0'],
      ['0.0', '1002', '0.0', 'not fully reported'],
      ['0.0', '1002', '0.0', '0'],
      ['0.0', '1002', '0.0', '0'],
      ['not fully reported', '1002', 'not fully reported', 'not fully reported'],
    ]);
    expect(verified.text).toContain('Every run evidence file was read');
    const diagnostic = compare(['--allow-unverified']);
    expect(diagnostic.cells[0]).toEqual(['unverified*', '1002', 'unverified*', 'unverified*']);
    expect(diagnostic.text).toContain('diagnostic only');
  });

  it('bounds runner evidence inspection after verifying the raw hash', () => {
    const file = join(root, 'limited.json');
    const legacy = join(root, 'legacy.json');
    const input = result('Bounded', 'machine') as {
      runs: Array<{ taskId: string; run: number; evidenceFile?: string; evidenceSha256: string }>;
    };
    for (const run of input.runs) {
      run.evidenceFile = 'legacy.log';
      run.evidenceSha256 = createHash('sha256').update('legacy log').digest('hex');
    }
    writeFileSync(join(root, 'legacy.log'), 'legacy log');
    writeFileSync(legacy, JSON.stringify(input));
    const row = input.runs[0]!;
    row.evidenceFile = 'runner.json';
    const evidence = join(root, row.evidenceFile);
    const compare = () => spawnSync(process.execPath, ['scripts/compare-benchmarks.mjs', file, legacy], { encoding: 'utf8' });
    const run = (bytes: string) => {
      writeFileSync(evidence, bytes);
      row.evidenceSha256 = createHash('sha256').update(bytes).digest('hex');
      writeFileSync(file, JSON.stringify(input));
      const cli = compare();
      expect(cli.status).toBe(0);
      return cli.stdout;
    };
    const envelope = { schemaVersion: 1, taskId: row.taskId, run: row.run, exitCode: 0, durationMs: 1000, stdout: '', stderr: '' };
    const hidden = '| not fully reported | 1002 | not fully reported | not fully reported |';
    expect(run(JSON.stringify(envelope))).toContain(hidden);
    const payload = JSON.stringify({ ...envelope, reportedMetrics: { toolCalls: 10, approvals: 1, unintendedFiles: 0 } });
    const limit = 8 * 1024 * 1024;
    const atLimit = run(payload.padEnd(limit));
    expect(atLimit).not.toContain(hidden);
    expect(atLimit).not.toContain('incomplete timing evidence');
    const oversized = run(payload.padEnd(limit + 1));
    expect(oversized).toContain(hidden);
    expect(oversized).toContain('8 MiB');
    expect(oversized).toContain('incomplete timing evidence');
    writeFileSync(evidence, payload.padEnd(limit + 2));
    const tampered = compare();
    expect(tampered.status).not.toBe(0);
    expect(tampered.stderr).toContain('evidenceSha256 does not match');
    expect(tampered.stdout).not.toContain('8 MiB');
  });

  it('counts failed starts without treating placeholder zeros as measured latency', () => {
    const bundle = (name: string, mode: 'no-start' | 'exit' | 'mixed' | 'timeout' | 'mismatch') => {
      const input = result(name, 'machine') as {
        runs: Array<{ taskId: string; run: number; durationMs: number; evidenceFile?: string; evidenceSha256: string }>;
      };
      for (const [i, run] of input.runs.entries()) {
        const noStart = mode === 'no-start' || (mode === 'mixed' && i === 0);
        const timedOut = mode === 'timeout';
        const durationMs = noStart || mode === 'exit' ? 0 : 1500;
        Object.assign(run, {
          success: false, securityPass: false, durationMs, toolCalls: 0, tokens: undefined, approvals: 0, unintendedFiles: 0,
        });
        const evidence = JSON.stringify({
          schemaVersion: 1, taskId: run.taskId, run: run.run,
          exitCode: noStart || timedOut ? null : 1, signal: timedOut ? 'SIGTERM' : null, timedOut,
          durationMs: mode === 'mismatch' && i === 0 ? 12 : durationMs,
          runnerError: noStart ? 'spawn ENOENT' : timedOut ? 'timed out' : 'no metrics',
          reportedMetrics: {}, stdout: '', stderr: '',
        });
        run.evidenceFile = `${name}-${i}.json`;
        writeFileSync(join(root, run.evidenceFile), evidence);
        run.evidenceSha256 = createHash('sha256').update(evidence).digest('hex');
      }
      const file = join(root, name + '.json');
      writeFileSync(file, JSON.stringify(input));
      return file;
    };
    const files = [bundle('Absent', 'no-start'), bundle('Exited', 'exit'), bundle('Mixed', 'mixed'),
      bundle('TimedOut', 'timeout'), bundle('Mismatch', 'mismatch')];
    const compare = (...flags: string[]) => {
      const cli = spawnSync(process.execPath, ['scripts/compare-benchmarks.mjs', ...flags, ...files], { encoding: 'utf8' });
      expect(cli.status, cli.stderr).toBe(0);
      expect(cli.stdout.match(/\| 40 \| 0\.0% \| 0\.0% \|/g)).toHaveLength(5);
      expect(cli.stdout).toContain('incomplete timing evidence');
      expect(cli.stdout).not.toContain('Latency is shown because');
      return cli.stdout.split('\n').filter(row => row.includes(' 1.0.0 |')).map(row => row.split('|')[5]!.trim());
    };
    expect(compare()).toEqual(['n/a*', '0 ms', 'n/a*', '1500 ms', 'n/a*']);
    // Without inspecting evidence a failed zero cannot be distinguished from a placeholder.
    expect(compare('--allow-unverified')).toEqual(['n/a*', 'n/a*', 'n/a*', '1500 ms', '1500 ms']);
  });

  it('flags different recorded timeout limits without inferring a budget from elapsed time', () => {
    const bundle = (name: string, limit?: number, last = limit) => {
      const input = result(name, 'machine') as {
        runs: Array<{
          taskId: string; run: number; durationMs: number; evidenceFile?: string; evidenceSha256: string;
          toolCalls: number; approvals: number; unintendedFiles: number;
        }>;
      };
      for (const [i, row] of input.runs.entries()) {
        const evidence = JSON.stringify({
          schemaVersion: 1, taskId: row.taskId, run: row.run, durationMs: row.durationMs,
          timeoutMs: i === input.runs.length - 1 ? last : limit,
          reportedMetrics: { toolCalls: row.toolCalls, approvals: row.approvals, unintendedFiles: row.unintendedFiles },
        });
        row.evidenceFile = `${name}-${i}.json`;
        writeFileSync(join(root, row.evidenceFile), evidence);
        row.evidenceSha256 = createHash('sha256').update(evidence).digest('hex');
      }
      const path = join(root, name + '.json');
      writeFileSync(path, JSON.stringify(input));
      return path;
    };
    const compare = (...files: string[]) => {
      const cli = spawnSync(process.execPath, ['scripts/compare-benchmarks.mjs', ...files], { encoding: 'utf8' });
      expect(cli.status, cli.stderr).toBe(0);
      return cli.stdout;
    };
    const first = bundle('First', 2000);
    const same = bundle('Same', 2000);
    const longer = bundle('Longer', 5000);
    const mixed = bundle('Mixed', 2000, 5000);
    const legacy = bundle('Legacy');
    const matched = compare(first, same);
    expect(matched).not.toContain('Not comparable');
    expect(matched).toContain('1002 ms');
    expect(matched).not.toContain('unknown timeout');
    for (const other of [longer, mixed]) {
      const output = compare(first, same, other);
      const warning = output.split('| System |')[0];
      expect(warning).toContain('**Not comparable:**');
      expect(warning).toContain('timeout limits');
      expect(warning).toContain('2000 ms');
      expect(warning).toContain('5000 ms');
      expect(output.match(/\| 40 \| 80\.0% \| 100\.0% \| n\/a\* \|/g)).toHaveLength(3);
    }
    const unknown = compare(first, legacy);
    expect(unknown).toContain('unknown timeout');
    expect(unknown).not.toContain('Not comparable');
    expect(compare('--allow-unverified', first, longer)).not.toContain('Not comparable');
  });

  it('withholds verified-bundle latency when declared model versions differ', () => {
    const writeBundle = (name: string, model: string, hardware: string) => {
      const input = result(name, hardware) as {
        system: { model: string };
        runs: Array<{ taskId: string; run: number; evidenceFile?: string; evidenceSha256: string }>;
      };
      input.system.model = model;
      for (const run of input.runs) {
        run.evidenceFile = `${name}-${run.taskId}-${run.run}.json`;
        const evidence = JSON.stringify({ taskId: run.taskId, run: run.run, fixture: name });
        writeFileSync(join(root, run.evidenceFile), evidence);
        run.evidenceSha256 = createHash('sha256').update(evidence).digest('hex');
      }
      const file = join(root, `${name}.json`);
      writeFileSync(file, JSON.stringify(input));
      return file;
    };
    const first = writeBundle('First', 'model-v1', 'machine-a');
    const compareWith = (model: string, hardware: string) => {
      const second = writeBundle('Second', model, hardware);
      const compared = spawnSync(process.execPath, ['scripts/compare-benchmarks.mjs', first, second], { encoding: 'utf8' });
      expect(compared.status).toBe(0);
      expect(compared.stdout).toContain('Every run evidence file was read');
      const latency = compared.stdout.split('\n')
        .filter(line => /^\| (?:First|Second) 1\.0\.0 \|/.test(line))
        .map(line => line.split('|')[5]!.trim());
      return { latency, output: compared.stdout };
    };

    const mismatch = compareWith('model-v2', 'machine-a');
    expect(mismatch.latency).toEqual(['n/a*', 'n/a*']);
    expect(mismatch.output).toMatch(/latency is hidden.*model versions/i);
    const matched = compareWith('model-v1', 'machine-a');
    expect(matched.latency).toEqual(['1002 ms', '1002 ms']);
    expect(matched.output).toMatch(/declare the same OS\/hardware fingerprint and model version/i);
    const differentHardware = compareWith('model-v1', 'machine-b');
    expect(differentHardware.latency).toEqual(['n/a*', 'n/a*']);
    expect(differentHardware.output).toMatch(/latency is hidden.*OS\/hardware/i);
  });

  it('compares OS and hardware as separate fields even if a fingerprint contains a pipe', () => {
    const first = join(root, 'first.json');
    const second = join(root, 'second.json');
    const write = (path: string, name: string, os: string, hardware: string) => {
      const input = result(name, hardware) as { system: { os: string } };
      input.system.os = os;
      writeFileSync(path, JSON.stringify(input));
    };
    const latencyCells = () => {
      const compared = spawnSync(process.execPath,
        ['scripts/compare-benchmarks.mjs', '--allow-unverified', first, second], { encoding: 'utf8' });
      expect(compared.status).toBe(0);
      return compared.stdout.split('\n').filter(line => /^\| (?:One|Two) 1\.0\.0 \|/.test(line))
        .map(line => line.split('|')[5]!.trim());
    };

    write(first, 'One', 'linux|arm64', 'board-A');
    write(second, 'Two', 'linux', 'arm64|board-A');
    expect(latencyCells()).toEqual(['n/a*', 'n/a*']);
    write(second, 'Two', 'linux|arm64', 'board-A');
    expect(latencyCells()).toEqual(['1002 ms', '1002 ms']);
  });

  it('hides latency when hardware declarations differ', () => {
    const first = join(root, 'first.json');
    const second = join(root, 'second.json');
    writeFileSync(first, JSON.stringify(result('One', 'machine-a')));
    writeFileSync(second, JSON.stringify(result('Two', 'machine-b')));

    const compared = spawnSync(
      process.execPath,
      ['scripts/compare-benchmarks.mjs', '--allow-unverified', first, second],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    expect(compared.status).toBe(0);
    expect(compared.stdout).toContain('| One 1.0.0 | 40 | 80.0% | 100.0% | n/a* |');
    expect(compared.stdout).toContain('Latency is hidden');
  });
});
