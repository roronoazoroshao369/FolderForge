import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Real Godot runtime proof, not a mock of the GDScript protocol. Explicitly
// supply an installed native Godot 4.x executable; CI without Godot skips
// this opt-in suite. If provided, startup/test failures are never skipped.
const GODOT = process.env.FOLDERFORGE_TEST_GODOT;
const FRAME_BYTES = 32 * 1024 * 1024;

interface Reply {
  id?: number;
  ok: boolean;
  data?: unknown;
  error?: string;
}

function request(id: number, op = 'ping', params: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({ id, op, params }) + '\n');
}

async function until(predicate: () => boolean, timeoutMs: number, description: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(description);
    await delay(15);
  }
}

class Peer {
  private readonly replies: Reply[] = [];
  private pending = '';
  closed = false;

  constructor(readonly socket: Socket) {
    // Peer closure/reset is an expected outcome for invalid protocol frames.
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { this.closed = true; });
    socket.setNoDelay(true);
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.pending += chunk;
      let nl = this.pending.indexOf('\n');
      while (nl !== -1) {
        const line = this.pending.slice(0, nl);
        this.pending = this.pending.slice(nl + 1);
        this.replies.push(JSON.parse(line) as Reply);
        nl = this.pending.indexOf('\n');
      }
    });
  }

  async read(timeoutMs = 3000): Promise<Reply> {
    await until(
      () => this.replies.length > 0 || this.closed,
      timeoutMs,
      'Native bridge did not return a response before the deadline',
    );
    const reply = this.replies.shift();
    if (!reply) throw new Error('Native bridge closed before a response');
    return reply;
  }
}

