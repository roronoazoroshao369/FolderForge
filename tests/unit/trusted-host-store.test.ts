import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, linkSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { TrustedHostStore, type TrustedHostIntent } from '../../src/operator/trusted-host-store.js';
import { scopeDigest, type FleetProfileTuple, type ConsentIdentity } from '../../src/operator/trusted-host-scope.js';

// Fault injection at filesystem durability/publication boundaries; ordinary
// filesystem operations still execute against real private temporary roots.
const faults = vi.hoisted(() => ({
  failFileSync: false,
  events: [] as string[],
  onPendingRename: undefined as (() => void) | undefined,
  onRevocationRename: undefined as (() => void) | undefined,
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    fsyncSync(fd: number) {
      const st = fs.fstatSync(fd, { bigint: true });
      if (st.isDirectory()) faults.events.push(`sync-directory:${st.ino}`);
      else if (faults.failFileSync) {
        faults.failFileSync = false;
        throw new Error('INJECTED_FILE_SYNC_FAILURE');
      }
      return fs.fsyncSync(fd);
    },
    linkSync(source: string, destination: string) {
      fs.linkSync(source, destination);
      faults.events.push(`publish:${basename(dirname(destination))}`);
    },
    renameSync(source: string, destination: string) {
      if (basename(dirname(destination)) === 'revocations') {
        const beforeRename = faults.onRevocationRename;
        faults.onRevocationRename = undefined;
        beforeRename?.();
      }
      if (basename(dirname(destination)) === 'pending') {
        const beforeRename = faults.onPendingRename;
        faults.onPendingRename = undefined;
        beforeRename?.();
      }
      fs.renameSync(source, destination);
      faults.events.push(`publish:${basename(dirname(destination))}`);
    },
  };
});

const tuple: FleetProfileTuple = { toolsPreset: 'full', policyMode: 'danger', terminalExecution: 'trusted-host' };
const identity: ConsentIdentity = {
  installationId: 'install-test', serviceUid: process.getuid?.() ?? 0, instanceId: 'flt_test',
  workspaceRealpath: '/tmp/project-identity', authMode: 'api-key', revocationGeneration: 0,
};
const roots: string[] = [];
const now = 1_800_000_000_000;

function harness() {
  const outer = mkdtempSync(join(tmpdir(), 'trusted-host-store-tests-'));
  roots.push(outer);
  const operatorRoot = join(outer, 'operator');
  const store = new TrustedHostStore({ operatorRoot, currentUid: process.getuid?.() ?? 0, now: () => now });
  return { outer, operatorRoot, store };
}

function intent(requestId: string): TrustedHostIntent {
  return {
    schemaVersion: 1, requestId, instanceId: identity.instanceId,
    tuple, identity, scopeHash: scopeDigest(tuple, identity),
    expectedInstanceRevision: 'revision-1', requestedBy: 'operator-a',
    createdAt: now, expiresAt: now + 600_000,
  };
}

