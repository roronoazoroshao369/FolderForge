import { execFile } from 'node:child_process';
import { createServer, type Socket } from 'node:net';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { GodotRuntime } from '../../packages/adapter-godot/src/runtime.js';

type ResponseLines = (id: number) => string[];

/** Real ephemeral TCP bridge: send bytes correlated to the actual request ID. */
async function withRawBridge<T>(
  reply: (id: number, socket: Socket, request: { id: number; op: string; params: Record<string, unknown> }) => void,
  call: (runtime: GodotRuntime, port: number) => Promise<T>,
  onConnect?: () => void
): Promise<T> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    onConnect?.();
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    // The adapter may close as soon as it receives its matching reply.
    socket.on('error', () => socket.destroy());
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => {
      const nl = chunk.indexOf(0x0a);
      chunks.push(nl === -1 ? chunk : chunk.subarray(0, nl));
      if (nl < 0) return;
      socket.removeAllListeners('data');
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id: number; op: string; params: Record<string, unknown>;
      };
      reply(request.id, socket, request);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    return await call(new GodotRuntime({ runtimePort: address.port }), address.port);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

function withBridge<T>(
  responseLines: ResponseLines,
  call: (runtime: GodotRuntime) => Promise<T>
): Promise<T> {
  return withRawBridge((id, socket) => socket.end(`${responseLines(id).join('\n')}\n`), call);
}

// A protocol byte bound, not a per-operation or resource inventory quota.
// 32 MiB permits the bridge's existing 20 MiB PNG plus base64 and envelope.
const FRAME_BYTES = 32 * 1024 * 1024;

const malformedReplies: Array<[string, (id: number) => string]> = [
  ['malformed JSON', () => '{broken json'],
  ['missing ID', () => JSON.stringify({ ok: true, data: 'uncorrelated' })],
  ['wrong ID', (id) => JSON.stringify({ id: id + 1, ok: true, data: 'wrong' })],
  ['string ID', (id) => JSON.stringify({ id: String(id), ok: true })],
  ['missing ok', (id) => JSON.stringify({ id, data: 'ambiguous' })],
  ['non-boolean ok', (id) => JSON.stringify({ id, ok: 'false' })],
  ['array', () => '[]'],
  ['primitive', () => '"notice"'],
  ['null', () => 'null'],
];

describe('GodotRuntime response boundary', () => {
  it.each(malformedReplies)('rejects %s without a valid matching reply before EOF', async (_name, line) => {
    const result = await withBridge((id) => [line(id)], (runtime) => runtime.send('probe', {}, 2_000));
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/connection closed before a response/) });
  });

  it.each(malformedReplies)('ignores %s before a valid response with the exact request ID', async (_name, line) => {
    const result = await withBridge(
      (id) => [line(id), JSON.stringify({ id, ok: true, data: { marker: 'matched' } })],
      (runtime) => runtime.send('probe', {}, 2_000)
    );
    expect(result).toEqual({ ok: true, data: { marker: 'matched' } });
  });

  it('preserves a matching success with absent data as null', async () => {
    const result = await withBridge((id) => [JSON.stringify({ id, ok: true })], (runtime) => runtime.getUi());
    expect(result).toEqual({ ok: true, data: null });
  });

  it('preserves a matching explicit failure with text error', async () => {
    const result = await withBridge(
      (id) => [JSON.stringify({ id, ok: false, error: 'bridge denied' })],
      (runtime) => runtime.getUi()
    );
    expect(result).toEqual({ ok: false, error: 'bridge denied' });
  });

  it('uses a structured text error if a matching failure has a malformed error field', async () => {
    const result = await withBridge(
      (id) => [JSON.stringify({ id, ok: false, error: { message: 'not text' } })],
      (runtime) => runtime.getUi()
    );
    expect(result).toEqual({ ok: false, error: 'Godot runtime op failed: get_ui' });
  });

  it('does not report the game running from an uncorrelated ping reply', async () => {
    expect(await withBridge(() => ['{"ok":true}'], (runtime) => runtime.isRunning())).toBe(false);
  });

  it('reports the game running from a matching explicit ping success', async () => {
    expect(await withBridge((id) => [JSON.stringify({ id, ok: true })], (runtime) => runtime.isRunning())).toBe(true);
  });
});

