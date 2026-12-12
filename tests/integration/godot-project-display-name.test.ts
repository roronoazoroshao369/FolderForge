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

it.each([
  { label: 'actual application title', setting: 'config/name="Café"', expected: 'Café' },
  { label: 'no application title', setting: '', expected: null },
])('ignores comments, example text and unrelated project title keys: $label', async ({ setting, expected }) => {
  const projectRoot = isolatedFixture();
  const file = join(projectRoot, 'project.godot');
  const raw = [
    '; config/name="Archived"', 'config_version=5',
    '[preview]', 'config/name="Preview"',
    '[application]', 'notes="Example:', 'config/name = sample', 'End."',
    '; config/name="Draft"', 'preview/config/name="Other"', setting,
    '[display]', 'config/name="Display"', '',
  ].join('\n');
  writeFileSync(file, raw);
  const config = loadConfig({ projectRoot });
  config.adapters = { ...config.adapters, godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 } };
  const result = await buildRegistry(new Container(config)).call('game_get_project_info', {});
  expect(result).toMatchObject({ ok: true, data: { name: expected, configVersion: 5 } });
  expect(readFileSync(file, 'utf8')).toBe(raw);
});

it.each([
  { label: 'fully qualified root key', lines: ['application/config/name="Root"'], expected: 'Root' },
  { label: 'nested section', lines: ['[application/config]', 'name="Nested"'], expected: 'Nested' },
  { label: 'nested section overrides root and application', lines: [
    'application/config/name="Root"', '[application]', 'config/name="Application"',
    '[application/config]', 'name="Nested"',
    '[preview/application/config]', 'name="Not the title"',
  ], expected: 'Nested' },
  { label: 'application overrides earlier nested section', lines: [
    '[application/config]', 'name="Nested"', '[application]', 'config/name="Application"',
  ], expected: 'Application' },
])('reads the final effective application/config/name setting: $label', async ({ lines, expected }) => {
  const projectRoot = isolatedFixture();
  const file = join(projectRoot, 'project.godot');
  const raw = ['config_version=5', ...lines, ''].join('\n');
  writeFileSync(file, raw);
  const config = loadConfig({ projectRoot });
  config.adapters = { ...config.adapters, godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 } };
  const result = await buildRegistry(new Container(config)).call('game_get_project_info', {});
  expect(result).toMatchObject({ ok: true, data: { name: expected, configVersion: 5 } });
  expect(readFileSync(file, 'utf8')).toBe(raw);
});

it.each([
  { label: 'resource path', expected: 'res://Lobby.tscn' },
  { label: 'UID', expected: 'uid://b123abc' },
  { label: 'relative path', expected: 'scenes/Lobby.tscn' },
  { label: 'line break before value', expected: 'res://Lobby.tscn', separator: ' =\r\n  ' },
  { label: 'no application main scene', expected: null },
])('reports only the application main scene without resolving it: $label', async ({ expected, separator = ' = ' }) => {
  const projectRoot = isolatedFixture();
  const file = join(projectRoot, 'project.godot');
  const raw = [
    'config_version=5', 'run/main_scene="res://Root.tscn"',
    '[studio_preview]', 'notes="Preview:', '[application]', 'end notes."', 'run/main_scene="res://Preview.tscn"',
    '[application] ; active settings', 'config/name="Lantern"', 'config/description="Lobby:', '[display]', 'end notes."',
    '; run/main_scene="res://Draft.tscn"', 'preview/run/main_scene="res://Other.tscn"',
    ...(expected === null ? [] : ['run/main_scene' + separator + '"' + expected + '" ; main menu']),
    '[studio_export]', 'run/main_scene="res://Trailer.tscn"', '',
  ].join('\r\n');
  writeFileSync(file, raw);
  const config = loadConfig({ projectRoot });
  config.adapters = { ...config.adapters, godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 } };
  const result = await buildRegistry(new Container(config)).call('game_get_project_info', {});
  expect(result).toMatchObject({ ok: true, data: { name: 'Lantern', configVersion: 5, mainScene: expected } });
  expect(readFileSync(file, 'utf8')).toBe(raw);
});

