import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';

const text = readFileSync('package-lock.json', 'utf8');

describe('dependency integration', () => {
  it('rejects duplicate lockfile records instead of silently using the last key', () => {
    // JSON.parse alone discards conflicts when two dependency bumps are merged.
    expect(parseDocument(text, { schema: 'json', uniqueKeys: true }).errors).toEqual([]);
  });

  it('keeps shared MCP server dependencies in production installs', () => {
    const { packages } = JSON.parse(text) as {
      packages: Record<string, { dependencies?: Record<string, string>; dev?: boolean }>;
    };
    const server = 'node_modules/@modelcontextprotocol/server';
    const dependencies = Object.keys(packages[server].dependencies ?? {});
    expect(dependencies.length).toBeGreaterThan(0);
    for (const name of dependencies) {
      const path = `node_modules/${name}`;
      const entry = packages[`${server}/${path}`] ?? packages[path];
      expect(entry, name).toBeDefined();
      expect(entry.dev, name).not.toBe(true);
    }
  });
});
