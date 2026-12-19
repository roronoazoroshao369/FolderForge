import { afterEach, describe, expect, it, vi } from 'vitest';
import { lstatSync, mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { ProcessManager } from '../../src/managers/process-manager.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';
import { agentPrincipalFromCredential } from '../../src/core/principal.js';
import { TrustedHostConsentService } from '../../src/operator/trusted-host-consent.js';
import { TrustedHostStore } from '../../src/operator/trusted-host-store.js';
import { WorkspaceContextResolver } from '../../src/workspace/workspace-context.js';
import type { ChildProcess } from 'node:child_process';

const roots: string[] = [];
const managers: ProcessManager[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stopAllAndWait();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ff-fleet-ipc-'));
  roots.push(root);
  const project = join(root, 'repo');
  mkdirSync(project);
  const script = join(root, 'child.mjs');
  // Actual separate Node process over inherited private IPC. Parent test drives
  // protocol inputs; child returns the parent replies unchanged.
  writeFileSync(script, `process.on('message', msg => {
    if (msg.drive) process.send(msg.drive);
    else process.send({observed: msg});
  });\nprocess.on('disconnect', () => process.exit(0));`);
  return { root, project, script };
}

async function drive(channel: ChildProcess, input: unknown): Promise<Record<string, unknown>> {
  const response = new Promise<Record<string, unknown>>((resolve, reject) => {
    const timeout = setTimeout(() => { channel.removeListener('message', listener); reject(new Error('IPC fixture response missing')); }, 5_000);
    const listener = (value: unknown) => {
      if (typeof value !== 'object' || value === null || !('observed' in value)) return;
      clearTimeout(timeout);
      channel.removeListener('message', listener);
      resolve(value.observed as Record<string, unknown>);
    };
    channel.on('message', listener);
  });
  channel.send({ drive: input });
  return response;
}

const tuple = { toolsPreset: 'full', policyMode: 'dev', terminalExecution: 'trusted-host' } as const;

// Drive the real child-side client, not a process.send mock in the Vitest process.
// The fake controller sends exact envelope IDs with deliberately malformed payloads.
async function drivePreflightClient(h: ReturnType<typeof fixture>, result: unknown): Promise<unknown> {
  const pm = new ProcessManager(); managers.push(pm);
  const clientModule = new URL('../../src/provisioner/fleet-ipc.ts', import.meta.url).href;
  writeFileSync(h.script, `import { FleetIpcClient } from ${JSON.stringify(clientModule)};
    try {
      const result = await new FleetIpcClient().preflight('a'.repeat(64));
      process.send({ observed: 'accepted', result }, () => process.exit(0));
    } catch (error) {
      process.send({ observed: 'rejected', error: error.message }, () => process.exit(0));
    }`);
  const launch = pm.startIpc(process.execPath, ['--import', import.meta.resolve('tsx'), h.script], h.project, 'preflight-client-fixture');
  const exited = once(launch.channel, 'exit');
  const [request] = await once(launch.channel, 'message') as [Record<string, unknown>];
  expect(request).toMatchObject({ type: 'ff-fleet-preflight', pid: launch.pid, configSha256: 'a'.repeat(64) });
  expect(typeof request.requestId).toBe('string');
  const observed = once(launch.channel, 'message');
  launch.channel.send({ type: 'ff-fleet-response', requestId: request.requestId, ok: true, result });
  const [reply] = await observed;
  await exited;
  return reply;
}

function expectedAttachment(project: string) {
  const canonicalRoot = realpathSync.native(project);
  const stat = lstatSync(canonicalRoot, { bigint: true });
  return { canonicalRoot, workspaceFingerprint: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` };
}

describe('managed Fleet preflight client root authority', () => {
  it('returns the parent-issued workspace attachment rather than accepting a payload-free OK', async () => {
    const h = fixture();
    const attachment = expectedAttachment(h.project);
    expect(await drivePreflightClient(h, attachment)).toEqual({ observed: 'accepted', result: attachment });
  });

  it.each([
    ['missing', (_attachment: ReturnType<typeof expectedAttachment>) => undefined],
    ['null', (_attachment: ReturnType<typeof expectedAttachment>) => null],
    ['array', (attachment: ReturnType<typeof expectedAttachment>) => [attachment]],
    ['missing canonical root', ({ workspaceFingerprint }: ReturnType<typeof expectedAttachment>) => ({ workspaceFingerprint })],
    ['relative canonical root', (attachment: ReturnType<typeof expectedAttachment>) => ({ ...attachment, canonicalRoot: 'relative' })],
    ['missing fingerprint', ({ canonicalRoot }: ReturnType<typeof expectedAttachment>) => ({ canonicalRoot })],
    ['invalid fingerprint', (attachment: ReturnType<typeof expectedAttachment>) => ({ ...attachment, workspaceFingerprint: 'not-a-stat-identity' })],
  ] as const)('rejects %s preflight attachments rather than treating OK as authority', async (_label, makePayload) => {
    const h = fixture();
    const reply = await drivePreflightClient(h, makePayload(expectedAttachment(h.project)));
    expect(reply).toEqual({ observed: 'rejected', error: 'FLEET_MANAGED_AUTHORITY_DENIED' });
  });
});

describe('managed Fleet private child IPC', () => {
  it('starts an actual direct Node child session with a private channel and retains process-manager ownership', async () => {
    const h = fixture();
    const pm = new ProcessManager(); managers.push(pm);
    const launched = pm.startIpc(process.execPath, [h.script], h.project, 'fixture');
    expect(pm.isManaged(launched.sessionId)).toBe(true);
    expect(launched.channel.pid).toBe(launched.pid);
    const message = once(launched.channel, 'message');
    launched.channel.send({ drive: { pong: true } });
    expect(await message).toEqual([{ pong: true }, undefined]);
    const exited = once(launched.channel, 'exit');
    pm.stop(launched.sessionId);
    await exited;
  });

  it('refuses a required managed trusted-host start when the private authority path is missing', () => {
    const h = fixture();
    const spawn = vi.fn(() => ({sessionId: 'wrong', pid: 1}));
    const fleet = new FleetManager(h.root, { mainJs: h.script, spawn, allowTrustedHostExecution: true, requireManagedAuthority: true });
    const { instance } = fleet.create({ projectPath: h.project, ...tuple });
    expect(() => fleet.start(instance.id)).toThrow('FLEET_MANAGED_AUTHORITY_UNAVAILABLE');
    expect(spawn).not.toHaveBeenCalled();
    expect(fleet.get(instance.id).state).toBe('stopped');
  });

  it('keeps a managed child Fleet inert even when its project is the controller inventory root', () => {
    const h = fixture();
    const parent = new FleetManager(h.root);
    const { instance } = parent.create({ projectPath: h.project });
    const state = join(h.root, '.folderforge', 'fleet.json');
    const journal = join(h.root, '.folderforge', 'fleet-profile.journal');
    const before = readFileSync(state, 'utf8');
    // If this child even tries to load/recover the parent's journal it will
    // fail; inert mode must not perform those filesystem actions at all.
    writeFileSync(journal, 'parent-in-progress');
    const child = new FleetManager(h.root, { disabled: true });
    expect(child.list()).toEqual([]);
    expect(() => child.get(instance.id)).toThrow('FLEET_CONTROL_DISABLED');
    expect(() => child.create({ projectPath: h.root })).toThrow('FLEET_CONTROL_DISABLED');
    expect(() => child.start(instance.id)).toThrow('FLEET_CONTROL_DISABLED');
    expect(() => child.destroy(instance.id)).toThrow('FLEET_CONTROL_DISABLED');
    expect(() => child.getCurrentForAuthorization(instance.id)).toThrow('FLEET_CONTROL_DISABLED');
    expect(child.reconcileRevokedTrustedHosts()).toEqual([]);
    child.shutdownAll();
    expect(readFileSync(state, 'utf8')).toBe(before);
    expect(readFileSync(journal, 'utf8')).toBe('parent-in-progress');
  });

  it('cannot settle a newer STOPPING generation using an old async trusted-host transition', async () => {
    const h = fixture();
    const alive = new Set<number>();
    let launched = 0;
    const fleet = new FleetManager(h.root, {
      mainJs: h.script, allowTrustedHostExecution: true,
      spawn: () => { const pid = ++launched + 100; alive.add(pid); return { sessionId: `proc-${launched}`, pid }; },
      stopSession: () => {}, isAlive: pid => alive.has(pid),
    });
    const { instance } = fleet.create({ projectPath: h.project, ...tuple });
    const old = fleet.start(instance.id);
    const transition = fleet.stopForTrustedHostTransition(instance.id, { timeoutMs: 1_000 });
    expect(fleet.get(instance.id).state).toBe('stopping');
    // Another caller observes old PID exit, settles the prior stop, then
    // creates and begins stopping a fresh executor before the old await resumes.
    alive.delete(old.pid!);
    await fleet.stopForTrustedHostTransition(instance.id);
    const fresh = fleet.start(instance.id);
    expect(fresh.leaseId).not.toBe(old.leaseId);
    fleet.stop(instance.id);
    expect(fleet.get(instance.id).state).toBe('stopping');
    await expect(transition).rejects.toThrow('FLEET_PROFILE_STOP_UNVERIFIED');
    expect(fleet.get(instance.id)).toMatchObject({ state: 'stopping', sessionId: fresh.sessionId, pid: fresh.pid, leaseId: fresh.leaseId });
  });

  it('does not transfer old termination proof onto a newly stopped sandbox generation with no retained identity', async () => {
    const h = fixture();
    const alive = new Set<number>();
    let launched = 0;
    const fleet = new FleetManager(h.root, {
      mainJs: h.script,
      spawn: () => { const pid = ++launched + 100; alive.add(pid); return { sessionId: `proc-${launched}`, pid }; },
      stopSession: () => {}, isAlive: pid => alive.has(pid),
    });
    const { instance } = fleet.create({ projectPath: h.project });
    const old = fleet.start(instance.id);
    const transition = fleet.stopForTrustedHostTransition(instance.id, { timeoutMs: 1_000 });
    alive.delete(old.pid!);
    await fleet.stopForTrustedHostTransition(instance.id);
    const fresh = fleet.start(instance.id);
    expect(fleet.stop(instance.id).state).toBe('stopped');
    expect(alive.has(fresh.pid!)).toBe(true);
    await expect(transition).rejects.toThrow('FLEET_PROFILE_STOP_UNVERIFIED');
  });

  it('binds READY and authorization to actual private IPC launch, full digest and current owner grant', async () => {
    const h = fixture();
    const pm = new ProcessManager(); managers.push(pm);
    let child: ChildProcess | undefined;
    const fleet = new FleetManager(h.root, {
      mainJs: h.script, allowTrustedHostExecution: true, requireManagedAuthority: true,
      resolveTrustedHostConsent: () => consent,
      spawn: () => { throw new Error('unsafe shell launch'); },
      spawnManaged: (...args) => { const launch = pm.startIpc(...args); child = launch.channel; return launch; },
      authorizeManaged: (launch, digest, principal) => new WorkspaceContextResolver(fleet, consent).authorizeManaged(launch, digest, principal),
      onExit: (id, listener) => pm.onExit(id, listener),
      stopSession: (id) => pm.stop(id),
    });
    const created = fleet.create({ projectPath: h.project, ...tuple });
    const id = created.instance.id;
    const store = new TrustedHostStore({ operatorRoot: join(h.root, 'operator'), currentUid: process.getuid?.() ?? 0, now: Date.now });
    const consent = new TrustedHostConsentService({ fleet, store, installationId: 'fixture', serviceUid: process.getuid?.() ?? 0,
      now: Date.now, isWriteFrozen: () => false, recordAudit: () => {} });
    const req = consent.requestProfile(id, tuple, { id: 'credential:owner', role: 'admin' });
    const pending = store.readPending(req.requestId)!;
    store.consumeLocalApproval(req.requestId, pending.scopeHash);
    const file = join(h.root, '.folderforge', 'fleet', `${id}.yaml`);
    const generated = readFileSync(file, 'utf8');
    // Even valid YAML with matching profile cannot silently change hard denies.
    writeFileSync(file, generated.replace('  defaultMode: "dev"', '  defaultMode: "dev"\n  blockedCommands: []'));
    expect(() => fleet.start(id)).toThrow('UNMANAGED_FLEET_YAML');
    expect(fleet.get(id).state).toBe('stopped');
    // A legacy setPolicyMode persisted only the authoritative record and the
    // direct CLI policy override. Exact generated older defaults still work.
    const compatible = generated.replace('  defaultMode: "dev"', '  defaultMode: "safe"');
    writeFileSync(file, compatible);
    const started = fleet.start(id);
    expect(started.pid).toBe(child!.pid);
    expect(fleet.effectiveExecutionStatus(id).runtimeVerified).toBe(false);
    const principal = { ...agentPrincipalFromCredential(created.token), sessionId: 'client-a' };
    const ready = { pid: started.pid, projectRoot: realpathSync(h.project), ...tuple, authMode: 'token', tokenSha256: created.instance.tokenSha256,
      configSha256: createHash('sha256').update(compatible).digest('hex'),
      host: '127.0.0.1', port: started.port, protocolMode: 'legacy', allowedDirectories: [realpathSync(h.project)], dashboardEnabled: false, transport: 'http' };
    const authorize = (requestId: string, credentialSha256 = created.instance.tokenSha256) => ({ type: 'ff-fleet-authorize', requestId, principal, credentialSha256 });
    expect(await drive(child!, authorize('pre-ready'))).toMatchObject({ ok: false });
    expect(await drive(child!, { type: 'ff-fleet-ready', requestId: 'before-preflight', profile: ready })).toMatchObject({ ok: false });
    expect(await drive(child!, { type: 'ff-fleet-preflight', requestId: 'invalid-preflight', pid: started.pid, configSha256: '0'.repeat(64) })).toMatchObject({ ok: false });
    expect(pending.identity.workspaceFingerprint).toMatch(/^\d+:\d+:\d+$/);
    expect(await drive(child!, { type: 'ff-fleet-preflight', requestId: 'preflight', pid: started.pid, configSha256: ready.configSha256 })).toMatchObject({
      ok: true, result: { canonicalRoot: realpathSync(h.project), workspaceFingerprint: pending.identity.workspaceFingerprint },
    });
    expect(fleet.effectiveExecutionStatus(id).runtimeVerified).toBe(false);
    expect(await drive(child!, { type: 'ff-fleet-ready', requestId: 'wrong-pid', profile: { ...ready, pid: 1 } })).toMatchObject({ ok: false });
    expect(await drive(child!, { type: 'ff-fleet-ready', requestId: 'wrong-config', profile: { ...ready, configSha256: '0'.repeat(64) } })).toMatchObject({ ok: false });
    expect(fleet.effectiveExecutionStatus(id).runtimeVerified).toBe(false);
    expect(await drive(child!, { type: 'ff-fleet-ready', requestId: 'ready', profile: ready })).toMatchObject({ ok: true });
    expect(fleet.effectiveExecutionStatus(id).runtimeVerified).toBe(true);
    expect(await drive(child!, authorize('bad-digest', `${created.instance.tokenSha256!.slice(0,24)}${'0'.repeat(40)}`))).toMatchObject({ ok: false });
    expect(await drive(child!, authorize('valid'))).toMatchObject({ ok: true, result: { workspaceId: id, canonicalRoot: realpathSync(h.project), grantId: pending.requestId, sessionId: 'client-a' } });
    store.revoke(pending.identity);
    expect(await drive(child!, authorize('revoked'))).toMatchObject({ ok: false });
    const replacement = consent.requestProfile(id, tuple, { id: 'credential:owner', role: 'admin' });
    const replacementPending = store.readPending(replacement.requestId)!;
    store.consumeLocalApproval(replacement.requestId, replacementPending.scopeHash);
    expect(await drive(child!, authorize('reapproved'))).toMatchObject({ ok: false });
    // A same-profile reapproval must not revive the old executor or suppress
    // revocation supervision. The replacement grant needs a fresh launch.
    const exited = once(child!, 'exit');
    expect(fleet.reconcileRevokedTrustedHosts()).toContain(id);
    expect(fleet.effectiveExecutionStatus(id).runtimeVerified).toBe(false);
    await exited;
  });
});
