#!/usr/bin/env node
/**
 * FolderForge 1-Click Zero-Docker Cross-Platform Launcher (`scripts/quickstart.mjs`).
 *
 * Designed for non-technical and technical users alike on Windows, macOS, and Linux:
 * - Requires NO Docker (runs directly in safe Native Host `process` mode; uses Docker automatically later only if the user chooses).
 * - Automatically installs npm dependencies & builds Mission Control UI on first launch if missing.
 * - Automatically generates & persists a 0600 credential in `.folderforge/quickstart-auth.json` (reused across restarts).
 * - Automatically checks/picks open ports (defaults: 7410 for HTTP MCP, 7420 for Mission Control Dashboard) or re-opens the browser if already running.
 * - Starts BOTH the Streamable HTTP MCP endpoint AND Mission Control Dashboard, then opens the default OS browser signed in automatically.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { get as httpGet, request as httpRequest } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, join, parse as parsePath, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseCli(argv) {
  const opts = {
    mcpPort: Number(process.env.FOLDERFORGE_MCP_PORT || 7410),
    dashboardPort: Number(process.env.FOLDERFORGE_DASHBOARD_PORT || 7420),
    project: process.env.FOLDERFORGE_WORKSPACE ? resolve(process.env.FOLDERFORGE_WORKSPACE) : ROOT,
    openBrowser: true,
    selfTest: false,
    forceRebuild: process.env.FOLDERFORGE_FORCE_BUILD === '1',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--no-open') opts.openBrowser = false;
    else if (a === '--rebuild') opts.forceRebuild = true;
    else if (a === '--self-test') {
      opts.selfTest = true;
      opts.openBrowser = false;
    } else if (a === '--port' && argv[i + 1]) {
      opts.mcpPort = Number(argv[++i]);
    } else if (a === '--dashboard-port' && argv[i + 1]) {
      opts.dashboardPort = Number(argv[++i]);
    } else if ((a === '--project' || a === '-p') && argv[i + 1]) {
      opts.project = resolve(argv[++i]);
    }
  }
  return opts;
}

function osLabel() {
  if (process.platform === 'win32') return 'Windows';
  if (process.platform === 'darwin') return 'macOS';
  if (process.platform === 'linux') return 'Linux';
  return process.platform;
}

function checkNodeVersion() {
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(major) || major < 22) {
    console.error('====================================================================');
    console.error(`[FolderForge] Can Node.js >= 22.0.0 (hien tai: v${process.versions.node}).`);
    console.error('Vui long tai va cai dat ban Node.js LTS tai: https://nodejs.org/');
    console.error('====================================================================');
    process.exit(1);
  }
}

function runNpmStep(label, args, cwd = ROOT) {
  console.log(`\n[FolderForge] ${label}...`);
  const res =
    process.platform === 'win32'
      ? spawnSync(['npm.cmd', ...args].join(' '), { cwd, stdio: 'inherit', shell: true })
      : spawnSync('npm', args, { cwd, stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`[FolderForge] Buoc "${label}" that bai (ma loi ${res.status ?? 1}).`);
    process.exit(res.status ?? 1);
  }
}

function computeSourceFingerprint() {
  const metaCachePath = join(ROOT, 'dist', '.quickstart-source-meta.json');
  let prevMeta = {};
  if (existsSync(metaCachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(metaCachePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
        prevMeta = parsed.files;
      }
    } catch {
      prevMeta = {};
    }
  }

  const nextMeta = {};
  let cacheDirty = false;
  const hash = createHash('sha256');

  const digestOneFile = (relKey, fullPath) => {
    const st = statSync(fullPath);
    const mtimeMs = Math.trunc(st.mtimeMs);
    const size = st.size;
    const cached = prevMeta[relKey];
    let fileDigest;
    if (
      cached &&
      cached.mtimeMs === mtimeMs &&
      cached.size === size &&
      typeof cached.sha256 === 'string' &&
      cached.sha256.length === 64
    ) {
      fileDigest = cached.sha256;
    } else {
      fileDigest = createHash('sha256').update(readFileSync(fullPath)).digest('hex');
      cacheDirty = true;
    }
    nextMeta[relKey] = { mtimeMs, size, sha256: fileDigest };
    hash.update(relKey);
    hash.update('\0');
    hash.update(fileDigest);
    hash.update('\0');
  };

  const walk = (dir) => {
    if (!existsSync(dir)) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(?:ts|tsx|css|html|json|mjs)$/.test(entry.name)) {
        digestOneFile(relative(ROOT, full).replace(/\\/g, '/'), full);
      }
    }
  };
  for (const sub of ['src', 'packages/adapter-godot/src', 'packages/mission-control/src']) {
    walk(join(ROOT, sub));
  }
  for (const file of [
    'package.json',
    'tsconfig.json',
    'packages/mission-control/index.html',
    'packages/mission-control/package.json',
    'packages/mission-control/tsconfig.json',
    'packages/mission-control/vite.config.ts',
  ]) {
    const full = join(ROOT, file);
    if (existsSync(full)) {
      digestOneFile(file, full);
    }
  }

  if (cacheDirty || Object.keys(prevMeta).length !== Object.keys(nextMeta).length) {
    try {
      mkdirSync(join(ROOT, 'dist'), { recursive: true });
      writeFileSync(
        metaCachePath,
        JSON.stringify({ schemaVersion: 1, files: nextMeta }) + '\n',
        'utf8',
      );
    } catch {
      /* non-fatal if dist is read-only */
    }
  }

  return hash.digest('hex');
}

