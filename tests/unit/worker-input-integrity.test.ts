import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runRemoteWorkerOnce, type RemoteWorkerRuntimeOptions } from '../../src/distributed/worker-runtime.js';

describe('worker input integrity before materialization', () => {
  const expected = Buffer.from([0, 255, 8, 23]);
  const id = 'art_' + createHash('sha256').update(expected).digest('hex');

  it.each([
    { name: 'matching binary input', payload: expected, accepted: true },
    { name: 'different bytes with the same length', payload: Buffer.from([0, 255, 8, 24]), accepted: false },
    { name: 'truncated input', payload: expected.subarray(0, 3), accepted: false },
  ])('$name', async ({ payload, accepted }) => {
    const root = mkdtempSync(join(tmpdir(), 'ff-worker-input-integrity-'));
    const job = { id: 'job_fixture', tool: 'fixture', inputArtifacts: [id], lease: { id: 'lease', fencingToken: 1 } };
    const lease = { job, payload: { args: { path: { $artifact: id } } } };
    const stop = new Error('Fixture reached the consumer');
    const callAgent = vi.fn((_name: string, _args: { path: string }) => { throw stop; });
    // Stub every response; no HTTP server, worker registration or tool execution.
    vi.stubGlobal('fetch', vi.fn(async (url: URL) => {
      if (url.pathname === '/v1/lease') return Response.json({ lease });
      if (url.pathname.endsWith('/ack') || url.pathname.endsWith('/fail')) return Response.json({});
      if (url.pathname.endsWith('/artifacts/' + id)) return new Response(new Uint8Array(payload));
      throw new Error('Unexpected fixture request');
    }));
    try {
      const iteration = runRemoteWorkerOnce({
        coordinatorUrl: 'https://fixture.invalid',
        allowedTools: ['fixture'],
        projectRoot: root,
        container: { policy: { secret: { redact: (text: string) => text } } },
        registry: { get: () => ({ audience: 'agent' }), callAgent },
      } as unknown as RemoteWorkerRuntimeOptions);
      if (accepted) {
        await expect(iteration).rejects.toBe(stop);
        expect(callAgent).toHaveBeenCalledTimes(1);
        expect(readFileSync(callAgent.mock.calls[0]![1].path)).toEqual(expected);
      } else {
        await expect(iteration).rejects.toThrow('Input artifact integrity mismatch');
        expect(callAgent).not.toHaveBeenCalled();
        expect(readdirSync(join(root, '.folderforge', 'worker-inputs', job.id))).toEqual([]);
      }
    } finally {
      vi.unstubAllGlobals();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
