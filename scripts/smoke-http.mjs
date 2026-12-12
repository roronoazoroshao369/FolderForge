import { spawn } from 'node:child_process';
import { makeHttpSmokeApiKey } from './smoke-http-auth.mjs';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
let child;
let logs = '';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a TCP port.');
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}

function parseRpcResponse(text, contentType) {
  if (contentType.includes('text/event-stream')) {
    const data = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    if (data.length === 0) throw new Error(`Empty MCP event stream: ${text}`);
    return JSON.parse(data.at(-1));
  }
  return JSON.parse(text);
}

async function rpc(url, key, method, params, id, session) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'x-api-key': key,
      ...session?.headers,
    },
    redirect: 'error',
    body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error('HTTP ' + response.status + ' for ' + method);
  if (session) checkSession(response.headers, session, id !== undefined);
  if (id === undefined) {
    if (response.status !== 202 || text) throw new Error('Expected an accepted MCP notification.');
    return;
  }
  let message;
  try {
    message = parseRpcResponse(text, response.headers.get('content-type') ?? '');
  } catch {
    throw new Error('Invalid MCP response for ' + method);
  }
  if (message?.jsonrpc !== '2.0' || message.id !== id || message.error || !message.result) {
    throw new Error('Unmatched or unsuccessful MCP response for ' + method);
  }
  return { result: message.result, headers: response.headers };
}

function checkSession(headers, session, requireEcho) {
  const echoed = headers.get('mcp-session-id');
  if (headers.get('x-folderforge-instance-id') !== session.instance ||
      ((requireEcho || echoed !== null) && echoed !== session.headers['mcp-session-id'])) {
    throw new Error('MCP smoke session or instance changed.');
  }
}

async function closeSession(url, key, session) {
  const closed = await fetch(url, {
    method: 'DELETE', headers: { 'x-api-key': key, ...session.headers }, redirect: 'error',
  });
  await closed.text();
  if (!closed.ok) throw new Error('MCP smoke session did not close.');
  checkSession(closed.headers, session, false);
}

// A stateless tools/list or file_read can succeed even when the retained
// transport is broken. Exercise the initialized session before the other probes.
export async function verifyReadSession(url, key, version) {
  const protocolVersion = '2024-11-05';
  const { result, headers } = await rpc(url, key, 'initialize', {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'folderforge-release-smoke', version: '1.0.0' },
  }, 1);
  const sessionId = headers.get('mcp-session-id');
  const instance = headers.get('x-folderforge-instance-id');
  if (!sessionId) throw new Error('MCP initialize did not identify a retained session.');
  const session = {
    instance,
    headers: { 'mcp-session-id': sessionId, 'mcp-protocol-version': protocolVersion },
  };
  let completed = false;
  try {
    if (!instance) throw new Error('MCP initialize did not identify the server instance.');
    if (result.serverInfo?.version !== version || result.protocolVersion !== protocolVersion) {
      throw new Error('Unexpected MCP server or protocol version.');
    }
    await rpc(url, key, 'notifications/initialized', undefined, undefined, session);
    const { result: listed } = await rpc(url, key, 'tools/list', undefined, 2, session);
    if (!Array.isArray(listed.tools) || !listed.tools.some(tool => tool.name === 'file_read')) {
      throw new Error('MCP discovery did not advertise file_read.');
    }
    const { result: read } = await rpc(url, key, 'tools/call', {
      name: 'file_read', arguments: { path: 'README.md' },
    }, 4, session);
    const block = read.content?.[0];
    let contents;
    if (!read.isError && block?.type === 'text') {
      try { contents = JSON.parse(block.text)?.data?.content; } catch { /* No raw payload in diagnostics. */ }
    }
    if (contents !== 'folderforge release smoke\n') throw new Error('MCP file_read did not return the smoke fixture.');
    completed = true;
    return listed;
  } finally {
    await closeSession(url, key, session).catch(error => {
      // A failed cleanup must not replace the first protocol error.
      if (completed) throw error;
    });
  }
}

async function waitForHealth(url) {
  let lastError;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child?.exitCode !== null) {
      throw new Error(`FolderForge exited before becoming healthy.\n${logs}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = new Error(`healthz returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error(`FolderForge did not become healthy: ${String(lastError)}\n${logs}`);
}

async function stopChild() {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    sleep(3000).then(() => false),
  ]);
  if (!exited && child.exitCode === null) child.kill('SIGKILL');
}

