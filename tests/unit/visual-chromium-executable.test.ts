import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveChromiumExecutable } from '../visual/lib/chromium-executable.js';

describe('visual Chromium cache selection', () => {
  let cache: string;
  beforeEach(() => { cache = mkdtempSync(join(tmpdir(), 'ff-visual-cache-')); });
  afterEach(() => { rmSync(cache, { recursive: true, force: true }); });

  function entry(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    // Files stand in for cache entries. This test never launches a browser.
    writeFileSync(path, '');
    return path;
  }

  it('prefers the registry executable even if a newer build is cached', () => {
    const pinned = entry(join(cache, 'chromium-123', 'chrome-linux64', 'chrome'));
    entry(join(cache, 'chromium-456', 'chrome-linux64', 'chrome'));
    for (const required of [false, true]) {
      expect(resolveChromiumExecutable(cache, () => pinned, required)).toBe(pinned);
    }
  });

  it.each(['missing', 'unavailable'])('never substitutes a different revision when the pin is %s', state => {
    entry(join(cache, 'chromium-99', 'chrome-linux', 'chrome'));
    const fallback = entry(join(cache, 'chromium_headless_shell-100', 'chrome-linux64', 'headless_shell'));
    const registry = () => {
      if (state === 'unavailable') throw new Error('registry unavailable');
      return join(cache, 'chromium-123', 'chrome-linux64', 'chrome');
    };
    expect(resolveChromiumExecutable(cache, registry, false)).toBe(fallback);
    expect(resolveChromiumExecutable(cache, registry, true)).toBeUndefined();
  });

  it('leaves an optional run without a browser when no build is available', () => {
    expect(resolveChromiumExecutable(cache, () => join(cache, 'missing'), false)).toBeUndefined();
  });
});