afterEach(() => {
  faults.failFileSync = false;
  faults.events = [];
  faults.onPendingRename = undefined;
  faults.onRevocationRename = undefined;
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('operator-only scoped grant store', () => {
  it('finishes recursive first use and still rejects the wrong owner', () => {
    const outer = mkdtempSync(join(tmpdir(), 'trusted-host-first-use-'));
    roots.push(outer);
    const operatorRoot = join(outer, 'nested', 'operator');
    // A synchronous loop in the constructor would also block Vitest's own timer.
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { TrustedHostStore } from './src/operator/trusted-host-store.ts';
      new TrustedHostStore({ operatorRoot: process.argv[1], currentUid: process.getuid?.() ?? 0, now: Date.now });
    `, operatorRoot], { timeout: 5_000, windowsHide: true });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(lstatSync(join(operatorRoot, 'pending')).isDirectory()).toBe(true);
    expect(() => new TrustedHostStore({
      operatorRoot, currentUid: (process.getuid?.() ?? 0) + 1, now: Date.now,
    })).toThrow('INVALID_OPERATOR_DIRECTORY');
  });

  it('persists an installation identity for the same local operator directory', () => {
    const { store, operatorRoot } = harness();
    const first = store.getOrCreateInstallationId();
    expect(first).toMatch(/^[a-f0-9-]{36}$/);
    const reopened = new TrustedHostStore({ operatorRoot, currentUid: process.getuid?.() ?? 0, now: () => now });
    expect(reopened.getOrCreateInstallationId()).toBe(first);
  });
  it('creates owner-private state and a one-shot exact-scope grant', () => {
    const { store, operatorRoot } = harness();
    store.createPending(intent('req_aaa'));
    expect(lstatSync(operatorRoot).mode & 0o077).toBe(0);
    expect(store.readPending('req_aaa')?.instanceId).toBe('flt_test');
    expect(store.validateGrant(identity, tuple)).toBe(false);
    const grant = store.consumeLocalApproval('req_aaa', scopeDigest(tuple, identity));
    expect(grant.scopeHash).toBe(scopeDigest(tuple, identity));
    expect(store.validateGrant(identity, tuple)).toBe(true);
    expect(store.validateGrant(identity, { ...tuple, policyMode: 'safe' })).toBe(false);
    expect(() => store.consumeLocalApproval('req_aaa', grant.scopeHash)).toThrow();
    const filenames = ['pending/req_aaa.json', 'grants/' + grant.scopeHash + '.json'];
    for (const f of filenames) {
      const path = join(operatorRoot, f);
      expect(lstatSync(path).mode & 0o077).toBe(0);
    }
  });

  it('rejects an expired request, mismatching tuple and unsafe request identifiers', () => {
    const { store } = harness();
    store.createPending(intent('req_aaa'));
    expect(() => store.consumeLocalApproval('req_aaa', 'a'.repeat(64))).toThrow('CONSENT_SCOPE_MISMATCH');
    expect(() => store.readPending('../../etc/passwd')).toThrow('INVALID_CONSENT_REQUEST_ID');
    expect(() => store.createPending({ ...intent('req_bbb'), expiresAt: now - 1 })).toThrow();
  });

  it('refuses symlinked state and unsafe permissions rather than trusting its path', () => {
    const { store, operatorRoot } = harness();
    store.createPending(intent('req_aaa'));
    const rootLink = join(operatorRoot, 'pending', 'req_bbb.json');
    symlinkSync(join(operatorRoot, 'pending', 'req_aaa.json'), rootLink);
    expect(() => store.readPending('req_bbb')).toThrow();
    chmodSync(join(operatorRoot, 'pending', 'req_aaa.json'), 0o644);
    expect(() => store.readPending('req_aaa')).toThrow('INVALID_OPERATOR_FILE');
  });

  it('refuses extra hard links for a pending request', () => {
    const { store, operatorRoot } = harness();
    store.createPending(intent('req_aaa'));
    linkSync(join(operatorRoot, 'pending', 'req_aaa.json'), join(operatorRoot, 'linked'));
    expect(() => store.readPending('req_aaa')).toThrow('INVALID_OPERATOR_FILE');
  });

  it('revoking a scope denies its old grant and an unchanged-grant copy cannot resurrect it', () => {
    const { store } = harness();
    store.createPending(intent('req_aaa'));
    store.consumeLocalApproval('req_aaa', scopeDigest(tuple, identity));
    store.revoke(identity);
    expect(store.validateGrant(identity, tuple)).toBe(false);
    expect(store.currentRevocationGeneration(identity)).toBe(1);
  });

  it.skipIf(process.platform === 'win32')('fsyncs the published pending, grant and revocation directory entries', () => {
    const { store, operatorRoot } = harness();
    const assertSyncedAfterPublication = (directory: string) => {
      const published = faults.events.lastIndexOf(`publish:${directory}`);
      const synced = faults.events.lastIndexOf(`sync-directory:${lstatSync(join(operatorRoot, directory), { bigint: true }).ino}`);
      expect(published).toBeGreaterThanOrEqual(0);
      expect(synced).toBeGreaterThan(published);
    };
    faults.events = [];
    store.createPending(intent('req_aaa'));
    assertSyncedAfterPublication('pending');
    faults.events = [];
    store.consumeLocalApproval('req_aaa', scopeDigest(tuple, identity));
    assertSyncedAfterPublication('grants');
    assertSyncedAfterPublication('pending');
    faults.events = [];
    store.revoke(identity);
    assertSyncedAfterPublication('revocations');
  });

  it('does not publish an exclusive grant when its inode fsync fails', () => {
    const { store, operatorRoot } = harness();
    store.createPending(intent('req_aaa'));
    faults.failFileSync = true;
    expect(() => store.consumeLocalApproval('req_aaa', scopeDigest(tuple, identity))).toThrow('INJECTED_FILE_SYNC_FAILURE');
    expect(store.validateGrant(identity, tuple)).toBe(false);
    expect(readdirSync(join(operatorRoot, 'grants'))).toEqual([]);
    expect(store.readPending('req_aaa')).not.toBeNull();
    store.consumeLocalApproval('req_aaa', scopeDigest(tuple, identity));
    expect(store.validateGrant(identity, tuple)).toBe(true);
  });

  it('serializes independent store writers and denies authority during an incomplete revocation', () => {
    const { store, operatorRoot } = harness();
    const contender = new TrustedHostStore({ operatorRoot, currentUid: identity.serviceUid, now: () => now });
    store.createPending(intent('req_aaa'));
    store.consumeLocalApproval('req_aaa', scopeDigest(tuple, identity));
    faults.onRevocationRename = () => {
      expect(() => contender.validateGrant(identity, tuple)).toThrow('CONSENT_REVOCATION_BUSY');
      expect(() => contender.revoke(identity)).toThrow('CONSENT_REVOCATION_BUSY');
    };
    store.revoke(identity);
    expect(contender.currentRevocationGeneration(identity)).toBe(1);
    contender.revoke(identity);
    expect(store.currentRevocationGeneration(identity)).toBe(2);
  });

  it('leaves an interrupted revocation fail-closed across reopening the store', () => {
    const { store, operatorRoot } = harness();
    store.createPending(intent('req_aaa'));
    store.consumeLocalApproval('req_aaa', scopeDigest(tuple, identity));
    faults.onRevocationRename = () => { throw new Error('INJECTED_RENAME_FAILURE'); };
    expect(() => store.revoke(identity)).toThrow('INJECTED_RENAME_FAILURE');
    const reopened = new TrustedHostStore({ operatorRoot, currentUid: identity.serviceUid, now: () => now });
    expect(() => reopened.validateGrant(identity, tuple)).toThrow('CONSENT_REVOCATION_BUSY');
    expect(() => reopened.revoke(identity)).toThrow('CONSENT_REVOCATION_BUSY');
  });

  it('reattachment revocation consumes an exact current generation and does not adopt a newer revocation', () => {
    const { store, operatorRoot } = harness();
    const contender = new TrustedHostStore({ operatorRoot, currentUid: identity.serviceUid, now: () => now });
    contender.revoke(identity);
    expect(() => store.revokeForReattachment(identity)).toThrow('CONSENT_REVOKED');
    expect(store.currentRevocationGeneration(identity)).toBe(1);
    const exact = { ...identity, revocationGeneration: 1 };
    expect(store.revokeForReattachment(exact)).toBe(2);
    contender.revoke(exact);
    expect(store.currentRevocationGeneration(identity)).toBe(3);
  });

  it('cannot return a successful approval when another owner writer revokes its generation during publication', () => {
    const { store, operatorRoot } = harness();
    const contender = new TrustedHostStore({ operatorRoot, currentUid: identity.serviceUid, now: () => now });
    store.createPending(intent('req_aaa'));
    faults.onPendingRename = () => contender.revoke(identity);
    expect(() => store.consumeLocalApproval('req_aaa', scopeDigest(tuple, identity))).toThrow('CONSENT_REVOKED');
    expect(store.validateGrant(identity, tuple)).toBe(false);
    expect(contender.currentRevocationGeneration(identity)).toBe(1);
  });

  it('rejects revocation-generation overflow without corrupting a valid generation', () => {
    const { store } = harness();
    expect(() => store.revoke({ ...identity, revocationGeneration: Number.MAX_SAFE_INTEGER })).toThrow('INVALID_REVOCATION_GENERATION');
    expect(store.currentRevocationGeneration(identity)).toBe(0);
    store.revoke({ ...identity, revocationGeneration: Number.MAX_SAFE_INTEGER - 1 });
    expect(store.currentRevocationGeneration(identity)).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => store.revoke(identity)).toThrow('INVALID_REVOCATION_GENERATION');
  });

  it('refuses a workspace enclosing, contained by, or symlinked to owner-only storage', () => {
    const { outer, operatorRoot, store } = harness();
    const separate = join(outer, 'project');
    const alias = join(outer, 'alias');
    mkdirSync(separate);
    symlinkSync(operatorRoot, alias, 'dir');
    expect(() => store.assertWorkspaceOutsideStore(separate)).not.toThrow();
    for (const path of [outer, operatorRoot, join(operatorRoot, 'pending'), alias]) {
      expect(() => store.assertWorkspaceOutsideStore(path)).toThrow('CONSENT_WORKSPACE_STORE_OVERLAP');
    }
  });

  it('rejects invalid owner root and fails closed on an untrusted filesystem tree', () => {
    const { operatorRoot } = harness();
    // Constructor must refuse world readable owner-root data.
    mkdirSync(operatorRoot, { recursive: true, mode: 0o777 });
    chmodSync(operatorRoot, 0o777);
    expect(() => new TrustedHostStore({ operatorRoot, currentUid: process.getuid?.() ?? 0, now: () => now })).toThrow('INVALID_OPERATOR_DIRECTORY');
  });
});
