// Build a Git checkout without installing FolderForge globally or starting services.
import { spawnSync } from 'node:child_process';
import { accessSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const install = ['ci', '--ignore-scripts', '--no-audit', '--no-fund'];
for (const args of [install, ['--prefix', 'packages/mission-control', ...install], ['run', 'build']]) {
  console.log('Building from Git:', args.join(' '));
  // Windows ships npm as a command script. All arguments above are constants.
  const windows = process.platform === 'win32';
  const result = spawnSync(windows ? 'cmd.exe' : 'npm', windows ? ['/d', '/c', 'npm', ...args] : args, {
    cwd,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
for (const file of ['dist/main.js', 'dist/dashboard/app/index.html']) {
  accessSync(new URL('../' + file, import.meta.url));
}
console.log('Ready. Run node scripts/smoke-stdio.mjs to test a read.');
