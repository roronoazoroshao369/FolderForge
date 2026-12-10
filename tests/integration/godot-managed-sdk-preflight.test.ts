import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkspaceCapsuleManager } from '../../src/capsule/workspace-capsule-manager.js';
import { withExecutionContext } from '../../src/core/principal.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { withTileProject } from './godot-private-viewport-fixture.js';

const toolsForTile = ['game_run_project', 'game_input_action', 'game_screenshot', 'artifact_get', 'game_stop_project'] as const;

// Validate address metadata only. Never reserve, probe, connect to or reuse a port here.
function privateRuntimePort(address: { address: string; port: number }): number {
  const { port } = address;
  if (address.address !== '127.0.0.1' || !Number.isInteger(port) || port <= 1023 || port > 65535 || port === 9090) {
    throw new Error('Expected an assigned non-default loopback port');
  }
  return port;
}

describe.skipIf(process.platform !== 'linux' || process.env.FOLDERFORGE_TEST_MANAGED_SDK_PREFLIGHT !== '1')(
  'UA-021 managed SDK fixture preflight (no dispatch or native evidence)', () => {
    it('rejects unassigned, default and non-loopback address metadata', () => {
      for (const port of [0, 443, 9090, 65536, 1234.5]) {
        expect(() => privateRuntimePort({ address: '127.0.0.1', port })).toThrow('non-default loopback port');
      }
      expect(() => privateRuntimePort({ address: '0.0.0.0', port: 41001 })).toThrow('non-default loopback port');
    });

    it('checks the real capsule decisions for the five exact grants on a fresh tile project', async () => {
      const { gameTools } = await import('../../src/tools/game-tools.js');
      const { artifactTools } = await import('../../src/tools/artifact-tools.js');
      const definitions = [...gameTools(), ...artifactTools()];
      let scratch = '';
      // The fixture checks this executable path but does not execute it.
      await withTileProject(process.execPath, async (_unusedBinary, project, root) => {
        scratch = root;
        const config = defaultConfig(project);
        config.capsule.enforcement = 'remote';
        expect(config.workspace.allowedDirectories).toEqual([project]);
        expect(config.policy.defaultMode).toBe('safe');
        // Synthetic address data, not a real port grant; never enable the adapter in this test.
        const adapter = config.adapters?.godot;
        if (!adapter) throw new Error('Missing built-in Godot adapter config');
        expect(adapter.enabled).toBe(false);
        adapter.runtimePort = privateRuntimePort({ address: '127.0.0.1', port: 41001 });
        expect(adapter.runtimePort).not.toBe(9090);

        const settings = readFileSync(join(project, 'project.godot'), 'utf8');
        const block = settings.split(/^\[input\]\r?$/m)[1]?.split(/^\[/m)[0];
        const actions = [...(block ?? '').matchAll(/^([\w./-]+)=\{/gm)].map(match => match[1]);
        expect(actions).toEqual(['fixture_move_right']);
        expect(block).toMatch(/"events":\s*\[\s*\]/);

        const mgr = new WorkspaceCapsuleManager(config.workspace.allowedDirectories, config.capsule.enforcement,
          config.capsule.defaultTtlMs, config.capsule.maxTtlMs, config.workspace.defaultProject);
        const agent = { id: 'fixture:tile-preflight', role: 'agent', authMode: 'token' } as const;
        const principal = withExecutionContext(agent, project, 'fixture-session');
        expect(mgr.list()).toHaveLength(0);
        const grant = mgr.create({ workspaceRoot: project, principalId: principal.id, sessionId: principal.sessionId!,
          profile: 'develop', networkPolicy: 'none', grantedScopes: toolsForTile.map(name => 'tool:' + name) });
        expect(grant.networkPolicy).toBe('none');
        const allowed = definitions.filter(def => {
          const result = mgr.check(principal, project, { name: def.name, group: def.group, risk: def.risk,
            mutates: def.mutates, args: {} });
          expect(result.capsule?.id).toBe(grant.id);
          return result.kind === 'allow';
        }).map(def => def.name);
        expect(allowed.sort()).toEqual([...toolsForTile].sort());
        const input = definitions.find(def => def.name === 'game_input_action')!;
        expect(mgr.check(withExecutionContext(agent, project, 'other-session'), project, {
          name: input.name, group: input.group, risk: input.risk, mutates: input.mutates, args: {},
        }).kind).toBe('deny');
      }, 'rpc');
      expect(existsSync(scratch)).toBe(false);
    });
  },
);

// A future hosted native run needs independent ownership evidence for the managed
// child and Xvfb; an SDK launch/stop receipt is not proof of either group's exit.
// Drain the exact fixture child even after a lost receipt, then close SDK/HTTP,
// then drain private Xvfb before withTileProject removes the scratch directory.
