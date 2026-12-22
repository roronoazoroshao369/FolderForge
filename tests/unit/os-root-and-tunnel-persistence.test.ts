import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';

import {
  defaultFleetNameForPath,
  discoverOsRoots,
  isOsFilesystemRoot,
  resolveOsRoot,
} from '../../src/core/os-root.js';
import { operatorStateOutsideProjects } from '../../src/operator/trusted-host-scope.js';
import { PathPolicy } from '../../src/policy/path-policy.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';
import { TunnelManager } from '../../src/tunnels/tunnel-manager.js';
import { tunnelStorePath } from '../../src/tunnels/tunnel-store.js';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { defineTool } from '../../src/tools/registry.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import { startDashboard } from '../../src/dashboard/server.js';

const tempDirs: string[] = [];
function makeTempDir(prefix = 'ff-wave5-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Cross-Platform OS Root Discovery & Default Fleet (win32, linux, darwin)', () => {
  it('resolves OS root and mounted drive roots across Windows, Linux, and macOS', () => {
    expect(resolveOsRoot('linux', {})).toBe('/');
    expect(resolveOsRoot('darwin', {})).toBe('/');
    expect(resolveOsRoot('win32', { SystemDrive: 'C:' })).toBe('C:\\');
    expect(resolveOsRoot('win32', { SYSTEMDRIVE: 'd:' })).toBe('D:\\');
    expect(resolveOsRoot('win32', {})).toBe('C:\\');

    const winRoots = discoverOsRoots(
      'win32',
      { SystemDrive: 'C:' },
      (candidate) => candidate === 'C:\\' || candidate === 'D:\\' || candidate === 'G:\\',
    );
    expect(winRoots).toEqual(['C:\\', 'D:\\', 'G:\\']);
    expect(discoverOsRoots('linux', {})).toEqual(['/']);
    expect(discoverOsRoots('darwin', {})).toEqual(['/']);

    expect(isOsFilesystemRoot('/', 'linux')).toBe(true);
    expect(isOsFilesystemRoot('/home', 'linux')).toBe(false);
    expect(isOsFilesystemRoot('/', 'darwin')).toBe(true);
    expect(isOsFilesystemRoot('/Users', 'darwin')).toBe(false);
    expect(isOsFilesystemRoot('C:\\', 'win32')).toBe(true);
    expect(isOsFilesystemRoot('d:/', 'win32')).toBe(true);
    expect(isOsFilesystemRoot('C:\\Users', 'win32')).toBe(false);

    expect(defaultFleetNameForPath('/', 'linux')).toBe('Linux Root (/)');
    expect(defaultFleetNameForPath('/', 'darwin')).toBe('macOS Root (/)');
    expect(defaultFleetNameForPath('C:\\', 'win32')).toBe('Windows Root (C:\\)');
    expect(defaultFleetNameForPath('D:\\', 'win32')).toBe('Windows Root (D:\\)');
    expect(defaultFleetNameForPath('/workspace/my-game', 'linux')).toBe('my-game');
  });

  it('permits genuine OS filesystem root in operatorStateOutsideProjects while keeping PathPolicy operator-consent & .ssh denies strict', () => {
    const operatorStore = makeTempDir('ff-op-consent-');
    const nestedProject = makeTempDir('ff-nested-proj-');

    // Genuine OS root ('/') is permitted even though operatorStore lives under '/'
    expect(operatorStateOutsideProjects(operatorStore, ['/', nestedProject])).toBe(true);

    // Non-OS-root parent directory overlapping operatorStore MUST still be rejected
    const fakeParent = makeTempDir('ff-overlap-parent-');
    const nestedOperatorStore = join(fakeParent, 'operator-consent');
    expect(operatorStateOutsideProjects(nestedOperatorStore, [fakeParent])).toBe(false);

    // PathPolicy hard-denies operator-consent and .ssh even when projectRoot is '/'
    const policy = new PathPolicy(['/'], ['**/.ssh/**', '**/.env']);
    expect(policy.isDenied('/root/.local/share/folderforge/operator-consent/grants.json', '/')).toBe(true);
    expect(
      policy.isDenied(
        'C:\\Users\\Alice\\AppData\\Local\\FolderForge\\operator-consent\\grants.json',
        'C:\\',
      ),
    ).toBe(true);
    expect(policy.isDenied('/home/dev/.ssh/id_ed25519', '/')).toBe(true);
  });

  it('creates an OS-Root Fleet with a clean platform root name instead of empty basename("/")', () => {
    const controlRoot = makeTempDir('ff-fleet-root-');
    const fleet = new FleetManager(controlRoot, {});
    const created = fleet.create({ projectPath: '/' });
    expect(created.instance.projectPath).toBe('/');
    expect(created.instance.name).toBe(defaultFleetNameForPath('/'));
  });
});