async function connect(port: number): Promise<Peer> {
  const socket = createConnection({ host: '127.0.0.1', port });
  const peer = new Peer(socket);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return peer;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function withPeer<T>(port: number, operation: (peer: Peer) => Promise<T>): Promise<T> {
  const peer = await connect(port);
  try {
    return await operation(peer);
  } finally {
    peer.socket.destroy();
  }
}

async function ping(port: number): Promise<Reply> {
  return withPeer(port, async peer => {
    peer.socket.write(request(99));
    return peer.read();
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture TCP port');
    return address.port;
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
}

describe.skipIf(!GODOT)('native Godot addon request framing', () => {
  // The ephemeral port can be claimed between allocation and native bind.
  // Verify a per-fixture scene identity on each test connection before sending
  // adversarial traffic, especially the live state mutation negative.
  const rootName = `FFFraming_${randomUUID().replaceAll('-', '')}`;
  const rootPath = `/root/${rootName}`;
  let project: string | undefined;
  let child: ChildProcess | undefined;
  let port: number;
  let output = '';
  let spawnFailure: Error | undefined;

  async function proveFixture(peer: Peer): Promise<void> {
    peer.socket.write(request(97, 'get_node_info', { path: rootPath }));
    expect(await peer.read()).toMatchObject({ id: 97, ok: true, data: { name: rootName, path: rootPath } });
    peer.socket.write(request(98, 'get_logs'));
    const logs = await peer.read();
    expect(logs).toMatchObject({ id: 98, ok: true, data: expect.any(Array) });
    expect((logs.data as string[]).join('\n')).toContain(`FolderForge bridge listening on 127.0.0.1:${port}`);
  }

  async function withFixturePeer<T>(operation: (peer: Peer) => Promise<T>): Promise<T> {
    return withPeer(port, async peer => {
      await proveFixture(peer);
      return operation(peer);
    });
  }

  beforeAll(async () => {
    project = mkdtempSync(join(tmpdir(), 'ff-godot-framing-'));
    const addonDir = join(project, 'addons', 'folderforge_bridge');
    mkdirSync(addonDir, { recursive: true });
    cpSync(new URL('../../addons/folderforge_bridge/runtime_bridge.gd', import.meta.url), join(addonDir, 'runtime_bridge.gd'));
    writeFileSync(join(project, 'project.godot'), `config_version=5
[application]
config/name="FolderForge native framing fixture"
run/main_scene="res://main.tscn"
config/features=PackedStringArray("4.2", "GL Compatibility")
[autoload]
FolderForgeBridge="*res://addons/folderforge_bridge/runtime_bridge.gd"
[rendering]
renderer/rendering_method="gl_compatibility"
`);
    writeFileSync(join(project, 'main.tscn'), `[gd_scene format=3]
[node name="${rootName}" type="Node"]
[node name="€" type="Node" parent="."]
[node name="MutationTarget" type="Node" parent="."]
`);
    port = await freePort();
    child = spawn(GODOT!, ['--headless', '--max-fps', '240', '--path', project], {
      env: {
        ...process.env,
        FOLDERFORGE_RUNTIME_PORT: String(port),
        XDG_DATA_HOME: join(project, '.data'),
        XDG_CONFIG_HOME: join(project, '.config'),
        XDG_CACHE_HOME: join(project, '.cache'),
        APPDATA: join(project, '.appdata'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.on('error', error => { spawnFailure = error; });
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_384); });
    }
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      if (spawnFailure) throw spawnFailure;
      if (child.exitCode !== null) break;
      try {
        await withFixturePeer(async () => {});
        return;
      } catch {
        // Godot is still starting.
      }
      await delay(100);
    }
    throw new Error(`Real native Godot addon did not answer ping: ${output}`);
  }, 20_000);

  afterAll(async () => {
    try {
      if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill();
        try {
          await until(() => child!.exitCode !== null || child!.signalCode !== null, 3000, 'Godot fixture did not exit');
        } catch {
          child.kill('SIGKILL');
          await until(() => child!.exitCode !== null || child!.signalCode !== null, 3000, 'Godot fixture did not exit after escalation');
        }
      }
    } finally {
      if (project) rmSync(project, { recursive: true, force: true });
    }
  }, 10_000);

  it('preserves a UTF-8 node name split across native TCP reads', async () => {
    const frame = request(1, 'get_node_info', { path: `${rootPath}/€` });
    const split = frame.indexOf(Buffer.from('€')) + 1;
    await withFixturePeer(async peer => {
      peer.socket.write(frame.subarray(0, split));
      // A successful native ping on another connection proves the game is
      // processing frames while the first (incomplete) request is pending.
      expect(await ping(port)).toMatchObject({ id: 99, ok: true });
      await delay(100);
      peer.socket.write(frame.subarray(split));
      expect(await peer.read()).toMatchObject({ id: 1, ok: true, data: { name: '€' } });
    });
  });

  it('rejects malformed UTF-8 before dispatch and preserves the next valid frame', async () => {
    const target = `${rootPath}/MutationTarget`;
    const invalid = Buffer.concat([
      Buffer.from(`{"id":2,"op":"set_property","params":{"path":"${target}","property":"name","value":"Tampered","ignored":"`),
      Buffer.from([0xc0, 0xaf]),
      Buffer.from('"}}\n'),
    ]);
    await withFixturePeer(async peer => {
      peer.socket.write(Buffer.concat([invalid, request(3, 'get_node_info', { path: target })]));
      expect(await peer.read()).toMatchObject({ ok: false });
      expect(await peer.read()).toMatchObject({ id: 3, ok: true, data: { name: 'MutationTarget' } });
    });
  });

  it('disconnects oversized unterminated requests before dispatch or EOF', async () => {
    await withFixturePeer(async peer => {
      peer.socket.write(Buffer.alloc(FRAME_BYTES + 1, 0x20));
      // The sender remains open; closure must be the addon's decision.
      await until(() => peer.closed, 12_000, 'Native bridge failed to close an oversized unterminated frame');
      expect(peer.closed).toBe(true);
    });
    expect(await ping(port)).toMatchObject({ id: 99, ok: true });
  }, 20_000);

  it('accepts an exact-boundary frame and a following valid frame on the same connection', async () => {
    const frame = request(4);
    const padding = Buffer.alloc(FRAME_BYTES - (frame.length - 1), 0x20);
    await withFixturePeer(async peer => {
      peer.socket.write(padding);
      peer.socket.write(Buffer.concat([frame, request(5)]));
      expect(await peer.read(15_000)).toMatchObject({ id: 4, ok: true });
      expect(await peer.read()).toMatchObject({ id: 5, ok: true });
    });
  }, 20_000);
});
