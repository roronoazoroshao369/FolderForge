import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { buildFolderForgeServerArgs, buildOpenAiTunnelChildEnvironments } from '../../src/chatgpt/openai-tunnel.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';

const perRunToken = 'fixture-per-run-token';
const durableKey = 'fixture-durable-fleet-key';
const inheritedKey = 'fixture-inherited-api-key';
const controlPlaneKey = 'fixture-control-plane-key';
const packaged = process.env.FF_TUNNEL_CREDENTIAL_PACKAGED === '1';
const childMain = fileURLToPath(new URL(packaged ? '../../dist/main.js' : '../../src/main.ts', import.meta.url));
const sourceLoader = import.meta.resolve('tsx');

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  return address.port;
}

/** Exercise actual local HTTP auth using the tunnel's production argv/env and
 * generated Fleet YAML, without contacting any tunnel, OAuth provider or owner host. */
async function withLocalChild(
  scenario: { inheritedKeys?: boolean; controlKeyEnv?: string; direct?: boolean },
  check: (rpc: (credential?: string, header?: 'bearer' | 'api-key') => Promise<number>) => Promise<void>,
): Promise<void> {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'ff-tunnel-credential-')));
  try {
    const project = join(parent, 'project');
    const home = join(parent, 'home');
    mkdirSync(project);
    mkdirSync(home);
    const port = await freePort();
    const fleet = new FleetManager(parent);
    const created = fleet.create({
      projectPath: project, authMode: 'api-key', apiKey: durableKey, port,
      terminalExecution: 'sandbox-required', policyMode: 'readonly', toolsPreset: 'readonly',
    });
    const configPath = join(parent, '.folderforge', 'fleet', `${created.instance.id}.yaml`);
    const controlKeyEnv = scenario.controlKeyEnv ?? 'CONTROL_PLANE_API_KEY';
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: home, USERPROFILE: home, TMP: parent, TEMP: parent, TMPDIR: parent,
      XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
      FOLDERFORGE_APPROVALS_PATH: join(parent, 'approvals.jsonl'),
      CI: '1', [controlKeyEnv]: controlPlaneKey,
      ...(scenario.inheritedKeys ? { FOLDERFORGE_HTTP_API_KEYS: inheritedKey } : {}),
    };
    const args = scenario.direct
      ? [childMain, '--project', project, '--config', configPath, '--http', '--host', '127.0.0.1',
          '--port', String(port), '--no-dashboard', '--policy', 'readonly', '--tools-preset', 'readonly']
      : buildFolderForgeServerArgs(childMain, {
          projectRoot: project, configPath, dashboard: false, mcpPort: port,
          policyMode: 'readonly', toolsPreset: 'readonly',
        });
    const env = scenario.direct
      ? { ...baseEnv, FOLDERFORGE_HTTP_TOKEN: perRunToken }
      : buildOpenAiTunnelChildEnvironments(baseEnv, `env:${controlKeyEnv}`, perRunToken).serverEnv;
    const child = spawn(process.execPath, packaged ? args : ['--import', sourceLoader, ...args], {
      cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let exited = false;
    let startupError: Error | undefined;
    const stopped = new Promise<void>(resolve => {
      child.once('close', () => { exited = true; resolve(); });
      child.once('error', error => { startupError = error; });
    });
    // Bound child diagnostics; no inherited host secrets are present.
    let logs = '';
    const log = (chunk: Buffer) => { logs = (logs + chunk.toString('utf8')).slice(-4_000); };
    child.stdout.on('data', log);
    child.stderr.on('data', log);
    try {
      const url = new URL(`http://127.0.0.1:${port}/mcp`);
      await vi.waitFor(async () => {
        if (startupError || exited) throw new Error(`Fixture child failed: ${startupError?.message ?? logs}`);
        const response = await fetch(new URL('/healthz', url), { signal: AbortSignal.timeout(1_000) });
        await response.text();
        expect(response.status).toBe(200);
      }, { timeout: 8_000, interval: 50 });
      const rpc = async (credential?: string, header: 'bearer' | 'api-key' = 'api-key') => {
        const headers: Record<string, string> = {
          'content-type': 'application/json', accept: 'application/json, text/event-stream',
        };
        if (credential !== undefined) {
          if (header === 'bearer') headers.authorization = `Bearer ${credential}`;
          else headers['x-api-key'] = credential;
        }
        const response = await fetch(url, {
          method: 'POST', headers, signal: AbortSignal.timeout(2_000),
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } },
          }),
        });
        const body = await response.text();
        if (response.status === 200) {
          expect(body).toContain('protocolVersion');
          expect(body).toContain('serverInfo');
        }
        return response.status;
      };
      await check(rpc);
    } finally {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await Promise.race([stopped, sleep(1_500)]);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      await stopped;
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

describe(`actual ${packaged ? 'packaged' : 'source'} static tunnel local credential binding`, () => {
  it('accepts the per-run credential but rejects the durable Fleet API key', async () => {
    await withLocalChild({}, async rpc => {
      expect({
        missing: await rpc(), perRun: await rpc(perRunToken), perRunBearer: await rpc(perRunToken, 'bearer'),
        durableApiKey: await rpc(durableKey), durableBearer: await rpc(durableKey, 'bearer'),
      }).toEqual({ missing: 401, perRun: 200, perRunBearer: 200, durableApiKey: 401, durableBearer: 401 });
    });
  });

  it('rejects separately inherited static API keys', async () => {
    await withLocalChild({ inheritedKeys: true }, async rpc => {
      expect({
        missing: await rpc(), perRun: await rpc(perRunToken), inherited: await rpc(inheritedKey),
        durable: await rpc(durableKey),
      }).toEqual({ missing: 401, perRun: 200, inherited: 401, durable: 401 });
    });
  });

  it.each(['FOLDERFORGE_HTTP_TOKEN', 'FOLDERFORGE_HTTP_API_KEYS'])(
    'cannot bypass per-run auth when the control-plane environment key is %s',
    async controlKeyEnv => {
      await withLocalChild({ controlKeyEnv }, async rpc => {
        expect({
          missing: await rpc(), perRun: await rpc(perRunToken),
          durable: await rpc(durableKey), controlPlane: await rpc(controlPlaneKey),
        }).toEqual({ missing: 401, perRun: 200, durable: 401, controlPlane: 401 });
      });
    },
  );

  it('preserves ordinary direct static HTTP auth with both token and API keys', async () => {
    await withLocalChild({ direct: true }, async rpc => {
      expect({
        missing: await rpc(), token: await rpc(perRunToken), durable: await rpc(durableKey),
      }).toEqual({ missing: 401, token: 200, durable: 200 });
    });
  });
});