describe('Persistent Named/Connector Tunnel Store & Auto-Reconnect (.folderforge/tunnels.json)', () => {
  it('persists Named & Connector tunnels across TunnelManager restarts and auto-resumes autoReconnect=true entries', async () => {
    const root = makeTempDir('ff-tun-persist-');
    const outputs = new Map<string, string>();
    let seq = 0;

    const cfConfig = {
      apiToken: 'cf_tok_test_1234567890',
      accountId: 'acc_wave5',
      zoneId: 'zone_wave5',
      domain: 'forge.example.com',
      linkedAt: new Date().toISOString(),
    };

    const makeMockCfClient = () => ({
      createTunnel: async (_acc: string, name: string) => ({
        id: `cft_${name}`,
        name,
        token: 'eyJhIjoiYWNjX3dhdmU1IiwidCI6ImNmdF93YXZlNSIsInMiOiJzZWNyZXQifQ==',
      }),
      putTunnelIngress: async () => undefined,
      createDnsRecord: async () => ({ id: 'dns_wave5', upserted: true }),
      deleteDnsRecord: async () => undefined,
      deleteTunnel: async () => undefined,
      findTunnelByName: async () => null,
      getTunnelToken: async () => 'eyJhIjoiYWNjX3dhdmU1IiwidCI6ImNmdF93YXZlNSIsInMiOiJzZWNyZXQifQ==',
    });

    const mgr1 = new TunnelManager({
      projectRoot: root,
      urlPollMs: 10,
      urlTimeoutMs: 2_000,
      verifyReachabilityOnStart: false,
      spawn: () => {
        const sessionId = `sess_${++seq}`;
        outputs.set(sessionId, 'INF Registered tunnel connection connIndex=0\n');
        return { sessionId, pid: 4000 + seq };
      },
      stopSession: (sid) => {
        outputs.delete(sid);
      },
      readSession: (sid) => outputs.get(sid) ?? '',
      hasObservedExit: (sid) => !outputs.has(sid),
      cloudflare: {
        loadConfig: () => cfConfig,
        makeClient: () => makeMockCfClient(),
      },
    });

    const started = await mgr1.startNamed({
      targetPort: 7410,
      hostname: 'mcp.forge.example.com',
      actor: 'owner',
    });
    expect(started.state).toBe('running');
    expect(started.autoReconnect).toBe(true);

    const storeFile = tunnelStorePath(root);
    expect(existsSync(storeFile)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(storeFile).mode & 0o777).toBe(0o600);
    }

    // Simulate PC shutdown / control-plane restart with a brand-new TunnelManager
    const mgr2 = new TunnelManager({
      projectRoot: root,
      urlPollMs: 10,
      urlTimeoutMs: 2_000,
      verifyReachabilityOnStart: false,
      spawn: () => {
        const sessionId = `sess_reboot_${++seq}`;
        outputs.set(sessionId, 'INF Registered tunnel connection connIndex=0\n');
        return { sessionId, pid: 5000 + seq };
      },
      stopSession: (sid) => {
        outputs.delete(sid);
      },
      readSession: (sid) => outputs.get(sid) ?? '',
      hasObservedExit: (sid) => !outputs.has(sid),
      cloudflare: {
        loadConfig: () => cfConfig,
        makeClient: () => makeMockCfClient(),
      },
    });

    const hydrated = mgr2.list();
    expect(hydrated).toHaveLength(1);
    expect(hydrated[0]?.hostname).toBe('mcp.forge.example.com');
    expect(hydrated[0]?.state).toBe('stopped');
    expect(hydrated[0]?.autoReconnect).toBe(true);

    // Toggle autoReconnect off -> autoStartSavedTunnels skips it
    mgr2.setAutoReconnect(hydrated[0]!.id, false);
    const skipped = await mgr2.autoStartSavedTunnels({ actor: 'boot' });
    expect(skipped.attempted).toBe(0);
    expect(skipped.started).toBe(0);

    // Toggle autoReconnect back on -> autoStartSavedTunnels resumes it!
    mgr2.setAutoReconnect(hydrated[0]!.id, true);
    const resumed = await mgr2.autoStartSavedTunnels({ actor: 'boot' });
    expect(resumed.attempted).toBe(1);
    expect(resumed.started).toBe(1);
    expect(mgr2.get(hydrated[0]!.id).state).toBe('running');
    expect(mgr2.get(hydrated[0]!.id).publicUrl).toBe('https://mcp.forge.example.com');
  });
});

