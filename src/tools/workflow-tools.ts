import type { ToolCallControl, ToolDefinition, ToolPrincipal, ToolResult } from '../core/types.js';
import type { ApprovalState } from '../policy/approvals.js';
import {
  checkWorkflowExpectation,
  resolveWorkflowValue,
  validateWorkflowDefinition,
  workflowEvidence,
  type WorkflowRun,
  type WorkflowStepDefinition,
} from '../workflows/workflow-manager.js';
import { assertWorkflowCredentialFresh, resolveWorkflowAuthority } from '../workflows/workflow-authority.js';
import { defineTool } from './registry.js';
import { paginate, readPageParams } from './pagination.js';

const runSchema = { type: 'object', additionalProperties: true } as const;

function fail(error: unknown): ToolResult {
  return { ok: false, error: error instanceof Error ? error.message : String(error) };
}

function workflowPrincipal(ctx: Parameters<ToolDefinition['handler']>[1]): ToolPrincipal {
  return ctx.control?.principal ?? { id: 'agent:unknown', role: 'agent' };
}

function redactedArgs(args: Record<string, unknown>, redact: (text: string) => string): Record<string, unknown> {
  try {
    return JSON.parse(redact(JSON.stringify(args))) as Record<string, unknown>;
  } catch {
    return { redacted: true };
  }
}

function definitionStep(run: WorkflowRun, id: string): WorkflowStepDefinition {
  const step = run.definition.steps.find((item) => item.id === id);
  if (!step) throw new Error(`Workflow definition step missing: ${id}`);
  return step;
}

function approvalState(run: WorkflowRun, ctx: Parameters<ToolDefinition['handler']>[1]): ApprovalState | undefined {
  const waiting = run.steps.find((step) => step.state === 'awaiting_approval');
  if (!waiting?.approvalId) return undefined;
  return ctx.container.policy.approvals.get(waiting.approvalId)?.state;
}

