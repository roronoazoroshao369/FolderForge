import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { GodotCli } from '../../packages/adapter-godot/src/cli.js';
import { isolatedFixture } from '../integration/fixtures.js';

const adapter = new GodotCli({ enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 });
const nextScene = 'res://Lobby.tscn';

it.each([
  { label: 'StringName override', lines: [
    'run/main_scene="res://Draft.tscn"', 'run/main_scene=&"res://Before.tscn"',
  ] },
  { label: 'nested override', lines: [
    'run/main_scene="res://Draft.tscn"', '[application/run]', 'main_scene="res://Before.tscn" ; selected',
  ] },
  { label: 'repeated assignment', lines: [
    'run/main_scene="res://Draft.tscn"', 'run/main_scene="res://Before.tscn"',
  ] },
  { label: 'repeated application section', lines: [
    'run/main_scene="res://Draft.tscn"', '[application]', 'run/main_scene="res://Before.tscn"',
  ] },
  { label: 'example inside a multiline description', lines: [
    'config/description="Scenes:', 'run/main_scene=old', 'Do not change this."', 'run/main_scene="res://Before.tscn"',
  ] },
  { label: 'BOM and quoted multiline override', lines: [
    'run/main_scene="res://Draft.tscn"', '"run/main_scene" = ; scene', '  "res://Before.tscn" ; active',
  ], bom: '\uFEFF' },
])('updates only the effective Godot main scene: $label', ({ lines, bom = '' }) => {
  const root = isolatedFixture();
  const file = join(root, 'project.godot');
  const original = bom + ['config_version=5', '[application]', 'config/name="Lantern"', ...lines, ''].join('\r\n');
  writeFileSync(file, original);
  expect(adapter.setMainScene(root, './Lobby.tscn')).toEqual({ ok: true, data: { mainScene: nextScene } });
  expect(adapter.readProjectInfo(root).data?.mainScene).toBe(nextScene);
  expect(readFileSync(file, 'utf8')).toBe(original.replace('res://Before.tscn', nextScene));
});

it.each([
  { label: 'foreign setting under a commented header', lines: ['[application]', 'config/name="Lantern"', '[preview] ; draft only'] },
  { label: 'no application section', lines: ['[preview]'] },
])('adds a missing main scene without editing another section: $label', ({ lines }) => {
  const root = isolatedFixture();
  const file = join(root, 'project.godot');
  const original = ['config_version=5', ...lines, 'run/main_scene="res://Draft.tscn"', ''].join('\r\n');
  writeFileSync(file, original);
  expect(adapter.setMainScene(root, nextScene).ok).toBe(true);
  expect(adapter.readProjectInfo(root).data?.mainScene).toBe(nextScene);
  const updated = readFileSync(file, 'utf8');
  expect(updated).toContain('run/main_scene="res://Draft.tscn"\r\n');
  expect(updated.match(/\[application\]/g)).toHaveLength(1);
  expect(adapter.setMainScene(root, nextScene).ok).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe(updated);
});

it('does not change the project if the scene path is not a single string value', () => {
  const root = isolatedFixture();
  const file = join(root, 'project.godot');
  const original = 'config_version=5\n[application]\nrun/main_scene="res://Before.tscn"\n';
  writeFileSync(file, original);
  expect(adapter.setMainScene(root, 'Lobby"Final.tscn').ok).toBe(false);
  expect(readFileSync(file, 'utf8')).toBe(original);
});

it('refuses an unsupported effective value instead of shadowing it with a false success', () => {
  const root = isolatedFixture();
  const file = join(root, 'project.godot');
  const original = 'config_version=5\n[application]\nrun/main_scene="res://Draft.tscn"\nrun/main_scene=null\n';
  writeFileSync(file, original);
  expect(adapter.setMainScene(root, nextScene).ok).toBe(false);
  expect(readFileSync(file, 'utf8')).toBe(original);
});

it('normalizes Windows separators before writing a new scene setting', () => {
  const root = isolatedFixture();
  const file = join(root, 'project.godot');
  writeFileSync(file, 'config_version=5\n[application]\n');
  expect(adapter.setMainScene(root, 'levels\\new.tscn').data?.mainScene).toBe('res://levels/new.tscn');
  expect(adapter.readProjectInfo(root).data?.mainScene).toBe('res://levels/new.tscn');
});
