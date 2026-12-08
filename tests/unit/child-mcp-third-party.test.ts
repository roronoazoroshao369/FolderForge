import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  includesExpectedText,
  pinnedInstallSpecs,
  resolveNpmLaunch,
} from '../../scripts/child-mcp-third-party.mjs';

interface ValidationReport {
  mode: string;
  npmOverrides: Array<{
    package: string;
    version: string;
    integrity: string;
    reason: string;
  }>;
  profiles: Array<{ id: string; package: string; version: string; integrity: string }>;
  summary: { total: number; valid: number; invalid: number };
}

const SCRIPT = resolve('scripts/child-mcp-third-party.mjs');
const MANIFEST = resolve('compatibility/child-mcp-third-party.json');

describe('third-party child MCP compatibility manifest', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'folderforge-third-party-manifest-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('accepts five exact package and integrity pins without network access', () => {
    const executed = spawnSync(process.execPath, [SCRIPT, '--validate-only'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });

    expect(executed.status).toBe(0);
    const report = JSON.parse(executed.stdout) as ValidationReport;
    expect(report.mode).toBe('validate-only');
    expect(report.summary).toEqual({ total: 5, valid: 5, invalid: 0 });
    expect(report.profiles.map((profile) => profile.id)).toEqual([
      'mcp-everything',
      'mcp-filesystem',
      'mcp-memory',
      'mcp-sequential-thinking',
      'playwright-mcp',
    ]);
    for (const profile of report.profiles) {
      expect(profile.version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
      expect(profile.integrity).toMatch(/^sha512-/);
      expect(profile.package).not.toContain('@latest');
    }
    expect(report.npmOverrides).toEqual([
      expect.objectContaining({
        package: 'glob',
        version: '14.0.7',
        integrity: expect.stringMatching(/^sha512-/),
        reason: expect.stringMatching(/GHSA-qxr8-q827-836c/),
      }),
      expect.objectContaining({
        package: 'minimatch',
        version: '11.0.10',
        integrity: expect.stringMatching(/^sha512-/),
        reason: expect.stringMatching(/GHSA-cf2h-pxjq-68xw/),
      }),
      expect.objectContaining({
        package: 'cross-spawn',
        version: '7.1.2',
        integrity: expect.stringMatching(/^sha512-/),
        reason: expect.stringContaining('GHSA-w3gc-668g-rf8f'),
      }),
      expect.objectContaining({
        package: '@hono/node-server',
        version: '2.1.6',
        integrity: expect.stringMatching(/^sha512-/),
        reason: expect.stringMatching(/GHSA-qv5m-9pm6-hqp3/),
      }),
      expect.objectContaining({
        package: 'hono',
        version: '4.13.16',
        integrity: expect.stringMatching(/^sha512-/),
        reason: expect.stringContaining('route authorization'),
      }),
    ]);
  });

  it('installs verified transitive overrides as exact direct package specs across npm platforms', () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
      profiles: Array<{ package: string; version: string }>;
      npmOverrides: Array<{ package: string; version: string }>;
    };
    expect(pinnedInstallSpecs(manifest)).toEqual([
      ...manifest.profiles.map((profile) => `${profile.package}@${profile.version}`),
      'glob@14.0.7',
      'minimatch@11.0.10',
      'cross-spawn@7.1.2',
      '@hono/node-server@2.1.6',
      'hono@4.13.16',
    ]);
  });

  it('commits an exact, audited transitive package-lock for cross-platform npm ci', () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
      profiles: Array<{ package: string; version: string; integrity: string }>;
      npmOverrides: Array<{ package: string; version: string; integrity: string }>;
    };
    const lock = JSON.parse(
      readFileSync(resolve('compatibility/child-mcp-third-party.package-lock.json'), 'utf8'),
    ) as {
      lockfileVersion: number;
      packages: Record<string, { version?: string; integrity?: string; dependencies?: Record<string, string> }>;
    };
    expect(lock.lockfileVersion).toBe(3);
    const pins = [...manifest.profiles, ...manifest.npmOverrides];
    expect(lock.packages['']?.dependencies).toEqual(
      Object.fromEntries(pins.map(({ package: name, version }) => [name, version])),
    );
    for (const pin of pins) {
      expect(lock.packages[`node_modules/${pin.package}`]).toMatchObject({
        version: pin.version,
        integrity: pin.integrity,
      });
    }
  });

  it('pins patched glob and minimatch releases for the current third-party audit advisories', () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
      npmOverrides: Array<{ package: string; version: string; integrity: string; reason: string }>;
    };
    const pins = new Map(manifest.npmOverrides.map((entry) => [entry.package, entry]));

    expect(pins.get('glob')).toMatchObject({
      version: '14.0.7',
      integrity: 'sha512-ob8P0VbyEjcLG2ycNYmzYhZj65kkcN5b7tt5moGhTq3rkXtuU8MB+i0GIzPtLnSHVF2DkK4M+nQRojDvsOGVJw==',
      reason: expect.stringContaining('GHSA-qxr8-q827-836c'),
    });
    expect(pins.get('cross-spawn')).toMatchObject({
      version: '7.1.2',
      integrity: 'sha512-8BPK2r+sKWC8sDinRwLwrFMq2lXTBBwzYYEB9LiCznfMurOi4FOvQflq3XOLGG+HPdMSVpe+k/s96+AtDEOgPg==',
      reason: expect.stringContaining('GHSA-ghv9-86vm-4v8m'),
    });
    expect(pins.get('minimatch')).toMatchObject({
      version: '11.0.10',
      integrity: 'sha512-L3/cjhQ5E6lft0VCp/2mO3Ic74RnutKy3rz7iGwp/6w1hKcO262g2rbfacFyw6eBig5OdI0nu5PpuA0/WQs9Tw==',
      reason: expect.stringContaining('GHSA-cf2h-pxjq-68xw'),
    });
  });

  it('supports selecting one profile and writing machine-readable evidence', () => {
    const output = join(root, 'validation.json');
    const executed = spawnSync(
      process.execPath,
      [SCRIPT, '--validate-only', '--profile', 'playwright-mcp', '--output', output],
      { cwd: process.cwd(), encoding: 'utf8' },
    );

    expect(executed.status).toBe(0);
    const report = JSON.parse(readFileSync(output, 'utf8')) as ValidationReport;
    expect(report.summary.total).toBe(1);
    expect(report.profiles[0]).toMatchObject({
      id: 'playwright-mcp',
      package: '@playwright/mcp',
      version: '0.0.78',
    });
  });

  it('rejects floating versions and duplicate profile identities', () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
      profiles: Array<Record<string, unknown>>;
    };
    manifest.profiles[0]!.version = 'latest';
    manifest.profiles[1]!.id = manifest.profiles[0]!.id;
    const invalid = join(root, 'invalid.json');
    writeFileSync(invalid, JSON.stringify(manifest));

    const executed = spawnSync(
      process.execPath,
      [SCRIPT, '--validate-only', '--manifest', invalid],
      { cwd: process.cwd(), encoding: 'utf8' },
    );

    expect(executed.status).not.toBe(0);
    expect(executed.stderr).toMatch(/exact pinned version/i);
  });

  it('rejects floating or unverified npm overrides', () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
      npmOverrides: Array<Record<string, unknown>>;
      profiles: Array<Record<string, unknown>>;
    };
    manifest.npmOverrides[0]!.version = '^13.0.0';
    manifest.npmOverrides[0]!.integrity = '';
    const invalid = join(root, 'invalid-override.json');
    writeFileSync(invalid, JSON.stringify(manifest));

    const executed = spawnSync(
      process.execPath,
      [SCRIPT, '--validate-only', '--manifest', invalid],
      { cwd: process.cwd(), encoding: 'utf8' },
    );

    expect(executed.status).not.toBe(0);
    expect(executed.stderr).toMatch(/npmOverrides\[0\]\.version.*exact pinned version/i);
  });
});