function ensureBuilt(forceRebuild = false) {
  const rootMods = existsSync(join(ROOT, 'node_modules'));
  const mcDir = join(ROOT, 'packages', 'mission-control');
  const mcPkg = existsSync(join(mcDir, 'package.json'));
  const mcMods = !mcPkg || existsSync(join(mcDir, 'node_modules'));
  const mainJsPath = join(ROOT, 'dist', 'main.js');
  const spaHtmlPath = join(ROOT, 'dist', 'dashboard', 'app', 'index.html');
  const stampPath = join(ROOT, 'dist', '.quickstart-build-stamp.json');
  const mainJs = existsSync(mainJsPath);
  const spaHtml = existsSync(spaHtmlPath);
  const currentHash = computeSourceFingerprint();

  let stampMatches = false;
  if (!forceRebuild && mainJs && spaHtml && existsSync(stampPath)) {
    try {
      const saved = JSON.parse(readFileSync(stampPath, 'utf8'));
      stampMatches = saved?.sourceHash === currentHash;
    } catch {
      stampMatches = false;
    }
  }

  if (rootMods && mcMods && mainJs && spaHtml && stampMatches) {
    return;
  }

  const isFirstInstall = !rootMods || !mcMods;
  console.log('====================================================================');
  console.log(
    isFirstInstall
      ? ' [FolderForge] Khoi tao lan dau (tu dong cai dat & bien dich)...'
      : ' [FolderForge] Phat hien cap nhat ma nguon — dang tu dong bien dich lai...',
  );
  console.log(' Cac lan mo sau se vao thang Dashboard trong ~1 giay!');
  console.log('====================================================================');

  // Install Mission Control SPA dependencies FIRST so root `npm ci` (`prepare` -> `npm run build`)
  // compiles adapter-godot + Mission Control SPA + root TypeScript in one clean pass.
  if (mcPkg && !existsSync(join(mcDir, 'node_modules'))) {
    const mcArgs = existsSync(join(mcDir, 'package-lock.json'))
      ? ['ci', '--no-audit', '--no-fund']
      : ['install', '--no-audit', '--no-fund'];
    runNpmStep('1/3 Cai dat giao dien Mission Control Dashboard', mcArgs, mcDir);
  }

  if (!rootMods) {
    const installArgs = existsSync(join(ROOT, 'package-lock.json'))
      ? ['ci', '--no-audit', '--no-fund']
      : ['install', '--no-audit', '--no-fund'];
    runNpmStep('2/3 Cai dat thu vien chinh & tu dong bien dich he thong', installArgs, ROOT);
  } else {
    runNpmStep('Bien dich ma nguon & giao dien Dashboard', ['run', 'build'], ROOT);
  }

  if (!existsSync(mainJsPath) || !existsSync(spaHtmlPath)) {
    runNpmStep('3/3 Bien dich ma nguon & giao dien Dashboard', ['run', 'build'], ROOT);
  }

  try {
    mkdirSync(join(ROOT, 'dist'), { recursive: true });
    writeFileSync(
      stampPath,
      JSON.stringify({ schemaVersion: 1, builtAt: new Date().toISOString(), sourceHash: currentHash }, null, 2) + '\n',
      'utf8',
    );
  } catch {
    /* non-fatal if dist is read-only */
  }
}