describe('Bilingual Semantic Tool Router (mcp_tool_search), MCP AudioContent & 1-Click MCP Hub HTTP API', () => {
  it('ranks tools via Vietnamese & English queries and serializes first-class MCP AudioContent blocks', async () => {
    const root = makeTempDir('ff-router-');
    const config = loadConfig({ projectRoot: root });
    config.policy.defaultMode = 'dev';
    config.adapters.serena.enabled = false;
    config.adapters.playwright.enabled = false;
    config.adapters.desktopCommander.enabled = false;

    const container = new Container(config);
    const registry = buildRegistry(container);
    registry.register(
      defineTool({
        name: 'audio_test_synth',
        description: 'Synthesize retro game explosion WAV audio clip.',
        group: 'creative',
        mutates: false,
        risk: 'LOW',
        inputSchema: { type: 'object', properties: {} },
        handler: async () => ({
          ok: true,
          data: { format: 'wav', durationMs: 120 },
          content: [
            {
              kind: 'audio',
              mimeType: 'audio/wav',
              data: Buffer.from('RIFFxxxxWAVEfmt ').toString('base64'),
            },
          ],
        }),
      }),
    );

    const viSearch = await registry.call('mcp_tool_search', {
      query: 'tạo âm thanh tiếng nổ wav',
      limit: 5,
    });
    expect(viSearch.ok).toBe(true);
    const matches = (viSearch.data as { matches: Array<{ name: string }> }).matches;
    expect(matches.length).toBeGreaterThan(0);
    expect(matches.some((m) => m.name.includes('audio') || m.name.includes('sfx'))).toBe(true);

    // Verify MCP wire serialization of AudioContent (`type: 'audio'`)
    const mcpServer = createMcpServer(registry, {
      name: 'ff-audio-test',
      version: '1.0.0',
      roots: [root],
      container,
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    try {
      await mcpServer.connect(sTrans);
      await client.connect(cTrans);
      const raw = await client.callTool({ name: 'audio_test_synth', arguments: {} });
      const parsed = CallToolResultSchema.parse(raw);
      const audioBlock = parsed.content.find((b) => b.type === 'audio');
      expect(audioBlock).toBeDefined();
      expect(audioBlock?.type === 'audio' ? audioBlock.mimeType : '').toBe('audio/wav');
    } finally {
      await client.close();
      await mcpServer.close();
    }
  });

  it('serves /fs/browse OS root defaults and mounts/unmounts 16-preset Creative MCPs via /mcp-hub/* HTTP API', async () => {
    const root = makeTempDir('ff-hub-http-');
    const config = loadConfig({ projectRoot: root });
    config.workspace.allowedDirectories = ['/', root];
    config.policy.defaultMode = 'dev';
    config.adapters.serena.enabled = false;
    config.adapters.playwright.enabled = false;
    config.adapters.desktopCommander.enabled = false;

    process.env.FOLDERFORGE_DISABLE_TUNNEL_AUTOSTART = '1';
    const container = new Container(config);
    const registry = buildRegistry(container);
    const server = startDashboard(container, registry, { host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolveListen) => {
      if (server.listening) resolveListen();
      else server.once('listening', () => resolveListen());
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Verify /fs/browse defaults to OS root when allowed
      const browseRes = await fetch(`${baseUrl}/fs/browse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(browseRes.status).toBe(200);
      const browseJson = (await browseRes.json()) as {
        osRoot: string;
        osRoots: string[];
        defaultFleetPath: string;
      };
      expect(browseJson.osRoot).toBe(resolveOsRoot());
      expect(browseJson.defaultFleetPath).toBe(resolveOsRoot());
      expect(browseJson.osRoots).toContain(resolveOsRoot());

      // 2. Verify /mcp-hub/catalog exposes all 16 presets
      const catRes = await fetch(`${baseUrl}/mcp-hub/catalog`);
      expect(catRes.status).toBe(200);
      const catJson = (await catRes.json()) as {
        summary: { totalPresets: number; mountedCount: number };
        presets: Array<{ id: string }>;
      };
      expect(catJson.summary.totalPresets).toBe(16);
      expect(catJson.presets).toHaveLength(16);

      // 3. Mount unity-mcp in 1 click -> registers facade tools immediately!
      const mountRes = await fetch(`${baseUrl}/mcp-hub/mount`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ presetId: 'unity-mcp', facade: true }),
      });
      expect(mountRes.status).toBe(200);
      const mountJson = (await mountRes.json()) as {
        ok: boolean;
        snapshot: { summary: { mountedCount: number; facadeToolSlotsUsed: number } };
      };
      expect(mountJson.ok).toBe(true);
      expect(mountJson.snapshot.summary.mountedCount).toBe(1);
      expect(mountJson.snapshot.summary.facadeToolSlotsUsed).toBe(2);
      expect(registry.get('unity-mcp__list_tools')).toBeDefined();
      expect(registry.get('unity-mcp__call_tool')).toBeDefined();

      // 4. Unmount unity-mcp -> cleans up facade tools
      const unmountRes = await fetch(`${baseUrl}/mcp-hub/unmount`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'unity-mcp' }),
      });
      expect(unmountRes.status).toBe(200);
      expect(registry.get('unity-mcp__list_tools')).toBeUndefined();
      expect(registry.get('unity-mcp__call_tool')).toBeUndefined();
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      delete process.env.FOLDERFORGE_DISABLE_TUNNEL_AUTOSTART;
    }
  });
});
