import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { AuditEvent } from '../../src/audit/event-types.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import type { WorkflowStepRun } from '../../src/workflows/workflow-manager.js';

it.each([false, true])('orders recorded results by prerequisites, not declaration order (pause: %s)', async pause => {
  const root = mkdtempSync(join(tmpdir(), 'ff-proof-order-'));
  try {
    // Empty project: no test command. Playwright is disabled; its failure is a
    // real local diagnostic, not evidence that a browser audited the page.
    const registry = buildRegistry(new Container(defaultConfig(root)));
    const steps = [
      { id: 'audit', tool: 'browser_accessibility_audit', dependsOn: ['health'] },
      { id: 'health', tool: 'workspace_health', dependsOn: ['profile'] },
      { id: 'verify', tool: 'project_verify', args: { checks: ['test'] }, continueOnError: true },
      { id: 'runtime', tool: 'process_list' },
      { id: 'profile', tool: 'browser_emulation_status' },
      { id: 'unused', tool: 'browser_snapshot', dependsOn: ['verify'] },
    ];
    const definition = {
      name: 'Offline browser diagnostics',
      roles: { review: { allowedTools: steps.map(step => step.tool) } },
      steps: steps.map(step => ({ ...step, role: 'review' })),
    };
    const created = await registry.callAgent('workflow_create', { definition });
    expect(created.ok).toBe(true);
    const { id } = created.data as { id: string };
    if (pause) {
      const paused = await registry.callAgent('workflow_run', { id }, {
        reportProgress: async (_progress, _total, message) => {
          if (message === 'review: process_list') await registry.callAgent('workflow_pause', { id });
        },
      });
      expect(paused).toMatchObject({ ok: true, data: { state: 'paused' } });
    }
    const run = await registry.callAgent(pause ? 'workflow_resume' : 'workflow_run', { id });
    expect(run).toMatchObject({ ok: false, data: { state: 'failed' } });
    const packed = await registry.callAgent('workflow_proof_pack', { id });
    expect(packed.ok).toBe(true);
    const { proofPack } = packed.data as { proofPack: { id: string; directory: string } };
    expect(await registry.callAgent('workflow_proof_verify', { id, proofPackId: proofPack.id }))
      .toMatchObject({ ok: true, data: { verified: true } });

    const read = (file: string) => JSON.parse(readFileSync(join(proofPack.directory, file), 'utf8'));
    const events = read('audit-events.json') as AuditEvent[];
    expect(events.filter(event => event.type === 'tool_call').map(event => event.tool)).toEqual([
      'project_verify', 'process_list', 'browser_emulation_status', 'workspace_health', 'browser_accessibility_audit',
    ]);
    const report = read('report.json') as {
      plan: { id: string }[]; workflow: { steps: WorkflowStepRun[] };
      testResults: WorkflowStepRun[]; runtimeEvidence: WorkflowStepRun[];
    };
    const ids = (rows: { id: string }[]) => rows.map(row => row.id);
    expect(ids(report.plan)).toEqual(ids(steps));
    expect(ids(report.workflow.steps)).toEqual(ids(steps));
    expect(report.workflow.steps[0]).toMatchObject({
      state: 'failed', evidence: { ok: false, error: expect.stringContaining('Playwright adapter is disabled') },
    });
    expect(report.workflow.steps.find(step => step.id === 'verify')).toMatchObject({
      state: 'failed', evidence: { data: { overall: 'unavailable' } },
    });
    expect(report.workflow.steps.find(step => step.id === 'runtime')).toMatchObject({ attempts: pause ? 2 : 1 });
    expect(report.workflow.steps.find(step => step.id === 'unused')).toMatchObject({ state: 'skipped', attempts: 0 });
    expect.soft(ids(report.runtimeEvidence)).toEqual(['runtime', 'profile', 'audit']);
    expect.soft(ids(report.testResults)).toEqual(['verify', 'audit']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
