import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { reapOrphanedSandboxContainers } from '../../src/sandbox/launcher.js';

/**
 * Real container-runtime isolation proof for danger-mode command execution.
 *
 * Unlike tests/unit/sandbox-launcher.test.ts (argv shape only), these tests run
 * real commands through the full shell_exec / process_start pipeline inside a
 * real Docker/Podman container and observe the isolation from the inside.
 *
 * Prerequisites (environment, not code):
 *   FOLDERFORGE_SANDBOX_IMAGE   digest-pinned image already present locally
 *   FOLDERFORGE_SANDBOX_RUNTIME docker (default) or podman
 *   FOLDERFORGE_REQUIRE_RUNTIME_TESTS=1  fail instead of skipping when the
 *                               prerequisites are missing (set in CI so a
 *                               missing runtime can never pass silently)
 */
const RUNTIME = (process.env.FOLDERFORGE_SANDBOX_RUNTIME ?? 'docker') as 'docker' | 'podman';
const IMAGE = (process.env.FOLDERFORGE_SANDBOX_IMAGE ?? '').trim();
const REQUIRED = process.env.FOLDERFORGE_REQUIRE_RUNTIME_TESTS === '1';
const DIGEST = /@sha256:[a-f0-9]{64}$/i;
const ABSENT_DIGEST = `docker.io/library/alpine@sha256:${'1'.repeat(64)}`;

function runtimeAvailable(): { ready: boolean; reason: string } {
  if (!DIGEST.test(IMAGE)) {
    return { ready: false, reason: 'FOLDERFORGE_SANDBOX_IMAGE is unset or not digest-pinned (@sha256:<64 hex>)' };
  }
  const probe = spawnSync(RUNTIME, ['image', 'inspect', IMAGE], { stdio: 'pipe', timeout: 30_000 });
  if (probe.error || probe.status !== 0) {
    return { ready: false, reason: `${RUNTIME} is unavailable or image ${IMAGE} is not present locally` };
  }
  return { ready: true, reason: '' };
}

