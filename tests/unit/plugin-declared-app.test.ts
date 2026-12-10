import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ToolContext } from '../../src/core/types.js';
import { PluginManager, validatePluginManifest } from '../../src/plugins/plugin-manager.js';
import { pluginTools } from '../../src/tools/plugin-tools.js';

const base = {
  schemaVersion: 1, id: 'scene-helper', name: 'Scene helper', version: '1.0.0',
  runtime: { command: 'fixture-not-installed', args: [], facade: true },
};
const legacy = {
  ...base, compatibility: { folderforge: '*' }, permissions: { network: false, filesystem: 'none', env: [] },
  risk: { default: { risk: 'MEDIUM', mutates: true }, tools: {} },
};

describe('declared app metadata in the local plugin catalog', () => {
  let root: string;
  let manager: PluginManager;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ff-declared-app-'));
    manager = new PluginManager(root, '1.6.0');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function source(dir: string, manifest: object): string {
    const path = join(root, dir);
    mkdirSync(path);
    writeFileSync(join(path, 'folderforge.plugin.json'), JSON.stringify(manifest));
    return path;
  }

  function catalog(name: 'plugin_list' | 'plugin_inspect', args = {}) {
    // These read handlers have no child runtime, activation or health dependency.
    const plugins = { list: () => manager.list(), inspect: (id: string) => manager.inspect(id) };
    return pluginTools().find(tool => tool.name === name)!.handler(args, { container: { plugins } } as unknown as ToolContext);
  }

  it('reports only the explicit Blender declaration on a disabled plugin, without checking or starting the app', async () => {
    expect(await catalog('plugin_list')).toEqual({ ok: true, data: { plugins: [] } });
    const installed = manager.install(source('declared', { ...base, declaredApp: 'blender' }), false);
    expect(installed).toMatchObject({ id: base.id, enabled: false, declaredApp: 'blender' });
    expect(await catalog('plugin_list')).toEqual({ ok: true, data: { plugins: [installed] } });
    const inspected = await catalog('plugin_inspect', { id: base.id });
    expect(inspected).toEqual({ ok: true, data: {
      installed, manifest: { ...legacy, declaredApp: 'blender' },
      integrity: { status: 'verified', actual: installed.integrity },
    } });
    for (const key of ['ready', 'available', 'tools']) expect(installed).not.toHaveProperty(key);
  });

  it('preserves legacy list/inspect records and does not infer the app from the plugin or its command', async () => {
    const suggestive = { ...base, id: 'blender', name: 'Blender', runtime: { ...base.runtime, command: 'blender' } };
    const installed = manager.install(source('legacy', suggestive), false);
    expect(installed).not.toHaveProperty('declaredApp');
    expect(await catalog('plugin_list')).toEqual({ ok: true, data: { plugins: [installed] } });
    expect(await catalog('plugin_inspect', { id: suggestive.id })).toEqual({ ok: true, data: {
      installed, manifest: { ...legacy, ...suggestive }, integrity: { status: 'verified', actual: installed.integrity },
    } });
  });

  it.each(['Blender', 'not-supported', null, { app: 'blender' }])(
    'ignores unrecognized declarations like other unknown v1 metadata (%j)', declaredApp => {
      expect(validatePluginManifest({ ...base, declaredApp }, '1.6.0')).toEqual(legacy);
    },
  );

  it('does not retain a removed declaration on a disabled plugin update', async () => {
    const before = manager.install(source('first', { ...base, declaredApp: 'blender' }), false);
    expect(before).toHaveProperty('declaredApp', 'blender');
    const updated = await manager.update(base.id, source('second', { ...base, version: '1.1.0' }));
    expect(updated).toMatchObject({ id: base.id, enabled: false, version: '1.1.0' });
    expect(updated).not.toHaveProperty('declaredApp');
    expect((await catalog('plugin_list')).data).toEqual({ plugins: [updated] });
    expect(manager.inspect(base.id).manifest).not.toHaveProperty('declaredApp');
  });
});
