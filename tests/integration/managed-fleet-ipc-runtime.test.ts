import { type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectPrincipalId, scopedSessionId } from '../../src/core/principal.js';
import type { AuditEnvelopeV2 } from '../../src/evidence/ports.js';
import { ProcessManager } from '../../src/managers/process-manager.js';
import { TrustedHostConsentService } from '../../src/operator/trusted-host-consent.js';
import { TrustedHostStore } from '../../src/operator/trusted-host-store.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';
import { WorkspaceContextResolver } from '../../src/workspace/workspace-context.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  const port = address.port;
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
  return port;
}

// Direct Vitest and coverage runs need not compile dist. Always exercise real
// child startup and native IPC; opt into built-package verification explicitly.
const packaged = process.env.FF_MANAGED_IPC_PACKAGED === '1';
const childMain = fileURLToPath(new URL(packaged ? '../../dist/main.js' : '../../src/main.ts', import.meta.url));
const sourceLoader = import.meta.resolve('tsx');

/** One real controller, grant registry, and cleanup boundary for its managed children. */
function managedParent(parent: string, fleetRoot: string, beforeSpawn?: (configPath: string) => void,
  beforePreflightReply?: (project: string, parent: string) => void) {
  const processes = new ProcessManager();
  const children: ChildProcess[] = [];
  let fallbackCount = 0;
  const clients: Client[] = [];
  cleanups.push(async () => {
    try {
      for (const client of clients) await client.close().catch(() => undefined);
      await processes.stopAllAndWait(1_500);
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await vi.waitFor(() => {
            expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
          }, { timeout: 4_000 });
        }
      }
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
  const uid = process.getuid!();
  const store = new TrustedHostStore({ operatorRoot: join(parent, 'operator'), currentUid: uid, now: Date.now });
  const fleet: FleetManager = new FleetManager(fleetRoot, {
    mainJs: childMain,
    allowTrustedHostExecution: true,
    requireManagedAuthority: true,
    resolveTrustedHostConsent: () => consent,
    spawn: () => { fallbackCount++; throw new Error('Legacy spawner is forbidden in managed fixture'); },
    spawnManaged: (executable, args, cwd, displayCommand, env) => {
      beforeSpawn?.(args[args.indexOf('--config') + 1]!);
      const started = processes.startIpc(executable, packaged ? args : ['--import', sourceLoader, ...args], cwd, displayCommand, env);
      children.push(started.channel);
      if (beforePreflightReply) {
        let preflightId: string | undefined;
        const channel = started.channel;
        channel.prependListener('message', (message: { type?: string, requestId?: string }) => {
          if (message?.type === 'ff-fleet-preflight') preflightId = message.requestId;
        });
        const send = channel.send.bind(channel);
        channel.send = ((message: { type?: string, requestId?: string, ok?: boolean }, ...rest: unknown[]) => {
          if (message?.type === 'ff-fleet-response' && message.ok === true && message.requestId === preflightId) {
            preflightId = undefined;
            beforePreflightReply(cwd, parent);
          }
          return Reflect.apply(send, channel, [message, ...rest]);
        }) as typeof channel.send;
      }
      return started;
    },
    stopSession: sessionId => processes.stop(sessionId),
    onExit: (sessionId, listener) => processes.onExit(sessionId, listener),
    authorizeManaged: (launch, digest, principal) => resolver.authorizeManaged(launch, digest, principal),
  });
  const consent = new TrustedHostConsentService({
    fleet, store, installationId: 'managed-integration-fixture', serviceUid: uid,
    now: Date.now, isWriteFrozen: () => false, recordAudit: () => {},
  });
  const resolver = new WorkspaceContextResolver(fleet, consent);
  return { fleet, store, consent, clients, children, fallback: () => fallbackCount };
}

async function waitManagedReady(fleet: FleetManager, id: string, url: URL) {
  await vi.waitFor(() => expect(fleet.effectiveExecutionStatus(id).runtimeVerified).toBe(true),
    { timeout: 8_000, interval: 25 });
  await vi.waitFor(async () => {
    const health = await fetch(new URL('/healthz', url), { signal: AbortSignal.timeout(1_000) });
    expect(health.status).toBe(200);
    await health.text();
  }, { timeout: 4_000 });
}

/** Real runtime child and native IPC, fixture owner store under disposable root.
 * It proves production dispatch wiring, not owner-host or chat-web attestation. */
async function fixture(authMode: 'token' | 'api-key' = 'token', beforeSpawn?: (configPath: string) => void, sharedRoot = false, beforePreflightReply?: (project: string, parent: string) => void, workspaceAlias = false) {
  const parent = mkdtempSync(join(tmpdir(), 'ff-managed-runtime-'));
  const project = join(parent, 'project');
  const outside = join(parent, 'ungranted');
  if (workspaceAlias) {
    const target = join(parent, 'real-project');
    mkdirSync(target);
    symlinkSync(target, project, 'dir');
  } else mkdirSync(project);
  mkdirSync(outside);
  writeFileSync(join(project, 'sentinel.txt'), 'authorized disposable workspace');
  writeFileSync(join(outside, 'outside.txt'), 'ungranted disposable workspace');
  const { fleet, store, consent, clients, children, fallback } =
    managedParent(parent, sharedRoot ? project : parent, beforeSpawn, beforePreflightReply);
  const tuple = { terminalExecution: 'trusted-host', toolsPreset: 'full', policyMode: 'dev' } as const;
  const created = fleet.create({ projectPath: project, ...tuple, authMode, port: await freePort() });
  const id = created.instance.id;
  const credential = (created.apiKey ?? created.token)!;
  function approve() {
    const req = consent.requestProfile(id, tuple, { id: 'credential:fixture-owner', role: 'admin' });
    const pending = store.readPending(req.requestId)!;
    store.consumeLocalApproval(req.requestId, pending.scopeHash);
    return pending;
  }
  const approved = approve();
  const url = new URL(`http://127.0.0.1:${created.instance.port}/mcp`);
  const authHeaders = (secret: string): Record<string, string> => authMode === 'token'
    ? { authorization: `Bearer ${secret}` } : { 'x-api-key': secret };
  const rpc = async (method: string, params: Record<string, unknown>, sessionId?: string, secret = credential) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        ...authHeaders(secret), 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-11-25' } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(2_000),
    });
    return { status: response.status, body: await response.text() };
  };
  const waitReady = () => waitManagedReady(fleet, id, url);
  const connect = async (secret = credential) => {
    const client = new Client({ name: 'managed-ipc-test', version: '1.0.0' }, { capabilities: {} });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: authHeaders(secret) } });
    await client.connect(transport);
    expect(transport.sessionId).toBeTruthy();
    return { client, transport };
  };
  const assertDenied = async (sessionId?: string) => {
    try {
      const response = await rpc('tools/call', { name: 'file_read', arguments: { path: 'sentinel.txt' } }, sessionId);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.body).not.toContain('authorized disposable workspace');
    } catch (error) {
      // A broker can deliberately terminate a denied executor instead of
      // returning a denial envelope. Never swallow assertions or an alive
      // authority owner's unexpected request failure.
      if (!(error instanceof TypeError) || children.some(c => c.connected)) throw error;
      expect(fleet.effectiveExecutionStatus(id).runtimeVerified).toBe(false);
    }
  };
  return {
    parent, outside, project, fleet, id, store, approved, approve, children, credential,
    fallback, waitReady, connect, rpc, assertDenied, url,
  };
}

