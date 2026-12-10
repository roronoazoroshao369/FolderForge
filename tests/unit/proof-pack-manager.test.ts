import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProofPackManager } from '../../src/proof/proof-pack-manager.js';
import { WorkflowManager, type WorkflowDefinition } from '../../src/workflows/workflow-manager.js';

const roots: string[] = [];

function root(): string {
  const value = mkdtempSync(join(tmpdir(), 'folderforge-proof-pack-'));
  roots.push(value);
  return value;
}

afterEach(() => {
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
});

const definition: WorkflowDefinition = {
  name: 'proof task',
  roles: { reader: { allowedTools: ['file_read'] } },
  steps: [{ id: 'read', role: 'reader', tool: 'file_read', args: { path: 'README.md' } }],
};

describe('ProofPackManager', () => {
  it('writes machine/human evidence with verifiable file and manifest hashes', () => {
    const projectRoot = root();
    const workflows = new WorkflowManager(projectRoot);
    const run = workflows.create(definition, { id: 'credential:owner', role: 'agent' }, {
      objective: 'Prove the task result',
      acceptanceCriteria: ['Read succeeded'],
      knownLimitations: ['No external reproduction'],
    });
    run.state = 'completed';
    run.startedAt = Date.now() - 10;
    run.completedAt = Date.now();
    run.steps[0]!.state = 'succeeded';
    run.steps[0]!.attempts = 1;
    run.steps[0]!.evidence = { ok: true, data: { content: 'secret-value' }, diff: 'diff --git a/a b/a' };
    workflows.save(run);

    const manager = new ProofPackManager(projectRoot, (text) => text.replaceAll('secret-value', '[REDACTED]'));
    const pack = manager.create({
      run,
      approvals: [],
      auditEvents: [{ ts: new Date().toISOString(), type: 'tool_result', detail: { taskId: run.id } }],
      auditVerification: {
        ok: true,
        schemaVersion: 2,
        records: 1,
        headHash: 'a'.repeat(64),
        signedRecords: 0,
        verifiedSignatures: 0,
        unverifiedSignatures: 0,
        issues: [],
      },
    });

    expect(manager.verify(pack.id)).toMatchObject({ id: pack.id, workflowId: run.id });
    expect(manager.list(run.id)).toHaveLength(1);
    const report = readFileSync(join(pack.directory, 'report.json'), 'utf8');
    expect(report).toContain('[REDACTED]');
    expect(report).not.toContain('secret-value');
    expect(readFileSync(join(pack.directory, 'report.md'), 'utf8')).toContain('Proof Pack');
    expect(readFileSync(join(pack.directory, 'changes.diff'), 'utf8')).toContain('diff --git');
  });

  it('shows bound artifact lookup metadata in the human report without reading assets', () => {
    const projectRoot = root();
    const cases = ['editable', 'render', 'export', 'missing', 'mismatched', 'child', 'truncated',
      'unsuccessful', 'skipped', 'wrong-digest', 'bad-size', 'bad-mime', 'wrong-plan', 'not-run'];
    const mimeTypes = ['application/octet-stream', 'image/png', 'model/gltf-binary'];
    const hashes = cases.map((_, i) => String(i + 1).padStart(64, '0'));
    const ids = hashes.map((hash) => `art_${hash}`);
    const run = new WorkflowManager(projectRoot).create({
      name: 'Creative asset receipts',
      roles: { reader: { allowedTools: ['artifact_get', 'child_result'] } },
      steps: cases.map((id, i) => ({
        id, role: 'reader', tool: ['child', 'wrong-plan'].includes(id) ? 'child_result' : 'artifact_get', args: { id: ids[i] },
      })),
    });
    run.state = 'completed';
    run.steps.forEach((step, i) => {
      if (step.id === 'wrong-plan') step.tool = 'artifact_get';
      step.attempts = step.id === 'not-run' ? 0 : 1;
      step.state = step.id === 'skipped' ? 'skipped' : 'succeeded';
      step.resolvedArgs = { id: step.id === 'mismatched' ? ids[0] : ids[i] };
      step.evidence = {
        ok: step.id !== 'unsuccessful',
        ...(step.id === 'truncated' ? { truncated: true } : {}),
        data: step.id === 'missing' ? {} : { artifact: {
          id: ids[i], sha256: step.id === 'wrong-digest' ? hashes[0] : hashes[i],
          bytes: step.id === 'bad-size' ? 1.5 : i + 10,
          mimeType: step.id === 'bad-mime' ? 'not a media type' : (mimeTypes[i] ?? 'image/png'),
          label: 'unused studio label', sourceTool: 'unused fixture annotation',
        } },
        content: [{ kind: 'text', text: 'unused inline content' }],
      };
    });
    const manager = new ProofPackManager(projectRoot, (text) => text);
    const pack = manager.create({ run, approvals: [], auditEvents: [], auditVerification: {
      ok: true, schemaVersion: 2, records: 0, headHash: null, signedRecords: 0,
      verifiedSignatures: 0, unverifiedSignatures: 0, issues: [],
    } });
    const markdown = readFileSync(join(pack.directory, 'report.md'), 'utf8');
    const receipts = markdown.split('\n').filter((line) => line.startsWith('| `art_'));
    expect(receipts).toEqual(mimeTypes.map((mimeType, i) =>
      `| \`${ids[i]}\` | \`${hashes[i]}\` | ${i + 10} | \`${mimeType}\` | \`${cases[i]}\` |`));
    expect(markdown).toContain('Metadata only');
    expect(markdown).not.toMatch(/unused studio label|unused fixture annotation|unused inline content/);
    expect(manager.verify(pack.id).manifestSha256).toBe(pack.manifestSha256);
  });

  it('carries structured verification evidence into task Proof Packs', () => {
    const projectRoot = root();
    const workflows = new WorkflowManager(projectRoot);
    const verifyDefinition: WorkflowDefinition = {
      name: 'verified task',
      roles: { verifier: { allowedTools: ['project_verify'] } },
      steps: [{ id: 'verify', role: 'verifier', tool: 'project_verify' }],
    };
    const run = workflows.create(verifyDefinition, { id: 'credential:owner', role: 'agent' });
    run.state = 'completed';
    run.completedAt = Date.now();
    run.steps[0]!.state = 'succeeded';
    run.steps[0]!.attempts = 1;
    run.steps[0]!.evidence = {
      ok: true,
      data: {
        id: 'verify_0123456789abcdef',
        taskId: run.id,
        state: 'completed',
        overall: 'passed',
        results: [{ check: 'test', command: 'npm test', status: 'passed', exitCode: 0 }],
      },
    };
    workflows.save(run);
    const manager = new ProofPackManager(projectRoot, (text) => text);
    const pack = manager.create({
      run,
      approvals: [],
      auditEvents: [],
      auditVerification: {
        ok: true,
        schemaVersion: 2,
        records: 0,
        headHash: null,
        signedRecords: 0,
        verifiedSignatures: 0,
        unverifiedSignatures: 0,
        issues: [],
      },
    });
    const report = JSON.parse(readFileSync(join(pack.directory, 'report.json'), 'utf8')) as {
      testResults: Array<{ evidence: { data: { id: string; overall: string; taskId: string } } }>;
    };
    expect(report.testResults[0]?.evidence.data).toMatchObject({
      id: 'verify_0123456789abcdef',
      overall: 'passed',
      taskId: run.id,
    });
  });

  it('fails closed on content or manifest tampering and rejects non-terminal workflows', () => {
    const projectRoot = root();
    const workflows = new WorkflowManager(projectRoot);
    const run = workflows.create(definition);
    const manager = new ProofPackManager(projectRoot, (text) => text);
    const audit = {
      ok: true as const,
      schemaVersion: 2 as const,
      records: 0,
      headHash: null,
      signedRecords: 0,
      verifiedSignatures: 0,
      unverifiedSignatures: 0,
      issues: [],
    };
    expect(() => manager.create({ run, approvals: [], auditEvents: [], auditVerification: audit })).toThrow(/terminal/);

    run.state = 'failed';
    run.failure = 'expected';
    run.completedAt = Date.now();
    const pack = manager.create({ run, approvals: [], auditEvents: [], auditVerification: audit });
    writeFileSync(join(pack.directory, 'report.json'), 'tampered\n');
    expect(() => manager.verify(pack.id)).toThrow(/integrity mismatch/);
  });
});
