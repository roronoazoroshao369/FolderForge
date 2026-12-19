import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GodotRuntime } from '../../packages/adapter-godot/src/runtime.js';

const GODOT = process.env.FOLDERFORGE_TEST_GODOT;
const secret = randomBytes(32).toString('hex');
const name = 'FFAuth_' + randomBytes(8).toString('hex');
const target = '/root/' + name + '/Target';
const mutation = JSON.stringify({ id: 1, op: 'set_property', params: { path: target, property: 'name', value: 'Tampered' } });

async function availablePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return address.port;
}

async function readLines(socket: Socket, count: number, timeout = 2_000): Promise<string[]> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const lines: string[] = [];
    const timer = setTimeout(() => finish(new Error('response timeout')), timeout);
    function finish(error?: Error) {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('close', onClose);
      if (error) reject(error); else resolve(lines);
    }
    function onClose() { finish(); }
    function onData(data: Buffer) {
      buffer += data.toString('utf8');
      for (let offset = buffer.indexOf('\n'); offset >= 0; offset = buffer.indexOf('\n')) {
        lines.push(buffer.slice(0, offset));
        buffer = buffer.slice(offset + 1);
      }
      if (lines.length >= count) finish();
    }
    socket.on('data', onData);
    socket.once('close', onClose);
  });
}

async function withPeer<T>(port: number, fn: (socket: Socket) => Promise<T>): Promise<T> {
  const socket = createConnection(port, '127.0.0.1');
  socket.on('error', () => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    return await fn(socket);
  } finally { socket.destroy(); }
}