async function runSmoke(project) {
  const { defaultShell, quoteShellArg } = await import('../dist/core/shell.js');
  const authValue = makeHttpSmokeApiKey();
  const port = await freePort();
  const configPath = join(project, 'folderforge-smoke.yaml');
  writeFileSync(join(project, 'README.md'), 'folderforge release smoke\n');
  const failureScript = join(project, 'folderforge-fail-shell.cjs');
  writeFileSync(failureScript, "console.log('wire-out'); console.error('wire-error'); process.exit(7);\n");
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({ name: 'folderforge-http-smoke', version: '0.0.0', private: true }, null, 2)
  );
  writeFileSync(
    join(project, 'package-lock.json'),
    JSON.stringify(
      {
        name: 'folderforge-http-smoke',
        version: '0.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'folderforge-http-smoke', version: '0.0.0' },
        },
      },
      null,
      2
    )
  );
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        workspace: { defaultProject: project, allowedDirectories: [project] },
        policy: { defaultMode: 'danger' },
        // This throwaway loopback fixture exercises wire-level error evidence of a
        // host command, so it opts into the explicit trusted-host escape hatch.
        // Real deployments must use terminal.sandbox.mode docker or podman.
        terminal: { sandbox: { mode: 'process', requireInDanger: false } },
        tools: { preset: 'vibe-lite', enabled: ['pkg_audit', 'shell_exec'] },
        adapters: {
          serena: { enabled: false },
          playwright: { enabled: true },
          desktopCommander: { enabled: false },
        },
        server: {
          transport: 'http',
          http: { host: '127.0.0.1', port, requireAuth: true },
          dashboard: { enabled: false },
        },
      },
      null,
      2
    )
  );

  child = spawn(
    process.execPath,
    [
      join(root, 'dist', 'main.js'),
      '--config',
      configPath,
      '--project',
      project,
      '--http',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--no-dashboard',
      '--tools-preset',
      'vibe-lite',
      '--require-auth',
      '--api-key',
      authValue,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        FOLDERFORGE_APPROVALS_PATH: join(project, '.folderforge', 'approvals-smoke.jsonl'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const collect = (chunk) => {
    logs = `${logs}${chunk.toString()}`.slice(-65536);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);

  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(`${base}/healthz`);

  const unauthorized = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list' }),
  });
  if (unauthorized.status !== 401) {
    throw new Error(`Expected unauthenticated MCP request to return 401, got ${unauthorized.status}.`);
  }

  const listed = await verifyReadSession(`${base}/mcp`, authValue, packageJson.version);
  if (!Array.isArray(listed?.tools) || listed.tools.length <= 50) {
    throw new Error(`Expected uncapped vibe-lite to advertise more than 50 tools, got ${listed?.tools?.length}.`);
  }
  for (const name of ['file_write', 'git_status', 'process_kill', 'code_rename_symbol']) {
    if (!listed.tools.some((tool) => tool.name === name)) {
      throw new Error(`Expected vibe-lite to retain formerly auto-removed ${name}.`);
    }
  }

  if (!listed.tools.some((tool) => tool.name === 'pkg_audit')) {
    throw new Error('Explicitly enabled pkg_audit was not retained by vibe-lite.');
  }

  const { result: auditCall } = await rpc(
    `${base}/mcp`,
    authValue,
    'tools/call',
    { name: 'pkg_audit', arguments: {} },
    3
  );
  if (auditCall?.isError === true || !JSON.stringify(auditCall).includes('exitCode')) {
    throw new Error(`pkg_audit smoke call failed: ${JSON.stringify(auditCall)}`);
  }

  const { result: failedShell } = await rpc(
    `${base}/mcp`,
    authValue,
    'tools/call',
    {
      name: 'shell_exec',
      arguments: {
        command: [process.execPath, failureScript]
          .map((value) => quoteShellArg(defaultShell(), value))
          .join(' '),
      },
    },
    5
  );
  if (
    failedShell?.isError !== true ||
    failedShell?.structuredContent?.exitCode !== 7 ||
    !String(failedShell?.structuredContent?.stdout ?? '').includes('wire-out') ||
    !String(failedShell?.structuredContent?.stderr ?? '').includes('wire-error')
  ) {
    throw new Error(
      `shell_exec structured failure smoke did not preserve wire evidence: ${JSON.stringify(failedShell)}`
    );
  }

  // PRODUCT-CLEANUP-001A: the production HTTP entrypoint must no longer
  // accept requests for its proprietary Agent Loop execution gateway.
  // This is a disposable project; do not touch any existing loop records.
  const retiredModels = await fetch(`${base}/v1/models`, {
    headers: { 'x-api-key': authValue },
    signal: AbortSignal.timeout(15000),
  });
  await retiredModels.text();
  const retiredResponse = await fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': authValue },
    body: JSON.stringify({ model: 'folderforge-agent', input: 'retirement fixture' }),
    signal: AbortSignal.timeout(15000),
  });
  await retiredResponse.text();
  if (retiredModels.status !== 404 || retiredResponse.status !== 404) {
    throw new Error(
      `PRODUCT-CLEANUP-001A: retired Responses routes must return 404; models=${retiredModels.status}, responses=${retiredResponse.status}.`
    );
  }
  if (existsSync(join(project, '.folderforge', 'agent-loops', 'runs'))) {
    throw new Error('PRODUCT-CLEANUP-001A: retired gateway created Agent Loop state.');
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        version: packageJson.version,
        advertisedTools: listed.tools.length,
        auth: '401-without-key / success-with-key',
        toolCalls: ['file_read', 'pkg_audit', 'shell_exec:error-evidence'],
      },
      null,
      2
    )
  );
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const project = mkdtempSync(join(tmpdir(), 'folderforge-http-smoke-'));
  try {
    await runSmoke(project);
  } finally {
    await stopChild();
    rmSync(project, { recursive: true, force: true });
  }
}
