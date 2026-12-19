import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { GodotRuntime } from '../../packages/adapter-godot/src/runtime.js';

const secret = randomBytes(32).toString('hex');
function mac(label: string, client: string, server: string, payload = '') {
  return createHmac('sha256', secret).update(`FFG1 ${label} ${client} ${server}\n`).update(payload).digest('hex');
}

async function withListener<T>(handler: (socket: Socket, line: string) => void, call: (port: number) => Promise<T>) {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    let pending = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      pending += chunk;
      for (let offset = pending.indexOf('\n'); offset >= 0; offset = pending.indexOf('\n')) {
        const line = pending.slice(0, offset);
        pending = pending.slice(offset + 1);
        handler(socket, line);
      }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    return await call(address.port);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

describe('GodotRuntime strict authenticated transport', () => {
  it('does not send an operation to an unsigned legacy listener, even if it claims success', async () => {
    const lines: string[] = [];
    const result = await withListener((socket, line) => {
      lines.push(line);
      socket.end('{"id":1,"ok":true,"data":"fake"}\n');
    }, port => new GodotRuntime({ runtimePort: port }, '127.0.0.1', secret).send('set_property', { value: 'private' }));
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/authentication failed/) });
    expect(lines).toEqual([expect.stringMatching(/^FFG1 HELLO [0-9a-f]{64}$/)]);
  });

  it.each([true, false])('verifies exact authenticated response payload (tampered=%s)', async tampered => {
    const lines: string[] = [];
    const serverNonce = randomBytes(32).toString('hex');
    let client = '';
    let observedProof = '';
    let expectedProof = '';
    const result = await withListener((socket, line) => {
      lines.push(line);
      if (lines.length === 1) {
        client = line.slice(11);
        socket.write(`FFG1 CHALLENGE ${serverNonce} ${mac('challenge', client, serverNonce)}\n`);
      } else if (lines.length === 2) {
        observedProof = line;
      } else {
        expectedProof = 'FFG1 REQUEST ' + mac('request', client, serverNonce, line);
        const req = JSON.parse(line);
        const payload = JSON.stringify({ id: req.id, ok: true, data: 'validated' });
        const actual = tampered ? payload.replace('validated', 'tampered') : payload;
        socket.end(`FFG1 RESPONSE ${mac('response', client, serverNonce, payload)}\n${actual}\n`);
      }
    }, port => new GodotRuntime({ runtimePort: port }, '127.0.0.1', secret).send('ping', {}));
    expect(observedProof).toBe(expectedProof);
    if (tampered) expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/authentication failed/) });
    else expect(result).toEqual({ ok: true, data: 'validated' });
  });

  it('does not dispatch after a run is retired while awaiting a valid challenge', async () => {
    let current = true;
    const lines: string[] = [];
    const nonce = randomBytes(32).toString('hex');
    const result = await withListener((socket, line) => {
      lines.push(line);
      if (lines.length > 1) return;
      const client = line.slice(11);
      current = false;
      socket.write(`FFG1 CHALLENGE ${nonce} ${mac('challenge', client, nonce)}\n`);
    }, port => new GodotRuntime({ runtimePort: port }, '127.0.0.1', secret, () => current).send('set_property', { value: 'private' }));
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/retired before request dispatch/) });
    expect(lines).toHaveLength(1);
  });


  it('never writes an operation if the authority lookup outlasts the transport deadline', async () => {
    const lines: string[] = [];
    const nonce = randomBytes(32).toString('hex');
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const result = await withListener((socket, line) => {
      lines.push(line);
      if (lines.length > 1) return;
      const client = line.slice(11);
      socket.write(`FFG1 CHALLENGE ${nonce} ${mac('challenge', client, nonce)}\n`);
    }, async port => {
      const result = await new GodotRuntime({ runtimePort: port }, '127.0.0.1', secret, () => true, () => pending)
        .send('set_property', { value: 'private' }, 500);
      release();
      await new Promise<void>(resolve => setImmediate(resolve));
      return result;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/timed out/) });
    expect(lines).toHaveLength(1);
  });


  it('withholds a verified response and reports uncertainty if its broker check times out', async () => {
    const lines: string[] = [];
    const nonce = randomBytes(32).toString('hex');
    let client = '';
    let validations = 0;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const result = await withListener((socket, line) => {
      lines.push(line);
      if (lines.length === 1) {
        client = line.slice(11);
        socket.write(`FFG1 CHALLENGE ${nonce} ${mac('challenge', client, nonce)}\n`);
      } else if (lines.length === 3) {
        const payload = JSON.stringify({ id: JSON.parse(line).id, ok: true, data: 'private' });
        socket.end(`FFG1 RESPONSE ${mac('response', client, nonce, payload)}\n${payload}\n`);
      }
    }, async port => {
      const result = await new GodotRuntime({ runtimePort: port }, '127.0.0.1', secret, () => true,
        async () => { if (++validations === 2) await pending; })
        .send('set_property', { value: 'private' }, 500);
      release();
      return result;
    });
    expect(lines).toHaveLength(3);
    expect(result.ok).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.error).toMatch(/timed out.*outcome may be uncertain.*do not retry automatically/i);
  });

  it.each([1, 2])('rechecks run retirement after asynchronous authority validation %s', async retireAt => {
    const lines: string[] = [];
    const nonce = randomBytes(32).toString('hex');
    let client = '';
    let current = true;
    let validations = 0;
    const result = await withListener((socket, line) => {
      lines.push(line);
      if (lines.length === 1) {
        client = line.slice(11);
        socket.write(`FFG1 CHALLENGE ${nonce} ${mac('challenge', client, nonce)}\n`);
      } else if (lines.length === 3) {
        const payload = JSON.stringify({ id: JSON.parse(line).id, ok: true, data: 'private' });
        socket.end(`FFG1 RESPONSE ${mac('response', client, nonce, payload)}\n${payload}\n`);
      }
    }, port => new GodotRuntime({ runtimePort: port }, '127.0.0.1', secret, () => current, async () => {
      if (++validations === retireAt) {
        await new Promise<void>(resolve => setImmediate(resolve));
        current = false;
      }
    }).send('set_property', { value: 'private' }));
    expect(result.ok).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.error).toMatch(retireAt === 1 ? /retired before request dispatch/ : /outcome may be uncertain/);
    expect(lines).toHaveLength(retireAt === 1 ? 1 : 3);
  });

  it.each([null, '', 'invalid'])('denies retired or invalid strict configuration %j without connecting', async key => {
    let connected = false;
    const result = await withListener((socket) => { connected = true; socket.destroy(); },
      port => new GodotRuntime({ runtimePort: port }, '127.0.0.1', key).send('ping', {}));
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/authentication failed/) });
    expect(connected).toBe(false);
  });
});
