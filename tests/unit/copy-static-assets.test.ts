import { execFileSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('incremental Mission Control packaging', () => {
  let root: string;
  let source: string;
  let app: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'folderforge-copy-assets-'));
    source = join(root, 'packages/mission-control/dist');
    app = join(root, 'dist/dashboard/app');
    mkdirSync(join(root, 'scripts'));
    copyFileSync('scripts/copy-static-assets.mjs', join(root, 'scripts/copy-static-assets.mjs'));
    mkdirSync(join(root, 'src/dashboard/static'), { recursive: true });
    writeFileSync(join(root, 'src/dashboard/static/index.html'), 'vanilla');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function copy() {
    execFileSync(process.execPath, ['scripts/copy-static-assets.mjs'], { cwd: root, stdio: 'pipe' });
  }

  function build(js: string, css: string) {
    rmSync(source, { recursive: true, force: true }); // Vite emptyOutDir, in this test fixture only.
    mkdirSync(join(source, 'assets'), { recursive: true });
    writeFileSync(join(source, 'assets', js), 'entry');
    writeFileSync(join(source, 'assets', css), 'style');
    writeFileSync(join(source, 'index.html'), `<head>
      <title>FolderForge · Mission Control</title>
      <script type="module" crossorigin src="./assets/${js}"></script>
      <link rel="stylesheet" crossorigin href="./assets/${css}">
    </head>`);
  }

  it('retires only the prior entry chunks after a second Vite build', () => {
    build('index-CY_VDW_T.js', 'index-CS6iu2r-.css');
    copy();
    expect(readdirSync(join(app, 'assets')).sort()).toEqual(['index-CS6iu2r-.css', 'index-CY_VDW_T.js']);
    writeFileSync(join(app, 'assets/index-unlisted.js'), 'unknown');
    writeFileSync(join(app, 'other.txt'), 'unrelated');
    writeFileSync(join(root, 'dist/dashboard/server.js'), 'server');
    build('index-new12345.js', 'index-newcss12.css');
    copy();
    expect(readdirSync(join(app, 'assets')).sort()).toEqual([
      'index-new12345.js', 'index-newcss12.css', 'index-unlisted.js',
    ]);
    expect(readFileSync(join(app, 'index.html'), 'utf8')).toEqual(readFileSync(join(source, 'index.html'), 'utf8'));
    expect(readFileSync(join(app, 'other.txt'), 'utf8')).toBe('unrelated');
    expect(readFileSync(join(root, 'dist/dashboard/server.js'), 'utf8')).toBe('server');
    expect(readFileSync(join(root, 'dist/dashboard/static/index.html'), 'utf8')).toBe('vanilla');
  });

  it('keeps a former entry still emitted as a dependency, and supports repeated copies', () => {
    build('index-original.js', 'index-CSS12345.css');
    copy();
    build('index-replaced.js', 'index-CSS12345.css');
    writeFileSync(join(source, 'assets/index-original.js'), 'dependency');
    copy();
    copy();
    expect(readFileSync(join(app, 'assets/index-original.js'), 'utf8')).toBe('dependency');
    expect(readFileSync(join(app, 'assets/index-CSS12345.css'), 'utf8')).toBe('style');
  });

  it('preserves unknown entries even when the name resembles a generated chunk', () => {
    build('index-original.js', 'index-CSS12345.css');
    copy();
    writeFileSync(join(app, 'index.html'), `<head>
      <title>FolderForge · Mission Control</title>
      <!--
      <script type="module" crossorigin src="./assets/index-original.js"></script>
      -->
      <link rel="stylesheet" href="./assets/index-CSS12345.css">
    </head>`);
    build('index-replaced.js', 'index-CSS67890.css');
    copy();
    expect(readFileSync(join(app, 'assets/index-original.js'), 'utf8')).toBe('entry');
    expect(readFileSync(join(app, 'assets/index-CSS12345.css'), 'utf8')).toBe('style');
  });

  it('copies vanilla assets without an SPA build', () => {
    copy();
    expect(existsSync(app)).toBe(false);
    expect(readFileSync(join(root, 'dist/dashboard/static/index.html'), 'utf8')).toBe('vanilla');
  });

  it('does not traverse a linked source subtree', () => {
    build('index-12345678.js', 'index-12345678.css');
    const outside = join(root, 'unrelated');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'sentinel');
    symlinkSync(outside, join(source, 'extra'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(copy).toThrow(/symbolic link/i);
    expect(existsSync(join(app, 'extra'))).toBe(false);
  });

  it.each(['app', 'assets'])('refuses a linked %s directory without disturbing its contents', (name) => {
    build('index-12345678.js', 'index-12345678.css');
    const outside = join(root, 'unrelated');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'sentinel');
    const parent = name === 'app' ? join(root, 'dist/dashboard') : app;
    mkdirSync(parent, { recursive: true });
    symlinkSync(outside, join(parent, name), process.platform === 'win32' ? 'junction' : 'dir');
    expect(copy).toThrow(/symbolic link/i);
    expect(readdirSync(outside)).toEqual(['keep']);
  });
});