/** Same owner, readonly tuple, private channels and unique roots for both two-slot cases. */
async function openManagedMetadataPair() {
  const parent = mkdtempSync(join(tmpdir(), 'ff-two-root-managed-'));
  const { fleet, store, consent, clients, children, fallback } = managedParent(parent, parent);
  const tuple = { terminalExecution: 'trusted-host', toolsPreset: 'readonly', policyMode: 'readonly' } as const;
  const openSlot = async (marker: 'alpha.marker' | 'bravo.marker') => {
    const root = mkdtempSync(join(parent, 'project-'));
    mkdirSync(join(root, 'markers'));
    writeFileSync(join(root, 'markers', marker), '');
    const created = fleet.create({ projectPath: root, ...tuple, authMode: 'token', port: await freePort() });
    const { id, port, tokenSha256 } = created.instance;
    if (!tokenSha256) throw new Error('Missing generated fixture credential digest');
    const intent = consent.requestProfile(id, tuple, { id: 'credential:fixture-owner', role: 'admin' });
    const approved = store.readPending(intent.requestId)!;
    store.consumeLocalApproval(intent.requestId, approved.scopeHash);
    expect(approved.identity.workspaceRealpath).toBe(realpathSync.native(root));
    const started = fleet.start(id);
    if (!started.leaseId || !started.pid) throw new Error('Missing fixture child lease or PID');
    const url = new URL(`http://127.0.0.1:${port}/mcp`);
    await waitManagedReady(fleet, id, url);
    const client = new Client({ name: 'two-root-metadata-fixture', version: '1' }, { capabilities: {} });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${created.token}` } },
    });
    await client.connect(transport);
    const session = transport.sessionId;
    if (!session) throw new Error('Missing original SDK session');
    return { id, client, transport, session, approved, lease: started.leaseId, pid: started.pid,
      principalTag: tokenSha256.slice(0, 24) };
  };
  const read = (client: Client) => client.callTool({
    name: 'list_directory', arguments: { path: 'markers', recursive: false, maxEntries: 2 },
  });
  const expectMarker = async (client: Client, marker: string) => {
    const result = await read(client);
    expect(result.isError).not.toBe(true);
    const block = Array.isArray(result.content) ? result.content[0] : undefined;
    if (block?.type !== 'text') throw new Error('Missing marker metadata');
    expect(JSON.parse(block.text)).toMatchObject({ data: {
      path: 'markers', recursive: false, count: 1, truncated: false,
      entries: [{ path: `markers/${marker}`, type: 'file', size: 0 }],
    } });
  };

  // Start A before reserving B's port: freePort must not return the same unused listener twice.
  const a = await openSlot('alpha.marker');
  const b = await openSlot('bravo.marker');
  expect(a.approved.identity.workspaceRealpath).not.toBe(b.approved.identity.workspaceRealpath);
  expect(a.approved.requestId).not.toBe(b.approved.requestId);
  expect(a.principalTag !== b.principalTag).toBe(true);
  expect(a.lease).not.toBe(b.lease);
  expect(a.pid).not.toBe(b.pid);
  expect(a.session).not.toBe(b.session);
  expect(children.map(child => child.pid)).toEqual([a.pid, b.pid]);
  expect(fallback()).toBe(0);
  return { a, b, fleet, store, children, expectMarker, read };
}

type MetadataSlot = Awaited<ReturnType<typeof openManagedMetadataPair>>['a'];

// Read only the generated fixture's own audit. Read-only operations have no operationId;
// each new slot issues exactly one list_directory, correlated by verified session and root.
function listingEvents(slot: MetadataSlot) {
  const root = slot.approved.identity.workspaceRealpath;
  const principal = 'credential:' + slot.principalTag;
  const session = scopedSessionId(principal, slot.session);
  const journal = join(root, '.folderforge', 'audit', 'audit.v2.jsonl');
  const raw = readFileSync(journal, 'utf8');
  return raw.split('\n').slice(0, -1)
    .map(line => (JSON.parse(line) as AuditEnvelopeV2).event)
    .filter(event => event.tool === 'list_directory' && event.detail?.requesterId === principal &&
      event.detail.sessionId === session && event.detail.projectId === projectPrincipalId(root))
    .map(event => event.type);
}

function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

describe.skipIf(process.platform === 'win32')(`actual ${packaged ? 'packaged' : 'source'} managed static Fleet IPC`, () => {
  // Source-only unless explicitly enabled on a disposable POSIX CI runner with no owner credentials.
  // This checks application-level trusted-host routing, not OS isolation or Workspace Capsule C2/C6.
  it.skipIf(process.env.CI !== 'true' || process.env.FF_DISPOSABLE_TWO_ROOT_IPC !== '1')(
    'keeps the original B SDK session bound to its marker when only A is revoked', async () => {
      const { a, b, fleet, store, expectMarker, read } = await openManagedMetadataPair();
      await expectMarker(a.client, 'alpha.marker');
      await expectMarker(b.client, 'bravo.marker');

      store.revoke(a.approved.identity);
      expect(fleet.effectiveExecutionStatus(a.id).runtimeVerified).toBe(false);
      await expect(read(a.client)).rejects.toMatchObject({
        code: 403, message: expect.stringContaining('WORKSPACE_MANAGED_AUTHORITY_REQUIRED_OR_STALE'),
      });
      expect(store.readGrantByScope(b.approved.scopeHash)?.requestId).toBe(b.approved.requestId);
      await expectMarker(b.client, 'bravo.marker');
      expect(b.transport.sessionId).toBe(b.session);
      expect(fleet.getCurrentForAuthorization(b.id)).toMatchObject({ pid: b.pid, leaseId: b.lease, state: 'running' });
      expect(fleet.effectiveExecutionStatus(b.id).runtimeVerified).toBe(true);
    }, 35_000,
  );

  // Evidence of overlap in the application's governed calls, not simultaneous filesystem
  // syscalls, throughput, or OS isolation. No shared setup/tunnel or host credentials.
  it.skipIf(packaged || process.env.CI !== 'true' || process.env.FF_DISPOSABLE_TWO_ROOT_OVERLAP !== '1')(
    'completes B’s own metadata read while A’s audited registry call is still outstanding', async () => {
      const { a, b, fleet, children, expectMarker } = await openManagedMetadataPair();
      const channel = children.find(child => child.pid === a.pid)!;
      const send = channel.send;
      const principal = 'credential:' + a.principalTag;
      const session = scopedSessionId(principal, a.session);
      let parked!: () => void;
      let failed!: (error: unknown) => void;
      const atGate = new Promise<void>((resolve, reject) => { parked = resolve; failed = reject; });
      let forwardParked: (() => void) | undefined;
      type Reply = { type?: string; ok?: boolean; requestId?: string; result?: {
        authority?: string; principalId?: string; sessionId?: string; canonicalRoot?: string; leaseId?: string;
      } };
      expect(listingEvents(a)).toEqual([]);
      expect(listingEvents(b)).toEqual([]);
      // Keep the actual successful parent decision and arguments, including send's callback.
      // Only A's already-started registry call may park a reply; no synthetic authorization.
      channel.send = ((message: Reply, ...rest: unknown[]) => {
        const forward = () => Reflect.apply(send, channel, [message, ...rest]) as boolean;
        const result = message?.result;
        if (!forwardParked && message?.type === 'ff-fleet-response' && message.ok === true &&
            typeof message.requestId === 'string' && result?.authority === 'managed-launch' &&
            result.principalId === principal && result.sessionId === session &&
            result.canonicalRoot === a.approved.identity.workspaceRealpath && result.leaseId === a.lease) {
          try {
            const events = listingEvents(a);
            if (events.length === 1 && events[0] === 'tool_call') {
              forwardParked = () => { forward(); };
              parked();
              return true;
            }
          } catch (error) { failed(error); }
        }
        return forward();
      }) as ChildProcess['send'];

      let pendingA: Promise<void> | undefined;
      let pendingB: Promise<void> | undefined;
      try {
        pendingA = expectMarker(a.client, 'alpha.marker');
        await within(Promise.race([
          atGate,
          pendingA.then(() => { throw new Error('A finished without reaching the in-registry gate'); }),
        ]), 3_000, 'A did not enter the audited operation');
        expect(listingEvents(a)).toEqual(['tool_call']);
        pendingB = expectMarker(b.client, 'bravo.marker');
        // Release in finally, below the existing five-second private IPC deadline, including on failure.
        await within(pendingB, 2_500, 'B did not finish while A was parked');
        expect(listingEvents(b)).toEqual(['tool_call', 'tool_result']);
        expect(listingEvents(a)).toEqual(['tool_call']);
      } finally {
        channel.send = send;
        try { forwardParked?.(); } finally {
          await within(Promise.allSettled([pendingA, pendingB]), 4_000, 'Slot calls did not settle after release');
        }
      }
      await pendingA;
      expect(listingEvents(a)).toEqual(['tool_call', 'tool_result']);
      for (const slot of [a, b]) {
        expect(slot.transport.sessionId).toBe(slot.session);
        expect(fleet.getCurrentForAuthorization(slot.id)).toMatchObject({ pid: slot.pid, leaseId: slot.lease, state: 'running' });
        expect(fleet.effectiveExecutionStatus(slot.id).runtimeVerified).toBe(true);
      }
    }, 35_000,
  );

  it.each(['token', 'api-key'] as const)('binds actual %s SDK requests to the live grant and launch', async authMode => {
    const h = await fixture(authMode);
    expect(h.fleet.effectiveExecutionStatus(h.id).runtimeVerified).toBe(false);
    h.fleet.start(h.id);
    expect(h.fallback()).toBe(0);
    await h.waitReady();
    expect(h.fleet.get(h.id).pid).toBe(h.children[0]?.pid);
    const { client, transport } = await h.connect();
    expect((await client.listTools()).tools.some(tool => tool.name === 'file_read')).toBe(true);
    const result = await client.callTool({ name: 'file_read', arguments: { path: 'sentinel.txt' } });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).toContain('authorized disposable workspace');
    if (authMode === 'token') {
      // The managed authorization path is not a reintroduced call quota.
      // Exceed the retired 60-call window through private IPC and actual SDK.
      const reads = await Promise.all(Array.from({ length: 65 }, () =>
        client.callTool({ name: 'file_read', arguments: { path: 'sentinel.txt' } })));
      for (const read of reads) {
        expect(read.isError).not.toBe(true);
        expect(JSON.stringify(read)).toContain('authorized disposable workspace');
      }
    }

    const forged = await h.rpc('tools/call', { name: 'file_read', arguments: { path: 'sentinel.txt' } }, 'forged-session-id');
    expect(forged.status).toBe(404);
    expect(forged.body).not.toContain('authorized disposable workspace');

    h.store.revoke(h.approved.identity);
    await h.assertDenied(transport.sessionId);
    // Reapproving the same workspace/static credential does not transfer that
    // new grant generation to an old running child or old SDK session.
    const replacement = h.approve();
    expect(replacement.requestId).not.toBe(h.approved.requestId);
    await h.assertDenied(transport.sessionId);
    await h.assertDenied();
  });

  it('never exposes a child with mismatched effective workspace configuration', async () => {
    const h = await fixture();
    const yaml = join(h.parent, '.folderforge', 'fleet', h.id + '.yaml');
    const original = readFileSync(yaml, 'utf8');
    const tampered = original.replace('  allowedDirectories:\n', '  allowedDirectories:\n    - ' + JSON.stringify(h.outside) + '\n');
    expect(tampered).not.toBe(original);
    writeFileSync(yaml, tampered);
    expect(() => h.fleet.start(h.id)).toThrow(/UNMANAGED_FLEET_YAML|FLEET_MANAGED_PROFILE_MISMATCH/);
    expect(h.fallback()).toBe(0);
    expect(h.children).toHaveLength(0);
    expect(h.fleet.effectiveExecutionStatus(h.id).runtimeVerified).toBe(false);
    await expect(fetch(new URL('/healthz', h.url), { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
  });

  it('rejects changed config bytes after parent validation, before child workspace setup', async () => {
    const h = await fixture('token', configPath => {
      // Swap the snapshot after the parent's validation and before actual
      // spawn. A benign appended comment must still fail exact preflight.
      writeFileSync(configPath, readFileSync(configPath, 'utf8') + '\n# changed after validation\n');
    });
    expect(existsSync(join(h.project, '.folderforge'))).toBe(false);
    h.fleet.start(h.id);
    expect(h.fallback()).toBe(0);
    expect(h.children).toHaveLength(1);
    const child = h.children[0]!;
    await vi.waitFor(() => expect(child.exitCode !== null || child.signalCode !== null).toBe(true), { timeout: 8_000 });
    expect(h.fleet.effectiveExecutionStatus(h.id).runtimeVerified).toBe(false);
    expect(existsSync(join(h.project, '.folderforge'))).toBe(false);
    await expect(fetch(new URL('/healthz', h.url), { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
  });

  it.each(['token', 'api-key'] as const)('preserves authorized %s launch through a canonical-resolving workspace alias', async authMode => {
    const h = await fixture(authMode, undefined, false, undefined, true);
    expect(realpathSync.native(h.project)).not.toBe(h.project);
    h.fleet.start(h.id);
    await h.waitReady();
    const { client } = await h.connect();
    const result = await client.callTool({ name: 'file_read', arguments: { path: 'sentinel.txt' } });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).toContain('authorized disposable workspace');
  });

  it('denies root replacement after PREFLIGHT before any replacement workspace startup writes', async () => {
    let replaced = false;
    const h = await fixture('token', undefined, false, (project, parent) => {
      renameSync(project, join(parent, 'formerly-authorized'));
      mkdirSync(project);
      writeFileSync(join(project, 'sentinel.txt'), 'ungranted replacement');
      replaced = true;
    });
    expect(existsSync(join(h.project, '.folderforge'))).toBe(false);
    h.fleet.start(h.id);
    const child = h.children[0]!;
    await vi.waitFor(() => expect(child.exitCode !== null || child.signalCode !== null).toBe(true), { timeout: 8_000 });
    expect(replaced).toBe(true);
    expect(h.fleet.effectiveExecutionStatus(h.id).runtimeVerified).toBe(false);
    await expect(fetch(new URL('/healthz', h.url), { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
    expect(existsSync(join(h.project, '.folderforge'))).toBe(false);
  });

  it('closes authority and the actual listener after parent channel disconnect', async () => {
    const h = await fixture();
    h.fleet.start(h.id);
    await h.waitReady();
    const { client } = await h.connect();
    const first = await client.callTool({ name: 'file_read', arguments: { path: 'sentinel.txt' } });
    expect(first.isError).not.toBe(true);

    const child = h.children[0]!;
    expect(child.connected).toBe(true);
    child.disconnect();
    await vi.waitFor(() => expect(h.fleet.effectiveExecutionStatus(h.id).runtimeVerified).toBe(false), { timeout: 4_000 });
    await vi.waitFor(() => expect(child.exitCode !== null || child.signalCode !== null).toBe(true), { timeout: 8_000 });
    await expect(fetch(new URL('/healthz', h.url), { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
  });

  it('does not recover or rewrite the parent Fleet inventory when parent and child share the workspace root', async () => {
    const h = await fixture('token', undefined, true);
    h.fleet.start(h.id);
    const inventory = join(h.project, '.folderforge', 'fleet.json');
    const before = readFileSync(inventory, 'utf8');
    await h.waitReady();
    const { client } = await h.connect();
    const result = await client.callTool({ name: 'file_read', arguments: { path: 'sentinel.txt' } });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).toContain('authorized disposable workspace');
    expect(h.fleet.getCurrentForAuthorization(h.id)).toMatchObject({ state: 'running', pid: h.children[0]?.pid });
    expect(readFileSync(inventory, 'utf8')).toBe(before);
    await client.close();
    await h.fleet.stopForTrustedHostTransition(h.id, { timeoutMs: 4_000 });
    expect(h.fleet.getCurrentForAuthorization(h.id)).toMatchObject({ state: 'stopped' });
    expect(h.fleet.effectiveExecutionStatus(h.id).runtimeVerified).toBe(false);
  });

  it('fences live rotation, verifies exact supervisor stop, then rejects old credentials and sessions', async () => {
    const h = await fixture();
    h.fleet.start(h.id);
    await h.waitReady();
    const { client, transport } = await h.connect();
    const oldSession = transport.sessionId!;
    expect(oldSession).toBeTruthy();
    const oldRead = await client.callTool({ name: 'file_read', arguments: { path: 'sentinel.txt' } });
    expect(oldRead.isError).not.toBe(true);
    const oldChild = h.children[0]!;
    const oldLease = h.fleet.get(h.id).leaseId;
    expect(() => h.fleet.rotateCredential(h.id)).toThrow('FLEET_CHILD_TERMINATION_UNVERIFIED');

    await client.close();
    await h.fleet.stopForTrustedHostTransition(h.id, { timeoutMs: 4_000 });
    expect(oldChild.exitCode !== null || oldChild.signalCode !== null).toBe(true);
    expect(h.fleet.get(h.id)).toMatchObject({ state: 'stopped' });
    expect(h.fleet.get(h.id).pid).toBeUndefined();
    expect(h.fleet.effectiveExecutionStatus(h.id).runtimeVerified).toBe(false);

    const rotated = h.fleet.rotateCredential(h.id);
    expect(rotated.credential).not.toBe(h.credential);
    expect(rotated.restartRequired).toBe(false);
    h.fleet.start(h.id);
    await h.waitReady();
    expect(h.fleet.get(h.id).leaseId).not.toBe(oldLease);
    const params = { name: 'file_read', arguments: { path: 'sentinel.txt' } };
    const oldCredential = await h.rpc('tools/call', params, oldSession);
    expect(oldCredential.status).toBe(401);
    expect(oldCredential.body).not.toContain('authorized disposable workspace');
    const oldSessionNewCredential = await h.rpc('tools/call', params, oldSession, rotated.credential);
    expect(oldSessionNewCredential.status).toBe(404);
    expect(oldSessionNewCredential.body).not.toContain('authorized disposable workspace');
    const fresh = await h.connect(rotated.credential);
    const read = await fresh.client.callTool({ name: 'file_read', arguments: { path: 'sentinel.txt' } });
    expect(read.isError).not.toBe(true);
    expect(JSON.stringify(read)).toContain('authorized disposable workspace');
  });
});
