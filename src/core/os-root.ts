import { existsSync as fsExistsSync } from 'node:fs';
import { basename, posix, resolve, win32 } from 'node:path';

/**
 * Resolve the primary OS filesystem root directory across Windows, Linux, and macOS:
 * - Windows (`win32`): `C:\` (from `SystemDrive` or `win32.parse(cwd).root`)
 * - Linux (`linux`) & macOS (`darwin`): `/`
 */
export function resolveOsRoot(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  if (platform === 'win32') {
    const sysDrive = env['SystemDrive']?.trim() ?? env['SYSTEMDRIVE']?.trim();
    if (sysDrive && /^[A-Za-z]:[\\/]*$/.test(sysDrive)) {
      return `${sysDrive[0]!.toUpperCase()}:\\`;
    }
    const parsed = win32.parse(cwd).root;
    if (parsed && /^[A-Za-z]:[\\/]*$/.test(parsed)) {
      return `${parsed[0]!.toUpperCase()}:\\`;
    }
    return 'C:\\';
  }
  return '/';
}

/**
 * Discover all accessible OS root directories (primary OS root first).
 * On Windows, probes drive letters `A:\`..`Z:\` so multi-drive workstations
 * (`C:\`, `D:\`, `E:\`) expose all mounted drives alongside `C:\`.
 * On Linux and macOS, returns `['/']` (which encompasses `/home`, `/Users`, `/Volumes`, `/mnt`).
 */
export function discoverOsRoots(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  cwdOrExistsFn: string | ((targetPath: string) => boolean) = process.cwd(),
  maybeExistsFn?: (targetPath: string) => boolean,
): string[] {
  const cwd = typeof cwdOrExistsFn === 'string' ? cwdOrExistsFn : process.cwd();
  const existsFn =
    typeof cwdOrExistsFn === 'function'
      ? cwdOrExistsFn
      : (maybeExistsFn ?? fsExistsSync);
  const primary = resolveOsRoot(platform, env, cwd);
  if (platform !== 'win32') {
    return [primary];
  }
  const roots: string[] = [primary];
  const seen = new Set<string>([primary.toUpperCase()]);
  for (let code = 67; code <= 90; code += 1) {
    // Probe C..Z first, then A..B if needed
    const letter = String.fromCharCode(code);
    const drive = `${letter}:\\`;
    if (seen.has(drive)) continue;
    try {
      if (existsFn(drive)) {
        seen.add(drive);
        roots.push(drive);
      }
    } catch {
      // Ignore unready removable drives
    }
  }
  return roots;
}

/**
 * True iff `targetPath` is a normalized OS filesystem root (`/` on POSIX, or `X:\` on Windows).
 */
export function isOsFilesystemRoot(
  targetPath: string,
  platform: string = process.platform,
): boolean {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const trimmed = targetPath.trim();
  if (!trimmed) return false;
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]+$/.test(trimmed) && !/^[A-Za-z]:$/.test(trimmed)) {
      return false;
    }
    const norm = win32.normalize(trimmed.endsWith(':') ? `${trimmed}\\` : trimmed);
    return /^[A-Za-z]:\\$/.test(norm);
  }
  if (!trimmed.startsWith('/')) return false;
  return posix.normalize(trimmed) === '/';
}

/**
 * Clean human-readable Fleet instance name for any folder, including OS root
 * paths (`/` or `C:\`) where `path.basename()` returns an empty string `""`.
 */
export function defaultFleetNameForPath(
  targetPath: string,
  platform: string = process.platform,
): string {
  if (isOsFilesystemRoot(targetPath, platform)) {
    if (platform === 'win32') {
      const drive = `${(targetPath.trim()[0] ?? 'C').toUpperCase()}:\\`;
      return `Windows Root (${drive})`;
    }
    if (platform === 'darwin') return 'macOS Root (/)';
    if (platform === 'linux') return 'Linux Root (/)';
    return 'OS Root (/)';
  }
  const resolved = platform === 'win32' ? win32.resolve(targetPath) : resolve(targetPath);
  const base = platform === 'win32' ? win32.basename(resolved) : basename(resolved);
  return base.trim() || 'OS Root';
}
