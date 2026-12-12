import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyPublishedVersion,
  parseRemoteTags,
} from '../../scripts/release-provenance-lib.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const createBundle = join(root, 'scripts', 'create-release-bundle.mjs');
const verifyBundle = join(root, 'scripts', 'verify-release-bundle.mjs');
const temporaryRoots: string[] = [];

function run(command: string, args: string[], cwd: string) {
  const env = { ...process.env };
  // An outer `npm publish --dry-run` must not turn fixture `npm pack` calls
  // into metadata-only operations that omit the tarball under test.
  delete env.npm_config_dry_run;
  delete env.NPM_CONFIG_DRY_RUN;
  return spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function mustRun(command: string, args: string[], cwd: string): string {
  const result = run(command, args, cwd);
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed:\n${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function createFixture(tagged: string | null = '>=22', packed: string | null = tagged) {
  const path = mkdtempSync(join(tmpdir(), 'folderforge-release-bundle-'));
  temporaryRoots.push(path);
  writeFileSync(
    join(path, 'package.json'),
    JSON.stringify(
      {
        name: '@example/release-fixture',
        version: '1.2.3',
        type: 'module',
        files: ['index.js'],
        engines: tagged === null ? undefined : { node: tagged },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(path, 'index.js'), 'export const value = 123;\n');
  writeFileSync(join(path, 'sbom.json'), '{"bomFormat":"CycloneDX"}\n');
  writeFileSync(join(path, 'release-notes.md'), '### Added\n\n- Fixture.\n');
  mustRun('git', ['init'], path);
  mustRun('git', ['config', 'user.name', 'FolderForge Test'], path);
  mustRun('git', ['config', 'user.email', 'folderforge-test@example.invalid'], path);
  mustRun('git', ['add', '.'], path);
  mustRun('git', ['commit', '-m', 'release fixture'], path);
  mustRun('git', ['tag', '-a', 'v1.2.3', '-m', 'v1.2.3'], path);
  const commit = mustRun('git', ['rev-parse', 'HEAD'], path);
  if (tagged !== packed) {
    // Simulate a compatibility change between tagging and packing.
    const packagePath = join(path, 'package.json');
    const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
    if (packed === null) delete pkg.engines;
    else pkg.engines = { node: packed };
    writeFileSync(packagePath, JSON.stringify(pkg));
  }
  const packJson = mustRun('npm', ['pack', '--json', '--ignore-scripts'], path);
  writeFileSync(join(path, 'npm-pack.json'), `${packJson}\n`);
  const pack = JSON.parse(packJson)[0];
  return { path, commit, tarball: join(path, pack.filename) };
}

afterEach(() => {
  for (const path of temporaryRoots.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe('release provenance', () => {
  it('parses annotated and lightweight remote tags', () => {
    const tags = parseRemoteTags(
      'aaaa\trefs/tags/v1.0.0\n' +
        'bbbb\trefs/tags/v1.0.0^{}\n' +
        'cccc\trefs/tags/v1.1.0\n',
    );
    expect(tags.get('v1.0.0')).toEqual({
      object: 'aaaa',
      commit: 'bbbb',
      annotated: true,
    });
    expect(tags.get('v1.1.0')).toEqual({
      object: 'cccc',
      commit: 'cccc',
      annotated: false,
    });
  });

  it('classifies public tag conflicts without inferring provenance', () => {
    expect(
      classifyPublishedVersion({
        version: '2.0.0',
        gitHead: 'a'.repeat(40),
        sourceVersion: '2.0.0',
        remoteTag: { commit: 'b'.repeat(40), annotated: true },
        githubRelease: { tag: 'v2.0.0' },
      }),
    ).toEqual({
      status: 'public-tag-conflict',
      reason: expect.stringContaining('not npm gitHead'),
    });
  });

  it('creates and verifies an internally consistent release bundle', () => {
    const fixture = createFixture();
    const bundleDir = join(fixture.path, 'bundle');
    const created = run(
      process.execPath,
      [
        createBundle,
        '--root',
        fixture.path,
        '--tag',
        'v1.2.3',
        '--commit',
        fixture.commit,
        '--tarball',
        fixture.tarball,
        '--sbom',
        join(fixture.path, 'sbom.json'),
        '--notes',
        join(fixture.path, 'release-notes.md'),
        '--pack-json',
        join(fixture.path, 'npm-pack.json'),
        '--output-dir',
        bundleDir,
      ],
      root,
    );
    expect(created.status).toBe(0);
    expect(existsSync(join(bundleDir, 'release-bundle.json'))).toBe(true);
    expect(existsSync(join(bundleDir, 'SHA256SUMS'))).toBe(true);

    const verified = run(
      process.execPath,
      [verifyBundle, '--bundle-dir', bundleDir, '--root', fixture.path],
      root,
    );
    expect(verified.status).toBe(0);
    expect(JSON.parse(verified.stdout)).toMatchObject({
      ok: true,
      package: { name: '@example/release-fixture', version: '1.2.3' },
      localSourceVerified: true,
      registryVerified: false,
    });
  });

  it.each([
    { tagged: null, packed: null },
    { tagged: '>=22', packed: '>=24' },
    { tagged: null, packed: '>=22' },
    { tagged: '>=22', packed: null },
  ])('checks the declared Node engine (tag $tagged, tarball $packed)', ({ tagged, packed }) => {
    const fixture = createFixture(tagged, packed);
    const bundle = join(fixture.path, 'bundle');
    mustRun(process.execPath, [
      createBundle, '--root', fixture.path, '--tag', 'v1.2.3', '--commit', fixture.commit,
      '--tarball', fixture.tarball, '--sbom', 'sbom.json', '--notes', 'release-notes.md',
      '--pack-json', 'npm-pack.json', '--output-dir', bundle,
    ], root);

    // Internal package consistency alone is not a claim about the source tag.
    const args = [verifyBundle, '--bundle-dir', bundle];
    const offline = JSON.parse(mustRun(process.execPath, args, root));
    expect(offline).toMatchObject({
      ok: true, package: { nodeEngine: packed }, localSourceVerified: false, registryVerified: false,
    });
    const checked = run(process.execPath, [...args, '--root', fixture.path], root);
    if (tagged === packed) {
      expect(checked.status, checked.stderr).toBe(0);
      expect(JSON.parse(checked.stdout).localSourceVerified).toBe(true);
    } else {
      expect(checked.status).toBe(1);
      expect(checked.stderr).toContain('Tagged source Node engine does not match release-bundle.json');
      expect(checked.stdout).toBe('');
    }
  }, 20_000);

  it('never downgrades a requested source check when its path is missing', () => {
    const fixture = createFixture();
    const bundle = join(fixture.path, 'release bundle');
    mustRun(process.execPath, [
      createBundle, '--root', fixture.path, '--tag', 'v1.2.3', '--commit', fixture.commit,
      '--tarball', fixture.tarball, '--sbom', 'sbom.json', '--notes', 'release-notes.md',
      '--pack-json', 'npm-pack.json', '--output-dir', bundle,
    ], root);
    const args = [verifyBundle, '--bundle-dir', bundle];
    const offline = JSON.parse(mustRun(process.execPath, args, root));
    expect(offline).toMatchObject({ ok: true, localSourceVerified: false, registryVerified: false });
    const checked = JSON.parse(mustRun(process.execPath, [verifyBundle, '--root', fixture.path, '--bundle-dir', bundle], root));
    expect(checked).toMatchObject({ ok: true, localSourceVerified: true, registryVerified: false });
    for (const value of [[], [''], [' \t '], ['--bundle-dir']]) {
      const missing = run(process.execPath, [...args, '--root', ...value], root);
      expect.soft(missing.status).toBe(1);
      expect.soft(missing.stdout).toBe('');
      expect.soft(missing.stderr).toContain('Missing required --root path');
    }
  }, 20_000);

  it('requires the bundle path and points to the actual local producer', () => {
    for (const args of [[], ['--bundle-dir'], ['--bundle-dir', ''], ['--bundle-dir', '  '], ['--bundle-dir', '--root']]) {
      const invalid = run(process.execPath, [verifyBundle, ...args], root);
      expect(invalid.status).toBe(1);
      expect(invalid.stdout).toBe('');
      expect(invalid.stderr).toContain('Missing required --bundle-dir path');
      expect(invalid.stderr).toContain('node scripts/create-release-bundle.mjs');
      expect(invalid.stderr).not.toContain('Create a bundle first with: npm run release:bundle');
    }
  });

  it('detects package-byte tampering', () => {
    const fixture = createFixture();
    const bundleDir = join(fixture.path, 'bundle');
    mustRun(
      process.execPath,
      [
        createBundle,
        '--root',
        fixture.path,
        '--tag',
        'v1.2.3',
        '--commit',
        fixture.commit,
        '--tarball',
        fixture.tarball,
        '--sbom',
        join(fixture.path, 'sbom.json'),
        '--notes',
        join(fixture.path, 'release-notes.md'),
        '--pack-json',
        join(fixture.path, 'npm-pack.json'),
        '--output-dir',
        bundleDir,
      ],
      root,
    );
    const manifest = JSON.parse(readFileSync(join(bundleDir, 'release-bundle.json'), 'utf8'));
    writeFileSync(join(bundleDir, manifest.npmPack.filename), 'tampered');

    const verified = run(
      process.execPath,
      [verifyBundle, '--bundle-dir', bundleDir],
      root,
    );
    expect(verified.status).toBe(1);
    expect(verified.stderr).toMatch(/does not match|fails SHA256SUMS/);
  });

  it('rejects a copied bundle with an unexpected checksum entry', () => {
    const fixture = createFixture();
    const bundleDir = join(fixture.path, 'bundle');
    mustRun(
      process.execPath,
      [
        createBundle,
        '--root',
        fixture.path,
        '--tag',
        'v1.2.3',
        '--commit',
        fixture.commit,
        '--tarball',
        fixture.tarball,
        '--sbom',
        join(fixture.path, 'sbom.json'),
        '--notes',
        join(fixture.path, 'release-notes.md'),
        '--pack-json',
        join(fixture.path, 'npm-pack.json'),
        '--output-dir',
        bundleDir,
      ],
      root,
    );
    const copied = join(fixture.path, 'copied-bundle');
    cpSync(bundleDir, copied, { recursive: true });
    writeFileSync(
      join(copied, 'SHA256SUMS'),
      `${readFileSync(join(copied, 'SHA256SUMS'), 'utf8')}${'0'.repeat(64)}  extra.txt\n`,
    );
    writeFileSync(join(copied, 'extra.txt'), 'unexpected');

    const verified = run(process.execPath, [verifyBundle, '--bundle-dir', copied], root);
    expect(verified.status).toBe(1);
    expect(verified.stderr).toContain('SHA256SUMS contains unexpected files');
  });
});
