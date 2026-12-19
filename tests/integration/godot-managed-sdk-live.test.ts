import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { it } from 'vitest';

const NAMES = ['game_run_project', 'game_input_action', 'game_screenshot', 'artifact_get', 'game_stop_project'] as const;
const LOOPBACK = '127.0.0.1';

function requireFixture(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(why);
}

// The dedicated workflow invokes Node itself with env -i, not only the engine:
// ProcessManager's real child inherits this environment. No ordinary config/setup,
// ambient bearer, runtime override, tunnel opt-in, DBus or Wayland may slip in.
function privateRunner() {
  const env = process.env;
  const uid = process.geteuid?.();
  requireFixture(process.platform === 'linux' && uid !== undefined && uid !== 0 && process.getuid?.() === uid,
    'Expected disposable unprivileged Linux runner');
  // Check the kernel view in this process's namespace, including DOWN interfaces.
  // A marker or an address-list snapshot alone cannot prove host networking is absent.
  const devices = readFileSync('/proc/self/net/dev', 'ascii').trimEnd().split('\n').slice(2)
    .map(row => /^\s*([^\s:]+):\s*[0-9]/.exec(row)?.[1]);
  const flags = readFileSync('/sys/class/net/lo/flags', 'ascii').trim();
  const addresses = networkInterfaces();
  const local = addresses.lo ?? [];
  requireFixture(devices.length === 1 && devices[0] === 'lo' && /^0x[0-9a-f]+$/i.test(flags) &&
    (Number.parseInt(flags, 16) & 0x9) === 0x9 && Object.keys(addresses).every(name => name === 'lo') &&
    local.some(addr => addr.internal && addr.family === 'IPv4' && addr.address === LOOPBACK) &&
    local.every(addr => addr.internal && (addr.address === LOOPBACK || addr.address === '::1')),
    'Expected an UP loopback-only network namespace with no other interfaces');
  const allowed = new Set([
    'PATH', 'HOME', 'TMPDIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
    'DISPLAY', 'XAUTHORITY', 'LIBGL_ALWAYS_SOFTWARE', 'LC_ALL', 'LANG', 'TZ', 'PWD', '_', 'SHLVL',
    'FF_GODOT_VIEWPORT_MANAGED_SDK', 'FF_UA021_RUN_ROOT', 'FOLDERFORGE_TEST_GODOT',
    // Vitest/Vite add these to the otherwise empty process environment.
    'NODE_ENV', 'TEST', 'VITEST', 'VITEST_MODE', 'FORCE_TTY', 'VITEST_POOL_ID', 'VITEST_WORKER_ID', 'VITEST_VM_POOL',
    'DEV', 'PROD', 'BASE_URL', 'MODE', 'SSR', 'VITE_USER_NODE_ENV', 'VITE_NAME', 'TINYPOOL_WORKER_ID',
  ]);
  requireFixture(Object.keys(env).every(key => allowed.has(key)), 'Unexpected ambient environment in managed fixture');
  requireFixture(env.LIBGL_ALWAYS_SOFTWARE === '1', 'Expected software renderer under private Xvfb');
  const root = env.FF_UA021_RUN_ROOT;
  requireFixture(root && isAbsolute(root) && root !== '/' && realpathSync(root) === root, 'Missing private runner root');
  function privatePath(path: string | undefined, directory: boolean): string {
    requireFixture(path && (path === root || path.startsWith(root + '/')) && realpathSync(path) === path,
      'Expected canonical private runner path');
    const stat = lstatSync(path);
    requireFixture(stat.uid === uid && (stat.mode & 0o7777) === (directory ? 0o700 : 0o600) &&
      (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1 && stat.size > 0),
      'Invalid private runner path ownership or permissions');
    return path;
  }
  privatePath(root, true);
  for (const key of ['HOME', 'TMPDIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR']) {
    privatePath(env[key], true);
  }
  const auth = privatePath(env.XAUTHORITY, false);
  requireFixture(!existsSync(join(root, 'native-retired')), 'Stale fixture retirement marker');
  // Scope inspection to the selected display's lock and its single Xvfb PID.
  // Never inspect the environment of another process or scan/kill by name.
  const display = /^:([1-9][0-9]{0,4})$/.exec(env.DISPLAY ?? '');
  requireFixture(display, 'Expected a local private Xvfb display');
  const lock = '/tmp/.X' + display[1] + '-lock';
  const st = lstatSync(lock);
  requireFixture(st.isFile() && st.uid === uid && st.nlink === 1 && st.size > 0 && st.size < 40, 'Invalid Xvfb display lock');
  const pid = readFileSync(lock, 'ascii').trim();
  requireFixture(/^[1-9][0-9]{0,8}$/.test(pid) && Number(pid) > 1, 'Invalid Xvfb display owner');
  const proc = '/proc/' + pid;
  requireFixture(statSync(proc).uid === uid && realpathSync(proc + '/exe') === realpathSync('/usr/bin/Xvfb'), 'Not the private Xvfb');
  const args = readFileSync(proc + '/cmdline', 'utf8').split('\0').slice(1).filter(Boolean);
  const hasPair = (key: string, value: string) => args.includes(key) && args.every((arg, index) =>
    arg !== key || args[index + 1] === value);
  requireFixture(args.includes(env.DISPLAY!) && hasPair('-auth', auth) && hasPair('-nolisten', 'tcp') &&
    !args.includes('-ac') && !args.includes('-listen'), 'Private Xvfb authentication or TCP policy missing');
  const binary = env.FOLDERFORGE_TEST_GODOT;
  requireFixture(binary && isAbsolute(binary) && realpathSync(binary) === binary && statSync(binary).isFile(),
    'Missing pinned runner-provided Godot binary');
  return { root, binary };
}

