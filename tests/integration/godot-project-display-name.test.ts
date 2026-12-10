import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { isolatedFixture } from './fixtures.js';

it.each([
  { label: 'quoted title', encoded: String.raw`"The \"Lantern\" Room"`, expected: 'The "Lantern" Room' },
  { label: 'title ending in a backslash', encoded: String.raw`"North \\ South\\"`, expected: 'North \\ South\\' },
  { label: 'empty title', encoded: '""', expected: '' },
])('reads the display name without changing project.godot: $label', async ({ encoded, expected }) => {
  const projectRoot = isolatedFixture();
  const file = join(projectRoot, 'project.godot');
  const raw = ['config_version=5', '[application]', `config/name=${encoded}`,
    'run/main_scene="res://lobby.tscn"', ''].join('\n');
  writeFileSync(file, raw);
  const config = loadConfig({ projectRoot });
  config.adapters = {
    ...config.adapters,
    godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 },
  };
  const registry = buildRegistry(new Container(config));
  const result = await registry.call('game_get_project_info', {});
  expect(result.ok).toBe(true);
  expect(result.data).toMatchObject({ name: expected, mainScene: 'res://lobby.tscn', configVersion: 5 });
  expect(readFileSync(file, 'utf8')).toBe(raw);
});
