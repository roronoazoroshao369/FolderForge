import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../src/core/types.js';
import { ProcessManager } from '../../src/managers/process-manager.js';
import { processTools } from '../../src/tools/process-tools.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const tool = processTools().find((entry) => entry.name === 'process_write')!;

function send(processes: ProcessManager, sessionId: string, signal?: AbortSignal, input = 'line') {
  const ctx = { container: { processes }, control: { signal } } as unknown as ToolContext;
  return tool.handler({ sessionId, input }, ctx);
}

async function withPipe(check: (pm: ProcessManager, id: string, stdin: NodeJS.WritableStream) => Promise<void>) {
  const pm = new ProcessManager();
  const { sessionId, channel } = pm.startIpc(process.execPath, ['-e', [
    'process.stdin.pipe(process.stdout, { end: false });',
    'setTimeout(() => process.exit(), 10000);',
  ].join(' ')], process.cwd(), 'owned pipe');
  const closed = once(channel, 'close');
  try {
    await once(channel, 'spawn');
    await check(pm, sessionId, channel.stdin!);
  } finally {
    if (channel.exitCode === null && channel.signalCode === null) channel.kill();
    await closed;
    expect(pm.hasObservedExit(sessionId)).toBe(true);
  }
}

function controlledPipe() {
  const write = vi.fn((_text: string, _ack: (error?: Error) => void) => false);
  const stdin = Object.assign(new EventEmitter(), { writable: true, write });
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 123,
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcessWithoutNullStreams);
  const pm = new ProcessManager();
  const { sessionId } = pm.startArgv('fake-pipe', [], '.', 'fake pipe');
  return { stdin, send: (signal?: AbortSignal) => send(pm, sessionId, signal, 'line\n') };
}

describe('process_write receipt', () => {
  it('refuses a finished stdin even when the real owned supervisor remains alive', () =>
    withPipe(async (pm, id, stdin) => {
      const finished = once(stdin, 'finish');
      stdin.end();
      await finished;
      expect(pm.hasObservedExit(id)).toBe(false);
      expect(await send(pm, id)).toMatchObject({ ok: false, execution: 'not_started' });
    }));

  it('delivers one line through a real pipe, preserving the success shape', () =>
    withPipe(async (pm, id) => {
      expect(await send(pm, id)).toEqual({ ok: true, data: { sent: true } });
      await expect(pm.readUntil(id, 3000)).resolves.toMatchObject({ output: 'line\n' });
    }));

  it('does not dispatch an already cancelled write', async () => {
    const pipe = controlledPipe();
    expect(await pipe.send(AbortSignal.abort())).toMatchObject({ ok: false, execution: 'not_started' });
    expect(pipe.stdin.write).not.toHaveBeenCalled();
  });

  it('waits for callback success despite backpressure and preserves one trailing newline', async () => {
    const pipe = controlledPipe();
    const settled = vi.fn();
    const result = pipe.send();
    void result.then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(pipe.stdin.write).toHaveBeenCalledWith('line\n', expect.any(Function));
    pipe.stdin.write.mock.calls[0]![1]();
    expect(await result).toEqual({ ok: true, data: { sent: true } });
  });

  it('isolates concurrent receipts and releases the shared error handler on pipe close', async () => {
    const pipe = controlledPipe();
    const cancelled = new AbortController();
    const first = pipe.send(cancelled.signal);
    const second = pipe.send();
    const third = pipe.send();
    expect(pipe.stdin.listenerCount('error')).toBe(1);
    cancelled.abort();
    expect(await first).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
    pipe.stdin.write.mock.calls[1]![1]();
    expect(await second).toMatchObject({ ok: true });
    pipe.stdin.emit('error', new Error('pipe closed'));
    expect(await third).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
    pipe.stdin.emit('close');
    expect(pipe.stdin.listenerCount('error')).toBe(0);
    expect(pipe.stdin.listenerCount('close')).toBe(0);
  });

  it.each(['callback', 'throw', 'abort', 'timeout', 'close'] as const)(
    'reports uncertain after dispatch on %s without leaking details, listeners or retrying',
    async (kind) => {
      vi.useFakeTimers();
      try {
        const pipe = controlledPipe();
        const controller = new AbortController();
        const fault = new Error('PRIVATE_PIPE_DETAIL');
        if (kind === 'throw') pipe.stdin.write.mockImplementationOnce(() => { throw fault; });
        const result = pipe.send(controller.signal);
        const ack = pipe.stdin.write.mock.calls[0]![1];
        if (kind === 'callback') ack(fault);
        if (kind === 'abort') controller.abort();
        if (kind === 'timeout') vi.advanceTimersByTime(5000);
        if (kind === 'close') pipe.stdin.emit('close');
        const receipt = await result;
        expect(receipt).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
        expect(receipt.error).toMatch(/do not retry automatically/i);
        expect(JSON.stringify(receipt)).not.toContain('PRIVATE_PIPE_DETAIL');
        expect(receipt).not.toHaveProperty('data');
        if (kind === 'abort' || kind === 'timeout') ack(fault);
        // A Writable may emit an error after the write callback, even after cancellation.
        if (kind !== 'close') {
          pipe.stdin.emit('error', fault);
          pipe.stdin.emit('close');
        }
        expect(vi.getTimerCount()).toBe(0);
        expect(pipe.stdin.listenerCount('error')).toBe(0);
        expect(pipe.stdin.listenerCount('close')).toBe(0);
        expect(pipe.stdin.write).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
