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
