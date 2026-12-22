import { isUtf8 } from 'node:buffer';
import {
  closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statfsSync, statSync, writeFileSync, writeSync, unlinkSync,
  type BigIntStats,
} from 'node:fs';
import { isAbsolute } from 'node:path';

export interface WorkspaceRootGrant {
  readonly canonicalRoot: string;
  readonly workspaceFingerprint: string;
}

const COPY_SOURCE = Symbol('workspace-regular-copy-source');

/** Opaque in-process source; no descriptor or source bytes are exposed. */
export interface WorkspaceRegularCopySource {
  readonly [COPY_SOURCE]: true;
}

export interface WorkspaceRegularCopyDestination {
  commit(source: WorkspaceRegularCopySource, markStarted: () => void): void;
}

interface RegularCopySourceState {
  readonly stat: BigIntStats;
  readonly canonicalRoot: string;
  readonly workspaceFingerprint: string;
  withReader(run: (readChunk: (buffer: Buffer, count: number) => number, verifySource: () => void) => void): void;
}

const regularCopySources = new WeakMap<WorkspaceRegularCopySource, RegularCopySourceState>();

export interface WorkspaceRootHandle {
  readDirectLeaf(name: string): Buffer;
  /** Read a lexical relative path through held directory identities. */
  readRelativeLeaf(path: string): Buffer;
  /** Prepare a single-link regular leaf for an identity-bound text edit or exclusive creation. */
  prepareRelativeLeafEdit(path: string, allowCreation?: boolean): { before: string; beforeIsUtf8: boolean; commit(after: string, markStarted: () => void): void };
  /** Pin a regular source, including its version, through the final authority check. */
  prepareRegularCopySource(path: string): WorkspaceRegularCopySource;
  /** Pin an existing destination or an absent leaf beneath existing held directories. */
  prepareRegularCopyDestination(path: string, overwrite: boolean): WorkspaceRegularCopyDestination;
  /** Copy a managed directory tree into a new leaf; false means the source is a regular file. */
  copyDirectoryTree(sourcePath: string, destinationPath: string, validatePath: (path: string) => void, revalidate: () => Promise<void>, markStarted: () => void): Promise<boolean>;
  /** Pin an ordinary single-link leaf; verify unlink outcome through its held identity. */
  prepareRegularDelete(path: string): { commit(markStarted: () => void): void };
  /** Recheck the held root, last nested directory chain and any prepared leaf. */
  assertCurrent(): void;
  close(): void;
}

// Linux UAPI values on x86-64 and arm64; Node does not export O_PATH.
// O_PATH|O_NOFOLLOW obtains an identity without opening a device/FIFO for I/O.
const LINUX_O_PATH = 0o10000000;
const PROC_SUPER_MAGIC = 0x9fa0;
const OVERLAYFS_SUPER_MAGIC = 0x794c7630;
// Match the existing file_read per-response payload bound, not a usage quota.
const TEXT_LIMIT = 2_000_000;
const PROC_FDS = '/proc/self/fd';
const COPY_BUFFER_BYTES = 64 * 1024;

function unavailable(): never {
  throw new Error('WORKSPACE_ROOT_FD_UNAVAILABLE');
}

function fingerprint(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function assertCopyVersion(current: BigIntStats, expected: BigIntStats): void {
  if (!current.isFile() || fingerprint(current) !== fingerprint(expected) || current.nlink !== 1n) {
    throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
  }
  if (current.size !== expected.size || current.mtimeNs !== expected.mtimeNs || current.ctimeNs !== expected.ctimeNs) {
    throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
  }
}

function rethrowWithoutCopyFdPaths(error: unknown): never {
  // Native fs exceptions may embed our private /proc descriptor path.
  if (error instanceof Error && error.message.includes(`${PROC_FDS}/`)) {
    throw new Error(error.message.replace(/\/proc\/self\/fd\/\d+/g, '[held filesystem identity]'));
  }
  throw error;
}

function withoutCopyFdPaths<T>(run: () => T): T {
  try { return run(); } catch (error) { return rethrowWithoutCopyFdPaths(error); }
}

export function supportsWorkspaceRootHandlePlatform(): boolean {
  return process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch);
}

function verifyProcfs(): void {
  if (!supportsWorkspaceRootHandlePlatform() ||
      !constants.O_DIRECTORY || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) unavailable();
  try {
    if (statfsSync(PROC_FDS).type !== PROC_SUPER_MAGIC) unavailable();
  } catch {
    unavailable();
  }
}

function verifiedProcFd(fd: number, identity: BigIntStats): string {
  verifyProcfs();
  const path = `${PROC_FDS}/${fd}`;
  try {
    if (fingerprint(statSync(path, { bigint: true })) !== fingerprint(identity)) unavailable();
  } catch {
    unavailable();
  }
  return path;
}

function verifyAttachment(root: string, expected: string): void {
  try {
    if (isAbsolute(root) && realpathSync.native(root) === root) {
      const stat = lstatSync(root, { bigint: true });
      if (stat.isDirectory() && stat.ino > 0n && stat.dev >= 0n && stat.birthtimeNs >= 0n &&
          fingerprint(stat) === expected) return;
    }
  } catch {
    // An inaccessible/missing attachment is not equivalent authority.
  }
  throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
}

/**
 * Linux descriptor-backed regular-leaf read/edit/copy primitive for a server-private persisted grant.
 *
 * This is not an OS sandbox, mount/hardlink policy, or
 * authorization issuer. Callers must obtain the fingerprint from a persisted
 * owner grant, revalidate live authority on each callback, and enforce existing
 * path/secret policy around returned content. Never fall back to a pathname
 * read when this primitive is required. Do not expose descriptors to callers.
 */