async function executeWorkflow(
  run: WorkflowRun,
  ctx: Parameters<ToolDefinition['handler']>[1],
  control?: ToolCallControl,
  authoritySha256?: string,
): Promise<ToolResult> {
  const manager = ctx.container.workflows;
  const principal = workflowPrincipal(ctx);
  // An admin can inspect and contain a managed run, but cannot execute its
  // persisted child calls without that run's live grant/launch authority.
  if (run.authoritySha256 !== authoritySha256) throw new Error('Managed workflow execution authority is unavailable.');
  const assertCurrent = async () => {
    if (await resolveWorkflowAuthority(control) !== authoritySha256) {
      throw new Error('Managed workflow authority changed. Do not replay the workflow automatically.');
    }
    assertWorkflowCredentialFresh(control);
  };
  const checkpoint = (run: WorkflowRun) => {
    // Evidence shaping and synchronous checks can consume time after the
    // awaited child authorization. Fence the durable checkpoint itself.
    assertWorkflowCredentialFresh(control);
    return manager.checkpoint(run, principal, authoritySha256);
  };
  await assertCurrent();
  const taskControl: ToolCallControl = {
    ...(control ?? {}),
    principal: { ...principal, taskId: run.id },
    ...(authoritySha256 ? { assertAuthority: assertCurrent } : {}),
  };
  if (run.state === 'completed') return { ok: true, data: manager.report(run) };
  if (run.state === 'cancelled' || run.state === 'failed') {
    return { ok: false, error: `Workflow ${run.id} is ${run.state}.`, data: manager.report(run) };
  }

  const waiting = run.steps.find((step) => step.state === 'awaiting_approval');
  if (waiting) {
    const state = approvalState(run, ctx);
    if (!state || state === 'pending') {
      run.state = 'paused';
      run.pauseReason = `Awaiting approval ${waiting.approvalId} for ${waiting.tool}.`;
      run = checkpoint(run);
      return { ok: true, data: manager.report(run) };
    }
    if (state === 'denied' || state === 'expired') {
      waiting.state = 'failed';
      waiting.completedAt = Date.now();
      waiting.note = `Approval ${state}.`;
      run.state = 'failed';
      run.failure = waiting.note;
      run.completedAt = Date.now();
      run = checkpoint(run);
      return { ok: false, error: run.failure ?? 'Workflow failed.', data: manager.report(run) };
    }
    waiting.state = 'pending';
    delete waiting.approvalId;
    delete run.pauseReason;
  }

  run.state = 'running';
  run.startedAt ??= Date.now();
  run = checkpoint(run);

  while (true) {
    if (control?.signal?.aborted) {
      run.state = 'paused';
      run.pauseReason = 'Execution cancelled by client; resume will continue from the next unfinished step.';
      run = checkpoint(run);
      return { ok: true, data: manager.report(run) };
    }
    const persisted = manager.get(run.id, principal, authoritySha256);
    if (persisted.state === 'cancelled') {
      return { ok: false, error: `Workflow ${run.id} was cancelled.`, data: manager.report(persisted) };
    }
    if (persisted.state === 'paused') {
      return { ok: true, data: manager.report(persisted) };
    }

    for (const step of run.steps.filter((item) => item.state === 'pending')) {
      const def = definitionStep(run, step.id);
      const deps = def.dependsOn ?? [];
      const failedDep = deps.find((id) => {
        const dep = run.steps.find((item) => item.id === id);
        return dep?.state === 'failed' || dep?.state === 'skipped';
      });
      if (failedDep) {
        step.state = 'skipped';
        step.completedAt = Date.now();
        step.note = `Skipped because dependency ${failedDep} did not succeed.`;
      }
    }

    const unfinished = run.steps.filter((step) => ['pending', 'running', 'awaiting_approval'].includes(step.state));
    if (unfinished.length === 0) {
      const failed = run.steps.find((step) => step.state === 'failed');
      run.state = failed ? 'failed' : 'completed';
      if (failed?.note) run.failure = failed.note;
      else delete run.failure;
      run.completedAt = Date.now();
      delete run.currentStepId;
      run = checkpoint(run);
      return failed
        ? { ok: false, error: run.failure ?? 'Workflow failed.', data: manager.report(run) }
        : { ok: true, data: manager.report(run) };
    }

    const step = run.steps.find((candidate) => {
      if (candidate.state !== 'pending') return false;
      const deps = definitionStep(run, candidate.id).dependsOn ?? [];
      return deps.every((id) => run.steps.find((item) => item.id === id)?.state === 'succeeded');
    });
    if (!step) {
      run.state = 'failed';
      run.failure = 'Workflow cannot make progress; dependencies are unresolved.';
      run.completedAt = Date.now();
      run = checkpoint(run);
      return { ok: false, error: run.failure ?? 'Workflow failed.', data: manager.report(run) };
    }

    const def = definitionStep(run, step.id);
    let args: Record<string, unknown>;
    try {
      const resolved = resolveWorkflowValue(def.args ?? {}, run);
      if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
        throw new Error(`Resolved args for ${step.id} are not an object.`);
      }
      args = resolved as Record<string, unknown>;
    } catch (error) {
      step.state = 'failed';
      step.completedAt = Date.now();
      step.note = error instanceof Error ? error.message : String(error);
      run.state = 'failed';
      run.failure = step.note ?? `Step ${step.id} failed.`;
      run.completedAt = Date.now();
      run = checkpoint(run);
      return { ok: false, error: run.failure ?? 'Workflow failed.', data: manager.report(run) };
    }

    step.state = 'running';
    step.attempts++;
    step.startedAt = Date.now();
    step.resolvedArgs = redactedArgs(args, (text) => ctx.container.policy.secret.redact(text));
    run.currentStepId = step.id;
    run = checkpoint(run);
    if (run.state === 'paused' || run.state === 'cancelled') {
      return {
        ok: run.state === 'paused',
        ...(run.state === 'cancelled' ? { error: `Workflow ${run.id} was cancelled.` } : {}),
        data: manager.report(run),
      };
    }
    await control?.reportProgress?.(
      run.steps.filter((item) => ['succeeded', 'skipped'].includes(item.state)).length,
      run.steps.length,
      `${step.role}: ${step.tool}`
    );

    // Progress callbacks await transport I/O. Revalidate before dispatch and
    // before persisting the child result. A revoked in-flight step remains
    // unresolved rather than becoming replayable or exposing stale evidence.
    await assertCurrent();
    const beforeDispatch = manager.get(run.id, principal, authoritySha256);
    if (beforeDispatch.state === 'paused' || beforeDispatch.state === 'cancelled') {
      run = checkpoint(run);
      return {
        ok: run.state === 'paused',
        ...(run.state === 'cancelled' ? { error: `Workflow ${run.id} was cancelled.` } : {}),
        data: manager.report(run),
      };
    }
    if (beforeDispatch.state !== 'running' || beforeDispatch.revision !== run.revision) {
      throw new Error('Workflow checkpoint changed before child dispatch; refusing stale execution.');
    }
    const result = await ctx.container.registry.callAgent(step.tool, args, taskControl);
    await assertCurrent();
    const evidence = workflowEvidence(result, (text) => ctx.container.policy.secret.redact(text), step.tool);
    step.evidence = evidence;
    step.completedAt = Date.now();

    if (result.approvalId) {
      step.state = 'awaiting_approval';
      step.approvalId = result.approvalId;
      step.note = result.error ?? 'Approval required.';
      run.state = 'paused';
      run.pauseReason = `Awaiting approval ${result.approvalId} for ${step.tool}.`;
      run = checkpoint(run);
      return { ok: true, data: manager.report(run) };
    }

    const expectation = checkWorkflowExpectation(def.expect, evidence);
    if (result.ok && expectation.passed) {
      step.state = 'succeeded';
      delete step.note;
      run = checkpoint(run);
      continue;
    }

    step.state = 'failed';
    step.note = expectation.reason ?? result.error ?? `${step.tool} failed.`;
    run = checkpoint(run);
    if (def.continueOnError) continue;
    run.state = 'failed';
    run.failure = step.note ?? `${step.tool} failed.`;
    run.completedAt = Date.now();
    run = checkpoint(run);
    return { ok: false, error: run.failure ?? 'Workflow failed.', data: manager.report(run) };
  }
}

