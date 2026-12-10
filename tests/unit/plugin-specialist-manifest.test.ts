import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readFolderForgeVersion } from '../../src/core/version.js';
import { validatePluginManifest } from '../../src/plugins/plugin-manager.js';
import type { Container } from '../../src/runtime/container.js';
import { buildAdapterToolsFor } from '../../src/tools/adapter-tools.js';

// Public metadata only, pinned to roronoazoroshao/game-artist-mcp@6ba1bcc90c9eceb0e4d08f39db0c0c07b38f5e4e.
// The historical SDK run used FolderForge@59c1096167a81bef24a07fa88453f5c50e0fe64a (3.0.1).
const readOnly = { risk: 'LOW', mutates: false } as const;
const mutating = { risk: 'MEDIUM', mutates: true } as const;
const manifest = {
  schemaVersion: 1, id: 'game-artist', name: 'Game Artist', version: '0.0.3',
  description: 'Deterministic AI-native game-art workstation tools.',
  compatibility: { folderforge: '>=3.0.1', mcpProtocol: '2025-11-25' },
  runtime: { command: 'node', args: ['{pluginDir}/src/mcp/server.mjs', '--workspace', '{projectRoot}/.game-artist'], facade: false },
  permissions: { network: false, filesystem: 'workspace', env: [] },
  risk: { default: mutating, tools: {
    health: readOnly, asset_create: mutating, asset_get: readOnly, document_query: readOnly,
    document_apply_ops: mutating, render_preview: readOnly, validate_asset: readOnly, export_asset: mutating,
    export_godot_cutout: mutating, style_profile_get: readOnly, style_validate: readOnly,
  } },
};

// Names only from src/mcp/server.mjs at the same commit (blob 4775afbf3b5a91be8175e72cea8d8fc6af64a108).
// This is neither live discovery nor an assertion that any child action is available or authorized.
const catalogNames = [
  'health', 'asset_create', 'asset_get', 'document_query', 'document_apply_ops', 'render_preview',
  'render_cutout_preview', 'validate_asset', 'export_asset', 'export_godot_cutout', 'style_profile_get', 'style_validate',
] as const;

describe('offline specialist plugin manifest compatibility', () => {
  it('matches the frozen public manifest blob independently of any checkout', () => {
    const json = JSON.stringify(manifest, null, 2) + '\n';
    const digest = createHash('sha1').update(`blob ${Buffer.byteLength(json)}\0`).update(json).digest('hex');
    expect(digest).toBe('9dd337084897bbe829b52477cf6b89d71aaa0b14');
  });

  it.each([['historical minimum', '3.0.1'], ['current package', readFolderForgeVersion()]] as const)(
    'preserves the eleven declarations and launch metadata for the %s version', (_label, version) => {
      const parsed = validatePluginManifest(manifest, version);
      expect(parsed).toStrictEqual(manifest);
      expect(Object.keys(parsed.risk!.tools!)).toHaveLength(11);
      expect(catalogNames.filter(name => !Object.hasOwn(parsed.risk!.tools!, name))).toEqual(['render_cutout_preview']);
    },
  );

  it('rejects a host below the declared minimum', () => {
    expect(() => validatePluginManifest(manifest, '3.0.0')).toThrow('Plugin requires FolderForge >=3.0.1');
  });

  it('keeps flat wrapper descriptors distinct from the author’s risk declarations', async () => {
    const parsed = validatePluginManifest(manifest, readFolderForgeVersion());
    const adapters = {
      isEnabled: (id: string) => id === parsed.id,
      isFacade: () => parsed.runtime.facade === true,
      catalog: async () => catalogNames.map(name => ({ name })),
    } satisfies Pick<Container['adapters'], 'isEnabled' | 'isFacade' | 'catalog'>;
    // Descriptor construction only. The fake has no client, registry, or launch/dispatch method.
    const descriptors = await buildAdapterToolsFor({ adapters } as unknown as Container, [parsed.id], { strict: true });
    expect(descriptors.map(({ name, risk, mutates }) => ({ name, risk, mutates }))).toEqual(
      catalogNames.map(name => ({ name: `game-artist__${name}`, risk: 'MEDIUM', mutates: true })),
    );
    expect(parsed.risk!.tools!.render_preview).toEqual(readOnly);
    expect(parsed.risk!.tools).not.toHaveProperty('render_cutout_preview');
  });
});
