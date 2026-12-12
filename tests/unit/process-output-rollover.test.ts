import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { ProcessManager } from '../../src/managers/process-manager.js';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn,
}));

const CAPACITY = 1_000_000;

function fakePreview() {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = Object.assign(new EventEmitter(), { stdout, stderr, kill: vi.fn() });
  spawn.mockReturnValueOnce(child);
  const manager = new ProcessManager();
  const { sessionId } = manager.startArgv('mock-preview', [], '.', 'synthetic preview', {}, false);
  return {
    stdout: (s: string | Buffer) => stdout.emit('data', typeof s === 'string' ? Buffer.from(s) : s),
    stderr: (s: string | Buffer) => stderr.emit('data', typeof s === 'string' ? Buffer.from(s) : s),
    read: () => manager.read(sessionId),
    peek: (limit?: number) => manager.peek(sessionId, limit),
    stop: () => manager.stop(sessionId),
    kill: () => manager.kill(sessionId),
    exit: () => child.emit('exit', null),
    close: () => child.emit('close', null),
    endStdout: () => stdout.emit('end'),
    observedExit: () => manager.hasObservedExit(sessionId),
    tail: (timeoutMs = 2_000, signal?: AbortSignal) => manager.readUntil(sessionId, timeoutMs, signal),
    // Inspect pending callbacks only in this fixture; no production diagnostics surface.
    waiting: () => Array.from(manager['sessions'].get(sessionId)!.waiters).length,
  };
}

describe('managed output across retained-buffer rollover', () => {
  it('wakes the pending tail for new stderr and drains subsequent stdout exactly once', async () => {
    const p = fakePreview();
    p.stdout('x'.repeat(CAPACITY));
    expect(p.read().cursor).toBe(CAPACITY);

    const tail = p.tail();
    p.stderr('preview port: 5173\n');
    await expect(tail).resolves.toMatchObject({ output: 'preview port: 5173\n', cursor: CAPACITY, done: false });
    expect(p.read().output).toBe('');

    p.stdout('preview rebuilt\n');
    expect(p.read()).toMatchObject({ output: 'preview rebuilt\n', cursor: CAPACITY });
    expect(p.read().output).toBe('');
  });

  it('returns retained unread output across overflow without repeating consumed text', () => {
    const p = fakePreview();
    p.stdout('x'.repeat(CAPACITY - 4));
    expect(p.read().cursor).toBe(CAPACITY - 4);
    p.stdout('WAIT');
    p.stderr('NEXT');
    expect(p.read().output).toBe('WAITNEXT');
    expect(p.read().output).toBe('');
  });

  it('returns the full retained suffix when one write evicts the entire consumed prefix', () => {
    const p = fakePreview();
    p.stdout('before');
    expect(p.read()).toMatchObject({ output: 'before', cursor: 6 });
    p.stderr('x'.repeat(CAPACITY) + 'end');
    const drained = p.read();
    expect(drained.output.length).toBe(CAPACITY);
    expect(drained.output.endsWith('end')).toBe(true);
    expect(drained.cursor).toBe(CAPACITY);
    expect(p.read().output).toBe('');
  });
});

describe('managed output while termination is pending', () => {
  it.each(['stop', 'kill'] as const)('wakes on %s but waits for observed exit before reporting done', async (action) => {
    const p = fakePreview();
    const pending = p.tail();
    p[action]();
    expect(p.observedExit()).toBe(false);
    await expect(pending).resolves.toMatchObject({ status: 'killed', output: '', done: false });

    const trailing = p.tail();
    p.stderr('shutting down\n');
    await expect(trailing).resolves.toMatchObject({ status: 'killed', output: 'shutting down\n', done: false });

    const terminal = p.tail();
    p.exit();
    expect(p.observedExit()).toBe(true);
    await expect(terminal).resolves.toMatchObject({ status: 'killed', output: '', done: false });
    const closed = p.tail();
    p.close();
    await expect(closed).resolves.toMatchObject({ status: 'killed', output: '', done: true });
  });
});