describe.skipIf(!GODOT)('native Godot authenticated bridge', () => {
  let project: string;
  let child: ChildProcess;
  let port: number;
  let runtime: GodotRuntime;
  let output = '';
  beforeAll(async () => {
    project = mkdtempSync(join(tmpdir(), 'ff-godot-auth-'));
    const addon = join(project, 'addons', 'folderforge_bridge');
    mkdirSync(addon, { recursive: true });
    cpSync(new URL('../../addons/folderforge_bridge/runtime_bridge.gd', import.meta.url), join(addon, 'runtime_bridge.gd'));
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n[application]\nrun/main_scene="res://main.tscn"\n[autoload]\nFolderForgeBridge="*res://addons/folderforge_bridge/runtime_bridge.gd"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
    writeFileSync(join(project, 'target.gd'), 'extends Node\n@onready var bridge = get_node("/root/FolderForgeBridge")\n');
    writeFileSync(join(project, 'main.tscn'), `[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://target.gd" id="1"]\n[node name="${name}" type="Node"]\n[node name="Target" type="Node" parent="."]\nscript = ExtResource("1")\n`);
    port = await availablePort();
    child = spawn(GODOT!, ['--headless', '--max-fps', '240', '--path', project], {
      env: { ...process.env, FOLDERFORGE_RUNTIME_PORT: String(port), FOLDERFORGE_RUNTIME_AUTH_SECRET: secret,
        XDG_DATA_HOME: join(project, '.data'), XDG_CONFIG_HOME: join(project, '.config'), XDG_CACHE_HOME: join(project, '.cache') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let spawnFailure: Error | undefined;
    child.on('error', error => { spawnFailure = error; });
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => { output = (output + chunk.toString()).slice(-16384); });
    runtime = new GodotRuntime({ runtimePort: port }, '127.0.0.1', secret);
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      if (spawnFailure) throw spawnFailure;
      if (child.exitCode !== null) break;
      const result = await runtime.getNodeInfo(target);
      if (result.ok) return;
      await delay(100);
    }
    throw new Error('Authenticated native fixture could not start: ' + output);
  }, 20_000);

  afterAll(async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill();
      for (let i = 0; i < 60 && child.exitCode === null && child.signalCode === null; i++) await delay(50);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    if (project) rmSync(project, { recursive: true, force: true });
  }, 10_000);

  it('rejects legacy plaintext mutation before dispatch and keeps authenticated runtime available', async () => {
    await withPeer(port, async socket => {
      const result = readLines(socket, 1);
      socket.write(mutation + '\n');
      expect(await result).toEqual([]);
    });
    expect(await runtime.getNodeInfo(target)).toMatchObject({ ok: true, data: { name: 'Target' } });
  });

  it('does not authenticate an adapter that has the wrong run secret', async () => {
    const wrong = new GodotRuntime({ runtimePort: port }, '127.0.0.1', randomBytes(32).toString('hex'));
    expect(await wrong.isRunning()).toBe(false);
    expect(await runtime.isRunning()).toBe(true);
  });

  it('rejects a signed request whose payload has been replaced', async () => {
    await withPeer(port, async socket => {
      const client = randomBytes(32).toString('hex');
      const hello = readLines(socket, 1);
      socket.write(`FFG1 HELLO ${client}\n`);
      const [challenge] = await hello;
      const [, , server, proof] = challenge.split(' ');
      const mac = (label: string, payload = '') => createHmac('sha256', secret).update(`FFG1 ${label} ${client} ${server}\n`).update(payload).digest('hex');
      expect(proof).toBe(mac('challenge'));
      const replied = readLines(socket, 1);
      socket.write(`FFG1 REQUEST ${mac('request', JSON.stringify({ id: 1, op: 'ping', params: {} }))}\n${mutation}\n`);
      expect(await replied).toEqual([]);
    });
    expect(await runtime.getNodeInfo(target)).toMatchObject({ ok: true, data: { name: 'Target' } });
  });

  it('rejects an old request MAC on a new connection, even with the same client nonce', async () => {
    const client = randomBytes(32).toString('hex');
    const payload = JSON.stringify({ id: 2, op: 'ping', params: {} });
    const challenge = async (socket: Socket) => {
      const lines = readLines(socket, 1);
      socket.write(`FFG1 HELLO ${client}\n`);
      return (await lines)[0].split(' ')[2];
    };
    let oldNonce = '';
    let oldProof = '';
    await withPeer(port, async socket => {
      oldNonce = await challenge(socket);
      oldProof = createHmac('sha256', secret).update(`FFG1 request ${client} ${oldNonce}\n${payload}`).digest('hex');
      const response = readLines(socket, 2);
      socket.write(`FFG1 REQUEST ${oldProof}\n${payload}\n`);
      const [header, body] = await response;
      expect(header).toBe('FFG1 RESPONSE ' + createHmac('sha256', secret).update(`FFG1 response ${client} ${oldNonce}\n${body}`).digest('hex'));
      expect(JSON.parse(body)).toMatchObject({ ok: true, id: 2 });
    });
    await withPeer(port, async socket => {
      expect(await challenge(socket)).not.toBe(oldNonce);
      const response = readLines(socket, 1);
      socket.write(`FFG1 REQUEST ${oldProof}\n${payload}\n`);
      expect(await response).toEqual([]);
    });
    expect(await runtime.isRunning()).toBe(true);
  });

  it('does not expose or downgrade the bridge authentication internals via ordinary node tools', async () => {
    const result = await runtime.send('get_property', { path: '/root/FolderForgeBridge', property: '_auth_secret' });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.ok).toBe(false);
    expect(await runtime.send('get_property', { path: '/root/FolderForgeBridge', property: ':_auth_secret' })).toMatchObject({ ok: false });
    const disable = await runtime.send('set_property', { path: '/root/FolderForgeBridge', property: '_auth_required', value: false });
    expect(disable.ok).toBe(false);
    const erase = await runtime.send('set_property', { path: '/root/FolderForgeBridge', property: '_auth_secret', value: '' });
    expect(erase.ok).toBe(false);
    expect(await runtime.send('get_property', { path: target, property: 'bridge:_auth_secret' })).toMatchObject({ ok: false });
    expect(await runtime.send('set_property', { path: target, property: 'bridge:_auth_required', value: false })).toMatchObject({ ok: false });
    expect(await runtime.isRunning()).toBe(true);
    await withPeer(port, async socket => {
      const result = readLines(socket, 1);
      socket.write(mutation + '\n');
      expect(await result).toEqual([]);
    });
    expect(await runtime.getNodeInfo(target)).toMatchObject({ ok: true, data: { name: 'Target' } });
    expect(await runtime.send('set_property', { path: target, property: 'name', value: 'Verified' })).toMatchObject({ ok: true });
    expect(await runtime.getNodeInfo('/root/' + name + '/Verified')).toMatchObject({ ok: true, data: { name: 'Verified' } });
    expect(await runtime.send('set_property', { path: '/root/' + name + '/Verified', property: 'name', value: 'Target' })).toMatchObject({ ok: true });
  });
});
