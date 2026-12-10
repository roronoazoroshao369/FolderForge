import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { stopChild } from './package-smoke-child-stop.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npmExecPath = process.env.npm_execpath;
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const temp = mkdtempSync(join(tmpdir(), 'folderforge pack ünicode-'));
let tarballPath;
let dashboardChild;
let oauthChild;
let oauthAuthorizationServer;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isWithinPath(parent, candidate) {
  const rel = relative(realpathSync(parent), realpathSync(candidate));
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isSamePath(left, right) {
  return relative(realpathSync(left), realpathSync(right)) === '';
}

async function waitForHealth(url, child, getLogs) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Packed OAuth CLI exited early:
${getLogs()}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // retry
    }
    await sleep(100);
  }
  throw new Error(`Packed OAuth CLI did not become healthy:
${getLogs()}`);
}

function parseRpcResponse(text, contentType) {
  if (contentType.includes('text/event-stream')) {
    const data = text.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).filter(Boolean);
    if (!data.length) throw new Error(`Empty packed OAuth MCP response: ${text}`);
    return JSON.parse(data.at(-1));
  }
  return JSON.parse(text);
}

function run(command, args, options = {}) {
  const env = { ...process.env, ...options.env };
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete env[name];
  }
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    env,
    encoding: 'utf8',
    stdio: options.capture === false ? 'inherit' : 'pipe',
  });
  if (result.status !== 0 || result.error !== undefined) {
    throw new Error(
      `${command} ${args.join(' ')} failed with code ${result.status ?? 'unknown'}\n` +
        `${result.stdout ?? ''}\n${result.stderr ?? result.error?.message ?? ''}`
    );
  }
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function runNpm(args, options = {}) {
  const sanitizedOptions = {
    ...options,
    env: {
      ...options.env,
      npm_config_dry_run: undefined,
      NPM_CONFIG_DRY_RUN: undefined,
    },
  };
  if (npmExecPath && existsSync(npmExecPath)) {
    return run(process.execPath, [npmExecPath, ...args], sanitizedOptions);
  }
  if (process.platform === 'win32') {
    throw new Error('npm_execpath is required for Windows package smoke. Run via npm run smoke:package.');
  }
  return run(npm, args, sanitizedOptions);
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not allocate a temporary TCP port.'));
        return;
      }
      server.close((error) => (error ? reject(error) : resolvePort(address.port)));
    });
  });
}

function parsePackReport(stdout) {
  const jsonEnd = stdout.lastIndexOf(']');
  if (jsonEnd < 0) throw new Error(`npm pack did not return JSON:\n${stdout}`);
  for (let jsonStart = stdout.lastIndexOf('[', jsonEnd); jsonStart >= 0; jsonStart = stdout.lastIndexOf('[', jsonStart - 1)) {
    try {
      const report = JSON.parse(stdout.slice(jsonStart, jsonEnd + 1));
      if (report[0]?.filename && Array.isArray(report[0].files)) return report;
    } catch {
      // Prepack output can contain ANSI control-sequence brackets before npm's JSON report.
    }
  }
  throw new Error(`npm pack report is missing valid filename/files JSON metadata:\n${stdout}`);
}

