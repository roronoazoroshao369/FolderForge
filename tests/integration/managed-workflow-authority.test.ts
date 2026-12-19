import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema, CreateTaskResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { agentPrincipalFromCredential, withExecutionContext } from '../../src/core/principal.js';
import { workspaceFingerprint } from '../../src/operator/trusted-host-scope.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import { managedWorkflowAuthoritySha256, type ManagedAuthorityGuard } from '../../src/server/managed-authority.js';
import { buildRegistry } from '../../src/tools/index.js';
import { defineTool } from '../../src/tools/registry.js';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createModernMcpServer } from '../../src/server/protocol/modern-adapter.js';

const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ff-managed-workflow-')));
  roots.push(root);
  writeFileSync(join(root, 'hello.txt'), 'private workflow evidence');
  const config = defaultConfig(root);
  config.policy.defaultMode = 'danger';
  const container = new Container(config);
  const registry = buildRegistry(container);
  function identity(revision?: number, session = 'fixture-session', lease = 'fixture-lease', credential = 'disposable-workflow-fixture', live = () => true) {
    const principal = withExecutionContext(agentPrincipalFromCredential(credential), root, session);
    const managedAuthority: ManagedAuthorityGuard | undefined = revision === undefined ? undefined : async () => {
      if (!live()) throw new Error('WORKSPACE_BINDING_STALE');
      return {
        authority: 'managed-launch', workspaceId: 'fleet-fixture', canonicalRoot: root,
        workspaceFingerprint: workspaceFingerprint(root), grantId: `fixture-grant-${revision}`, grantRevision: revision,
        principalId: principal.id, sessionId: principal.sessionId ?? null,
        capsuleId: 'fleet:fixture:lease', operationId: randomUUID(), executionMode: 'trusted-host', effectiveLimits: {},
        leaseId: lease, executorSessionId: 'fixture-process-session', executorPid: process.pid,
        authMode: 'token', toolsPreset: 'full', policyMode: 'danger',
      };
    };
    return { principal, ...(managedAuthority ? { managedAuthority } : {}) };
  }
  async function connect(...args: Parameters<typeof identity>) {
    const auth = identity(...args);
    const server = createMcpServer(registry, {
      name: 'folderforge-managed-workflow-fixture', version: '0.0.0-test', roots: [root], container, ...auth,
    });
    const client = new Client({ name: 'workflow-sdk-fixture', version: '1.0.0' },
      { capabilities: { tasks: { list: {}, cancel: {} } } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    closers.push(async () => { await client.close().catch(() => undefined); await server.close().catch(() => undefined); });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }
  return { root, connect, container, registry, identity };
}

const definition = {
  name: 'managed workflow',
  roles: { reader: { allowedTools: ['file_read'] } },
  steps: [{ id: 'read', role: 'reader', tool: 'file_read', args: { path: 'hello.txt' } }],
};

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  return client.callTool({ name, arguments: args }, CallToolResultSchema);
}

async function create(client: Client) {
  const result = await call(client, 'workflow_create', { definition });
  expect(result.isError).not.toBe(true);
  const id = (result.structuredContent as { id?: string })?.id;
  expect(id).toMatch(/^wf_/);
  return id!;
}

