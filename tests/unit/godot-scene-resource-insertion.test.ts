import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { GodotCli } from '../../packages/adapter-godot/src/cli.js';
import { isolatedFixture } from '../integration/fixtures.js';

const cli = new GodotCli({ enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 });

it.each([
  { eol: '\r\n', prior: false, prefix: '' },
  { eol: '\r\n', prior: true, prefix: '' },
  { eol: '\r\n', prior: false, prefix: '\uFEFF' },
  { eol: '\n', prior: false, prefix: '' },
  { eol: '\n', prior: true, prefix: '' },
])('binds a script and texture without breaking the scene header or newlines: %#', ({ eol, prior, prefix }) => {
  const root = isolatedFixture();
  const path = join(root, 'block.tscn');
  const old = '[ext_resource type="Texture2D" path="res://old.tres" id="7_old"]';
  const node = '[node name="Block" type="Sprite2D"]';
  const before = [
    prefix + '[gd_scene load_steps=' + (prior ? 2 : 1) + ' format=3]', '',
    ...(prior ? [old, ''] : []), node, ...(prior ? ['texture = ExtResource("7_old")'] : []),
    'position = Vector2(3, 4)', '', '[node name="Child" type="Node" parent="."]', '',
  ].join(eol);
  writeFileSync(path, before);

  const script = cli.attachScript(root, 'block.tscn', 'Block', 'res://block.gd');
  const sprite = cli.loadSprite(root, 'block.tscn', 'Block', 'res://new.tres');
  if (!script.data || !sprite.data) throw new Error(script.error ?? sprite.error);
  const { scriptId } = script.data;
  const { textureId } = sprite.data;
  expect(new Set(['7_old', scriptId, textureId]).size).toBe(3);
  const after = readFileSync(path, 'utf8');
  const scriptTag = '[ext_resource type="Script" path="res://block.gd" id="' + scriptId + '"]';
  const textureTag = '[ext_resource type="Texture2D" path="res://new.tres" id="' + textureId + '"]';
  const scriptRef = 'script = ExtResource("' + scriptId + '")';
  const textureRef = 'texture = ExtResource("' + textureId + '")';
  expect(after).toBe([
    prefix + '[gd_scene load_steps=' + (prior ? 4 : 3) + ' format=3]', '',
    ...(prior ? [old] : []), scriptTag, textureTag, '', node,
    ...(prior ? [scriptRef, textureRef] : [textureRef, scriptRef]),
    'position = Vector2(3, 4)', '', '[node name="Child" type="Node" parent="."]', '',
  ].join(eol));

  expect(cli.attachScript(root, 'block.tscn', 'Block', 'res://block.gd')).toMatchObject({ ok: true, data: { scriptId } });
  expect(cli.loadSprite(root, 'block.tscn', 'Block', 'res://new.tres')).toMatchObject({ ok: true, data: { textureId } });
  expect(readFileSync(path, 'utf8')).toBe(after);
});

it('leaves a scene without a leading declaration untouched instead of prepending a resource', () => {
  const root = isolatedFixture();
  const path = join(root, 'missing.tscn');
  const source = '; [gd_scene format=3]\r\n[node name="Block" type="Sprite2D"]\r\n';
  writeFileSync(path, source);
  expect(cli.attachScript(root, 'missing.tscn', 'Block', 'res://block.gd').ok).toBe(false);
  expect(cli.loadSprite(root, 'missing.tscn', 'Block', 'res://new.tres').ok).toBe(false);
  expect(readFileSync(path, 'utf8')).toBe(source);
});

it.each([
  ['lf', '\n', 'texture =\n    null'],
  ['crlf', '\r\n', 'texture =\r\n    null'],
  ['lf', '\n', 'texture\n    = null'],
  ['crlf', '\r\n', 'texture\r\n    = null'],
])('replaces a wrapped scalar before the next node (%s, %#)', (_, eol, previous) => {
  const root = isolatedFixture();
  const path = join(root, 'wrapped.tscn');
  const before = [
    '[gd_scene load_steps=2 format=3]',
    '[ext_resource type="Texture2D" path="res://new.tres" id="7_new"]',
    '[node name="Block" type="Sprite2D"]', previous,
    '[node name="Tail" type="Node" parent="."]', 'process_priority = 21', '',
  ].join(eol);
  writeFileSync(path, before);
  expect(cli.loadSprite(root, 'wrapped.tscn', 'Block', 'res://new.tres')).toMatchObject({
    ok: true, data: { textureId: '7_new' },
  });
  expect(readFileSync(path, 'utf8')).toBe(before.replace(previous, 'texture = ExtResource("7_new")'));
});

it.each([
  ['Script', 'script', 'badge.gd'],
  ['GDScript', 'script', 'badge.gd'],
  ['Texture2D', 'texture', 'badge.tres'],
  ['GradientTexture1D', 'texture', 'badge.tres'],
])('reuses the declared %s ID with reordered or spaced attributes', (type, property, file) => {
  const root = isolatedFixture();
  const path = join(root, 'shared.tscn');
  const uri = 'res://' + file;
  for (const eol of ['\n', '\r\n']) {
    for (const tag of [
      '[ext_resource type="' + type + '" id="3_old" path="' + uri + '"]',
      '[ext_resource type = "' + type + '" path = "' + uri + '" id = "3_old"]',
    ]) {
      const node = '[node name="Icon" type="Sprite2D"]';
      const binding = property + ' = ExtResource("3_old")';
      const source = [
        '[gd_scene load_steps=3 format=3]',
        '[ext_resource type="' + type + '" path="res://old-' + file + '" id="30_other"]',
        tag, '', node, '[node name="Peer" type="Sprite2D" parent="."]', binding, '',
      ].join(eol);
      writeFileSync(path, source);
      for (let i = 0; i < 2; i++) {
        if (property === 'script') {
          expect(cli.attachScript(root, 'shared.tscn', 'Icon', uri)).toMatchObject({ ok: true, data: { scriptId: '3_old' } });
        } else {
          expect(cli.loadSprite(root, 'shared.tscn', 'Icon', uri)).toMatchObject({ ok: true, data: { textureId: '3_old' } });
        }
        expect(readFileSync(path, 'utf8')).toBe(source.replace(node, node + eol + binding));
      }
    }
  }
});

it.each([
  ['Script', 'badge.gd'],
  ['Texture2D', 'badge.tres'],
])('does not bind a declared %s to the opposite property', (type, file) => {
  const root = isolatedFixture();
  const path = join(root, 'conflict.tscn');
  const uri = 'res://' + file;
  const source = [
    '[gd_scene load_steps=2 format=3]',
    '[ext_resource type="' + type + '" path="' + uri + '" id="3_old"]',
    '[node name="Icon" type="Sprite2D"]', '',
  ].join('\n');
  writeFileSync(path, source);
  const result = type === 'Script'
    ? cli.loadSprite(root, 'conflict.tscn', 'Icon', uri)
    : cli.attachScript(root, 'conflict.tscn', 'Icon', uri);
  expect(result.ok).toBe(false);
  expect(result.error).toMatch(/incompatible/i);
  expect(readFileSync(path, 'utf8')).toBe(source);
});