function safeRealpath(dir) {
  try {
    return realpathSync.native(resolve(dir));
  } catch {
    return resolve(dir);
  }
}

function resolveOsRoot() {
  if (process.platform === 'win32') {
    const sysDrive = (process.env.SystemDrive || process.env.SYSTEMDRIVE || '').trim();
    if (/^[A-Za-z]:[\\/]*$/.test(sysDrive)) {
      return `${sysDrive[0].toUpperCase()}:\\`;
    }
    const parsed = parsePath(process.cwd()).root;
    if (parsed && /^[A-Za-z]:[\\/]*$/.test(parsed)) {
      return `${parsed[0].toUpperCase()}:\\`;
    }
    return 'C:\\';
  }
  return '/';
}

function discoverOsRoots() {
  const primary = resolveOsRoot();
  if (process.platform !== 'win32') {
    return [primary];
  }
  const roots = [primary];
  const seen = new Set([primary.toUpperCase()]);
  for (let code = 67; code <= 90; code += 1) {
    const drive = `${String.fromCharCode(code)}:\\`;
    if (seen.has(drive)) continue;
    try {
      if (existsSync(drive) && statSync(drive).isDirectory()) {
        seen.add(drive);
        roots.push(drive);
      }
    } catch {
      /* skip unready drive */
    }
  }
  return roots;
}

