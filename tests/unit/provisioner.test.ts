import { createServer } from 'node:net';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { FleetManager, publicFleetInstance } from '../../src/provisioner/fleet-manager.js';
import { parseOpenAiTunnelArgs } from '../../src/chatgpt/openai-tunnel.js';

const HERE = fileURLToPath(import.meta.url);

function fixture(): { root: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), 'ff-fleet-'));
  const project = join(root, 'project-a');
  mkdirSync(project, { recursive: true });
  return { root, project };
}

function stubSpawner(calls: string[]) {
  let counter = 0;
  return (command: string, cwd: string) => {
    counter += 1;
    calls.push(`${command} @ ${cwd}`);
    return { sessionId: `proc_stub_${counter}`, pid: 4000 + counter };
  };
}

describe('FleetManager', () => {
  it('rejects port discovery before consulting exclusions when fleet control is disabled', async () => {
    const { root } = fixture();
    const fleet = new FleetManager(root, { disabled: true, portRange: { start: 43210, end: 43210 } });
    const excluded = vi.fn(() => true);

    await expect(fleet.availablePort(excluded)).rejects.toThrow('FLEET_CONTROL_DISABLED');
    expect(excluded).not.toHaveBeenCalled();
  });

  it('skips a port held by another control plane during automatic provisioning', async () => {
    const { root } = fixture();
    const other = createServer();
    await new Promise<void>((resolve, reject) => {
      other.once('error', reject);
      other.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = other.address();
      if (!address || typeof address === 'string') throw new Error('Missing TCP address');
      const portRange = { start: address.port, end: address.port };
      const fleet = new FleetManager(root, { portRange });
      await expect(fleet.availablePort()).rejects.toThrow('No unassigned fleet port');
      await new Promise<void>(resolve => other.close(() => resolve()));
      expect(await fleet.availablePort()).toBe(address.port);
    } finally {
      if (other.listening) other.close();
    }
  });
  it('creates an instance, returns the token once, and persists only its hash', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root);
    const { instance, token } = fleet.create({ projectPath: project, actor: 'test' });
    expect(instance.state).toBe('stopped');
    expect(instance.port).toBe(7410);
    expect(token.length).toBeGreaterThan(20);

    const raw = readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8');
    expect(raw).not.toContain(token);
    expect(raw).toContain(instance.tokenSha256);

    const cfg = readFileSync(join(root, '.folderforge', 'fleet', `${instance.id}.yaml`), 'utf8');
    expect(cfg).toContain(token);
    expect(cfg).toContain('requireAuth: true');

    const reloaded = new FleetManager(root);
    expect(reloaded.get(instance.id).projectPath).toBe(project);
  });

  it('changes the tool preset, persists it, and validates the allowed list', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root);
    const { instance } = fleet.create({ projectPath: project });
    expect(instance.toolsPreset).toBe('vibe');

    const updated = fleet.setToolsPreset(instance.id, 'full');
    expect(updated.toolsPreset).toBe('full');
    expect(new FleetManager(root).get(instance.id).toolsPreset).toBe('full');

    expect(() => fleet.setToolsPreset(instance.id, 'nope')).toThrow(/Invalid tools preset/);
    expect(() => fleet.setToolsPreset('flt_missing', 'full')).toThrow(/Unknown fleet instance/);
  });

  it('changes the policy mode, persists it, and validates the allowed list', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root);
    const { instance } = fleet.create({ projectPath: project });

    const updated = fleet.setPolicyMode(instance.id, 'safe');
    expect(updated.policyMode).toBe('safe');
    expect(new FleetManager(root).get(instance.id).policyMode).toBe('safe');

    expect(() => fleet.setPolicyMode(instance.id, 'nope')).toThrow(/Invalid policy mode/);
    expect(() => fleet.setPolicyMode('flt_missing', 'safe')).toThrow(/Unknown fleet instance/);
  });

  it('rejects duplicate folders, port collisions, bad presets, and bad ports', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root);
    fleet.create({ projectPath: project });
    expect(() => fleet.create({ projectPath: project })).toThrow(/already provisioned/);

    const other = join(root, 'project-b');
    mkdirSync(other);
    fleet.create({ projectPath: other, port: 7500 });

    const third = join(root, 'project-c');
    mkdirSync(third);
    expect(() => fleet.create({ projectPath: third, port: 7500 })).toThrow(/already assigned/);
    expect(() => fleet.create({ projectPath: third, port: 80 })).toThrow(/Invalid port/);
    expect(() => fleet.create({ projectPath: third, toolsPreset: 'nope' })).toThrow(/tools preset/);
    expect(() => fleet.create({ projectPath: join(root, 'missing') })).toThrow(/Not a project folder/);
  });

  it('ignores obsolete fleet-count settings and preserves provisioned instances on reload', () => {
    const { root, project } = fixture();
    const legacyOptions = { maxFleet: 1, now: Date.now };
    const fleet = new FleetManager(root, legacyOptions);
    const first = fleet.create({ projectPath: project }).instance;
    const extra = join(root, 'project-b');
    mkdirSync(extra);
    const second = fleet.create({ projectPath: extra }).instance;
    const reloaded = new FleetManager(root, legacyOptions);
    expect(reloaded.get(first.id).projectPath).toBe(project);
    expect(reloaded.get(second.id).projectPath).toBe(extra);
  });

  it('continues allocating ports beyond the legacy default 90-instance range', () => {
    const { root } = fixture();
    const fleet = new FleetManager(root);
    for (let index = 0; index < 91; index += 1) {
      const dir = join(root, `p${index}`);
      mkdirSync(dir);
      expect(fleet.create({ projectPath: dir }).instance.port).toBe(7410 + index);
    }
    expect(new FleetManager(root).list()).toHaveLength(91);
  });

  it('requires explicit current owner consent for uncapped trusted-host vibe-lite startup despite legacy host opt-in', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    const fleet = new FleetManager(root, {
      mainJs: HERE, spawn: stubSpawner(calls), allowTrustedHostExecution: true,
    });
    const { instance } = fleet.create({ projectPath: project, toolsPreset: 'vibe-lite' });
    expect(instance.terminalExecution).toBe('trusted-host');
    expect(() => fleet.start(instance.id)).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    expect(fleet.get(instance.id).state).toBe('stopped');
    expect(calls).toHaveLength(0);
  });

  it('requires explicit current owner consent for the uncapped trusted-host vibe-lite tunnel despite legacy host opt-in', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    const fleet = new FleetManager(root, {
      mainJs: HERE, spawn: stubSpawner(calls), allowTrustedHostExecution: true,
    });
    const { instance } = fleet.create({ projectPath: project, toolsPreset: 'vibe-lite' });
    expect(() => fleet.startOpenAiTunnel(instance.id, {
      tunnelId: 'tunnel_' + '1'.repeat(32), apiKey: 'fixture-key',
    })).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    expect(fleet.get(instance.id).state).toBe('stopped');
    expect(calls).toHaveLength(0);
  });

  it('requires the scoped owner transaction before direct setters enter uncapped trusted-host vibe-lite', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root, { allowTrustedHostExecution: true });
    const host = fleet.create({ projectPath: project }).instance;
    const extra = join(root, 'second');
    mkdirSync(extra);
    const sandbox = fleet.create({
      projectPath: extra, toolsPreset: 'vibe-lite', terminalExecution: 'sandbox-required',
    }).instance;
    expect(() => fleet.setToolsPreset(host.id, 'vibe-lite')).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    expect(fleet.get(host.id).toolsPreset).toBe('vibe');
    expect(() => fleet.setTerminalExecution(sandbox.id, 'trusted-host')).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    expect(fleet.get(sandbox.id).terminalExecution).toBe('sandbox-required');
  });

  it('does not hide a running uncapped trusted-host child through direct profile downgrade', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      allowTrustedHostExecution: true,
    });
    fleet.bindTrustedHostConsent({ assertAuthorized: () => {} } as Parameters<FleetManager['bindTrustedHostConsent']>[0]);
    const { instance } = fleet.create({ projectPath: project, toolsPreset: 'vibe-lite' });
    fleet.start(instance.id);
    expect(() => fleet.setTerminalExecution(instance.id, 'sandbox-required')).toThrow('TRUSTED_HOST_CONSENT_REQUIRED');
    expect(fleet.get(instance.id)).toMatchObject({ state: 'running', terminalExecution: 'trusted-host' });
  });

  const authorityUpdates = {
    preset: (fleet: FleetManager, id: string) => fleet.setToolsPreset(id, 'readonly'),
    policy: (fleet: FleetManager, id: string) => fleet.setPolicyMode(id, 'safe'),
    terminal: (fleet: FleetManager, id: string) => fleet.setTerminalExecution(id, 'sandbox-required'),
    auth: (fleet: FleetManager, id: string) => fleet.setAuth(id, { mode: 'api-key' }),
    rotation: (fleet: FleetManager, id: string) => fleet.rotateCredential(id),
  };

  describe.each(['normal', 'tunnel'] as const)('trusted-host %s authority', executor => {
    it.each(Object.keys(authorityUpdates) as Array<keyof typeof authorityUpdates>)(
      'rejects %s mutation without changing persisted authority until the active supervisor stops', change => {
        const { root, project } = fixture();
        let alive = true;
        const fleet = new FleetManager(root, {
          mainJs: HERE, spawn: stubSpawner([]), stopSession: () => {}, isAlive: () => alive,
          allowTrustedHostExecution: true,
        });
        const { instance, token } = fleet.create({ projectPath: project, toolsPreset: 'full', policyMode: 'danger' });
        if (executor === 'normal') fleet.start(instance.id);
        else fleet.startOpenAiTunnel(instance.id, { tunnelId: 'tunnel_' + '7'.repeat(32), apiKey: 'fixture-key' });
        const before = fleet.get(instance.id);
        const inventory = join(root, '.folderforge', 'fleet.json');
        const config = join(root, '.folderforge', 'fleet', `${instance.id}.yaml`);
        const beforeInventory = readFileSync(inventory, 'utf8');
        const beforeConfig = readFileSync(config, 'utf8');

        expect(() => authorityUpdates[change](fleet, instance.id)).toThrow('FLEET_CHILD_TERMINATION_UNVERIFIED');
        expect(fleet.get(instance.id)).toEqual(before);
        expect(readFileSync(inventory, 'utf8')).toBe(beforeInventory);
        expect(readFileSync(config, 'utf8')).toBe(beforeConfig);
        expect(beforeConfig).toContain(token);

        // A stop request/acknowledgement is not proof of exit.
        const stop = () => executor === 'normal' ? fleet.stop(instance.id) : fleet.stopOpenAiTunnel(instance.id);
        const state = () => executor === 'normal' ? fleet.get(instance.id).state : fleet.get(instance.id).openAiTunnel?.state;
        stop();
        expect(state()).toBe('stopping');
        expect(() => authorityUpdates[change](fleet, instance.id)).toThrow(/STOP_UNVERIFIED|TERMINATION_UNVERIFIED/);
        expect(readFileSync(config, 'utf8')).toBe(beforeConfig);

        alive = false;
        stop();
        expect(state()).toBe('stopped');
        expect(() => authorityUpdates[change](fleet, instance.id)).not.toThrow();
        if (change === 'rotation' || change === 'auth') {
          expect(fleet.get(instance.id).tokenSha256).not.toBe(before.tokenSha256);
          expect(readFileSync(config, 'utf8')).not.toContain(token);
        }
      },
    );

    it('retains the authority of an orphaned executor after a control-plane restart', () => {
      const { root, project } = fixture();
      const fleet = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]), allowTrustedHostExecution: true });
      const { instance } = fleet.create({ projectPath: project, toolsPreset: 'full' });
      const tunnelId = 'tunnel_' + '8'.repeat(32);
      if (executor === 'normal') fleet.start(instance.id);
      else fleet.startOpenAiTunnel(instance.id, { tunnelId, apiKey: 'fixture-key' });
      const config = join(root, '.folderforge', 'fleet', `${instance.id}.yaml`);
      const persisted = readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8');
      const recovered = new FleetManager(root, {
        allowTrustedHostExecution: true, isAlive: () => true,
        cmdlineOf: () => executor === 'normal' ? `node ${HERE} --project ${project} --config ${config}` :
          `node ${HERE} --project ${project} --openai-tunnel ${tunnelId}`,
      });
      expect(() => recovered.setTerminalExecution(instance.id, 'sandbox-required')).toThrow('FLEET_CHILD_TERMINATION_UNVERIFIED');
      expect(recovered.get(instance.id).terminalExecution).toBe('trusted-host');
      expect(readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8')).toBe(persisted);
    });
  });

  it('refuses a direct sandbox-to-trusted-host change while the sandbox child is live', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]), allowTrustedHostExecution: true });
    const { instance } = fleet.create({ projectPath: project, terminalExecution: 'sandbox-required' });
    fleet.start(instance.id);
    expect(() => fleet.setTerminalExecution(instance.id, 'trusted-host')).toThrow('FLEET_CHILD_TERMINATION_UNVERIFIED');
    expect(fleet.get(instance.id).terminalExecution).toBe('sandbox-required');
  });

  it('does not settle a revoked trusted-host normal run with no observed PID after restart', async () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: () => ({ sessionId: 'no-observed-pid', pid: undefined }),
      stopSession: () => {}, allowTrustedHostExecution: true,
    });
    const { instance } = fleet.create({ projectPath: project });
    const active = fleet.start(instance.id);
    expect(fleet.stop(instance.id)).toMatchObject({ state: 'stopping', leaseId: active.leaseId });

    // The owner grant is no longer available and the prior session handle
    // cannot be acted on after reboot. No PID is not proof of process exit.
    const reloaded = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]), isAlive: () => false });
    expect(reloaded.get(instance.id).sessionId).toBeUndefined();
    expect(reloaded.get(instance.id)).toMatchObject({ state: 'failed', leaseId: active.leaseId });
    await expect(reloaded.stopForTrustedHostTransition(instance.id)).rejects.toThrow('FLEET_PROFILE_STOP_UNVERIFIED');
    expect(() => reloaded.setTerminalExecution(instance.id, 'sandbox-required')).toThrow('FLEET_CHILD_TERMINATION_UNVERIFIED');
    expect(() => reloaded.startOpenAiTunnel(instance.id, {
      tunnelId: 'tunnel_' + '7'.repeat(32), apiKey: 'fixture-key',
    })).toThrow(/termination is unverified/);
    expect(reloaded.reconcileRevokedTrustedHosts()).toContain(instance.id);
    expect(reloaded.get(instance.id)).toMatchObject({ state: 'stopping', leaseId: active.leaseId });
    expect(reloaded.stop(instance.id)).toMatchObject({ state: 'stopping', leaseId: active.leaseId });
    expect(() => reloaded.setTerminalExecution(instance.id, 'sandbox-required')).toThrow('FLEET_CHILD_TERMINATION_UNVERIFIED');
    expect(() => reloaded.start(instance.id)).toThrow(/termination is unverified/);
  });

  it('publishes trusted-host normal STOPPING before signaling the supervisor', () => {
    const { root, project } = fixture();
    const statePath = join(root, '.folderforge', 'fleet.json');
    let persistedAtSignal: unknown;
    const fleet = new FleetManager(root, {
      mainJs: HERE, spawn: stubSpawner([]), isAlive: () => true, allowTrustedHostExecution: true,
      stopSession: () => { persistedAtSignal = JSON.parse(readFileSync(statePath, 'utf8')).instances[0]; },
    });
    const { instance } = fleet.create({ projectPath: project });
    const active = fleet.start(instance.id);
    const pending = fleet.stop(instance.id);
    expect(persistedAtSignal).toMatchObject({ state: 'stopping', pid: active.pid, leaseId: active.leaseId });
    expect(pending.state).toBe('stopping');
    expect(new FleetManager(root, { isAlive: () => true }).get(instance.id)).toMatchObject({
      state: 'failed', leaseId: active.leaseId, pid: active.pid,
    });
  });

  it('preserves normal revocation stop intent across a crash at the signal boundary', () => {
    const { root, project } = fixture();
    let approved = true;
    let recovered: FleetManager | undefined;
    const fleet = new FleetManager(root, {
      mainJs: HERE, spawn: stubSpawner([]), isAlive: () => true, allowTrustedHostExecution: true,
      stopSession: () => {
        // Even a different command line is not a verified stop receipt for a
        // supervisor whose revocation termination is still in progress.
        recovered = new FleetManager(root, { isAlive: () => true, cmdlineOf: () => 'other process' });
      },
    });
    fleet.bindTrustedHostConsent({ assertAuthorized: () => {
      if (!approved) throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
    } } as Parameters<FleetManager['bindTrustedHostConsent']>[0]);
    const { instance } = fleet.create({ projectPath: project, toolsPreset: 'vibe-lite' });
    const active = fleet.start(instance.id);
    approved = false;
    fleet.reconcileRevokedTrustedHosts();
    expect(recovered?.get(instance.id)).toMatchObject({
      state: 'failed', pid: active.pid, leaseId: active.leaseId,
      lastError: 'REVOKED_EXECUTION_UNCERTAIN_AFTER_RESTART',
    });
  });

  it('publishes trusted-host normal STOPPING before reaping an orphan during shutdown', () => {
    const { root, project } = fixture();
    const statePath = join(root, '.folderforge', 'fleet.json');
    const boot = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]), allowTrustedHostExecution: true });
    const { instance } = boot.create({ projectPath: project });
    const active = boot.start(instance.id);
    let alive = true;
    let persistedAtSignal: unknown;
    const config = join(root, '.folderforge', 'fleet', `${instance.id}.yaml`);
    const fleet = new FleetManager(root, {
      isAlive: () => alive, cmdlineOf: () => `node ${HERE} --project ${project} --config ${config}`,
      killPidTree: () => {
        persistedAtSignal = JSON.parse(readFileSync(statePath, 'utf8')).instances[0];
        alive = false;
      },
    });
    fleet.shutdownAll();
    expect(persistedAtSignal).toMatchObject({ state: 'stopping', pid: active.pid, leaseId: active.leaseId });
    expect(fleet.get(instance.id).state).toBe('stopped');
  });

  it.each([undefined, 4001])('retains a trusted-host session (PID %s) when exit subscription fails after spawn', pid => {
    const { root, project } = fixture();
    let spawns = 0;
    let alive = true;
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: () => { spawns++; return { sessionId: 'spawned-session', pid }; },
      stopSession: () => {}, isAlive: () => alive, allowTrustedHostExecution: true,
      onExit: () => { throw new Error('exit subscription failed'); },
    });
    const { instance } = fleet.create({ projectPath: project });
    expect(() => fleet.start(instance.id)).toThrow('exit subscription failed');
    const record = fleet.get(instance.id);
    expect(record).toMatchObject({ state: 'stopping', sessionId: 'spawned-session' });
    expect(record.leaseId).toBeTruthy();
    expect(record.pid).toBe(pid);
    expect(() => fleet.start(instance.id)).toThrow(/termination is unverified/);
    expect(spawns).toBe(1);
    expect(fleet.stop(instance.id)).toMatchObject({ state: 'stopping', leaseId: record.leaseId });
    alive = false;
    // A missing PID can never satisfy the PID-absence oracle.
    expect(fleet.stop(instance.id).state).toBe(pid === undefined ? 'stopping' : 'stopped');
  });

  it.each(['manual', 'revoked'] as const)('retains the exact normal %s STOPPING fence after failed settlement', reason => {
    const { root, project } = fixture();
    const statePath = join(root, '.folderforge', 'fleet.json');
    let alive = true;
    let approved = true;
    let racedState = '';
    const fleet = new FleetManager(root, {
      mainJs: HERE, spawn: stubSpawner([]), isAlive: () => alive, allowTrustedHostExecution: true,
      stopSession: () => {
        const state = JSON.parse(readFileSync(statePath, 'utf8'));
        // Simulate an independent writer between stop intent and settlement.
        // A dead PID alone does not authorize overwriting a changed inventory.
        state.instances[0].name = 'concurrent writer';
        racedState = JSON.stringify(state);
        writeFileSync(statePath, racedState);
        alive = false;
      },
    });
    fleet.bindTrustedHostConsent({ assertAuthorized: () => {
      if (!approved) throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
    } } as Parameters<FleetManager['bindTrustedHostConsent']>[0]);
    const { instance } = fleet.create({ projectPath: project, toolsPreset: reason === 'revoked' ? 'vibe-lite' : 'full' });
    const active = fleet.start(instance.id);
    approved = false;
    expect(() => reason === 'manual' ? fleet.stop(instance.id) : fleet.reconcileRevokedTrustedHosts())
      .toThrow('FLEET_INVENTORY_STALE_WRITER');
    expect(fleet.get(instance.id)).toMatchObject({
      state: 'stopping', sessionId: active.sessionId, pid: active.pid, leaseId: active.leaseId,
    });
    expect(readFileSync(statePath, 'utf8')).toBe(racedState);
  });

  it('supervises loss of uncapped vibe-lite owner consent despite legacy host opt-in', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    let approved = true;
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner(calls),
      stopSession: (id) => { calls.push(`stop ${id}`); },
      isAlive: () => false,
      allowTrustedHostExecution: true,
    });
    fleet.bindTrustedHostConsent({
      assertAuthorized: () => {
        if (!approved) throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
      },
    } as Parameters<FleetManager['bindTrustedHostConsent']>[0]);
    const { instance } = fleet.create({ projectPath: project, toolsPreset: 'vibe-lite' });
    fleet.start(instance.id);
    approved = false;
    expect(fleet.reconcileRevokedTrustedHosts()).toContain(instance.id);
    expect(fleet.get(instance.id).state).toBe('stopped');
    expect(calls).toContain('stop proc_stub_1');
  });

  it('starts and stops instances through the injected process spawner', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner(calls),
      stopSession: (sessionId) => {
        calls.push(`stop ${sessionId}`);
      },
      readSession: () => 'line1\nline2',
    });
    const { instance } = fleet.create({ projectPath: project });

    const started = fleet.start(instance.id);
    expect(started.state).toBe('running');
    expect(started.sessionId).toBe('proc_stub_1');
    expect(calls[0]).toContain('--tools-preset vibe');
    expect(calls[0]).toContain('--no-dashboard');
    expect(() => fleet.start(instance.id)).toThrow(/already/);
    expect(fleet.logs(instance.id)).toBe('line1\nline2');

    const stopped = fleet.stop(instance.id);
    expect(stopped.state).toBe('stopped');
    expect(calls).toContain('stop proc_stub_1');
  });

  it('spawns instance children with cwd pinned to the instance project path', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    const fleet = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner(calls) });
    const { instance } = fleet.create({ projectPath: project });
    fleet.start(instance.id);
    expect(calls[0]).toContain(`@ ${project}`);
  });

  it('marks the instance failed when spawning fails', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: () => {
        throw new Error('boom');
      },
    });
    const { instance } = fleet.create({ projectPath: project });
    expect(() => fleet.start(instance.id)).toThrow(/boom/);
    expect(fleet.get(instance.id).state).toBe('failed');
    expect(fleet.get(instance.id).lastError).toBe('boom');
  });

  it('rotates tokens without persisting raw values and flags restart when running', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const { instance, token: first } = fleet.create({ projectPath: project });
    const rotated = fleet.rotateToken(instance.id);
    expect(rotated.token).not.toBe(first);
    expect(rotated.instance.tokenSha256).not.toBe(instance.tokenSha256);
    expect(rotated.restartRequired).toBe(false);

    const raw = readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8');
    expect(raw).not.toContain(first);
    expect(raw).not.toContain(rotated.token);

    fleet.start(instance.id);
    const rotatedWhileRunning = fleet.rotateToken(instance.id);
    expect(rotatedWhileRunning.restartRequired).toBe(true);
  });

  it('refuses to destroy a running instance; destroy removes record and config', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      stopSession: () => undefined,
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.start(instance.id);
    expect(() => fleet.destroy(instance.id)).toThrow(/Stop instance/);
    fleet.stop(instance.id);
    expect(fleet.destroy(instance.id)).toEqual({ destroyed: instance.id });
    expect(() => fleet.get(instance.id)).toThrow(/Unknown fleet instance/);
    expect(existsSync(join(root, '.folderforge', 'fleet', `${instance.id}.yaml`))).toBe(false);
  });

  it('verifies a running instance actually exits before deletion', async () => {
    const { root, project } = fixture();
    let alive = true;
    const fleet = new FleetManager(root, {
      mainJs: HERE, spawn: stubSpawner([]), isAlive: () => alive,
      stopSession: () => undefined,
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.start(instance.id);
    await expect(fleet.stopForTrustedHostTransition(instance.id, { timeoutMs: 1 })).rejects.toThrow('FLEET_PROFILE_STOP_UNVERIFIED');
    expect(() => fleet.destroy(instance.id)).toThrow();
    expect(fleet.get(instance.id)).toMatchObject({ state: 'stopping', pid: 4001 });
    expect(fleet.stop(instance.id)).toMatchObject({ state: 'stopping', pid: 4001 });
    alive = false;
    await fleet.stopForTrustedHostTransition(instance.id);
    expect(fleet.destroy(instance.id)).toEqual({ destroyed: instance.id });
    expect(existsSync(project)).toBe(true);
  });

  it('deletes a dead Fleet after restart reconciliation without a false stale writer', async () => {
    const { root, project } = fixture();
    const boot = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const first = boot.create({ projectPath: project }).instance;
    const other = boot.create({ projectPath: root }).instance;
    boot.start(first.id);
    const before = readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8');

    const restarted = new FleetManager(root, { isAlive: () => false });
    expect(restarted.get(first.id).state).toBe('failed');
    expect(restarted.get(first.id).pid).toBeUndefined();
    expect(restarted.get(first.id).sessionId).toBeUndefined();
    // Reading the state must not mutate disk or invalidate persisted CAS.
    expect(readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8')).toBe(before);
    expect(() => restarted.assertDeletionInventoryCurrent()).not.toThrow();
    await restarted.stopForTrustedHostTransition(first.id, { verifyInventory: true });
    expect(restarted.destroy(first.id)).toEqual({ destroyed: first.id });
    expect(new FleetManager(root).list().map(record => record.id)).toEqual([other.id]);
    expect(existsSync(project)).toBe(true);
  });

  it('deletes legacy persisted defaults without mistaking normalization for another writer', async () => {
    const { root, project } = fixture();
    const boot = new FleetManager(root);
    const { instance } = boot.create({ projectPath: project });
    const path = join(root, '.folderforge', 'fleet.json');
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    delete raw.instances[0].authMode;
    raw.instances[0].allowCriticalInDanger = true;
    writeFileSync(path, JSON.stringify(raw, null, 2));
    const manager = new FleetManager(root);
    expect(manager.get(instance.id).authMode).toBe('token');
    await manager.stopForTrustedHostTransition(instance.id, { verifyInventory: true });
    expect(manager.destroy(instance.id)).toEqual({ destroyed: instance.id });
    expect(existsSync(project)).toBe(true);
  });

  it('still rejects an actual competing write after restart reconciliation', async () => {
    const { root, project } = fixture();
    const boot = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const { instance } = boot.create({ projectPath: project });
    boot.start(instance.id);
    const restarted = new FleetManager(root, { isAlive: () => false });
    const competitor = new FleetManager(root, { isAlive: () => false });
    const newer = competitor.create({ projectPath: root }).instance;
    await expect(restarted.stopForTrustedHostTransition(instance.id, { verifyInventory: true })).rejects.toThrow('FLEET_INVENTORY_STALE_WRITER');
    expect(() => restarted.destroy(instance.id)).toThrow('FLEET_INVENTORY_STALE_WRITER');
    expect(new FleetManager(root).list().map(record => record.id)).toEqual([instance.id, newer.id]);
  });

  it('retains a live orphan rather than treating restart reconciliation as termination proof', async () => {
    const { root, project } = fixture();
    const boot = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const { instance } = boot.create({ projectPath: project });
    boot.start(instance.id);
    const path = join(root, '.folderforge', 'fleet', instance.id + '.yaml');
    const restarted = new FleetManager(root, {
      isAlive: () => true,
      cmdlineOf: () => `node /fake/main.js --project ${project} --config ${path}`,
    });
    expect(restarted.get(instance.id).pid).toBe(4001);
    await expect(restarted.stopForTrustedHostTransition(instance.id, { verifyInventory: true })).rejects.toThrow('FLEET_PROFILE_STOP_UNVERIFIED');
    expect(() => restarted.destroy(instance.id)).toThrow(/termination|stop/i);
    expect(existsSync(path)).toBe(true);
  });

  it('retains an unverifiable live PID across unrelated deletion and restart', async () => {
    const { root, project } = fixture();
    const boot = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const unknown = boot.create({ projectPath: project }).instance;
    const other = boot.create({ projectPath: root }).instance;
    boot.start(unknown.id);
    let alive = true;
    const killed: number[] = [];
    const options = { isAlive: () => alive, cmdlineOf: () => undefined, killPidTree: (pid: number) => killed.push(pid) };
    const restarted = new FleetManager(root, options);
    await expect(restarted.stopForTrustedHostTransition(unknown.id, { verifyInventory: true })).rejects.toThrow('FLEET_PROFILE_STOP_UNVERIFIED');
    expect(() => restarted.destroy(unknown.id)).toThrow(/termination/);
    expect(restarted.destroy(other.id)).toEqual({ destroyed: other.id });
    const again = new FleetManager(root, options);
    expect(again.get(unknown.id).pid).toBe(4001);
    expect(again.stop(unknown.id).pid).toBe(4001);
    expect(() => again.destroy(unknown.id)).toThrow(/termination/);
    expect(killed).toEqual([]);
    alive = false;
    const verified = new FleetManager(root, options);
    await verified.stopForTrustedHostTransition(unknown.id, { verifyInventory: true });
    expect(verified.destroy(unknown.id)).toEqual({ destroyed: unknown.id });
  });

  it('retains an active persisted Fleet with no observed PID after restart', async () => {
    const { root, project } = fixture();
    const boot = new FleetManager(root, { mainJs: HERE, spawn: () => ({ sessionId: 'unknown-session' }) });
    const { instance } = boot.create({ projectPath: project });
    boot.start(instance.id);
    const restarted = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]), isAlive: () => false });
    await expect(restarted.stopForTrustedHostTransition(instance.id, { verifyInventory: true })).rejects.toThrow('FLEET_PROFILE_STOP_UNVERIFIED');
    expect(restarted.stop(instance.id).lastError).toContain('FLEET_PROFILE_STOP_UNVERIFIED');
    expect(() => restarted.start(instance.id)).toThrow(/FLEET_PROFILE_STOP_UNVERIFIED/);
    expect(() => restarted.destroy(instance.id)).toThrow(/termination/);
  });

  it('does not let an empty stale manager erase a newer Fleet on shutdown', () => {
    const { root, project } = fixture();
    const stale = new FleetManager(root);
    const owner = new FleetManager(root);
    const { instance } = owner.create({ projectPath: project });
    stale.shutdownAll();
    expect(new FleetManager(root).list().map(record => record.id)).toEqual([instance.id]);
  });

  it('does not let a same-root child shutdown overwrite the parent deletion fence', async () => {
    const { root } = fixture();
    let alive = true;
    const parent = new FleetManager(root, {
      mainJs: HERE, spawn: stubSpawner([]), isAlive: () => alive,
      stopSession: () => {
        alive = false;
        child.shutdownAll();
      },
    });
    const { instance } = parent.create({ projectPath: root });
    parent.start(instance.id);
    // Child runtime on the exact same project has its own cached FleetManager.
    // Parent STOPPING is written after that child booted and before signaling it.
    const child = new FleetManager(root, { isAlive: () => alive, cmdlineOf: () => undefined });
    await parent.stopForTrustedHostTransition(instance.id, { verifyInventory: true });
    expect(parent.destroy(instance.id)).toEqual({ destroyed: instance.id });
    expect(new FleetManager(root).list()).toEqual([]);
  });

  it('retains concurrent persisted Fleet additions during a verified bulk stop', async () => {
    const { root, project } = fixture();
    let alive = true;
    const first = new FleetManager(root, {
      mainJs: HERE, spawn: stubSpawner([]), isAlive: () => alive,
      stopSession: () => undefined,
    });
    const { instance } = first.create({ projectPath: project });
    first.start(instance.id);
    const termination = first.stopForTrustedHostTransition(instance.id, { verifyInventory: true });
    const newerManager = new FleetManager(root, { isAlive: () => true });
    const newer = newerManager.create({ projectPath: root }).instance;
    alive = false;
    await expect(termination).rejects.toThrow(/STALE_WRITER/);
    expect(new FleetManager(root).list().map(record => record.id)).toContain(newer.id);
    expect(existsSync(join(root, '.folderforge', 'fleet', `${instance.id}.yaml`))).toBe(true);
  });

  it('rejects a stale deletion writer without clobbering a newer Fleet record', () => {
    const { root, project } = fixture();
    const first = new FleetManager(root);
    const { instance } = first.create({ projectPath: project });
    const second = new FleetManager(root);
    const newer = second.create({ projectPath: root }).instance;
    expect(() => first.destroy(instance.id)).toThrow('FLEET_INVENTORY_STALE_WRITER');
    expect(new FleetManager(root).list().map(record => record.id)).toEqual([instance.id, newer.id]);
    expect(existsSync(join(root, '.folderforge', 'fleet', `${instance.id}.yaml`))).toBe(true);
  });

  it('fails clearly when the runtime entrypoint is missing', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root, {
      mainJs: join(root, 'no-such-main.js'),
      spawn: stubSpawner([]),
    });
    const { instance } = fleet.create({ projectPath: project });
    expect(() => fleet.start(instance.id)).toThrow(/entrypoint/);
  });

  it('restarts an instance (stop + start cycle)', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner(calls),
      stopSession: (sessionId) => {
        calls.push(`stop ${sessionId}`);
      },
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.start(instance.id);
    const restarted = fleet.restart(instance.id);
    expect(restarted.state).toBe('running');
    expect(restarted.sessionId).toBe('proc_stub_2');
    expect(calls).toContain('stop proc_stub_1');
  });

  it('reports health from state, pid liveness, and endpoint probe', async () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      probe: async () => true,
      isAlive: () => true,
    });
    const { instance } = fleet.create({ projectPath: project });
    const down = await fleet.health(instance.id);
    expect(down.healthy).toBe(false);
    expect(down.endpointOk).toBe(false);
    fleet.start(instance.id);
    const up = await fleet.health(instance.id);
    expect(up).toMatchObject({
      id: instance.id,
      state: 'running',
      pidAlive: true,
      endpointOk: true,
      healthy: true,
    });
  });

  it('marks a crashed instance failed and auto-restarts only when enabled', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    const exitListeners = new Map<string, () => void>();
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner(calls),
      stopSession: () => undefined,
      onExit: (sessionId, listener) => {
        exitListeners.set(sessionId, listener);
        return () => {
          exitListeners.delete(sessionId);
        };
      },
      autoRestartCooldownMs: 0,
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.start(instance.id);

    // Crash without autoRestart -> failed, stays down.
    exitListeners.get('proc_stub_1')?.();
    expect(fleet.get(instance.id).state).toBe('failed');
    expect(calls.filter((call) => call.includes('--tools-preset'))).toHaveLength(1);

    // Enable auto-restart -> the next crash restarts exactly once.
    fleet.setAutoRestart(instance.id, true);
    fleet.start(instance.id);
    exitListeners.get('proc_stub_2')?.();
    const after = fleet.get(instance.id);
    expect(after.state).toBe('running');
    expect(after.sessionId).toBe('proc_stub_3');
  });

  it('rate-limits auto-restart within the cooldown window', () => {
    const { root, project } = fixture();
    const exitListeners = new Map<string, () => void>();
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      stopSession: () => undefined,
      onExit: (sessionId, listener) => {
        exitListeners.set(sessionId, listener);
        return () => {
          exitListeners.delete(sessionId);
        };
      },
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.setAutoRestart(instance.id, true);
    fleet.start(instance.id); // proc_stub_1
    exitListeners.get('proc_stub_1')?.(); // crash -> auto-restart -> proc_stub_2
    expect(fleet.get(instance.id).state).toBe('running');
    exitListeners.get('proc_stub_2')?.(); // second crash inside cooldown -> stays failed
    expect(fleet.get(instance.id).state).toBe('failed');
  });

  it('supports loopback no-auth instances without persisting a credential', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root);
    const created = fleet.create({ projectPath: project, authMode: 'none' });
    expect(created.token).toBe('');
    expect(created.apiKey).toBeUndefined();
    expect(created.instance.authMode).toBe('none');
    expect(created.instance.tokenSha256).toBeUndefined();

    const state = readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8');
    expect(state).toContain('"authMode": "none"');
    const config = readFileSync(join(root, '.folderforge', 'fleet', `${created.instance.id}.yaml`), 'utf8');
    expect(config).toContain('mode: "none"');
    expect(config).not.toContain('requireAuth: true');
    expect(config).not.toContain('token:');
  });

  it('supports API-key auth with generated or operator-supplied credentials and hash-only Fleet state', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root);
    const created = fleet.create({ projectPath: project, authMode: 'api-key', apiKey: 'operator-key-123' });
    expect(created.apiKey).toBe('operator-key-123');
    expect(created.instance.authMode).toBe('api-key');
    expect(created.instance.tokenSha256).toMatch(/^[0-9a-f]{64}$/);

    const state = readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8');
    expect(state).not.toContain('operator-key-123');
    const config = readFileSync(join(root, '.folderforge', 'fleet', `${created.instance.id}.yaml`), 'utf8');
    expect(config).toContain('apiKeys:');
    expect(config).toContain('operator-key-123');
    expect(config).toContain('mode: "token"');

    const rotated = fleet.rotateCredential(created.instance.id);
    expect(rotated.kind).toBe('api-key');
    expect(rotated.credential).toMatch(/^ffk_/);
    expect(rotated.credential).not.toBe('operator-key-123');
  });

  it('supports OAuth auth metadata and validates required resource-server fields', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root);
    expect(() => fleet.create({ projectPath: project, authMode: 'oauth' })).toThrow(/oauth configuration/i);

    const created = fleet.create({
      projectPath: project,
      authMode: 'oauth',
      oauth: {
        resource: 'https://mcp.example.com/',
        issuer: 'https://tenant.example.com/',
        scopes: ['folderforge:read', 'folderforge:write'],
        readScope: 'folderforge:read',
        writeScope: 'folderforge:write',
        clientRegistration: 'dcr',
      },
    });
    expect(created.instance.authMode).toBe('oauth');
    expect(created.instance.oauth?.resource).toBe('https://mcp.example.com');
    expect(created.instance.tokenSha256).toBeUndefined();
    const config = readFileSync(join(root, '.folderforge', 'fleet', `${created.instance.id}.yaml`), 'utf8');
    expect(config).toContain('mode: "oauth"');
    expect(config).toContain('resource: "https://mcp.example.com"');
    expect(config).toContain('issuer: "https://tenant.example.com"');
    expect(config).toContain('clientRegistration: "dcr"');
  });

  it('changes auth mode and returns static credentials exactly on the issuing call', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const created = fleet.create({ projectPath: project, authMode: 'none' });
    const tokenResult = fleet.setAuth(created.instance.id, { mode: 'token' });
    expect(tokenResult.token).toBeTruthy();
    expect(tokenResult.instance.authMode).toBe('token');
    expect(tokenResult.restartRequired).toBe(false);

    fleet.start(created.instance.id);
    const apiResult = fleet.setAuth(created.instance.id, { mode: 'api-key' });
    expect(apiResult.apiKey).toMatch(/^ffk_/);
    expect(apiResult.restartRequired).toBe(true);
    expect(fleet.get(created.instance.id).authMode).toBe('api-key');
  });

  it('starts OpenAI Secure MCP Tunnel with an environment reference and never puts the API-key value in state or argv', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    let alive = true;
    const previous = process.env.FOLDERFORGE_TEST_CONTROL_KEY;
    process.env.FOLDERFORGE_TEST_CONTROL_KEY = 'super-secret-control-plane-value';
    try {
      const fleet = new FleetManager(root, {
        mainJs: HERE,
        spawn: stubSpawner(calls),
        // The fake PID must not probe a potentially unrelated real host PID.
        isAlive: (pid) => pid === 4001 && alive,
        stopSession: (sessionId) => {
          calls.push(`stop ${sessionId}`);
          if (sessionId === 'proc_stub_1') alive = false;
        },
      });
      const { instance } = fleet.create({ projectPath: project });
      const started = fleet.startOpenAiTunnel(instance.id, {
        tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
        apiKeyEnv: 'FOLDERFORGE_TEST_CONTROL_KEY',
        oauth: false,
      });
      expect(started.openAiTunnel?.state).toBe('running');
      expect(started.openAiTunnel?.pid).toBe(4001);
      expect(started.openAiTunnel?.apiKeyEnv).toBe('FOLDERFORGE_TEST_CONTROL_KEY');
      expect(calls[0]).toContain('connect chatgpt --openai-tunnel');
      expect(calls[0]).toContain('--api-key-env');
      expect(calls[0]).toContain('FOLDERFORGE_TEST_CONTROL_KEY');
      expect(calls[0]).not.toContain('super-secret-control-plane-value');

      const state = readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8');
      expect(state).not.toContain('super-secret-control-plane-value');
      expect(state).toContain('FOLDERFORGE_TEST_CONTROL_KEY');
      const stopped = fleet.stopOpenAiTunnel(instance.id);
      expect(stopped.openAiTunnel?.state).toBe('stopped');
      expect(calls).toContain('stop proc_stub_1');
      expect(alive).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.FOLDERFORGE_TEST_CONTROL_KEY;
      else process.env.FOLDERFORGE_TEST_CONTROL_KEY = previous;
    }
  });

  it('persists the OpenAI tunnel stop fence before signaling and retains a live supervisor until PID absence', async () => {
    const { root, project } = fixture();
    const statePath = join(root, '.folderforge', 'fleet.json');
    const stopped: string[] = [];
    let alive = true;
    const observedStates: string[] = [];
    const startInput = { tunnelId: 'tunnel_' + '1'.repeat(32), apiKey: 'fixture-key' };
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      isAlive: () => alive,
      stopSession: (sessionId) => {
        stopped.push(sessionId);
        observedStates.push(JSON.parse(readFileSync(statePath, 'utf8')).instances[0].openAiTunnel.state);
        throw new Error('supervisor stop failed');
      },
    });
    const { instance } = fleet.create({ projectPath: project });
    const active = fleet.startOpenAiTunnel(instance.id, startInput).openAiTunnel!;
    const uncertain = fleet.stopOpenAiTunnel(instance.id).openAiTunnel!;
    expect(observedStates).toEqual(['stopping']);
    expect(uncertain).toMatchObject({
      state: 'stopping', pid: active.pid, sessionId: active.sessionId, leaseId: active.leaseId,
    });
    expect(JSON.parse(readFileSync(statePath, 'utf8')).instances[0].openAiTunnel).toMatchObject({
      state: 'stopping', pid: active.pid, sessionId: active.sessionId, leaseId: active.leaseId,
    });
    expect(() => fleet.start(instance.id)).toThrow(/OpenAI tunnel/i);
    expect(() => fleet.startOpenAiTunnel(instance.id, startInput)).toThrow(/OpenAI tunnel/i);
    expect(() => fleet.destroy(instance.id)).toThrow(/OpenAI tunnel|termination/i);
    expect(() => fleet.setToolsPreset(instance.id, 'full')).toThrow('OPENAI_TUNNEL_STOP_UNVERIFIED');
    expect(() => fleet.setPolicyMode(instance.id, 'safe')).toThrow('OPENAI_TUNNEL_STOP_UNVERIFIED');
    expect(() => fleet.rotateCredential(instance.id)).toThrow('OPENAI_TUNNEL_STOP_UNVERIFIED');
    await expect(fleet.stopForTrustedHostTransition(instance.id)).rejects.toThrow('OPENAI_TUNNEL_TRANSITION_UNSUPPORTED');

    // A later retry may converge only when the recorded supervisor PID is absent.
    alive = false;
    expect(fleet.stopOpenAiTunnel(instance.id).openAiTunnel).toMatchObject({ state: 'stopped' });
    const settled = fleet.get(instance.id).openAiTunnel!;
    expect(settled.pid).toBeUndefined();
    expect(settled.sessionId).toBeUndefined();
    expect(settled.leaseId).toBeUndefined();
    expect(stopped).toEqual([active.sessionId, active.sessionId]);
    expect(new FleetManager(root).get(instance.id).openAiTunnel?.state).toBe('stopped');
    expect(fleet.start(instance.id).state).toBe('running');
  });

  it('retains a missing-PID OpenAI stop fence across restart and refuses further starts', () => {
    const { root, project } = fixture();
    const startInput = { tunnelId: 'tunnel_' + '2'.repeat(32), apiKey: 'fixture-key' };
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: () => ({ sessionId: 'no-pid', pid: undefined }),
      stopSession: () => undefined,
      allowTrustedHostExecution: true,
    });
    const { instance } = fleet.create({ projectPath: project });
    const active = fleet.startOpenAiTunnel(instance.id, startInput).openAiTunnel!;
    expect(active.leaseId).toBeTruthy();
    expect(fleet.stopOpenAiTunnel(instance.id).openAiTunnel).toMatchObject({
      state: 'stopping', sessionId: 'no-pid', leaseId: active.leaseId,
    });
    const rebooted = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const retained = rebooted.get(instance.id).openAiTunnel!;
    expect(retained.state).toBe('stopping');
    expect(retained.sessionId).toBeUndefined(); // a previous control plane handle is not actionable
    expect(retained.leaseId).toBe(active.leaseId);
    expect(rebooted.reconcileRevokedTrustedHosts()).toContain(instance.id);
    expect(rebooted.get(instance.id).openAiTunnel?.state).toBe('stopping');
    expect(rebooted.stopOpenAiTunnel(instance.id).openAiTunnel?.state).toBe('stopping');
    expect(() => rebooted.start(instance.id)).toThrow(/OpenAI tunnel/i);
    expect(() => rebooted.startOpenAiTunnel(instance.id, startInput)).toThrow(/OpenAI tunnel/i);
    expect(() => rebooted.destroy(instance.id)).toThrow(/OpenAI tunnel|termination/i);
  });

  it('does not forget an unverifiable live OpenAI tunnel supervisor after a control-plane restart', () => {
    const { root, project } = fixture();
    const startInput = { tunnelId: 'tunnel_' + '3'.repeat(32), apiKey: 'fixture-key' };
    const boot = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const { instance } = boot.create({ projectPath: project });
    const active = boot.startOpenAiTunnel(instance.id, startInput).openAiTunnel!;
    const signals: number[] = [];
    let alive = true;
    const rebooted = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      isAlive: () => alive,
      cmdlineOf: () => undefined,
      killPidTree: (pid) => { signals.push(pid); },
    });
    expect(rebooted.get(instance.id).openAiTunnel).toMatchObject({
      state: 'stopping', pid: active.pid, leaseId: active.leaseId,
    });
    expect(rebooted.stopOpenAiTunnel(instance.id).openAiTunnel).toMatchObject({
      state: 'stopping', pid: active.pid, leaseId: active.leaseId,
    });
    expect(signals).toEqual([]);
    expect(() => rebooted.start(instance.id)).toThrow(/OpenAI tunnel/i);
    expect(() => rebooted.startOpenAiTunnel(instance.id, startInput)).toThrow(/OpenAI tunnel/i);
    alive = false;
    expect(rebooted.stopOpenAiTunnel(instance.id).openAiTunnel?.state).toBe('stopped');
  });

  it('refuses a stale OpenAI tunnel stop before signaling a managed session', () => {
    const { root, project } = fixture();
    const stopped: string[] = [];
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      stopSession: (sessionId) => stopped.push(sessionId),
      isAlive: () => true,
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.startOpenAiTunnel(instance.id, {
      tunnelId: 'tunnel_' + '4'.repeat(32), apiKey: 'fixture-key',
    });
    const other = new FleetManager(root, { isAlive: () => true, cmdlineOf: () => undefined });
    const newProject = join(root, 'project-b');
    mkdirSync(newProject);
    other.create({ projectPath: newProject });
    const statePath = join(root, '.folderforge', 'fleet.json');
    const newerState = readFileSync(statePath, 'utf8');
    expect(() => fleet.stopOpenAiTunnel(instance.id)).toThrow('FLEET_INVENTORY_STALE_WRITER');
    expect(stopped).toEqual([]);
    expect(readFileSync(statePath, 'utf8')).toBe(newerState);
  });

  it('refuses to overwrite a supervisor whose exit subscription failed after spawning', () => {
    const { root, project } = fixture();
    const startInput = { tunnelId: 'tunnel_' + '5'.repeat(32), apiKey: 'fixture-key' };
    let launches = 0;
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: () => ({ sessionId: 'session-' + (++launches), pid: undefined }),
      onExit: () => { throw new Error('exit subscription failed'); },
      stopSession: () => undefined,
    });
    const { instance } = fleet.create({ projectPath: project });
    expect(() => fleet.startOpenAiTunnel(instance.id, startInput)).toThrow('exit subscription failed');
    const unverified = fleet.get(instance.id).openAiTunnel!;
    expect(unverified.sessionId).toBe('session-1');
    expect(() => fleet.setToolsPreset(instance.id, 'full')).toThrow('OPENAI_TUNNEL_STOP_UNVERIFIED');
    expect(() => fleet.rotateCredential(instance.id)).toThrow('OPENAI_TUNNEL_STOP_UNVERIFIED');
    expect(() => fleet.startOpenAiTunnel(instance.id, startInput)).toThrow(/termination is unverified/i);
    expect(launches).toBe(1);
    expect(fleet.get(instance.id).openAiTunnel?.leaseId).toBe(unverified.leaseId);
  });

  it('settles an asynchronous OpenAI stop only after the current lease exit and observed PID absence', () => {
    const { root, project } = fixture();
    let alive = true;
    const exitListeners = new Map<string, () => void>();
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      isAlive: () => alive,
      stopSession: () => undefined,
      onExit: (sessionId, listener) => {
        exitListeners.set(sessionId, listener);
        return () => { exitListeners.delete(sessionId); };
      },
    });
    const { instance } = fleet.create({ projectPath: project });
    const startInput = { tunnelId: 'tunnel_' + '6'.repeat(32), apiKey: 'fixture-key' };
    fleet.startOpenAiTunnel(instance.id, startInput);
    expect(fleet.stopOpenAiTunnel(instance.id).openAiTunnel?.state).toBe('stopping');
    const oldExit = exitListeners.get('proc_stub_1')!;
    oldExit();
    expect(fleet.get(instance.id).openAiTunnel?.state).toBe('stopping');
    alive = false;
    oldExit();
    expect(fleet.get(instance.id).openAiTunnel?.state).toBe('stopped');
    expect(fleet.get(instance.id).openAiTunnel?.pid).toBeUndefined();

    // A late callback cannot alter a new lease.
    alive = true;
    const next = fleet.startOpenAiTunnel(instance.id, startInput).openAiTunnel!;
    oldExit();
    expect(fleet.get(instance.id).openAiTunnel).toMatchObject({
      state: 'running', leaseId: next.leaseId, sessionId: next.sessionId, pid: next.pid,
    });
  });

  it('retains the exact in-memory OpenAI stop fence if asynchronous settlement persistence fails', () => {
    const { root, project } = fixture();
    const statePath = join(root, '.folderforge', 'fleet.json');
    let alive = true;
    let notifyExit: (() => void) | undefined;
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      isAlive: () => alive,
      stopSession: () => undefined,
      onExit: (_sessionId, listener) => {
        notifyExit = listener;
        return () => undefined;
      },
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.startOpenAiTunnel(instance.id, {
      tunnelId: 'tunnel_' + '8'.repeat(32), apiKey: 'fixture-key',
    });
    fleet.stopOpenAiTunnel(instance.id);
    const pending = fleet.get(instance.id);
    const pendingDisk = readFileSync(statePath, 'utf8');
    // Inject only the final state write failure; use actual persisted inventory,
    // owner lock, stop fence and retry path for all other operations.
    const fault = vi.spyOn(fleet as unknown as { persistLocked(): void }, 'persistLocked')
      .mockImplementationOnce(() => { throw new Error('simulated disk write failure'); });
    try {
      alive = false;
      notifyExit!();
      expect(fleet.get(instance.id)).toEqual(pending);
      expect(readFileSync(statePath, 'utf8')).toBe(pendingDisk);
      // A different inventory write must not erase the retained stop fence.
      fleet.setAutoRestart(instance.id, true);
      expect(new FleetManager(root, { isAlive: () => true }).get(instance.id).openAiTunnel)
        .toMatchObject({ state: 'stopping', pid: pending.openAiTunnel?.pid, leaseId: pending.openAiTunnel?.leaseId });
      expect(fleet.stopOpenAiTunnel(instance.id).openAiTunnel?.state).toBe('stopped');
    } finally {
      fault.mockRestore();
    }
  });

  it('shutdownAll persists the OpenAI STOPPING fence before reaping a verified orphan supervisor', () => {
    const { root, project } = fixture();
    const statePath = join(root, '.folderforge', 'fleet.json');
    const startInput = { tunnelId: 'tunnel_' + '7'.repeat(32), apiKey: 'fixture-key' };
    const boot = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const { instance } = boot.create({ projectPath: project });
    const active = boot.startOpenAiTunnel(instance.id, startInput).openAiTunnel!;
    let alive = true;
    const statesAtSignal: string[] = [];
    const rebooted = new FleetManager(root, {
      isAlive: () => alive,
      cmdlineOf: () => `node --openai-tunnel --tunnel-id ${startInput.tunnelId} --project ${project}`,
      killPidTree: (pid) => {
        expect(pid).toBe(active.pid);
        statesAtSignal.push(JSON.parse(readFileSync(statePath, 'utf8')).instances[0].openAiTunnel.state);
        alive = false;
      },
      reapGraceMs: 5,
    });
    rebooted.shutdownAll();
    expect(statesAtSignal).toEqual(['stopping']);
    expect(rebooted.get(instance.id).openAiTunnel?.state).toBe('stopped');
  });

  it('fails closed when an OpenAI tunnel API-key environment reference is missing', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const { instance } = fleet.create({ projectPath: project });
    delete process.env.FOLDERFORGE_DEFINITELY_MISSING_KEY;
    expect(() =>
      fleet.startOpenAiTunnel(instance.id, {
        tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
        apiKeyEnv: 'FOLDERFORGE_DEFINITELY_MISSING_KEY',
      }),
    ).toThrow(/not set in the Mission Control process/);
  });

  it('rejects a malformed replacement without spawning or replacing the saved credential', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    const fleet = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner(calls), stopSession: () => undefined, isAlive: () => false });
    const { instance } = fleet.create({ projectPath: project });
    const options = { tunnelId: 'tunnel_0123456789abcdef0123456789abcdef', apiKeyEnv: 'FF_TEST_ABSENT_RUNTIME_KEY' };
    fleet.startOpenAiTunnel(instance.id, { ...options, apiKey: 'fixture-runtime-key' });
    fleet.stopOpenAiTunnel(instance.id);
    const statePath = join(root, '.folderforge', 'fleet.json');
    const keyPath = join(root, '.folderforge', 'fleet', `${instance.id}.openai-key`);
    const oldState = readFileSync(statePath);
    const oldKey = readFileSync(keyPath);
    const inode = statSync(keyPath).ino;
    expect(() => fleet.startOpenAiTunnel(instance.id, { ...options, apiKey: 'invalid.key' }))
      .toThrow(/OPENAI_RUNTIME_KEY_MALFORMED/);
    vi.stubEnv(options.apiKeyEnv, 'valid-env-fixture');
    try {
      expect(() => fleet.startOpenAiTunnel(instance.id, { ...options, apiKey: 'invalid.replacement' }))
        .toThrow(/OPENAI_RUNTIME_KEY_MALFORMED/);
      vi.stubEnv(options.apiKeyEnv, 'invalid environment fixture');
      expect(() => fleet.startOpenAiTunnel(instance.id, options)).toThrow(/OPENAI_RUNTIME_KEY_MALFORMED/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readFileSync(statePath)).toEqual(oldState);
    expect(readFileSync(keyPath)).toEqual(oldKey);
    expect(statSync(keyPath).ino).toBe(inode);
    expect(calls).toHaveLength(1);
    expect(fleet.get(instance.id).openAiTunnel?.apiKey).toBe('fixture-runtime-key');
  });


  it('normalizes a legacy saved key and atomically replaces the stale key file', () => {
    if (process.platform === 'win32') return;
    const { root, project } = fixture();
    const fleet = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]), stopSession: () => undefined, isAlive: () => false });
    const { instance } = fleet.create({ projectPath: project });
    const options = { tunnelId: 'tunnel_0123456789abcdef0123456789abcdef', apiKeyEnv: 'FF_TEST_ABSENT_RUNTIME_KEY' };
    fleet.startOpenAiTunnel(instance.id, { ...options, apiKey: 'fixture-runtime-key' });
    fleet.stopOpenAiTunnel(instance.id);
    const keyPath = join(root, '.folderforge', 'fleet', `${instance.id}.openai-key`);
    const oldLink = join(root, 'old-key-inode');
    writeFileSync(keyPath, 'stale-invalid.key');
    linkSync(keyPath, oldLink);
    const statePath = join(root, '.folderforge', 'fleet.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { instances: Array<{ openAiTunnel: { apiKey: string } }> };
    state.instances[0]!.openAiTunnel.apiKey = 'fixture-runtime-key\n';
    writeFileSync(statePath, JSON.stringify(state));
    const reloaded = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    reloaded.startOpenAiTunnel(instance.id, options);
    expect(readFileSync(keyPath, 'utf8')).toBe('fixture-runtime-key');
    expect(readFileSync(oldLink, 'utf8')).toBe('stale-invalid.key');
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('keeps the inventory and symlink target intact on key-file preparation failure', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    const fleet = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner(calls) });
    const { instance } = fleet.create({ projectPath: project });
    const statePath = join(root, '.folderforge', 'fleet.json');
    const before = readFileSync(statePath);
    const target = join(root, 'untouched');
    const keyFile = join(root, '.folderforge', 'fleet', `${instance.id}.openai-key`);
    writeFileSync(target, 'prior fixture data');
    symlinkSync(target, keyFile);
    expect(() => fleet.startOpenAiTunnel(instance.id, {
      tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
      apiKeyEnv: 'FF_MISSING_FIXTURE_ENV',
      apiKey: 'new-fixture-key',
    })).toThrow(/non-regular/);
    expect(readFileSync(statePath)).toEqual(before);
    expect(fleet.get(instance.id).openAiTunnel).toBeUndefined();
    expect(readFileSync(target, 'utf8')).toBe('prior fixture data');
    expect(lstatSync(keyFile).isSymbolicLink()).toBe(true);
    expect(calls).toEqual([]);
  });

  it.each(['state', 'key'] as const)('preserves the old credential if pre-spawn %s publication fails', failure => {
    const { root, project } = fixture();
    const calls: string[] = [];
    const fleet = new FleetManager(root, {
      mainJs: HERE, spawn: stubSpawner(calls), stopSession: () => undefined, isAlive: () => false,
    });
    const { instance } = fleet.create({ projectPath: project });
    const options = { tunnelId: 'tunnel_0123456789abcdef0123456789abcdef', apiKeyEnv: 'FF_FIXTURE_PUBLICATION' };
    fleet.startOpenAiTunnel(instance.id, { ...options, apiKey: 'old-fixture-key' });
    fleet.stopOpenAiTunnel(instance.id);
    const saved = fleet.get(instance.id);
    const statePath = join(root, '.folderforge', 'fleet.json');
    const previous = readFileSync(statePath);
    const directory = join(root, '.folderforge', 'fleet');
    const file = join(directory, `${instance.id}.openai-key`);
    const inode = statSync(file).ino;
    const entries = readdirSync(directory);
    const target = fleet as unknown as { persistLocked(): void };
    const persist = target.persistLocked.bind(target);
    const fault = vi.spyOn(target, 'persistLocked').mockImplementationOnce(() => {
      if (failure === 'state') throw new Error('injected pre-spawn inventory failure');
      persist();
      const staged = readdirSync(directory).find(name => name.startsWith(`${instance.id}.openai-key.`));
      if (staged) unlinkSync(join(directory, staged));
    });
    try {
      expect(() => fleet.startOpenAiTunnel(instance.id, { ...options, apiKey: 'new-fixture-key' })).toThrow();
      expect(readFileSync(file, 'utf8')).toBe('old-fixture-key');
      expect(statSync(file).ino).toBe(inode);
      expect(fleet.get(instance.id)).toEqual(saved);
      expect(readFileSync(statePath)).toEqual(previous);
      expect(readdirSync(directory)).toEqual(entries);
      expect(calls).toHaveLength(1);
    } finally {
      fault.mockRestore();
    }
    expect(fleet.startOpenAiTunnel(instance.id, options).openAiTunnel?.state).toBe('running');
  });

  it('delivers an operator-pasted key through a 0600 key file when the env var is unset', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    let alive = true;
    const envs: Array<Record<string, string> | undefined> = [];
    delete process.env.FOLDERFORGE_PASTED_KEY_SLOT;
    try {
      const fleet = new FleetManager(root, {
        mainJs: HERE,
        spawn: (command, _cwd, env) => {
          calls.push(command);
          envs.push(env);
          return { sessionId: `proc_stub_${calls.length}`, pid: 4242 };
        },
        isAlive: (pid) => pid === 4242 && alive,
        stopSession: (sessionId) => {
          calls.push(`stop ${sessionId}`);
          if (sessionId === 'proc_stub_1') alive = false;
        },
      });
      const { instance } = fleet.create({ projectPath: project });
      const started = fleet.startOpenAiTunnel(instance.id, {
        tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
        apiKeyEnv: 'FOLDERFORGE_PASTED_KEY_SLOT',
        apiKey: 'sk-pasted-secret',
        oauth: false,
      });
      expect(started.openAiTunnel?.state).toBe('running');
      expect(started.openAiTunnel?.pid).toBe(4242);
      // The key rides a per-instance 0600 key file (--api-key-file) — never
      // the command string, never the child env.
      expect(calls[0]).toContain('--api-key-file');
      expect(calls[0]).not.toContain('--api-key-env');
      expect(calls[0]).not.toContain('sk-pasted-secret');
      expect(envs[0]).not.toMatchObject({ FOLDERFORGE_PASTED_KEY_SLOT: 'sk-pasted-secret' });
      expect(envs[0]?.FOLDERFORGE_LEASE_ID).toMatch(/^lse_/);
      const keyPath = join(root, '.folderforge', 'fleet', `${instance.id}.openai-key`);
      expect(readFileSync(keyPath, 'utf8')).toBe('sk-pasted-secret');
      if (process.platform !== 'win32') {
        expect(statSync(keyPath).mode & 0o777).toBe(0o600);
      }
      expect(started.openAiTunnel?.apiKeyFile).toBe(keyPath);
      // ...and it persists in the 0600 fleet state so a later restart needs no re-paste.
      const state = readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8');
      expect(state).toContain('sk-pasted-secret');
      const stopped = fleet.stopOpenAiTunnel(instance.id);
      expect(stopped.openAiTunnel?.state).toBe('stopped');
      expect(calls).toContain('stop proc_stub_1');
      expect(alive).toBe(false);
    } finally {
      delete process.env.FOLDERFORGE_PASTED_KEY_SLOT;
    }
  });

  it('emits a supervisor command the tunnel CLI can parse (fleet argv ↔ parser contract)', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    const previous = process.env.FOLDERFORGE_TEST_CONTROL_KEY;
    process.env.FOLDERFORGE_TEST_CONTROL_KEY = 'sk-contract-secret';
    try {
      const fleet = new FleetManager(root, {
        mainJs: HERE,
        spawn: stubSpawner(calls),
        stopSession: () => undefined,
      });
      const { instance } = fleet.create({ projectPath: project });
      fleet.setPolicyMode(instance.id, 'danger');
      fleet.setAllowCriticalInDanger(instance.id, true);
      fleet.startOpenAiTunnel(instance.id, {
        tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
        apiKeyEnv: 'FOLDERFORGE_TEST_CONTROL_KEY',
        oauth: false,
      });
      expect(calls[0]).not.toContain('--dangerously-allow-critical');
      // The emitted command is "<node>" "<mainJs>" connect chatgpt --openai-tunnel …
      // Tokenize honoring the JSON quoting fleet-manager applies to values
      // (project paths may contain spaces), then hand the CLI argv to the
      // supervisor parser — drift here used to kill the supervisor at parse
      // (proposal 021, user-reported failure on flt_8aa5f0dd).
      // stubSpawner appends " @ <cwd>" to the captured command — strip it.
      const commandOnly = calls[0].slice(0, calls[0].lastIndexOf(` @ ${project}`));
      const tokens = (commandOnly.match(/"(?:[^"\\]|\\.)*"|\S+/g) ?? []).map((token) =>
        token.startsWith('"') ? (JSON.parse(token) as string) : token,
      );
      const argv = tokens
        .slice(tokens.indexOf('connect'))
        .filter((token) => token !== 'chatgpt');
      const parsed = parseOpenAiTunnelArgs(argv, project);
      expect(parsed.allowCriticalInDanger).toBeUndefined();
      expect(parsed.policyMode).toBe('danger');
      expect(parsed.projectRoot).toBe(project);
    } finally {
      if (previous === undefined) delete process.env.FOLDERFORGE_TEST_CONTROL_KEY;
      else process.env.FOLDERFORGE_TEST_CONTROL_KEY = previous;
    }
  });

  it('uses a snapshot only for tunnel sessions and keeps ordinary process reads cursor-based', () => {
    const { root, project } = fixture();
    let output = 'first profile line';
    let exit: (() => void) | undefined;
    const peekTunnelSession = vi.fn(() => 'first tunnel line');
    const fleet = new FleetManager(root, {
      mainJs: HERE, spawn: stubSpawner([]), peekTunnelSession,
      readSession: () => { const unread = output; output = ''; return unread; },
      onExit: (_id, listener) => { exit = listener; return () => undefined; },
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.start(instance.id);
    expect(fleet.logs(instance.id)).toBe('first profile line');
    expect(fleet.logs(instance.id)).toBe('');
    output = '✗ private profile output';
    exit?.();
    expect(fleet.get(instance.id).lastError).toBe('Process exited unexpectedly.');
    expect(peekTunnelSession).not.toHaveBeenCalled();
    fleet.startOpenAiTunnel(instance.id, {
      tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
      apiKey: 'fixture-runtime-key',
    });
    expect(fleet.openAiTunnelLogs(instance.id)).toBe('first tunnel line');
    expect(fleet.openAiTunnelLogs(instance.id)).toBe('first tunnel line');
  });

  it('retains a fixed crash diagnosis even when the session reader is consumptive', () => {
    const { root, project } = fixture();
    let exit: (() => void) | undefined;
    let output = '';
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      readSession: () => { const value = output; output = ''; return value; },
      onExit: (_id, listener) => { exit = listener; return () => undefined; },
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.startOpenAiTunnel(instance.id, {
      tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
      apiKeyEnv: 'FF_TEST_ABSENT_RUNTIME_KEY',
      apiKey: 'fixture-runtime-key',
    });
    output = 'configure tunnel-client: control plane API key is malformed\nfixture-runtime-key\n✗ tunnel-client exited before readiness (exit 1)\n';
    exit?.();
    expect(fleet.get(instance.id).openAiTunnel?.lastError).toContain('control plane API key is malformed');
    expect(fleet.openAiTunnelLogs(instance.id)).toContain('control plane API key is malformed');
    expect(fleet.openAiTunnelLogs(instance.id)).not.toContain('fixture-runtime-key');
    expect(publicFleetInstance(fleet.get(instance.id)).openAiTunnel).not.toHaveProperty('lastOutput');
    expect(new FleetManager(root).openAiTunnelLogs(instance.id)).toContain('control plane API key is malformed');
  });

  it('excludes retained output from public get and list records for an environment-only tunnel', () => {
    const { root, project } = fixture();
    let exit: (() => void) | undefined;
    const fleet = new FleetManager(root, {
      mainJs: HERE, spawn: stubSpawner([]),
      readSession: () => '✗ unknown-sensitive-output\n{"nested":{"password":"unrecognized-value"}}\nfixture-old-credential',
      onExit: (_id, listener) => { exit = listener; return () => undefined; },
    });
    const { instance } = fleet.create({ projectPath: project });
    vi.stubEnv('FF_TEST_ENV_ONLY_TUNNEL_KEY', 'fixture-old-credential');
    try {
      fleet.startOpenAiTunnel(instance.id, {
        tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
        apiKeyEnv: 'FF_TEST_ENV_ONLY_TUNNEL_KEY',
      });
      vi.stubEnv('FF_TEST_ENV_ONLY_TUNNEL_KEY', 'rotated-fixture-value');
      exit?.();
      const generic = 'OpenAI tunnel supervisor exited unexpectedly.';
      expect(fleet.openAiTunnelLogs(instance.id)).toBe(generic);
      expect(publicFleetInstance(fleet.get(instance.id)).openAiTunnel?.lastError).toBe(generic);
      const persisted = readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8');
      for (const secret of ['unknown-sensitive-output', 'unrecognized-value', 'fixture-old-credential']) {
        expect(persisted).not.toContain(secret);
      }
      expect(new FleetManager(root).openAiTunnelLogs(instance.id)).toBe(generic);
      expect(publicFleetInstance(fleet.get(instance.id)).openAiTunnel).not.toHaveProperty('lastOutput');
      expect(fleet.list().map(publicFleetInstance)[0]?.openAiTunnel).not.toHaveProperty('lastOutput');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('publicFleetInstance strips the pasted key while the record keeps it', () => {
    const { root, project } = fixture();
    delete process.env.FOLDERFORGE_PASTED_KEY_SLOT;
    const fleet = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const { instance } = fleet.create({ projectPath: project });
    const started = fleet.startOpenAiTunnel(instance.id, {
      tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
      apiKeyEnv: 'FOLDERFORGE_PASTED_KEY_SLOT',
      apiKey: 'sk-pasted-secret',
      oauth: false,
    });
    // The internal record keeps the key (for restart + key-file delivery)…
    expect(started.openAiTunnel?.apiKey).toBe('sk-pasted-secret');
    expect(started.openAiTunnel?.apiKeyFile).toBe(
      join(root, '.folderforge', 'fleet', `${instance.id}.openai-key`),
    );
    // …while every API surface sees a stripped copy.
    const pub = publicFleetInstance(started);
    expect(JSON.stringify(pub)).not.toContain('sk-pasted-secret');
    expect(JSON.stringify(pub)).not.toContain('.openai-key');
    expect(pub.openAiTunnel?.apiKeyFile).toBeUndefined();
    expect(pub.openAiTunnel?.tunnelId).toBe('tunnel_0123456789abcdef0123456789abcdef');
  });

  it('lets an exported env var win over the stored key, writing no key file', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    const envs: Array<Record<string, string> | undefined> = [];
    const previous = process.env.FOLDERFORGE_TEST_CONTROL_KEY;
    process.env.FOLDERFORGE_TEST_CONTROL_KEY = 'sk-exported-secret';
    try {
      const fleet = new FleetManager(root, {
        mainJs: HERE,
        spawn: (command, _cwd, env) => {
          calls.push(command);
          envs.push(env);
          return { sessionId: `proc_stub_${calls.length}`, pid: 4242 };
        },
        stopSession: () => undefined,
      });
      const { instance } = fleet.create({ projectPath: project });
      const started = fleet.startOpenAiTunnel(instance.id, {
        tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
        apiKeyEnv: 'FOLDERFORGE_TEST_CONTROL_KEY',
        apiKey: 'sk-pasted-secret',
        oauth: false,
      });
      expect(started.openAiTunnel?.state).toBe('running');
      // Exported env var wins: env-ref argv, no key file, no env injection.
      expect(calls[0]).toContain('--api-key-env');
      expect(calls[0]).toContain('FOLDERFORGE_TEST_CONTROL_KEY');
      expect(calls[0]).not.toContain('--api-key-file');
      expect(envs[0]).not.toMatchObject({ FOLDERFORGE_TEST_CONTROL_KEY: 'sk-pasted-secret' });
      expect(existsSync(join(root, '.folderforge', 'fleet', `${instance.id}.openai-key`))).toBe(
        false,
      );
      expect(started.openAiTunnel?.apiKeyFile).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.FOLDERFORGE_TEST_CONTROL_KEY;
      else process.env.FOLDERFORGE_TEST_CONTROL_KEY = previous;
    }
  });

  it('surfaces the OpenAI tunnel supervisor fatal reason (pino JSON and ✗ lines)', () => {
    const { root, project } = fixture();
    const exitListeners = new Map<string, () => void>();
    let output = '';
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      stopSession: () => undefined,
      readSession: () => output,
      onExit: (sessionId, listener) => {
        exitListeners.set(sessionId, listener);
        return () => {
          exitListeners.delete(sessionId);
        };
      },
    });
    const { instance } = fleet.create({ projectPath: project });
    delete process.env.FOLDERFORGE_PASTED_KEY_SLOT;
    const start = () =>
      fleet.startOpenAiTunnel(instance.id, {
        tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
        apiKeyEnv: 'FOLDERFORGE_PASTED_KEY_SLOT',
        apiKey: 'sk-pasted-secret',
        oauth: false,
      });

    // Plain-text ✗ fatal (the supervisor's main catch) is surfaced verbatim.
    start();
    output =
      '{"level":30,"msg":"Workspace activated"}\n' +
      '✗ No runtime API key found. Export CONTROL_PLANE_API_KEY or use --api-key-file.\n';
    exitListeners.get('proc_stub_1')?.();
    let tunnel = fleet.get(instance.id).openAiTunnel;
    expect(tunnel?.state).toBe('failed');
    expect(tunnel?.lastError).toBe(
      'OpenAI tunnel supervisor exited unexpectedly: No runtime API key found. Export CONTROL_PLANE_API_KEY or use --api-key-file.',
    );

    // pino JSON level-50 err lines still work…
    start();
    output = '{"level":50,"err":"tunnel-client exited unexpectedly with code 1","msg":"x"}\n';
    exitListeners.get('proc_stub_2')?.();
    tunnel = fleet.get(instance.id).openAiTunnel;
    expect(tunnel?.lastError).toBe(
      'OpenAI tunnel supervisor exited unexpectedly: tunnel-client exited unexpectedly with code 1',
    );

    // Explicit --port fails in findFreePort before the MCP child can emit EADDRINUSE.
    start();
    output = `private diagnostic\r\n✗ Port ${instance.port} is already in use\r\n`;
    exitListeners.get('proc_stub_3')?.();
    const busy = `Port ${instance.port} is already in use by a process this control plane does not manage. Free the port (or assign another) and start the tunnel again.`;
    expect(fleet.get(instance.id).openAiTunnel?.lastError).toBe(busy);
    expect(fleet.openAiTunnelLogs(instance.id)).toBe(busy);

    start();
    output = `✗ Port ${instance.port + 1} is already in use\n`;
    exitListeners.get('proc_stub_4')?.();
    expect(fleet.get(instance.id).openAiTunnel?.lastError).toBe('OpenAI tunnel supervisor exited unexpectedly.');

    // …and an empty buffer keeps the bare message.
    start();
    output = '';
    exitListeners.get('proc_stub_5')?.();
    tunnel = fleet.get(instance.id).openAiTunnel;
    expect(tunnel?.lastError).toBe('OpenAI tunnel supervisor exited unexpectedly.');
  });

  it('assigns a fresh lease id on every start and fences stale exit callbacks', () => {
    const { root, project } = fixture();
    const exitListeners = new Map<string, () => void>();
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      stopSession: () => undefined,
      onExit: (sessionId, listener) => {
        exitListeners.set(sessionId, listener);
        return () => {
          exitListeners.delete(sessionId);
        };
      },
    });
    const { instance } = fleet.create({ projectPath: project });

    fleet.start(instance.id);
    const firstLease = fleet.get(instance.id).leaseId;
    expect(firstLease).toMatch(/^lse_/);
    const staleExit = exitListeners.get('proc_stub_1');

    fleet.stop(instance.id);
    fleet.start(instance.id);
    const current = fleet.get(instance.id);
    expect(current.leaseId).toMatch(/^lse_/);
    expect(current.leaseId).not.toBe(firstLease);

    // A stale exit from the previous generation must not fail the new one.
    staleExit?.();
    const after = fleet.get(instance.id);
    expect(after.state).toBe('running');
    expect(after.sessionId).toBe('proc_stub_2');
  });

  it('load reconciles stale pids: dead, orphaned, foreign, and unverifiable', () => {
    const { root, project } = fixture();
    const boot = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const { instance } = boot.create({ projectPath: project });
    boot.start(instance.id); // pid 4001, state running, then the plane "dies"
    const configPath = join(root, '.folderforge', 'fleet', `${instance.id}.yaml`);

    // pid dead after the restart -> failed with a clear reason, pid cleared.
    const dead = new FleetManager(root, { isAlive: () => false });
    const deadRecord = dead.get(instance.id);
    expect(deadRecord.state).toBe('failed');
    expect(deadRecord.lastError).toContain('no longer running');
    expect(deadRecord.pid).toBeUndefined();
    expect(deadRecord.sessionId).toBeUndefined();

    // pid alive with a matching fingerprint -> orphan kept for start() to reap.
    const orphan = new FleetManager(root, {
      isAlive: () => true,
      cmdlineOf: () => `node /fake/main.js --project ${project} --config ${configPath}`,
    });
    const orphanRecord = orphan.get(instance.id);
    expect(orphanRecord.state).toBe('failed');
    expect(orphanRecord.lastError).toContain('Orphaned fleet process 4001');
    expect(orphanRecord.pid).toBe(4001);

    // pid alive but foreign -> pid cleared, actionable error, never killed.
    const foreign = new FleetManager(root, {
      isAlive: () => true,
      cmdlineOf: () => 'python3 -m http.server 7410',
    });
    const foreignRecord = foreign.get(instance.id);
    expect(foreignRecord.state).toBe('failed');
    expect(foreignRecord.pid).toBeUndefined();
    expect(foreignRecord.lastError).toContain('unrelated process');

    // pid alive but unverifiable (e.g. win32) -> retain evidence, never kill.
    const unverifiable = new FleetManager(root, {
      isAlive: () => true,
      cmdlineOf: () => undefined,
    });
    const unknownRecord = unverifiable.get(instance.id);
    expect(unknownRecord.state).toBe('failed');
    expect(unknownRecord.pid).toBe(4001);
    expect(unknownRecord.lastError).toContain('FLEET_PROFILE_STOP_UNVERIFIED');
  });

  it('start after a plane restart reaps a verified orphan instead of dying with EADDRINUSE', () => {
    const { root, project } = fixture();
    const alive = new Set<number>();
    const boot = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const { instance } = boot.create({ projectPath: project });
    boot.start(instance.id); // proc_stub_1, pid 4001
    alive.add(4001);

    const configPath = join(root, '.folderforge', 'fleet', `${instance.id}.yaml`);
    const killed: number[] = [];
    const calls: string[] = [];
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner(calls),
      isAlive: (pid) => alive.has(pid),
      cmdlineOf: () => `node /fake/main.js --project ${project} --config ${configPath}`,
      killPidTree: (pid) => {
        killed.push(pid);
        alive.delete(pid);
      },
      reapGraceMs: 5,
    });
    expect(fleet.get(instance.id).state).toBe('failed');

    const started = fleet.start(instance.id);
    expect(killed).toEqual([4001]);
    expect(calls).toHaveLength(1);
    expect(started.state).toBe('running');
    expect(started.leaseId).toMatch(/^lse_/);
  });

  it('start refuses to kill a foreign or unverifiable process holding the recorded pid', () => {
    const { root, project } = fixture();
    const boot = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const { instance } = boot.create({ projectPath: project });
    boot.start(instance.id);

    const configPath = join(root, '.folderforge', 'fleet', `${instance.id}.yaml`);
    let cmdline: string | undefined = `node /fake/main.js --project ${project} --config ${configPath}`;
    const calls: string[] = [];
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner(calls),
      isAlive: () => true,
      cmdlineOf: () => cmdline,
      killPidTree: () => {
        throw new Error('must never kill foreign pids');
      },
      reapGraceMs: 5,
    });
    // Loaded as our orphan; the pid is then reused by a foreign process.
    expect(fleet.get(instance.id).lastError).toContain('Orphaned');
    cmdline = 'python3 -m http.server 7410';
    expect(() => fleet.start(instance.id)).toThrow(/Refusing to kill a foreign process/);
    expect(calls).toHaveLength(0);

    cmdline = undefined; // unverifiable platform
    expect(() => fleet.start(instance.id)).toThrow(/cannot be verified/);
    expect(calls).toHaveLength(0);
  });

  it('start reports an orphan that refuses to die', () => {
    const { root, project } = fixture();
    const boot = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const { instance } = boot.create({ projectPath: project });
    boot.start(instance.id);

    const configPath = join(root, '.folderforge', 'fleet', `${instance.id}.yaml`);
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      isAlive: () => true,
      cmdlineOf: () => `node /fake/main.js --project ${project} --config ${configPath}`,
      killPidTree: () => undefined, // SIGTERM and SIGKILL both "fail"
      reapGraceMs: 5,
    });
    expect(() => fleet.start(instance.id)).toThrow(/did not die/);
  });

  it('surfaces an actionable EADDRINUSE error and never flaps auto-restart on it', () => {
    const { root, project } = fixture();
    const calls: string[] = [];
    const exitListeners = new Map<string, () => void>();
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner(calls),
      stopSession: () => undefined,
      readSession: () => 'Error: listen EADDRINUSE: address already in use 127.0.0.1:7410',
      onExit: (sessionId, listener) => {
        exitListeners.set(sessionId, listener);
        return () => {
          exitListeners.delete(sessionId);
        };
      },
      autoRestartCooldownMs: 0,
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.setAutoRestart(instance.id, true);
    fleet.start(instance.id);
    exitListeners.get('proc_stub_1')?.();

    const failed = fleet.get(instance.id);
    expect(failed.state).toBe('failed');
    expect(failed.lastError).toContain('already in use');
    expect(failed.lastError).toContain('Free the port');
    expect(calls.filter((call) => call.includes('--tools-preset'))).toHaveLength(1);
  });

  it('surfaces the child fatal startup reason instead of a generic exit error', () => {
    const { root, project } = fixture();
    const exitListeners = new Map<string, () => void>();
    const fatalLog =
      '{"level":30,"msg":"Workspace activated"}\n' +
      '{"level":50,"err":"Error: Refusing to start without authentication: tunnel client(s) cloudflared are running on this host. Supply --api-key or --token.\\n    at startHttpTransport (/dist/server.js:134:23)","msg":"Fatal startup error"}\n';
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      stopSession: () => undefined,
      readSession: () => fatalLog,
      onExit: (sessionId, listener) => {
        exitListeners.set(sessionId, listener);
        return () => {
          exitListeners.delete(sessionId);
        };
      },
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.start(instance.id);
    exitListeners.get('proc_stub_1')?.();

    const failed = fleet.get(instance.id);
    expect(failed.state).toBe('failed');
    expect(failed.lastError).toContain(
      'Process exited unexpectedly: Refusing to start without authentication',
    );
    expect(failed.lastError).toContain('cloudflared');
    expect(failed.lastError).not.toContain('startHttpTransport');
  });

  it('keeps the generic exit error when the child logged no fatal reason', () => {
    const { root, project } = fixture();
    const exitListeners = new Map<string, () => void>();
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      stopSession: () => undefined,
      readSession: () => '{"level":30,"msg":"Workspace activated"}\n',
      onExit: (sessionId, listener) => {
        exitListeners.set(sessionId, listener);
        return () => {
          exitListeners.delete(sessionId);
        };
      },
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.start(instance.id);
    exitListeners.get('proc_stub_1')?.();

    expect(fleet.get(instance.id).lastError).toBe('Process exited unexpectedly.');
  });

  it('shutdownAll stops every session and never auto-restarts (plane-stop-kills-tree)', () => {
    const { root, project } = fixture();
    const secondProject = join(root, 'project-b');
    mkdirSync(secondProject);
    const stopped: string[] = [];
    const exitListeners = new Map<string, () => void>();
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      stopSession: (sessionId) => {
        stopped.push(sessionId);
      },
      onExit: (sessionId, listener) => {
        exitListeners.set(sessionId, listener);
        return () => {
          exitListeners.delete(sessionId);
        };
      },
    });
    const first = fleet.create({ projectPath: project }).instance;
    const second = fleet.create({ projectPath: secondProject }).instance;
    fleet.setAutoRestart(first.id, true);
    fleet.start(first.id);
    fleet.start(second.id);

    fleet.shutdownAll();

    expect(stopped.sort()).toEqual(['proc_stub_1', 'proc_stub_2']);
    expect(fleet.get(first.id).state).toBe('stopped');
    expect(fleet.get(second.id).state).toBe('stopped');
    // Exit callbacks racing the shutdown must not mark failed or auto-restart.
    exitListeners.get('proc_stub_1')?.();
    exitListeners.get('proc_stub_2')?.();
    expect(fleet.get(first.id).state).toBe('stopped');
    expect(fleet.get(second.id).state).toBe('stopped');
    const reloaded = new FleetManager(root);
    expect(reloaded.get(first.id).state).toBe('stopped');
    expect(reloaded.get(second.id).state).toBe('stopped');
  });

  it('shutdownAll reaps a fingerprint-verified orphan even with no live session', () => {
    const { root, project } = fixture();
    const boot = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner([]) });
    const { instance } = boot.create({ projectPath: project });
    boot.start(instance.id); // pid 4001 survives as an orphan

    const alive = new Set<number>([4001]);
    const killed: number[] = [];
    const configPath = join(root, '.folderforge', 'fleet', `${instance.id}.yaml`);
    const fleet = new FleetManager(root, {
      mainJs: HERE,
      spawn: stubSpawner([]),
      isAlive: (pid) => alive.has(pid),
      cmdlineOf: () => `node /fake/main.js --project ${project} --config ${configPath}`,
      killPidTree: (pid) => {
        killed.push(pid);
        alive.delete(pid);
      },
      reapGraceMs: 5,
    });
    expect(fleet.get(instance.id).state).toBe('failed');

    fleet.shutdownAll();
    expect(killed).toEqual([4001]);
    expect(fleet.get(instance.id).state).toBe('stopped');
  });

  it('accepts the legacy critical flag as a no-op and never persists it', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root);
    const created = fleet.create({
      projectPath: project,
      policyMode: 'danger',
      allowCriticalInDanger: true,
    });
    expect(created.instance.allowCriticalInDanger).toBeUndefined();
    expect(new FleetManager(root).get(created.instance.id).allowCriticalInDanger).toBeUndefined();

    const other = join(root, 'project-b');
    mkdirSync(other, { recursive: true });
    const legacyDev = fleet.create({
      projectPath: other,
      policyMode: 'dev',
      allowCriticalInDanger: true,
    });
    expect(legacyDev.instance.allowCriticalInDanger).toBeUndefined();
  });

  it('treats the legacy setter as a compatibility no-op in every policy mode', () => {
    const { root, project } = fixture();
    const fleet = new FleetManager(root);

    const { instance } = fleet.create({ projectPath: project, policyMode: 'danger' });
    expect(() => fleet.setAllowCriticalInDanger(instance.id, true)).not.toThrow();
    expect(fleet.get(instance.id).allowCriticalInDanger).toBeUndefined();

    const demoted = fleet.setPolicyMode(instance.id, 'safe');
    expect(demoted.allowCriticalInDanger).toBeUndefined();
    expect(() => fleet.setAllowCriticalInDanger(instance.id, true)).not.toThrow();
    expect(new FleetManager(root).get(instance.id).allowCriticalInDanger).toBeUndefined();

    expect(() => fleet.setAllowCriticalInDanger('flt_missing', true)).toThrow(/Unknown fleet instance/);
  });

  it('never emits the retired critical-bypass flag for danger instances', () => {
    const { root, project } = fixture();
    const other = join(root, 'project-b');
    mkdirSync(other, { recursive: true });
    const calls: string[] = [];
    const fleet = new FleetManager(root, { mainJs: HERE, spawn: stubSpawner(calls) });

    const flagged = fleet.create({
      projectPath: project,
      policyMode: 'danger',
      allowCriticalInDanger: true,
    });
    const plain = fleet.create({ projectPath: other, policyMode: 'danger' });

    fleet.start(flagged.instance.id);
    expect(calls[0]).toContain('--policy danger');
    expect(calls[0]).not.toContain('--dangerously-allow-critical');

    fleet.start(plain.instance.id);
    expect(calls[1]).toContain('--policy danger');
    expect(calls[1]).not.toContain('--dangerously-allow-critical');
  });
});