it.each([
  { label: 'immediate array', gap: [] },
  { label: 'blank and comment before the array', gap: ['', ' ; Preview presets'] },
])('keeps an array after an assignment in the application section: $label', async ({ gap }) => {
  const projectRoot = isolatedFixture();
  const file = join(projectRoot, 'project.godot');
  const raw = ['config_version=5', '[application]', 'preview_modes=', ...gap, '["draft", "final"]',
    'run/main_scene="res://Main.tscn"', '[display]', 'window/size/viewport_width=800', ''].join('\n');
  writeFileSync(file, raw);
  const config = loadConfig({ projectRoot });
  config.adapters = { ...config.adapters, godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 } };
  const registry = buildRegistry(new Container(config));
  expect.soft(await registry.call('game_get_project_info', {})).toMatchObject({ ok: true, data: { mainScene: 'res://Main.tscn' } });
  expect.soft(await registry.call('game_read_project_settings', {})).toMatchObject({ ok: true, data: { raw, sections: ['application', 'display'] } });
  expect(readFileSync(file, 'utf8')).toBe(raw);
});

it.each([
  { label: 'fully qualified root', lines: ['application/run/main_scene="res://Lobby.tscn"'], expected: 'res://Lobby.tscn' },
  { label: 'nested section', lines: ['[application/run]', 'main_scene="uid://b123abc"'], expected: 'uid://b123abc' },
  { label: 'nested overrides application', lines: [
    '[application]', 'run/main_scene="res://Draft.tscn"',
    '[application/run]', 'main_scene="scenes/Final.tscn" ; active scene',
    '[preview/application/run]', 'main_scene="res://Other.tscn"',
  ], expected: 'scenes/Final.tscn' },
  { label: 'application overrides qualified root', lines: [
    'application/run/main_scene="res://Draft.tscn"', '[application]', 'run/main_scene="res://Final.tscn"',
  ], expected: 'res://Final.tscn' },
  { label: 'unrelated keys', lines: [
    'run/main_scene="res://Root.tscn"', '[preview]', 'application/run/main_scene="res://Other.tscn"',
    '[application]', 'main_scene="res://Wrong.tscn"',
  ], expected: null },
])('reads the final effective application/run/main_scene setting: $label', async ({ lines, expected }) => {
  const projectRoot = isolatedFixture();
  const file = join(projectRoot, 'project.godot');
  const raw = ['config_version=5', ...lines, ''].join('\n');
  writeFileSync(file, raw);
  const config = loadConfig({ projectRoot });
  config.adapters = { ...config.adapters, godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 } };
  const result = await buildRegistry(new Container(config)).call('game_get_project_info', {});
  expect(result).toMatchObject({ ok: true, data: { mainScene: expected, configVersion: 5 } });
  expect(readFileSync(file, 'utf8')).toBe(raw);
});

it.each([
  { label: 'commented version before the header', lines: ['; config_version=99', 'config_version=5'], expected: 5 },
  { label: 'distinct root key', lines: ['preview_config_version=99', 'config_version = 5 ; Godot 4'], expected: 5 },
  { label: 'inside a multiline value', lines: ['notes="Example:', 'config_version=99', 'end."'], expected: null },
  { label: 'section-local version', lines: ['[preview]', 'config_version=99'], expected: null },
  { label: 'comment before the integer', lines: ['config_version= ; note', '', ' ; updated', '  5'], expected: 5 },
  { label: 'quoted key', lines: ['"config_version" = 5'], expected: 5 },
  { label: 'number inside a value comment', lines: ['config_version= ; example 99', 'null'], expected: null },
  { label: 'partial number is not a version', lines: ['config_version=5beta'], expected: null },
])('reports only the root project format version: $label', async ({ lines, expected }) => {
  const projectRoot = isolatedFixture();
  const file = join(projectRoot, 'project.godot');
  const raw = [...lines, '[application]', 'config/name="Lantern"', ''].join('\r\n');
  writeFileSync(file, raw);
  const config = loadConfig({ projectRoot });
  config.adapters = { ...config.adapters, godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 } };
  const result = await buildRegistry(new Container(config)).call('game_get_project_info', {});
  expect(result).toMatchObject({ ok: true, data: { name: 'Lantern', configVersion: expected } });
  expect(readFileSync(file, 'utf8')).toBe(raw);
});

