import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import {
  lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync,
  symlinkSync, writeFileSync, readdirSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWorkspaceRootHandle, type WorkspaceRootHandle } from '../../src/workspace/workspace-root-handle.js';

const supportsBackend = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch);
const paths: string[] = [];
const handles: WorkspaceRootHandle[] = [];
afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of paths.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'ff-held-root-')));
  paths.push(parent);
  const canonicalRoot = join(parent, 'repo');
  mkdirSync(canonicalRoot);
  const stat = lstatSync(canonicalRoot, { bigint: true });
  // Independently construct the persisted trusted-host identity from actual stat.
  const grant = { canonicalRoot, workspaceFingerprint: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` };
  writeFileSync(join(canonicalRoot, 'safe.txt'), 'original data');
  const open = (assertCurrent: () => void = () => {}) => {
    const handle = openWorkspaceRootHandle(grant, assertCurrent);
    handles.push(handle);
    return handle;
  };
  function replace() {
    renameSync(canonicalRoot, join(parent, 'original'));
    mkdirSync(canonicalRoot);
    writeFileSync(join(canonicalRoot, 'safe.txt'), 'replacement data must never be delivered');
  }
  return { parent, canonicalRoot, grant, open, replace };
}

describe.skipIf(!supportsBackend)('held workspace root — genuine Linux direct leaf', () => {
  it('reads the authorized direct leaf and supports repeated calls without cardinality caps', () => {
    const h = fixture();
    const handle = h.open();
    for (let index = 0; index < 66; index++) {
      expect(handle.readDirectLeaf('safe.txt').toString()).toBe('original data');
    }
    handle.close();
    handle.close();
    expect(() => handle.readDirectLeaf('safe.txt')).toThrow('WORKSPACE_ROOT_HANDLE_CLOSED');
  });

  it.each(['size', 'mtimeNs', 'ctimeNs'] as const)('withholds a read when the held file’s %s changes during I/O', field => {
    const h = fixture();
    const content = Buffer.alloc(100_000, 'a');
    writeFileSync(join(h.canonicalRoot, 'safe.txt'), content);
    const handle = h.open();
    const descriptorsBefore = readdirSync('/proc/self/fd').length;
    const originalStat = fs.fstatSync;
    const reads = vi.spyOn(fs, 'readSync');
    let injected = false;
    const stats = vi.spyOn(fs, 'fstatSync').mockImplementation((fd, options) => {
      const stat = originalStat(fd, options);
      // Report one changed version field only on the data FD's post-EOF stat.
      if (!injected && stat.isFile() && options?.bigint &&
          reads.mock.calls.at(-1)?.[0] === fd && reads.mock.results.at(-1)?.value === 0) {
        injected = true;
        Object.defineProperty(stat, field, { value: Reflect.get(stat, field) + 1n });
      }
      return stat;
    });
    syncBuiltinESMExports();
    try {
      expect(() => handle.readDirectLeaf('safe.txt')).toThrow(/^WORKSPACE_ROOT_READ_CONTEXT_CHANGED$/);
      expect(injected).toBe(true);
    } finally {
      stats.mockRestore();
      reads.mockRestore();
      syncBuiltinESMExports();
    }
    expect(readdirSync('/proc/self/fd').length).toBe(descriptorsBefore);
    expect(handle.readDirectLeaf('safe.txt')).toEqual(content);
  });

  it('rejects a replacement directory at the original path before opening', () => {
    const h = fixture();
    h.replace();
    expect(() => h.open()).toThrow('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
  });

  it('denies a replaced canonical root even though the held descriptor still exists', () => {
    const h = fixture();
    const handle = h.open();
    h.replace();
    expect(() => handle.readDirectLeaf('safe.txt')).toThrow('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
  });

  it('rejects attachment drift during authorization recheck before delivering bytes', () => {
    const h = fixture();
    let calls = 0;
    const handle = h.open(() => {
      // A legitimate authority hook observes the on-disk revocation/change.
      // Replace at the post-read boundary, not before the first read check.
      if (++calls === 4) h.replace();
    });
    expect(() => handle.readDirectLeaf('safe.txt')).toThrow('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
    expect(lstatSync(join(h.canonicalRoot, 'safe.txt')).isFile()).toBe(true);
  });

  it('denies before and after reading when the caller reports authority revoked', () => {
    const h = fixture();
    let allowed = true;
    let reads = 0;
    const handle = h.open(() => {
      if (!allowed || ++reads === 4) throw new Error('GRANT_REVOKED');
    });
    expect(() => handle.readDirectLeaf('safe.txt')).toThrow('GRANT_REVOKED');
    allowed = false;
    expect(() => handle.readDirectLeaf('safe.txt')).toThrow('GRANT_REVOKED');
  });

  it('rejects canonical root aliases instead of treating the realpath as a new attachment', () => {
    const h = fixture();
    const alias = join(h.parent, 'alias');
    symlinkSync(h.canonicalRoot, alias, 'dir');
    expect(() => openWorkspaceRootHandle({ ...h.grant, canonicalRoot: alias }, () => {}))
      .toThrow('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
  });

  it('rejects symlinks, dangling links, directories and FIFOs without blocking', () => {
    const h = fixture();
    const external = join(h.parent, 'outside.txt');
    writeFileSync(external, 'outside sentinel');
    symlinkSync(external, join(h.canonicalRoot, 'link'));
    symlinkSync(join(h.parent, 'missing'), join(h.canonicalRoot, 'dangling'));
    mkdirSync(join(h.canonicalRoot, 'nested'));
    execFileSync('mkfifo', [join(h.canonicalRoot, 'pipe')]);
    const handle = h.open();
    for (const name of ['link', 'dangling', 'nested', 'pipe']) {
      expect(() => handle.readDirectLeaf(name)).toThrow('WORKSPACE_ROOT_UNSAFE_LEAF');
    }
  });

  it('reads the held regular inode if its leaf name is swapped after identity-open', () => {
    const h = fixture();
    const external = join(h.parent, 'outside.txt');
    writeFileSync(external, 'outside sentinel');
    const leaf = join(h.canonicalRoot, 'safe.txt');
    const handle = h.open();
    const originalOpen = fs.openSync;
    let replaced = false;
    // Preserve actual Linux syscalls; inject only the competing rename at the
    // precise boundary after the leaf descriptor has been obtained.
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      const fd = originalOpen(path, flags, mode);
      if (!replaced && typeof path === 'string' && path.endsWith('/safe.txt')) {
        replaced = true;
        renameSync(leaf, join(h.canonicalRoot, 'moved.txt'));
        symlinkSync(external, leaf);
      }
      return fd;
    });
    syncBuiltinESMExports();
    try {
      expect(handle.readDirectLeaf('safe.txt').toString()).toBe('original data');
      expect(replaced).toBe(true);
      expect(lstatSync(leaf).isSymbolicLink()).toBe(true);
      expect(() => handle.readDirectLeaf('safe.txt')).toThrow('WORKSPACE_ROOT_UNSAFE_LEAF');
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('rejects nested, traversal, absolute, alternate-separator and NUL paths', () => {
    const h = fixture();
    const handle = h.open();
    for (const name of ['', '.', '..', '../outside', 'nested/file', 'nested\\file', '/etc/passwd', 'name\u0000suffix']) {
      expect(() => handle.readDirectLeaf(name)).toThrow('WORKSPACE_ROOT_UNSAFE_LEAF');
    }
  });

  it('holds a finite per-response byte bound, not a number-of-reads quota', () => {
    const h = fixture();
    writeFileSync(join(h.canonicalRoot, 'large'), Buffer.alloc(2_000_001));
    writeFileSync(join(h.canonicalRoot, 'limit'), Buffer.alloc(2_000_000, 'a'));
    const handle = h.open();
    expect(() => handle.readDirectLeaf('large')).toThrow('WORKSPACE_ROOT_FILE_TOO_LARGE');
    expect(handle.readDirectLeaf('limit').length).toBe(2_000_000);
  });

  it('closes every temporary leaf descriptor and the root descriptor on explicit cleanup and failed open', () => {
    const h = fixture();
    const descriptors = () => readdirSync('/proc/self/fd').length;
    const before = descriptors();
    for (let i = 0; i < 10; i++) {
      const handle = h.open();
      expect(handle.readDirectLeaf('safe.txt').toString()).toBe('original data');
      expect(() => handle.readDirectLeaf('missing')).toThrow();
      handle.close();
    }
    const after = descriptors();
    expect(after).toBe(before);
    // Failure after allocating root descriptor must not leak it.
    for (let i = 0; i < 10; i++) {
      let checks = 0;
      expect(() => h.open(() => { if (++checks === 2) throw new Error('GRANT_REVOKED'); })).toThrow('GRANT_REVOKED');
    }
    expect(descriptors()).toBe(before);
  });
});

describe.skipIf(!supportsBackend)('held workspace root — lexical nested leaf', () => {
  it('releases every held directory on next read, failure and close without limiting repeat reads', () => {
    const h = fixture();
    mkdirSync(join(h.canonicalRoot, 'a', 'b'), { recursive: true });
    writeFileSync(join(h.canonicalRoot, 'a', 'b', 'file'), 'nested data');
    const descriptors = () => readdirSync('/proc/self/fd').length;
    const before = descriptors();
    const handle = h.open();
    for (let i = 0; i < 66; i++) {
      expect(handle.readRelativeLeaf('a/b/file').toString()).toBe('nested data');
      handle.assertCurrent();
      expect(descriptors()).toBe(before + 3); // root and two attached directory identities
    }
    expect(() => handle.readRelativeLeaf('a/b/missing')).toThrow();
    expect(descriptors()).toBe(before + 1);
    expect(handle.readRelativeLeaf('a/b/file').toString()).toBe('nested data');
    expect(handle.readDirectLeaf('safe.txt').toString()).toBe('original data');
    expect(descriptors()).toBe(before + 1);
    handle.close();
    expect(descriptors()).toBe(before);
  });

  it('attempts every held directory and root close even if one close reports failure', () => {
    const h = fixture();
    mkdirSync(join(h.canonicalRoot, 'a', 'b'), { recursive: true });
    writeFileSync(join(h.canonicalRoot, 'a', 'b', 'file'), 'nested data');
    const handle = h.open();
    expect(handle.readRelativeLeaf('a/b/file').toString()).toBe('nested data');
    const originalClose = fs.closeSync;
    let calls = 0;
    const spy = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
      originalClose(fd);
      if (++calls === 1) throw new Error('injected close failure');
    });
    syncBuiltinESMExports();
    try {
      expect(() => handle.close()).toThrow('injected close failure');
      expect(calls).toBe(3); // two directory descriptors and root
      expect(() => handle.assertCurrent()).toThrow('WORKSPACE_ROOT_HANDLE_CLOSED');
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('rejects absolute, unsafe lexical segments, non-directory intermediates and nonregular leaves', () => {
    const h = fixture();
    mkdirSync(join(h.canonicalRoot, 'nested'));
    execFileSync('mkfifo', [join(h.canonicalRoot, 'nested', 'fifo')]);
    const handle = h.open();
    for (const path of ['', '/nested/file', './nested/file', 'nested//file', 'nested/../safe.txt',
      'nested/file/', 'nested/file\\name', 'nested/file\u0000suffix']) {
      expect(() => handle.readRelativeLeaf(path)).toThrow('WORKSPACE_ROOT_UNSAFE_LEAF');
    }
    expect(() => handle.readRelativeLeaf('safe.txt/file')).toThrow('WORKSPACE_ROOT_UNSAFE_DIRECTORY');
    expect(() => handle.readRelativeLeaf('nested/fifo')).toThrow('WORKSPACE_ROOT_UNSAFE_LEAF');
  });

  it('revalidates the complete nested chain against the root after reading', () => {
    const h = fixture();
    mkdirSync(join(h.canonicalRoot, 'nested'));
    writeFileSync(join(h.canonicalRoot, 'nested', 'file'), 'nested data');
    const handle = h.open();
    expect(handle.readRelativeLeaf('nested/file').toString()).toBe('nested data');
    renameSync(join(h.canonicalRoot, 'nested'), join(h.parent, 'moved'));
    mkdirSync(join(h.canonicalRoot, 'nested'));
    writeFileSync(join(h.canonicalRoot, 'nested', 'file'), 'replacement data');
    expect(() => handle.assertCurrent()).toThrow('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
  });
});

it.skipIf(supportsBackend)('fails closed explicitly when the proven Linux backend is unavailable', () => {
  const h = fixture();
  expect(() => h.open()).toThrow('WORKSPACE_ROOT_FD_UNAVAILABLE');
});
