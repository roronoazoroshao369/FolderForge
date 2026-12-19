import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { isolatedFixture } from './fixtures.js';

const plain = '[connection signal="focus_entered" from="Action" to="." method="_on_focus"]';
const bound = String.raw`[connection signal="pressed" from="Action" to="." method="_on_pressed" binds= [1, ["slot ]", "confirm \"save\""]]]`;
const rootNode = '[node name="UI" type="Control"]';
const button = '[node name="Action" type="Button" parent="."]';

it.each([
  { label: 'nested binds and quoted brackets', body: [rootNode, button, plain, bound], expected: [plain, bound] },
  { label: 'comments and multiline text', body: [rootNode, 'tooltip_text = "Help:',
    '[connection example]', 'Continue."', button, '; ' + bound, plain], expected: [plain] },
])('lists complete signal declarations across $label without rewriting the scene', async ({ body, expected }) => {
  const projectRoot = isolatedFixture();
  writeFileSync(join(projectRoot, 'project.godot'), 'config_version=5\n');
  const scene = join(projectRoot, 'menu.tscn');
  const raw = ['[gd_scene format=3]', '', ...body, ''].join('\r\n');
  writeFileSync(scene, raw);
  const config = loadConfig({ projectRoot });
  config.policy.defaultMode = 'danger';
  config.adapters = {
    ...config.adapters,
    godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 },
  };
  const container = new Container(config);
  container.policy.setMode('danger');
  const result = await buildRegistry(container).call('game_manage_scene_signals', { scenePath: 'res://menu.tscn', op: 'list' });
  expect(result.ok).toBe(true);
  expect(result.data).toEqual({ op: 'list', resPath: 'res://menu.tscn', connections: expected });
  expect(readFileSync(scene, 'utf8')).toBe(raw);
});