interface ShellData {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function freshRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function buildSandboxedRegistry(root: string, sandbox: Record<string, unknown>) {
  const config = defaultConfig(root);
  config.policy.defaultMode = 'danger';
  config.terminal.sandbox = sandbox as unknown as typeof config.terminal.sandbox;
  return buildRegistry(new Container(config));
}

function containerRunning(marker: string): boolean {
  const ps = spawnSync(RUNTIME, ['ps', '--no-trunc', '--format', '{{.Command}}'], { stdio: 'pipe', encoding: 'utf8' });
  return ps.status === 0 && ps.stdout.includes(marker);
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return predicate();
}

/** Force-remove any container this suite started so a failing test never leaks one. */
function reapTestContainers(): void {
  const ps = spawnSync(RUNTIME, ['ps', '--no-trunc', '--format', '{{.ID}} {{.Command}}'], { stdio: 'pipe', encoding: 'utf8' });
  if (ps.status !== 0) return;
  const ids = ps.stdout
    .split('\n')
    .filter((line) => line.includes('ffrt-'))
    .map((line) => line.split(' ')[0])
    .filter((id): id is string => Boolean(id));
  if (ids.length > 0) spawnSync(RUNTIME, ['rm', '-f', ...ids], { stdio: 'pipe' });
}

// ---------------------------------------------------------------------------
// No container runtime required: the pipeline must refuse, never fall back.
// ---------------------------------------------------------------------------
describe('danger command execution never falls back to the host', () => {
  let root: string;

  beforeEach(() => {
    root = freshRoot('folderforge-nofallback-');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('denies shell_exec in danger without a container sandbox and runs nothing on the host', async () => {
    const config = defaultConfig(root);
    config.policy.defaultMode = 'danger';
    const registry = buildRegistry(new Container(config));

    const marker = join(root, 'host-ran.txt');
    const result = await registry.call('shell_exec', { command: 'echo host > host-ran.txt' });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/terminal\.sandbox\.mode docker or podman/);
    expect(existsSync(marker)).toBe(false);
  });

  it('denies process_start in danger without a container sandbox and starts nothing', async () => {
    const config = defaultConfig(root);
    config.policy.defaultMode = 'danger';
    const registry = buildRegistry(new Container(config));

    const marker = join(root, 'host-proc.txt');
    const result = await registry.call('process_start', { command: 'echo host > host-proc.txt' });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/terminal\.sandbox\.mode docker or podman/);
    expect(existsSync(marker)).toBe(false);
  });

  it('fails closed when the configured runtime binary is missing instead of using the host shell', async () => {
    const registry = buildSandboxedRegistry(root, {
      mode: RUNTIME,
      image: `docker.io/library/alpine@sha256:${'a'.repeat(64)}`,
    });
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin);
    vi.stubEnv('PATH', emptyBin);

    const marker = join(root, 'fallback-ran.txt');
    const result = await registry.call('shell_exec', { command: 'echo host > fallback-ran.txt' });

    expect(result.ok).toBe(false);
    expect((result.data as { exitCode?: number | null } | undefined)?.exitCode ?? null).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  it('keeps hard-deny precedence when the trusted-host escape hatch is enabled', async () => {
    const config = defaultConfig(root);
    config.policy.defaultMode = 'danger';
    config.terminal.sandbox = { mode: 'process', requireInDanger: false };
    const registry = buildRegistry(new Container(config));

    const result = await registry.call('shell_exec', { command: 'rm -rf /' });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Blocked destructive command/);
  });
});

// ---------------------------------------------------------------------------
// Real container runtime.
// ---------------------------------------------------------------------------
const prerequisites = runtimeAvailable();

describe('container runtime prerequisites', () => {
  it.skipIf(!REQUIRED)('are present when FOLDERFORGE_REQUIRE_RUNTIME_TESTS=1 (a missing runtime is a failure, not a skip)', () => {
    expect(prerequisites.reason).toBe('');
    expect(prerequisites.ready).toBe(true);
  });
});

// This Docker-only fixture proves directory permissions on one disposable volume.
// It does not exercise a production broker or revoke an existing process/descriptor.
describe.skipIf(process.platform !== 'linux' || RUNTIME !== 'docker' || !prerequisites.ready)('Linux workspace namespace ownership', () => {
  it('excludes a former writer from both parents while the broker preserves file identity across rename', () => {
    const fixtureId = randomUUID();
    const volume = `ff-namespace-${fixtureId}`;
    const label = 'io.folderforge.test.namespace';
    const broker = '21001';
    const writer = '21002';
    let activeContainer: string | undefined;

    function invoke(args: string[]) {
      return spawnSync('docker', args, { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' });
    }

    function docker(args: string[]): string {
      const result = invoke(args);
      if (result.error) throw result.error;
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    }

    function phase(name: string, user: string, script: string): string {
      activeContainer = `${volume}-${name}`;
      const caps = user === '0' ? ['--cap-add', 'CHOWN'] : [];
      const output = docker([
        'run', '--rm', '--pull=never', '--name', activeContainer, '--label', `${label}=${fixtureId}`,
        '--user', `${user}:${user}`, '--cap-drop', 'ALL', ...caps, '--security-opt', 'no-new-privileges',
        '--network', 'none', '--read-only', '--pids-limit', '32', '--memory', '64m', '--env', 'LC_ALL=C',
        '--mount', `type=volume,src=${volume},dst=/workspace,volume-nocopy`, '--workdir', '/workspace',
        '--entrypoint', '/bin/sh', IMAGE, '-eu', '-c', `
          test "$(id -u)" = '${user}'
          test "$(id -g)" = '${user}'
          if [ "$(id -u)" != 0 ]; then grep -Eq '^CapEff:[[:space:]]+0+$' /proc/self/status; fi
          ${script}
        `,
      ]);
      activeContainer = undefined; // docker run --rm completed successfully.
      return output;
    }

    // A CLI timeout may leave the container or volume behind. Delete only the
    // exact name carrying our random label; daemon/inspection/cleanup errors fail.
    function removeOwned(kind: 'container' | 'volume', name: string): void {
      const format = kind === 'container'
        ? `{{.Name}} {{index .Config.Labels "${label}"}} {{.Id}}`
        : `{{.Name}} {{index .Labels "${label}"}}`;
      const inspect = () => invoke([kind, 'inspect', '--format', format, name]);
      const missing = (result: ReturnType<typeof invoke>) => {
        if (result.error) throw result.error;
        const absent = [`No such ${kind}: ${name}`, `No such object: ${name}`, `get ${name}: no such ${kind}`];
        return result.status === 1 && absent.some(message => result.stderr.trim().endsWith(message));
      };
      const inspected = inspect();
      if (missing(inspected)) return;
      expect(inspected.status, inspected.stderr).toBe(0);
      const [foundName, owner, id] = inspected.stdout.trim().split(' ');
      expect(foundName).toBe(kind === 'container' ? `/${name}` : name);
      expect(owner).toBe(fixtureId);
      if (kind === 'container') {
        expect(id).toMatch(/^[a-f0-9]{64}$/);
        docker(['container', 'rm', '--force', id]);
      } else {
        docker(['volume', 'rm', name]);
      }
      const after = inspect();
      expect(missing(after), `Cleanup of ${kind} ${name}: ${after.stderr || after.stdout}`).toBe(true);
    }

    try {
      expect(docker(['volume', 'create', '--label', `${label}=${fixtureId}`, volume])).toBe(volume);
      const volumeFormat = `{{.Name}} {{index .Labels "${label}"}}`;
      expect(docker(['volume', 'inspect', '--format', volumeFormat, volume])).toBe(`${volume} ${fixtureId}`);
      phase('init', '0', `
        mkdir src dst scratch
        printf source > src/item
        printf occupied > dst/existing
        chmod 0777 . src dst
        chmod 0700 scratch
        chmod 0644 src/item dst/existing
        chown ${broker}:${broker} . src dst src/item dst/existing
        chown ${writer}:${writer} scratch
      `);
      phase('before', writer, `
        mv src/item src/probe
        mv src/probe src/item
        mv dst/existing dst/probe
        mv dst/probe dst/existing
        mv src renamed
        mv renamed src
      `);
      const snapshot = (source: 'src/item' | 'dst/moved') => `
        test "$(stat -c %h ${source})" = 1
        test "$(stat -c %h dst/existing)" = 1
        stat -c '%d:%i:%u:%g:%a:%h:%s' ${source} dst/existing
        stat -c '%d:%i:%u:%g:%a' . src dst
        sha256sum < ${source}
        sha256sum < dst/existing
      `;
      const original = phase('protect', broker, `
        chmod 0755 . src dst
        for dir in . src dst; do test "$(stat -c '%u:%g:%a' "$dir")" = '${broker}:${broker}:755'; done
        ${snapshot('src/item')}
      `);

      const probe = (source: 'src/item' | 'dst/moved') => `
        denied() {
          expected=$1; shift
          if diagnostic=$("$@" 2>&1); then echo "unexpected success: $*" >&2; exit 1; fi
          case "$diagnostic" in
            *": $expected") ;;
            *) echo "unexpected denial for $*: $diagnostic" >&2; exit 1 ;;
          esac
        }
        test "$(cat ${source})" = source
        test "$(cat dst/existing)" = occupied
        touch scratch/new
        mv scratch/new scratch/renamed
        rm scratch/renamed
        denied 'Permission denied' mv ${source} ${source}.probe
        denied 'Permission denied' mv dst/existing dst/probe
        denied 'Permission denied' mv src renamed
        denied 'Permission denied' rm -f ${source}
        denied 'Permission denied' rm -f dst/existing
        for dir in . src dst; do
          denied 'Permission denied' touch "$dir/new"
          denied 'Operation not permitted' chmod 0777 "$dir"
        done
      `;
      phase('denied', writer, probe('src/item'));

      phase('move', broker, `
        test -f src/item
        test ! -L src/item
        test -f dst/existing
        test ! -L dst/existing
        test "$(stat -c %d src/item)" = "$(stat -c %d dst)"
        source_id=$(stat -c '%d:%i' src/item)
        occupied_id=$(stat -c '%d:%i' dst/existing)
        test "$source_id" != "$occupied_id"

        # A collision check in a namespace with a single writer, not a general atomic rename.
        move_if_absent() {
          if [ -e "$2" ] || [ -L "$2" ]; then return 17; fi
          mv "$1" "$2"
        }
        if move_if_absent src/item dst/existing; then exit 1; else test "$?" -eq 17; fi
        test "$(stat -c '%d:%i' src/item)" = "$source_id"
        test "$(stat -c '%d:%i' dst/existing)" = "$occupied_id"
        test "$(cat src/item)" = source
        test "$(cat dst/existing)" = occupied
        test "$(stat -c %s src/item)" = 6
        test "$(stat -c %s dst/existing)" = 8

        move_if_absent src/item dst/moved
        test ! -e src/item
        test ! -L src/item
        test "$(stat -c '%d:%i' dst/moved)" = "$source_id"
        test "$(cat dst/moved)" = source
        test "$(stat -c %s dst/moved)" = 6
      `);
      phase('denied-after-move', writer, `
        test ! -e src/item
        test ! -L src/item
        ${probe('dst/moved')}
      `);
      const final = phase('verify', broker, `
        test ! -e src/item
        test ! -L src/item
        ${snapshot('dst/moved')}
      `);
      expect(final).toBe(original);
    } finally {
      try {
        if (activeContainer) removeOwned('container', activeContainer);
      } finally {
        removeOwned('volume', volume);
        expect(docker(['container', 'ls', '--all', '--quiet', '--filter', `label=${label}=${fixtureId}`])).toBe('');
      }
    }
  }, 45_000);
});

describe.skipIf(!prerequisites.ready)('real container isolation for shell_exec and process_start', () => {
  let root: string;
  let registry: ReturnType<typeof buildSandboxedRegistry>;

  beforeEach(() => {
    root = freshRoot('folderforge-runtime-');
    registry = buildSandboxedRegistry(root, { mode: RUNTIME, image: IMAGE, network: 'none' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    reapTestContainers();
    rmSync(root, { recursive: true, force: true });
  });

  async function sh(command: string, extra: Record<string, unknown> = {}): Promise<{ ok: boolean; error?: string; data: ShellData }> {
    const result = await registry.call('shell_exec', { command, ...extra });
    return result as unknown as { ok: boolean; error?: string; data: ShellData };
  }

  it('runs commands inside a container, not on the host', async () => {
    const result = await sh('hostname');
    expect(result.ok).toBe(true);
    expect(result.data.exitCode).toBe(0);
    expect(result.data.stdout.trim()).not.toBe('');
    expect(result.data.stdout.trim()).not.toBe(hostname());
  });

  it('runs as the unprivileged host uid/gid with no capabilities and no-new-privileges', async () => {
    const result = await sh('id -u; id -g; grep -E "^(CapEff|NoNewPrivs):" /proc/self/status');
    expect(result.ok).toBe(true);
    const lines = result.data.stdout.split('\n').map((line) => line.trim());
    if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
      expect(lines[0]).toBe(String(process.getuid()));
      expect(lines[1]).toBe(String(process.getgid()));
    }
    expect(lines.find((line) => line.startsWith('CapEff'))).toMatch(/CapEff:\s+0+$/);
    expect(lines.find((line) => line.startsWith('NoNewPrivs'))).toMatch(/NoNewPrivs:\s+1$/);
  });

  it('mounts only the workspace: cwd maps into /workspace and writes persist on the host', async () => {
    mkdirSync(join(root, 'sub'));
    const top = await sh('pwd; echo from-container > top.txt');
    expect(top.ok).toBe(true);
    expect(top.data.stdout.trim()).toBe('/workspace');
    expect(readFileSync(join(root, 'top.txt'), 'utf8').trim()).toBe('from-container');

    const nested = await sh('pwd', { cwd: 'sub' });
    expect(nested.ok).toBe(true);
    expect(nested.data.stdout.trim()).toBe('/workspace/sub');
  });

  it('does not expose host paths outside the workspace or host environment variables', async () => {
    const outside = freshRoot('folderforge-outside-');
    try {
      const hostFile = join(outside, 'host-secret.txt');
      writeFileSync(hostFile, 'do-not-leak');
      vi.stubEnv('FF_HOST_SECRET_PROBE', 'leaked-value');

      const result = await sh(`ls "${hostFile}" 2>&1; env | grep -c FF_HOST_SECRET_PROBE`);
      expect(result.data.stdout).toMatch(/No such file or directory/);
      expect(result.data.stdout).not.toContain('do-not-leak');
      expect(result.data.stdout.trim().split('\n').pop()).toBe('0');
      expect(result.data.stdout).not.toContain('leaked-value');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('has no network by default: only loopback exists and outbound connections fail', async () => {
    const result = await sh('ls /sys/class/net; wget -T 3 -q -O- http://1.1.1.1/ >/dev/null 2>&1; echo net-rc=$?');
    const out = result.data.stdout.trim().split('\n');
    expect(out[0]).toBe('lo');
    expect(out).not.toContain('eth0');
    expect(out[out.length - 1]).not.toBe('net-rc=0');
  });

  it('has a read-only root, a writable noexec /tmp', async () => {
    const result = await sh(
      'touch /etc/ff-probe 2>/dev/null; echo root-rw-rc=$?; ' +
        'printf "#!/bin/sh\\necho ran\\n" > /tmp/probe.sh; echo tmp-write-rc=$?; ' +
        'chmod +x /tmp/probe.sh; /tmp/probe.sh >/dev/null 2>&1; echo tmp-exec-rc=$?',
    );
    const out = result.data.stdout;
    expect(out).not.toContain('root-rw-rc=0');
    expect(out).toContain('tmp-write-rc=0');
    expect(out).not.toContain('tmp-exec-rc=0');
  });

  it('enforces pid and memory cgroup limits when the runtime exposes them', async () => {
    const result = await sh(
      'cat /sys/fs/cgroup/pids.max 2>/dev/null || echo unavailable; cat /sys/fs/cgroup/memory.max 2>/dev/null || echo unavailable',
    );
    const [pids, memory] = result.data.stdout.trim().split('\n');
    if (pids !== 'unavailable') expect(Number(pids)).toBe(128);
    if (memory !== 'unavailable') expect(Number(memory)).toBe(512 * 1024 * 1024);
  });

  it('propagates a non-zero exit code', async () => {
    const result = await sh('exit 7');
    expect(result.ok).toBe(false);
    expect(result.data.exitCode).toBe(7);
    expect(result.error).toBe('Command exited with code 7.');
  });

  it('never pulls a missing image and does not run the command on the host', async () => {
    const missing = buildSandboxedRegistry(root, { mode: RUNTIME, image: ABSENT_DIGEST, network: 'none' });
    const marker = join(root, 'should-not-exist.txt');
    const result = await missing.call('shell_exec', { command: 'echo x > should-not-exist.txt' });

    expect(result.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
    const inspect = spawnSync(RUNTIME, ['image', 'inspect', ABSENT_DIGEST], { stdio: 'pipe' });
    expect(inspect.status).not.toBe(0);
  });

  // Regression (risk R11): a natural shell_exec timeout used to kill only the
  // runtime CLI on the host while the container kept running with workspace write access.
  it('reaps the container when shell_exec times out (R11 regression)', async () => {
    const marker = `ffrt-timeout-${Math.random().toString(36).slice(2, 10)}`;
    const started = Date.now();
    const result = await sh(`echo ${marker}; sleep 300`, { timeoutMs: 1_500 });
    expect(result.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(await waitFor(() => !containerRunning(marker), 10_000)).toBe(true);
  }, 40_000);

  // Regression (risk R11): process_kill (SIGKILL of the runtime CLI) used to orphan the container.
  it('process_kill (SIGKILL) reaps the container (R11 regression)', async () => {
    const marker = `ffrt-kill-${Math.random().toString(36).slice(2, 10)}`;
    const started = await registry.call('process_start', { command: `echo ${marker}; sleep 300` });
    expect(started.ok).toBe(true);
    const sessionId = String((started.data as { sessionId: string }).sessionId);
    expect(await waitFor(() => containerRunning(marker), 15_000)).toBe(true);

    const killed = await registry.call('process_kill', { sessionId });
    expect(killed.ok).toBe(true);
    expect(await waitFor(() => !containerRunning(marker), 10_000)).toBe(true);
  }, 40_000);

  it('startup reconciliation reaps a same-host container whose owner PID has exited', async () => {
    const marker = `ffrt-crash-${Math.random().toString(36).slice(2, 10)}`;
    const exitedOwner = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    expect(exitedOwner.status).toBe(0);
    expect(exitedOwner.pid).toBeGreaterThan(0);
    const hostId = createHash('sha256').update(hostname()).digest('hex').slice(0, 12);
    const name = `folderforge-term-${hostId}-${exitedOwner.pid}-0123456789abcdef`;
    const started = spawnSync(
      RUNTIME,
      ['run', '-d', '--name', name, IMAGE, '/bin/sh', '-lc', `echo ${marker}; sleep 300`],
      { stdio: 'pipe', encoding: 'utf8', timeout: 30_000 },
    );
    expect(started.status).toBe(0);
    expect(await waitFor(() => containerRunning(marker), 10_000)).toBe(true);

    const result = await reapOrphanedSandboxContainers(RUNTIME);
    expect(result).toEqual(expect.objectContaining({ removed: 1 }));
    expect(await waitFor(() => !containerRunning(marker), 10_000)).toBe(true);
  }, 40_000);

  it('process_start runs in a container and process_stop reaps it', async () => {
    const marker = `ffrt-proc-${Math.random().toString(36).slice(2, 10)}`;
    const started = await registry.call('process_start', { command: `echo ${marker}; id -u; sleep 300` });
    expect(started.ok).toBe(true);
    const sessionId = String((started.data as { sessionId: string }).sessionId);

    expect(await waitFor(() => containerRunning(marker), 15_000)).toBe(true);

    const stopped = await registry.call('process_stop', { sessionId });
    expect(stopped.ok).toBe(true);
    expect(await waitFor(() => !containerRunning(marker), 15_000)).toBe(true);
  }, 40_000);
});
