import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopChild } from '../../scripts/package-smoke-child-stop.mjs';

const child = () => Object.assign(new EventEmitter(), { exitCode: null as number | null, kill: vi.fn() });

describe('package smoke child shutdown', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('clears the pending deadline after a prompt child exit', async () => {
    const proc = child();
    const stopping = stopChild(proc);
    expect(proc.kill.mock.calls).toEqual([['SIGTERM']]);
    expect(vi.getTimerCount()).toBe(1);
    proc.emit('exit', null, 'SIGTERM');
    await stopping;
    expect(vi.getTimerCount()).toBe(0);
    expect(proc.kill.mock.calls).toEqual([['SIGTERM']]);
  });

  it('keeps a referenced full three-second deadline before force-stopping a live child', async () => {
    const proc = child();
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const stopping = stopChild(proc);
    expect(timer.mock.results[0]!.value.hasRef()).toBe(true);
    await vi.advanceTimersByTimeAsync(2999);
    expect(proc.kill.mock.calls).toEqual([['SIGTERM']]);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(proc.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
  });

  it('does nothing for an absent or already exited child', async () => {
    const proc = child();
    proc.exitCode = 0;
    await stopChild(undefined);
    await stopChild(proc);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