try {
  const packed = runNpm(['pack', '--json', '--ignore-scripts']);
  const packReport = parsePackReport(packed.stdout);
  const entry = packReport[0];

  tarballPath = join(root, entry.filename);
  const packagedFiles = new Set(entry.files.map((file) => file.path));
  for (const required of [
    'package.json',
    'README.md',
    'LICENSE',
    'dist/main.js',
    'dist/dashboard/static/index.html',
    // A release with the One-Click UI must ship the actual Mission Control
    // React bundle, not the fallback "frontend not installed" placeholder.
    'dist/dashboard/app/index.html',
    'dist/server/auth/oauth.js',
    'dist/chatgpt/cli.js',
    'dist/distributed/coordinator.js',
    'dist/distributed/http-server.js',
    'dist/distributed/worker-runtime.js',
    'dist/marketplace/marketplace-manager.js',
    'dist/plugins/sdk-cli.js',
    'dist/server/mcp-task-manager.js',
    'dist/server/mcp-resources.js',
    'dist/server/mcp-prompts.js',
    'dist/policy/policy-as-code.js',
    'dist/browser/network-proxy.js',
    'dist/browser/emulation-manager.js',
    'addons/folderforge_bridge/plugin.cfg',
    'addons/folderforge_bridge/plugin.gd',
    'addons/folderforge_bridge/runtime_bridge.gd',
    'docs/README.md',
    'docs/oauth.md',
    'docs/chatgpt-connect.md',
    'docs/adr-0004-oauth-resource-server.md',
    'docs/distributed-workers.md',
    'docs/marketplace.md',
    'docs/browser-emulation-flows.md',
    'docs/benchmark-operations.md',
    'docs/third-party-mcp-compatibility.md',
    'docs/runtime-soak.md',
    'docs/adr-0010-resumable-runtime-soak-evidence.md',
    'benchmarks/tasks/agent-evaluation.json',
    'benchmarks/schema/result.schema.json',
    'beta/schema/evidence.schema.json',
    'compatibility/child-mcp-third-party.json',
    'scripts/run-benchmarks.mjs',
    'scripts/beta-evidence.mjs',
    'scripts/child-mcp-third-party.mjs',
    'scripts/runtime-soak.mjs',
    'scripts/runtime-soak-lib.mjs',
    'scripts/test-runtime-soak-volume.mjs',
  ]) {
    if (!packagedFiles.has(required)) {
      throw new Error(`Packed tarball is missing required file: ${required}`);
    }
  }

  // The built app must reference hashed JS assets included in the tarball.
  // No network install of the frontend is expected on an end-user machine.
  if (![...packagedFiles].some(file =>
      file.startsWith('dist/dashboard/app/assets/') && file.endsWith('.js'))) {
    throw new Error('Packed Mission Control is missing its executable JavaScript assets.');
  }
  const spaFile = join(root, 'dist', 'dashboard', 'app', 'index.html');
  const spaHtml = readFileSync(spaFile, 'utf8');
  if (spaHtml.includes('optional frontend bundle is not installed') ||
      !/<script[^>]+src="[^"]+\.js"/.test(spaHtml)) {
    throw new Error('Packed Mission Control is a placeholder, not the built frontend.');
  }

  writeFileSync(
    join(temp, 'package.json'),
    JSON.stringify({ name: 'folderforge-package-smoke', version: '0.0.0', private: true }, null, 2)
  );
  runNpm(
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', tarballPath],
    { cwd: temp }
  );

  const installedRoot = join(temp, 'node_modules', '@musashishao', 'folderforge');
  const installedPackageJson = JSON.parse(
    readFileSync(join(installedRoot, 'package.json'), 'utf8')
  );
  if (installedPackageJson.scripts?.postinstall !== undefined) {
    throw new Error('Packed package still declares a postinstall lifecycle script.');
  }

  const binShim = join(
    temp,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'folderforge.cmd' : 'folderforge'
  );
  if (!existsSync(binShim)) {
    throw new Error(`npm did not create the expected FolderForge bin shim: ${binShim}`);
  }
  const installedCli = join(installedRoot, 'dist', 'main.js');
  if (!existsSync(installedCli)) {
    throw new Error(`Packed package is missing its installed CLI: ${installedCli}`);
  }
  const runCli = (args) => run(process.execPath, [installedCli, ...args], { cwd: temp });

  const version = runCli(['--version']).stdout.trim();
  const expected = `folderforge ${packageJson.version}`;
  if (version !== expected) {
    throw new Error(`CLI version mismatch: expected "${expected}", got "${version}".`);
  }

  const help = runCli(['--help']).stdout;
  for (const flag of [
    'doctor',
    'setup browser',
    'connect chatgpt',
    'chatgpt <command>',
    'distributed serve',
    'worker init|run',
    '--http',
    '--tools-preset',
    '--policy',
    '--auth <mode>',
    '--oauth-resource',
    '--oauth-issuer',
    '--oauth-resource-documentation',
    '--unsafe-oauth-http',
    '--allow-unauthenticated-tunnel',
  ]) {
    if (!help.includes(flag)) throw new Error(`CLI help is missing ${flag}.`);
  }
  const chatgptHelp = runCli(['connect', 'chatgpt', '--help']).stdout;
  for (const text of ['--quick', '--secure', '--public-url', 'status|doctor|repair|start|stop|disconnect', 'never stores']) {
    if (!chatgptHelp.includes(text)) throw new Error(`Packed ChatGPT help is missing ${text}.`);
  }

  const setupOutput = runCli(['setup', 'browser', '--dry-run', '--json']).stdout;
  const setup = JSON.parse(setupOutput);
  if (
    setup.schemaVersion !== 1 ||
    setup.exitCode !== 0 ||
    setup.browser !== 'chromium' ||
    setup.dryRun !== true ||
    !Array.isArray(setup.args)
  ) {
    throw new Error(`Browser setup dry-run returned an invalid report: ${setupOutput}`);
  }
  if (setup.command !== process.execPath || setup.args.slice(1).join(' ') !== 'install chromium') {
    throw new Error(`Browser setup resolved an unexpected command: ${setupOutput}`);
  }
  const resolvedPlaywrightCli = setup.args[0];
  const resolverModule = await import(pathToFileURL(join(installedRoot, 'dist', 'adapters', 'child-mcp', 'resolve.js')).href);
  const installedRuntime = resolverModule.resolvePlaywrightMcpRuntime();
  if (
    typeof resolvedPlaywrightCli !== 'string' ||
    !isWithinPath(temp, resolvedPlaywrightCli) ||
    !isSamePath(resolvedPlaywrightCli, installedRuntime.playwrightCliPath) ||
    typeof setup.runtimeVersion !== 'string' ||
    setup.runtimeVersion !== installedRuntime.playwrightVersion ||
    setupOutput.includes('npx')
  ) {
    throw new Error(`Browser setup did not use the @playwright/mcp-compatible package-local Playwright CLI: ${setupOutput}`);
  }

  // Verify the installed tarball resolves and handshakes the built-in adapter
  // entirely from its own dependency tree. The temp installation path contains
  // both spaces and Unicode, and npm is forced offline for the child process.
  const clientModule = await import(pathToFileURL(join(installedRoot, 'dist', 'adapters', 'child-mcp', 'client.js')).href);
  const adapterLaunch = resolverModule.resolveAdapterLaunch('playwright', {
    enabled: true,
    command: resolverModule.PACKAGE_LOCAL_PLAYWRIGHT_COMMAND,
    args: ['--isolated'],
  });
  if (
    adapterLaunch.command !== process.execPath ||
    adapterLaunch.source !== 'package-local' ||
    !adapterLaunch.args[0] ||
    !isWithinPath(temp, adapterLaunch.args[0]) ||
    adapterLaunch.args.join(' ').includes('npx')
  ) {
    throw new Error(`Packed Playwright adapter did not resolve package-locally: ${JSON.stringify(adapterLaunch)}`);
  }
  const adapterClient = new clientModule.StdioChildClient({
    adapter: 'playwright',
    command: adapterLaunch.command,
    args: adapterLaunch.args,
    cwd: temp,
    env: { npm_config_offline: 'true', NPM_CONFIG_OFFLINE: 'true' },
    inheritEnv: true,
    requestTimeoutMs: 5000,
  });
  try {
    await adapterClient.start();
    const adapterTools = await adapterClient.listTools(5000);
    if (!Array.isArray(adapterTools) || adapterTools.length === 0) {
      throw new Error('Packed Playwright adapter returned no tools.');
    }
  } finally {
    await adapterClient.stopAndWait(1000);
  }
  if (adapterClient.isReady()) {
    throw new Error('Packed Playwright adapter remained ready after bounded cleanup.');
  }

  // Exercise npm's global installation layout separately. This catches Node
  // installation and dependency-hoisting assumptions that a local install can
  // hide, without relying on npx or the global npm cache at adapter startup.
  const globalPrefix = join(temp, 'global prefix ünicode');
  mkdirSync(globalPrefix, { recursive: true });
  runNpm(
    ['install', '--global', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', globalPrefix, tarballPath],
    { cwd: temp }
  );
  const globalRoot = runNpm(['root', '--global', '--prefix', globalPrefix], { cwd: temp }).stdout.trim();
  const globalInstalledRoot = join(globalRoot, '@musashishao', 'folderforge');
  const globalCli = join(globalInstalledRoot, 'dist', 'main.js');
  if (!existsSync(globalCli)) {
    throw new Error(`Global npm installation is missing FolderForge: ${globalCli}`);
  }
  const globalVersion = run(process.execPath, [globalCli, '--version'], { cwd: temp }).stdout.trim();
  if (globalVersion !== expected) {
    throw new Error(`Global CLI version mismatch: expected "${expected}", got "${globalVersion}".`);
  }
  const globalSetupOutput = run(process.execPath, [globalCli, 'setup', 'browser', '--dry-run', '--json'], { cwd: temp }).stdout;
  const globalSetup = JSON.parse(globalSetupOutput);
  const globalResolver = await import(pathToFileURL(join(globalInstalledRoot, 'dist', 'adapters', 'child-mcp', 'resolve.js')).href);
  const globalRuntime = globalResolver.resolvePlaywrightMcpRuntime();
  if (
    globalSetup.exitCode !== 0 ||
    typeof globalSetup.args?.[0] !== 'string' ||
    !isWithinPath(globalPrefix, globalSetup.args[0]) ||
    !isSamePath(globalSetup.args[0], globalRuntime.playwrightCliPath) ||
    globalSetup.runtimeVersion !== globalRuntime.playwrightVersion ||
    globalSetupOutput.includes('npx')
  ) {
    throw new Error(`Global package did not resolve the package-local Playwright runtime: ${globalSetupOutput}`);
  }
  const globalClientModule = await import(pathToFileURL(join(globalInstalledRoot, 'dist', 'adapters', 'child-mcp', 'client.js')).href);
  const globalLaunch = globalResolver.resolveAdapterLaunch('playwright', {
    enabled: true,
    command: globalResolver.PACKAGE_LOCAL_PLAYWRIGHT_COMMAND,
    args: ['--isolated'],
  });
  const globalAdapterClient = new globalClientModule.StdioChildClient({
    adapter: 'playwright',
    command: globalLaunch.command,
    args: globalLaunch.args,
    cwd: temp,
    env: { npm_config_offline: 'true', NPM_CONFIG_OFFLINE: 'true' },
    inheritEnv: true,
    requestTimeoutMs: 5000,
  });
  try {
    await globalAdapterClient.start();
    const tools = await globalAdapterClient.listTools(5000);
    if (!Array.isArray(tools) || tools.length === 0) {
      throw new Error('Globally installed Playwright adapter returned no tools.');
    }
  } finally {
    await globalAdapterClient.stopAndWait(1000);
  }
  if (globalAdapterClient.isReady()) {
    throw new Error('Globally installed Playwright adapter remained ready after cleanup.');
  }

  const [httpPort, dashboardPort] = await Promise.all([freePort(), freePort()]);
  writeFileSync(
    join(temp, 'folderforge.yaml'),
    `server:\n  http:\n    host: 127.0.0.1\n    port: ${httpPort}\n  dashboard:\n    host: 127.0.0.1\n    port: ${dashboardPort}\n`
  );
  const doctorOutput = runCli(['doctor', '--json', '--project', temp]).stdout;
  const doctor = JSON.parse(doctorOutput);
  if (doctor.schemaVersion !== 1 || doctor.exitCode !== 0 || !Array.isArray(doctor.findings)) {
    throw new Error(`Doctor smoke returned an invalid report: ${doctorOutput}`);
  }
  for (const id of ['runtime.node', 'config.discovery', 'playwright.chromium', 'version.consistency']) {
    if (!doctor.findings.some((finding) => finding.id === id)) {
      throw new Error(`Doctor report is missing required finding: ${id}`);
    }
  }
  if (existsSync(join(temp, '.folderforge'))) {
    throw new Error('Doctor created .folderforge state during a read-only package smoke.');
  }

  const workerIdentityDir = join(temp, 'worker identity ünicode');
  const workerInitOutput = runCli(['worker', 'init', '--output', workerIdentityDir, '--json']).stdout;
  const workerInit = JSON.parse(workerInitOutput);
  for (const requiredPath of [workerInit.privateKeyPath, workerInit.publicKeyPath, join(workerIdentityDir, 'worker.json'), join(workerIdentityDir, '.gitignore')]) {
    if (typeof requiredPath !== 'string' || !existsSync(requiredPath)) {
      throw new Error(`Packed worker init is missing an identity artifact: ${workerInitOutput}`);
    }
  }
  if (!/^[a-f0-9]{64}$/.test(workerInit.publicKeyFingerprint ?? '')) {
    throw new Error(`Packed worker init returned an invalid public-key fingerprint: ${workerInitOutput}`);
  }
  if (process.platform !== 'win32') {
    const privateMode = statSync(workerInit.privateKeyPath).mode & 0o777;
    if (privateMode !== 0o600) throw new Error(`Packed worker private key mode must be 0600, got ${privateMode.toString(8)}.`);
  }

  const pluginSource = join(temp, 'plugin sdk ünicode');
  const pluginInitOutput = runCli([
    'plugin',
    'init',
    pluginSource,
    '--id',
    'packed-sdk-demo',
    '--name',
    'Packed SDK Demo',
    '--json',
  ]).stdout;
  const pluginInit = JSON.parse(pluginInitOutput);
  if (!pluginInit.ok || !existsSync(join(pluginSource, 'folderforge.plugin.json'))) {
    throw new Error(`Packed plugin init failed: ${pluginInitOutput}`);
  }
  const pluginValidateOutput = runCli(['plugin', 'validate', pluginSource, '--json']).stdout;
  const pluginValidate = JSON.parse(pluginValidateOutput);
  if (!pluginValidate.ok || pluginValidate.manifest?.id !== 'packed-sdk-demo') {
    throw new Error(`Packed plugin validate failed: ${pluginValidateOutput}`);
  }
  const pluginTestOutput = runCli(['plugin', 'test', pluginSource, '--json']).stdout;
  const pluginTest = JSON.parse(pluginTestOutput);
  if (!pluginTest.ok || !pluginTest.tools?.includes('health') || !pluginTest.tools?.includes('echo')) {
    throw new Error(`Packed plugin test failed: ${pluginTestOutput}`);
  }
  const pluginTarball = join(temp, 'packed-sdk-demo.tgz');
  const pluginPackOutput = runCli([
    'plugin',
    'pack',
    pluginSource,
    '--out',
    pluginTarball,
    '--json',
  ]).stdout;
  const pluginPack = JSON.parse(pluginPackOutput);
  if (!pluginPack.ok || !existsSync(pluginTarball) || !/^[a-f0-9]{64}$/.test(pluginPack.sha256 ?? '')) {
    throw new Error(`Packed plugin pack failed: ${pluginPackOutput}`);
  }

  if (!temp.includes(' ') || !temp.includes('ü')) {
    throw new Error(`Package smoke path did not preserve spaces and Unicode: ${temp}`);
  }

  let dashboardLogs = '';
  dashboardChild = spawn(process.execPath, [
    installedCli,
    '--project', temp,
    '--http',
    '--host', '127.0.0.1',
    '--port', String(httpPort),
    '--dashboard-port', String(dashboardPort),
    '--tools-preset', 'readonly',
    '--allow-unauthenticated-tunnel',
  ], { cwd: temp, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const collectDashboardLog = (chunk) => {
    dashboardLogs = `${dashboardLogs}${chunk.toString()}`.slice(-65536);
  };
  dashboardChild.stdout.on('data', collectDashboardLog);
  dashboardChild.stderr.on('data', collectDashboardLog);
  await waitForHealth(`http://127.0.0.1:${httpPort}/healthz`, dashboardChild, () => dashboardLogs);
  const dashboardResponse = await fetch(`http://127.0.0.1:${dashboardPort}/app/`);
  const dashboardHtml = await dashboardResponse.text();
  if (!dashboardResponse.ok || !dashboardHtml.includes('id="root"')) {
    throw new Error(
      `Packed dashboard SPA was not served: ${dashboardResponse.status}\n${dashboardHtml.slice(0, 500)}\n${dashboardLogs}`
    );
  }
  const assetMatch = dashboardHtml.match(/(?:src|href)="\.\/(assets\/[^"]+)"/);
  if (!assetMatch) {
    throw new Error(
      `Packed dashboard HTML did not reference a hashed asset\n${dashboardHtml.slice(0, 500)}`
    );
  }
  const assetResponse = await fetch(`http://127.0.0.1:${dashboardPort}/app/${assetMatch[1]}`);
  const assetBody = await assetResponse.text();
  if (!assetResponse.ok || assetBody.includes('<!doctype html>')) {
    throw new Error(
      `Packed dashboard asset was not served: ${assetResponse.status} for ${assetMatch[1]}`
    );
  }
  await stopChild(dashboardChild);
  dashboardChild = undefined;

  // Start the CLI from the installed tarball in OAuth mode against a deterministic local AS.
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const publicJwk = { ...(await exportJWK(publicKey)), kid: 'packed-key-1', alg: 'RS256', use: 'sig' };
  const [issuerPort, oauthMcpPort] = await Promise.all([freePort(), freePort()]);
  const issuer = `http://127.0.0.1:${issuerPort}`;
  const oauthBase = `http://127.0.0.1:${oauthMcpPort}`;
  const resource = `${oauthBase}/mcp`;
  oauthAuthorizationServer = createHttpServer((req, res) => {
    const path = new URL(req.url ?? '/', issuer).pathname;
    if (path === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
        client_id_metadata_document_supported: true,
        token_endpoint_auth_methods_supported: ['none'],
      }));
      return;
    }
    if (path === '/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => oauthAuthorizationServer.listen(issuerPort, '127.0.0.1', resolve));

  let oauthLogs = '';
  oauthChild = spawn(process.execPath, [
    installedCli,
    '--project', temp,
    '--http',
    '--host', '127.0.0.1',
    '--port', String(oauthMcpPort),
    '--no-dashboard',
    '--tools-preset', 'readonly',
    '--auth', 'oauth',
    '--oauth-resource', resource,
    '--oauth-issuer', issuer,
    '--oauth-scopes', 'folderforge:read,folderforge:write',
    '--oauth-client-registration', 'cimd',
    '--oauth-algorithms', 'RS256',
    '--oauth-resource-documentation', `${oauthBase}/oauth-docs`,
    '--unsafe-oauth-http',
    '--allow-unauthenticated-tunnel',
  ], { cwd: temp, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const collectOauthLog = (chunk) => { oauthLogs = `${oauthLogs}${chunk.toString()}`.slice(-65536); };
  oauthChild.stdout.on('data', collectOauthLog);
  oauthChild.stderr.on('data', collectOauthLog);
  await waitForHealth(`${oauthBase}/healthz`, oauthChild, () => oauthLogs);

  const challenge = await fetch(`${resource}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  if (challenge.status !== 401 || !challenge.headers.get('www-authenticate')?.includes('resource_metadata=')) {
    throw new Error(`Packed OAuth CLI did not return the RFC 9728 challenge: ${challenge.status}`);
  }
  const metadata = await fetch(`${oauthBase}/.well-known/oauth-protected-resource/mcp`);
  const metadataBody = await metadata.json();
  if (
    metadata.status !== 200 ||
    metadataBody.resource !== resource ||
    metadataBody.resource_documentation !== `${oauthBase}/oauth-docs`
  ) {
    throw new Error(`Packed OAuth metadata mismatch: ${JSON.stringify(metadataBody)}`);
  }
  const now = Math.floor(Date.now() / 1000);
  const accessToken = await new SignJWT({ scope: 'folderforge:read', client_id: 'packed-chatgpt' })
    .setProtectedHeader({ alg: 'RS256', kid: 'packed-key-1', typ: 'at+jwt' })
    .setIssuer(issuer)
    .setAudience(resource)
    .setSubject('packed-user')
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(privateKey);
  const listResponse = await fetch(resource, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  });
  const listText = await listResponse.text();
  const listMessage = parseRpcResponse(listText, listResponse.headers.get('content-type') ?? '');
  if (!listResponse.ok || !Array.isArray(listMessage.result?.tools) || listMessage.result.tools.length === 0) {
    throw new Error(`Packed OAuth tools/list failed: ${listResponse.status} ${listText}`);
  }
  if (oauthLogs.includes(accessToken)) throw new Error('Packed OAuth CLI leaked the access token into logs.');
  await stopChild(oauthChild);
  oauthChild = undefined;
  await new Promise((resolve) => oauthAuthorizationServer.close(resolve));
  oauthAuthorizationServer = undefined;

  console.log(
    JSON.stringify(
      {
        ok: true,
        package: basename(tarballPath),
        version: packageJson.version,
        files: entry.files.length,
        installedTo: temp,
        pathHasSpaces: temp.includes(' '),
        pathHasUnicode: temp.includes('ü'),
        playwrightAdapter: 'local + global package-local initialize/tools-list bounded-cleanup',
        oauth: 'packed-cli-startup / metadata / 401-challenge / signed-token-tools-list',
        distributedWorker: 'packed-worker-init / Ed25519 identity / private-key mode',
        pluginSdk: 'packed-init / validate / child-MCP test / deterministic pack',
        operations: 'benchmark + beta schemas and executable scripts packaged',
      },
      null,
      2
    )
  );
} finally {
  await stopChild(dashboardChild);
  await stopChild(oauthChild);
  if (oauthAuthorizationServer) {
    await new Promise((resolve) => oauthAuthorizationServer.close(resolve));
  }
  if (tarballPath) rmSync(tarballPath, { force: true });
  rmSync(temp, { recursive: true, force: true });
}
