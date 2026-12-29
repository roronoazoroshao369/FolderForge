import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Drift guard for docs/ai/. It checks structure only: a passing run does not
 * prove the prose is still accurate.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string): string => {
  const full = join(root, path);
  return existsSync(full) ? readFileSync(full, 'utf8') : '';
};
const subdirs = (path: string): string[] =>
  readdirSync(join(root, path), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
const aiDocs = ['README', 'architecture', 'extending', 'invariants'].map((name) => `docs/ai/${name}.md`);

describe('AI context docs', () => {
  const map = read('docs/ai/architecture.md');

  it('routes a fresh checkout to the current handoff and a local smoke test', () => {
    expect(read('README.md')).toContain('](docs/ai/README.md)');
    const guide = read('docs/ai/README.md');
    expect(guide).toMatch(/^## Current handoff$/m);
    expect(guide).toContain('npm run smoke:stdio');
  });

  it('maps every src module', () => {
    const missing = subdirs('src').filter((name) => !map.includes(`\`src/${name}/\``));
    expect(missing, 'add these to docs/ai/architecture.md').toEqual([]);
  });

  it('maps every package', () => {
    const missing = subdirs('packages').filter((name) => !map.includes(`\`packages/${name}/\``));
    expect(missing, 'add these to docs/ai/architecture.md').toEqual([]);
  });

  it('references only existing paths', () => {
    const broken: string[] = [];
    for (const doc of aiDocs) {
      const paths = read(doc).matchAll(/`((?:src|packages|tests|scripts|docs|addons)\/[\w./-]*)`/g);
      for (const [, path] of paths) {
        if (path && !existsSync(join(root, path))) broken.push(`${doc}: ${path}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it('keeps each file present and within 200 lines', () => {
    for (const doc of aiDocs) {
      const text = read(doc);
      expect(text, `${doc} is missing`).not.toBe('');
      expect(text.trimEnd().split('\n').length, `${doc} is too long`).toBeLessThanOrEqual(200);
    }
  });

  it('has no case-only collisions under docs', () => {
    // Source archives have no Git metadata; there is nothing to check there.
    if (!existsSync(join(root, '.git'))) return;
    const tracked = execFileSync('git', ['ls-files', '-z', 'docs'], { cwd: root, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
    const seen = new Map<string, string>();
    const collisions: string[] = [];
    for (const path of tracked) {
      const key = path.toLowerCase();
      const other = seen.get(key);
      if (other) collisions.push(`${other} <> ${path}`);
      else seen.set(key, path);
    }
    expect(collisions).toEqual([]);
  });
});