describe('managed output while the supervisor is quiet', () => {
  it.each(['timeout', 'abort'] as const)('detaches only the settled %s tail before the next output', async (reason) => {
    vi.useFakeTimers();
    try {
      const p = fakePreview();
      const active = p.tail();
      for (let i = 0; i < 4; i++) {
        const signal = new AbortController();
        const pending = p.tail(10, signal.signal);
        expect(p.waiting()).toBe(2);
        if (reason === 'timeout') vi.advanceTimersByTime(10);
        else signal.abort();
        await expect(pending).resolves.toMatchObject({ output: '', done: false });
        expect(p.waiting()).toBe(1);
      }
      const other = p.tail();
      p.stdout('after silence');
      await expect(active).resolves.toMatchObject({ output: 'after silence', done: false });
      await expect(other).resolves.toMatchObject({ output: '', done: false });
      expect(p.waiting()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('managed output between supervisor exit and pipe closure', () => {
  it('delivers late stdout and stderr exactly once before the final close wakes the tail', async () => {
    const p = fakePreview();
    const exit = p.tail();
    p.exit();
    expect(p.observedExit()).toBe(true);
    await expect(exit).resolves.toMatchObject({ status: 'exited', done: false, output: '' });

    const pending = p.tail();
    expect(p.waiting()).toBe(1);
    p.stdout('after exit');
    await expect(pending).resolves.toMatchObject({ output: 'after exit', done: false });
    p.stderr('last line');
    p.close();
    await expect(p.tail()).resolves.toMatchObject({ output: 'last line', done: true });
    await expect(p.tail()).resolves.toMatchObject({ output: '', done: true });
    expect(p.waiting()).toBe(0);
  });

  it('keeps polls bounded and cancellable when another process holds a pipe open', async () => {
    vi.useFakeTimers();
    try {
      const p = fakePreview();
      p.exit();
      const timed = p.tail(10);
      expect(p.waiting()).toBe(1);
      vi.advanceTimersByTime(10);
      await expect(timed).resolves.toMatchObject({ output: '', done: false });
      const controller = new AbortController();
      const cancelled = p.tail(100, controller.signal);
      controller.abort();
      await expect(cancelled).resolves.toMatchObject({ output: '', done: false });
      expect(p.waiting()).toBe(0);
      const closing = p.tail();
      p.close();
      await expect(closing).resolves.toMatchObject({ output: '', done: true });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('managed process UTF-8 output', () => {
  it.each(['stdout', 'stderr'] as const)('omits a split leading surrogate pair in retained %s', async (stream) => {
    const p = fakePreview();
    const body = 'x'.repeat(CAPACITY - 1);
    p[stream]('🌊' + body);
    const first = await p.tail();
    expect(first.output.length).toBe(body.length);
    expect(first.output).toBe(body);
    expect(first.cursor).toBe(CAPACITY - 1);
    p[stream]('!');
    expect(p.read()).toMatchObject({ output: '!', cursor: CAPACITY });
    expect(p.read().output).toBe('');
  });

  it('rebases a consumed cursor by the entire clipped pair without skipping new text', () => {
    const p = fakePreview();
    p.stdout('🌊' + 'x'.repeat(CAPACITY - 2));
    expect(p.read().output.startsWith('🌊')).toBe(true);
    p.stderr('A');
    expect(p.read()).toMatchObject({ output: 'A', cursor: CAPACITY - 1 });
    p.stdout('🌊');
    expect(p.read()).toMatchObject({ output: '🌊', cursor: CAPACITY });
    expect(p.read().output).toBe('');
  });

  it('clips a passive peek at a character boundary without consuming the original output', () => {
    const p = fakePreview();
    const body = 'x'.repeat(15_999);
    p.stdout('🌊' + body);
    expect(p.peek().output.length).toBe(body.length);
    expect(p.peek().output).toBe(body);
    expect(p.peek(Infinity).output).toBe('🌊' + body);
    expect(p.read().output).toBe('🌊' + body);
    expect(p.read().output).toBe('');
  });

  it('decodes split stdout and stderr independently without waking for a partial character', async () => {
    const p = fakePreview();
    const first = p.tail();
    const stdout = Buffer.from('🌊');
    const stderr = Buffer.from('ệ');
    p.stdout(stdout.subarray(0, 2));
    p.stderr(stderr.subarray(0, 1));
    expect(p.waiting()).toBe(1);
    p.stderr(stderr.subarray(1));
    await expect(first).resolves.toMatchObject({ output: 'ệ', done: false });
    p.stdout(stdout.subarray(2));
    expect(p.read()).toMatchObject({ output: '🌊', cursor: 3 });
    expect(p.read().output).toBe('');
  });

  it('preserves an unread split character as the consumed buffer rolls over', () => {
    const p = fakePreview();
    p.stdout('x'.repeat(CAPACITY));
    expect(p.read().cursor).toBe(CAPACITY);
    const bytes = Buffer.from('界');
    p.stdout(bytes.subarray(0, 1));
    expect(p.read().output).toBe('');
    p.stdout(bytes.subarray(1));
    expect(p.read()).toMatchObject({ output: '界', cursor: CAPACITY });
    expect(p.read().output).toBe('');
  });

  it('flushes a truncated pipe on its own end without duplicating it on child close', async () => {
    const p = fakePreview();
    p.stdout(Buffer.from([0xf0, 0x9f]));
    p.stderr(Buffer.from([0xc3]));
    p.endStdout();
    expect(p.read().output).toBe('\uFFFD');
    p.stderr(Buffer.from([0xa9]));
    p.exit();
    p.close();
    await expect(p.tail()).resolves.toMatchObject({ output: 'é', done: true });
  });

  it('allows late continuation after exit and flushes incomplete bytes exactly once on close', async () => {
    const p = fakePreview();
    const bytes = Buffer.from('☕');
    p.stdout(bytes.subarray(0, 2));
    p.stderr(Buffer.from([0xe2, 0x82]));
    p.exit();
    expect(p.read().output).toBe('');
    p.stdout(bytes.subarray(2));
    expect(p.read().output).toBe('☕');
    const pending = p.tail();
    p.close();
    await expect(pending).resolves.toMatchObject({ output: '\uFFFD', done: true });
    await expect(p.tail()).resolves.toMatchObject({ output: '', done: true });
  });
});
