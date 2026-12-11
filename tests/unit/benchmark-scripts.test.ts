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