it.each([
  { label: 'root version', lines: ['\uFEFFconfig_version=5'], configVersion: 5, sections: ['application'] },
  { label: 'first section', lines: ['\uFEFF[preview]', 'config_version=99'], configVersion: null, sections: ['preview', 'application'] },
  { label: 'two leading marks', lines: ['\uFEFF\uFEFFconfig_version=99'], configVersion: null, sections: ['application'] },
  { label: 'mark on a later line', lines: ['; settings', '\uFEFFconfig_version=99'], configVersion: null, sections: ['application'] },
])('ignores one initial BOM only in parsed metadata: $label', async ({ lines, configVersion, sections }) => {
  const projectRoot = isolatedFixture();
  const file = join(projectRoot, 'project.godot');
  const raw = [...lines, '[application]', 'config/name="A\uFEFFB"', 'run/main_scene="res://Intro.tscn"', ''].join('\r\n');
  writeFileSync(file, raw);
  const config = loadConfig({ projectRoot });
  config.adapters = { ...config.adapters, godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 } };
  const registry = buildRegistry(new Container(config));
  expect.soft(await registry.call('game_get_project_info', {})).toMatchObject({
    ok: true, data: { name: 'A\uFEFFB', mainScene: 'res://Intro.tscn', configVersion },
  });
  expect.soft(await registry.call('game_read_project_settings', {})).toMatchObject({ ok: true, data: { sections, raw } });
  expect(readFileSync(file, 'utf8')).toBe(raw);
});

// Godot 4.7.2 resolves both ProjectSettings keys to the same values in each form.
it.each([
  { label: 'quoted application keys', lines: [
    '[application]',
    '"config/name"="Lantern"',
    '"run/main_scene"="res://Lobby.tscn"',
  ] },
  { label: 'quoted root keys', lines: [
    '"application/config/name"="Lantern"',
    '"application/run/main_scene"="res://Lobby.tscn"',
  ] },
  { label: 'quoted nested keys', lines: [
    '[application/config]',
    '"name"="Lantern"',
    '[application/run]',
    '"main_scene"="res://Lobby.tscn"',
  ] },
  { label: 'comments before values', lines: [
    '[application]',
    'config/name= ; previously "Old"',
    '  ; ignore "Draft"',
    '"Lantern"',
    'run/main_scene=; previous="res://Old.tscn"',
    ' ; ignore "res://Draft.tscn"',
    '"res://Lobby.tscn"',
  ] },
  { label: 'commented overrides followed by decoys', lines: [
    '[application]',
    'config/name="Old"',
    'run/main_scene="res://Old.tscn"',
    '"config/name" = ; new title',
    '"Lantern"',
    '"run/main_scene" = ; new scene',
    '"res://Lobby.tscn"',
    '[preview]',
    '"config/name"="Decoy"',
    '"run/main_scene"="res://Decoy.tscn"',
  ] },
])('reads the effective title and main scene with $label', async ({ lines }) => {
  const projectRoot = isolatedFixture();
  const file = join(projectRoot, 'project.godot');
  const raw = ['config_version=5', ...lines, ''].join('\r\n');
  writeFileSync(file, raw);
  const config = loadConfig({ projectRoot });
  config.adapters = { ...config.adapters, godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 } };
  const result = await buildRegistry(new Container(config)).call('game_get_project_info', {});
  expect(result).toMatchObject({
    ok: true, data: { name: 'Lantern', mainScene: 'res://Lobby.tscn', configVersion: 5 },
  });
  expect(readFileSync(file, 'utf8')).toBe(raw);
});
