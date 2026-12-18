import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { Client as ModernClient } from '@modelcontextprotocol/client';
import { StdioClientTransport as ModernStdio } from '@modelcontextprotocol/client/stdio';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport as LegacyStdio } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

const requestOptions = { timeout: 15_000 };

interface ReadClient {
  listTools(): Promise<{ tools: Array<{ name: string }> }>;
  callTool(request: { name: string; arguments: Record<string, string> }): Promise<unknown>;
}

function reportedData(result: unknown): Record<string, unknown> {
  expect(result).not.toMatchObject({ isError: true });
  const value = result as { content: Array<{ type: string; text?: string }> };
  const block = value.content.find(part => part.type === 'text');
  if (!block?.text) throw new Error('Expected JSON text in the MCP response.');
  return (JSON.parse(block.text) as { data: Record<string, unknown> }).data;
}

async function verifyFirstRead(client: ReadClient, project: string, fixtureText: string) {
  const { tools } = await client.listTools();
  expect(tools.map(tool => tool.name)).toContain('file_read');
  const read = await client.callTool({ name: 'file_read', arguments: { path: 'hello.txt' } });
  expect(reportedData(read).content).toBe(fixtureText);

  // Legacy Observe may list mutating schemas; active runtime policy is the
  // relevant evidence. No mutator is ever invoked by this regression.
  const workspace = await client.callTool({ name: 'workspace_status', arguments: {} });
  const status = reportedData(workspace);
  expect(status.mode).toBe('readonly');
  expect(status.allowedDirectories).toContain(project);
}

// Unix's symlink below models a locally installed FolderForge bin in an
// isolated PATH. This does not install or launch Cursor or any external app.
it.skipIf(process.platform === 'win32').each([
  ['default legacy', false],
  ['explicitly enabled modern dual mode', true],
] as const)('boots a generated Observe workspace through %s stdio', async (_era, useModern) => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'folderforge-generated-config-')));
  try {
    const bin = join(scratch, 'bin');
    const home = join(scratch, 'home');
    const temporary = join(scratch, 'tmp');
    const project = join(scratch, 'project');
    for (const dir of [bin, home, temporary, project]) mkdirSync(dir);
    const executable = resolve('dist/main.js');
    const launcher = join(bin, 'folderforge');
    symlinkSync(executable, launcher);
    expect(realpathSync(launcher)).toBe(executable);

    const env = {
      PATH: [bin, process.env.PATH ?? ''].filter(Boolean).join(delimiter),
      HOME: home,
      TMPDIR: temporary,
      NPM_CONFIG_OFFLINE: 'true',
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
      FOLDERFORGE_APPROVALS_PATH: join(scratch, 'approvals.jsonl'),
    };
    const fixtureText = 'FolderForge generated Observe workspace fixture';
    writeFileSync(join(project, 'hello.txt'), fixtureText);
    const cli = (...args: string[]) => execFileSync('folderforge', args, {
      cwd: project, env, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL',
    });
    cli('init', '--project', project, '--profile', 'observe', '--json');
    cli('connect', 'cursor', '--project', project, '--write', '--json');

    const entry = JSON.parse(readFileSync(join(project, '.cursor', 'mcp.json'), 'utf8'))
      .mcpServers.folderforge as { command: string; args: string[] };
    expect(entry).toEqual({ command: 'folderforge', args: ['--stdio', '--project', project] });
    const configFile = join(project, '.folderforge', 'config.yaml');
    const config = parse(readFileSync(configFile, 'utf8'));
    expect(config.policy.defaultMode).toBe('readonly');
    expect(config.server.transport).toBe('stdio');
    expect(config.server.dashboard.enabled).toBe(false);
    expect(config.server.mcpProtocol.mode).toBe('legacy');
    if (useModern) {
      // Modern is an explicit opt-in for this local fixture, not a default.
      config.server.mcpProtocol.mode = 'dual';
      writeFileSync(configFile, stringify(config), { mode: 0o600 });
    }

    const transportOptions = { ...entry, cwd: project, env, stderr: 'pipe' } as const;
    const info = { name: 'generated-workspace-test', version: '1.0.0' };
    if (useModern) {
      const client = new ModernClient(info, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
      const transport = new ModernStdio(transportOptions);
      transport.stderr?.resume();
      try {
        await client.connect(transport, { timeout: 20_000 });
        await verifyFirstRead({
          listTools: () => client.listTools({}, requestOptions),
          callTool: request => client.callTool(request, requestOptions),
        }, project, fixtureText);
      } finally {
        try { await client.close(); } finally { await transport.close(); }
      }
    } else {
      const client = new LegacyClient(info, { capabilities: {} });
      const transport = new LegacyStdio(transportOptions);
      transport.stderr?.resume();
      try {
        await client.connect(transport, { timeout: 20_000 });
        await verifyFirstRead({
          listTools: () => client.listTools({}, requestOptions),
          callTool: request => client.callTool(request, undefined, requestOptions),
        }, project, fixtureText);
      } finally {
        try { await client.close(); } finally { await transport.close(); }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 150_000);