function loopbackPort(address: ReturnType<ReturnType<typeof createServer>['address']>) {
  requireFixture(address && typeof address !== 'string' && address.address === LOOPBACK &&
    address.port > 1023 && address.port <= 65535 && address.port !== 9090, 'Invalid assigned private IPv4 port');
  return address.port;
}

async function reservePort() {
  // Only in the dedicated disposable runner; a later contender cannot answer the managed run HMAC.
  const reservation = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen({ host: LOOPBACK, port: 0, exclusive: true }, resolve);
  });
  try { return loopbackPort(reservation.address()); }
  finally { await new Promise<void>((resolve, reject) => reservation.close(err => err ? reject(err) : resolve())); }
}

function groupState(positivePgid: number) {
  try { process.kill(-positivePgid, 0); return 'present' as const; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'absent' as const : 'unknown' as const; }
}

it.skipIf(process.env.FF_GODOT_VIEWPORT_MANAGED_SDK !== '1')(
  'UA-021 managed SDK: captures native tile motion on the same owned Godot session', async () => {
    const run = privateRunner(); // No listeners, credentials or native process before these gates.
    const [
      { Client }, { StreamableHTTPClientTransport }, { PNG }, { Container }, { defaultConfig }, { buildRegistry },
      { credentialPrincipalId, withExecutionContext }, { createMcpServer }, { startHttpTransport },
      { withTileProject }, { ManagedFixtureRunObservation }, { verifyManagedSdkGameFlow },
    ] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'), import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
      import('pngjs'), import('../../src/runtime/container.js'), import('../../src/runtime/config.js'),
      import('../../src/tools/index.js'), import('../../src/core/principal.js'), import('../../src/server/mcp-server.js'),
      import('../../src/server/transports/http.js'), import('./godot-private-viewport-fixture.js'),
      import('./godot-managed-sdk-viewport-fixture.js'), import('./godot-managed-sdk-game-flow.js'),
    ]);

    await withTileProject(run.binary, async (godot, project) => {
      requireFixture(realpathSync(project) === project && project.startsWith(run.root + '/'), 'Unexpected tile project root');
      const config = defaultConfig(project);
      requireFixture(config.adapters?.godot && config.policy.defaultMode === 'safe' &&
        config.workspace.allowedDirectories.length === 1 && config.workspace.allowedDirectories[0] === project, 'Unexpected fixture config');
      const port = await reservePort();
      config.capsule.enforcement = 'remote';
      config.adapters.godot = { ...config.adapters.godot, enabled: true, godotPath: godot, runtimePort: port };
      config.terminal.shell = '/bin/bash';
      const container = new Container(config);
      const manager = container.processes;
      const observation = new ManagedFixtureRunObservation(manager, project);
      const registry = buildRegistry(container);
      registry.setActive(NAMES);
      const dispatch = registry.callAgent.bind(registry);
      // Observe actual server dispatch (which can outlive client timeout), never mock/replace a tool result.
      let original: Awaited<ReturnType<typeof observation.identify>> | undefined;
      registry.callAgent = async (name, args, control) => {
        if (name !== 'game_run_project') return dispatch(name, args, control);
        const result = await observation.trackRegistryLaunch(() => dispatch(name, args, control));
        if (result.ok) original = await observation.identify();
        return result;
      };
      const ownedRunning = () => {
        const rows = manager.list();
        if (!original && rows.length === 0) return undefined;
        const row = rows[0];
        requireFixture(original && rows.length === 1 && row && row.pid === original.pid &&
          row.startedAt === original.startedAt && row.cwd === project && row.sessionId === original.sessionId,
          'Tile supervisor identity changed');
        return row.status === 'running' && !manager.hasObservedExit(row.sessionId) ? row.sessionId : undefined;
      };
      const check = (stage: 'before' | 'after', bytes: Buffer) => {
        const image = PNG.sync.read(bytes);
        requireFixture(image.width === 8 && image.height === 5 && image.data.length === 160, 'Unexpected tile dimensions');
        const left = stage === 'before' ? 1 : 5;
        for (let y = 0; y < 5; y++) for (let x = 0; x < 8; x++) {
          const rgba = x >= left && x < left + 2 && y >= 1 && y < 3 ? 0xe8a731ff : 0x17314bff;
          requireFixture(image.data.readUInt32BE((8 * y + x) * 4) === rgba, stage + ': wrong native tile pixels');
        }
      };

      const credential = randomBytes(32).toString('hex');
      const principalId = credentialPrincipalId(credential);
      let authenticatedSession: string | undefined;
      const server = await startHttpTransport(auth => {
        const principal = withExecutionContext(auth, project);
        requireFixture(principal.role === 'agent' && principal.authMode === 'token' && principal.id === principalId &&
          principal.sessionId && !authenticatedSession, 'Expected exactly one authenticated fixture session');
        authenticatedSession = principal.sessionId;
        return createMcpServer(registry, { name: 'managed-live-tile', version: '1', container, principal });
      }, {
        host: LOOPBACK, port: 0, authMode: 'token', token: credential, allowUnauthenticatedTunnel: false,
        workspaceBinding: { root: project, currentRoot: () => container.projectRoot() },
      });
      const client = new Client({ name: 'managed-live-tile-client', version: '1' }, { capabilities: {} });
      const errors: unknown[] = [];
      let launchAttempted = false;
      let receiptId: string | undefined;
      try {
        const httpPort = loopbackPort(server.address());
        requireFixture(httpPort !== port, 'Runtime and SDK must have separate ephemeral ports');
        const url = new URL('http://' + LOOPBACK + ':' + httpPort + '/mcp');
        const phase = AbortSignal.timeout(35_000);
        const options = { signal: phase, timeout: 3_000 };
        await client.connect(new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { authorization: 'Bearer ' + credential } },
          fetch: (input, init) => {
            const address = new URL(input instanceof Request ? input.url : String(input));
            requireFixture(address.href === url.href, 'SDK request outside private fixture');
            return fetch(input, { ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([init.signal, phase]) : phase });
          },
        }), options);
        requireFixture(authenticatedSession && container.capsules.list().length === 0, 'Expected fresh authenticated fixture');
        const capsule = container.capsules.create({
          principalId, sessionId: authenticatedSession, workspaceRoot: project, profile: 'develop',
          networkPolicy: 'none', grantedScopes: NAMES.map(name => 'tool:' + name),
        });
        const listed = (await client.listTools(undefined, options)).tools.map(tool => tool.name);
        requireFixture(NAMES.every(name => listed.includes(name)) && listed.length === NAMES.length &&
          container.capsules.list().length === 1 && capsule.grantedScopes.length === NAMES.length &&
          NAMES.every(name => capsule.grantedScopes.includes('tool:' + name)), 'Unexpected live tool or capsule scope');
        launchAttempted = true;
        const result = await verifyManagedSdkGameFlow(client, ownedRunning, check, port);
        receiptId = result.sessionId;
        requireFixture(result.beforeId !== result.afterId, 'Identical moved tile receipts');
      } catch (error) { errors.push(error); }
      finally {
        if (launchAttempted) {
          try {
            // No guessed session on a lost SDK reply. Only this dedicated manager's actual
            // settled launch can identify an owner. If it cannot, fail the disposable job.
            const owner = await observation.identify(receiptId);
            if (!manager.hasObservedExit(owner.sessionId)) manager.stop(owner.sessionId);
            await observation.verifyRetired(groupState);
          } catch (error) { errors.push(error); }
        }
        try { await client.close(); } catch (error) { errors.push(error); }
        try {
          await new Promise<void>((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
            server.closeAllConnections();
          });
        } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, 'Managed native tile run or teardown failed');
    }, 'rpc');
    // The outer wrapper owns Xvfb. An ambiguous/failed run never emits this clearance.
    writeFileSync(join(run.root, 'native-retired'), 'retired\n', { mode: 0o600, flag: 'wx' });
  },
);
