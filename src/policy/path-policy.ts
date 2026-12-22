import { resolve, relative, isAbsolute } from 'node:path';
import picomatchLite from './glob-match.js';
import { PathEscapeError } from '../core/errors.js';
import { canonicalCandidatePath, isPathWithin } from '../core/path-identity.js';

/**
 * PathPolicy enforces the workspace boundary:
 *  - every path must resolve inside an allowed directory
 *  - symlink escapes are rejected
 *  - denied globs (secrets, node_modules, git internals) are blocked
 */
export class PathPolicy {
  private allowed: string[];
  private deniedGlobs: string[];

  constructor(allowedDirectories: string[], deniedGlobs: string[]) {
    this.allowed = allowedDirectories.map((d) => canonicalCandidatePath(d));
    this.deniedGlobs = deniedGlobs;
  }

  /** Resolve a (possibly relative) path against the project root and validate it. */
  resolveSafe(inputPath: string, projectRoot: string): string {
    const abs = isAbsolute(inputPath) ? resolve(inputPath) : resolve(projectRoot, inputPath);
    const canonical = this.canonicalForPolicy(abs);
    if (!this.isCanonicalInsideAllowed(canonical)) {
      throw new PathEscapeError(`Path is outside allowed directories: ${abs}`);
    }
    this.assertNotDenied(abs, projectRoot);
    // Denials apply to both the requested spelling and its target, relative
    // to the corresponding workspace root. Aliases cannot hide a denied path.
    this.assertNotDenied(canonical, this.canonicalForPolicy(projectRoot));
    return abs;
  }

  private canonicalForPolicy(abs: string): string {
    try {
      return canonicalCandidatePath(abs);
    } catch {
      throw new PathEscapeError(`Path identity cannot be verified: ${abs}`);
    }
  }

  private isCanonicalInsideAllowed(canonical: string): boolean {
    return this.allowed.some((root) => isPathWithin(root, canonical));
  }

  isInsideAllowed(abs: string): boolean {
    try {
      return this.isCanonicalInsideAllowed(canonicalCandidatePath(abs));
    } catch {
      return false;
    }
  }

  assertInsideAllowed(abs: string): void {
    if (!this.isInsideAllowed(abs)) {
      throw new PathEscapeError(`Path is outside allowed directories: ${abs}`);
    }
  }

  isDenied(abs: string, projectRoot: string): boolean {
    const rel = relative(projectRoot, abs).replace(/\\/g, '/');
    const candidates = [rel, abs.replace(/\\/g, '/')];
    // Owner-only control files must not become workspace data when an
    // installation replaces default deniedGlobs (including between boots).
    const reserved = /(?:^|\/)\.folderforge\/(?:fleet(?:\/|$)|(?:fleet|control-auth)\.json(?:$|\.[^/]+\.tmp$)|fleet-profile\.(?:journal|lock)(?:$|\.))|(?:^|\/)folderforge\/operator-consent(?:-|$|\/)|(?:^|\/)folderforge-operator-consent-\d+(?:$|\/)/i;
    if (candidates.some(path => reserved.test(path))) return true;
    return this.deniedGlobs.some((g) => candidates.some((c) => picomatchLite(g, c)));
  }

  assertNotDenied(abs: string, projectRoot: string): void {
    if (this.isDenied(abs, projectRoot)) {
      throw new PathEscapeError(`Path is denied by policy (secret/ignored): ${abs}`);
    }
    // Extra hard guards for sensitive home folders.
    const lowered = `${abs.replace(/\\/g, '/').toLowerCase()}/`;
    const sensitive = ['/.ssh/', '/.aws/', '/.gnupg/', '/.config/gcloud/', '/.kube/'];
    if (sensitive.some((s) => lowered.includes(s))) {
      throw new PathEscapeError(`Path touches a protected credential folder: ${abs}`);
    }
  }

  /** Resolve aliases/symlinks on the nearest existing ancestor and re-check the boundary. */
  assertNoSymlinkEscape(abs: string): void {
    const real = this.canonicalForPolicy(abs);
    if (!this.isCanonicalInsideAllowed(real)) {
      throw new PathEscapeError(`Symlink escapes the workspace boundary: ${abs} -> ${real}`);
    }
  }
}
