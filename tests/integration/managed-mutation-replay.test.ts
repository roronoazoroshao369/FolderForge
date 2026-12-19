import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode, LATEST_PROTOCOL_VERSION, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workspaceFingerprint } from '../../src/operator/trusted-host-scope.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import type { ManagedAuthorityGuard } from '../../src/server/managed-authority.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import { defineTool, ToolRegistry } from '../../src/tools/registry.js';

const toolName = 'test_managed_mutation_replay';
const request = {
  jsonrpc: '2.0',
  id: 7,
  method: 'tools/call',
  params: { name: toolName, arguments: { value: 'same input' } },
} as const;

const stale = 'WORKSPACE_BINDING_STALE: private broker detail';
const privateMarker = 'private mutation result';
const denial = {
  jsonrpc: '2.0',
  id: request.id,
  error: { code: ErrorCode.InternalError, message: stale },
};
const receipt = {
  jsonrpc: '2.0',
  id: request.id,
  result: {
    isError: true,
    content: [
      {
        type: 'text',
        text: 'WORKSPACE_AUTHORITY_STALE: Execution may have occurred. Result withheld. Do not retry automatically.',
      },
      { type: 'text', text: JSON.stringify({ execution: 'outcome_uncertain' }, null, 2) },
    ],
  },
};

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(policyMode: 'danger' | 'readonly' = 'danger') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ff-managed-replay-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const config = defaultConfig(root);
  config.policy.defaultMode = policyMode;
  const registry = new ToolRegistry(new Container(config));
  const handler = vi.fn(async () => ({
    ok: true,
    data: { marker: privateMarker },
    diff: privateMarker,
    content: [{ type: 'text' as const, text: privateMarker }],
  }));
  registry.register(defineTool({
    name: toolName,
    description: 'Disposable replay fixture mutation',
    group: 'file',
    risk: 'LOW',
    mutates: true,
    inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
    outputSchema: { type: 'object', properties: { marker: { type: 'string' } }, required: ['marker'] },
    handler,
  }));

  const principal = { id: 'agent:replay-fixture', role: 'agent' as const, sessionId: 'replay-session' };
  const attachment: Awaited<ReturnType<ManagedAuthorityGuard>> = {
    authority: 'managed-launch', workspaceId: 'replay-fixture', canonicalRoot: root,
    workspaceFingerprint: workspaceFingerprint(root), grantId: 'replay-grant', grantRevision: 1,
    principalId: principal.id, sessionId: principal.sessionId, capsuleId: 'fleet:fixture:lease',
    operationId: 'fixture-attachment-operation', executionMode: 'trusted-host', effectiveLimits: {},
    leaseId: 'replay-lease', executorSessionId: 'replay-executor', executorPid: process.pid,
    authMode: 'token', toolsPreset: 'full', policyMode,
  };
  const guard = vi.fn<ManagedAuthorityGuard>(async () => attachment);
  const revoke = () => guard.mockRejectedValue(new Error(stale));
  const server = createMcpServer(registry, {
    name: 'managed-replay-fixture', version: '1.0.0', principal, managedAuthority: guard,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  cleanups.push(() => server.close());
  const responses: JSONRPCMessage[] = [];
  const initialized = Promise.withResolvers<void>();
  // The SDK Client tracks only one response per ID. Capture both on the wire.
  clientTransport.onmessage = (message) => {
    if ('id' in message && message.id === 0 && 'result' in message) initialized.resolve();
    if ('id' in message && message.id === request.id) responses.push(message);
  };
  await server.connect(serverTransport);
  await clientTransport.start();
  await clientTransport.send({
    jsonrpc: '2.0', id: 0, method: 'initialize',
    params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'raw-fixture', version: '1.0.0' } },
  });
  await initialized.promise;
  await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return { registry, handler, guard, attachment, revoke, responses, send: () => clientTransport.send(request) };
}

async function queueDuplicate(fixture: Awaited<ReturnType<typeof setup>>) {
  const release = Promise.withResolvers<void>();
  const callAgent = fixture.registry.callAgent.bind(fixture.registry);
  const registryFinished = Promise.withResolvers<Awaited<ReturnType<typeof callAgent>>>();
  const dispatch = vi.spyOn(fixture.registry, 'callAgent').mockImplementation(async (...args) => {
    const result = await callAgent(...args);
    registryFinished.resolve(result);
    await release.promise;
    return result;
  });
  const classify = vi.spyOn(fixture.registry, 'classifyCall');
  cleanups.push(() => { release.resolve(); });
  await fixture.send();
  const result = await registryFinished.promise;
  classify.mockClear();

  await fixture.send();
  // The duplicate has passed its ingress guard and reached mutation routing
  // while the first registry promise is still pending.
  await vi.waitFor(() => expect(classify).toHaveBeenCalledWith(toolName, request.params.arguments));
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(fixture.responses).toEqual([]);
  return { dispatch, result, release: release.resolve };
}

describe('legacy SDK managed mutation replay', () => {
  it.each([false, true])('checks each pending response at delivery (first stays authorized: %s)', async (allowFirst) => {
    const fixture = await setup();
    const pending = await queueDuplicate(fixture);
    expect(pending.result).toMatchObject({
      ok: true, execution: 'executed', operationId: expect.any(String), data: { marker: privateMarker },
    });
    fixture.revoke();
    if (allowFirst) fixture.guard.mockResolvedValueOnce(fixture.attachment);
    const ingressAndDispatchChecks = fixture.guard.mock.calls.length;
    pending.release();

    await vi.waitFor(() => expect(fixture.responses).toHaveLength(2));
    expect(fixture.guard).toHaveBeenCalledTimes(ingressAndDispatchChecks + 2);
    if (allowFirst) {
      const authorized = fixture.responses.find((message) => 'result' in message && message.result.structuredContent);
      expect(authorized).toMatchObject({
        jsonrpc: '2.0', id: request.id,
        result: {
          structuredContent: { marker: privateMarker },
          content: expect.arrayContaining([
            { type: 'text', text: expect.stringContaining('"execution": "executed"') },
          ]),
        },
      });
      expect(fixture.responses.filter((message) => message !== authorized)).toStrictEqual([receipt]);
    } else {
      expect(fixture.responses).toStrictEqual([receipt, receipt]);
    }
    expect(pending.dispatch).toHaveBeenCalledTimes(1);
    expect(fixture.handler).toHaveBeenCalledTimes(1);
  });

  it('preserves a pre-dispatch authority denial', async () => {
    const fixture = await setup();
    const dispatch = vi.spyOn(fixture.registry, 'callAgent');
    fixture.revoke();
    await fixture.send();

    await vi.waitFor(() => expect(fixture.responses).toStrictEqual([denial]));
    expect(dispatch).not.toHaveBeenCalled();
    expect(fixture.handler).not.toHaveBeenCalled();
  });

  it('preserves final authority denial for both deliveries of a not_started mutation', async () => {
    const fixture = await setup('readonly');
    const pending = await queueDuplicate(fixture);
    expect(pending.result).toMatchObject({ ok: false, execution: 'not_started' });
    fixture.revoke();
    pending.release();

    await vi.waitFor(() => expect(fixture.responses).toStrictEqual([denial, denial]));
    expect(pending.dispatch).toHaveBeenCalledTimes(1);
    expect(fixture.handler).not.toHaveBeenCalled();
  });
});
