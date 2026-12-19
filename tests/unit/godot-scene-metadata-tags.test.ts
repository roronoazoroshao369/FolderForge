import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { GodotCli } from '../../packages/adapter-godot/src/cli.js';
import { isolatedFixture } from '../integration/fixtures.js';

it('lists real scene declarations, not commented tags or bracketed examples in label text', () => {
  const root = isolatedFixture();
  const file = join(root, 'lobby.tscn');
  const text = [
    '[gd_scene load_steps=2 format=3]',
    '; [ext_resource type="Texture2D" path="res://old.png" id="2_old"]',
    '[ext_resource type="Theme" path="res://style.tres" id="1_theme"]',
    '; [node name="OldLabel" type="Label"]',
    '[node name="CurrentLabel" type="Label"]',
    'theme = ExtResource("1_theme")',
    'text = "Example metadata:',
    '[ext_resource id=4]',
    'End of example"',
    '',
  ].join('\n');
  writeFileSync(file, text);
  const cli = new GodotCli({ enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 });
  const scene = cli.readScene(root, 'res://lobby.tscn');
  expect(scene.ok).toBe(true);
  if (!scene.ok) throw new Error(scene.error);
  expect(scene.data.resources).toEqual([{ type: 'Theme', path: 'res://style.tres', id: '1_theme' }]);
  expect(scene.data.nodes).toEqual([{ name: 'CurrentLabel', type: 'Label', parent: null, instance: null }]);
  expect(scene.data.nodeCount).toBe(1);
  expect(readFileSync(file, 'utf8')).toBe(text);
});

it('returns the same Unicode labels and resource paths from escaped and literal scene fields', () => {
  const root = isolatedFixture();
  const themePath = 'Giao diện.tres';
  writeFileSync(join(root, themePath), '[gd_resource type="Theme" format=3]\n\n[resource]\n');
  const file = join(root, 'labels.tscn');
  // Godot Variant strings use four hex digits after \u and six after \U.
  const lines = [
    '[gd_scene load_steps=2 format=3]',
    '[ext_resource type="Theme" path="res://Giao\\u0020di\\u1ec7n.tres" id="1_theme"]',
    '[node name="Lobby" type="Control"]',
    'theme = ExtResource("1_theme")',
    '[node name="Caf\\u00e9 \\U01F3AE" type="L\\u0061bel" parent="."]',
    '[node name="Ghi chú" type="Label" parent="Caf\\u00e9 🎮"]',
    '[node name="Shelf\\\\u0041" type="Label" parent="."]',
    '',
  ].join('\n');
  writeFileSync(file, lines);
  const cli = new GodotCli({ enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 });
  const scene = cli.readScene(root, 'res://labels.tscn');
  if (!scene.ok) throw new Error(scene.error);
  expect.soft(scene.data.nodes.map(node => node.name)).toEqual(['Lobby', 'Café 🎮', 'Ghi chú', 'Shelf\\u0041']);
  expect.soft(scene.data.nodes[1]?.type).toBe('Label');
  expect.soft(scene.data.nodes[2]?.parent).toBe('Café 🎮');
  expect.soft(scene.data.resources).toEqual([{ type: 'Theme', path: 'res://' + themePath, id: '1_theme' }]);
  expect(readFileSync(file, 'utf8')).toBe(lines);
});

// Godot 4.7.2 loads all of these as Main with one child, Hero, from player.tscn.
it.each([
  { label: 'comments directly after tag names', lines: [
    '[ext_resource; path="res://Old.tscn" id="old" ]',
    ' type="PackedScene" path="res://player.tscn" id="1_player"]',
    '[node; name="Disabled" type="Control" ]',
    ' name="Main" type="Node2D"]',
    '[node; instance=ExtResource("old") ]',
    ' name="Hero" parent="." instance=ExtResource("1_player")]',
  ] },
  { label: 'inline decoys', lines: [
    '[ext_resource ; path="res://Old.tscn" type="Script" id="old"',
    ' type = "PackedScene" path = "res://player.tscn" id = "1_player"]',
    '[node ; name="Old" type="Label"',
    ' name = "Main" type = "Node2D"]',
    '[node name = "Hero" ; parent="Other" instance=ExtResource("old")',
    ' parent = "." instance = ExtResource( "1_player" )]',
  ] },
  { label: 'spaced fields', lines: [
    '[ext_resource type = "PackedScene" path = "res://player.tscn" id = "1_player"]',
    '[node name = "Main" type = "Node2D"]',
    '[node name = "Hero" parent = "." instance = ExtResource( "1_player" )]',
  ] },
  { label: 'comments between tokens', lines: [
    '[ext_resource type = "PackedScene" path = ; old path="res://Old.tscn"',
    ' "res://player.tscn" id="1_player"]',
    '[node name ; name="Old"',
    ' = "Main" type="Node2D"]',
    '[node name="Hero" parent= ; parent="Old"',
    ' "." instance=ExtResource( ; old instance=ExtResource("old")',
    ' "1_player" )]',
  ] },
])('reads only real TSCN header fields: $label', ({ lines }) => {
  const root = isolatedFixture();
  const file = join(root, 'main.tscn');
  const scene = ['[gd_scene load_steps=2 format=3]', ...lines, ''].join('\r\n');
  writeFileSync(file, scene);
  writeFileSync(join(root, 'player.tscn'), '[gd_scene format=3]\n[node name="Player" type="Node2D"]\n');
  const cli = new GodotCli({ enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 });
  expect(cli.readScene(root, 'res://main.tscn')).toMatchObject({
    ok: true,
    data: {
      resources: [{ type: 'PackedScene', path: 'res://player.tscn', id: '1_player' }],
      nodeCount: 2,
      nodes: [
        { name: 'Main', type: 'Node2D', parent: null, instance: null },
        { name: 'Hero', type: null, parent: '.', instance: '1_player' },
      ],
    },
  });
  expect(readFileSync(file, 'utf8')).toBe(scene);
});
