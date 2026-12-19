import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPolling } from '../../packages/mission-control/src/polling.js';

const old = { authorizedSessions: 10, distinctActiveCapsulePrincipalIdCount: 1 };
const current = { authorizedSessions: 2, distinctActiveCapsulePrincipalIdCount: 2 };

function mount() {
  const requests: PromiseWithResolvers<typeof old>[] = [];
  const state: { data: typeof old | null; error: unknown; loading: boolean } = {
    data: null, error: null, loading: true,
  };
  const subscribe = () => startPolling(
    () => {
      const request = Promise.withResolvers<typeof old>();
      requests.push(request);
      return request.promise;
    },
    5000,
    (data) => { Object.assign(state, { data, error: null, loading: false }); },
    (error) => { Object.assign(state, { error, loading: false }); },
  );
  return { state, requests, stop: subscribe(), subscribe };
}

describe('Mission Control overlapping GET observations', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(['data', 'error'])('ignores late %s after a newer successful count', async (late) => {
    const { state, requests, stop } = mount();
    expect(state.loading).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    requests[1]!.resolve(current);
    await vi.advanceTimersByTimeAsync(0);
    if (late === 'data') requests[0]!.resolve(old);
    else requests[0]!.reject(new Error('superseded'));
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toEqual({ data: current, error: null, loading: false });
    stop();
  });

  it('does not erase a newer refresh failure with a delayed success; recovers on the next poll', async () => {
    const { state, requests, stop } = mount();
    requests[0]!.resolve(old);
    await vi.advanceTimersByTimeAsync(10_000);
    const failure = new Error('refresh failed');
    requests[2]!.reject(failure);
    await vi.advanceTimersByTimeAsync(0);
    requests[1]!.resolve(current);
    await vi.advanceTimersByTimeAsync(5000);
    expect(state).toEqual({ data: old, error: failure, loading: false });
    requests[3]!.resolve(current);
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toEqual({ data: current, error: null, loading: false });
    stop();
  });

  it('publishes slow replies in order without waiting for a quiet interval', async () => {
    const { state, requests, stop } = mount();
    await vi.advanceTimersByTimeAsync(10_000);
    const failure = new Error('first load');
    requests[0]!.reject(failure);
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toEqual({ data: null, error: failure, loading: false });
    requests[1]!.resolve(old);
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toEqual({ data: old, error: null, loading: false });
    stop();
  });

  it('isolates a replacement effect from both late settlement paths and stops polling on unmount', async () => {
    const { state, requests, stop, subscribe } = mount();
    await vi.advanceTimersByTimeAsync(5000);
    stop(); // React cleans up the old effect when the path or reload tick changes.
    const unmount = subscribe();
    requests[2]!.resolve(current);
    await vi.advanceTimersByTimeAsync(5000);
    requests[0]!.resolve(old);
    requests[1]!.reject(new Error('previous path'));
    unmount();
    requests[3]!.reject(new Error('unmounted'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests).toHaveLength(4);
    expect(state).toEqual({ data: current, error: null, loading: false });
  });
});
