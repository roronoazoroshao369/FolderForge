import { lstatSync } from 'node:fs';

/**
 * Qualify the real Linux fixture independently from the production guard.
 * A Linux container may have a user-owned or symlinked /var/tmp.
 */
export function linuxOperatorTestHostQualified(): boolean {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') return false;
  try {
    const stat = lstatSync('/var/tmp');
    return stat.isDirectory() && !stat.isSymbolicLink() &&
      stat.uid === 0 && (stat.mode & 0o1002) === 0o1002;
  } catch {
    return false;
  }
}