describe('GodotRuntime byte framing', () => {
  it('rejects oversized unterminated responses before waiting for EOF or timeout', async () => {
    const result = await withRawBridge(
      (_id, socket) => socket.write(Buffer.alloc(FRAME_BYTES + 1, 0x20)),
      (runtime) => runtime.send('probe', {}, 2_000)
    );
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/response frame exceeds .*bytes/) });
  });

  it('counts raw UTF-8 bytes before parsing even if a valid response follows', async () => {
    const result = await withRawBridge(
      (id, socket) => {
        socket.write(`{"id":${id + 1},"ok":true,"data":"`);
        socket.write('€'.repeat(Math.floor(FRAME_BYTES / 3) + 1));
        socket.write('"}\n');
        socket.end(`${JSON.stringify({ id, ok: true, data: 'valid but after oversized frame' })}\n`);
      },
      (runtime) => runtime.send('probe', {}, 4_000)
    );
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/response frame exceeds .*bytes/) });
  });

  it('ignores invalid UTF-8 instead of fabricating a matching success', async () => {
    const result = await withRawBridge(
      (id, socket) => {
        socket.write(`{"id":${id},"ok":true,"data":"`);
        socket.write(Buffer.from([0xc0, 0xaf]));
        socket.write('"}\n');
        socket.end(`${JSON.stringify({ id, ok: true, data: 'validated' })}\n`);
      },
      (runtime) => runtime.send('probe', {}, 2_000)
    );
    expect(result).toEqual({ ok: true, data: 'validated' });
  });

  it('does not interpret valid JSON without a terminating newline as a response', async () => {
    const result = await withRawBridge(
      (id, socket) => socket.end(JSON.stringify({ id, ok: true, data: 'truncated' })),
      (runtime) => runtime.send('probe', {}, 2_000)
    );
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/connection closed before a response/) });
  });

  it('reassembles multibyte data split across network chunks', async () => {
    const result = await withRawBridge(
      (id, socket) => {
        socket.write(`{"id":${id},"ok":true,"data":"`);
        socket.write(Buffer.from([0xe2]));
        setImmediate(() => socket.end(Buffer.from([0x82, 0xac, 0x22, 0x7d, 0x0a])));
      },
      (runtime) => runtime.send('probe', {}, 2_000)
    );
    expect(result).toEqual({ ok: true, data: '€' });
  });

  it('accepts an exact-boundary frame including the full screenshot payload and resets after a prior frame', async () => {
    const payload = Buffer.alloc(20 * 1024 * 1024, 0x21).toString('base64');
    const result = await withRawBridge(
      (id, socket) => {
        socket.write(`${JSON.stringify({ id: id + 1, ok: true, data: 'foreign' })}\n`);
        const frame = JSON.stringify({ id, ok: true, data: payload });
        socket.write(frame);
        socket.write(Buffer.alloc(FRAME_BYTES - Buffer.byteLength(frame), 0x20));
        socket.end('\n');
      },
      (runtime) => runtime.send('capture_screenshot', {}, 4_000)
    );
    expect(result.ok).toBe(true);
    expect(result.data).toBe(payload);
  });
});

describe('GodotRuntime request byte framing', () => {
  it('rejects oversized UTF-8 request frames locally before opening a connection', async () => {
    let observed = false;
    const result = await withRawBridge(
      (id, socket) => {
        observed = true;
        socket.end(`${JSON.stringify({ id, ok: true, data: 'unexpected execution' })}\n`);
      },
      (runtime) => runtime.send('probe', { text: '€'.repeat(Math.floor(FRAME_BYTES / 3) + 1) }, 6_000),
      () => { observed = true; }
    );
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/request frame exceeds .*bytes/) });
    expect(observed).toBe(false);
  });

  it('accepts exactly the byte boundary (excluding delimiter) and preserves escaped newlines and Unicode', async () => {
    const fixedId = 123456789;
    const random = vi.spyOn(Math, 'random').mockReturnValue(fixedId / 1e9);
    const overhead = Buffer.byteLength(JSON.stringify({ id: fixedId, op: 'probe', params: { text: '\nmarker' } }));
    const payloadBytes = FRAME_BYTES - overhead;
    const text = '€'.repeat(Math.floor(payloadBytes / 3)) + 'a'.repeat(payloadBytes % 3) + '\nmarker';
    try {
      const result = await withRawBridge((id, socket, request) => {
        const data = request.params.text === text ? 'matched' : request.op === 'next' ? 'next' : 'corrupted';
        socket.end(`${JSON.stringify({ id, ok: true, data })}\n`);
      }, async runtime => {
        const exact = await runtime.send('probe', { text }, 6_000);
        expect(await runtime.send('probe', { text: text + 'a' }, 6_000))
          .toMatchObject({ ok: false, error: expect.stringMatching(/request frame exceeds .*bytes/) });
        expect(await runtime.send('next', {})).toEqual({ ok: true, data: 'next' });
        return exact;
      });
      expect(result).toEqual({ ok: true, data: 'matched' });
    } finally {
      random.mockRestore();
    }
  });
});

describe('GodotRuntime request serialization', () => {
  it('returns a structured failure instead of an uncaught socket callback error for circular parameters', async () => {
    let connected = false;
    const result = await withRawBridge(
      (id, socket) => socket.end(JSON.stringify({ id, ok: true }) + '\n'),
      async (_runtime, port) => {
        const source = new URL('../../packages/adapter-godot/src/runtime.ts', import.meta.url).href;
        // The prior implementation throws from the asynchronous connect callback;
        // isolate this regression so RED cannot crash the test worker itself.
        const script = `
          import { GodotRuntime } from ${JSON.stringify(source)};
          const params = {};
          params.cycle = params;
          const runtime = new GodotRuntime({ runtimePort: ${port} });
          console.log(JSON.stringify(await runtime.send('probe', params, 2_000)));
        `;
        const child = await promisify(execFile)(process.execPath, [
          '--import', import.meta.resolve('tsx'), '--input-type=module', '--eval', script,
        ], { timeout: 6_000 });
        return JSON.parse(child.stdout);
      },
      () => { connected = true; }
    );
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/could not serialize Godot runtime request/i) });
    expect(connected).toBe(false);
  });
});
