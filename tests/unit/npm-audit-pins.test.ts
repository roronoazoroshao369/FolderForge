import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('full dependency audit pins', () => {
  it('pins patched minimatch across ESLint and TypeScript-ESLint dev dependencies', () => {
    const manifest = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as {
      overrides: Record<string, string>;
    };
    const lock = JSON.parse(readFileSync(resolve('package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string; integrity?: string }>;
    };
    expect(manifest.overrides.minimatch).toBe('11.0.10');
    expect(lock.packages['node_modules/minimatch']).toMatchObject({
      version: '11.0.10',
      integrity: 'sha512-L3/cjhQ5E6lft0VCp/2mO3Ic74RnutKy3rz7iGwp/6w1hKcO262g2rbfacFyw6eBig5OdI0nu5PpuA0/WQs9Tw==',
    });
  });
});
