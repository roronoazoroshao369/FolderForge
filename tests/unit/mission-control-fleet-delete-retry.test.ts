import { describe, expect, it, vi } from 'vitest';

import { fleetDeleteRetryChoices, retryFleetDeletion } from '../../packages/mission-control/src/fleet-delete-retry.js';

const first = 'flt_00000001';
const second = 'flt_00000002';
const other = 'flt_00000003';

describe('confirmed Fleet deletion retry', () => {
  it('only offers retained failed IDs from the last deletion, never newer entries or stale data', () => {
    const failures = [
      { id: first, error: 'stop not verified' },
      { id: second, error: 'profile busy' },
    ];
    expect(fleetDeleteRetryChoices(failures, [{ id: second }, { id: other }], false))
      .toEqual([second]);
    expect(fleetDeleteRetryChoices(failures, [{ id: first }], true)).toEqual([]);
  });

  it('refreshes before sending requests and does not add unselected instances', async () => {
    const order: string[] = [];
    const inventory = async () => {
      order.push('refresh');
      return [{ id: first }, { id: second }, { id: other }];
    };
    const remove = vi.fn(async (id: string) => {
      order.push(id);
      return { ok: true, deleted: [id], failed: [], remaining: [first, other] };
    });
    expect(await retryFleetDeletion([second], inventory, remove)).toEqual({
      deleted: [second], failed: [],
    });
    expect(order).toEqual(['refresh', second]);
  });

  it('makes no request when any confirmed ID is missing or refresh is unavailable', async () => {
    const remove = vi.fn();
    await expect(retryFleetDeletion([first, second], async () => [{ id: first }], remove)).rejects
      .toThrow(/inventory changed/i);
    await expect(retryFleetDeletion([first], async () => { throw new Error('offline'); }, remove))
      .rejects.toThrow('offline');
    expect(remove).not.toHaveBeenCalled();
  });

  it('continues after an independent refusal and never treats a foreign receipt as deleted', async () => {
    const remove = vi.fn(async (id: string) => {
      if (id === first) return { ok: false, deleted: [], failed: [{ id, error: 'termination unverified' }], remaining: [first, second, other] };
      if (id === second) return { ok: true, deleted: [first], failed: [], remaining: [other] };
      return { ok: true, deleted: [id], failed: [], remaining: [first, second] };
    });
    expect(await retryFleetDeletion([first, second, other], async () =>
      [{ id: first }, { id: second }, { id: other }], remove)).toEqual({
      deleted: [other], failed: [
        { id: first, error: 'termination unverified' },
        { id: second, error: expect.stringMatching(/not verified/i) },
      ],
    });
    expect(remove.mock.calls).toEqual([[first], [second], [other]]);
  });

  it('rejects an empty, duplicate, or invalid selection before even reading inventory', async () => {
    const read = vi.fn();
    const remove = vi.fn();
    for (const ids of [[], [first, first], ['anything']]) {
      await expect(retryFleetDeletion(ids, read, remove)).rejects.toThrow(/select/i);
    }
    expect(read).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});
