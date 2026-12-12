import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as coordinator from '../../src/distributed/coordinator.js';
import { runRemoteWorkerOnce, type RemoteWorkerRuntimeOptions } from '../../src/distributed/worker-runtime.js';

describe('worker result upload integrity', () => {
  it.each([true, false])('binds uploaded bytes before signing (matching ID: %s)', async (matching) => {
    const root = mkdtempSync(join(tmpdir(), 'ff-worker-result-'));
    const job = { id: 'job_fixture', tool: 'fixture', inputArtifacts: [], lease: { id: 'lease', fencingToken: 1 } };
    const sign = vi.spyOn(coordinator, 'signDistributedEvidence').mockReturnValue('fixture-signature');
    const routes: string[] = [];
    let digest = '';
    // All traffic and signing are local doubles. Derive the ID from the actual uploaded bytes.
    vi.stubGlobal('fetch', vi.fn(async (url: URL, options: RequestInit) => {
      const route = url.pathname.split('/').at(-1)!;
      routes.push(route);
      if (route === 'lease') return Response.json({ lease: { job, payload: { args: {} } } });
      if (route === 'ack' || route === 'fail') return Response.json({});
      if (route === 'artifacts') {
        const body = JSON.parse(String(options.body)) as { data: string };
        const bytes = Buffer.from(body.data, 'base64');
        digest = createHash('sha256').update(bytes).digest('hex');
        return Response.json({ artifact: { id: 'art_' + (matching ? digest : 'a'.repeat(64)) } });
      }
      if (route === 'complete') return Response.json({ job: { state: 'completed' } });
      throw new Error('Unexpected fixture request');
    }));
    try {
      const iteration = runRemoteWorkerOnce({
        coordinatorUrl: 'https://fixture.invalid',
        allowedTools: ['fixture'],
        projectRoot: root,
        container: { policy: { secret: { redact: (text: string) => text.replace('original', 'filtered') }, getMode: () => 'fixture' } },
        registry: { get: () => ({ audience: 'agent' }), callAgent: async () => ({ ok: true, data: 'original' }) },
      } as unknown as RemoteWorkerRuntimeOptions);
      if (matching) {
        await expect(iteration).resolves.toMatchObject({ state: 'completed', resultOk: true });
        expect(sign).toHaveBeenCalledTimes(1);
        expect(sign.mock.calls[0]![0]).toMatchObject({ resultDigest: digest, outputArtifacts: ['art_' + digest] });
        expect(routes).toEqual(['lease', 'ack', 'artifacts', 'complete']);
      } else {
        await expect(iteration).rejects.toThrow('Output artifact integrity mismatch');
        expect(sign).not.toHaveBeenCalled();
        expect(routes).toEqual(['lease', 'ack', 'artifacts', 'fail']);
      }
    } finally {
      sign.mockRestore();
      vi.unstubAllGlobals();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