describe('third-party dependency resolution safety on every OS', () => {
  const scriptExports = import('../../scripts/child-mcp-third-party.mjs');

  it('normalizes a symlink install root before npm writes any lockfile paths', async () => {
    const mod = await scriptExports as Record<string, unknown>;
    expect(mod.canonicalInstallRoot).toBeTypeOf('function');
    const normalize = mod.canonicalInstallRoot as (path: string) => string;
    const temp = mkdtempSync(join(tmpdir(), 'folderforge-npm-path-'));
    try {
      const actual = join(temp, 'canonical ünicode dir');
      const alias = join(temp, 'symlink-install');
      mkdirSync(actual);
      symlinkSync(actual, alias, 'dir');
      expect(normalize(alias)).toBe(realpathSync(actual));
      expect(normalize(alias)).not.toBe(alias);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('predeclares pinned profiles and overrides before dependency resolution', async () => {
    const mod = await scriptExports as Record<string, unknown>;
    expect(mod.createPinnedInstallManifest).toBeTypeOf('function');
    const createManifest = mod.createPinnedInstallManifest as (
      manifest: { profiles: Array<{ package: string; version: string }>; npmOverrides: Array<{ package: string; version: string }> },
    ) => { dependencies: Record<string, string>; overrides: Record<string, string> };
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as Parameters<typeof createManifest>[0];
    const result = createManifest(manifest);

    expect(result.dependencies['@modelcontextprotocol/server-filesystem']).toBe('2026.7.10');
    expect(result.dependencies['@playwright/mcp']).toBe('0.0.78');
    expect(Object.keys(result.dependencies)).toHaveLength(5);
    expect(result.overrides).toMatchObject({ glob: '14.0.7', minimatch: '11.0.10', 'cross-spawn': '7.1.2' });
  });

  it('rejects any nested vulnerable override resolution instead of silently accepting it', async () => {
    const mod = await scriptExports as Record<string, unknown>;
    expect(mod.assertPinnedOverridesInLock).toBeTypeOf('function');
    const check = mod.assertPinnedOverridesInLock as (
      lock: { packages: Record<string, { version: string; integrity: string }> },
      overrides: Array<{ package: string; version: string; integrity: string }>,
    ) => void;
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { npmOverrides: Parameters<typeof check>[1] };
    const glob = manifest.npmOverrides.find((entry) => entry.package === 'glob')!;
    const minimatch = manifest.npmOverrides.find((entry) => entry.package === 'minimatch')!;
    const valid = { packages: {
      'node_modules/glob': { version: glob.version, integrity: glob.integrity },
      'node_modules/minimatch': { version: minimatch.version, integrity: minimatch.integrity },
    } };
    expect(() => check(valid, manifest.npmOverrides)).not.toThrow();
    const macosRegression = { packages: {
      ...valid.packages,
      'node_modules/@modelcontextprotocol/server-filesystem/node_modules/glob': {
        version: '10.5.0', integrity: 'sha512-old',
      },
    } };
    expect(() => check(macosRegression, manifest.npmOverrides)).toThrow(/glob.*10\.5\.0.*14\.0\.7/);
  });
});

describe('third-party expected-text matching', () => {
  it('treats only slash direction as equivalent for portable path evidence', () => {
    const expected = 'C:\\Users\\runner\\AppData\\Local/Temp/folderforge/filesystem-root';
    const actual = 'Allowed directories:\nC:\\Users\\runner\\AppData\\Local\\Temp\\folderforge\\filesystem-root';

    expect(includesExpectedText(actual, expected)).toBe(true);
    expect(includesExpectedText(actual, 'C:/different/filesystem-root')).toBe(false);
    expect(includesExpectedText('folderforge-third-party-compatibility', 'folderforge-third-party-compatibility')).toBe(true);
  });
});

describe('third-party npm launch', () => {
  it('launches Windows npm through node and npm-cli.js instead of npm.cmd', () => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-npm-launch-'));
    try {
      const execPath = join(root, 'node.exe');
      const cli = join(root, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      mkdirSync(join(root, 'node_modules', 'npm', 'bin'), { recursive: true });
      writeFileSync(execPath, '');
      writeFileSync(cli, '');
      expect(
        resolveNpmLaunch({
          env: {},
          execPath,
          platform: 'win32',
        }),
      ).toEqual({ command: execPath, args: [cli] });
      expect(readFileSync(SCRIPT, 'utf8')).not.toContain("win32' ? 'npm.cmd'");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a Windows batch npm entry because spawnSync returns EINVAL', () => {
    expect(() =>
      resolveNpmLaunch({
        env: { npm_execpath: 'C:\\Program Files\\nodejs\\npm.cmd' },
        execPath: join(tmpdir(), 'missing-node.exe'),
        platform: 'win32',
        fileExists: () => false,
      }),
    ).toThrow(/EINVAL|npm\.cmd/i);
  });

  it('prefers a JavaScript npm_execpath over a batch shim', () => {
    const root = mkdtempSync(join(tmpdir(), 'folderforge-npm-execpath-'));
    const cli = join(root, 'npm-cli.js');
    const execPath = join(root, 'node');
    writeFileSync(cli, '');
    try {
      expect(
        resolveNpmLaunch({
          env: { npm_execpath: cli },
          execPath,
          platform: 'win32',
          fileExists: (candidate) => candidate === cli,
        }),
      ).toEqual({ command: execPath, args: [cli] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
