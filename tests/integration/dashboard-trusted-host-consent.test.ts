import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer as createTcpServer, type AddressInfo, type Server } from 'node:net';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { startDashboard } from '../../src/dashboard/server.js';
import { buildRegistry } from '../../src/tools/index.js';
import { TrustedHostStore } from '../../src/operator/trusted-host-store.js';
import { TrustedHostConsentService } from '../../src/operator/trusted-host-consent.js';
import type { TunnelKind, TunnelState } from '../../src/tunnels/tunnel-manager.js';

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise<void>(r => s.close(() => r()))));
  roots.splice(0).forEach(r => rmSync(r, { recursive: true, force: true }));
});

async function listenLoopback(): Promise<Server> {
  const listener = createTcpServer();
  listener.listen({ host: '127.0.0.1', port: 0, exclusive: true });
  await once(listener, 'listening');
  return listener;
}

async function harness(auth: { token?: string; requireAuth?: boolean } = { token: 'dev-host-token', requireAuth: false }, fleetPort?: number) {
  // Independent test processes can otherwise share Fleet's default port 7410.
  if (fleetPort === undefined) {
    const reservation = await listenLoopback();
    fleetPort = (reservation.address() as AddressInfo).port;
    await new Promise<void>((done, fail) => reservation.close(error => error ? fail(error) : done()));
  }
  const root = mkdtempSync(join(tmpdir(), 'ff-host-api-'));
  roots.push(root);
  const config = defaultConfig(root);
  const container = new Container(config);
  const project = join(realpathSync(root), 'project');
  mkdirSync(project);
  const { instance, apiKey } = container.fleet.create({ projectPath: project, authMode: 'api-key', port: fleetPort });
  const store = new TrustedHostStore({ operatorRoot: join(root, 'operator'), currentUid: process.getuid?.() ?? 0, now: Date.now });
  const service = new TrustedHostConsentService({
    fleet: container.fleet, store, installationId: 'test-install',
    serviceUid: process.getuid?.() ?? 0, now: Date.now,
    isWriteFrozen: () => false, recordAudit: () => {},
  });
  vi.spyOn(container, 'trustedHostConsentService').mockReturnValue(service);
  const server = startDashboard(container, buildRegistry(container), {
    host: '127.0.0.1', port: 0, ...auth,
  });
  servers.push(server);
  if (!server.listening) await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const path = `/fleet/${instance.id}/profile-intents`;
  const tuple = { toolsPreset: 'full', policyMode: 'danger', terminalExecution: 'trusted-host' };
  const request = (headers: Record<string,string>, suffix = '', method = 'POST') =>
    fetch(`${base}${path}${suffix}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'POST' ? JSON.stringify(tuple) : undefined });
  return { container, instance, apiKey, base, path, service, store, request, tuple };
}

describe('sensitive Fleet profile-intents API', () => {
  it('denies anonymous, query-token, cross-origin, and missing-origin requests', async () => {
    const h = await harness();
    const origin = h.base;
    expect((await h.request({ origin })).status).toBe(401);
    expect((await h.request({ origin }, '?token=dev-host-token')).status).toBe(401);
    expect((await h.request({ origin: 'https://attacker.example', authorization: 'Bearer dev-host-token' })).status).toBe(403);
    expect((await h.request({ authorization: 'Bearer dev-host-token' })).status).toBe(403);
    expect(h.store.findPendingByInstance(h.instance.id)).toBeNull();
  });

  it('rejects a request ID that does not exist for the Fleet instance', async () => {
    const h = await harness();
    const headers = { origin: h.base, authorization: 'Bearer dev-host-token' };
    const invalid = await fetch(`${h.base}${h.path}/req_missing`, { headers });
    expect(invalid.status).toBe(409);
  });

  it('exposes read-only execution-authority only to scoped bearer admin', async () => {
    const h = await harness();
    const url = `${h.base}/fleet/${h.instance.id}/execution-authority`;
    const origin = h.base;
    expect((await fetch(url, { headers: { origin } })).status).toBe(401);
    expect((await fetch(`${url}?token=dev-host-token`, { headers: { origin } })).status).toBe(401);
    expect((await fetch(url, {
      headers: { origin: 'https://cross-site.invalid', authorization: 'Bearer dev-host-token' },
    })).status).toBe(403);
    const response = await fetch(url, {
      headers: { origin, authorization: 'Bearer dev-host-token' },
    });
    expect(response.status).toBe(200);
    const result = await response.json() as Record<string, unknown>;
    expect(result.authority).toBe('local-operator-only');
    expect(result.instanceId).toBe(h.instance.id);
    expect(result.runtime).toBeDefined();
    expect(JSON.stringify(result)).not.toContain('dev-host-token');
    expect((await fetch(url, {
      method: 'POST', headers: { origin, authorization: 'Bearer dev-host-token' },
    })).status).toBe(405);
  });

  it('allows an unauthenticated loopback Control Panel to stage consent, but never grant host execution by HTTP', async () => {
    const h = await harness({ token: undefined, requireAuth: false });
    const headers = { origin: h.base, 'sec-fetch-site': 'same-origin' };
    const created = await h.request(headers);
    expect(created.status).toBe(202);
    const { requestId } = await created.json() as { requestId: string };
    expect(h.store.readPending(requestId)).not.toBeNull();
    expect(h.container.fleet.get(h.instance.id).terminalExecution).not.toBe('trusted-host');
    expect((await fetch(`${h.base}${h.path}/${requestId}`, { headers })).status).toBe(200);
    // Browsers normally omit Origin on same-origin GET fetches, but send Sec-Fetch-Site.
    const sameOriginGet = await fetch(`${h.base}${h.path}/${requestId}`, {
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    expect(sameOriginGet.status).toBe(200);
    const apply = await fetch(`${h.base}${h.path}/${requestId}/apply`, { method: 'POST', headers });
    expect(apply.status).toBe(409);
    expect(h.container.fleet.get(h.instance.id).terminalExecution).not.toBe('trusted-host');
    const noOrigin = await h.request({});
    expect(noOrigin.status).toBe(403);
    const crossOrigin = await h.request({ origin: 'https://attacker.example' });
    expect(crossOrigin.status).toBe(403);
  });

  it('allows one-click host access from an explicitly token-authenticated loopback Dashboard, without VS Code', async () => {
    const h = await harness({ token: 'dev-host-token', requireAuth: true });
    const url = `${h.base}/fleet/${h.instance.id}/one-click-trusted-host`;
    const headers = {
      origin: h.base, 'sec-fetch-site': 'same-origin',
      authorization: 'Bearer dev-host-token', 'content-type': 'application/json',
    };
    const status = await fetch(h.base + '/fleet/owner-capability', { headers });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ ready: true, mode: 'dashboard-admin' });
    const saved = await fetch(url, { method: 'POST', headers, body: JSON.stringify(h.tuple) });
    expect(saved.status).toBe(200);
    expect(h.container.fleet.get(h.instance.id)).toMatchObject(h.tuple);
    expect(h.service.assertAuthorized(h.instance.id, h.tuple as {
      toolsPreset: string; policyMode: string; terminalExecution: 'trusted-host';
    })).toBeUndefined();
  });

  it('never treats unauthenticated port forwarding, query tokens, or cross-site requests as owner consent', async () => {
    const h = await harness({ token: undefined, requireAuth: false });
    const url = `${h.base}/fleet/${h.instance.id}/one-click-trusted-host`;
    const body = JSON.stringify(h.tuple);
    const plain = await fetch(url, { method: 'POST', headers: {
      origin: h.base, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
    }, body });
    expect(plain.status).toBe(403);
    expect(h.container.fleet.get(h.instance.id).terminalExecution).not.toBe('trusted-host');
    const secured = await harness({ token: 'dev-host-token', requireAuth: true });
    const protectedUrl = `${secured.base}/fleet/${secured.instance.id}/one-click-trusted-host`;
    const withQuery = await fetch(protectedUrl + '?token=dev-host-token', {
      method: 'POST', headers: { origin: secured.base, 'content-type': 'application/json' }, body,
    });
    expect(withQuery.status).toBe(401);
    const wrongOrigin = await fetch(protectedUrl, { method: 'POST', headers: {
      origin: 'https://attacker.invalid', 'sec-fetch-site': 'cross-site',
      authorization: 'Bearer dev-host-token', 'content-type': 'application/json',
    }, body });
    expect(wrongOrigin.status).toBe(403);
    expect(secured.container.fleet.get(secured.instance.id).terminalExecution).not.toBe('trusted-host');
  });

  it('keeps credential enforcement when token is configured, even if the dashboard is bound to localhost', async () => {
    const h = await harness();
    expect((await h.request({ origin: h.base })).status).toBe(401);
    const valid = await h.request({ origin: h.base, authorization: 'Bearer dev-host-token' });
    expect(valid.status).toBe(202);
  });

  it('creates one pending intent with bearer admin and never grants host execution over HTTP', async () => {
    const h = await harness();
    const headers = { origin: h.base, authorization: 'Bearer dev-host-token' };
    const result = await h.request(headers);
    expect(result.status).toBe(202);
    const body = await result.json() as { requestId: string; status: string };
    expect(body.status).toBe('pending');
    expect(body.requestId).toMatch(/^req_/);
    expect(h.store.findPendingByInstance(h.instance.id)?.requestId).toBe(body.requestId);
    const status = await fetch(`${h.base}${h.path}/${body.requestId}`, { headers });
    expect(status.status).toBe(200);
    expect((await status.json() as {status:string}).status).toBe('pending');
    expect(h.container.fleet.get(h.instance.id).terminalExecution).not.toBe('trusted-host');
  });

  it('refuses apply until local approval, then commits the exact scope without a remote approval endpoint', async () => {
    const h = await harness();
    const headers = { origin: h.base, authorization: 'Bearer dev-host-token', 'content-type': 'application/json' };
    const created = await h.request(headers);
    const { requestId } = await created.json() as { requestId: string };
    const applyUrl = `${h.base}${h.path}/${requestId}/apply`;
    const before = await fetch(applyUrl, { method: 'POST', headers });
    expect(before.status).toBe(409);
    expect(h.container.fleet.get(h.instance.id).toolsPreset).not.toBe('full');
    const pending = h.store.readPending(requestId)!;
    h.store.consumeLocalApproval(requestId, pending.scopeHash);
    const applied = await fetch(applyUrl, { method: 'POST', headers });
    expect(applied.status).toBe(200);
    expect(h.container.fleet.get(h.instance.id).toolsPreset).toBe('full');
    expect(h.container.fleet.get(h.instance.id).policyMode).toBe('danger');
    expect(h.container.fleet.get(h.instance.id).terminalExecution).toBe('trusted-host');
    expect((await fetch(applyUrl, { method: 'POST', headers: { origin: h.base } })).status).toBe(401);
  });
});

describe('Fleet workspace reattachment API', () => {
  const ownerHeaders = (base: string) => ({
    origin: base, 'sec-fetch-site': 'same-origin',
    authorization: 'Bearer dev-host-token', 'content-type': 'application/json',
  });

  it('rejects anonymous, query-token, other dashboard sessions, and cross-origin mutations', async () => {
    const h = await harness({ token: 'dev-host-token', requireAuth: true });
    const url = `${h.base}/fleet/${h.instance.id}/reattach`;
    const body = JSON.stringify({ previousRequestId: 'req_previous', projectPath: h.instance.projectPath });
    const post = (headers: Record<string, string>, suffix = '') =>
      fetch(url + suffix, { method: 'POST', headers, body });
    expect((await post({ origin: h.base, 'content-type': 'application/json' })).status).toBe(401);
    expect((await post({ origin: h.base, 'content-type': 'application/json' }, '?token=dev-host-token')).status).toBe(401);
    expect((await post({ origin: h.base, 'content-type': 'application/json', 'x-api-key': 'dev-host-token' })).status).toBe(401);
    expect((await post({ ...ownerHeaders(h.base), origin: 'https://attacker.invalid', 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await post({ ...ownerHeaders(h.base), origin: h.base + '/not-an-origin' })).status).toBe(403);
    expect((await post({ authorization: 'Bearer dev-host-token', 'content-type': 'application/json' })).status).toBe(403);
    const unsigned = await harness({ token: undefined, requireAuth: false });
    expect((await fetch(`${unsigned.base}/fleet/${unsigned.instance.id}/reattach`, {
      method: 'POST', headers: { origin: unsigned.base, 'content-type': 'application/json' }, body,
    })).status).toBe(403);
    const unverified = await harness({ token: 'dev-host-token', requireAuth: false });
    expect((await fetch(`${unverified.base}/fleet/${unverified.instance.id}/reattach`, {
      method: 'POST', headers: ownerHeaders(unverified.base), body,
    })).status).toBe(403);
    expect(h.container.fleet.get(h.instance.id)).toEqual(h.instance);
  });

  it('rejects extra privilege fields and malformed requests rather than deriving owner authority from the body', async () => {
    const h = await harness({ token: 'dev-host-token', requireAuth: true });
    const url = `${h.base}/fleet/${h.instance.id}/reattach`;
    const headers = ownerHeaders(h.base);
    const body = { previousRequestId: 'req_previous', projectPath: h.instance.projectPath };
    const post = (value: unknown) => fetch(url, { method: 'POST', headers, body: JSON.stringify(value) });
    expect((await post({ ...body, operator: { id: 'credential:forged', role: 'admin' } })).status).toBe(400);
    expect((await post({ ...body, terminalExecution: 'trusted-host' })).status).toBe(400);
    expect((await post({ ...body, previousRequestId: '../invalid' })).status).toBe(400);
    expect((await post({ ...body, projectPath: '' })).status).toBe(400);
    expect((await post([body.previousRequestId, body.projectPath])).status).toBe(400);
    expect((await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json-bypass' }, body: JSON.stringify(body) })).status).toBe(415);
    expect((await fetch(url, { headers })).status).toBe(405);
    expect(h.container.fleet.get(h.instance.id)).toEqual(h.instance);
  });

  it.each((['quick', 'named'] as const).flatMap(kind =>
    (['starting', 'running', 'stopping', 'stopped', 'failed'] as const).map(state => ({ kind, state })),
  ))('refuses $kind Cloudflare exposure with $state state before changing Fleet authority', async ({ kind, state }: { kind: TunnelKind; state: TunnelState }) => {
    const h = await harness({ token: 'dev-host-token', requireAuth: true });
    const headers = ownerHeaders(h.base);
    const intent = await h.request(headers);
    expect(intent.status).toBe(202);
    const { requestId } = await intent.json() as { requestId: string };
    const previousScope = h.store.readPending(requestId)!.scopeHash;
    h.store.consumeLocalApproval(requestId, previousScope);
    expect((await fetch(`${h.base}${h.path}/${requestId}/apply`, { method: 'POST', headers })).status).toBe(200);
    const original = h.container.fleet.get(h.instance.id);
    const renamed = original.projectPath + '-renamed';
    renameSync(original.projectPath, renamed);
    const previousGrant = h.store.readGrantByScope(previousScope);
    expect(previousGrant).not.toBeNull();
    // Record-only fixture: never spawn cloudflared or contact a DNS provider.
    const timestamp = new Date().toISOString();
    vi.spyOn(h.container.tunnels, 'list').mockReturnValue([{
      id: 'tun_fixture', kind, state, targetPort: original.port,
      targetUrl: `http://127.0.0.1:${original.port}`,
      createdBy: 'test', createdAt: timestamp, updatedAt: timestamp,
    }]);
    const reattach = vi.spyOn(h.service, 'reattachAuthenticatedDashboard');
    const stop = vi.spyOn(h.container.tunnels, 'stop');
    const destroy = vi.spyOn(h.container.tunnels, 'destroy');
    const response = await fetch(`${h.base}/fleet/${original.id}/reattach`, {
      method: 'POST', headers,
      body: JSON.stringify({ previousRequestId: requestId, projectPath: renamed }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'FLEET_CLOUDFLARE_EXPOSURE_UNVERIFIED' });
    expect(reattach).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(h.container.fleet.get(original.id)).toEqual(original);
    expect(h.store.readGrantByScope(previousScope)).toEqual(previousGrant);
  });

  async function prepareRenamedFleet(fleetPort?: number) {
    const h = await harness({ token: 'dev-host-token', requireAuth: true }, fleetPort);
    const headers = ownerHeaders(h.base);
    const intent = await h.request(headers);
    expect(intent.status).toBe(202);
    const { requestId } = await intent.json() as { requestId: string };
    const previousScope = h.store.readPending(requestId)!.scopeHash;
    h.store.consumeLocalApproval(requestId, previousScope);
    expect((await fetch(`${h.base}${h.path}/${requestId}/apply`, { method: 'POST', headers })).status).toBe(200);
    const original = h.container.fleet.get(h.instance.id);
    const renamed = original.projectPath + '-renamed';
    renameSync(original.projectPath, renamed);
    const previousGrant = h.store.readGrantByScope(previousScope);
    expect(previousGrant).not.toBeNull();
    const requestReattach = () => fetch(`${h.base}/fleet/${original.id}/reattach`, {
      method: 'POST', headers,
      body: JSON.stringify({ previousRequestId: requestId, projectPath: renamed }),
    });
    const assertUnchanged = () => {
      expect(h.container.fleet.get(original.id)).toEqual(original);
      expect(h.store.readGrantByScope(previousScope)).toEqual(previousGrant);
    };
    return { h, original, requestReattach, assertUnchanged };
  }

  it('refuses a stopped record while its exact loopback port is occupied', async () => {
    const listener = await listenLoopback();
    servers.push(listener);
    const { h, requestReattach, assertUnchanged } = await prepareRenamedFleet((listener.address() as AddressInfo).port);
    const serviceCall = vi.spyOn(h.service, 'reattachAuthenticatedDashboard');
    const response = await requestReattach();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'FLEET_EXECUTOR_TERMINATION_UNVERIFIED' });
    expect(serviceCall).not.toHaveBeenCalled();
    expect(listener.listening).toBe(true);
    assertUnchanged();
  });

  it.each([
    { status: 'running', pid: undefined },
    { status: 'exited', pid: process.pid },
    { status: 'killed', pid: process.pid },
  ] as const)('refuses a matching managed process with $status state before reattachment', async ({ status, pid }) => {
    const { h, original, requestReattach, assertUnchanged } = await prepareRenamedFleet();
    // No child spawn. A running session flag or a live PID (this test
    // process, only checked with signal 0) is sufficient to deny.
    vi.spyOn(h.container.processes, 'list').mockReturnValue([{
      sessionId: 'fixture', pid, command: `node --config ${original.id}.yaml`,
      status, cwd: original.projectPath, exitCode: null, startedAt: Date.now(),
    }]);
    const serviceCall = vi.spyOn(h.service, 'reattachAuthenticatedDashboard');
    const response = await requestReattach();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'FLEET_EXECUTOR_TERMINATION_UNVERIFIED' });
    expect(serviceCall).not.toHaveBeenCalled();
    assertUnchanged();
  });

  it('rechecks tunnel exposure after the loopback port probe', async () => {
    const { h, original, requestReattach, assertUnchanged } = await prepareRenamedFleet();
    const timestamp = new Date().toISOString();
    vi.spyOn(h.container.tunnels, 'list').mockReturnValueOnce([]).mockReturnValue([{
      id: 'tun_fixture', kind: 'quick', state: 'starting', targetPort: original.port,
      targetUrl: `http://127.0.0.1:${original.port}`,
      createdBy: 'test', createdAt: timestamp, updatedAt: timestamp,
    }]);
    const serviceCall = vi.spyOn(h.service, 'reattachAuthenticatedDashboard');
    const response = await requestReattach();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'FLEET_CLOUDFLARE_EXPOSURE_UNVERIFIED' });
    expect(serviceCall).not.toHaveBeenCalled();
    assertUnchanged();
  });

  it('reattaches the same renamed directory for the authenticated owner without starting a child and returns only the fresh credential', async () => {
    const h = await harness({ token: 'dev-host-token', requireAuth: true });
    const headers = ownerHeaders(h.base);
    // Stage and apply a real owner grant without the one-click automatic launch.
    const intent = await h.request(headers);
    expect(intent.status).toBe(202);
    const { requestId } = await intent.json() as { requestId: string };
    const previousScope = h.store.readPending(requestId)!.scopeHash;
    h.store.consumeLocalApproval(requestId, previousScope);
    expect((await fetch(`${h.base}${h.path}/${requestId}/apply`, { method: 'POST', headers })).status).toBe(200);
    const original = h.container.fleet.get(h.instance.id);
    const renamed = original.projectPath + '-renamed';
    renameSync(original.projectPath, renamed);
    const start = vi.spyOn(h.container.fleet, 'start');
    const response = await fetch(`${h.base}/fleet/${h.instance.id}/reattach`, {
      method: 'POST', headers,
      body: JSON.stringify({ previousRequestId: requestId, projectPath: renamed }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const result = await response.json() as { instance: typeof original; credential: string; grantId: string };
    expect(result.instance).toMatchObject({ id: original.id, projectPath: realpathSync(renamed), state: 'stopped' });
    expect(result.credential).toEqual(expect.any(String));
    expect(result.credential).not.toBe(h.apiKey);
    expect(result.credential.length).toBeGreaterThan(0);
    expect(result.instance.tokenSha256).toBe(createHash('sha256').update(result.credential).digest('hex'));
    const grant = h.service.resolveWorkspaceGrant(original.id, { ...h.tuple, terminalExecution: 'trusted-host' });
    expect(grant.grantId).not.toBe(requestId);
    expect(result.grantId).toBe(grant.grantId);
    expect(h.store.readGrantByScope(previousScope)).toBeNull();
    expect(grant.canonicalRoot).toBe(realpathSync(renamed));
    expect(JSON.stringify(result)).not.toContain(h.apiKey!);
    expect(JSON.stringify(result)).not.toContain('dev-host-token');
    expect(start).not.toHaveBeenCalled();

    // The returned grant can authorize a later rename; the superseded one
    // cannot. Check against a new target to avoid a same-path rejection.
    const renamedAgain = renamed + '-again';
    renameSync(renamed, renamedAgain);
    const reattachAgain = (previousRequestId: string) =>
      fetch(`${h.base}/fleet/${h.instance.id}/reattach`, {
        method: 'POST', headers,
        body: JSON.stringify({ previousRequestId, projectPath: renamedAgain }),
      });
    const stale = await reattachAgain(requestId);
    expect(stale.status).toBe(409);
    expect(stale.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify(await stale.json())).not.toContain(result.credential);
    expect(h.container.fleet.get(original.id).projectPath).toBe(result.instance.projectPath);
    const current = await reattachAgain(result.grantId);
    expect(current.status).toBe(200);
    const next = await current.json() as typeof result;
    expect(next.instance).toMatchObject({ id: original.id, projectPath: realpathSync(renamedAgain), state: 'stopped' });
    expect(next.grantId).not.toBe(result.grantId);
    expect(next.credential).not.toBe(result.credential);
    expect(start).not.toHaveBeenCalled();
  });
});
