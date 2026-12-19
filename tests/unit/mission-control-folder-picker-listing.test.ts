import { describe, expect, it } from 'vitest';
import { initialBrowseView, reduceBrowse } from '../../packages/mission-control/src/folder-picker-listing.js';
import type { BrowseResult } from '../../packages/mission-control/src/types.js';

function page(path: string, offset = 0, nextOffset: number | null = null): BrowseResult {
  return {
    path, parent: 'root', home: 'root', root: 'root', canGoUp: true,
    directories: [{ name: 'item' + offset, path: path + '/item' + offset }],
    offset, count: 1, total: Math.max(nextOffset ?? 0, offset) + 1, nextOffset, truncated: nextOffset !== null,
  };
}

const a = { path: 'A', offset: 0 };
const b = { path: 'B', offset: 0 };
const beginA = reduceBrowse(initialBrowseView, { type: 'start', request: a });
const knownA = reduceBrowse(beginA, { type: 'success', request: a, result: page('A', 0, 1) });

describe('Folder Picker listing evidence', () => {
  it('clears a previously selectable folder when a replacement is pending or fails, and retains its requested retry target', () => {
    const start = reduceBrowse(knownA, { type: 'start', request: b });
    expect(start.browse).toBeNull();
    const failure = reduceBrowse(start, { type: 'failure', request: b, error: 'Not available' });
    expect(failure).toMatchObject({ browse: null, pending: null, error: 'Not available', requestedPath: 'B' });
    const retry = { ...b };
    const success = reduceBrowse(reduceBrowse(failure, { type: 'start', request: retry }),
      { type: 'success', request: retry, result: page('B') });
    expect(success).toMatchObject({ browse: page('B'), pending: null, error: null });
  });

  it('lets only the latest replacement complete, even for two requests for the same path', () => {
    const newer = { ...b };
    const first = reduceBrowse(knownA, { type: 'start', request: b });
    const latest = reduceBrowse(first, { type: 'start', request: newer });
    expect(reduceBrowse(latest, { type: 'failure', request: b, error: 'old' })).toBe(latest);
    expect(reduceBrowse(latest, { type: 'success', request: b, result: page('B') })).toBe(latest);
    const done = reduceBrowse(latest, { type: 'success', request: newer, result: page('B') });
    expect(done.pending).toBeNull();
    expect(done.browse).toEqual(page('B'));
    expect(reduceBrowse(done, { type: 'failure', request: b, error: 'old' })).toBe(done);
    expect(reduceBrowse(done, { type: 'success', request: b, result: page('B', 0, 1) })).toBe(done);
  });

  it('preserves the known same-folder page on append failure and appends its successful retry only once', () => {
    const more = { path: 'A', offset: 1 };
    const loading = reduceBrowse(knownA, { type: 'start', request: more });
    expect(loading.browse).toBe(knownA.browse);
    const failed = reduceBrowse(loading, { type: 'failure', request: more, error: 'Try again' });
    expect(failed.browse).toBe(knownA.browse);
    expect(failed.browse?.nextOffset).toBe(1);

    const retry = { ...more };
    const retried = reduceBrowse(failed, { type: 'start', request: retry });
    const success = { type: 'success', request: retry, result: page('A', 1) } as const;
    const done = reduceBrowse(retried, success);
    expect(done.browse?.directories.map(d => d.name)).toEqual(['item0', 'item1']);
    expect(done.browse?.nextOffset).toBeNull();
    expect(done.error).toBeNull();
    expect(reduceBrowse(done, success)).toBe(done);
  });

  it('accepts only the latest of two overlapping requests for the same next page', () => {
    const first = { path: 'A', offset: 1 };
    const second = { ...first };
    const start = reduceBrowse(knownA, { type: 'start', request: first });
    const latest = reduceBrowse(start, { type: 'start', request: second });
    const done = reduceBrowse(latest, { type: 'success', request: second, result: page('A', 1) });
    expect(reduceBrowse(done, { type: 'success', request: first, result: page('A', 1) })).toBe(done);
    expect(done.browse?.directories.map(d => d.name)).toEqual(['item0', 'item1']);
  });

  it('keeps the known listing and requests a refresh when a shrunken listing returns a different offset', () => {
    const more = { path: 'A', offset: 1 };
    const loading = reduceBrowse(knownA, { type: 'start', request: more });
    const shrunken = { ...page('A'), directories: [], count: 0, total: 0 };
    const changed = reduceBrowse(loading, { type: 'success', request: more, result: shrunken });
    expect(changed.browse).toBe(knownA.browse);
    expect(changed.pending).toBeNull();
    expect(changed.error).toMatch(/Reload/);
  });

  it('never appends an old page to a newer requested listing', () => {
    const more = { path: 'A', offset: 1 };
    const loading = reduceBrowse(knownA, { type: 'start', request: more });
    const latest = reduceBrowse(loading, { type: 'start', request: b });
    const done = reduceBrowse(latest, { type: 'success', request: b, result: page('B') });
    expect(reduceBrowse(done, { type: 'success', request: more, result: page('A', 1) })).toBe(done);
    expect(reduceBrowse(done, { type: 'start', request: more })).toBe(done);
  });
});