describe('legacy SDK managed mutation receipt', () => {
  it.each(['during the handler', 'at delivery'] as const)(
    'returns a generic uncertain receipt when authority is revoked %s',
    async (revocationPoint) => {
      const fixture = setup();
      const name = 'test_managed_receipt_mutation';
      const privateMarker = 'private mutation result';
      let live = true;
      let executions = 0;
      fixture.registry.register(defineTool({
        name, description: 'Disposable managed mutation', group: 'file', risk: 'LOW', mutates: true,
        inputSchema: { type: 'object' },
        handler: async () => {
          executions++;
          if (revocationPoint === 'during the handler') live = false;
          return {
            ok: true,
            data: { marker: privateMarker },
            diff: privateMarker,
            content: [{ type: 'text', text: privateMarker }],
          };
        },
      }));
      const managed = await fixture.connect(1, undefined, undefined, undefined, () => live);
      const original = fixture.registry.callAgent.bind(fixture.registry);
      let registryResult: Awaited<ReturnType<typeof original>> | undefined;
      const observed = vi.spyOn(fixture.registry, 'callAgent').mockImplementation(async (...args) => {
        const result = await original(...args);
        if (args[0] === name) {
          registryResult = result;
          // Revoke after the real registry has authorized its result, before SDK delivery.
          if (revocationPoint === 'at delivery') live = false;
        }
        return result;
      });
      try {
        const response = await call(managed, name).catch((error: unknown) => ({
          code: error instanceof Error && 'code' in error ? error.code : undefined,
          message: error instanceof Error ? error.message : String(error),
          data: error instanceof Error && 'data' in error ? error.data : undefined,
        }));

        expect(executions).toBe(1);
        if (revocationPoint === 'during the handler') {
          expect(registryResult).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
        } else {
          expect(registryResult).toMatchObject({ ok: true, execution: 'executed', data: { marker: privateMarker } });
        }
        expect(JSON.stringify(response)).not.toContain(privateMarker);
        expect(response).toMatchObject({
          isError: true,
          content: expect.arrayContaining([
            expect.objectContaining({ type: 'text', text: expect.stringMatching(/do not retry automatically/i) }),
            expect.objectContaining({ type: 'text', text: expect.stringMatching(/"execution"\s*:\s*"outcome_uncertain"/) }),
          ]),
        });
      } finally {
        observed.mockRestore();
      }
    },
  );

  it('denies delivery of a read when managed authority is revoked during its handler', async () => {
    const fixture = setup();
    const privateMarker = 'private read result';
    let live = true;
    let executions = 0;
    fixture.registry.register(defineTool({
      name: 'test_managed_receipt_read', description: 'Disposable managed read', group: 'file', risk: 'LOW', mutates: false,
      inputSchema: { type: 'object' },
      handler: async () => {
        executions++;
        live = false;
        return { ok: true, data: { marker: privateMarker } };
      },
    }));
    const managed = await fixture.connect(1, undefined, undefined, undefined, () => live);
    const response = call(managed, 'test_managed_receipt_read');
    await expect(response).rejects.toThrow(/WORKSPACE_BINDING_STALE/);
    await expect(response).rejects.not.toThrow(/private read result|outcome_uncertain/);
    expect(executions).toBe(1);
  });
});

