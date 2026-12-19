import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { isolatedFixture } from './fixtures.js';

const dependency = '[ext_resource type="Script" uid="uid://b222" path="res://actor.gd" id="1"]';

it.each([
  { file: 'world.tscn', header: '[gd_scene load_steps=2 format=3]', expected: null },
  { file: 'style.tres', header: '[gd_resource type="Resource" load_steps=2 format=3]', expected: null },
  { file: 'commented.tscn', header: '[gd_scene ; former uid="uid://d444"\nformat=3]', expected: null },
  { file: 'named.tscn', header: '; scene metadata\r\n[gd_scene format=3 uid="uid://a111"]', expected: 'uid://a111' },
  { file: 'named.tres', header: '[gd_resource type="Resource" format=3 uid="uid://c333"]', expected: 'uid://c333' },
])('reads only the owning scene or resource UID in $file', async ({ file, header, expected }) => {
  const projectRoot = isolatedFixture();
  writeFileSync(join(projectRoot, 'project.godot'), 'config_version=5\n');
  const path = join(projectRoot, file);
  const body = file.endsWith('.tscn') ? '[node name="Root" type="Node"]' : '[resource]';
  const contents = [header, '', dependency, '', body, ''].join('\n');
  writeFileSync(path, contents);
  const config = loadConfig({ projectRoot });
  config.adapters = {
    ...config.adapters,
    godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 },
  };
  const registry = buildRegistry(new Container(config));
  const filePath = 'res://' + file;
  const result = await registry.call('game_get_uid', { filePath });
  expect(result.ok).toBe(true);
  expect(result.data).toEqual({ resPath: filePath, uid: expected });
  expect(readFileSync(path, 'utf8')).toBe(contents);
});
