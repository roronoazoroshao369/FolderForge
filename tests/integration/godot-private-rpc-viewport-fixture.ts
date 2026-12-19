import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { GodotRuntime, type GodotRuntimeResult } from '../../packages/adapter-godot/src/runtime.js';
import { executable, privateDisplayEnv, withTileProject } from './godot-private-viewport-fixture.js';

const LOOPBACK = '127.0.0.1';
const ACTION = 'fixture_move_right';
const CALL_MS = 1_000;
const POLL_MS = 50;
type Stage = 'before' | 'after';
type FrameCheck = (stage: Stage, bytes: Buffer) => void;
type Rpc = (op: 'ping' | 'capture_screenshot' | 'input_action', params: Record<string, unknown>) => Promise<GodotRuntimeResult<unknown>>;

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function poll<T>(sample: () => Promise<T | undefined>, milliseconds: number, message: string): Promise<T> {
  const end = Date.now() + milliseconds;
  do {
    const value = await sample();
    if (value !== undefined) return value;
    await delay(POLL_MS);
  } while (Date.now() < end);
  throw new Error(message);
}

// The only write here is one known virtual InputMap action, never a physical
// key, window event, arbitrary operation, or retry of a possibly-dispatched press.
export async function verifyTileRpc(rpc: Rpc, check: FrameCheck): Promise<void> {
  await poll(async () => {
    const reply = await rpc('ping', {});
    if (!reply.ok) return;
    const { engine, pong } = record(reply.data);
    const { major, minor, patch } = record(engine);
    if (pong !== true || major !== 4 || minor !== 7 || patch !== 2) throw new Error('Expected authenticated Godot 4.7.2');
    return true;
  }, 12_000, 'Private authenticated runtime did not become ready');
  const capture = (stage: Stage) => poll(async () => {
    const reply = await rpc('capture_screenshot', {});
    if (!reply.ok) return;
    const { pngBase64 } = record(reply.data);
    // At most 4 KiB of base64 for our 8x5 tile. Never echo responses or PNGs.
    if (typeof pngBase64 !== 'string' || !pngBase64.length || pngBase64.length > 4096) throw new Error('Invalid private tile frame');
    const bytes = Buffer.from(pngBase64, 'base64');
    if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
        bytes.readUInt32BE(16) !== 8 || bytes.readUInt32BE(20) !== 5) throw new Error('Invalid private tile PNG dimensions or signature');
    // Frame submission and completion are asynchronous. Poll only the read,
    // validating every pixel; a stale/nonmatching frame can never pass.
    try { check(stage, bytes); } catch { return; }
    return true;
  }, 4_000, 'Private ' + stage + ' viewport pixels did not match');
  const input = async (pressed: boolean) => {
    const result = await rpc('input_action', { action: ACTION, pressed });
    const data = record(result.data);
    if (!result.ok || data.action !== ACTION || data.pressed !== pressed) {
      throw new Error('Private tile input ' + (pressed ? 'press' : 'release') + ' was not acknowledged');
    }
  };
  await capture('before');
  try {
    await input(true);
    await capture('after');
  } finally {
    // Also release after an ambiguous press, before tearing down the process.
    await input(false);
  }
}

async function privatePort(): Promise<number> {
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen({ port: 0, host: LOOPBACK, exclusive: true }, resolve);
  });
  const address = reservation.address();
  await new Promise<void>((resolve, reject) => reservation.close(err => err ? reject(err) : resolve()));
  if (!address || typeof address === 'string' || address.address !== LOOPBACK || address.port === 9090 || address.port <= 1023) {
    throw new Error('Expected a private non-default ephemeral port');
  }
  // A contender for the now-unreserved port cannot answer this run's MAC.
  return address.port;
}

// Signal only the private detached group (never an inherited/ambient PID).
// Even if xvfb-run exits first, do not consider cleanup done while descendants remain.
export async function stopPrivateRpcGroup(signal: (how: 0 | 'SIGTERM' | 'SIGKILL') => boolean, pause = () => delay(50)): Promise<void> {
  if (!signal('SIGTERM')) return;
  for (let i = 0; i < 40; i++) {
    if (!signal(0)) return;
    await pause();
  }
  if (!signal('SIGKILL')) return;
  for (let i = 0; i < 20; i++) {
    if (!signal(0)) return;
    await pause();
  }
  throw new Error('Private viewport process group did not exit');
}

export async function verifyPrivateRpcViewport(binary: string | undefined, check: FrameCheck): Promise<void> {
  await withTileProject(binary, async (godot, project, root) => {
    const wrapper = executable('/usr/bin/xvfb-run');
    for (const tool of ['/usr/bin/Xvfb', '/usr/bin/xauth']) executable(tool);
    const authority = join(root, 'authority');
    writeFileSync(authority, '', { mode: 0o600, flag: 'wx' });
    const port = await privatePort();
    const key = randomBytes(32).toString('hex');
    const runtime = new GodotRuntime({ runtimePort: port }, LOOPBACK, key);
    const child = spawn(wrapper, [
      '-a', '-f', authority, '-s', '-screen 0 640x480x24 -nolisten tcp',
      godot, '--path', project, '--display-driver', 'x11', '--rendering-method', 'gl_compatibility',
      '--audio-driver', 'Dummy', '--max-fps', '60',
    ], {
      cwd: project, detached: true, stdio: 'ignore',
      env: { ...privateDisplayEnv(root), FOLDERFORGE_RUNTIME_PORT: String(port), FOLDERFORGE_RUNTIME_AUTH_SECRET: key },
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', () => reject(new Error('Could not start private viewport process')));
    });
    const pid = child.pid!;
    try {
      await verifyTileRpc((op, params) => {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('Private viewport process exited');
        return runtime.send(op, params, CALL_MS);
      }, check);
    } finally {
      await stopPrivateRpcGroup(how => {
        try { process.kill(-pid, how); return true; } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
          throw new Error('Could not signal private viewport process group');
        }
      });
    }
  }, 'rpc');
}