describe('SDK managed persistent workflow authority', () => {
  it('isolates grant/lease generations across workflow tools, proof tools and resources; permits same-grant reconnect', async () => {
    const fixture = setup();
    const old = await fixture.connect(1);
    const pausedId = await create(old);
    expect((await call(old, 'workflow_pause', { id: pausedId })).isError).not.toBe(true);
    const doneId = await create(old);
    const ran = await call(old, 'workflow_run', { id: doneId });
    expect(ran.isError).not.toBe(true);
    expect(JSON.stringify(ran)).toContain('private workflow evidence');
    const proved = await call(old, 'workflow_proof_pack', { id: doneId });
    expect(proved.isError).not.toBe(true);
    const proofPack = (proved.structuredContent as { proofPack: { id: string; directory: string } }).proofPack;
    const proofId = proofPack.id;
    const binding = fixture.container.workflows.get(doneId).authoritySha256;
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(ran)).not.toContain(binding);
    expect(readFileSync(join(proofPack.directory, 'report.json'), 'utf8')).not.toContain(binding);
    expect(JSON.stringify(proved)).not.toContain(binding);

    const renewed = await fixture.connect(1, 'new-session');
    expect((await call(renewed, 'workflow_status', { id: pausedId })).isError).not.toBe(true);
    expect(JSON.stringify(await renewed.readResource({ uri: 'folderforge://workflows' }))).toContain(doneId);
    expect((await call(renewed, 'workflow_proof_verify', { id: doneId, proofPackId: proofId })).isError).not.toBe(true);

    for (const other of [await fixture.connect(2), await fixture.connect(1, 'new-session', 'new-lease'), await fixture.connect()]) {
      for (const tool of ['workflow_status', 'workflow_report', 'workflow_resume', 'workflow_cancel', 'workflow_pause', 'workflow_run']) {
        expect((await call(other, tool, { id: pausedId })).isError, tool).toBe(true);
      }
      for (const [tool, args] of [
        ['workflow_status', { id: doneId }], ['workflow_report', { id: doneId }],
        ['workflow_proof_list', { id: doneId }], ['workflow_proof_pack', { id: doneId }],
        ['workflow_proof_verify', { id: doneId, proofPackId: proofId }],
      ] as const) {
        const result = await call(other, tool, args);
        expect(result.isError, tool).toBe(true);
        expect(JSON.stringify(result)).not.toContain('private workflow evidence');
      }
      expect(JSON.stringify(await call(other, 'workflow_list'))).not.toContain(pausedId);
      expect(JSON.stringify(await other.readResource({ uri: 'folderforge://workflows' }))).not.toContain(doneId);
    }
    expect((await call(renewed, 'workflow_resume', { id: pausedId })).isError).not.toBe(true);
  });

  it('does not adopt old unbound workflow records nor use an unbound handoff to bypass managed access', async () => {
    const fixture = setup();
    const local = await fixture.connect();
    const legacyId = await create(local);
    expect((await call(local, 'workflow_pause', { id: legacyId })).isError).not.toBe(true);
    const managed = await fixture.connect(1);
    expect((await call(managed, 'workflow_status', { id: legacyId })).isError).toBe(true);
    expect((await call(managed, 'workflow_resume', { id: legacyId })).isError).toBe(true);
    expect(JSON.stringify(await call(managed, 'workflow_list'))).not.toContain(legacyId);
    expect(JSON.stringify(await managed.readResource({ uri: 'folderforge://workflows' }))).not.toContain(legacyId);
    const managedId = await create(managed);
    const refusedHandoff = await call(managed, 'workflow_handoff', { id: managedId, targetPrincipalId: 'credential:other' });
    expect(refusedHandoff.isError).toBe(true);
    expect(JSON.stringify(refusedHandoff)).toContain('requires verified source and target grants');
    const localSender = await fixture.connect(undefined, 'sender-session', 'fixture-lease', 'local-sender');
    const handoffId = await create(localSender);
    const target = fixture.identity(1).principal.id;
    const handoff = await call(localSender, 'workflow_handoff', { id: handoffId, targetPrincipalId: target });
    expect(handoff.isError).not.toBe(true);
    const claimToken = (handoff.structuredContent as { claimToken: string }).claimToken;
    const refusedClaim = await call(managed, 'workflow_claim', { id: handoffId, claimToken });
    expect(refusedClaim.isError).toBe(true);
    expect(JSON.stringify(refusedClaim)).toContain('requires verified source and target grants');
    // The denied claim does not consume the token or change the unmanaged handoff.
    expect((await call(local, 'workflow_claim', { id: handoffId, claimToken })).isError).not.toBe(true);
    expect((await call(local, 'workflow_resume', { id: legacyId })).isError).not.toBe(true);
  });

  it('binds task-augmented workflow_create to the same grant, not a legacy workflow', async () => {
    const fixture = setup();
    const managed = await fixture.connect(1);
    const created = await managed.request({
      method: 'tools/call', params: { name: 'workflow_create', arguments: { definition }, task: { ttl: 60_000 } },
    }, CreateTaskResultSchema);
    const taskId = created.task.taskId;
    await vi.waitFor(async () => expect((await managed.experimental.tasks.getTask(taskId)).status).toBe('completed'));
    const result = await managed.experimental.tasks.getTaskResult(taskId, CallToolResultSchema);
    const id = (result.structuredContent as { id?: string })?.id;
    expect(id).toMatch(/^wf_/);
    expect((await call(managed, 'workflow_status', { id })).isError).not.toBe(true);
    for (const other of [await fixture.connect(2), await fixture.connect()]) {
      expect((await call(other, 'workflow_status', { id })).isError).toBe(true);
      expect(JSON.stringify(await call(other, 'workflow_list'))).not.toContain(id);
    }
  });
  it('does not persist child workflow evidence when the original queued OAuth credential expires after child delivery', async () => {
    const fixture = setup();
    const principal = withExecutionContext({
      id: 'oauth:workflow-fixture', authMode: 'oauth', role: 'agent',
      readScope: 'read', writeScope: 'write', scopes: ['read', 'write'],
    }, fixture.root, 'oauth-session');
    const created = await fixture.registry.callAgent('workflow_create', { definition }, { principal });
    expect(created.ok).toBe(true);
    const id = (created.data as { id: string }).id;
    vi.useFakeTimers({ toFake: ['Date'] });
    const expiry = Date.now() + 500;
    const original = fixture.registry.callAgent.bind(fixture.registry);
    const wrapped = vi.spyOn(fixture.registry, 'callAgent').mockImplementation(async (name, args, control) => {
      const result = await original(name, args, control);
      if (name === 'file_read') {
        expect(result.ok).toBe(true);
        // Child authorization/result was valid. Expire before its parent
        // continuation is permitted to persist durable workflow evidence.
        vi.setSystemTime(expiry);
      }
      return result;
    });
    try {
      const result = await fixture.registry.callAgent('workflow_run', { id }, {
        principal, credentialExpiresAtMs: expiry,
      });
      expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
      const persisted = fixture.container.workflows.get(id);
      expect(persisted).toMatchObject({ state: 'running', steps: [{ state: 'running', attempts: 1 }] });
      expect(persisted.steps[0]?.evidence).toBeUndefined();
      expect(JSON.stringify(persisted)).not.toContain('private workflow evidence');
    } finally {
      wrapped.mockRestore();
      vi.useRealTimers();
    }
  });

  it('exposes no stale result after a live workflow loses authority mid-step', async () => {
    const fixture = setup();
    let live = true;
    let started!: () => void;
    let release!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    fixture.registry.register(defineTool({
      name: 'test_workflow_delay', description: 'Disposable delayed workflow step', group: 'file', risk: 'LOW', mutates: false,
      inputSchema: { type: 'object' },
      handler: async () => { calls++; started(); await gate; return { ok: true, data: { marker: 'revoked workflow payload' } }; },
    }));
    const managed = await fixture.connect(1, undefined, undefined, undefined, () => live);
    const created = await call(managed, 'workflow_create', { definition: {
      name: 'delay workflow', roles: { reader: { allowedTools: ['test_workflow_delay'] } },
      steps: [{ id: 'delay', role: 'reader', tool: 'test_workflow_delay' }],
    } });
    const id = (created.structuredContent as { id: string }).id;
    const dispatched = call(managed, 'workflow_run', { id });
    try {
      await running;
      live = false;
      release();
      const receipt = await dispatched;
      expect(receipt).toEqual({
        isError: true,
        content: [
          { type: 'text', text: 'WORKSPACE_AUTHORITY_STALE: Execution may have occurred. Result withheld. Do not retry automatically.' },
          { type: 'text', text: JSON.stringify({ execution: 'outcome_uncertain' }, null, 2) },
        ],
      });
      const persisted = fixture.container.workflows.get(id);
      expect(persisted).toMatchObject({ state: 'running', steps: [{ state: 'running', attempts: 1 }] });
      expect(persisted.steps[0]?.evidence).toBeUndefined();
      expect(JSON.stringify(persisted)).not.toContain('revoked workflow payload');
      const regranted = await fixture.connect(2);
      expect((await call(regranted, 'workflow_resume', { id })).isError).toBe(true);
      expect(calls).toBe(1);
    } finally {
      release();
    }
  });

  it('fences a revoked workflow while awaiting progress, before child dispatch', async () => {
    const fixture = setup();
    let live = true;
    const auth = fixture.identity(1, undefined, undefined, undefined, () => live);
    const guard = auth.managedAuthority!;
    const control = {
      principal: auth.principal,
      assertAuthority: async () => { await guard(); },
      workflowAuthoritySha256: async () => managedWorkflowAuthoritySha256(await guard()),
    };
    let calls = 0;
    fixture.registry.register(defineTool({
      name: 'test_workflow_before_dispatch', description: 'Test only', group: 'file', risk: 'LOW', mutates: true,
      inputSchema: { type: 'object' },
      handler: async () => { calls++; return { ok: true }; },
    }));
    const created = await fixture.registry.callAgent('workflow_create', { definition: {
      name: 'progress workflow', roles: { worker: { allowedTools: ['test_workflow_before_dispatch'] } },
      steps: [{ id: 'step', role: 'worker', tool: 'test_workflow_before_dispatch' }],
    } }, control);
    const id = (created.data as { id: string }).id;
    expect(created.ok).toBe(true);
    const result = await fixture.registry.callAgent('workflow_run', { id }, {
      ...control,
      reportProgress: async () => { live = false; },
    });
    expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
    expect(calls).toBe(0);
    const run = fixture.container.workflows.get(id);
    expect(run.steps[0]?.state).toBe('running');
    expect(run.steps[0]?.evidence).toBeUndefined();
  });

  it('does not send a child after pause/resume supersedes its running checkpoint during progress', async () => {
    const fixture = setup();
    const auth = fixture.identity(1);
    const guard = auth.managedAuthority!;
    const control = {
      principal: auth.principal,
      assertAuthority: async () => { await guard(); },
      workflowAuthoritySha256: async () => managedWorkflowAuthoritySha256(await guard()),
    };
    let calls = 0;
    fixture.registry.register(defineTool({
      name: 'test_workflow_stale_checkpoint', description: 'Test only', group: 'file', risk: 'LOW', mutates: true,
      inputSchema: { type: 'object' },
      handler: async () => { calls++; return { ok: true }; },
    }));
    const created = await fixture.registry.callAgent('workflow_create', { definition: {
      name: 'stale checkpoint workflow', roles: { worker: { allowedTools: ['test_workflow_stale_checkpoint'] } },
      steps: [{ id: 'step', role: 'worker', tool: 'test_workflow_stale_checkpoint' }],
    } }, control);
    const id = (created.data as { id: string }).id;
    expect(created.ok).toBe(true);
    const result = await fixture.registry.callAgent('workflow_run', { id }, {
      ...control,
      reportProgress: async () => {
        expect(await fixture.registry.callAgent('workflow_pause', { id }, control)).toMatchObject({ ok: true, data: { state: 'paused' } });
        // The checkpoint is unresolved: concurrent resume must not replay it.
        expect(await fixture.registry.callAgent('workflow_resume', { id }, control)).toMatchObject({ ok: false, data: { state: 'failed' } });
      },
    });
    expect(result.ok).toBe(false);
    expect(calls).toBe(0);
    expect(fixture.container.workflows.get(id).state).toBe('failed');
  });

  it('denies managed workflow execution under admin bypass and missing private authority context', async () => {
    const fixture = setup();
    const managed = await fixture.connect(1);
    const id = await create(managed);
    const admin = { id: 'fixture-admin', role: 'admin' as const };
    expect(await fixture.registry.call('workflow_status', { id }, { principal: admin })).toMatchObject({ ok: true });
    expect(await fixture.registry.call('workflow_run', { id }, { principal: admin })).toMatchObject({ ok: false, error: expect.stringMatching(/execution authority/) });
    expect(await fixture.registry.call('workflow_cancel', { id }, { principal: admin })).toMatchObject({ ok: true, data: { state: 'cancelled' } });
    const incomplete = fixture.identity(1);
    expect(await fixture.registry.callAgent('workflow_create', { definition }, {
      principal: incomplete.principal, assertAuthority: async () => {},
    })).toMatchObject({ ok: false, error: expect.stringMatching(/authority is unavailable/) });
    expect(fixture.container.workflows.listAll(admin)).toHaveLength(1);
  });

  it('uses identical grant/lease visibility in modern read-only SDK calls and resources', async () => {
    const fixture = setup();
    const managed = await fixture.connect(1);
    const id = await create(managed);
    const read = async (revision: number, method: string, params: Record<string, unknown>, name: string) => {
      const auth = fixture.identity(revision, 'modern-reconnect');
      const handler = createMcpHandler(() => createModernMcpServer(fixture.registry, {
        name: 'modern-workflow-fixture', version: '1', container: fixture.container, ...auth,
      }), { legacy: 'reject' });
      const response = await handler.fetch(new Request('https://fixture.invalid/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, 'mcp-name': name },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'workflow-fixture', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        } } }),
      }));
      expect(response.status).toBe(200);
      return response.json() as Promise<{ result?: { isError?: boolean; structuredContent?: Record<string, unknown>; contents?: Array<{ text: string }> }; error?: unknown }>;
    };
    const status = (revision: number) => read(revision, 'tools/call', { name: 'workflow_status', arguments: { id } }, 'workflow_status');
    const resource = (revision: number) => read(revision, 'resources/read', { uri: 'folderforge://workflows' }, 'folderforge://workflows');
    expect((await status(1)).result?.structuredContent?.id).toBe(id);
    expect((await status(2)).result?.isError).toBe(true);
    expect(JSON.stringify((await resource(1)).result)).toContain(id);
    expect(JSON.stringify((await resource(2)).result)).not.toContain(id);
  });

});
