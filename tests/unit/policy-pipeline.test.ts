import { afterAll, describe, it, expect } from 'vitest';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import type { PolicyMode } from '../../src/core/types.js';
import { TS_FIXTURE } from '../integration/fixtures.js';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * End-to-end policy pipeline coverage.
 *
 * Exercises the full decision path that runs on every `registry.call()`:
 * risk classification -> mode gating (readonly/safe/dev/danger) -> approval
 * queue (creation, once vs session scope) -> audit
 * recording. Unit-level behavior of each policy lives in its own test file;
 * this file proves they compose correctly through the registry.
 */

const isolatedRoots: string[] = [];

/**
 * Every Container writes governance evidence to `<projectRoot>/.folderforge`.
 * Pointing several parallel test files at the shared committed fixture makes
 * them race on one audit file; a losing writer fails the audit preflight and
 * the tool returns AUDIT_UNAVAILABLE before approval gating ever runs, which
 * surfaced as a flaky `expected undefined to be defined` on `approvalId`.
 * Give each setup() its own throwaway copy so the pipeline is deterministic.
 */
function isolatedProjectRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'folderforge-policy-pipeline-'));
  // Never copy .folderforge: previous runs leave a multi-megabyte audit chain
  // inside the committed fixture, and inheriting a truncated chain makes every
  // approval call fail preflight with AUDIT_UNAVAILABLE.
  cpSync(TS_FIXTURE, root, {
    recursive: true,
    filter: (source) => !source.includes('.folderforge'),
  });
  isolatedRoots.push(root);
  return root;
}

afterAll(() => {
  for (const root of isolatedRoots) rmSync(root, { recursive: true, force: true });
});

function setup(mode: PolicyMode, allowHostDangerTerminal = false) {
  const config = loadConfig({ projectRoot: isolatedProjectRoot() });
  config.policy.defaultMode = mode;
  if (allowHostDangerTerminal) {
    config.terminal.sandbox = { mode: 'process', requireInDanger: false };
  }
  const container = new Container(config);
  container.policy.setMode(mode);
  const registry = buildRegistry(container);
  return { container, registry };
}

describe('policy pipeline: mode gating', () => {
  it('readonly mode denies any mutating tool', async () => {
    const { registry } = setup('readonly');
    const res = await registry.call('file_write', { path: 'x.txt', content: 'hi' });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/readonly/i);
  });

  it('readonly mode still allows pure reads', async () => {
    const { registry } = setup('readonly');
    const res = await registry.call('policy_get', {});
    expect(res.ok).toBe(true);
  });

  it('safe mode allows LOW reads without approval', async () => {
    const { registry } = setup('safe');
    const res = await registry.call('workspace_status', {});
    expect(res.ok).toBe(true);
  });
});

