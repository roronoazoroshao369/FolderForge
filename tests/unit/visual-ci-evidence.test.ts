import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

interface Step { name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, string | number> }

describe('visual CI failure evidence', () => {
  it('retains only visual diagnostic PNGs when the strict pixel gate fails', () => {
    const workflow = parseYaml(readFileSync('.github/workflows/ci.yml', 'utf8')) as { jobs: { 'visual-pixels': { steps: Step[] } } };
    const steps = workflow.jobs['visual-pixels'].steps;
    const gate = steps.findIndex(step => step.name === 'Run strict pixel diff and 390px viewport assertions');
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(steps[gate].run).toContain('tests/visual/spa-visual.test.ts');
    const upload = steps.slice(gate + 1).find(step => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload).toBeDefined();
    expect(upload?.if).toBe('failure()');
    expect(upload?.uses).toMatch(/^actions\/upload-artifact@[a-f0-9]{40}$/);
    const directory = "${{ runner.temp }}/folderforge-visual-${{ github.run_id }}-${{ github.run_attempt }}";
    expect(steps[gate].env?.FF_VISUAL_FAILURE_DIR).toBe(directory);
    expect(upload?.with?.path).toBe(directory + '/ff-visual-*.actual.png\n' + directory + '/ff-visual-*.diff.png\n');
    const writer = readFileSync('tests/visual/spa-visual.test.ts', 'utf8');
    expect(writer).toContain('process.env.FF_VISUAL_FAILURE_DIR');
    expect(writer).not.toContain('/tmp/ff-visual-');
    expect(steps.slice(0, gate).find(step => step.name === 'Verify Ubuntu 24.04 visual baseline host')?.run)
      .toContain('test "$VERSION_ID" = 24.04');
    expect(upload?.with?.['if-no-files-found']).toBe('warn');
    expect(upload?.with?.['retention-days']).toBe(14);
  });
});
