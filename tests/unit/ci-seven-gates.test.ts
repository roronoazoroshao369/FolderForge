import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Lane { os: string; node: number }
interface Step { name?: string; if?: string; run?: string; uses?: string; 'continue-on-error'?: unknown }
interface Job {
  steps: Step[];
  'continue-on-error'?: unknown;
  strategy?: { 'fail-fast': boolean; matrix: { os: string[]; node: number[]; exclude?: Lane[]; include?: string | Lane[] } };
}
interface Workflow {
  on: { workflow_dispatch?: { inputs?: Record<string, { type: string; default: boolean }> } };
  concurrency: { group: string };
  jobs: Record<string, Job>;
}

const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as Workflow;
const compatibility = workflow.jobs.compatibility;
const defaultLanes = [
  'macos-latest/24', 'ubuntu-latest/22', 'ubuntu-latest/24',
  'windows-latest/22', 'windows-latest/24',
];

// These repository expressions use only JS-compatible comparisons/boolean
// operators plus fromJSON/always. This checks our scheduling contract, not
// arbitrary GitHub expression semantics; hosted CI remains the integration gate.
function evaluate<T>(expression: string, event: string, optional = false, lane?: Lane): T {
  const source = expression.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  return runInNewContext(source, {
    github: { event_name: event, workflow: 'ci', ref: 'refs/heads/main' },
    inputs: { include_macos_node22: optional }, matrix: lane,
    fromJSON: JSON.parse, always: () => true,
  }, { timeout: 100 }) as T;
}

function lanes(event: string, optional = false): Lane[] {
  const matrix = compatibility.strategy!.matrix;
  const result = matrix.os.flatMap(os => matrix.node.map(node => ({ os, node })))
    .filter(lane => !(matrix.exclude ?? []).some(item => item.os === lane.os && item.node === lane.node));
  const included = typeof matrix.include === 'string'
    ? evaluate<Lane[]>(matrix.include, event, optional) : matrix.include ?? [];
  for (const lane of included) {
    if (!result.some(item => item.os === lane.os && item.node === lane.node)) result.push(lane);
  }
  return result;
}

function selected(step: Step, lane: Lane): boolean {
  return !step.if || evaluate<boolean>(step.if, 'pull_request', false, lane);
}

function concurrencyGroup(event: string, optional: boolean): string {
  return workflow.concurrency.group.replace(/\$\{\{(.*?)\}\}/g,
    (_match, expression: string) => String(evaluate<unknown>(expression, event, optional)));
}

describe('owner-approved seven-gate CI scheduling', () => {
  it.each([
    ['push', false], ['pull_request', false], ['workflow_dispatch', false],
    ['push', true], ['pull_request', true],
  ] as const)('schedules seven gates for %s (optional input %s)', (event, optional) => {
    const planned = lanes(event, optional).map(lane => `${lane.os}/${lane.node}`).sort();
    expect(planned).toEqual(defaultLanes);
    expect(Object.keys(workflow.jobs).sort()).toEqual(['compatibility', 'native-golden', 'visual-pixels']);
    expect(planned.length + 2).toBe(7);
  });

  it('makes the old macOS Node 22 lane an explicit manual opt-in', () => {
    expect(workflow.on.workflow_dispatch?.inputs?.include_macos_node22)
      .toMatchObject({ type: 'boolean', default: false });
    expect(lanes('workflow_dispatch', true).map(lane => `${lane.os}/${lane.node}`).sort())
      .toEqual(['macos-latest/22', ...defaultLanes]);
  });

  it('does not let a manual diagnostic cancel a required main run', () => {
    const groups = [concurrencyGroup('push', false), concurrencyGroup('workflow_dispatch', false),
      concurrencyGroup('workflow_dispatch', true)];
    expect(new Set(groups).size).toBe(3);
  });

  it.each([
    ['macOS operator-state directory fsync feasibility (not power-loss evidence)', 'node scripts/feasibility-macos-directory-durability.mjs'],
    ['Child MCP heartbeat stress', 'npm run test:stress'],
    ['Child MCP compatibility corpus', 'node scripts/child-mcp-compatibility.mjs --output .folderforge-ci/child-mcp-compatibility.json'],
    ['Pinned third-party child MCP compatibility', 'node scripts/child-mcp-third-party.mjs --output .folderforge-ci/child-mcp-third-party.json'],
    ['Concurrent audit writer stress', 'npm run test:audit-concurrency'],
    ['Evidence migration and tamper smoke', 'node scripts/smoke-evidence.mjs'],
    ['Five-minute onboarding smoke', 'node scripts/smoke-onboarding.mjs'],
  ])('retains %s on mandatory macOS Node 24', (name, command) => {
    const step = compatibility.steps.find(item => item.name === name);
    expect(step, name).toBeDefined();
    expect(step!.run).toBe(command);
    expect(selected(step!, { os: 'macos-latest', node: 24 })).toBe(true);
    expect(selected(step!, { os: 'macos-latest', node: 22 })).toBe(true);
  });

  it('retains macOS third-party evidence upload and unchanged Windows selection', () => {
    const upload = compatibility.steps.find(step => step.name === 'Preserve third-party child MCP evidence')!;
    expect(upload.uses).toMatch(/^actions\/upload-artifact@[a-f0-9]{40}$/);
    expect(selected(upload, { os: 'macos-latest', node: 24 })).toBe(true);
    expect(selected(upload, { os: 'windows-latest', node: 22 })).toBe(true);
    expect(selected(upload, { os: 'windows-latest', node: 24 })).toBe(false);
    expect(selected(upload, { os: 'ubuntu-latest', node: 24 })).toBe(false);
  });

  it('keeps uploaded artifact names unique when both macOS versions run', () => {
    const names: string[] = [];
    for (const lane of lanes('workflow_dispatch', true)) {
      for (const step of compatibility.steps) {
        if (!step.uses?.startsWith('actions/upload-artifact@') || !selected(step, lane)) continue;
        const template = (step as Step & { with: { name: string } }).with.name;
        names.push(template.replace(/\$\{\{(.*?)\}\}/g, (_match, expression: string) => {
          if (expression.trim() === 'github.run_id') return 'fixture-run';
          if (expression.trim() === 'github.run_attempt') return '1';
          return String(evaluate<unknown>(expression, 'workflow_dispatch', true, lane));
        }));
      }
    }
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
  });

  it('preserves mandatory tests, coverage, audits and failure visibility', () => {
    expect(compatibility.strategy?.['fail-fast']).toBe(false);
    for (const job of Object.values(workflow.jobs)) {
      expect([undefined, false]).toContain(job['continue-on-error']);
      for (const step of job.steps) expect([undefined, false]).toContain(step['continue-on-error']);
    }
    for (const command of ['npm run test:coverage', 'npm audit --omit=dev', 'npm audit']) {
      const step = compatibility.steps.find(item => item.run === command);
      expect(step, command).toBeDefined();
      expect(selected(step!, { os: 'ubuntu-latest', node: 22 })).toBe(true);
    }
    const full = compatibility.steps.find(item => item.run === 'npm test')!;
    expect(selected(full, { os: 'macos-latest', node: 24 })).toBe(true);
    expect(selected(full, { os: 'ubuntu-latest', node: 24 })).toBe(true);
  });
});
