import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DistributedCoordinator,
  canonicalJson,
  sha256,
  signDistributedEvidence,
  type DistributedWorkerEvidence,
} from '../../src/distributed/coordinator.js';

function workerKeys(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

describe('distributed coordinator', () => {
  let root: string;
  let now: number;
  let coordinator: DistributedCoordinator;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'folderforge-distributed-'));
    now = 1_800_000_000_000;
    coordinator = new DistributedCoordinator(root, {
      now: () => now,
      artifactExists: (id) => /^art_[a-f0-9]{64}$/.test(id),
      maxLeaseTtlMs: 10_000,
      maxTokenTtlMs: 60_000,
    });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('accepts additional queued jobs despite obsolete count settings, and pages the durable inventory', () => {
    const oldOptions = { now: () => now, maxQueuedJobs: 1 };
    const legacy = new DistributedCoordinator(root, oldOptions);
    const first = legacy.submitJob({ tool: 'run_test', args: { n: 1 } }).job;
    now += 1;
    const second = legacy.submitJob({ tool: 'run_test', args: { n: 2 } }).job;
    const reloaded = new DistributedCoordinator(root);
    expect(reloaded.stats().jobs.queued).toBe(2);
    expect(reloaded.listJobs(1, 0)[0]?.id).toBe(second.id);
    expect(reloaded.listJobs(1, 1)[0]?.id).toBe(first.id);
  });

  it('matches workers across more than 32 owner-granted capabilities', () => {
    const capabilities = Array.from({ length: 33 }, (_, i) => `cap-${i}`);
    const keys = workerKeys();
    const worker = coordinator.registerWorker({ name: 'worker', publicKeyPem: keys.publicKeyPem, capabilities });
    const job = coordinator.submitJob({ tool: 'run_test', args: {}, requiredCapabilities: capabilities }).job;
    expect(coordinator.leaseJob(worker.token)?.job.id).toBe(job.id);
  });

  it('supports more than 64 verified artifact inputs', () => {
    const assets = Array.from({ length: 65 }, (_, i) => `art_${i.toString(16).padStart(64, '0')}`);
    const job = coordinator.submitJob({ tool: 'run_test', args: {}, inputArtifacts: assets }).job;
    expect(coordinator.getJob(job.id).inputArtifacts).toEqual(assets);
  });

  it.each(['explicit', 'automatic'])('binds %s duplicate submission to the same artifact input set', (mode) => {
    const first = `art_${'1'.repeat(64)}`;
    const second = `art_${'2'.repeat(64)}`;
    const spec = {
      tool: 'run_test',
      args: { n: 1 },
      ...(mode === 'explicit' ? { idempotencyKey: 'artifact-inputs' } : {}),
    };
    const initial = coordinator.submitJob({ ...spec, inputArtifacts: [second, first] }).job;
    expect(coordinator.submitJob({ ...spec, inputArtifacts: [first, second, first] }))
      .toMatchObject({ duplicate: true, job: { id: initial.id, inputArtifacts: [first, second] } });
    expect(() => coordinator.submitJob({ ...spec, inputArtifacts: ['invalid'] })).toThrow(/invalid artifact id/);
    expect(() => coordinator.submitJob({ ...spec, inputArtifacts: [first, `art_${'3'.repeat(64)}`] }))
      .toThrow(/different inputArtifacts/);
    expect(() => coordinator.submitJob({ ...spec, inputArtifacts: [first] })).toThrow(/different inputArtifacts/);
    expect(() => coordinator.submitJob(spec)).toThrow(/different inputArtifacts/);
    expect(coordinator.listJobs()).toEqual([initial]);
  });

  it.each(['explicit', 'automatic'])('rejects conflicting replay policy on %s duplicate submissions', (mode) => {
    const spec = { tool: 'run_test', args: {}, ...(mode === 'explicit' ? { idempotencyKey: 'retry-policy' } : {}) };
    const initial = coordinator.submitJob({ ...spec, replayPolicy: 'idempotent' }).job;
    expect(coordinator.submitJob(spec)).toEqual({ duplicate: true, job: initial });
    expect(coordinator.submitJob({ ...spec, replayPolicy: 'idempotent' })).toEqual({ duplicate: true, job: initial });
    expect(() => coordinator.submitJob({ ...spec, replayPolicy: 'no-replay' })).toThrow(/different replayPolicy/);
    expect(coordinator.listJobs()).toEqual([initial]);
  });

  it.each(['explicit', 'automatic'])('rejects conflicting capabilities on %s duplicate submissions', (mode) => {
    const spec = { tool: 'run_test', args: {}, ...(mode === 'explicit' ? { idempotencyKey: 'retry-caps' } : {}) };
    const initial = coordinator.submitJob({ ...spec, requiredCapabilities: ['tests', 'node22'] }).job;
    expect(coordinator.submitJob(spec)).toEqual({ duplicate: true, job: initial });
    expect(coordinator.submitJob({ ...spec, requiredCapabilities: [' node22 ', 'tests', 'tests'] }))
      .toEqual({ duplicate: true, job: initial });
    expect(() => coordinator.submitJob({ ...spec, requiredCapabilities: ['bad capability'] }))
      .toThrow(/invalid capability/);
    expect(() => coordinator.submitJob({ ...spec, requiredCapabilities: ['tests', 'node24'] }))
      .toThrow(/different requiredCapabilities/);
    expect(() => coordinator.submitJob({ ...spec, requiredCapabilities: [] })).toThrow(/different requiredCapabilities/);
    expect(coordinator.listJobs()).toEqual([initial]);
  });

  it('accepts and verifies signed output evidence exceeding the old 64-artifact count quota', () => {
    const assets = Array.from({ length: 65 }, (_, i) => `art_${i.toString(16).padStart(64, '0')}`);
    const keys = workerKeys();
    const worker = coordinator.registerWorker({ name: 'worker', publicKeyPem: keys.publicKeyPem });
    coordinator.submitJob({ tool: 'run_test', args: {} });
    const { job } = coordinator.leaseJob(worker.token)!;
    const lease = job.lease!;
    coordinator.acknowledgeJob(worker.token, job.id, lease.id, lease.fencingToken);
    for (const id of assets) coordinator.recordOutputArtifact(worker.token, job.id, lease.id, lease.fencingToken, id);
    const evidence: DistributedWorkerEvidence = {
      schemaVersion: 1,
      jobId: job.id,
      leaseId: lease.id,
      fencingToken: lease.fencingToken,
      workerId: worker.worker.id,
      tool: job.tool,
      argsDigest: job.argsDigest,
      resultDigest: sha256(canonicalJson({ ok: true })),
      resultOk: true,
      inputArtifacts: [],
      outputArtifacts: assets,
      sandboxEvidence: { mode: 'process', policyDigest: '3'.repeat(64) },
      completedAt: now,
    };
    const workerSignature = signDistributedEvidence(evidence, keys.privateKeyPem);
    expect(coordinator.completeJob({ token: worker.token, evidence, workerSignature }).state).toBe('completed');
    expect(coordinator.verifyCompletion(job.id).valid).toBe(true);
  });

  it('leases with monotonic fencing and accepts doubly-signed completion evidence', () => {
    const keys = workerKeys();
    const registration = coordinator.registerWorker({
      name: 'linux-worker',
      capabilities: ['node22', 'docker'],
      publicKeyPem: keys.publicKeyPem,
      tokenTtlMs: 30_000,
    });
    const inputArtifact = `art_${'1'.repeat(64)}`;
    const outputArtifact = `art_${'2'.repeat(64)}`;
    const submission = coordinator.submitJob({
      tool: 'run_test',
      args: { command: 'npm test' },
      idempotencyKey: 'test-job-1',
      replayPolicy: 'idempotent',
      requiredCapabilities: ['node22'],
      inputArtifacts: [inputArtifact],
    });
    expect(submission.duplicate).toBe(false);
    expect(coordinator.submitJob({
      tool: 'run_test',
      args: { command: 'npm test' },
      idempotencyKey: 'test-job-1',
      replayPolicy: 'idempotent',
      requiredCapabilities: ['node22'],
      inputArtifacts: [inputArtifact],
    })).toMatchObject({ duplicate: true, job: { id: submission.job.id } });

    const lease = coordinator.leaseJob(registration.token, 5_000)!;
    expect(lease.payload).toEqual({ tool: 'run_test', args: { command: 'npm test' } });
    expect(lease.job.lease?.fencingToken).toBe(1);
    const acknowledged = coordinator.acknowledgeJob(
      registration.token,
      lease.job.id,
      lease.job.lease!.id,
      lease.job.lease!.fencingToken,
    );
    expect(acknowledged.state).toBe('running');

    const evidence: DistributedWorkerEvidence = {
      schemaVersion: 1,
      jobId: lease.job.id,
      leaseId: lease.job.lease!.id,
      fencingToken: lease.job.lease!.fencingToken,
      workerId: registration.worker.id,
      tool: lease.job.tool,
      argsDigest: lease.job.argsDigest,
      resultDigest: sha256(canonicalJson({ ok: true, tests: 525 })),
      resultOk: true,
      inputArtifacts: [inputArtifact],
      outputArtifacts: [outputArtifact],
      sandboxEvidence: {
        mode: 'docker',
        policyDigest: '3'.repeat(64),
        imageDigest: 'sha256:' + '4'.repeat(64),
        network: 'none',
        readOnlyRoot: true,
        workerVersion: '2.5.0',
        platform: 'linux-x64',
      },
      completedAt: now,
    };
    const workerSignature = signDistributedEvidence(evidence, keys.privateKeyPem);
    expect(() => coordinator.completeJob({
      token: registration.token,
      evidence,
      workerSignature,
    })).toThrow(/not uploaded by the active lease/);
    coordinator.recordOutputArtifact(
      registration.token,
      lease.job.id,
      lease.job.lease!.id,
      lease.job.lease!.fencingToken,
      outputArtifact,
    );
    const completed = coordinator.completeJob({ token: registration.token, evidence, workerSignature });
    expect(completed).toMatchObject({ state: 'completed', completion: { evidence, workerSignature } });
    expect(coordinator.verifyCompletion(completed.id)).toMatchObject({
      valid: true,
      workerValid: true,
      coordinatorValid: true,
    });
    expect(coordinator.stats()).toMatchObject({ jobs: { completed: 1 }, nextFencingToken: 1 });
  });

  it('blocks unknown no-replay work after an acknowledged lease expires', () => {
    const keys = workerKeys();
    const worker = coordinator.registerWorker({
      name: 'no-replay-worker',
      capabilities: [],
      publicKeyPem: keys.publicKeyPem,
      tokenTtlMs: 30_000,
    });
    const job = coordinator.submitJob({
      tool: 'git_push',
      args: { remote: 'origin' },
      replayPolicy: 'no-replay',
    }).job;
    const lease = coordinator.leaseJob(worker.token, 2_000)!;
    coordinator.acknowledgeJob(worker.token, job.id, lease.job.lease!.id, 1);
    now += 2_001;
    expect(coordinator.recoverExpiredLeases()).toEqual({ requeued: [], blocked: [job.id] });
    expect(coordinator.getJob(job.id)).toMatchObject({
      state: 'blocked',
      blockedReason: expect.stringContaining('replayPolicy=no-replay'),
    });
  });

  it('requeues idempotent work and rejects a stale fencing token', () => {
    const firstKeys = workerKeys();
    const first = coordinator.registerWorker({
      name: 'worker-a',
      capabilities: ['tests'],
      publicKeyPem: firstKeys.publicKeyPem,
      tokenTtlMs: 30_000,
    });
    const job = coordinator.submitJob({
      tool: 'run_test',
      args: {},
      replayPolicy: 'idempotent',
      requiredCapabilities: ['tests'],
    }).job;
    const firstLease = coordinator.leaseJob(first.token, 2_000)!;
    coordinator.acknowledgeJob(first.token, job.id, firstLease.job.lease!.id, 1);
    now += 2_001;
    expect(coordinator.recoverExpiredLeases()).toEqual({ requeued: [job.id], blocked: [] });

    const secondKeys = workerKeys();
    const second = coordinator.registerWorker({
      name: 'worker-b',
      capabilities: ['tests'],
      publicKeyPem: secondKeys.publicKeyPem,
      tokenTtlMs: 30_000,
    });
    const secondLease = coordinator.leaseJob(second.token, 5_000)!;
    expect(secondLease.job.lease?.fencingToken).toBe(2);
    expect(() => coordinator.acknowledgeJob(
      first.token,
      job.id,
      firstLease.job.lease!.id,
      1,
    )).toThrow(/Stale|mismatched|no active lease/);
  });

  it('rotates and revokes short-lived worker identity', () => {
    const keys = workerKeys();
    const initial = coordinator.registerWorker({
      name: 'rotating-worker',
      capabilities: [],
      publicKeyPem: keys.publicKeyPem,
      tokenTtlMs: 5_000,
    });
    const rotated = coordinator.rotateWorkerToken(initial.worker.id, 5_000);
    expect(() => coordinator.leaseJob(initial.token)).toThrow(/rotated|revoked/);
    expect(coordinator.leaseJob(rotated.token)).toBeNull();
    coordinator.revokeWorker(initial.worker.id, 'compromised');
    expect(() => coordinator.leaseJob(rotated.token)).toThrow(/revoked/);
    expect(coordinator.listWorkers()[0]).toMatchObject({ state: 'revoked', revokeReason: 'compromised' });
  });

  it('does not transfer an acknowledged no-replay lease to a rotated token', () => {
    const keys = workerKeys();
    const initial = coordinator.registerWorker({ name: 'worker', publicKeyPem: keys.publicKeyPem });
    const submitted = coordinator.submitJob({ tool: 'git_push', args: {} }).job;
    const { job } = coordinator.leaseJob(initial.token)!;
    const lease = job.lease!;
    coordinator.acknowledgeJob(initial.token, job.id, lease.id, lease.fencingToken);
    const evidence: DistributedWorkerEvidence = {
      schemaVersion: 1, jobId: job.id, leaseId: lease.id, fencingToken: lease.fencingToken,
      workerId: initial.worker.id, tool: job.tool, argsDigest: job.argsDigest,
      resultDigest: sha256('result'), resultOk: true, inputArtifacts: [], outputArtifacts: [],
      sandboxEvidence: { mode: 'process', policyDigest: '3'.repeat(64) }, completedAt: now,
    };
    const workerSignature = signDistributedEvidence(evidence, keys.privateKeyPem);
    const rotated = coordinator.rotateWorkerToken(initial.worker.id);
    const reloaded = new DistributedCoordinator(root, { now: () => now });
    expect(reloaded.getJob(submitted.id)).toMatchObject({ state: 'blocked', blockedReason: expect.stringContaining('rotated') });
    expect(reloaded.getJob(job.id).lease).toBeUndefined();
    expect(() => reloaded.authorizeLease(initial.token, job.id, lease.id, lease.fencingToken)).toThrow(/rotated|revoked/);
    expect(() => reloaded.authorizeLease(rotated.token, job.id, lease.id, lease.fencingToken)).toThrow(/no active lease/);
    expect(() => reloaded.heartbeat(rotated.token, job.id, lease.id, lease.fencingToken)).toThrow(/no active lease/);
    expect(() => reloaded.recordOutputArtifact(rotated.token, job.id, lease.id, lease.fencingToken, `art_${'1'.repeat(64)}`)).toThrow(/no active lease/);
    expect(() => reloaded.failJob(rotated.token, job.id, lease.id, lease.fencingToken, 'failure')).toThrow(/no active lease/);
    expect(() => reloaded.completeJob({ token: rotated.token, evidence, workerSignature })).toThrow(/no active lease/);
    expect(reloaded.leaseJob(rotated.token)).toBeNull();
  });

  it.each(['unacknowledged no-replay', 'acknowledged idempotent'] as const)(
    'requeues %s work on rotation with fresh lease and fencing identity', (scenario) => {
      const keys = workerKeys();
      const worker = coordinator.registerWorker({ name: 'worker', publicKeyPem: keys.publicKeyPem });
      const idempotent = scenario === 'acknowledged idempotent';
      const submitted = coordinator.submitJob({ tool: 'run_test', args: {}, replayPolicy: idempotent ? 'idempotent' : 'no-replay' }).job;
      const previous = coordinator.leaseJob(worker.token)!.job.lease!;
      if (idempotent) coordinator.acknowledgeJob(worker.token, submitted.id, previous.id, previous.fencingToken);
      const rotated = coordinator.rotateWorkerToken(worker.worker.id);
      expect(coordinator.getJob(submitted.id)).toMatchObject({ state: 'queued' });
      const next = coordinator.leaseJob(rotated.token)!;
      expect(next.job.id).toBe(submitted.id);
      expect(next.job.attempts).toBe(2);
      expect(next.job.lease!.id).not.toBe(previous.id);
      expect(next.job.lease!.fencingToken).toBeGreaterThan(previous.fencingToken);
      expect(() => coordinator.acknowledgeJob(rotated.token, submitted.id, previous.id, previous.fencingToken)).toThrow(/mismatched|stale/i);
      expect(coordinator.acknowledgeJob(rotated.token, submitted.id, next.job.lease!.id, next.job.lease!.fencingToken).state).toBe('running');
    },
  );

  it('does not issue or renew a lease beyond the authorizing token expiration', () => {
    const keys = workerKeys();
    const worker = coordinator.registerWorker({ name: 'worker', publicKeyPem: keys.publicKeyPem, tokenTtlMs: 5_000 });
    const submitted = coordinator.submitJob({ tool: 'git_push', args: {} }).job;
    const expiresAt = worker.worker.tokenExpiresAt!;
    const lease = coordinator.leaseJob(worker.token, 10_000)!.job.lease!;
    expect(lease.expiresAt).toBe(expiresAt);
    coordinator.acknowledgeJob(worker.token, submitted.id, lease.id, lease.fencingToken);
    now += 4_000;
    expect(coordinator.heartbeat(worker.token, submitted.id, lease.id, lease.fencingToken, 10_000).lease?.expiresAt).toBe(expiresAt);
    now = expiresAt;
    expect(() => coordinator.authorizeLease(worker.token, submitted.id, lease.id, lease.fencingToken)).toThrow(/expired/);
    expect(coordinator.recoverExpiredLeases()).toEqual({ requeued: [], blocked: [submitted.id] });
  });

  it('denies and recovers a legacy active lease whose persisted token generation differs', () => {
    const keys = workerKeys();
    const worker = coordinator.registerWorker({ name: 'worker', publicKeyPem: keys.publicKeyPem });
    const submitted = coordinator.submitJob({ tool: 'git_push', args: {} }).job;
    const lease = coordinator.leaseJob(worker.token)!.job.lease!;
    coordinator.acknowledgeJob(worker.token, submitted.id, lease.id, lease.fencingToken);
    const path = join(coordinator.root, 'coordinator.json');
    const stale = JSON.parse(readFileSync(path, 'utf8'));
    const rotated = coordinator.rotateWorkerToken(worker.worker.id);
    // Reproduce a record from the pre-fix coordinator: rotation persisted the next
    // token generation without closing the previous generation's live lease.
    const current = JSON.parse(readFileSync(path, 'utf8'));
    current.jobs = stale.jobs;
    writeFileSync(path, JSON.stringify(current));
    const reloaded = new DistributedCoordinator(root, { now: () => now });
    expect(() => reloaded.authorizeLease(rotated.token, submitted.id, lease.id, lease.fencingToken)).toThrow(/stale|mismatched/i);
    expect(reloaded.recoverExpiredLeases()).toEqual({ requeued: [], blocked: [submitted.id] });
    expect(reloaded.getJob(submitted.id)).toMatchObject({ state: 'blocked' });
    expect(reloaded.leaseJob(rotated.token)).toBeNull();
  });

  it('cannot revive a lease crossing its expiration during heartbeat', () => {
    const worker = coordinator.registerWorker({ name: 'worker', publicKeyPem: workerKeys().publicKeyPem });
    const submitted = coordinator.submitJob({ tool: 'git_push', args: {} }).job;
    const lease = coordinator.leaseJob(worker.token, 2_000)!.job.lease!;
    coordinator.acknowledgeJob(worker.token, submitted.id, lease.id, lease.fencingToken);
    let reads = 0;
    const crossing = new DistributedCoordinator(root, {
      // Lock, recovery, token authentication and lease lookup see live authority;
      // the actual heartbeat decision reaches the expired deadline.
      now: () => ++reads < 5 ? lease.expiresAt - 1 : lease.expiresAt,
    });
    expect(() => crossing.heartbeat(worker.token, submitted.id, lease.id, lease.fencingToken)).toThrow(/expired/);
    expect(coordinator.getJob(submitted.id).lease?.expiresAt).toBe(lease.expiresAt);
    now = lease.expiresAt;
    expect(coordinator.recoverExpiredLeases()).toEqual({ requeued: [], blocked: [submitted.id] });
  });

  it('rejects an active persisted lease with a missing expiration even on the read-only path', () => {
    const worker = coordinator.registerWorker({ name: 'worker', publicKeyPem: workerKeys().publicKeyPem });
    const submitted = coordinator.submitJob({ tool: 'git_push', args: {} }).job;
    const lease = coordinator.leaseJob(worker.token)!.job.lease!;
    const path = join(coordinator.root, 'coordinator.json');
    const invalid = JSON.parse(readFileSync(path, 'utf8'));
    delete invalid.jobs[0].lease.expiresAt;
    writeFileSync(path, JSON.stringify(invalid));
    expect(() => coordinator.authorizeLease(worker.token, submitted.id, lease.id, lease.fencingToken)).toThrow(/invalid|expired/i);
    expect(coordinator.recoverExpiredLeases()).toEqual({ requeued: [submitted.id], blocked: [] });
  });
});
