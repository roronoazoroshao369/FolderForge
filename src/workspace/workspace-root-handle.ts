import {
  closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statfsSync, statSync, writeFileSync, writeSync, unlinkSync,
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
  prepareRelativeLeafEdit(path: string, allowCreation?: boolean): { before: string; commit(after: string, markStarted: () => void): void };
  /** Pin a regular source, including its version, through the final authority check. */
  prepareRegularCopySource(path: string): WorkspaceRegularCopySource;
  /** Pin an existing destination or an absent leaf beneath existing held directories. */
  prepareRegularCopyDestination(path: string, overwrite: boolean): WorkspaceRegularCopyDestination;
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

function withoutCopyFdPaths<T>(run: () => T): T {
  try { return run(); } catch (error) {
    // Native fs exceptions may embed our private /proc descriptor path.
    // Retain the diagnostic without leaking descriptor numbers.
    if (error instanceof Error && error.message.includes(`${PROC_FDS}/`)) {
      throw new Error(error.message.replace(/\/proc\/self\/fd\/\d+/g, '[held filesystem identity]'));
    }
    throw error;
  }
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
      if (stat.isDirectory() && stat.ino > 0n && stat.dev >= 0n && stat.birthtimeNs > 0n &&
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
      assertSingleLinkRegularLeaf(leafStat, rootStat);
      if (leafStat.size > BigInt(TEXT_LIMIT)) throw new Error('WORKSPACE_ROOT_FILE_TOO_LARGE');
      // The only followed link is an identity-verified procfs descriptor link,
      // never an untrusted workspace path. A later leaf rename cannot retarget it.
      const dataFd = openSync(verifiedProcFd(leafFd, leafStat), constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const dataStat = fstatSync(dataFd, { bigint: true });
        assertSingleLinkRegularLeaf(dataStat, rootStat);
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
        assertSingleLinkRegularLeaf(fstatSync(dataFd, { bigint: true }), rootStat);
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
          assertSingleLinkRegularLeaf(stat, rootStat);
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
      assertSingleLinkRegularLeaf(stat, rootStat);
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
    try {
      checkVersion(fstatSync(readFd, { bigint: true }));
      before = readFileSync(readFd, 'utf8');
      checkVersion(fstatSync(readFd, { bigint: true }));
    } finally {
      closeSync(readFd);
    }
    verifyCurrent();
    let committed = false;
    return {
      before,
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

  function assertSingleLinkRegularLeaf(stat: BigIntStats, rootStat: BigIntStats): void {
    if (!stat.isFile() || stat.dev !== rootStat.dev || stat.nlink !== 1n) throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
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
      assertSingleLinkRegularLeaf(stat, rootStat);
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
          if (sourceState.stat.dev !== rootStat.dev) throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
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
              assertSingleLinkRegularLeaf(narrowed, rootStat);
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
              assertSingleLinkRegularLeaf(stat, rootStat);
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
            assertSingleLinkRegularLeaf(finalStat, rootStat);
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
