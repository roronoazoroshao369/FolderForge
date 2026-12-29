import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const spa = resolve('packages/mission-control');
const vite = join(spa, 'node_modules/vite/bin/vite.js');

it('keeps the dashboard entry page free of remote assets and preconnects', () => {
  const html = readFileSync(join(spa, 'index.html'), 'utf8');
  expect(html).not.toMatch(/\b(?:href|src)\s*=\s*["']?(?:https?:)?\/\//i);
});

// Like the Mission Control component tests, runs when the SPA dependencies are installed.
it.skipIf(!existsSync(vite))('ignores previous Vite output when collecting Mission Control utilities', () => {
  const root = mkdtempSync(join(tmpdir(), 'ff-spa-scan-'));
  try {
    // Use the real theme and plugin without relying on a checkout's dist/ ignore rule.
    mkdirSync(join(root, 'src'));
    copyFileSync(join(spa, 'src/theme.css'), join(root, 'src/theme.css'));
    cpSync(join(spa, 'node_modules/tailwindcss'), join(root, 'node_modules/tailwindcss'), { recursive: true });
    writeFileSync(join(root, 'index.html'), '<link rel="stylesheet" href="./src/theme.css"><div class="transition-colors"></div>');
    const assets = join(root, 'dist/assets');
    function build() {
      execFileSync(process.execPath, [vite, 'build', '--config', join(spa, 'vite.config.ts')], {
        cwd: root, stdio: 'pipe', timeout: 10_000,
      });
      const css = readdirSync(assets).filter(name => name.endsWith('.css'));
      expect(css).toHaveLength(1);
      return readFileSync(join(assets, css[0]!), 'utf8');
    }
    const clean = build();
    expect(clean).toContain('.transition-colors{');
    writeFileSync(join(assets, 'previous.js'), 'kp.transition!==null');
    const rebuilt = build();
    expect(rebuilt.includes('.transition\\!{')).toBe(false);
    expect(rebuilt).toBe(clean);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 25_000);
