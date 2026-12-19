import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Lane { os: string; node: number }
interface Step { name?: string; if?: string; run?: string; uses?: string; with?: Record<string, unknown>; 'continue-on-error'?: unknown }
interface Job {
  defaults?: { run?: { shell?: string } };
  if: string; 'runs-on': string | string[]; steps: Step[]; 'continue-on-error'?: unknown;
  strategy?: { 'fail-fast': boolean; matrix: { os: string[]; node: number[] } };
}
interface Workflow {
  on: Record<string, unknown>; permissions: Record<string, string>;
  concurrency: { group: string }; jobs: Record<string, Job>;
}
const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as Workflow;
const compat = ci.jobs.compatibility;
const linux = ['self-hosted', 'linux', 'x64', 'org-ci-linux'];
const lanes = compat.strategy!.matrix.os.flatMap(os => compat.strategy!.matrix.node.map(node => ({ os, node })));

function evalExpression(expression: string, lane?: Lane, repository = 'roronoazoroshao369/FolderForge', isPrivate = true, event = 'push'): unknown {
  return runInNewContext(expression.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, ''), {
    matrix: lane, fromJSON: JSON.parse, always: () => true,
    github: { repository, event_name: event, workflow: 'ci', ref: 'refs/heads/main', event: { repository: { private: isPrivate } } },
  }, { timeout: 100 });
}

describe('Linux-only self-hosted CI during the Windows pause', () => {
  it('routes only the three Linux checks; no Windows job can claim a runner', () => {
    expect(lanes.map(lane => `${lane.os}/${lane.node}`).sort()).toEqual([
      'ubuntu-latest/22', 'ubuntu-latest/24',
    ]);
    expect(Object.keys(ci.jobs).sort()).toEqual(['compatibility', 'visual-pixels']);
    expect(ci.jobs['visual-pixels']['runs-on']).toEqual(linux);
    expect(compat['runs-on']).toEqual(linux);
    expect(compat.defaults?.run?.shell).toBe('bash');
    expect(ci.jobs['native-golden']).toBeUndefined();
  });

  it('does not schedule unreviewed PR or fork code on persistent runners', () => {
    expect(ci.on).toEqual({ push: { branches: ['main'] }, workflow_dispatch: {
      inputs: { reviewed_sha: { type: 'string', required: true, description: expect.any(String) } },
    } });
    expect(ci.permissions).toEqual({ contents: 'read' });
    for (const job of Object.values(ci.jobs)) {
      expect(evalExpression(job.if)).toBe(true);
      expect(evalExpression(job.if, undefined, undefined, false)).toBe(true);
      expect(evalExpression(job.if, undefined, 'roronoazoroshao/FolderForge')).toBe(false);
      expect(evalExpression(job.if, undefined, 'fork/FolderForge')).toBe(false);
      expect(job.steps.find(step => step.uses?.startsWith('actions/checkout@'))?.with)
        .toMatchObject({ 'persist-credentials': false });
    }
    const group = (event: string) => ci.concurrency.group.replace(/\$\{\{(.*?)\}\}/g,
      (_match, expression: string) => String(evalExpression(expression, undefined, undefined, true, event)));
    expect(group('push')).not.toBe(group('workflow_dispatch'));
  });

  it('retains strict browser, Linux evidence and failure gates without host package changes', () => {
    const visual = ci.jobs['visual-pixels'].steps;
    expect(visual.some(step => step.run?.includes('install chromium'))).toBe(true);
    expect(visual.some(step => step.run?.includes('--with-deps'))).toBe(false);
    expect(visual.some(step => step.run?.includes('tests/visual/spa-visual.test.ts'))).toBe(true);
    expect(compat.strategy?.['fail-fast']).toBe(false);
    for (const job of Object.values(ci.jobs)) {
      expect([undefined, false]).toContain(job['continue-on-error']);
      for (const step of job.steps) expect([undefined, false]).toContain(step['continue-on-error']);
    }
    for (const command of ['npm run test:coverage', 'npm audit --omit=dev', 'npm audit', 'npm run test:stress']) {
      const step = compat.steps.find(item => item.run === command);
      expect(step, command).toBeDefined();
      expect(evalExpression(step!.if!, { os: 'ubuntu-latest', node: 22 })).toBe(true);
    }
  });
});