function discoverSafeAllowedDirs(projectRoot) {
  const home = safeRealpath(homedir());
  const candidates = [...discoverOsRoots()];
  const envExtra = (process.env.FOLDERFORGE_ALLOWED_DIRS || '')
    .split(delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  candidates.push(...envExtra);
  candidates.push(home);

  const projectParent = dirname(resolve(projectRoot));
  candidates.push(projectParent);

  const subNames = ['Desktop', 'Documents', 'Downloads', 'Projects', 'Repos', 'Workspaces', 'Developer', 'Code', join('source', 'repos')];
  for (const name of subNames) {
    candidates.push(join(home, name));
  }
  for (const odVar of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const odRoot = process.env[odVar]?.trim();
    if (odRoot) {
      candidates.push(join(odRoot, 'Desktop'), join(odRoot, 'Documents'));
    }
  }

  const accepted = [];
  const seen = new Set([safeRealpath(projectRoot)]);
  for (const raw of candidates) {
    try {
      if (!existsSync(raw) || !statSync(raw).isDirectory()) continue;
      const canon = safeRealpath(raw);
      if (seen.has(canon)) continue;
      seen.add(canon);
      accepted.push(canon);
    } catch {
      /* skip unreadable candidate */
    }
  }
  return accepted;
}

function loadOrCreateQuickstartToken(projectRoot) {
  const stateDir = join(projectRoot, '.folderforge');
  mkdirSync(stateDir, { recursive: true });
  const authFile = join(stateDir, 'quickstart-auth.json');
  if (existsSync(authFile)) {
    try {
      const parsed = JSON.parse(readFileSync(authFile, 'utf8'));
      if (typeof parsed.token === 'string' && parsed.token.length >= 32) {
        return { token: parsed.token, authFile };
      }
    } catch {
      /* regenerate if corrupted */
    }
  }
  const token = randomBytes(32).toString('hex');
  const tmp = `${authFile}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify({ schemaVersion: 1, createdAt: new Date().toISOString(), token }, null, 2) + '\n',
    { encoding: 'utf8', mode: 0o600 },
  );
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* Windows ACLs apply user profile permissions */
  }
  renameSync(tmp, authFile);
  return { token, authFile };
}

function probeDashboardReady(port, token, timeoutMs = 1000) {
  return new Promise((resolvePromise) => {
    const req = httpGet(
      {
        host: '127.0.0.1',
        port,
        path: '/status',
        headers: token ? { authorization: `Bearer ${token}` } : {},
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => {
          resolvePromise(res.statusCode === 200 && body.includes('"server"'));
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolvePromise(false);
    });
    req.on('error', () => resolvePromise(false));
  });
}

function probeHttpReachable(port, path = '/mcp', timeoutMs = 1000) {
  return new Promise((resolvePromise) => {
    const req = httpGet(
      { host: '127.0.0.1', port, path, timeout: timeoutMs },
      (res) => {
        res.resume();
        resolvePromise(res.statusCode !== undefined && res.statusCode < 500);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolvePromise(false);
    });
    req.on('error', () => resolvePromise(false));
  });
}

function isPortFree(port) {
  return new Promise((resolvePromise) => {
    const srv = createTcpServer();
    srv.once('error', () => resolvePromise(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolvePromise(true));
    });
  });
}

async function pickFreePort(preferred, excludePort) {
  for (let p = preferred; p < preferred + 30; p += 1) {
    if (p === excludePort) continue;
    if (await isPortFree(p)) return p;
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const srv = createTcpServer();
    srv.once('error', rejectPromise);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const chosen = typeof addr === 'object' && addr ? addr.port : preferred;
      srv.close(() => resolvePromise(chosen));
    });
  });
}

function openSystemBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', 'Start-Process $env:FF_OPEN_URL'],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: { ...process.env, FF_OPEN_URL: url },
        },
      );
      child.on('error', () => {
        const fallback = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        fallback.unref();
      });
      child.unref();
      return true;
    }
    if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
      return true;
    }
    if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
      return true;
    }
  } catch {
    /* URL is printed in console if browser auto-open is unavailable */
  }
  return false;
}

function detectDockerOptional() {
  try {
    const cmd = process.platform === 'win32' ? 'docker.exe' : 'docker';
    const r = spawnSync(cmd, ['info', '--format', '{{.ServerVersion}}'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
    });
    if (r.status === 0 && String(r.stdout ?? '').trim()) {
      return { available: true, version: String(r.stdout).trim() };
    }
  } catch {
    /* Docker not installed — normal on non-tech desktops */
  }
  return { available: false };
}

function postMcpInitialize(port, token) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'quickstart-self-test', version: '1.0.0' },
      },
    });
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
          'content-length': Buffer.byteLength(payload),
        },
        timeout: 4000,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => resolvePromise({ statusCode: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', rejectPromise);
    req.write(payload);
    req.end();
  });
}

async function main() {
  checkNodeVersion();
  const opts = parseCli(process.argv.slice(2));
  mkdirSync(opts.project, { recursive: true });

  if (!opts.selfTest && process.env.FOLDERFORGE_SKIP_BUILD !== '1' && !process.argv.includes('--skip-build')) {
    ensureBuilt(opts.forceRebuild);
  }

  const { token, authFile } = loadOrCreateQuickstartToken(opts.project);
  const stateFile = join(opts.project, '.folderforge', 'quickstart-state.json');

  // If FolderForge Quickstart is already running, just re-open the Dashboard!
  if (!opts.selfTest && existsSync(stateFile)) {
    try {
      const prev = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (typeof prev.dashboardPort === 'number' && (await probeDashboardReady(prev.dashboardPort, token))) {
        const hasSpa = existsSync(join(ROOT, 'dist', 'dashboard', 'app', 'index.html'));
        const dashUrl = `http://127.0.0.1:${prev.dashboardPort}${hasSpa ? '/app/' : '/'}?token=${encodeURIComponent(token)}`;
        console.log('====================================================================');
        console.log(' [FolderForge] He thong dang chay san! Dang mo lai Mission Control...');
        console.log(` -> Dashboard : http://127.0.0.1:${prev.dashboardPort}${hasSpa ? '/app/' : '/'}`);
        console.log(` -> Web MCP   : http://127.0.0.1:${prev.mcpPort}/mcp`);
        console.log('====================================================================');
        if (opts.openBrowser) openSystemBrowser(dashUrl);
        return;
      }
    } catch {
      /* stale state file; proceed with fresh launch */
    }
  }

  const docker = detectDockerOptional();
  const mcpPort = await pickFreePort(opts.mcpPort, -1);
  const dashboardPort = await pickFreePort(opts.dashboardPort, mcpPort);
  const mainEntry = join(ROOT, 'dist', 'main.js');

  if (!existsSync(mainEntry)) {
    console.error(`[FolderForge] Khong tim thay ${mainEntry}. Hay chay: npm run build`);
    process.exit(1);
  }

  const safeExtraDirs = discoverSafeAllowedDirs(opts.project);
  const extraAllowArgs = safeExtraDirs.flatMap((dir) => ['--allow-dir', dir]);

  const serverArgs = [
    mainEntry,
    '--http',
    '--host',
    '127.0.0.1',
    '--port',
    String(mcpPort),
    '--dashboard-port',
    String(dashboardPort),
    '--policy-mode',
    'dev',
    '--tools-preset',
    'unrestricted',
    '--require-auth',
    '--project',
    opts.project,
    ...extraAllowArgs,
  ];

  const child = spawn(process.execPath, serverArgs, {
    cwd: ROOT,
    stdio: opts.selfTest ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: {
      ...process.env,
      FOLDERFORGE_HTTP_TOKEN: token,
      FOLDERFORGE_DASHBOARD_TOKEN: token,
      FOLDERFORGE_MAX_NATIVE_CONCURRENT: process.env.FOLDERFORGE_MAX_NATIVE_CONCURRENT ?? '64',
      FOLDERFORGE_MAX_MCP_BODY_BYTES: process.env.FOLDERFORGE_MAX_MCP_BODY_BYTES ?? String(16 * 1024 * 1024),
    },
  });

  let selfTestLogs = '';
  if (opts.selfTest) {
    child.stdout?.on('data', (d) => {
      selfTestLogs += d.toString('utf8');
    });
    child.stderr?.on('data', (d) => {
      selfTestLogs += d.toString('utf8');
    });
  }

  const cleanupState = () => {
    try {
      if (existsSync(stateFile)) unlinkSync(stateFile);
    } catch {
      /* ignore */
    }
  };

  child.on('exit', (code) => {
    cleanupState();
    if (!opts.selfTest) {
      process.exit(code ?? 0);
    }
  });

  const forwardSignal = (sig) => {
    cleanupState();
    try {
      child.kill(sig);
    } catch {
      /* already exited */
    }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  // Wait up to 30s for BOTH Dashboard (/status with Bearer token) AND HTTP MCP listener
  const deadline = Date.now() + 30_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    const [dashOk, mcpOk] = await Promise.all([
      probeDashboardReady(dashboardPort, token, 1000),
      probeHttpReachable(mcpPort, '/mcp', 1000),
    ]);
    if (dashOk && mcpOk) {
      ready = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  if (!ready) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    if (opts.selfTest && selfTestLogs) console.error(selfTestLogs);
    console.error('[FolderForge] Khong the khoi dong may chu trong thoi gian cho phep.');
    process.exit(1);
  }

  writeFileSync(
    stateFile,
    JSON.stringify(
      {
        pid: child.pid,
        mcpPort,
        dashboardPort,
        project: opts.project,
        startedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  // Auto-provision & start Default Fleet targeting OS Root (C:\ on Windows, / on Linux & macOS)
  // whenever no Fleet exists yet (unless explicitly disabled via FOLDERFORGE_NO_DEFAULT_FLEET=1).
  const osRoot = resolveOsRoot();
  if (!opts.selfTest && process.env.FOLDERFORGE_NO_DEFAULT_FLEET !== '1') {
    try {
      const listRes = await fetch(`http://127.0.0.1:${dashboardPort}/fleet`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (listRes.ok) {
        const listJson = await listRes.json();
        if (Array.isArray(listJson?.instances) && listJson.instances.length === 0) {
          const origin = `http://127.0.0.1:${dashboardPort}`;
          const qsRes = await fetch(`${origin}/fleet/quickstart`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              origin,
              host: `127.0.0.1:${dashboardPort}`,
            },
            body: JSON.stringify({ projectPath: osRoot }),
          });
          if (qsRes.ok) {
            console.log(`  [Fleet] Da tu dong khoi tao & chay Default Fleet tai OS Root: ${osRoot}`);
          }
        }
      }
    } catch {
      /* non-fatal: user can still create Fleet in 1 click on Dashboard */
    }
  }

  const hasSpa = existsSync(join(ROOT, 'dist', 'dashboard', 'app', 'index.html'));
  const signedDashUrl = `http://127.0.0.1:${dashboardPort}${hasSpa ? '/app/' : '/'}?token=${encodeURIComponent(token)}`;
  const cleanDashUrl = `http://127.0.0.1:${dashboardPort}${hasSpa ? '/app/' : '/'}`;
  const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;

  console.log('\n====================================================================');
  console.log(`  FOLDERFORGE SAN SANG TREN ${osLabel().toUpperCase()} (NODE v${process.versions.node})`);
  console.log('====================================================================');
  console.log(
    docker.available
      ? `  Che do chay   : Native Host + Docker san sang (v${docker.version})`
      : '  Che do chay   : Native Host truc tiep (KHONG CAN DOCKER)',
  );
  console.log(`  Dashboard URL : ${cleanDashUrl}  (tu dong dang nhap)`);
  console.log(`  Web/CLI MCP   : ${mcpUrl}  (369+ cong cu · preset=unrestricted · ∞ AI)`);
  console.log(`  Khoa bao mat  : Luu an toan tai ${authFile}`);
  console.log('--------------------------------------------------------------------');
  console.log(`  Neu trinh duyet chua tu bat, mo link dang nhap nhanh:\n  ${signedDashUrl}`);
  console.log('  De dung FolderForge: Nhan Ctrl + C hoac dong cua so nay.');
  console.log('====================================================================\n');

  if (opts.selfTest) {
    const mcpCheck = await postMcpInitialize(mcpPort, token);
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    cleanupState();
    if (mcpCheck.statusCode !== 200) {
      console.error('MCP self-test failed:', mcpCheck);
      process.exit(1);
    }
    console.log(
      `QUICKSTART_SELF_TEST_OK os=${osLabel()} docker=${docker.available} dashPort=${dashboardPort} mcpPort=${mcpPort} mcpStatus=${mcpCheck.statusCode}`,
    );
    return;
  }

  if (opts.openBrowser) {
    openSystemBrowser(signedDashUrl);
  }
}

main().catch((err) => {
  console.error('[FolderForge] Loi khoi dong:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
