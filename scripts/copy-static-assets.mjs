import { copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(root, 'src', 'dashboard', 'static', 'index.html');
const target = join(root, 'dist', 'dashboard', 'static', 'index.html');

// Inspect parent components first, including when the leaf does not exist yet.
function assetStat(file) {
  let path = root;
  let stat;
  for (const part of relative(root, file).split(sep)) {
    path = join(path, part);
    stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) throw new Error(`Refusing symbolic link in asset path: ${path}`);
  }
  return stat;
}

if (!assetStat(source)?.isFile()) {
  throw new Error(`Dashboard source asset is missing: ${source}`);
}

assetStat(target);
mkdirSync(dirname(target), { recursive: true });
copyFileSync(source, target);

// Mission Control SPA: shipped at dist/dashboard/app when the package has been
// built (npm run build:mission-control). Absent in minimal/dev builds — the
// dashboard then serves the vanilla UI only.
const spaSource = join(root, 'packages', 'mission-control', 'dist');
const spaTarget = join(root, 'dist', 'dashboard', 'app');
const newIndex = join(spaSource, 'index.html');
const oldIndex = join(spaTarget, 'index.html');

// Only the existing Vite entry tags prove prior ownership. Never sweep the
// directory: a previous entry may still be emitted as a dependency.
function previousEntries() {
  if (!assetStat(oldIndex)?.isFile()) return [];
  const html = readFileSync(oldIndex, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  if (!html.includes('<title>FolderForge · Mission Control</title>')) return [];
  const entries = new Set();
  for (const line of html.split('\n')) {
    const tag = line.trim();
    const match = tag.match(/^<script type="module" crossorigin src="\.\/assets\/(index-[\w-]{8}\.js)"><\/script>$/) ??
      tag.match(/^<link rel="stylesheet" crossorigin href="\.\/assets\/(index-[\w-]{8}\.css)">$/);
    if (match) entries.add(match[1]);
  }
  return entries;
}

if (assetStat(newIndex)?.isFile()) {
  const next = readFileSync(newIndex, 'utf8');
  const obsolete = [];
  for (const name of previousEntries()) {
    if (next.includes(name) || assetStat(join(spaSource, 'assets', name))) continue;
    const file = join(spaTarget, 'assets', name);
    if (assetStat(file)?.isFile()) obsolete.push(file);
  }
  cpSync(spaSource, spaTarget, {
    recursive: true,
    filter(from, to) {
      assetStat(from);
      assetStat(to);
      return true;
    },
  });
  for (const file of obsolete) {
    if (assetStat(file)?.isFile()) unlinkSync(file);
  }
}
