import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { GodotCli } from '../../packages/adapter-godot/src/cli.js';
import { isolatedFixture } from '../integration/fixtures.js';

it('relates existing adjacent .import metadata without inventing source files or import status', () => {
  const project = isolatedFixture();
  const assets = join(project, 'art');
  mkdirSync(join(assets, 'variants'), { recursive: true });
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"/>';
  const sidecar = '[remap]\nimporter="texture"\n';
  mkdirSync(join(assets, 'wall.svg.import'));
  for (const name of ['leaf.svg', 'variants/leaf.svg', 'map.svg', 'wall.svg']) writeFileSync(join(assets, name), svg);
  for (const name of ['leaf.svg.import', 'unused.svg.import', 'map.svg.import.bak']) {
    writeFileSync(join(assets, name), sidecar);
  }
  const adapter = new GodotCli({ godotPath: 'godot', enabled: true, editorPort: 6550, runtimePort: 9090 });
  const result = adapter.listProjectFiles(project, 'res://art');
  expect(result.ok).toBe(true);
  const rows = result.data ?? [];
  expect(rows).toHaveLength(7);
  const byPath = new Map(rows.map(row => [row.resPath, row]));
  const source = byPath.get('res://art/leaf.svg');
  expect(source).toMatchObject({ kind: 'asset', importMetadataResPath: 'res://art/leaf.svg.import' });
  expect(source).not.toHaveProperty('imported');
  expect(byPath.get('res://art/leaf.svg.import')).toMatchObject({ kind: 'other' });
  expect(byPath.has('res://art/unused.svg')).toBe(false);
  for (const path of ['variants/leaf.svg', 'leaf.svg.import', 'unused.svg.import', 'map.svg', 'map.svg.import.bak', 'wall.svg']) {
    const row = byPath.get('res://art/' + path);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty('importMetadataResPath');
  }
});
