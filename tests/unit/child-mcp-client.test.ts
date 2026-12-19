import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import {
  ChildMcpError,
  ChildMcpRequestError,
  StdioChildClient,
  classifyChildFailure,
  classifyChildFailureDisposition,
  type ChildMcpDiagnostic,
} from '../../src/adapters/child-mcp/client.js';
import { ChildMcpRegistry } from '../../src/adapters/child-mcp/registry.js';

const fixture = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'diagnostic-mcp-server.mjs'
);

interface ClientOptions {
  timeout?: number;
  stderrLimit?: number;
  pidFile?: string;
  auxiliaryFile?: string;
  cwd?: string;
  maxJsonRpcMessageBytes?: number;
  maxStdoutBufferBytes?: number;
  maxPendingRequests?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  onToolsListChanged?: () => void;
}

const clients: StdioChildClient[] = [];
const registries: ChildMcpRegistry[] = [];
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((child) => child.stopAndWait(200)));
  for (const registry of registries.splice(0)) registry.stopAll();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function client(mode: string, options: ClientOptions = {}): StdioChildClient {
  const instance = new StdioChildClient({
    adapter: 'playwright',
    command: process.execPath,
    args: [
      fixture,
      mode,
      ...((options.auxiliaryFile ?? options.pidFile)
        ? [options.auxiliaryFile ?? options.pidFile!]
        : []),
    ],
    ...(options.cwd ? { cwd: options.cwd } : {}),
    requestTimeoutMs: options.timeout ?? 1000,
    stderrLimit: options.stderrLimit ?? 16 * 1024,
    ...(options.maxJsonRpcMessageBytes !== undefined
      ? { maxJsonRpcMessageBytes: options.maxJsonRpcMessageBytes }
      : {}),
    ...(options.maxStdoutBufferBytes !== undefined
      ? { maxStdoutBufferBytes: options.maxStdoutBufferBytes }
      : {}),
    ...(options.maxPendingRequests !== undefined
      ? { maxPendingRequests: options.maxPendingRequests }
      : {}),
    ...(options.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
      : {}),
    ...(options.heartbeatTimeoutMs !== undefined
      ? { heartbeatTimeoutMs: options.heartbeatTimeoutMs }
      : {}),
    ...(options.onToolsListChanged
      ? { onToolsListChanged: options.onToolsListChanged }
      : {}),
  });
  clients.push(instance);
  return instance;
}

async function failure(action: () => Promise<unknown>): Promise<ChildMcpDiagnostic> {
  try {
    await action();
    throw new Error('Expected child MCP action to fail.');
  } catch (error) {
    expect(error).toBeInstanceOf(ChildMcpError);
    return (error as ChildMcpError).diagnostic;
  }
}

async function waitForExit(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
      throw error;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  return false;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

async function waitForFile(path: string): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (existsSync(path)) return true;
    await sleep(10);
  }
  return false;
}

async function waitForJsonFile(path: string): Promise<unknown> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (existsSync(path)) {
      try {
        return JSON.parse(readFileSync(path, 'utf8')) as unknown;
      } catch {
        // The writer may have created the file before completing the atomic payload.
      }
    }
    await sleep(10);
  }
  return undefined;
}

function resultText(result: unknown): string {
  const content = (result as { content?: Array<{ type?: string; text?: string }> })?.content;
  const text = content?.find((block) => block.type === 'text')?.text;
  if (typeof text !== 'string') throw new Error('Expected a text child MCP result.');
  return text;
}

