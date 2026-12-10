import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

interface Step { name?: string; if?: string; uses?: string; run?: string; with?: Record<string, string | number> }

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
    expect(upload?.with?.path).toBe('/tmp/ff-visual-*.actual.png\n/tmp/ff-visual-*.diff.png\n');
    expect(upload?.with?.['if-no-files-found']).toBe('warn');
    expect(upload?.with?.['retention-days']).toBe(14);
  });
});