export function openWorkspaceRootHandle(grant: WorkspaceRootGrant, assertCurrent: () => void): WorkspaceRootHandle {
  verifyProcfs();
  // Snapshot only the exact caller-authorized immutable identity.
  const { canonicalRoot, workspaceFingerprint } = grant;
  assertCurrent();
  verifyAttachment(canonicalRoot, workspaceFingerprint);
  let rootFd: number;
  try {
    rootFd = openSync(canonicalRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch {
    throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
  }

  let activeFd: number | undefined = rootFd;
  // On Linux overlayfs (Docker / DevContainers / Codespaces), directories report
  // the overlay superblock st_dev while regular files report the backing layer's
  // st_dev. Verify overlayfs membership via statfs(/proc/self/fd/<fd>).
  const rootIsOverlayFs = (() => {
    try {
      return statfsSync(`${PROC_FDS}/${rootFd}`).type === OVERLAYFS_SUPER_MAGIC;
    } catch {
      return false;
    }
  })();

  const SYSFS_SUPER_MAGIC = 0x62656572;
  const DEVPTS_SUPER_MAGIC = 0x1cd1;

  function sameMountAsRoot(entryStat: BigIntStats, rootStat: BigIntStats, fdOrPath?: number | string): boolean {
    if (entryStat.dev === rootStat.dev) return true;
    if (canonicalRoot === '/' && entryStat.dev >= 0n) {
      if (fdOrPath === undefined) return true;
      try {
        const target = typeof fdOrPath === 'number' ? `${PROC_FDS}/${fdOrPath}` : fdOrPath;
        const fstype = statfsSync(target).type;
        return (
          fstype !== PROC_SUPER_MAGIC &&
          fstype !== SYSFS_SUPER_MAGIC &&
          fstype !== DEVPTS_SUPER_MAGIC
        );
      } catch {
        return false;
      }
    }
    if (!rootIsOverlayFs || entryStat.dev < 0n) return false;
    if (fdOrPath === undefined) return true;
    try {
      const target = typeof fdOrPath === 'number' ? `${PROC_FDS}/${fdOrPath}` : fdOrPath;
      return statfsSync(target).type === OVERLAYFS_SUPER_MAGIC;
    } catch {
      return false;
    }
  }
  // Keep the last successful nested chain attached to this handle until
  // caller revalidation after its async broker await, a new read, or close.
  const directories: { fd: number; name: string; stat: BigIntStats }[] = [];
  let editLeaf: { fd: number; name: string; stat: BigIntStats } | undefined;
  // Copy also tracks the held leaf's version. The version changes during a
  // destination write and is pinned again for final delivery checks.
  let copyPrepared = false;
  let deleteCompleted = false;
  let copyLeafExpected: BigIntStats | undefined;
  // First missing lexical component beneath the still-held existing ancestors.
  // An entry appearing during the broker await must not become our edit target.
  let pendingCreate: string | undefined;

  function clearDirectories(): void {
    let firstError: unknown;
    let failed = false;
    while (directories.length) {
      const directory = directories.pop()!;
      try { closeSync(directory.fd); } catch (error) {
        if (!failed) firstError = error;
        failed = true;
      }
    }
    if (failed) throw firstError;
  }

  function verifyDirectories(rootProcPath: string): string {
    let parent = rootProcPath;
    for (const directory of directories) {
      try {
        const held = fstatSync(directory.fd, { bigint: true });
        const attached = lstatSync(`${parent}/${directory.name}`, { bigint: true });
        if (!held.isDirectory() || !attached.isDirectory() ||
            fingerprint(held) !== fingerprint(directory.stat) ||
            fingerprint(attached) !== fingerprint(directory.stat)) {
          throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
        }
      } catch {
        throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
      }
      parent = verifiedProcFd(directory.fd, directory.stat);
    }
    return parent;
  }

  function verifyCurrent(): { fd: number; stat: BigIntStats; procPath: string; parentProcPath: string } {
    if (activeFd === undefined) throw new Error('WORKSPACE_ROOT_HANDLE_CLOSED');
    assertCurrent();
    if (activeFd === undefined) throw new Error('WORKSPACE_ROOT_HANDLE_CLOSED');
    verifyAttachment(canonicalRoot, workspaceFingerprint);
    const stat = fstatSync(activeFd, { bigint: true });
    if (!stat.isDirectory() || fingerprint(stat) !== workspaceFingerprint) {
      throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
    }
    const procPath = verifiedProcFd(activeFd, stat);
    const parent = verifyDirectories(procPath);
    if (pendingCreate) assertAbsent(parent, pendingCreate);
    if (editLeaf && deleteCompleted) {
      assertAbsent(parent, editLeaf.name);
      const held = fstatSync(editLeaf.fd, { bigint: true });
      if (!held.isFile() || fingerprint(held) !== fingerprint(editLeaf.stat) || held.nlink !== 0n) {
        throw new Error('WORKSPACE_ROOT_DELETE_OUTCOME_CHANGED');
      }
    } else if (editLeaf) {
      let held: BigIntStats;
      try {
        const attached = lstatSync(`${parent}/${editLeaf.name}`, { bigint: true });
        held = fstatSync(editLeaf.fd, { bigint: true });
        if (!attached.isFile() || !held.isFile() ||
            fingerprint(attached) !== fingerprint(editLeaf.stat) || fingerprint(held) !== fingerprint(editLeaf.stat)) {
          throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
        }
        if (attached.nlink !== 1n || held.nlink !== 1n) {
          throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
        }
      } catch {
        throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
      }
      if (copyLeafExpected) assertCopyVersion(held, copyLeafExpected);
    }
    return { fd: activeFd, stat, procPath, parentProcPath: parent };
  }

  function close(): void {
    if (activeFd === undefined) return;
    const fd = activeFd;
    activeFd = undefined;
    try {
      if (editLeaf) closeSync(editLeaf.fd);
    } finally {
      editLeaf = undefined;
      copyLeafExpected = undefined;
      copyPrepared = false;
      deleteCompleted = false;
      pendingCreate = undefined;
      try { clearDirectories(); } finally { closeSync(fd); }
    }
  }

  try {
    verifyCurrent();
  } catch (error) {
    close();
    throw error;
  }

  function safeSegment(name: string): boolean {
    return typeof name === 'string' && !!name && name !== '.' && name !== '..' &&
      !name.includes('/') && !name.includes('\\') && !name.includes('\0');
  }

  function readLeaf(procPath: string, rootStat: BigIntStats, name: string): Buffer {
    const leafFd = openSync(`${procPath}/${name}`, LINUX_O_PATH | constants.O_NOFOLLOW);
    let bytes: Buffer;
    try {
      const leafStat = fstatSync(leafFd, { bigint: true });
      // O_PATH never opens a nonregular entry for I/O; reject *before* reopening.
      assertSingleLinkRegularLeaf(leafStat, rootStat, leafFd);
      if (leafStat.size > BigInt(TEXT_LIMIT)) throw new Error('WORKSPACE_ROOT_FILE_TOO_LARGE');
      // The only followed link is an identity-verified procfs descriptor link,
      // never an untrusted workspace path. A later leaf rename cannot retarget it.
      const dataFd = openSync(verifiedProcFd(leafFd, leafStat), constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const dataStat = fstatSync(dataFd, { bigint: true });
        assertSingleLinkRegularLeaf(dataStat, rootStat, dataFd);
        if (fingerprint(dataStat) !== fingerprint(leafStat)) {
          throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
        }
        const chunks: Buffer[] = [];
        let total = 0;
        while (total <= TEXT_LIMIT) {
          // Bound the actual read even if an authorized file grows after fstat.
          const chunk = Buffer.allocUnsafe(Math.min(65_536, TEXT_LIMIT + 1 - total));
          const count = readSync(dataFd, chunk, 0, chunk.length, null);
          if (count === 0) break;
          total += count;
          if (total > TEXT_LIMIT) throw new Error('WORKSPACE_ROOT_FILE_TOO_LARGE');
          chunks.push(chunk.subarray(0, count));
        }
        const finalStat = fstatSync(dataFd, { bigint: true });
        assertSingleLinkRegularLeaf(finalStat, rootStat, dataFd);
        if (finalStat.size !== dataStat.size || finalStat.mtimeNs !== dataStat.mtimeNs || finalStat.ctimeNs !== dataStat.ctimeNs) {
          throw new Error('WORKSPACE_ROOT_READ_CONTEXT_CHANGED');
        }
        bytes = Buffer.concat(chunks, total);
      } finally {
        closeSync(dataFd);
      }
    } finally {
      closeSync(leafFd);
    }
    return bytes;
  }

  function readDirectLeaf(name: string): Buffer {
    if (!safeSegment(name)) throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
    if (editLeaf || pendingCreate) throw new Error('WORKSPACE_ROOT_EDIT_ALREADY_PREPARED');
    clearDirectories();
    const { stat: rootStat, procPath } = verifyCurrent();
    const bytes = readLeaf(procPath, rootStat, name);
    // An authority change or root replacement while reading suppresses delivery.
    verifyCurrent();
    return bytes;
  }

  function splitLeaf(path: string): { name: string; segments: string[] } {
    if (typeof path !== 'string') throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
    const segments = path.split('/');
    const name = segments.pop();
    if (name === undefined || !safeSegment(name) || !segments.every(safeSegment)) {
      throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
    }
    return { name, segments };
  }

  function openNestedDirectory(directoryName: string, parent: string, rootStat: BigIntStats, expected?: BigIntStats): string {
    // Open each lexical component from its already-verified parent.
    // O_PATH never performs data I/O; O_NOFOLLOW rejects symlink identity.
    const fd = openSync(`${parent}/${directoryName}`, LINUX_O_PATH | constants.O_NOFOLLOW);
    let stat: BigIntStats;
    let procPath: string;
    try {
      stat = fstatSync(fd, { bigint: true });
      if (!stat.isDirectory() || stat.dev !== rootStat.dev) {
        throw new Error('WORKSPACE_ROOT_UNSAFE_DIRECTORY');
      }
      if (expected && fingerprint(stat) !== fingerprint(expected)) throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
      procPath = verifiedProcFd(fd, stat);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    directories.push({ fd, name: directoryName, stat });
    return procPath;
  }

  function openNestedDirectories(segments: string[], rootStat: BigIntStats, rootProcPath: string): string {
    let parent = rootProcPath;
    for (const directoryName of segments) parent = openNestedDirectory(directoryName, parent, rootStat);
    return verifyDirectories(rootProcPath);
  }

  function assertAbsent(parent: string, name: string): void {
    try {
      lstatSync(`${parent}/${name}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    throw new Error('WORKSPACE_ROOT_EDIT_CONTEXT_CHANGED');
  }

  function prepareRelativeLeafCreation(missingDirectories: string[], name: string) {
    pendingCreate = missingDirectories[0] ?? name;
    verifyCurrent();
    let committed = false;
    return {
      before: '',
      beforeIsUtf8: true,
      commit(after: string, markStarted: () => void): void {
        if (committed) throw new Error('WORKSPACE_ROOT_EDIT_ALREADY_COMMITTED');
        const { stat: rootStat } = verifyCurrent();
        committed = true;
        pendingCreate = undefined;
        // Create missing components one at a time under the verified parent.
        // Refuse an existing directory name (mkdir must succeed) or an
        // existing leaf (O_EXCL must succeed). No asynchronous yield here.
        // Node lacks atomic mkdir-and-open: the created directory's identity
        // is first observed by lstat, not returned by mkdir. Attachment is
        // rechecked, but post-mkdir substitution and last-check races remain.
        for (const directoryName of missingDirectories) {
          const { parentProcPath: parent } = verifyCurrent();
          const path = `${parent}/${directoryName}`;
          mkdirSync(path);
          markStarted();
          const expected = lstatSync(path, { bigint: true });
          openNestedDirectory(directoryName, parent, rootStat, expected);
          verifyCurrent();
        }
        const { parentProcPath: parent } = verifyCurrent();
        const fd = openSync(`${parent}/${name}`,
          constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY | constants.O_NONBLOCK, 0o666);
        try {
          markStarted();
          const stat = fstatSync(fd, { bigint: true });
          assertSingleLinkRegularLeaf(stat, rootStat, fd);
          editLeaf = { fd, name, stat };
        } catch (error) {
          closeSync(fd);
          throw error;
        }
        verifyCurrent();
        writeFileSync(fd, after, 'utf8');
        verifyCurrent();
      },
    };
  }

  function prepareRelativeLeafEdit(path: string, allowCreation = false) {
    if (editLeaf || pendingCreate) throw new Error('WORKSPACE_ROOT_EDIT_ALREADY_PREPARED');
    const { name, segments } = splitLeaf(path);
    clearDirectories();
    const { stat: rootStat, procPath: rootProcPath } = verifyCurrent();
    let fd: number;
    try {
      const parent = openNestedDirectories(segments, rootStat, rootProcPath);
      fd = openSync(`${parent}/${name}`, LINUX_O_PATH | constants.O_NOFOLLOW);
    } catch (error) {
      if (!allowCreation || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Successful opens remain held; absence is anchored at exactly the
      // next lexical component, not inferred from a pathname existence check.
      return prepareRelativeLeafCreation(segments.slice(directories.length), name);
    }
    let stat: BigIntStats;
    try {
      stat = fstatSync(fd, { bigint: true });
      assertSingleLinkRegularLeaf(stat, rootStat, fd);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    editLeaf = { fd, name, stat };
    verifyCurrent();
    // As with the previous pathname edit, no new input-size cap is imposed.
    // Use the verified regular inode, never a caller-controlled leaf path.
    const checkVersion = (current: BigIntStats): void => {
      if (fingerprint(current) !== fingerprint(stat)) {
        throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
      }
      assertSingleLinkRegularLeaf(current, rootStat);
      if (current.size !== stat.size || current.mtimeNs !== stat.mtimeNs || current.ctimeNs !== stat.ctimeNs) {
        throw new Error('WORKSPACE_ROOT_EDIT_CONTEXT_CHANGED');
      }
    };
    const readFd = openSync(verifiedProcFd(fd, stat), constants.O_RDONLY | constants.O_NONBLOCK);
    let before: string;
    let beforeIsUtf8: boolean;
    try {
      checkVersion(fstatSync(readFd, { bigint: true }));
      // Record validity from the same held read; a literal U+FFFD is valid text.
      const bytes = readFileSync(readFd);
      beforeIsUtf8 = isUtf8(bytes);
      before = bytes.toString('utf8');
      checkVersion(fstatSync(readFd, { bigint: true }));
    } finally {
      closeSync(readFd);
    }
    verifyCurrent();
    let committed = false;
    return {
      before,
      beforeIsUtf8,
      commit(after: string, markStarted: () => void): void {
        if (committed) throw new Error('WORKSPACE_ROOT_EDIT_ALREADY_COMMITTED');
        verifyCurrent();
        checkVersion(fstatSync(fd, { bigint: true }));
        // Do not truncate at open; verify inode, version and attachment again
        // before the first destructive operation on this exact descriptor.
        const writeFd = openSync(verifiedProcFd(fd, stat), constants.O_WRONLY | constants.O_NONBLOCK);
        try {
          verifyCurrent();
          checkVersion(fstatSync(writeFd, { bigint: true }));
          committed = true;
          markStarted();
          ftruncateSync(writeFd, 0);
          // Check the link count again before writing. A concurrent link can still race the syscall.
          verifyCurrent();
          writeFileSync(writeFd, after, 'utf8');
          verifyCurrent();
        } finally {
          closeSync(writeFd);
        }
      },
    };
  }

  function assertCopyUnprepared(): void {
    if (editLeaf || pendingCreate || copyPrepared) throw new Error('WORKSPACE_ROOT_EDIT_ALREADY_PREPARED');
  }

  function assertSingleLinkRegularLeaf(stat: BigIntStats, rootStat: BigIntStats, fdOrPath?: number | string): void {
    if (!stat.isFile() || !sameMountAsRoot(stat, rootStat, fdOrPath) || stat.nlink !== 1n) {
      throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
    }
  }

  // Open only lexical existing directory components. A pathname mkdir followed
  // by open cannot establish the identity of the just-created directory under
  // adversarial substitution; copy intentionally does not create ancestors.
  function pinCopyLeaf(path: string, allowAbsent: boolean, overwrite: boolean): { name: string; stat?: BigIntStats } {
    assertCopyUnprepared();
    const { name, segments } = splitLeaf(path);
    clearDirectories();
    const { stat: rootStat, procPath: rootProcPath } = verifyCurrent();
    const parent = openNestedDirectories(segments, rootStat, rootProcPath);
    let fd: number;
    try {
      fd = openSync(`${parent}/${name}`, LINUX_O_PATH | constants.O_NOFOLLOW);
    } catch (error) {
      if (!allowAbsent || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      pendingCreate = name;
      copyPrepared = true;
      verifyCurrent();
      return { name };
    }
    let stat: BigIntStats;
    try {
      if (!overwrite) throw new Error('WORKSPACE_ROOT_COPY_DESTINATION_EXISTS: Destination exists. Pass overwrite=true to replace.');
      stat = fstatSync(fd, { bigint: true });
      assertSingleLinkRegularLeaf(stat, rootStat, fd);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    editLeaf = { fd, name, stat };
    copyPrepared = true;
    copyLeafExpected = stat;
    verifyCurrent();
    return { name, stat };
  }

  function prepareRegularCopySource(path: string): WorkspaceRegularCopySource {
    const { stat } = pinCopyLeaf(path, false, true);
    const sourceStat = stat!;
    const sourceFd = editLeaf!.fd;
    const source: WorkspaceRegularCopySource = Object.freeze({ [COPY_SOURCE]: true as const });
    regularCopySources.set(source, {
      stat: sourceStat,
      canonicalRoot,
      workspaceFingerprint,
      withReader(run): void {
        verifyCurrent();
        const readFd = openSync(verifiedProcFd(sourceFd, sourceStat), constants.O_RDONLY | constants.O_NONBLOCK);
        try {
          const verifySource = () => {
            verifyCurrent();
            assertCopyVersion(fstatSync(readFd, { bigint: true }), sourceStat);
          };
          verifySource();
          run((buffer, count) => readSync(readFd, buffer, 0, count, null), verifySource);
          verifySource();
        } finally {
          closeSync(readFd);
        }
      },
    });
    return source;
  }

  function prepareRegularCopyDestination(path: string, overwrite: boolean): WorkspaceRegularCopyDestination {
    const { name, stat: destinationStat } = pinCopyLeaf(path, true, overwrite);
    let committed = false;
    return Object.freeze({
      commit(source: WorkspaceRegularCopySource, markStarted: () => void): void {
        if (committed) throw new Error('WORKSPACE_ROOT_EDIT_ALREADY_COMMITTED');
        const sourceState = regularCopySources.get(source);
        if (!sourceState) throw new Error('WORKSPACE_ROOT_COPY_SOURCE_INVALID');
        if (sourceState.canonicalRoot !== canonicalRoot || sourceState.workspaceFingerprint !== workspaceFingerprint) {
          throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
        }
        if (destinationStat && destinationStat.dev === sourceState.stat.dev && destinationStat.ino === sourceState.stat.ino) {
          throw new Error('WORKSPACE_ROOT_COPY_SAME_FILE');
        }
        verifyCurrent();
        // Open and verify the source for reading before any destination effect.
        sourceState.withReader((readChunk, verifySource) => {
          verifySource();
          const { stat: rootStat, parentProcPath } = verifyCurrent();
          if (!sameMountAsRoot(sourceState.stat, rootStat)) throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
          const dataFd = destinationStat
            ? openSync(verifiedProcFd(editLeaf!.fd, destinationStat), constants.O_WRONLY | constants.O_NONBLOCK)
            : openSync(`${parentProcPath}/${name}`, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY | constants.O_NONBLOCK,
              Number(sourceState.stat.mode & 0o600n));
          let retainDataFd = false;
          try {
            if (destinationStat) {
              // Opening the pinned existing inode must not truncate it.
              verifySource();
              verifyCurrent();
              assertCopyVersion(fstatSync(dataFd, { bigint: true }), destinationStat);
              committed = true;
              copyLeafExpected = undefined;
              markStarted();
              // Do not stream private source bytes into a destination whose
              // prior mode could grant broader access, including on a failed
              // partial copy. Expand to the source mode only after completion.
              const transferMode = sourceState.stat.mode & destinationStat.mode & 0o777n;
              fchmodSync(dataFd, Number(transferMode));
              verifySource();
              verifyCurrent();
              const narrowed = fstatSync(dataFd, { bigint: true });
              assertSingleLinkRegularLeaf(narrowed, rootStat, dataFd);
              if (fingerprint(narrowed) !== fingerprint(destinationStat) || narrowed.size !== destinationStat.size ||
                  narrowed.mtimeNs !== destinationStat.mtimeNs || (narrowed.mode & 0o7777n) !== transferMode) {
                throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
              }
              ftruncateSync(dataFd, 0);
            } else {
              // Successful O_EXCL creation is already a mutation, even if its
              // subsequent identity or attachment verification fails.
              committed = true;
              markStarted();
              pendingCreate = undefined;
              const stat = fstatSync(dataFd, { bigint: true });
              assertSingleLinkRegularLeaf(stat, rootStat, dataFd);
              editLeaf = { fd: dataFd, name, stat };
              retainDataFd = true;
              verifyCurrent();
              verifySource();
            }

            // Copy exactly the initially pinned size, not an unbounded stream
            // that a concurrent appender could keep alive. No file-size quota.
            const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
            let remaining = sourceState.stat.size;
            while (remaining > 0n) {
              const count = readChunk(buffer, Number(remaining < BigInt(buffer.length) ? remaining : BigInt(buffer.length)));
              if (count <= 0) throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
              let offset = 0;
              while (offset < count) {
                const written = writeSync(dataFd, buffer, offset, count - offset, null);
                if (written <= 0) throw new Error('WORKSPACE_ROOT_COPY_NO_PROGRESS');
                offset += written;
              }
              remaining -= BigInt(count);
            }
            verifySource();
            verifyCurrent();
            // Match ordinary copyFile permission semantics without propagating
            // setuid/setgid/sticky bits. Metadata mutation is descriptor-bound.
            fchmodSync(dataFd, Number(sourceState.stat.mode & 0o777n));
            const finalStat = fstatSync(dataFd, { bigint: true });
            if (finalStat.size !== sourceState.stat.size || (finalStat.mode & 0o7777n) !== (sourceState.stat.mode & 0o777n)) {
              throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
            }
            assertSingleLinkRegularLeaf(finalStat, rootStat, dataFd);
            copyLeafExpected = finalStat;
            verifySource();
            verifyCurrent();
          } finally {
            if (!retainDataFd) closeSync(dataFd);
          }
          // Do not roll back or unlink a partially written path: a different
          // entry can appear at that name. Caller reports uncertain outcome.
        });
      },
    });
  }

  async function copyDirectoryTree(
    sourcePath: string,
    destinationPath: string,
    validatePath: (path: string) => void,
    revalidate: () => Promise<void>,
    markStarted: () => void,
  ): Promise<boolean> {
    assertCopyUnprepared();
    clearDirectories();
    const sourceParts = splitLeaf(sourcePath);
    validatePath(sourcePath);
    const { stat: rootStat, procPath: rootProcPath } = verifyCurrent();

    type LocalDirectory = {
      fd: number;
      name: string;
      stat: BigIntStats;
      parent: LocalDirectory | null;
      procPath: string;
    };
    type LocalEntry = { fd: number; stat: BigIntStats };
    type TreeFrame = {
      directory: LocalDirectory;
      path: string;
      names: string[];
      index: number;
      closeOnPop: boolean;
    };
    const rootDirectory: LocalDirectory = {
      fd: activeFd!,
      name: '',
      stat: rootStat,
      parent: null,
      procPath: rootProcPath,
    };
    const ownedFds = new Set<number>();

    const own = (fd: number): number => {
      ownedFds.add(fd);
      return fd;
    };
    const closeOwned = (fd: number): void => {
      if (ownedFds.delete(fd)) closeSync(fd);
    };

    function verifyLocalDirectory(directory: LocalDirectory): void {
      const root = verifyCurrent();
      const chain: LocalDirectory[] = [];
      let current: LocalDirectory = directory;
      while (current.parent) {
        chain.push(current);
        current = current.parent;
      }
      let parentPath = root.procPath;
      for (const item of chain.reverse()) {
        let held: BigIntStats;
        let attached: BigIntStats;
        try {
          held = fstatSync(item.fd, { bigint: true });
          attached = lstatSync(parentPath + '/' + item.name, { bigint: true });
        } catch {
          throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
        }
        if (!held.isDirectory() || !attached.isDirectory() ||
            fingerprint(held) !== fingerprint(item.stat) ||
            fingerprint(attached) !== fingerprint(item.stat)) {
          throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
        }
        parentPath = verifiedProcFd(item.fd, item.stat);
      }
    }

    function openLocalEntry(parent: LocalDirectory, name: string): LocalEntry {
      if (!safeSegment(name)) throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
      verifyLocalDirectory(parent);
      const fd = own(openSync(parent.procPath + '/' + name, LINUX_O_PATH | constants.O_NOFOLLOW));
      try {
        const stat = fstatSync(fd, { bigint: true });
        const attached = lstatSync(parent.procPath + '/' + name, { bigint: true });
        if (fingerprint(attached) !== fingerprint(stat)) {
          throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
        }
        return { fd, stat };
      } catch (error) {
        closeOwned(fd);
        throw error;
      }
    }

    function asLocalDirectory(entry: LocalEntry, parent: LocalDirectory, name: string): LocalDirectory {
      if (!entry.stat.isDirectory() || entry.stat.dev !== rootStat.dev) {
        closeOwned(entry.fd);
        throw new Error('WORKSPACE_ROOT_UNSAFE_DIRECTORY');
      }
      const directory: LocalDirectory = {
        fd: entry.fd,
        name,
        stat: entry.stat,
        parent,
        procPath: verifiedProcFd(entry.fd, entry.stat),
      };
      verifyLocalDirectory(directory);
      return directory;
    }

    function openLocalDirectoryPath(segments: string[]): LocalDirectory {
      let parent = rootDirectory;
      for (const name of segments) {
        const entry = openLocalEntry(parent, name);
        parent = asLocalDirectory(entry, parent, name);
      }
      return parent;
    }

    function openCreatedDirectory(parent: LocalDirectory, name: string): LocalDirectory {
      const createdStat = lstatSync(parent.procPath + '/' + name, { bigint: true });
      const entry = openLocalEntry(parent, name);
      if (fingerprint(entry.stat) !== fingerprint(createdStat)) {
        closeOwned(entry.fd);
        throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
      }
      return asLocalDirectory(entry, parent, name);
    }

    function readDirectoryNames(directory: LocalDirectory): string[] {
      verifyLocalDirectory(directory);
      const names = readdirSync(directory.procPath).sort();
      verifyLocalDirectory(directory);
      return names;
    }

    function preflightDirectoryNames(directory: LocalDirectory): string[] {
      // The destination is owned by this process, even if the source is
      // readable via its group/other bits. Verify the final mode without
      // relying on a DAC override or temporarily broadening permissions.
      if ((directory.stat.mode & 0o400n) === 0n) {
        throw new Error('WORKSPACE_ROOT_COPY_DIRECTORY_MODE_UNVERIFIABLE');
      }
      const names = readDirectoryNames(directory);
      if (names.length && (directory.stat.mode & 0o100n) === 0n) {
        throw new Error('WORKSPACE_ROOT_COPY_DIRECTORY_MODE_UNVERIFIABLE');
      }
      return names;
    }

    function namesMatch(actual: string[], expected: string[]): boolean {
      return actual.length === expected.length && actual.every((name, index) => name === expected[index]);
    }

    function assertDirectoryVersion(current: BigIntStats, expected: BigIntStats): void {
      if (!current.isDirectory() || fingerprint(current) !== fingerprint(expected) ||
          current.size !== expected.size || current.mtimeNs !== expected.mtimeNs ||
          current.ctimeNs !== expected.ctimeNs || (current.mode & 0o7777n) !== (expected.mode & 0o7777n)) {
        throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
      }
    }

    function assertTreeFileVersion(current: BigIntStats, expected: BigIntStats): void {
      assertCopyVersion(current, expected);
      if ((current.mode & 0o7777n) !== (expected.mode & 0o7777n)) {
        throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
      }
    }

    function assertDestinationAbsent(parent: LocalDirectory, name: string): void {
      let exists = false;
      try {
        lstatSync(parent.procPath + '/' + name);
        exists = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (exists) throw new Error('WORKSPACE_ROOT_COPY_DESTINATION_EXISTS');
    }

    function verifyExpectedNames(
      directory: LocalDirectory,
      path: string,
      expectedEntries: Map<string, string[]>,
    ): string[] {
      const expected = expectedEntries.get(path);
      if (!expected) throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
      const actual = readDirectoryNames(directory);
      if (!namesMatch(actual, expected)) throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
      return expected;
    }

    function copyRegularTreeFile(
      entry: LocalEntry,
      sourceParent: LocalDirectory,
      destinationParent: LocalDirectory,
      name: string,
      expected: BigIntStats,
    ): BigIntStats {
      const sourcePathname = sourceParent.procPath + '/' + name;
      const destinationPathname = destinationParent.procPath + '/' + name;
      let readFd: number | undefined;
      let destinationFd: number | undefined;
      try {
        assertTreeFileVersion(entry.stat, expected);
        verifyLocalDirectory(sourceParent);
        assertTreeFileVersion(lstatSync(sourcePathname, { bigint: true }), expected);
        readFd = own(openSync(verifiedProcFd(entry.fd, expected), constants.O_RDONLY | constants.O_NONBLOCK));
        assertTreeFileVersion(fstatSync(readFd, { bigint: true }), expected);
        verifyLocalDirectory(destinationParent);
        destinationFd = own(openSync(
          destinationPathname,
          constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY | constants.O_NONBLOCK,
          Number(expected.mode & 0o600n),
        ));
        markStarted();
        const initialDestination = fstatSync(destinationFd, { bigint: true });
        assertSingleLinkRegularLeaf(initialDestination, rootStat, destinationFd);
        const destinationIdentity = fingerprint(initialDestination);

        const verifySource = (): void => {
          verifyLocalDirectory(sourceParent);
          assertTreeFileVersion(fstatSync(entry.fd, { bigint: true }), expected);
          assertTreeFileVersion(fstatSync(readFd!, { bigint: true }), expected);
          assertTreeFileVersion(lstatSync(sourcePathname, { bigint: true }), expected);
        };
        const verifyDestination = (): void => {
          verifyLocalDirectory(destinationParent);
          const held = fstatSync(destinationFd!, { bigint: true });
          const attached = lstatSync(destinationPathname, { bigint: true });
          if (!held.isFile() || !attached.isFile() ||
              fingerprint(held) !== destinationIdentity ||
              fingerprint(attached) !== destinationIdentity ||
              !sameMountAsRoot(held, rootStat, destinationFd!) || !sameMountAsRoot(attached, rootStat, destinationPathname) ||
              held.nlink !== 1n || attached.nlink !== 1n) {
            throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
          }
        };

        const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
        let remaining = expected.size;
        while (remaining > 0n) {
          verifySource();
          verifyDestination();
          const wanted = Number(remaining < BigInt(buffer.length) ? remaining : BigInt(buffer.length));
          const count = readSync(readFd, buffer, 0, wanted, null);
          if (count <= 0) throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
          let offset = 0;
          while (offset < count) {
            const written = writeSync(destinationFd, buffer, offset, count - offset, null);
            if (written <= 0) throw new Error('WORKSPACE_ROOT_COPY_NO_PROGRESS');
            offset += written;
          }
          remaining -= BigInt(count);
        }

        verifySource();
        verifyDestination();
        fchmodSync(destinationFd, Number(expected.mode & 0o777n));
        const finalStat = fstatSync(destinationFd, { bigint: true });
        if (!finalStat.isFile() || fingerprint(finalStat) !== destinationIdentity ||
            !sameMountAsRoot(finalStat, rootStat, destinationFd) || finalStat.nlink !== 1n ||
            finalStat.size !== expected.size ||
            (finalStat.mode & 0o777n) !== (expected.mode & 0o777n)) {
          throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
        }
        verifySource();
        verifyDestination();
        return finalStat;
      } finally {
        if (destinationFd !== undefined) closeOwned(destinationFd);
        if (readFd !== undefined) closeOwned(readFd);
        closeOwned(entry.fd);
      }
    }

    function verifyTree(
      root: LocalDirectory,
      rootPath: string,
      expectedManifest: Map<string, BigIntStats>,
      expectedEntries: Map<string, string[]>,
    ): void {
      const rootNames = verifyExpectedNames(root, rootPath, expectedEntries);
      const stack: Array<TreeFrame> = [{
        directory: root,
        path: rootPath,
        names: rootNames,
        index: 0,
        closeOnPop: false,
      }];
      while (stack.length > 0) {
        const frame = stack[stack.length - 1]!;
        if (frame.index >= frame.names.length) {
          const expected = expectedManifest.get(frame.path);
          if (!expected) throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
          assertDirectoryVersion(fstatSync(frame.directory.fd, { bigint: true }), expected);
          verifyLocalDirectory(frame.directory);
          if (frame.closeOnPop) closeOwned(frame.directory.fd);
          stack.pop();
          continue;
        }
        const name = frame.names[frame.index++]!;
        const childPath = frame.path + '/' + name;
        const expected = expectedManifest.get(childPath);
        if (!expected) throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
        const entry = openLocalEntry(frame.directory, name);
        if (expected.isDirectory()) {
          assertDirectoryVersion(entry.stat, expected);
          const child = asLocalDirectory(entry, frame.directory, name);
          const names = verifyExpectedNames(child, childPath, expectedEntries);
          stack.push({ directory: child, path: childPath, names, index: 0, closeOnPop: true });
        } else if (expected.isFile()) {
          assertTreeFileVersion(entry.stat, expected);
          closeOwned(entry.fd);
        } else {
          closeOwned(entry.fd);
          throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
        }
      }
    }

    function setDirectoryMode(directory: LocalDirectory, mode: bigint): BigIntStats {
      verifyLocalDirectory(directory);
      const fd = own(openSync(verifiedProcFd(directory.fd, directory.stat), constants.O_RDONLY | constants.O_DIRECTORY));
      try {
        const before = fstatSync(fd, { bigint: true });
        if (!before.isDirectory() || fingerprint(before) !== fingerprint(directory.stat)) {
          throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
        }
        fchmodSync(fd, Number(mode & 0o777n));
        const after = fstatSync(fd, { bigint: true });
        if (!after.isDirectory() || fingerprint(after) !== fingerprint(directory.stat) ||
            (after.mode & 0o777n) !== (mode & 0o777n)) {
          throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
        }
        verifyLocalDirectory(directory);
        return after;
      } finally {
        closeOwned(fd);
      }
    }

    function finalizeDestinationTree(
      root: LocalDirectory,
      destinationRootPath: string,
      sourceRootPath: string,
      destinationManifest: Map<string, BigIntStats>,
      destinationEntries: Map<string, string[]>,
      sourceManifest: Map<string, BigIntStats>,
    ): void {
      const rootNames = verifyExpectedNames(root, destinationRootPath, destinationEntries);
      const stack: Array<TreeFrame> = [{
        directory: root,
        path: destinationRootPath,
        names: rootNames,
        index: 0,
        closeOnPop: false,
      }];
      while (stack.length > 0) {
        const frame = stack[stack.length - 1]!;
        if (frame.index >= frame.names.length) {
          const expectedDestination = destinationManifest.get(frame.path);
          const sourcePathForMode = sourceRootPath + frame.path.slice(destinationRootPath.length);
          const expectedSource = sourceManifest.get(sourcePathForMode);
          if (!expectedDestination || !expectedSource) {
            throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
          }
          assertDirectoryVersion(fstatSync(frame.directory.fd, { bigint: true }), expectedDestination);
          verifyLocalDirectory(frame.directory);
          // chmod updates the directory version; pin the finalized one for delivery.
          destinationManifest.set(frame.path, setDirectoryMode(frame.directory, expectedSource.mode));
          if (frame.closeOnPop) closeOwned(frame.directory.fd);
          stack.pop();
          continue;
        }
        const name = frame.names[frame.index++]!;
        const childPath = frame.path + '/' + name;
        const expected = destinationManifest.get(childPath);
        if (!expected) throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
        const entry = openLocalEntry(frame.directory, name);
        if (expected.isDirectory()) {
          assertDirectoryVersion(entry.stat, expected);
          const child = asLocalDirectory(entry, frame.directory, name);
          const names = verifyExpectedNames(child, childPath, destinationEntries);
          stack.push({ directory: child, path: childPath, names, index: 0, closeOnPop: true });
        } else if (expected.isFile()) {
          assertTreeFileVersion(entry.stat, expected);
          closeOwned(entry.fd);
        } else {
          closeOwned(entry.fd);
          throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
        }
      }
    }

    let result: boolean | undefined;
    let operationError: unknown;
    let operationFailed = false;
    try {
      result = await (async () => {
      const sourceParent = openLocalDirectoryPath(sourceParts.segments);
      const sourceEntry = openLocalEntry(sourceParent, sourceParts.name);
      if (sourceEntry.stat.isFile()) {
        closeOwned(sourceEntry.fd);
        return false;
      }
      if (sourceEntry.stat.isSymbolicLink() || !sourceEntry.stat.isDirectory()) {
        closeOwned(sourceEntry.fd);
        throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
      }
      const sourceDirectory = asLocalDirectory(sourceEntry, sourceParent, sourceParts.name);

      validatePath(destinationPath);
      const destinationParts = splitLeaf(destinationPath);
      const sourceSegments = sourcePath.split('/');
      const destinationSegments = destinationPath.split('/');
      if (destinationSegments.length >= sourceSegments.length &&
          sourceSegments.every((segment, index) => segment === destinationSegments[index])) {
        throw new Error('WORKSPACE_ROOT_COPY_OVERLAP');
      }
      const destinationParent = openLocalDirectoryPath(destinationParts.segments);
      verifyLocalDirectory(sourceDirectory);
      verifyLocalDirectory(destinationParent);
      assertDestinationAbsent(destinationParent, destinationParts.name);

      const sourceManifest = new Map<string, BigIntStats>();
      const sourceEntries = new Map<string, string[]>();
      sourceManifest.set(sourcePath, sourceDirectory.stat);
      const initialNames = preflightDirectoryNames(sourceDirectory);
      sourceEntries.set(sourcePath, initialNames);
      const scanStack: Array<TreeFrame> = [{
        directory: sourceDirectory,
        path: sourcePath,
        names: initialNames,
        index: 0,
        closeOnPop: false,
      }];
      while (scanStack.length > 0) {
        const frame = scanStack[scanStack.length - 1]!;
        if (frame.index >= frame.names.length) {
          const expected = sourceManifest.get(frame.path);
          if (!expected) throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
          assertDirectoryVersion(fstatSync(frame.directory.fd, { bigint: true }), expected);
          verifyLocalDirectory(frame.directory);
          if (frame.closeOnPop) closeOwned(frame.directory.fd);
          scanStack.pop();
          continue;
        }
        const name = frame.names[frame.index++]!;
        if (!safeSegment(name)) throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
        const childSourcePath = frame.path + '/' + name;
        const childDestinationPath = destinationPath + childSourcePath.slice(sourcePath.length);
        validatePath(childSourcePath);
        validatePath(childDestinationPath);
        const entry = openLocalEntry(frame.directory, name);
        if (entry.stat.isDirectory()) {
          if (entry.stat.dev !== rootStat.dev) {
            closeOwned(entry.fd);
            throw new Error('WORKSPACE_ROOT_UNSAFE_DIRECTORY');
          }
          const child = asLocalDirectory(entry, frame.directory, name);
          sourceManifest.set(childSourcePath, entry.stat);
          const names = preflightDirectoryNames(child);
          sourceEntries.set(childSourcePath, names);
          scanStack.push({ directory: child, path: childSourcePath, names, index: 0, closeOnPop: true });
        } else if (entry.stat.isFile()) {
          try {
            assertSingleLinkRegularLeaf(entry.stat, rootStat, entry.fd);
          } catch (error) {
            closeOwned(entry.fd);
            throw error;
          }
          sourceManifest.set(childSourcePath, entry.stat);
          closeOwned(entry.fd);
        } else {
          closeOwned(entry.fd);
          throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
        }
      }

      // Keep the pinned roots across the live broker check. The scan itself
      // is not authorization to create the destination.
      await revalidate();
      verifyLocalDirectory(sourceDirectory);
      assertDirectoryVersion(fstatSync(sourceDirectory.fd, { bigint: true }), sourceDirectory.stat);
      verifyLocalDirectory(destinationParent);
      assertDestinationAbsent(destinationParent, destinationParts.name);
      copyPrepared = true;
      const destinationRootPath = destinationParent.procPath + '/' + destinationParts.name;
      mkdirSync(destinationRootPath, { mode: 0o700 });
      markStarted();
      const destinationRoot = openCreatedDirectory(destinationParent, destinationParts.name);

      const destinationManifest = new Map<string, BigIntStats>();
      const destinationEntries = new Map<string, string[]>();
      const copyRootNames = verifyExpectedNames(sourceDirectory, sourcePath, sourceEntries);
      const copyStack: Array<{
        source: LocalDirectory;
        destination: LocalDirectory;
        sourcePath: string;
        destinationPath: string;
        names: string[];
        index: number;
        closeSource: boolean;
        closeDestination: boolean;
      }> = [{
        source: sourceDirectory,
        destination: destinationRoot,
        sourcePath,
        destinationPath,
        names: copyRootNames,
        index: 0,
        closeSource: false,
        closeDestination: false,
      }];

      while (copyStack.length > 0) {
        const frame = copyStack[copyStack.length - 1]!;
        if (frame.index >= frame.names.length) {
          const expectedSource = sourceManifest.get(frame.sourcePath);
          if (!expectedSource) throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
          assertDirectoryVersion(fstatSync(frame.source.fd, { bigint: true }), expectedSource);
          verifyLocalDirectory(frame.source);
          verifyLocalDirectory(frame.destination);
          destinationManifest.set(frame.destinationPath, fstatSync(frame.destination.fd, { bigint: true }));
          destinationEntries.set(frame.destinationPath, frame.names);
          if (frame.closeSource) closeOwned(frame.source.fd);
          if (frame.closeDestination) closeOwned(frame.destination.fd);
          copyStack.pop();
          continue;
        }

        const name = frame.names[frame.index++]!;
        const childSourcePath = frame.sourcePath + '/' + name;
        const childDestinationPath = frame.destinationPath + '/' + name;
        validatePath(childSourcePath);
        validatePath(childDestinationPath);
        const expectedSource = sourceManifest.get(childSourcePath);
        if (!expectedSource) throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
        const sourceEntry = openLocalEntry(frame.source, name);

        if (expectedSource.isDirectory()) {
          assertDirectoryVersion(sourceEntry.stat, expectedSource);
          verifyLocalDirectory(frame.destination);
          mkdirSync(frame.destination.procPath + '/' + name, { mode: 0o700 });
          markStarted();
          const destinationChild = openCreatedDirectory(frame.destination, name);
          const sourceChild = asLocalDirectory(sourceEntry, frame.source, name);
          const names = verifyExpectedNames(sourceChild, childSourcePath, sourceEntries);
          copyStack.push({
            source: sourceChild,
            destination: destinationChild,
            sourcePath: childSourcePath,
            destinationPath: childDestinationPath,
            names,
            index: 0,
            closeSource: true,
            closeDestination: true,
          });
        } else if (expectedSource.isFile()) {
          assertTreeFileVersion(sourceEntry.stat, expectedSource);
          const finalStat = copyRegularTreeFile(sourceEntry, frame.source, frame.destination, name, expectedSource);
          destinationManifest.set(childDestinationPath, finalStat);
        } else {
          closeOwned(sourceEntry.fd);
          throw new Error('WORKSPACE_ROOT_COPY_CONTEXT_CHANGED');
        }
      }

      verifyTree(sourceDirectory, sourcePath, sourceManifest, sourceEntries);
      finalizeDestinationTree(
        destinationRoot,
        destinationPath,
        sourcePath,
        destinationManifest,
        destinationEntries,
        sourceManifest,
      );
      // Do not release the tree roots or trust a pre-await snapshot for delivery.
      await revalidate();
      verifyTree(sourceDirectory, sourcePath, sourceManifest, sourceEntries);
      verifyTree(destinationRoot, destinationPath, destinationManifest, destinationEntries);
      verifyCurrent();
      return true;
      })();
    } catch (error) {
      operationFailed = true;
      operationError = error;
    }
    let cleanupError: unknown;
    for (const fd of [...ownedFds].reverse()) {
      try { closeOwned(fd); } catch (error) { cleanupError ??= error; }
    }
    if (operationFailed) throw operationError;
    if (cleanupError !== undefined) throw cleanupError;
    return result ?? false;
  }

  function prepareRegularDelete(path: string): { commit(markStarted: () => void): void } {
    let name: string;
    try {
      ({ name } = pinCopyLeaf(path, false, true));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        verifyCurrent();
        throw new Error('File does not exist.');
      }
      throw error;
    }
    return Object.freeze({
      commit(markStarted: () => void): void {
        const { parentProcPath } = verifyCurrent();
        if (deleteCompleted) throw new Error('WORKSPACE_ROOT_DELETE_ALREADY_COMPLETED');
        // Linux unlink operates on a directory entry, not an inode FD.
        // Holding the parent avoids re-resolving ancestors, but the final
        // lstat-to-unlink interval is NOT an atomic namespace CAS.
        markStarted();
        unlinkSync(`${parentProcPath}/${name}`);
        deleteCompleted = true;
        copyLeafExpected = undefined;
        verifyCurrent();
      },
    });
  }

  return Object.freeze({
    readDirectLeaf,
    readRelativeLeaf(path: string): Buffer {
      if (editLeaf || pendingCreate) throw new Error('WORKSPACE_ROOT_EDIT_ALREADY_PREPARED');
      const { name, segments } = splitLeaf(path);
      if (segments.length === 0) return readDirectLeaf(name);
      clearDirectories();
      const { stat: rootStat, procPath: rootProcPath } = verifyCurrent();
      try {
        // Refuse a detached/replaced intermediate before reading any leaf data.
        const procPath = openNestedDirectories(segments, rootStat, rootProcPath);
        const bytes = readLeaf(procPath, rootStat, name);
        verifyCurrent();
        return bytes;
      } catch (error) {
        clearDirectories();
        throw error;
      }
    },
    prepareRelativeLeafEdit,
    prepareRegularCopySource(path: string) {
      return withoutCopyFdPaths(() => prepareRegularCopySource(path));
    },
    prepareRegularCopyDestination(path: string, overwrite: boolean) {
      const destination = withoutCopyFdPaths(() => prepareRegularCopyDestination(path, overwrite));
      return Object.freeze({ commit: (source: WorkspaceRegularCopySource, markStarted: () => void) => {
        withoutCopyFdPaths(() => destination.commit(source, markStarted));
      } });
    },
    copyDirectoryTree(sourcePath: string, destinationPath: string, validatePath: (path: string) => void, revalidate: () => Promise<void>, markStarted: () => void) {
      return copyDirectoryTree(sourcePath, destinationPath, validatePath, revalidate, markStarted).catch(rethrowWithoutCopyFdPaths);
    },
    prepareRegularDelete(path: string) {
      const deletion = withoutCopyFdPaths(() => prepareRegularDelete(path));
      return Object.freeze({ commit: (markStarted: () => void) => {
        withoutCopyFdPaths(() => deletion.commit(markStarted));
      } });
    },
    assertCurrent: () => { if (copyPrepared) withoutCopyFdPaths(verifyCurrent); else verifyCurrent(); },
    close,
  });
}