describe('StdioChildClient diagnostics and protocol handling', () => {
  it('requests and negotiates the SDK latest protocol version', async () => {
    const child = client('success');
    await child.start();
    const tools = await child.listTools();

    expect(child.isReady()).toBe(true);
    expect(child.protocolVersion()).toBe(LATEST_PROTOCOL_VERSION);
    expect(child.supportsToolsListChanged()).toBe(false);
    expect(tools.map((tool) => tool.name)).toEqual(['echo']);
    expect(child.diagnostic()).toBeNull();
  });

  it('accepts a supported older protocol selected by the child', async () => {
    const child = client('legacy-protocol');
    await child.start();

    expect(child.protocolVersion()).toBe('2024-11-05');
    expect(child.isReady()).toBe(true);
  });

  it('rejects an unsupported protocol selected by the child', async () => {
    const child = client('unsupported-protocol');
    const diagnostic = await failure(() => child.start());

    expect(diagnostic).toMatchObject({
      phase: 'initialize',
      kind: 'unsupported_protocol_version',
    });
    expect(child.isReady()).toBe(false);
    expect(child.protocolVersion()).toBeNull();
  });

  it('follows tools/list cursor pagination until completion', async () => {
    const child = client('paginated-tools');
    await child.start();

    const tools = await child.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      'page-one',
      'page-two',
      'page-three',
    ]);
  });

  it('discovers every tool in a catalog above the former 10,000-tool cap', async () => {
    const child = client('large-tool-catalog');
    await child.start();
    const tools = await child.listTools();
    expect(tools).toHaveLength(10_010);
    expect(tools.at(-1)?.name).toBe('tool-9-1000');
    expect(child.isReady()).toBe(true);
  });

  it('follows a finite catalog beyond the former 1,000-page cap', async () => {
    const child = client('large-page-catalog', { timeout: 5000 });
    await child.start();
    const tools = await child.listTools();
    expect(tools).toHaveLength(1001);
    expect(tools.at(-1)?.name).toBe('tool-1000-0');
    expect(child.isReady()).toBe(true);
  });

  it('fails closed on endless unique cursors using a whole-discovery deadline', async () => {
    const child = client('infinite-pagination');
    await child.start();
    const diagnostic = await failure(() => child.listTools(100));
    expect(diagnostic).toMatchObject({
      phase: 'tools/list', kind: 'tools_list_timeout',
    });
    expect(child.isReady()).toBe(true);
  });

  it('detects a repeated tools/list cursor', async () => {
    const child = client('pagination-cycle');
    await child.start();

    const diagnostic = await failure(() => child.listTools());
    expect(diagnostic).toMatchObject({
      phase: 'tools/list',
      kind: 'tools_list_pagination_cycle',
    });
  });

  it('ignores tools/list_changed when the child did not advertise the capability', async () => {
    let changes = 0;
    const child = client('unadvertised-list-change', {
      onToolsListChanged: () => {
        changes += 1;
      },
    });
    await child.start();
    await child.listTools();
    await sleep(40);

    expect(child.supportsToolsListChanged()).toBe(false);
    expect(changes).toBe(0);
  });

  it('invalidates and refreshes the registry cache for advertised list changes', async () => {
    const registry = new ChildMcpRegistry({
      serena: {
        enabled: true,
        command: process.execPath,
        args: [fixture, 'list-change'],
        facade: true,
      },
    });
    registries.push(registry);

    const first = await registry.catalog('serena');
    expect(first.map((tool) => tool.name)).toEqual(['echo-v1']);
    await sleep(40);
    const second = await registry.catalog('serena');
    expect(second.map((tool) => tool.name)).toEqual(['echo-v2']);
  });

  it('isolates a JSON-RPC error from unrelated concurrent calls', async () => {
    const child = client('concurrent-calls', { timeout: 500 });
    await child.start();

    const slow = child.callTool('slow', { text: 'slow-ok', delayMs: 40 });
    const failed = child.callTool('fail', { delayMs: 10 }).then(
      () => new Error('Expected the deliberate request to fail.'),
      (error: unknown) => error
    );
    const fast = child.callTool('fast', { text: 'fast-ok', delayMs: 0 });

    expect(resultText(await fast)).toBe('fast-ok');
    const requestError = await failed;
    expect(requestError).toBeInstanceOf(ChildMcpRequestError);
    expect(requestError).toMatchObject({
      code: -32001,
      data: { tool: 'fail' },
      diagnostic: { phase: 'runtime', kind: 'json_rpc_error' },
    });
    expect(resultText(await slow)).toBe('slow-ok');
    expect(child.isReady()).toBe(true);
    expect(child.diagnostic()).toBeNull();
  });

  it('sends cancellation for an aborted call and ignores its late response', async () => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-child-cancel-'));
    tempRoots.push(root);
    const cancellationFile = join(root, 'cancelled.json');
    const child = client('cancel-call', { timeout: 500, auxiliaryFile: cancellationFile });
    await child.start();

    const controller = new AbortController();
    const pending = child.callTool(
      'slow',
      { text: 'late-abort' },
      { signal: controller.signal }
    ).then(
      () => new Error('Expected the aborted request to fail.'),
      (error: unknown) => error
    );
    controller.abort(new Error('caller cancelled'));

    const error = await pending;
    expect(error).toMatchObject({ name: 'AbortError', message: 'caller cancelled' });
    expect(await waitForJsonFile(cancellationFile)).toHaveLength(1);

    await sleep(150);
    expect(resultText(await child.callTool('fast', { text: 'after-abort' }))).toBe('after-abort');
    expect(child.isReady()).toBe(true);
    expect(child.diagnostic()).toBeNull();
  });

  it('times out one runtime call without draining concurrent work', async () => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-child-timeout-'));
    tempRoots.push(root);
    const cancellationFile = join(root, 'cancelled.json');
    const child = client('cancel-call', { timeout: 500, auxiliaryFile: cancellationFile });
    await child.start();

    const slow = child.callTool('slow', { text: 'late-timeout' }, { timeoutMs: 30 });
    const fast = child.callTool('fast', { text: 'parallel-ok' });
    const diagnostic = await failure(() => slow);

    expect(diagnostic).toMatchObject({
      phase: 'runtime',
      kind: 'request_timeout',
      timedOut: true,
    });
    expect(resultText(await fast)).toBe('parallel-ok');
    expect(await waitForFile(cancellationFile)).toBe(true);
    await sleep(150);
    expect(resultText(await child.callTool('fast', { text: 'after-timeout' }))).toBe('after-timeout');
    expect(child.isReady()).toBe(true);
    expect(child.diagnostic()).toBeNull();
  });

  it('answers child-initiated ping requests while remaining ready', async () => {
    const child = client('server-ping', { timeout: 500 });
    await child.start();

    const tools = await child.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['ping-ok']);
    expect(child.isReady()).toBe(true);
  });

  it('ignores an unknown malformed notification without corrupting the connection', async () => {
    const child = client('malformed-notification');
    await child.start();

    expect((await child.listTools()).map((tool) => tool.name)).toEqual(['echo']);
    expect(child.isReady()).toBe(true);
  });

  it('fails the connection on an invalid JSON-RPC response version', async () => {
    const child = client('invalid-jsonrpc-response');
    await child.start();

    const diagnostic = await failure(() => child.listTools());
    expect(diagnostic).toMatchObject({ phase: 'tools/list', kind: 'malformed_json_rpc' });
    expect(child.isReady()).toBe(false);
  });

  it('drains pending calls on crash and restarts the same client cleanly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-child-restart-'));
    tempRoots.push(root);
    const crashState = join(root, 'crashed-once');
    const child = client('crash-once', { timeout: 500, auxiliaryFile: crashState });
    await child.start();

    const first = child.callTool('echo', { text: 'first' }).then(
      () => new Error('Expected first pending request to fail.'),
      (error: unknown) => error
    );
    const second = child.callTool('echo', { text: 'second' }).then(
      () => new Error('Expected second pending request to fail.'),
      (error: unknown) => error
    );

    for (const error of await Promise.all([first, second])) {
      expect(error).toBeInstanceOf(ChildMcpError);
      expect(error).toMatchObject({
        diagnostic: { phase: 'runtime', kind: 'runtime_crash', exitCode: 7 },
      });
    }
    expect(existsSync(crashState)).toBe(true);
    expect(child.isReady()).toBe(false);

    await child.start();
    expect(resultText(await child.callTool('echo', { text: 'after-restart' }))).toBe('after-restart');
    expect(child.isReady()).toBe(true);
    expect(child.diagnostic()).toBeNull();
  });

  it('prevents a stale child exit from clobbering a rapid restart', async () => {
    const child = client('delayed-call', { timeout: 500 });
    await child.start();
    const oldPid = child.pid();
    const pending = child.callTool('slow', { text: 'old-child' }).then(
      () => new Error('Expected stopped request to fail.'),
      (error: unknown) => error
    );

    child.stop();
    await child.start();
    const stoppedError = await pending;
    expect(stoppedError).toMatchObject({ name: 'AbortError' });
    expect(child.pid()).not.toBe(oldPid);

    await sleep(50);
    expect((await child.listTools()).map((tool) => tool.name)).toEqual(['echo']);
    expect(child.isReady()).toBe(true);
  });

  it('fails closed when stdout grows past the unterminated buffer bound', async () => {
    const child = client('stdout-no-newline-flood', {
      maxJsonRpcMessageBytes: 512,
      maxStdoutBufferBytes: 1024,
    });

    const diagnostic = await failure(() => child.start());
    expect(diagnostic).toMatchObject({
      phase: 'initialize',
      kind: 'stdout_buffer_limit_exceeded',
    });
    expect(child.isReady()).toBe(false);
  });

  it('fails closed when one JSON-RPC line exceeds the message bound', async () => {
    const child = client('oversized-jsonrpc-line', {
      maxJsonRpcMessageBytes: 512,
      maxStdoutBufferBytes: 8192,
    });

    const diagnostic = await failure(() => child.start());
    expect(diagnostic).toMatchObject({
      phase: 'initialize',
      kind: 'json_rpc_message_too_large',
    });
    expect(child.isReady()).toBe(false);
  });

  it('applies request backpressure without tearing down the connection', async () => {
    const child = client('delayed-call', {
      timeout: 500,
      maxPendingRequests: 2,
    });
    await child.start();

    const first = child.callTool('slow', { text: 'first' });
    const second = child.callTool('slow', { text: 'second' });
    const rejected = await child.callTool('slow', { text: 'third' }).then(
      () => new Error('Expected pending request saturation to fail.'),
      (error: unknown) => error
    );

    expect(rejected).toBeInstanceOf(ChildMcpRequestError);
    expect(rejected).toMatchObject({
      diagnostic: { phase: 'runtime', kind: 'pending_request_limit_exceeded' },
    });
    expect(resultText(await first)).toBe('first');
    expect(resultText(await second)).toBe('second');
    expect(child.isReady()).toBe(true);
  });

  it('keeps a responsive idle child healthy and exposes transport counters', async () => {
    const child = client('success', {
      // Initialization launches a real Node child and may exceed 500ms on loaded
      // shared runners; heartbeat failure detection remains independently strict.
      timeout: 1_500,
      heartbeatIntervalMs: 30,
      heartbeatTimeoutMs: 250,
    });
    await child.start();
    await child.listTools();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = child.transportStats();
      if (current.heartbeatsSent >= 1 && current.responsesReceived >= 3) break;
      await sleep(10);
    }

    const stats = child.transportStats();
    expect(child.isReady()).toBe(true);
    expect(child.diagnostic()).toBeNull();
    expect(stats.heartbeatsSent).toBeGreaterThanOrEqual(1);
    expect(stats.requestsSent).toBeGreaterThanOrEqual(3);
    expect(stats.responsesReceived).toBeGreaterThanOrEqual(3);
    expect(stats.bytesReceived).toBeGreaterThan(0);
    expect(stats.bytesSent).toBeGreaterThan(0);
    expect(stats.pendingRequests).toBe(0);
    expect(stats.pendingHeartbeatRequests).toBeLessThanOrEqual(1);
  });

  it('closes an idle child that stops answering heartbeat pings', async () => {
    const child = client('ignore-ping', {
      timeout: 1_500,
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 20,
    });
    await child.start();

    for (let attempt = 0; attempt < 30 && child.isReady(); attempt += 1) {
      await sleep(10);
    }

    expect(child.isReady()).toBe(false);
    expect(child.diagnostic()).toMatchObject({
      phase: 'runtime',
      kind: 'heartbeat_timeout',
      timedOut: true,
    });
  });

  it('rejects an oversized outbound request without tearing down the connection', async () => {
    const child = client('success', {
      maxJsonRpcMessageBytes: 1024,
      maxStdoutBufferBytes: 2048,
    });
    await child.start();

    const error = await child.callTool('echo', { text: 'x'.repeat(4096) }).then(
      () => new Error('Expected oversized outbound request to fail.'),
      (value: unknown) => value
    );

    expect(error).toBeInstanceOf(ChildMcpRequestError);
    expect(error).toMatchObject({
      diagnostic: { phase: 'runtime', kind: 'json_rpc_message_too_large' },
    });
    expect(child.isReady()).toBe(true);
    expect(child.diagnostic()).toBeNull();
    expect(resultText(await child.callTool('echo', { text: 'after-large-request' })))
      .toBe('after-large-request');
  });

  it.each([
    ['invalid_adapter_arguments', 'configuration'],
    ['unsupported_protocol_version', 'compatibility'],
    ['json_rpc_message_too_large', 'resource'],
    ['runtime_crash', 'transient'],
    ['browser_launch_failure', 'transient'],
    ['shutdown_failure', 'shutdown'],
  ] as const)('classifies %s failures as %s', (kind, disposition) => {
    expect(classifyChildFailureDisposition(kind)).toBe(disposition);
  });

  it('validates protocol output bounds at construction time', () => {
    expect(() => new StdioChildClient({
      adapter: 'playwright',
      command: process.execPath,
      args: [fixture, 'success'],
      maxJsonRpcMessageBytes: 2048,
      maxStdoutBufferBytes: 1024,
    })).toThrow('maxStdoutBufferBytes must be greater than or equal to maxJsonRpcMessageBytes');
  });

  it.each([
    ['spawn', { message: 'spawn ENOENT', code: 'ENOENT' }, 'executable_not_found'],
    ['initialize', { stderr: 'npm ERR! E404 package not found' }, 'npm_package_resolution_failure'],
    ['initialize', { stderr: 'network fetch failed EAI_AGAIN' }, 'network_or_cache_failure'],
    ['runtime', { stderr: "browser executable doesn't exist; run playwright install" }, 'missing_chromium'],
    ['runtime', { stderr: 'Failed to launch browser process' }, 'browser_launch_failure'],
    ['spawn', { stderr: 'Operation not permitted: macOS quarantine' }, 'permission_or_quarantine'],
    ['spawn', { stderr: 'Bad CPU type in executable' }, 'architecture_mismatch'],
    ['initialize', { stderr: 'Unsupported Node.js version; requires Node 22' }, 'unsupported_node_version'],
  ] as const)(
    'classifies %s diagnostics as %s',
    (phase, input, expected) => {
      expect(classifyChildFailure(phase, input)).toBe(expected);
    }
  );

  it('classifies spawn ENOENT without hanging', async () => {
    const child = new StdioChildClient({
      adapter: 'playwright',
      command: join(tmpdir(), 'folderforge-command-that-does-not-exist'),
      args: [],
      requestTimeoutMs: 100,
    });
    clients.push(child);

    const diagnostic = await failure(() => child.start());
    expect(diagnostic).toMatchObject({ phase: 'spawn', kind: 'executable_not_found', timedOut: false });
    expect(diagnostic.spawnError).toBeTruthy();
    expect(child.isReady()).toBe(false);
  });

  it('captures exit code 1 and actionable stderr before initialize', async () => {
    const diagnostic = await failure(() => client('exit-before-init').start());

    expect(diagnostic.phase).toBe('initialize');
    expect(diagnostic.kind).toBe('invalid_adapter_arguments');
    expect(diagnostic.exitCode).toBe(1);
    expect(diagnostic.stderrTail).toContain('invalid adapter arguments');
    expect(diagnostic.remediation).toContain('adapters.playwright.args');
  });

  it('bounds excessive stderr and redacts secret-like content', async () => {
    const diagnostic = await failure(() => client('stderr-flood-exit', { stderrLimit: 4096 }).start());

    expect(diagnostic.stderrTail.length).toBeLessThanOrEqual(4096);
    expect(diagnostic.stderrTail).toContain('[REDACTED]');
    expect(diagnostic.stderrTail).not.toContain(`sk-${'a'.repeat(32)}`);
  });

  it('classifies initialize timeout and cleans up the process', async () => {
    const root = mkdtempSync(join(tmpdir(), 'folder forge ünicode-'));
    tempRoots.push(root);
    const pidFile = join(root, 'child.pid');
    const child = client('initialize-timeout', { timeout: 500, pidFile, cwd: root });

    const start = child.start();
    expect(await waitForFile(pidFile)).toBe(true);
    const diagnostic = await failure(() => start);
    expect(diagnostic).toMatchObject({ phase: 'initialize', kind: 'initialize_timeout', timedOut: true });
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(await waitForExit(pid)).toBe(true);
  });

  it('classifies tools/list timeout separately from initialize', async () => {
    // The child must first initialize on busy macOS/Windows CI workers.
    // Keep the intentional tools/list request timeout at 80 ms below.
    // This is a test-only startup allowance, not a production default.
    const child = client('tools-list-timeout', { timeout: 3000 });
    await child.start();

    const diagnostic = await failure(() => child.listTools(80));
    expect(diagnostic).toMatchObject({ phase: 'tools/list', kind: 'tools_list_timeout', timedOut: true });
    expect(child.isReady()).toBe(true);
  });

  it('treats malformed child stdout as a JSON-RPC protocol failure', async () => {
    const diagnostic = await failure(() => client('malformed').start());
    expect(diagnostic).toMatchObject({ phase: 'initialize', kind: 'malformed_json_rpc' });
  });

  it('rejects an invalid tools/list result', async () => {
    const child = client('invalid-tools-list');
    await child.start();

    const diagnostic = await failure(() => child.listTools());
    expect(diagnostic).toMatchObject({ phase: 'tools/list', kind: 'tools_list_failure' });
  });

  it('classifies a crash after readiness as runtime failure', async () => {
    const child = client('crash-after-ready');
    await child.start();
    await child.listTools();

    const diagnostic = await failure(() => child.callTool('echo', { text: 'hello' }));
    expect(diagnostic).toMatchObject({ phase: 'runtime', kind: 'runtime_crash', exitCode: 7 });
    expect(diagnostic.stderrTail).toContain('runtime browser crash');
    expect(child.isReady()).toBe(false);
  });
});
