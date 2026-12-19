import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

async function boundServer() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

function serverPort(server: Awaited<ReturnType<typeof boundServer>>): number {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  return address.port;
}

async function closeServer(server: Awaited<ReturnType<typeof boundServer>>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}

async function freePort(): Promise<number> {
  const server = await boundServer();
  const port = serverPort(server);
  await closeServer(server);
  return port;
}

describe.skipIf(process.platform === 'win32')('fatal startup cleanup', () => {
  it.each([
    { dashboardEnabled: false, trigger: 'missing-token' },
    { dashboardEnabled: true, trigger: 'missing-token' },
    { dashboardEnabled: false, trigger: 'http-bind' },
    { dashboardEnabled: true, trigger: 'http-bind' },
    { dashboardEnabled: true, trigger: 'dashboard-bind' },
  ])('waits for an initialized adapter to stop before $trigger fatal exit (dashboard=$dashboardEnabled)', async ({ dashboardEnabled, trigger }) => {
    const occupied = trigger === 'missing-token' ? null : await boundServer();
    const dashboardPort = dashboardEnabled
      ? trigger === 'dashboard-bind' ? serverPort(occupied!) : await freePort()
      : null;
    const httpPort = trigger === 'http-bind' ? serverPort(occupied!) : await freePort();
    const root = mkdtempSync(join(tmpdir(), 'ff-fatal-startup-'));
    const project = join(root, 'project');
    const home = join(root, 'home');
    mkdirSync(project);
    mkdirSync(home);
    const adapter = join(project, 'adapter.mjs');
    const ready = join(project, 'adapter-ready');
    const stopped = join(project, 'adapter-stopped');
    const exited = join(project, 'adapter-exited');
    const dashboardProbe = join(project, 'dashboard-probe');
    const config = join(project, 'config.json');
    try {
      // This real subprocess answers discovery but deliberately delays its
      // exit on SIGTERM. Its finite self-exit timer prevents a RED fixture
      // from leaving a permanent process behind when the parent fails.
      writeFileSync(adapter, `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createConnection } from 'node:net';
process.on('SIGTERM', () => setTimeout(async () => {
  if (${JSON.stringify(dashboardPort)} !== null) {
    const result = await new Promise(resolve => {
      const socket = createConnection({ host: '127.0.0.1', port: ${JSON.stringify(dashboardPort)} });
      socket.once('connect', () => { socket.destroy(); resolve('reachable'); });
      socket.once('error', error => { resolve(error.code); });
      socket.setTimeout(250, () => { socket.destroy(); resolve('timeout'); });
    });
    writeFileSync(${JSON.stringify(dashboardProbe)}, result);
  }
  writeFileSync(${JSON.stringify(stopped)}, 'stopped');
  process.exit(0);
}, 120));
process.on('exit', () => writeFileSync(${JSON.stringify(exited)}, 'exited'));
setTimeout(() => process.exit(0), 8_000).unref();
const lines = createInterface({ input: process.stdin });
lines.on('close', () => process.exit(0));
lines.on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: request.id, result: {
        protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'fatal-startup-test', version: '1.0.0' },
      },
    }) + '\\n');
  }
  if (request.method === 'tools/list') {
    writeFileSync(${JSON.stringify(ready)}, 'ready');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: request.id, result: { tools: [] },
    }) + '\\n');
  }
});
`);
      writeFileSync(config, JSON.stringify({
        workspace: { defaultProject: project, allowedDirectories: [project] },
        adapters: { fixture: { enabled: true, command: process.execPath, args: [adapter] } },
      }));
      // No ambient credentials, approval files or host operator state.
      const env: NodeJS.ProcessEnv = {
        HOME: home, USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, 'config'),
        XDG_DATA_HOME: join(home, 'data'),
        XDG_STATE_HOME: join(home, 'state'),
        XDG_CACHE_HOME: join(home, 'cache'),
        XDG_RUNTIME_DIR: home,
        TMPDIR: root, TMP: root, TEMP: root,
        FOLDERFORGE_APPROVALS_PATH: join(root, 'approvals.jsonl'),
      };
      if (process.env.PATH) env.PATH = process.env.PATH;
      const result = spawnSync(process.execPath, [
        '--import', import.meta.resolve('tsx'),
        fileURLToPath(new URL('../../src/main.ts', import.meta.url)),
        '--config', config, '--project', project,
        ...(dashboardPort === null ? ['--no-dashboard'] : ['--dashboard-port', String(dashboardPort)]),
        '--http', '--host', '127.0.0.1', '--port', String(httpPort), '--auth', 'token',
        ...(trigger === 'missing-token' ? [] : ['--token', 'fixture-token']),
      ], { env, encoding: 'utf8', timeout: 12_000 });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(trigger === 'missing-token'
        ? 'HTTP token authentication requires a configured credential'
        : 'EADDRINUSE');
      expect(existsSync(ready)).toBe(true);
      expect(existsSync(stopped)).toBe(true);
      expect(readFileSync(stopped, 'utf8')).toBe('stopped');
      expect(existsSync(exited)).toBe(true);
      expect(result.stderr).toContain('Fatal startup error');
      if (dashboardEnabled) {
        // A failing Dashboard bind must never close the unrelated process's
        // listener. A Dashboard successfully opened by this CLI must close.
        expect(readFileSync(dashboardProbe, 'utf8')).toBe(trigger === 'dashboard-bind' ? 'reachable' : 'ECONNREFUSED');
      }
      if (occupied) expect(occupied.listening).toBe(true);
    } finally {
      try {
        if (existsSync(ready)) {
          await vi.waitFor(() => expect(existsSync(exited)).toBe(true), { timeout: 2_000 });
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
        if (occupied) await closeServer(occupied);
      }
    }
  });
});