describe('policy pipeline: approval gating', () => {
  it('HIGH-risk tool returns an approvalId and creates a pending request', async () => {
    const { container, registry } = setup('safe');
    const before = container.policy.approvals.all().length;
    const res = await registry.call('file_delete', { path: 'src/calculator.ts' });
    expect(res.ok).toBe(false);
    expect(res.approvalId).toBeDefined();
    expect(container.policy.approvals.all().length).toBe(before + 1);
  });

  it('CRITICAL tool is denied outright in safe/dev mode (no approval offered)', async () => {
    const { registry } = setup('dev');
    const res = await registry.call('git_push', { remote: 'origin', branch: 'main' });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/CRITICAL/i);
    expect(res.approvalId).toBeUndefined();
  });

  it('danger mode bypasses HIGH and CRITICAL approval gates without creating requests', async () => {
    const { container, registry } = setup('danger', true);
    const before = container.policy.approvals.all().length;

    const high = await registry.call('shell_exec', { command: 'echo danger-ok' });
    expect(high.ok).toBe(true);
    expect(high.approvalId).toBeUndefined();

    const critical = container.policy.evaluate(
      'git_push',
      'CRITICAL',
      true,
      { remote: 'origin', branch: 'main' },
      'agent:test'
    );
    expect(critical.kind).toBe('allow');
    expect(container.policy.approvals.all()).toHaveLength(before);

    const explanation = container.policy.explain(
      'git_push',
      'CRITICAL',
      true,
      { remote: 'origin', branch: 'main' },
    );
    expect(explanation.decision).toBe('allow');
    expect(explanation.factors).toContain('danger mode bypasses all approval requirements');
  });

  it('danger mode fails closed for host command execution when a container sandbox is required', async () => {
    const { container, registry } = setup('danger');
    const res = await registry.call('shell_exec', { command: 'echo must-not-run-on-host' });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/requires terminal\.sandbox\.mode docker or podman/i);
    expect(res.approvalId).toBeUndefined();
    expect(container.policy.explain('shell_exec', 'HIGH', true, { command: 'echo x' }))
      .toMatchObject({
        decision: 'deny',
        mode: 'danger',
        factors: ['danger command execution requires an enforced container sandbox'],
      });
  });

  it('danger mode still hard-denies destructive blocked commands', async () => {
    const { registry } = setup('danger', true);
    const res = await registry.call('shell_exec', { command: 'git push --force origin main' });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Blocked destructive command/i);
    expect(res.approvalId).toBeUndefined();
  });

  it('a session-scoped approval lets the same tool through next time', async () => {
    const { container, registry } = setup('safe');
    const first = await registry.call('file_delete', { path: 'src/calculator.ts' });
    expect(first.approvalId).toBeDefined();
    container.policy.approvals.approve(first.approvalId!, 'session');

    // The same tool should now pass the gate. file_delete on a missing path
    // fails for an UNRELATED reason (not found), not because it was gated again.
    const second = await registry.call('file_delete', { path: 'does-not-exist.txt' });
    expect(second.approvalId).toBeUndefined();
  });

  it('a once-scoped approval does not grant a standing session allowance', async () => {
    const { container, registry } = setup('safe');
    const first = await registry.call('file_delete', { path: 'a.txt' });
    container.policy.approvals.approve(first.approvalId!, 'once');
    const second = await registry.call('file_delete', { path: 'b.txt' });
    expect(second.approvalId).toBeDefined();
  });
});

describe('policy pipeline: shell_exec runtime risk classification', () => {
  it('approval-gates even benign-looking commands because shell access is not workspace-sandboxed', async () => {
    const { registry } = setup('dev');
    const res = await registry.call('shell_exec', { command: 'echo hello' });
    expect(res.ok).toBe(false);
    expect(res.approvalId).toBeDefined();
  });

  it('HIGH command (e.g. git push) is gated by approval', async () => {
    const { registry } = setup('dev');
    const res = await registry.call('shell_exec', { command: 'git push origin main' });
    expect(res.ok).toBe(false);
    expect(res.approvalId).toBeDefined();
  });
});

describe('policy pipeline: audit and prohibited side effects', () => {
  it('records a tool_call and a terminal event for an allowed call', async () => {
    const { container, registry } = setup('safe');
    await registry.call('workspace_status', {});
    const events = container.audit.recent(20).map((e) => e.type);
    expect(events).toContain('tool_call');
    expect(events.some((t) => t === 'tool_result' || t === 'tool_error')).toBe(true);
  });

  it('records a policy_deny event when a call is denied', async () => {
    const { container, registry } = setup('readonly');
    await registry.call('file_write', { path: 'x.txt', content: 'hi' });
    const events = container.audit.recent(20).map((e) => e.type);
    expect(events).toContain('policy_deny');
  });

  it('denied calls do not execute or produce a success audit event', async () => {
    const { container, registry } = setup('readonly');
    const result = await registry.call('file_write', { path: 'x.txt', content: 'hi' });
    expect(result.execution).toBe('not_started');
    expect(existsSync(join(container.projectRoot(), 'x.txt'))).toBe(false);
    expect(container.audit.recent(20)).not.toContainEqual(expect.objectContaining({
      type: 'tool_result', tool: 'file_write',
    }));
  });

  it('approval-gated calls do not execute or produce a success audit event', async () => {
    const { container, registry } = setup('safe');
    const result = await registry.call('file_delete', { path: 'src/calculator.ts' });
    expect(result.execution).toBe('not_started');
    expect(result.approvalId).toBeDefined();
    expect(existsSync(join(container.projectRoot(), 'src/calculator.ts'))).toBe(true);
    const events = container.audit.recent(20);
    expect(events).toContainEqual(expect.objectContaining({ type: 'approval_request', tool: 'file_delete' }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'tool_result', tool: 'file_delete' }));
  });
});

describe('policy pipeline: unknown tool', () => {
  it('returns a clear error and does not throw', async () => {
    const { registry } = setup('dev');
    const res = await registry.call('not_a_real_tool', {});
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Unknown tool/);
  });
});
