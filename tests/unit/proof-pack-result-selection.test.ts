import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProofPackManager } from '../../src/proof/proof-pack-manager.js';
import { WorkflowManager, type WorkflowRun, type WorkflowStepRun } from '../../src/workflows/workflow-manager.js';
import { isolatedFixture } from '../integration/fixtures.js';

function readReport(run: WorkflowRun) {
  const proofs = new ProofPackManager(run.projectRoot, text => text);
  const pack = proofs.create({
    run, approvals: [], auditEvents: [],
    auditVerification: {
      ok: true, schemaVersion: 2, records: 0, headHash: null, signedRecords: 0,
      verifiedSignatures: 0, unverifiedSignatures: 0, issues: [],
    },
  });
  return JSON.parse(readFileSync(join(pack.directory, 'report.json'), 'utf8')) as {
    testResults: WorkflowStepRun[]; runtimeEvidence: WorkflowStepRun[];
    workflow: { state: string; steps: WorkflowStepRun[] };
    plan: { id: string }[]; commands: { stepId: string }[];
  };
}

describe('Proof Pack result selection', () => {
  it('keeps recorded tool and expectation failures, but not skipped checks or runtime lookups', () => {
    const run = new WorkflowManager(isolatedFixture()).create({
      name: 'Optional quality checks',
      roles: { check: { allowedTools: ['project_verify', 'run_test', 'run_coverage', 'game_get_node_info'] } },
      steps: [
        { id: 'verify', role: 'check', tool: 'project_verify' },
        { id: 'tests', role: 'check', tool: 'run_test', continueOnError: true },
        { id: 'coverage', role: 'check', tool: 'run_coverage', dependsOn: ['tests'] },
        { id: 'dependent_node', role: 'check', tool: 'game_get_node_info', dependsOn: ['tests'] },
        { id: 'expect_node', role: 'check', tool: 'game_get_node_info', expect: { path: 'data.present', equals: true } },
      ],
    });
    const [verified, failed, skippedTest, skippedRuntime, mismatch] = run.steps;
    Object.assign(verified!, { state: 'succeeded', attempts: 1, evidence: { ok: true, data: { checks: 1 } } });
    Object.assign(failed!, { state: 'failed', attempts: 1, evidence: { ok: false, error: 'One test failed.' } });
    for (const step of [skippedTest!, skippedRuntime!]) step.state = 'skipped';
    Object.assign(mismatch!, { state: 'failed', attempts: 1, evidence: { ok: true, data: { present: false } } });
    run.state = 'failed';

    const report = readReport(run);
    expect(report.testResults).toEqual([verified, failed]);
    expect(report.runtimeEvidence).toEqual([mismatch]);
    expect(report.workflow).toMatchObject({ state: 'failed', steps: run.steps });
    expect(report.plan.map(step => step.id)).toEqual(run.steps.map(step => step.id));
    expect(report.commands.map(step => step.stepId)).toEqual(run.steps.map(step => step.id));
  });

  it.each(['passed', 'failed'] as const)('keeps a project_verify plan in history and the %s check in test results', (outcome) => {
    const run = new WorkflowManager(isolatedFixture()).create({
      name: 'Plan, then verify',
      roles: { check: { allowedTools: ['project_verify'] } },
      steps: [
        { id: 'preview', role: 'check', tool: 'project_verify', args: { action: 'plan', checks: ['test'] } },
        { id: 'execute', role: 'check', tool: 'project_verify', args: { action: 'run', checks: ['test'] } },
      ],
    });
    const [preview, executed] = run.steps;
    const command = 'npm test';
    Object.assign(preview!, {
      state: 'succeeded', attempts: 1, resolvedArgs: run.definition.steps[0]!.args,
      evidence: { ok: true, data: {
        dryRun: true, action: 'plan', packageManager: 'npm', requested: ['test'],
        plan: [{ check: 'test', command, status: 'available' }],
      } },
    });
    const passed = outcome === 'passed';
    Object.assign(executed!, {
      state: passed ? 'succeeded' : 'failed', attempts: 1, resolvedArgs: run.definition.steps[1]!.args,
      evidence: { ok: passed, data: {
        state: 'completed', overall: outcome, passed, completed: 1, requested: ['test'],
        results: [{ check: 'test', command, status: outcome, passed, exitCode: passed ? 0 : 1 }],
      } },
    });
    run.state = passed ? 'completed' : 'failed';

    const report = readReport(run);
    expect(report.testResults).toEqual([executed]);
    expect(report.workflow.steps).toEqual(run.steps);
    expect(report.plan.map(step => step.id)).toEqual(['preview', 'execute']);
    expect(report.commands).toMatchObject(run.steps.map(step => ({
      stepId: step.id, args: step.resolvedArgs, state: step.state,
    })));
  });

  it('keeps ambiguous plan-shaped evidence with an execution marker even without result rows', () => {
    const markers = [{ state: 'completed' }, { overall: 'failed' }, { passed: false }, { completed: 0 }];
    const run = new WorkflowManager(isolatedFixture()).create({
      name: 'Mixed verification records',
      roles: { check: { allowedTools: ['project_verify'] } },
      steps: markers.map((_, i) => ({ id: 'mixed_' + i, role: 'check', tool: 'project_verify' })),
    });
    for (const [i, step] of run.steps.entries()) {
      Object.assign(step, { state: 'succeeded', attempts: 1, evidence: { ok: true, data: {
        dryRun: true, action: 'plan', packageManager: 'npm', requested: ['test'],
        plan: [{ check: 'test', command: 'npm test', status: 'available' }], ...markers[i],
      } } });
    }
    run.state = 'completed';
    const report = readReport(run);
    expect(report.testResults).toEqual(run.steps);
    expect(report.workflow.steps).toEqual(run.steps);
  });

  it('does not turn an approval-only response or an unstarted plan into a tool result', () => {
    const run = new WorkflowManager(isolatedFixture()).create({
      name: 'Stopped before checks ran',
      roles: { check: { allowedTools: ['run_test', 'game_get_node_info'] } },
      steps: [
        { id: 'approved_test', role: 'check', tool: 'run_test' },
        { id: 'lookup', role: 'check', tool: 'game_get_node_info' },
      ],
    });
    Object.assign(run.steps[0]!, {
      state: 'failed', attempts: 1, approvalId: 'review', note: 'Approval denied.',
      evidence: { ok: false, approvalId: 'review', error: 'Approval required.' },
    });
    run.state = 'failed';
    const report = readReport(run);
    expect(report.testResults).toEqual([]);
    expect(report.runtimeEvidence).toEqual([]);
    expect(report.workflow.steps).toEqual(run.steps);
  });
});
