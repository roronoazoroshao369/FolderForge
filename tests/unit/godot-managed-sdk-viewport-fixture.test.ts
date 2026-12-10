import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManagedFixtureRunObservation } from '../integration/godot-managed-sdk-viewport-fixture.js';

const root = '/tmp/private-fixture/project';
const original = { sessionId: 'proc_a1b2c3d4', pid: 6789, cwd: root, startedAt: 42 };
type Row = Omit<typeof original, 'pid'> & { pid: number | undefined };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const rows: Row[] = [];
  const hasObservedExit = vi.fn((_id: string) => false);
  const observation = new ManagedFixtureRunObservation({ list: () => rows, hasObservedExit }, root);
  return { rows, hasObservedExit, observation };
}
afterEach(() => vi.useRealTimers());

describe('managed SDK fixture: passive single-dispatch ownership and teardown', () => {
  it('refuses a nonempty baseline and noncanonical paths', () => {
    const old = { list: () => [original], hasObservedExit: () => true };
    expect(() => new ManagedFixtureRunObservation(old, root)).toThrow('start empty');
    for (const path of ['relative', '/', root + '/', root + '/../project', root + '\0']) {
      expect(() => new ManagedFixtureRunObservation(old, path)).toThrow('canonical');
    }
  });

  it('waits for real dispatch settlement even if a session is already visible and the SDK receipt was lost', async () => {
    vi.useFakeTimers();
    const { rows, observation } = fixture();
    const finish = deferred();
    const launch = observation.trackRegistryLaunch(async () => {
      rows.push(original);
      await finish.promise;
      throw new Error('fixture response lost');
    });
    const failedLaunch = expect(launch).rejects.toThrow('response lost');
    const found = vi.fn();
    const identify = observation.identify().then(found);
    await vi.advanceTimersByTimeAsync(100);
    expect(found).not.toHaveBeenCalled();
    finish.resolve();
    await failedLaunch;
    await vi.advanceTimersByTimeAsync(25);
    await identify;
    expect(found).toHaveBeenCalledWith(original);
  });

  it('waits across an empty snapshot for a late server dispatch, without relaunching', async () => {
    vi.useFakeTimers();
    const { rows, observation } = fixture();
    const identify = observation.identify(original.sessionId);
    await vi.advanceTimersByTimeAsync(100);
    await observation.trackRegistryLaunch(async () => { rows.push(original); });
    const duplicate = vi.fn(async () => {});
    await expect(observation.trackRegistryLaunch(duplicate)).rejects.toThrow('Duplicate');
    expect(duplicate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25);
    await expect(identify).resolves.toEqual(original);
  });

  it('closes an undispatched launch at the deadline instead of treating an empty manager as safe', async () => {
    vi.useFakeTimers();
    const { observation } = fixture();
    const rejected = expect(observation.identify()).rejects.toThrow('did not settle');
    await vi.advanceTimersByTimeAsync(3_100);
    await rejected;
    const late = vi.fn(async () => {});
    await expect(observation.trackRegistryLaunch(late)).rejects.toThrow('closed');
    expect(late).not.toHaveBeenCalled();
  });

  it('does not clear teardown if a dispatched launch spawns only after the observation deadline', async () => {
    vi.useFakeTimers();
    const { observation, rows } = fixture();
    const finish = deferred();
    const launch = observation.trackRegistryLaunch(async () => { await finish.promise; rows.push(original); });
    const rejected = expect(observation.identify()).rejects.toThrow('did not settle');
    await vi.advanceTimersByTimeAsync(3_100);
    await rejected;
    finish.resolve();
    await launch;
    await expect(observation.identify()).rejects.toThrow('already failed');
    const probe = vi.fn(() => 'absent' as const);
    await expect(observation.verifyRetired(probe)).rejects.toThrow('not identified');
    expect(probe).not.toHaveBeenCalled();
  });

  it.each<[string, Row[]]>([
    ['none', []], ['multiple', [original, { ...original, sessionId: 'proc_deadbeef' }]],
    ['another cwd', [{ ...original, cwd: root + '-other' }]],
    ['noncanonical cwd', [{ ...original, cwd: root + '/sub/..' }]],
    ['missing PID', [{ ...original, pid: undefined }]], ['PID 1', [{ ...original, pid: 1 }]],
    ['negative PID', [{ ...original, pid: -23 }]], ['out-of-range PID', [{ ...original, pid: 2 ** 32 }]],
    ['malformed ID', [{ ...original, sessionId: 'not-a-session' }]],
  ])('rejects settled ownership with %s', async (_label, entries) => {
    const { rows, observation } = fixture();
    await observation.trackRegistryLaunch(async () => { rows.push(...entries); });
    await expect(observation.identify()).rejects.toThrow('No unique');
  });

  it('does not fall back to manager ownership after a mismatched receipt', async () => {
    const { rows, observation } = fixture();
    await observation.trackRegistryLaunch(async () => { rows.push(original); });
    await expect(observation.identify('proc_deadbeef')).rejects.toThrow('receipt');
    await expect(observation.identify()).rejects.toThrow('already failed');
  });

  it('invalidates an already polling identify when a concurrent receipt is inconsistent', async () => {
    vi.useFakeTimers();
    const { rows, observation } = fixture();
    const mismatch = expect(observation.identify('proc_deadbeef')).rejects.toThrow('receipt');
    const pending = expect(observation.identify()).rejects.toThrow('already failed');
    await observation.trackRegistryLaunch(async () => { rows.push(original); });
    await vi.advanceTimersByTimeAsync(25);
    await Promise.all([mismatch, pending]);
  });

  it('invalidates an already polling retirement before any new group probe', async () => {
    vi.useFakeTimers();
    const { rows, observation, hasObservedExit } = fixture();
    await observation.trackRegistryLaunch(async () => { rows.push(original); });
    await observation.identify();
    const probe = vi.fn(() => 'absent' as const);
    const pending = expect(observation.verifyRetired(probe)).rejects.toThrow('already failed');
    await expect(observation.identify('proc_deadbeef')).rejects.toThrow('receipt');
    hasObservedExit.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(25);
    await pending;
    expect(probe).not.toHaveBeenCalled();
  });

  it('requires an observed supervisor exit followed by absence of its own group', async () => {
    vi.useFakeTimers();
    const { rows, observation, hasObservedExit } = fixture();
    await observation.trackRegistryLaunch(async () => { rows.push(original); });
    await observation.identify(original.sessionId);
    let group: 'present' | 'absent' = 'present';
    const probe = vi.fn((_pgid: number) => group);
    const done = vi.fn();
    const check = observation.verifyRetired(probe).then(done);
    await vi.advanceTimersByTimeAsync(50);
    expect(probe).not.toHaveBeenCalled();
    hasObservedExit.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(done).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledWith(original.pid);
    expect(hasObservedExit).toHaveBeenCalledWith(original.sessionId);
    group = 'absent';
    await vi.advanceTimersByTimeAsync(25);
    await check;
    expect(done).toHaveBeenCalledOnce();
  });

  it('fails closed on an indeterminate group check or a surviving group', async () => {
    vi.useFakeTimers();
    const { rows, observation, hasObservedExit } = fixture();
    await observation.trackRegistryLaunch(async () => { rows.push(original); });
    await observation.identify();
    hasObservedExit.mockReturnValue(true);
    await expect(observation.verifyRetired(() => 'unknown')).rejects.toThrow('Cannot verify');
    const rejected = expect(observation.verifyRetired(() => 'present')).rejects.toThrow('not both observed');
    await vi.advanceTimersByTimeAsync(3_100);
    await rejected;
  });

  it('refuses a changed supervisor before probing any group', async () => {
    const { rows, observation, hasObservedExit } = fixture();
    await observation.trackRegistryLaunch(async () => { rows.push(original); });
    await observation.identify();
    rows[0] = { ...original, startedAt: original.startedAt + 1 };
    const probe = vi.fn(() => 'absent' as const);
    await expect(observation.verifyRetired(probe)).rejects.toThrow('identity changed');
    expect(hasObservedExit).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });
});