export function workflowTools(): ToolDefinition[] {
  return [
    defineTool({
      name: 'workflow_create',
      description: 'Validate and persist a workflow definition. ' +
        'Roles, allowedTools, and step ids are required. Example definition: ' +
        '{"name":"my-wf","roles":{"executor":{"allowedTools":["shell_exec"]}},"steps":[{"id":"step1","role":"executor","tool":"shell_exec","args":{"command":"echo hi"}}]}. ' +
        'Recursive workflow tool calls and detected secrets are rejected.',
      group: 'workflow', mutates: true, risk: 'MEDIUM',
      inputSchema: {
        type: 'object',
        properties: {
          definition: { type: 'object', additionalProperties: true },
          objective: { type: 'string', maxLength: 8000 },
          acceptanceCriteria: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 2000 } },
          isolationId: { type: 'string' },
          knownLimitations: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 2000 } },
        },
        required: ['definition'],
        additionalProperties: false,
      },
      outputSchema: runSchema,
      handler: async (args, ctx) => {
        try {
          const serialized = JSON.stringify(args.definition ?? {});
          const findings = ctx.container.policy.secret.scan(serialized);
          if (findings.length) return { ok: false, error: `Workflow definition contains ${findings.length} possible secret(s); use governed env/file references instead.` };
          const available = new Set<string>(
            ctx.container.registry.listAgentActive().map((tool: ToolDefinition) => tool.name)
          );
          const definition = validateWorkflowDefinition(args.definition, available);
          const isolationId = typeof args.isolationId === 'string' ? args.isolationId : undefined;
          if (isolationId && !ctx.container.isolation.get(isolationId)) {
            return { ok: false, error: `Unknown isolation: ${isolationId}` };
          }
          const authoritySha256 = await resolveWorkflowAuthority(ctx.control);
          assertWorkflowCredentialFresh(ctx.control);
          const run = ctx.container.workflows.create(
            definition,
            workflowPrincipal(ctx),
            {
              ...(typeof args.objective === 'string' ? { objective: args.objective } : {}),
              ...(Array.isArray(args.acceptanceCriteria)
                ? { acceptanceCriteria: args.acceptanceCriteria.map(String) }
                : {}),
              ...(isolationId ? { isolationId } : {}),
              ...(Array.isArray(args.knownLimitations)
                ? { knownLimitations: args.knownLimitations.map(String) }
                : {}),
            },
            authoritySha256,
          );
          return { ok: true, data: ctx.container.workflows.report(run) };
        } catch (error) { return fail(error); }
      },
    }),
    defineTool({
      name: 'workflow_run',
      description: 'Execute a created workflow through the normal tool policy/audit pipeline until completion, failure, cancellation, or approval pause.',
      group: 'workflow', mutates: true, risk: 'MEDIUM',
      inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Workflow run id from workflow_create.' }, workflowId: { type: 'string', description: 'Alias for id.' } }, required: [] },
      outputSchema: runSchema,
      handler: async (args, ctx) => {
        try {
          const runId = String(args.id ?? args.workflowId ?? '');
          const authoritySha256 = await resolveWorkflowAuthority(ctx.control);
          const run = ctx.container.workflows.get(runId, workflowPrincipal(ctx), authoritySha256);
          if (run.state !== 'created') return { ok: false, error: `workflow_run requires created state; current=${run.state}. Use workflow_resume for paused runs.`, data: ctx.container.workflows.report(run) };
          return await executeWorkflow(run, ctx, ctx.control, authoritySha256);
        } catch (error) { return fail(error); }
      },
    }),
    defineTool({
      name: 'workflow_resume',
      description: 'Resume a paused workflow without replaying successful steps. Approved one-shot child calls are consumed exactly once.',
      group: 'workflow', mutates: true, risk: 'MEDIUM',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      outputSchema: runSchema,
      handler: async (args, ctx) => {
        try {
          const authoritySha256 = await resolveWorkflowAuthority(ctx.control);
          const run = ctx.container.workflows.get(String(args.id ?? ''), workflowPrincipal(ctx), authoritySha256);
          if (run.state !== 'paused') return { ok: false, error: `workflow_resume requires paused state; current=${run.state}.`, data: ctx.container.workflows.report(run) };
          return await executeWorkflow(run, ctx, ctx.control, authoritySha256);
        } catch (error) { return fail(error); }
      },
    }),
    defineTool({
      name: 'workflow_status',
      description: 'Read one persisted workflow checkpoint and its bounded/redacted step evidence.',
      group: 'workflow', mutates: false, risk: 'LOW',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      outputSchema: runSchema,
      handler: async (args, ctx) => {
        try { return { ok: true, data: ctx.container.workflows.view(ctx.container.workflows.get(String(args.id ?? ''), workflowPrincipal(ctx), await resolveWorkflowAuthority(ctx.control))) }; }
        catch (error) { return fail(error); }
      },
    }),
    defineTool({
      name: 'workflow_list',
      description: 'Page persisted workflow runs without exposing raw unredacted definitions. Pass nextOffset as offset to enumerate all authorized runs.',
      group: 'workflow', mutates: false, risk: 'LOW',
      inputSchema: { type: 'object', properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        offset: { type: 'integer', minimum: 0 },
      } },
      outputSchema: { type: 'object', properties: {
        runs: { type: 'array', items: runSchema },
        total: { type: 'integer', minimum: 0 },
        offset: { type: 'integer', minimum: 0 },
        count: { type: 'integer', minimum: 0 },
        truncated: { type: 'boolean' },
        nextOffset: { type: ['integer', 'null'], minimum: 0 },
      }, required: ['runs', 'total', 'offset', 'count', 'truncated', 'nextOffset'] },
      handler: async (args, ctx) => {
        const { offset, limit } = readPageParams(args, 50);
        const { items: runs, ...page } = paginate(
          ctx.container.workflows.listAll(workflowPrincipal(ctx), await resolveWorkflowAuthority(ctx.control)), offset, Math.min(200, limit),
        );
        return { ok: true, data: { runs, ...page } };
      },
    }),
    defineTool({
      name: 'workflow_cancel',
      description: 'Cancel a non-terminal persisted workflow. A running executor observes the checkpoint before starting another step.',
      group: 'workflow', mutates: true, risk: 'MEDIUM',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      outputSchema: runSchema,
      handler: async (args, ctx) => {
        try {
          const digest = await resolveWorkflowAuthority(ctx.control);
          assertWorkflowCredentialFresh(ctx.control);
          return { ok: true, data: ctx.container.workflows.report(ctx.container.workflows.cancel(String(args.id ?? ''), workflowPrincipal(ctx), digest)) };
        } catch (error) { return fail(error); }
      },
    }),
    defineTool({
      name: 'workflow_pause',
      description: 'Pause a non-terminal owned workflow. A running executor stops before the next step.',
      group: 'workflow', mutates: true, risk: 'MEDIUM',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' }, reason: { type: 'string', maxLength: 2000 } },
        required: ['id'],
        additionalProperties: false,
      },
      outputSchema: runSchema,
      handler: async (args, ctx) => {
        try {
          const digest = await resolveWorkflowAuthority(ctx.control);
          assertWorkflowCredentialFresh(ctx.control);
          const run = ctx.container.workflows.pause(
            String(args.id ?? ''),
            workflowPrincipal(ctx),
            typeof args.reason === 'string' ? args.reason : undefined,
            digest,
          );
          return { ok: true, data: ctx.container.workflows.report(run) };
        } catch (error) { return fail(error); }
      },
    }),
    defineTool({
      name: 'workflow_handoff',
      description: 'Create a short-lived, one-time workflow claim token for an exact target principal.',
      group: 'workflow', mutates: true, risk: 'HIGH',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          targetPrincipalId: { type: 'string', minLength: 1, maxLength: 256 },
          ttlMs: { type: 'integer', minimum: 1000, maximum: 86400000 },
        },
        required: ['id', 'targetPrincipalId'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object', additionalProperties: true },
      handler: async (args, ctx) => {
        try {
          const digest = await resolveWorkflowAuthority(ctx.control);
          assertWorkflowCredentialFresh(ctx.control);
          const result = ctx.container.workflows.handoff(
            String(args.id ?? ''),
            workflowPrincipal(ctx),
            String(args.targetPrincipalId ?? ''),
            Number(args.ttlMs ?? 15 * 60 * 1000),
            digest,
          );
          return {
            ok: true,
            data: {
              workflow: ctx.container.workflows.report(result.run),
              claimToken: result.token,
            },
          };
        } catch (error) { return fail(error); }
      },
    }),
    defineTool({
      name: 'workflow_claim',
      description: 'Claim a workflow handoff as its exact target principal using the one-time token.',
      group: 'workflow', mutates: true, risk: 'MEDIUM',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' }, claimToken: { type: 'string', minLength: 32, maxLength: 256 } },
        required: ['id', 'claimToken'],
        additionalProperties: false,
      },
      outputSchema: runSchema,
      handler: async (args, ctx) => {
        try {
          const digest = await resolveWorkflowAuthority(ctx.control);
          assertWorkflowCredentialFresh(ctx.control);
          const run = ctx.container.workflows.claim(
            String(args.id ?? ''),
            String(args.claimToken ?? ''),
            workflowPrincipal(ctx),
            digest,
          );
          return { ok: true, data: ctx.container.workflows.report(run) };
        } catch (error) { return fail(error); }
      },
    }),
    defineTool({
      name: 'workflow_report',
      description: 'Return a reproducible workflow report with role scopes, step states, bounded evidence, duration, and resumability.',
      group: 'workflow', mutates: false, risk: 'LOW',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      outputSchema: runSchema,
      handler: async (args, ctx) => {
        try { return { ok: true, data: ctx.container.workflows.report(ctx.container.workflows.get(String(args.id ?? ''), workflowPrincipal(ctx), await resolveWorkflowAuthority(ctx.control))) }; }
        catch (error) { return fail(error); }
      },
    }),
  ];
}
