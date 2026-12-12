import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentPrincipalFromCredential, withExecutionContext } from '../../src/core/principal.js';
import type { ToolCallControl } from '../../src/core/types.js';
import { Container } from '../../src/runtime/container.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { buildRegistry } from '../../src/tools/index.js';
import * as workspaceHandles from '../../src/workspace/workspace-root-handle.js';

const supportsBackend = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch);
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(mode: 'dev' | 'danger' = 'dev') {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'ff-managed-fd-file-read-')));
  roots.push(parent);
  const root = join(parent, 'project');
  mkdirSync(root);
  mkdirSync(join(root, 'nested'));
  writeFileSync(join(root, 'safe.txt'), 'authoritative sentinel\nsecond line');
  writeFileSync(join(root, 'secret.txt'), 'password=fixture-secret-value');
  writeFileSync(join(root, 'nested', 'safe.txt'), 'nested content');
  mkdirSync(join(root, 'nested', 'deep'));
  writeFileSync(join(root, 'nested', 'deep', 'safe.txt'), 'deep content');
  writeFileSync(join(root, 'nested', '.env'), 'nested denied sentinel');
  writeFileSync(join(root, '.env'), 'denied sentinel');
  writeFileSync(join(root, 'binary'), Buffer.from([0, 255]));
  const stat = lstatSync(root, { bigint: true });
  const grant = Object.freeze({
    canonicalRoot: root,
    workspaceFingerprint: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
  });
  const config = defaultConfig(root);
  config.policy.defaultMode = mode;
  const container = new Container(config);
  const registry = buildRegistry(container);
  const principal = withExecutionContext(agentPrincipalFromCredential('fixture'), root, 'managed-session');
  const read = (path: string, workspaceAttachment: NonNullable<ToolCallControl['workspaceAttachment']> = async () => grant,
    args: Record<string, unknown> = {}) =>
    registry.callAgent('file_read', { path, ...args }, { principal, workspaceAttachment });
  const readMany = (paths: string[], workspaceAttachment: NonNullable<ToolCallControl['workspaceAttachment']> = async () => grant,
    args: Record<string, unknown> = {}) =>
    registry.callAgent('file_read_many', { paths, ...args }, { principal, workspaceAttachment });
  const edit = (path: string, oldText: string, newText: string,
    workspaceAttachment: NonNullable<ToolCallControl['workspaceAttachment']> = async () => grant) =>
    registry.callAgent('file_edit_block', { path, oldText, newText }, { principal, workspaceAttachment });
  const patch = (path: string, oldText: string, newText: string,
    workspaceAttachment: NonNullable<ToolCallControl['workspaceAttachment']> = async () => grant) =>
    registry.callAgent('file_patch', { path, oldText, newText }, { principal, workspaceAttachment });
  const replace = () => {
    renameSync(root, join(parent, 'previous'));
    mkdirSync(root);
    writeFileSync(join(root, 'safe.txt'), 'replacement sentinel must never be delivered');
  };
  return { parent, root, grant, registry, principal, read, readMany, edit, patch, replace };
}

describe.skipIf(!supportsBackend)('managed file_edit_block via held root and leaf descriptors', () => {
  it('refuses empty edit context without splitting a Unicode character', async () => {
    const h = fixture();
    const path = 'nested/safe.txt';
    const before = Buffer.from('🙂');
    writeFileSync(join(h.root, path), before);
    const result = await h.edit(path, '', '_');

    expect(fs.readFileSync(join(h.root, path))).toEqual(before);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/oldText.*non-empty/i);
    expect(result.diff).toBeUndefined();
  });

  it('edits an existing lexical nested regular file, revalidates before mutation and closes every FD', async () => {
    const h = fixture();
    const before = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await h.edit('nested/deep/safe.txt', 'deep content', 'short', async () => {
      if (++checks === 2) expect(fs.readFileSync(join(h.root, 'nested/deep/safe.txt'), 'utf8')).toBe('deep content');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: true, data: { replaced: 1 }, diff: expect.stringContaining('+ short') });
    expect(fs.readFileSync(join(h.root, 'nested/deep/safe.txt'), 'utf8')).toBe('short');
    expect(checks).toBe(3);
    expect(fs.readdirSync('/proc/self/fd').length).toBe(before);
  });

  it('refuses managed leaf and intermediate aliases but preserves local alias editing', async () => {
    const h = fixture();
    symlinkSync(join(h.root, 'safe.txt'), join(h.root, 'alias'));
    symlinkSync(join(h.root, 'nested'), join(h.root, 'nested-alias'), 'dir');
    expect(await h.edit('alias', 'authoritative sentinel', 'wrong')).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF') });
    expect(await h.edit('nested-alias/safe.txt', 'nested content', 'wrong')).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_DIRECTORY') });
    expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('authoritative sentinel\nsecond line');
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('nested content');
    expect(await h.registry.call('file_edit_block', { path: 'alias', oldText: 'authoritative sentinel', newText: 'local' })).toMatchObject({ ok: true });
    expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('local\nsecond line');
  });

  it('refuses a root swapped during initial authorization before changing either workspace', async () => {
    const h = fixture();
    const result = await h.edit('safe.txt', 'authoritative sentinel', 'wrong', async () => { h.replace(); return h.grant; });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
    expect(fs.readFileSync(join(h.parent, 'previous/safe.txt'), 'utf8')).toBe('authoritative sentinel\nsecond line');
    expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('replacement sentinel must never be delivered');
  });

  it('does not mutate when authorization is revoked after reading but before commit', async () => {
    const h = fixture();
    const before = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await h.edit('nested/safe.txt', 'nested content', 'wrong', async () => {
      if (++checks === 2) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_BINDING_STALE') });
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('nested content');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(before);
  });

  it('does not mutate a detached directory or its replacement after the pre-commit broker await', async () => {
    const h = fixture();
    const before = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await h.edit('nested/safe.txt', 'nested content', 'wrong', async () => {
      if (++checks === 2) {
        renameSync(join(h.root, 'nested'), join(h.parent, 'moved'));
        mkdirSync(join(h.root, 'nested'));
        writeFileSync(join(h.root, 'nested/safe.txt'), 'nested content');
      }
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('nested content');
    expect(fs.readFileSync(join(h.parent, 'moved/safe.txt'), 'utf8')).toBe('nested content');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(before);
  });

  it('does not mutate a replaced leaf even when replacement has identical edit context', async () => {
    const h = fixture();
    let checks = 0;
    const result = await h.edit('nested/safe.txt', 'nested content', 'wrong', async () => {
      if (++checks === 2) {
        renameSync(join(h.root, 'nested/safe.txt'), join(h.parent, 'moved.txt'));
        writeFileSync(join(h.root, 'nested/safe.txt'), 'nested content');
      }
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('nested content');
    expect(fs.readFileSync(join(h.parent, 'moved.txt'), 'utf8')).toBe('nested content');
  });

  it('refuses changed edit context in the same leaf during pre-commit authorization', async () => {
    const h = fixture();
    let checks = 0;
    const result = await h.edit('nested/safe.txt', 'nested content', 'wrong', async () => {
      if (++checks === 2) writeFileSync(join(h.root, 'nested/safe.txt'), 'concurrent content from another writer');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_EDIT_CONTEXT_CHANGED') });
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('concurrent content from another writer');
  });

  it('withholds the diff and reports uncertainty instead of replaying when revoked after mutation', async () => {
    const h = fixture();
    const before = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await h.edit('nested/safe.txt', 'nested content', 'new', async () => {
      if (++checks === 3) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Do not retry automatically'), execution: 'outcome_uncertain' });
    expect(result.diff).toBeUndefined();
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('new');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(before);
  });

  it('reports uncertainty and withholds the planned diff after a partial descriptor write', async () => {
    const h = fixture();
    const before = fs.readdirSync('/proc/self/fd').length;
    const originalWrite = fs.writeFileSync;
    let injected = false;
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((path, data, options) => {
      if (!injected && typeof path === 'number') {
        injected = true;
        originalWrite(path, 'partial', 'utf8');
        throw new Error('synthetic write failure after partial I/O');
      }
      return originalWrite(path, data, options);
    });
    syncBuiltinESMExports();
    try {
      const result = await h.edit('safe.txt', 'authoritative sentinel', 'new');
      expect(injected).toBe(true);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Do not retry automatically'), execution: 'outcome_uncertain' });
      expect(result.diff).toBeUndefined();
      expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('partial');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(before);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('checks the attachment again after opening the writable inode, before truncating', async () => {
    const h = fixture();
    const originalOpen = fs.openSync;
    const before = fs.readdirSync('/proc/self/fd').length;
    let swapped = false;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      const fd = originalOpen(path, flags, mode);
      if (!swapped && typeof path === 'string' && /^\/proc\/self\/fd\/\d+$/.test(path) &&
          flags === (fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)) {
        swapped = true;
        renameSync(join(h.root, 'safe.txt'), join(h.parent, 'moved.txt'));
        writeFileSync(join(h.root, 'safe.txt'), 'new inode sentinel');
      }
      return fd;
    });
    syncBuiltinESMExports();
    try {
      const result = await h.edit('safe.txt', 'authoritative sentinel', 'wrong');
      expect(swapped).toBe(true);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
      expect(fs.readFileSync(join(h.parent, 'moved.txt'), 'utf8')).toBe('authoritative sentinel\nsecond line');
      expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('new inode sentinel');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(before);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('preserves hard path denials and no-match edit diagnostics without mutating', async () => {
    const h = fixture();
    symlinkSync(join(h.root, '.env'), join(h.root, 'not-env'));
    for (const path of ['.env', 'not-env']) {
      const result = await h.edit(path, 'denied sentinel', 'wrong');
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('denied by policy') });
      expect(result.diff).toBeUndefined();
    }
    expect(await h.edit(join(h.root, 'safe.txt'), 'missing text', 'wrong')).toMatchObject({ ok: false, data: { reason: 'context_not_found' } });
    expect(fs.readFileSync(join(h.root, '.env'), 'utf8')).toBe('denied sentinel');
    expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('authoritative sentinel\nsecond line');
  });

  it('edits an absolute regular path larger than the read payload bound without an artificial size limit', async () => {
    const h = fixture();
    const file = join(h.root, 'large.txt');
    const payload = 'a'.repeat(2_000_001);
    writeFileSync(file, `${payload}\nold`);
    expect((await h.edit(file, 'old', 'new')).ok).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(`${payload}\nnew`);
  });
});

describe.skipIf(!supportsBackend)('managed contextual file_patch via held descriptors', () => {
  it('patches only the first occurrence and revalidates before and after writing', async () => {
    const h = fixture();
    const file = join(h.root, 'nested/deep/safe.txt');
    writeFileSync(file, 'first line\nrepeated\nrepeated\n');
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await h.patch(file, 'repeated', 'changed', async () => {
      ++checks;
      if (checks === 2) expect(fs.readFileSync(file, 'utf8')).toBe('first line\nrepeated\nrepeated\n');
      if (checks === 3) expect(fs.readFileSync(file, 'utf8')).toBe('first line\nchanged\nrepeated\n');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: true, data: { patched: true }, diff: expect.stringContaining('+ changed') });
    expect(fs.readFileSync(file, 'utf8')).toBe('first line\nchanged\nrepeated\n');
    expect(checks).toBe(3);
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('rejects managed lexical leaf and intermediate aliases without changing their targets', async () => {
    const h = fixture();
    symlinkSync(join(h.root, 'safe.txt'), join(h.root, 'alias'));
    symlinkSync(join(h.root, 'nested'), join(h.root, 'nested-alias'), 'dir');
    expect(await h.patch('alias', 'authoritative sentinel', 'wrong')).toMatchObject({
      ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF'),
    });
    expect(await h.patch('nested-alias/safe.txt', 'nested content', 'wrong')).toMatchObject({
      ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_DIRECTORY'),
    });
    expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('authoritative sentinel\nsecond line');
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('nested content');
    expect(await h.registry.call('file_patch', { path: 'alias', oldText: 'authoritative sentinel', newText: 'local' }))
      .toMatchObject({ ok: true, data: { patched: true } });
    expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('local\nsecond line');
  });

  it('refuses a replaced directory or leaf even when there is identical context in the replacement', async () => {
    for (const swap of ['directory', 'leaf'] as const) {
      const h = fixture();
      const file = join(h.root, 'nested/safe.txt');
      const moved = join(h.parent, 'moved');
      const movedFile = swap === 'directory' ? join(moved, 'safe.txt') : moved;
      const fdCount = fs.readdirSync('/proc/self/fd').length;
      let checks = 0;
      const result = await h.patch('nested/safe.txt', 'nested content', 'wrong', async () => {
        if (++checks === 2) {
          renameSync(swap === 'directory' ? join(h.root, 'nested') : file, moved);
          if (swap === 'directory') mkdirSync(join(h.root, 'nested'));
          writeFileSync(file, 'nested content');
        }
        return h.grant;
      });
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
      expect(result.diff).toBeUndefined();
      expect(fs.readFileSync(file, 'utf8')).toBe('nested content');
      expect(fs.readFileSync(movedFile, 'utf8')).toBe('nested content');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
    }
  });

  it('does not overwrite a concurrent modification of the same inode', async () => {
    const h = fixture();
    const file = join(h.root, 'nested/safe.txt');
    let checks = 0;
    const result = await h.patch('nested/safe.txt', 'nested content', 'wrong', async () => {
      if (++checks === 2) writeFileSync(file, 'new conflicting content');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_EDIT_CONTEXT_CHANGED') });
    expect(fs.readFileSync(file, 'utf8')).toBe('new conflicting content');
  });

  it('does not write when authority is revoked at the pre-mutation broker check', async () => {
    const h = fixture();
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await h.patch('nested/safe.txt', 'nested content', 'wrong', async () => {
      if (++checks === 2) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_BINDING_STALE') });
    expect(result.diff).toBeUndefined();
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('nested content');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('does not claim success or reveal the diff when authority is revoked after writing', async () => {
    const h = fixture();
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await h.patch('nested/safe.txt', 'nested content', 'new', async () => {
      if (++checks === 3) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Do not retry automatically'), execution: 'outcome_uncertain' });
    expect(result.diff).toBeUndefined();
    expect(result.data).toBeUndefined();
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('new');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('withholds context diagnostics if live authority is lost after reading', async () => {
    const h = fixture();
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await h.patch('safe.txt', 'not found', 'wrong', async () => {
      if (++checks === 2) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_BINDING_STALE') });
    expect(result.data).toBeUndefined();
    expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('authoritative sentinel\nsecond line');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('preserves hard path denials and existing no-match and missing-context diagnostics', async () => {
    const h = fixture();
    symlinkSync(join(h.root, '.env'), join(h.root, 'not-env'));
    for (const path of ['.env', 'not-env']) {
      const result = await h.patch(path, 'denied sentinel', 'wrong');
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('denied by policy') });
      expect(result.diff).toBeUndefined();
    }
    expect(await h.patch('safe.txt', 'authoritative  sentinel', 'wrong')).toMatchObject({
      ok: false, data: { reason: 'context_not_found', diagnostic: { whitespaceNormalizedMatch: true } },
    });
    for (const path of ['uncreated.txt', 'uncreated/leaf.txt']) {
      expect(await h.patch(path, 'required context', 'wrong')).toMatchObject({
        ok: false, data: { reason: 'context_not_found' },
      });
      expect(fs.existsSync(join(h.root, path))).toBe(false);
    }
    expect(fs.existsSync(join(h.root, 'uncreated'))).toBe(false);
    expect(fs.readFileSync(join(h.root, '.env'), 'utf8')).toBe('denied sentinel');
    expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('authoritative sentinel\nsecond line');
  });
});

describe.skipIf(!supportsBackend)('managed file_write and contextless file_patch via held descriptors', () => {
  const calls = ['file_write', 'file_patch'] as const;
  function upsert(h: ReturnType<typeof fixture>, tool: typeof calls[number], path: string, content: string,
    workspaceAttachment: NonNullable<ToolCallControl['workspaceAttachment']> = async () => h.grant) {
    return h.registry.callAgent(tool, tool === 'file_write' ? { path, content } : { path, newText: content },
      { principal: h.principal, workspaceAttachment });
  }

  for (const tool of calls) {
    it(`${tool}: preserves overwrite, exclusive leaf creation, nested auto-creation, result data and FD cleanup`, async () => {
      const h = fixture();
      const fdCount = fs.readdirSync('/proc/self/fd').length;
      for (const path of ['nested/safe.txt', 'nested/new.txt', 'nested/new/deep/file.txt']) {
        const absolute = join(h.root, path);
        const old = fs.existsSync(absolute) ? fs.readFileSync(absolute, 'utf8') : undefined;
        let checks = 0;
        const result = await upsert(h, tool, absolute, 'fresh content', async () => {
          if (++checks === 2) {
            expect(fs.existsSync(absolute)).toBe(old !== undefined);
            if (old !== undefined) expect(fs.readFileSync(absolute, 'utf8')).toBe(old);
          }
          if (checks === 3) expect(fs.readFileSync(absolute, 'utf8')).toBe('fresh content');
          return h.grant;
        });
        expect(result).toMatchObject({ ok: true, data: tool === 'file_write' ? { written: true } : { patched: true },
          diff: expect.stringContaining('+ fresh content') });
        expect(checks).toBe(3);
        expect(fs.readFileSync(absolute, 'utf8')).toBe('fresh content');
        expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
      }
    });

    it(`${tool}: refuses managed leaf or intermediate aliases and preserves unmanaged overwrite`, async () => {
      const h = fixture();
      symlinkSync(join(h.root, 'safe.txt'), join(h.root, 'alias'));
      symlinkSync(join(h.root, 'nested'), join(h.root, 'nested-alias'), 'dir');
      expect(await upsert(h, tool, 'alias', 'wrong')).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF') });
      expect(await upsert(h, tool, 'nested-alias/new.txt', 'wrong')).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_DIRECTORY') });
      expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('authoritative sentinel\nsecond line');
      expect(fs.existsSync(join(h.root, 'nested/new.txt'))).toBe(false);
      const local = await h.registry.call(tool, tool === 'file_write' ? { path: 'alias', content: 'local' } : { path: 'alias', newText: 'local', oldText: '' });
      expect(local.ok).toBe(true);
      expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('local');
    });

    it(`${tool}: fails closed if authority is revoked or an existing parent is swapped before mutation`, async () => {
      const h = fixture();
      const fdCount = fs.readdirSync('/proc/self/fd').length;
      let checks = 0;
      expect(await upsert(h, tool, 'nested/missing/deep/file.txt', 'wrong', async () => {
        if (++checks === 2) throw new Error('WORKSPACE_BINDING_STALE');
        return h.grant;
      })).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_BINDING_STALE') });
      expect(fs.existsSync(join(h.root, 'nested/missing'))).toBe(false);
      checks = 0;
      expect(await upsert(h, tool, 'nested/missing/deep/file.txt', 'wrong', async () => {
        if (++checks === 2) {
          renameSync(join(h.root, 'nested'), join(h.parent, 'moved'));
          mkdirSync(join(h.root, 'nested'));
        }
        return h.grant;
      })).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
      expect(fs.existsSync(join(h.root, 'nested/missing'))).toBe(false);
      expect(fs.existsSync(join(h.parent, 'moved/missing'))).toBe(false);
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
    });

    it(`${tool}: never overwrites an inode or parent that appears after preparing a missing destination`, async () => {
      const h = fixture();
      const fdCount = fs.readdirSync('/proc/self/fd').length;
      for (const path of ['nested/new.txt', 'nested/newdir/new.txt']) {
        const absolute = join(h.root, path);
        let checks = 0;
        const result = await upsert(h, tool, path, 'wrong', async () => {
          if (++checks === 2) {
            if (path.includes('newdir')) mkdirSync(join(h.root, 'nested/newdir'));
            writeFileSync(absolute, 'concurrent sentinel');
          }
          return h.grant;
        });
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_EDIT_CONTEXT_CHANGED') });
        expect(result.diff).toBeUndefined();
        expect(fs.readFileSync(absolute, 'utf8')).toBe('concurrent sentinel');
        expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
      }
    });

    it(`${tool}: refuses an independently modified existing inode and withholds post-creation diff if revoked`, async () => {
      const h = fixture();
      const fdCount = fs.readdirSync('/proc/self/fd').length;
      let checks = 0;
      expect(await upsert(h, tool, 'safe.txt', 'wrong', async () => {
        if (++checks === 2) writeFileSync(join(h.root, 'safe.txt'), 'concurrent sentinel');
        return h.grant;
      })).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_EDIT_CONTEXT_CHANGED') });
      expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('concurrent sentinel');
      checks = 0;
      const result = await upsert(h, tool, 'nested/new/created.txt', 'new', async () => {
        if (++checks === 3) throw new Error('WORKSPACE_BINDING_STALE');
        return h.grant;
      });
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Do not retry automatically'), execution: 'outcome_uncertain' });
      expect(result.diff).toBeUndefined();
      expect(result.data).toBeUndefined();
      expect(fs.readFileSync(join(h.root, 'nested/new/created.txt'), 'utf8')).toBe('new');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
    });

    it(`${tool}: refuses an exclusive leaf collision at the actual create syscall without changing the competitor`, async () => {
      const h = fixture();
      const fdCount = fs.readdirSync('/proc/self/fd').length;
      const originalOpen = fs.openSync;
      const absolute = join(h.root, 'nested/new.txt');
      let collided = false;
      const spy = vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
        if (!collided && typeof path === 'string' && path.endsWith('/new.txt') &&
            typeof flags === 'number' && (flags & fs.constants.O_CREAT) !== 0) {
          collided = true;
          expect(flags & fs.constants.O_EXCL).toBeTruthy();
          expect(flags & fs.constants.O_NOFOLLOW).toBeTruthy();
          writeFileSync(absolute, 'new competitor');
        }
        return originalOpen(path, flags, mode);
      });
      syncBuiltinESMExports();
      try {
        const result = await upsert(h, tool, 'nested/new.txt', 'wrong');
        expect(collided).toBe(true);
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining('EEXIST') });
        expect(result.execution).not.toBe('outcome_uncertain');
        expect(result.diff).toBeUndefined();
        expect(fs.readFileSync(absolute, 'utf8')).toBe('new competitor');
        expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
    });

    it(`${tool}: detects a newly-created leaf swapped before writing, does not touch either replacement or detached leaf`, async () => {
      const h = fixture();
      const fdCount = fs.readdirSync('/proc/self/fd').length;
      const originalOpen = fs.openSync;
      const absolute = join(h.root, 'nested/new.txt');
      const detached = join(h.parent, 'new.txt');
      let swapped = false;
      const spy = vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
        const fd = originalOpen(path, flags, mode);
        if (!swapped && typeof path === 'string' && path.endsWith('/new.txt') &&
            typeof flags === 'number' && (flags & fs.constants.O_CREAT) !== 0) {
          swapped = true;
          renameSync(absolute, detached);
          writeFileSync(absolute, 'replacement sentinel');
        }
        return fd;
      });
      syncBuiltinESMExports();
      try {
        const result = await upsert(h, tool, 'nested/new.txt', 'wrong');
        expect(swapped).toBe(true);
        expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
        expect(result.diff).toBeUndefined();
        expect(fs.readFileSync(absolute, 'utf8')).toBe('replacement sentinel');
        expect(fs.readFileSync(detached, 'utf8')).toBe('');
        expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
    });

    it(`${tool}: never follows a symlink replacing a newly-created directory before the directory identity open`, async () => {
      const h = fixture();
      const fdCount = fs.readdirSync('/proc/self/fd').length;
      const originalMkdir = fs.mkdirSync;
      const absolute = join(h.root, 'nested/newdir');
      const detached = join(h.parent, 'newdir');
      const external = join(h.parent, 'external');
      mkdirSync(external);
      let swapped = false;
      const spy = vi.spyOn(fs, 'mkdirSync').mockImplementation((path, options) => {
        const result = originalMkdir(path, options);
        if (!swapped && typeof path === 'string' && path.endsWith('/newdir')) {
          swapped = true;
          renameSync(absolute, detached);
          symlinkSync(external, absolute, 'dir');
        }
        return result;
      });
      syncBuiltinESMExports();
      try {
        const result = await upsert(h, tool, 'nested/newdir/file.txt', 'wrong');
        expect(swapped).toBe(true);
        expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
        expect(result.diff).toBeUndefined();
        expect(fs.existsSync(join(external, 'file.txt'))).toBe(false);
        expect(fs.existsSync(join(detached, 'file.txt'))).toBe(false);
        expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
    });

    it(`${tool}: preserves hard path denials, rejects nonregular leaves, and imposes no new write-size quota`, async () => {
      const h = fixture();
      symlinkSync(join(h.root, '.env'), join(h.root, 'not-env'));
      for (const path of ['.env', 'not-env', 'nested/.env']) {
        expect(await upsert(h, tool, path, 'wrong')).toMatchObject({ ok: false, error: expect.stringContaining('denied by policy') });
      }
      execFileSync('mkfifo', [join(h.root, 'fifo')]);
      for (const path of ['nested', 'fifo']) {
        expect(await upsert(h, tool, path, 'wrong')).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF') });
      }
      expect(fs.readFileSync(join(h.root, '.env'), 'utf8')).toBe('denied sentinel');
      expect(fs.readFileSync(join(h.root, 'nested/.env'), 'utf8')).toBe('nested denied sentinel');
      const absolute = join(h.root, 'large.txt');
      const payload = 'a'.repeat(2_000_001);
      expect(await upsert(h, tool, absolute, payload)).toMatchObject({ ok: true });
      expect(fs.readFileSync(absolute, 'utf8')).toBe(payload);
    });
  }
});

async function withReportedMultipleLinks<T>(
  matches: (stat: fs.Stats | fs.BigIntStats) => boolean,
  run: () => Promise<T>,
): Promise<T> {
  let observed = false;
  // Only the reported metadata changes. No filesystem name is added or removed.
  const stat = new Proxy(fs.fstatSync, {
    apply(target, receiver, args) {
      const current = Reflect.apply(target, receiver, args);
      if (typeof current.nlink === 'bigint' && matches(current)) {
        Object.defineProperty(current, 'nlink', { value: 2n });
        observed = true;
      }
      return current;
    },
  });
  const spy = vi.spyOn(fs, 'fstatSync').mockImplementation(stat);
  syncBuiltinESMExports();
  try {
    const result = await run();
    expect(observed).toBe(true);
    return result;
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
}

describe.skipIf(!supportsBackend)('managed edit link count', () => {
  it.each([
    { name: 'write', tool: 'file_write', args: { content: 'updated' } },
    { name: 'contextless patch', tool: 'file_patch', args: { newText: 'updated' } },
    { name: 'contextual patch', tool: 'file_patch', args: { oldText: 'nested', newText: 'updated' } },
    { name: 'block edit', tool: 'file_edit_block', args: { oldText: 'nested', newText: 'updated' } },
    { name: 'patch diagnostic', tool: 'file_patch', args: { oldText: 'missing', newText: 'updated' } },
    { name: 'block edit diagnostic', tool: 'file_edit_block', args: { oldText: 'missing', newText: 'updated' } },
  ])('refuses $name on a regular file with two names', async ({ tool, args }) => {
    const h = fixture();
    const path = 'nested/safe.txt';
    const source = join(h.root, path);
    const alias = join(h.root, 'second-name.txt');
    fs.linkSync(source, alias);
    const initial = lstatSync(source, { bigint: true });
    const fdCount = fs.readdirSync('/proc/self/fd').length;

    const result = await h.registry.callAgent(tool, { path, ...args }, {
      principal: h.principal, workspaceAttachment: async () => h.grant,
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF') });
    expect(result.execution).not.toBe('outcome_uncertain');
    expect(result.data).toBeUndefined();
    expect(result.diff).toBeUndefined();
    for (const name of [source, alias]) {
      expect(lstatSync(name, { bigint: true })).toMatchObject({
        dev: initial.dev, ino: initial.ino, nlink: 2n, size: initial.size, mtimeNs: initial.mtimeNs,
      });
      expect(fs.readFileSync(name, 'utf8')).toBe('nested content');
    }
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it.each([
    { phase: 'before commit', check: 2, expectedContents: 'nested content' },
    { phase: 'before delivery', check: 3, expectedContents: 'updated content' },
  ])('withholds the result when descriptor link metadata changes $phase', async ({ check, expectedContents }) => {
    const h = fixture();
    const source = join(h.root, 'nested/safe.txt');
    const original = lstatSync(source, { bigint: true });
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await withReportedMultipleLinks(
      stat => checks >= check && stat.dev === original.dev && stat.ino === original.ino,
      () => h.edit('nested/safe.txt', 'nested', 'updated', async () => {
        checks++;
        return h.grant;
      }),
    );
    expect(result.ok).toBe(false);
    if (check === 2) {
      expect(result.execution).not.toBe('outcome_uncertain');
    } else {
      expect(result).toMatchObject({ execution: 'outcome_uncertain', error: expect.stringContaining('Do not retry') });
    }
    expect(result.diff).toBeUndefined();
    expect(result.data).toBeUndefined();
    expect(fs.readFileSync(source, 'utf8')).toBe(expectedContents);
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it.each([
    { phase: 'exclusive creation', path: 'nested/new.txt' },
    { phase: 'truncation', path: 'nested/safe.txt' },
  ])('withholds the payload after $phase if the empty leaf reports multiple links', async ({ path }) => {
    const h = fixture();
    const file = join(h.root, path);
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    const result = await withReportedMultipleLinks(stat => {
      if (!stat.isFile() || stat.size !== 0n) return false;
      const leaf = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      return leaf?.ino === stat.ino && leaf.dev === stat.dev;
    }, () => h.registry.callAgent('file_write', { path, content: 'payload' }, {
      principal: h.principal, workspaceAttachment: async () => h.grant,
    }));
    expect(result).toMatchObject({
      ok: false, execution: 'outcome_uncertain', error: expect.stringContaining('Do not retry'),
    });
    expect(result.diff).toBeUndefined();
    expect(result.data).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe('');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('preserves unmanaged editing of a file with two workspace names', async () => {
    const h = fixture();
    const alias = join(h.root, 'second-name.txt');
    fs.linkSync(join(h.root, 'nested/safe.txt'), alias);
    const result = await h.registry.call('file_edit_block', {
      path: 'nested/safe.txt', oldText: 'nested', newText: 'updated',
    });
    expect(result).toMatchObject({ ok: true, data: { replaced: 1 } });
    expect(fs.readFileSync(alias, 'utf8')).toBe('updated content');
  });
});

describe.skipIf(!supportsBackend)('managed read link count', () => {
  const source = 'nested/safe.txt';
  const secondName = 'second-name.txt';
  function fixtureWithTwoNames() {
    const h = fixture();
    fs.linkSync(join(h.root, source), join(h.root, secondName));
    return h;
  }

  it('withholds file_read data for either name of a regular file with two links', async () => {
    const h = fixtureWithTwoNames();
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    for (const name of [source, secondName]) {
      const result = await h.read(name);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF') });
      expect(result.data).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('nested content');
    }
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('withholds bytes when the final descriptor metadata reports multiple links', async () => {
    const h = fixture();
    const original = lstatSync(join(h.root, source), { bigint: true });
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    const reads = vi.spyOn(fs, 'readSync');
    syncBuiltinESMExports();
    try {
      const result = await withReportedMultipleLinks(stat =>
        stat.dev === original.dev && stat.ino === original.ino &&
        reads.mock.results.some(entry => entry.type === 'return' && entry.value === Number(original.size)),
      () => h.read(source));
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF') });
      expect(result.data).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('nested content');
    } finally {
      reads.mockRestore();
      syncBuiltinESMExports();
    }
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('returns individual link errors and the independent file in file_read_many', async () => {
    const h = fixtureWithTwoNames();
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    const result = await h.readMany([source, 'safe.txt', secondName]);
    expect(result).toMatchObject({ ok: true, data: { files: {
      [source]: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF'),
      'safe.txt': 'authoritative sentinel\nsecond line',
      [secondName]: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF'),
    } } });
    expect(JSON.stringify(result)).not.toContain('nested content');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('preserves unmanaged file_read and file_read_many for linked workspace files', async () => {
    const h = fixtureWithTwoNames();
    expect(await h.registry.call('file_read', { path: secondName }))
      .toMatchObject({ ok: true, data: { content: 'nested content' } });
    expect(await h.registry.call('file_read_many', { paths: [source, secondName] }))
      .toMatchObject({ ok: true, data: { files: { [source]: 'nested content', [secondName]: 'nested content' } } });
  });
});

describe('file_read line windows', () => {
  for (const mode of ['ordinary', 'managed'] as const) {
    for (const [format, first, second, third] of [
      ['LF', '\n', '\n', '\n'], ['CRLF', '\r\n', '\r\n', '\r\n'],
      ['CR', '\r', '\r', '\r'], ['mixed', '\r\n', '\r', '\n'],
    ] as const) {
      it.skipIf(mode === 'managed' && !supportsBackend)(`${mode} ${format}: returns only separators between selected lines`, async () => {
        const h = fixture();
        const raw = `nörth${first}south${second}east${third}`;
        writeFileSync(join(h.root, 'lines.txt'), raw);
        const read = async (args: Record<string, number> = {}) => {
          const result = mode === 'managed' ? await h.read('lines.txt', undefined, args)
            : await h.registry.call('file_read', { path: 'lines.txt', ...args });
          expect(result.ok).toBe(true);
          return result.data;
        };
        const size = Buffer.byteLength(raw);
        expect(await read()).toEqual({ content: raw, size });
        expect(await read({ offset: 1, limit: 1 })).toEqual({ content: 'south', size });
        expect(await read({ offset: 1, limit: 2 })).toEqual({ content: `south${second}east`, size });
        expect(await read({ limit: 3 })).toEqual({ content: `nörth${first}south${second}east`, size });
        expect(await read({ offset: 2 })).toEqual({ content: `east${third}`, size });
        expect(await read({ offset: 3, limit: 1 })).toEqual({ content: '', size });
        expect(await read({ limit: 0 })).toEqual({ content: '', size });
      });
    }
  }
});

describe('file_read_many selection and delivery metadata', () => {
  for (const mode of ['ordinary', 'managed'] as const) {
    it.skipIf(mode === 'managed' && !supportsBackend)(`${mode}: distinguishes content from omissions without changing the legacy files map`, async () => {
      const h = fixture();
      const marker = '[binary file omitted]';
      writeFileSync(join(h.root, 'marker.txt'), marker);
      writeFileSync(join(h.root, 'empty.txt'), '');
      writeFileSync(join(h.root, 'extra.txt'), 'x');
      const paths = ['marker.txt', 'marker.txt', 'binary', 'empty.txt', 'extra.txt', 'missing.txt', 'unselected.txt'];
      const read = async (maxFiles: number, includeMetadata?: boolean) => {
        const args = { maxFiles, maxBytes: Buffer.byteLength(marker), ...(includeMetadata === undefined ? {} : { includeMetadata }) };
        return mode === 'managed' ? h.readMany(paths, undefined, args) : h.registry.call('file_read_many', { paths, ...args });
      };
      const legacy = await read(6);
      expect(legacy).toMatchObject({ ok: true, data: { files: {
        'marker.txt': marker, binary: marker, 'empty.txt': '', 'extra.txt': '[skipped: byte budget exceeded]',
        'missing.txt': expect.stringContaining('[error:'),
      } } });
      const files = (legacy.data as { files: Record<string, string> }).files;
      expect(legacy.data).toEqual({ files });
      expect((await read(6, false)).data).toEqual({ files });
      expect(Object.keys(files)).toEqual(['marker.txt', 'binary', 'empty.txt', 'extra.txt', 'missing.txt']);
      const detail = await read(6, true);
      expect(detail.ok).toBe(true);
      const detailMap = (detail.data as { files: Record<string, string> }).files;
      expect(Object.getPrototypeOf(detailMap)).toBeNull();
      expect(Object.getPrototypeOf(files)).toBe(Object.prototype);
      expect(detail.data).toEqual({
        files,
        metadata: {
          requestedPositions: 7, selectedPositions: 6, omittedPositions: 1,
          outcomes: [
            { path: 'marker.txt', status: 'text' }, { path: 'binary', status: 'binary' },
            { path: 'empty.txt', status: 'text' }, { path: 'extra.txt', status: 'byte_budget' },
            { path: 'missing.txt', status: 'error' },
          ],
        },
      });
      expect(await read(0, true)).toMatchObject({ ok: true, data: {
        files: {}, metadata: { requestedPositions: 7, selectedPositions: 0, omittedPositions: 7, outcomes: [] },
      } });

      writeFileSync(join(h.root, 'toString'), 'one');
      writeFileSync(join(h.root, 'constructor'), 'two');
      const literals = ['toString', 'constructor'];
      const observed = mode === 'managed' ? await h.readMany(literals, undefined, { includeMetadata: true })
        : await h.registry.call('file_read_many', { paths: literals, includeMetadata: true });
      expect(observed.ok).toBe(true);
      const wire = JSON.parse(JSON.stringify(observed.data)) as {
        files: Record<string, string>; metadata: { outcomes: Array<{ path: string; status: string }> };
      };
      expect(wire.metadata.outcomes).toEqual(literals.map(path => ({ path, status: 'text' })));
      expect(Object.keys(wire.files)).toEqual(wire.metadata.outcomes.map(outcome => outcome.path));
      expect(Object.entries(wire.files)).toEqual([['toString', 'one'], ['constructor', 'two']]);
    });
  }
});

describe('file_read_many exact selected paths', () => {
  for (const mode of ['ordinary', 'managed'] as const) {
    it.skipIf(mode === 'managed' && !supportsBackend)(`${mode}: budgets each selected literal once, without widening maxFiles`, async () => {
      const h = fixture();
      writeFileSync(join(h.root, 'a.txt'), 'ok');
      writeFileSync(join(h.root, 'b.txt'), '!');
      const read = async (paths: string[], maxFiles: number, maxBytes: number) => {
        const result = mode === 'managed'
          ? await h.readMany(paths, undefined, { maxFiles, maxBytes })
          : await h.registry.call('file_read_many', { paths, maxFiles, maxBytes });
        expect(result.ok).toBe(true);
        return result.data;
      };
      const paths = ['a.txt', 'a.txt', 'b.txt'];
      const skipped = '[skipped: byte budget exceeded]';
      expect(await read(paths, 3, 3)).toEqual({ files: { 'a.txt': 'ok', 'b.txt': '!' } });
      // Even when the duplicate itself would fit, it cannot consume the later file's budget.
      expect(await read(paths, 3, 4)).toEqual({ files: { 'a.txt': 'ok', 'b.txt': '!' } });
      expect(await read(paths, 2, 3)).toEqual({ files: { 'a.txt': 'ok' } });
      expect(await read(['a.txt', 'b.txt'], 2, 2)).toEqual({ files: { 'a.txt': 'ok', 'b.txt': skipped } });
      // Retain distinct requested spellings; no alias or canonical path coalescing.
      expect(await read(['a.txt', './a.txt', 'b.txt'], 3, 3)).toEqual({
        files: { 'a.txt': 'ok', './a.txt': skipped, 'b.txt': '!' },
      });
    });
  }
});

describe.skipIf(!supportsBackend)('managed file_read_many via held workspace descriptors', () => {
  it('keeps per-file diagnostics, secret redaction, binary and payload semantics without following aliases', async () => {
    const h = fixture();
    symlinkSync(join(h.root, 'safe.txt'), join(h.root, 'alias'));
    symlinkSync(join(h.root, 'nested'), join(h.root, 'nested-alias'), 'dir');
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    const paths = ['safe.txt', join(h.root, 'nested', 'safe.txt'), 'secret.txt', 'binary', 'alias', 'nested-alias/safe.txt', 'missing', '.env'];
    const result = await h.readMany(paths);
    expect(result).toMatchObject({ ok: true, data: { files: {
      'safe.txt': 'authoritative sentinel\nsecond line',
      [paths[1]!]: 'nested content',
      'secret.txt': 'password= [REDACTED]',
      binary: '[binary file omitted]',
      alias: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF'),
      'nested-alias/safe.txt': expect.stringContaining('WORKSPACE_ROOT_UNSAFE_DIRECTORY'),
      missing: expect.stringContaining('error:'),
      '.env': expect.stringContaining('denied by policy'),
    } } });
    expect(await h.registry.call('file_read_many', { paths: ['alias'] })).toMatchObject({ ok: true, data: { files: { alias: 'authoritative sentinel\nsecond line' } } });
    expect(await h.readMany(['safe.txt'], undefined, { maxBytes: 1 })).toMatchObject({ ok: true, data: { files: { 'safe.txt': '[skipped: byte budget exceeded]' } } });
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('refuses a root replaced during the initial broker check', async () => {
    const h = fixture();
    const result = await h.readMany(['safe.txt'], async () => { h.replace(); return h.grant; });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
    expect(JSON.stringify(result)).not.toContain('sentinel');
  });

  it('reports a changed read as a per-file error and keeps the stable sibling', async () => {
    const h = fixture();
    const open = workspaceHandles.openWorkspaceRootHandle;
    const spy = vi.spyOn(workspaceHandles, 'openWorkspaceRootHandle').mockImplementation((...args) => {
      const handle = open(...args);
      return { ...handle, readRelativeLeaf(path) {
        if (path === 'safe.txt') throw new Error('WORKSPACE_ROOT_READ_CONTEXT_CHANGED');
        return handle.readRelativeLeaf(path);
      } };
    });
    try {
      const result = await h.readMany(['safe.txt', 'nested/safe.txt']);
      expect(result).toMatchObject({ ok: true, data: { files: {
        'safe.txt': '[error: Error: WORKSPACE_ROOT_READ_CONTEXT_CHANGED]',
        'nested/safe.txt': 'nested content',
      } } });
      expect(JSON.stringify(result)).not.toContain('authoritative sentinel');
    } finally {
      spy.mockRestore();
    }
  });

  it('withholds every prior result if authority is revoked at the post-read broker check', async () => {
    const h = fixture();
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await h.readMany(['safe.txt', 'nested/safe.txt'], async () => {
      if (++checks === 2) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_BINDING_STALE') });
    expect(JSON.stringify(result)).not.toContain('authoritative sentinel');
    expect(JSON.stringify(result)).not.toContain('nested content');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('rechecks every read directory chain, including the first, after the post-read broker await', async () => {
    const h = fixture();
    let checks = 0;
    const result = await h.readMany(['nested/deep/safe.txt', 'safe.txt'], async () => {
      if (++checks === 2) {
        renameSync(join(h.root, 'nested'), join(h.parent, 'moved'));
        mkdirSync(join(h.root, 'nested'));
      }
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
    expect(JSON.stringify(result)).not.toContain('deep content');
    expect(JSON.stringify(result)).not.toContain('authoritative sentinel');
  });

  it('withholds accumulated bytes when an intermediate authority check reports drift even if the path is restored later', async () => {
    const h = fixture();
    const original = join(h.root, 'nested');
    const moved = join(h.parent, 'moved');
    const originalOpen = fs.openSync;
    const before = fs.readdirSync('/proc/self/fd').length;
    let swapped = false;
    let checks = 0;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      const fd = originalOpen(path, flags, mode);
      if (!swapped && typeof path === 'string' && path.startsWith('/proc/self/fd/') && path.endsWith('/nested')) {
        renameSync(original, moved);
        mkdirSync(original);
        swapped = true;
      }
      return fd;
    });
    syncBuiltinESMExports();
    try {
      const result = await h.readMany(['safe.txt', 'nested/safe.txt'], async () => {
        if (++checks === 2 && swapped) {
          rmSync(original, { recursive: true });
          renameSync(moved, original);
        }
        return h.grant;
      });
      expect(swapped).toBe(true);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
      expect(JSON.stringify(result)).not.toContain('authoritative sentinel');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(before);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('allows explicit batches beyond the former usage quota and closes held descriptors on completion', async () => {
    const h = fixture();
    const paths = Array.from({ length: 66 }, (_, i) => `nested/read-${i}`);
    paths.forEach(path => writeFileSync(join(h.root, path), path));
    const before = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await h.readMany(paths, async () => { checks++; return h.grant; }, { maxFiles: paths.length });
    expect(result).toMatchObject({ ok: true, data: { files: Object.fromEntries(paths.map(path => [path, path])) } });
    expect(checks).toBe(2);
    expect(fs.readdirSync('/proc/self/fd').length).toBe(before);
  });
});

describe.skipIf(!supportsBackend)('managed direct-leaf file_read via held root descriptor', () => {
  it('preserves text, offset, secret redaction, binary schema and absolute lexical leaf reads', async () => {
    const h = fixture();
    let checks = 0;
    const guard = async () => { checks++; return h.grant; };
    expect(await h.read('safe.txt', guard)).toMatchObject({ ok: true, data: { content: 'authoritative sentinel\nsecond line' } });
    expect(checks).toBe(2);
    expect(await h.read(join(h.root, 'safe.txt'), guard, { offset: 1, limit: 1 }))
      .toMatchObject({ ok: true, data: { content: 'second line' } });
    expect(await h.read('secret.txt')).toMatchObject({ ok: true, data: { content: 'password= [REDACTED]' } });
    expect(await h.read('binary')).toMatchObject({ ok: true, data: { binary: true, size: 2, path: 'binary' } });
  });

  it('does not follow a managed lexical alias to an otherwise allowed regular file', async () => {
    const h = fixture();
    symlinkSync(join(h.root, 'safe.txt'), join(h.root, 'alias'));
    const result = await h.read(join(h.root, 'alias'));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF') });
    expect(JSON.stringify(result)).not.toContain('authoritative sentinel');
    // The explicit unmanaged/local path behavior is not widened or removed.
    expect(await h.registry.call('file_read', { path: 'alias' }))
      .toMatchObject({ ok: true, data: { content: 'authoritative sentinel\nsecond line' } });
  });

  it('retains hard path policy and rejects aliases to denied file names', async () => {
    const h = fixture();
    symlinkSync(join(h.root, '.env'), join(h.root, 'not-env'));
    for (const name of ['.env', 'not-env']) {
      const result = await h.read(name);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('denied by policy') });
      expect(JSON.stringify(result)).not.toContain('denied sentinel');
    }
  });

  it('does not read a same-path replacement during the pre-read authority await', async () => {
    const h = fixture();
    const result = await h.read('safe.txt', async () => { h.replace(); return h.grant; });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
    expect(JSON.stringify(result)).not.toContain('replacement sentinel');
  });

  it('suppresses read data if the post-read authority guard revokes the grant', async () => {
    const h = fixture();
    let checks = 0;
    const result = await h.read('safe.txt', async () => {
      if (++checks === 2) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_BINDING_STALE') });
    expect(JSON.stringify(result)).not.toContain('authoritative sentinel');
  });

  it('rejects a changed workspace fingerprint returned by the post-read guard', async () => {
    const h = fixture();
    let checks = 0;
    const result = await h.read('safe.txt', async () => {
      if (++checks === 2) return { ...h.grant, workspaceFingerprint: '1:2:3' };
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
    expect(JSON.stringify(result)).not.toContain('authoritative sentinel');
  });

  it('rechecks the still-held FD after a post-read await even if the callback returns the same attachment', async () => {
    const h = fixture();
    let checks = 0;
    const result = await h.read('safe.txt', async () => {
      if (++checks === 2) h.replace();
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
    expect(JSON.stringify(result)).not.toContain('authoritative sentinel');
  });

  it('refuses an attachment whose root disagrees with the canonical execution context', async () => {
    const h = fixture();
    const result = await h.read('safe.txt', async () => ({ ...h.grant, canonicalRoot: h.parent }));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
    expect(JSON.stringify(result)).not.toContain('authoritative sentinel');
  });

  it('permits repeat reads without quotas and denies an oversized direct leaf without fallback', async () => {
    const h = fixture();
    writeFileSync(join(h.root, 'large'), Buffer.alloc(2_000_001));
    for (let i = 0; i < 66; i++) {
      expect(await h.read('safe.txt')).toMatchObject({ ok: true, data: { content: 'authoritative sentinel\nsecond line' } });
    }
    expect(await h.read('large')).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_FILE_TOO_LARGE') });
  });
});

describe.skipIf(!supportsBackend)('managed nested file_read via held directory descriptors', () => {
  it('revalidates the attachment before and after a nested absolute or relative read', async () => {
    const h = fixture();
    let checks = 0;
    const guard = async () => { checks++; return h.grant; };
    expect(await h.read('nested/deep/safe.txt', guard))
      .toMatchObject({ ok: true, data: { content: 'deep content' } });
    expect(checks).toBe(2);
    expect(await h.read(join(h.root, 'nested', 'safe.txt'), guard))
      .toMatchObject({ ok: true, data: { content: 'nested content' } });
    expect(checks).toBe(4);
  });

  it('rejects in-root symlinks at intermediate and leaf positions without pathname fallback', async () => {
    const h = fixture();
    symlinkSync(join(h.root, 'nested'), join(h.root, 'nested-alias'), 'dir');
    symlinkSync(join(h.root, 'safe.txt'), join(h.root, 'nested', 'leaf-alias'));
    for (const path of ['nested-alias/safe.txt', 'nested/leaf-alias']) {
      const result = await h.read(path);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_') });
      expect(JSON.stringify(result)).not.toContain('content');
      expect(await h.registry.call('file_read', { path })).toMatchObject({ ok: true });
    }
  });

  it('retains lexical and canonical denied glob checks for nested paths', async () => {
    const h = fixture();
    symlinkSync(join(h.root, 'nested', '.env'), join(h.root, 'nested', 'not-env'));
    for (const path of ['nested/.env', 'nested/not-env']) {
      const result = await h.read(path);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('denied by policy') });
      expect(JSON.stringify(result)).not.toContain('nested denied sentinel');
    }
  });

  it('fails closed when the intermediate directory is swapped at identity-open', async () => {
    const h = fixture();
    const original = join(h.root, 'nested');
    const outside = join(h.parent, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'safe.txt'), 'outside sentinel');
    const originalOpen = fs.openSync;
    let swapped = false;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      const fd = originalOpen(path, flags, mode);
      if (!swapped && typeof path === 'string' && path.startsWith('/proc/self/fd/') && path.endsWith('/nested')) {
        swapped = true;
        renameSync(original, join(h.root, 'moved'));
        symlinkSync(outside, original, 'dir');
      }
      return fd;
    });
    syncBuiltinESMExports();
    try {
      const result = await h.read('nested/safe.txt');
      expect(swapped).toBe(true);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
      expect(JSON.stringify(result)).not.toContain('outside sentinel');
      expect(JSON.stringify(result)).not.toContain('nested content');
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('suppresses nested bytes after the post-read authority guard revokes the grant', async () => {
    const h = fixture();
    let checks = 0;
    const result = await h.read('nested/safe.txt', async () => {
      if (++checks === 2) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_BINDING_STALE') });
    expect(JSON.stringify(result)).not.toContain('nested content');
  });

  it('rechecks the held intermediate identity after the post-read broker await', async () => {
    const h = fixture();
    let checks = 0;
    const result = await h.read('nested/deep/safe.txt', async () => {
      if (++checks === 2) {
        renameSync(join(h.root, 'nested', 'deep'), join(h.root, 'moved'));
        mkdirSync(join(h.root, 'nested', 'deep'));
        writeFileSync(join(h.root, 'nested', 'deep', 'safe.txt'), 'replacement sentinel');
      }
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
    expect(JSON.stringify(result)).not.toContain('deep content');
    expect(JSON.stringify(result)).not.toContain('replacement sentinel');
  });

  it('denies oversized nested leaves without falling back to pathname reads', async () => {
    const h = fixture();
    writeFileSync(join(h.root, 'nested', 'large'), Buffer.alloc(2_000_001));
    expect(await h.read('nested/large')).toMatchObject({
      ok: false, error: expect.stringContaining('WORKSPACE_ROOT_FILE_TOO_LARGE'),
    });
  });
});

it.skipIf(supportsBackend)('keeps nested managed reads on the existing logical policy on other platforms', async () => {
  const h = fixture();
  expect(await h.read('nested/safe.txt')).toMatchObject({ ok: true, data: { content: 'nested content' } });
});

it.skipIf(supportsBackend)('preserves direct managed logical reads on platforms without this Linux backend', async () => {
  const h = fixture();
  expect(await h.read('safe.txt')).toMatchObject({ ok: true, data: { content: 'authoritative sentinel\nsecond line' } });
});

describe.skipIf(!supportsBackend)('managed file_move', () => {
  it.each([
    { scenario: 'rename a file', from: 'nested/safe.txt', to: 'moved', overwrite: false },
    { scenario: 'create a missing parent', from: 'nested/safe.txt', to: 'new/moved', overwrite: false },
    { scenario: 'overwrite an existing file', from: 'nested/safe.txt', to: 'safe.txt', overwrite: true },
    { scenario: 'rename a directory', from: 'nested', to: 'moved', overwrite: false },
  ])('refuses to $scenario before changing either path', async ({ from, to, overwrite }) => {
    const h = fixture('danger');
    const result = await h.registry.callAgent('file_move', { from, to, overwrite }, {
      principal: h.principal,
      workspaceAttachment: async () => h.grant,
    });

    expect(result).toMatchObject({
      ok: false, execution: 'not_started', error: expect.stringContaining('WORKSPACE_ROOT_MOVE_UNSUPPORTED'),
    });
    expect(result.data).toBeUndefined();
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('nested content');
    expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toBe('authoritative sentinel\nsecond line');
    expect(fs.existsSync(join(h.root, 'moved'))).toBe(false);
    expect(fs.existsSync(join(h.root, 'new'))).toBe(false);
  });

  it.each([
    { from: '.env', to: 'moved' },
    { from: 'nested/safe.txt', to: '.env' },
  ])('preserves hard path policy for $from to $to', async ({ from, to }) => {
    const h = fixture('danger');
    const result = await h.registry.callAgent('file_move', { from, to, overwrite: true }, {
      principal: h.principal,
      workspaceAttachment: async () => h.grant,
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('denied by policy') });
    expect(result.data).toBeUndefined();
    expect(fs.readFileSync(join(h.root, '.env'), 'utf8')).toBe('denied sentinel');
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('nested content');
    expect(fs.existsSync(join(h.root, 'moved'))).toBe(false);
  });
});

it.skipIf(supportsBackend)('preserves managed file_move on platforms without the Linux descriptor backend', async () => {
  const h = fixture('danger');
  const from = 'nested/safe.txt';
  const to = 'moved.txt';
  const result = await h.registry.callAgent('file_move', { from, to }, {
    principal: h.principal,
    workspaceAttachment: async () => h.grant,
  });
  expect(result).toMatchObject({ ok: true, data: { moved: true, from, to } });
  expect(fs.existsSync(join(h.root, from))).toBe(false);
  expect(fs.readFileSync(join(h.root, to), 'utf8')).toBe('nested content');
});

it('preserves unmanaged file_move of a directory into a new parent', async () => {
  const h = fixture('danger');
  const result = await h.registry.call('file_move', { from: 'nested', to: 'new/moved' });
  expect(result).toMatchObject({ ok: true, data: { moved: true, from: 'nested', to: 'new/moved' } });
  expect(fs.existsSync(join(h.root, 'nested'))).toBe(false);
  expect(fs.readFileSync(join(h.root, 'new/moved/safe.txt'), 'utf8')).toBe('nested content');
});

describe.skipIf(!supportsBackend)('managed file_copy via held source and destination descriptors', () => {
  function copy(h: ReturnType<typeof fixture>, from: string, to: string, overwrite = false,
    workspaceAttachment: NonNullable<ToolCallControl['workspaceAttachment']> = async () => h.grant) {
    return h.registry.callAgent('file_copy', { from, to, overwrite }, { principal: h.principal, workspaceAttachment });
  }

  it('copies managed directory trees recursively without quotas or descriptor leaks', async () => {
    const h = fixture();
    const sourceRoot = join(h.root, 'tree');
    mkdirSync(sourceRoot);
    mkdirSync(join(sourceRoot, 'nested'));
    mkdirSync(join(sourceRoot, 'nested', 'empty'));
    const payload = Buffer.alloc(2_100_003, 0x8f);
    payload[0] = 0;
    payload[payload.length - 1] = 0xff;
    writeFileSync(join(sourceRoot, 'nested', 'payload.bin'), payload, { mode: 0o640 });
    fs.chmodSync(join(sourceRoot, 'nested', 'payload.bin'), 0o640);
    fs.chmodSync(sourceRoot, 0o750);
    fs.chmodSync(join(sourceRoot, 'nested'), 0o710);
    let deep = join(sourceRoot, 'deep');
    for (let i = 0; i < 45; i++) {
      mkdirSync(deep);
      deep = join(deep, 'd');
    }
    mkdirSync(deep);
    writeFileSync(join(deep, 'leaf.txt'), 'deep leaf');
    for (let i = 0; i < 1001; i++) writeFileSync(join(sourceRoot, 'item-' + i + '.txt'), 'x');
    const fdCount = fs.readdirSync('/proc/self/fd').length;

    const result = await copy(h, 'tree', 'tree-copy');

    expect(result).toMatchObject({ ok: true, data: { copied: true, directory: true, from: 'tree', to: 'tree-copy' } });
    expect(fs.readFileSync(join(h.root, 'tree-copy', 'nested', 'payload.bin')).equals(payload)).toBe(true);
    expect(fs.readdirSync(join(h.root, 'tree-copy', 'nested', 'empty'))).toEqual([]);
    expect(fs.readFileSync(join(h.root, 'tree-copy', 'deep', ...Array(45).fill('d'), 'leaf.txt'), 'utf8')).toBe('deep leaf');
    expect(fs.readdirSync(join(h.root, 'tree-copy')).filter(name => name.startsWith('item-'))).toHaveLength(1001);
    expect(fs.statSync(join(h.root, 'tree-copy')).mode & 0o777).toBe(0o750);
    expect(fs.statSync(join(h.root, 'tree-copy', 'nested')).mode & 0o777).toBe(0o710);
    expect(fs.statSync(join(h.root, 'tree-copy', 'nested', 'payload.bin')).mode & 0o777).toBe(0o640);
    expect(fs.readFileSync(join(sourceRoot, 'nested', 'payload.bin')).equals(payload)).toBe(true);
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('checks the live grant before directory creation and verifies both trees after the delivery check', async () => {
    const h = fixture();
    const source = join(h.root, 'tree');
    const target = join(h.root, 'tree-copy');
    mkdirSync(source);
    writeFileSync(join(source, 'ordinary.txt'), 'fixture');
    const targetAtCheck: boolean[] = [];
    const verifiedAfterDelivery = new Set<string>();
    const originalReadDir = fs.readdirSync;
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementation((...args: Parameters<typeof fs.readdirSync>) => {
      if (targetAtCheck.length === 3 && typeof args[0] === 'string' && args[0].startsWith('/proc/self/fd/')) {
        verifiedAfterDelivery.add(realpathSync.native(args[0]));
      }
      return Reflect.apply(originalReadDir, fs, args);
    });
    syncBuiltinESMExports();
    try {
      const result = await copy(h, 'tree', 'tree-copy', false, async () => {
        targetAtCheck.push(fs.existsSync(target));
        return h.grant;
      });
      expect(result).toMatchObject({ ok: true, data: { directory: true } });
      expect(targetAtCheck).toEqual([false, false, true]);
      expect(verifiedAfterDelivery.has(source)).toBe(true);
      expect(verifiedAfterDelivery.has(target)).toBe(true);
      expect(fs.readFileSync(join(target, 'ordinary.txt'), 'utf8')).toBe('fixture');
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('stops before creating a directory when the live pre-commit grant check fails', async () => {
    const h = fixture();
    mkdirSync(join(h.root, 'tree'));
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await copy(h, 'tree', 'tree-copy', false, async () => {
      if (++checks === 2) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_BINDING_STALE') });
    expect(result.execution).not.toBe('outcome_uncertain');
    expect(fs.existsSync(join(h.root, 'tree-copy'))).toBe(false);
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('withholds directory-copy success and closes descriptors when the delivery grant fails', async () => {
    const h = fixture();
    mkdirSync(join(h.root, 'tree'));
    writeFileSync(join(h.root, 'tree', 'note.txt'), 'ordinary note');
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await copy(h, 'tree', 'tree-copy', false, async () => {
      if (++checks === 3) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    });
    expect(checks).toBe(3);
    expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
    expect(result.data).toBeUndefined();
    expect(fs.readFileSync(join(h.root, 'tree-copy', 'note.txt'), 'utf8')).toBe('ordinary note');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it.each([0o075, 0o440])('rejects unverifiable final directory mode %i before creating the destination', async (mode) => {
    const h = fixture();
    const child = join(h.root, 'tree', 'child');
    mkdirSync(child, { recursive: true });
    writeFileSync(join(child, 'note.txt'), 'ordinary note');
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    fs.chmodSync(child, mode);
    try {
      const result = await copy(h, 'tree', 'tree-copy');
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_COPY_DIRECTORY_MODE_UNVERIFIABLE') });
      expect(result.execution).not.toBe('outcome_uncertain');
      expect(fs.existsSync(join(h.root, 'tree-copy'))).toBe(false);
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
    } finally { fs.chmodSync(child, 0o700); }
  });

  it('uses descriptor-backed directory copy without a cpSync pathname fallback', async () => {
    const h = fixture();
    const sourceRoot = join(h.root, 'tree');
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, 'source.txt'), 'source');
    const spy = vi.spyOn(fs, 'cpSync');
    syncBuiltinESMExports();
    try {
      const result = await copy(h, 'tree', 'tree-copy');
      expect(result).toMatchObject({ ok: true, data: { copied: true, directory: true } });
      expect(spy).not.toHaveBeenCalled();
      expect(fs.readFileSync(join(h.root, 'tree-copy', 'source.txt'), 'utf8')).toBe('source');
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('rejects a destination directory replaced between mkdir and descriptor open', async () => {
    const h = fixture();
    const sourceRoot = join(h.root, 'tree');
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, 'source.txt'), 'source');
    const destination = join(h.root, 'tree-copy');
    const detached = join(h.parent, 'detached-tree-copy');
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    const originalOpen = fs.openSync;
    const originalMkdir = fs.mkdirSync;
    let replaced = false;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (!replaced && typeof args[0] === 'string' && args[0].endsWith('/tree-copy')) {
        replaced = true;
        renameSync(destination, detached);
        originalMkdir(destination);
        writeFileSync(join(destination, 'sentinel.txt'), 'competitor');
      }
      return Reflect.apply(originalOpen, fs, args) as number;
    });
    syncBuiltinESMExports();
    try {
      const result = await copy(h, 'tree', 'tree-copy');
      expect(replaced).toBe(true);
      expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
      expect(fs.readdirSync(detached)).toEqual([]);
      expect(fs.readdirSync(destination)).toEqual(['sentinel.txt']);
      expect(fs.readFileSync(join(destination, 'sentinel.txt'), 'utf8')).toBe('competitor');
      expect(fs.readFileSync(join(sourceRoot, 'source.txt'), 'utf8')).toBe('source');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('rejects unsafe or policy-denied entries before creating a managed directory destination', async () => {
    for (const kind of ['symlink', 'hardlink', 'fifo', 'denied']) {
      const h = fixture();
      const sourceRoot = join(h.root, 'tree');
      mkdirSync(sourceRoot);
      writeFileSync(join(sourceRoot, 'ordinary.txt'), 'ordinary');
      if (kind === 'symlink') symlinkSync(join(h.root, 'safe.txt'), join(sourceRoot, 'alias'));
      if (kind === 'hardlink') fs.linkSync(join(sourceRoot, 'ordinary.txt'), join(sourceRoot, 'hardlink'));
      if (kind === 'fifo') execFileSync('mkfifo', [join(sourceRoot, 'fifo')]);
      if (kind === 'denied') writeFileSync(join(sourceRoot, '.env'), 'secret');
      const fdCount = fs.readdirSync('/proc/self/fd').length;

      const result = await copy(h, 'tree', 'tree-copy');

      expect(result.ok, kind).toBe(false);
      expect(fs.existsSync(join(h.root, 'tree-copy')), kind).toBe(false);
      expect(fs.readdirSync('/proc/self/fd').length, kind).toBe(fdCount);
    }
  });

  it('rejects managed directory destination overlap, existing roots and missing parents', async () => {
    const h = fixture();
    const sourceRoot = join(h.root, 'tree');
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, 'source.txt'), 'source');
    const existing = join(h.root, 'existing');
    mkdirSync(existing);
    writeFileSync(join(existing, 'sentinel.txt'), 'keep');

    expect(await copy(h, 'tree', 'existing')).toMatchObject({ ok: false });
    expect(await copy(h, 'tree', 'existing', true)).toMatchObject({ ok: false });
    expect(fs.readFileSync(join(existing, 'sentinel.txt'), 'utf8')).toBe('keep');
    expect(await copy(h, 'tree', 'missing-parent/destination')).toMatchObject({ ok: false });
    expect(fs.existsSync(join(h.root, 'missing-parent'))).toBe(false);
    expect(await copy(h, 'tree', 'tree/inside')).toMatchObject({ ok: false });
    expect(fs.existsSync(join(sourceRoot, 'inside'))).toBe(false);
  });

  it('fails closed for managed file_copy on unsupported platforms without pathname fallback', async () => {
    const h = fixture();
    const sourceRoot = join(h.root, 'tree');
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, 'ordinary.txt'), 'ordinary');
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...original, value: 'darwin' });
    try {
      const result = await copy(h, 'tree', 'unsupported-copy');
      expect(result).toMatchObject({
        ok: false,
        execution: 'not_started',
        error: expect.stringContaining('WORKSPACE_ROOT_COPY_UNSUPPORTED_PLATFORM'),
      });
      expect(fs.existsSync(join(h.root, 'unsupported-copy'))).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  });

  it('does not overwrite a competing directory created at the exclusive destination boundary', async () => {
    const h = fixture();
    const sourceRoot = join(h.root, 'tree');
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, 'source.txt'), 'source');
    const destination = join(h.root, 'tree-copy');
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    const originalMkdir = fs.mkdirSync;
    let injected = false;
    const spy = vi.spyOn(fs, 'mkdirSync').mockImplementation((...args: Parameters<typeof fs.mkdirSync>) => {
      if (!injected && typeof args[0] === 'string' && args[0].endsWith('/tree-copy')) {
        injected = true;
        originalMkdir(destination);
        writeFileSync(join(destination, 'sentinel.txt'), 'competitor');
      }
      return Reflect.apply(originalMkdir, fs, args) as void;
    });
    syncBuiltinESMExports();
    try {
      const result = await copy(h, 'tree', 'tree-copy');
      expect(injected).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.execution).not.toBe('outcome_uncertain');
      expect(fs.readFileSync(join(destination, 'sentinel.txt'), 'utf8')).toBe('competitor');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('detects a source directory replacement after preflight and reports the created destination as uncertain', async () => {
    const h = fixture();
    const sourceRoot = join(h.root, 'tree');
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, 'source.txt'), 'original');
    const detached = join(h.parent, 'detached-tree');
    const destination = join(h.root, 'tree-copy');
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    const originalMkdir = fs.mkdirSync;
    let replaced = false;
    const spy = vi.spyOn(fs, 'mkdirSync').mockImplementation((...args: Parameters<typeof fs.mkdirSync>) => {
      if (!replaced && typeof args[0] === 'string' && args[0].endsWith('/tree-copy')) {
        replaced = true;
        renameSync(sourceRoot, detached);
        originalMkdir(sourceRoot);
        writeFileSync(join(sourceRoot, 'source.txt'), 'replacement');
      }
      return Reflect.apply(originalMkdir, fs, args) as void;
    });
    syncBuiltinESMExports();
    try {
      const result = await copy(h, 'tree', 'tree-copy');
      expect(replaced).toBe(true);
      expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
      expect(result.data).toBeUndefined();
      expect(fs.readdirSync(destination)).toEqual([]);
      expect(fs.readFileSync(join(sourceRoot, 'source.txt'), 'utf8')).toBe('replacement');
      expect(fs.readFileSync(join(detached, 'source.txt'), 'utf8')).toBe('original');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('reports an uncertain partial directory copy and closes descriptors after destination write failure', async () => {
    const h = fixture();
    const sourceRoot = join(h.root, 'tree');
    mkdirSync(sourceRoot);
    const payload = Buffer.alloc(200_003, 0x61);
    writeFileSync(join(sourceRoot, 'payload.bin'), payload);
    const target = join(h.root, 'tree-copy', 'payload.bin');
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    const originalWrite = fs.writeSync;
    let writes = 0;
    const spy = vi.spyOn(fs, 'writeSync').mockImplementation((...args: Parameters<typeof fs.writeSync>) => {
      const current = fs.fstatSync(args[0], { bigint: true });
      if (fs.existsSync(target) && current.ino === fs.lstatSync(target, { bigint: true }).ino) {
        if (++writes === 2) throw new Error('fixture destination write failure');
      }
      return Reflect.apply(originalWrite, fs, args) as number;
    });
    syncBuiltinESMExports();
    try {
      const result = await copy(h, 'tree', 'tree-copy');
      expect(writes).toBe(2);
      expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
      expect(result.data).toBeUndefined();
      expect(fs.statSync(target).size).toBeGreaterThan(0);
      expect(fs.statSync(target).size).toBeLessThan(payload.length);
      expect(fs.readFileSync(join(sourceRoot, 'payload.bin')).equals(payload)).toBe(true);
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('detects source mutation during a managed directory stream and withholds success', async () => {
    const h = fixture();
    const sourceRoot = join(h.root, 'tree');
    mkdirSync(sourceRoot);
    const source = join(sourceRoot, 'payload.bin');
    const payload = Buffer.alloc(200_003, 0x42);
    writeFileSync(source, payload);
    const target = join(h.root, 'tree-copy', 'payload.bin');
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    const originalWrite = fs.writeSync;
    let changed = false;
    const spy = vi.spyOn(fs, 'writeSync').mockImplementation((...args: Parameters<typeof fs.writeSync>) => {
      const current = fs.fstatSync(args[0], { bigint: true });
      const result = Reflect.apply(originalWrite, fs, args) as number;
      if (!changed && fs.existsSync(target) && current.ino === fs.lstatSync(target, { bigint: true }).ino) {
        changed = true;
        fs.appendFileSync(source, Buffer.from([0xff]));
      }
      return result;
    });
    syncBuiltinESMExports();
    try {
      const result = await copy(h, 'tree', 'tree-copy');
      expect(changed).toBe(true);
      expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
      expect(result.data).toBeUndefined();
      expect(fs.readFileSync(source).length).toBe(payload.length + 1);
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('restricts existing destination permissions before transferring private source bytes', async () => {
    const h = fixture();
    const source = join(h.root, 'private-source');
    const target = join(h.root, 'regular-target');
    writeFileSync(source, 'fixture payload', { mode: 0o600 });
    writeFileSync(target, 'old fixture payload', { mode: 0o644 });
    fs.chmodSync(source, 0o600);
    fs.chmodSync(target, 0o644);
    const inode = lstatSync(target, { bigint: true }).ino;
    const observedModes: number[] = [];
    const originalWrite = fs.writeSync;
    const spy = vi.spyOn(fs, 'writeSync').mockImplementation((...args: Parameters<typeof fs.writeSync>) => {
      const st = fs.fstatSync(args[0], { bigint: true });
      if (st.ino === inode) observedModes.push(Number(st.mode & 0o777n));
      return Reflect.apply(originalWrite, fs, args) as number;
    });
    syncBuiltinESMExports();
    try {
      expect(await copy(h, 'private-source', 'regular-target', true)).toMatchObject({ ok: true });
      expect(observedModes.length).toBeGreaterThan(0);
      expect(observedModes.every(mode => (mode & 0o077) === 0)).toBe(true);
      expect(fs.readFileSync(target, 'utf8')).toBe('fixture payload');
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('reports uncertainty and closes descriptors when a regular-file transfer fails after partial I/O', async () => {
    const h = fixture();
    const source = join(h.root, 'copy-source');
    const target = join(h.root, 'copy-target');
    writeFileSync(source, 'fixture payload', { mode: 0o600 });
    writeFileSync(target, 'old fixture', { mode: 0o644 });
    const inode = lstatSync(target, { bigint: true }).ino;
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    const originalWrite = fs.writeSync;
    let calls = 0;
    const spy = vi.spyOn(fs, 'writeSync').mockImplementation((...args: Parameters<typeof fs.writeSync>) => {
      if (fs.fstatSync(args[0], { bigint: true }).ino === inode) {
        if (++calls === 1) return originalWrite(args[0], Buffer.from('f'), 0, 1, null);
        throw new Error('fixture I/O failure');
      }
      return Reflect.apply(originalWrite, fs, args) as number;
    });
    syncBuiltinESMExports();
    try {
      const result = await copy(h, 'copy-source', 'copy-target', true);
      expect(calls).toBe(2);
      expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain', error: expect.stringContaining('Do not retry automatically') });
      expect(result.data).toBeUndefined();
      expect(fs.readFileSync(target, 'utf8')).toBe('f');
      expect(fs.statSync(target).mode & 0o077).toBe(0);
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('copies binary data larger than the read bound into a nested destination and overwrites an existing regular inode', async () => {
    const h = fixture();
    const source = join(h.root, 'nested/payload.bin');
    const target = join(h.root, 'nested/deep/copy.bin');
    const payload = Buffer.alloc(2_100_003, 0x80);
    payload[0] = 0;
    payload[payload.length - 1] = 0xff;
    writeFileSync(source, payload);
    fs.chmodSync(source, 0o640);
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    expect(await copy(h, source, target, false, async () => {
      if (++checks === 2) expect(fs.existsSync(target)).toBe(false);
      if (checks === 3) expect(fs.readFileSync(target).equals(payload)).toBe(true);
      return h.grant;
    })).toMatchObject({ ok: true, data: { copied: true, directory: false, from: source, to: target } });
    expect(checks).toBeGreaterThanOrEqual(3);
    expect(fs.readFileSync(target).equals(payload)).toBe(true);
    expect(fs.readFileSync(source).equals(payload)).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o640);
    const inode = lstatSync(target, { bigint: true }).ino;
    writeFileSync(source, Buffer.from([0x10, 0x00, 0xff]));
    fs.chmodSync(source, 0o600);
    expect(await copy(h, source, target)).toMatchObject({ ok: false, error: expect.stringContaining('Destination exists') });
    expect(fs.readFileSync(target).equals(payload)).toBe(true);
    expect(await copy(h, source, target, true)).toMatchObject({ ok: true, data: { copied: true, directory: false } });
    expect(lstatSync(target, { bigint: true }).ino).toBe(inode);
    expect(fs.readFileSync(target).equals(fs.readFileSync(source))).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('denies stale attachment before any mutation and withholds a result if authority is revoked after mutation', async () => {
    const h = fixture();
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    expect(await copy(h, 'safe.txt', 'nested/deep/copy.txt', false, async () => {
      if (++checks === 2) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    })).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_BINDING_STALE') });
    expect(fs.existsSync(join(h.root, 'nested/deep/copy.txt'))).toBe(false);
    expect(await copy(h, 'safe.txt', 'nested/new/deep/copy.txt')).toMatchObject({ ok: false });
    expect(fs.existsSync(join(h.root, 'nested/new'))).toBe(false);
    checks = 0;
    const result = await copy(h, 'safe.txt', 'nested/new.txt', false, async () => {
      if (++checks === 3) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain', error: expect.stringContaining('Do not retry automatically') });
    expect(result.data).toBeUndefined();
    expect(fs.readFileSync(join(h.root, 'nested/new.txt'), 'utf8')).toBe('authoritative sentinel\nsecond line');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('refuses a source or destination identity replaced during pre-mutation authorization', async () => {
    for (const which of ['source', 'destination', 'source parent', 'destination parent']) {
      const h = fixture();
      const source = join(h.root, 'nested/deep/safe.txt');
      const target = join(h.root, 'target');
      mkdirSync(target);
      const destination = join(target, 'copy.txt');
      writeFileSync(destination, 'destination sentinel');
      const original = which === 'source' ? source : which === 'destination' ? destination :
        which === 'source parent' ? join(h.root, 'nested/deep') : target;
      const detached = join(h.parent, 'detached');
      const fdCount = fs.readdirSync('/proc/self/fd').length;
      let checks = 0;
      const result = await copy(h, source, destination, true, async () => {
        if (++checks === 2) {
          renameSync(original, detached);
          if (which.endsWith('parent')) {
            mkdirSync(original);
            writeFileSync(join(original, which === 'source parent' ? 'safe.txt' : 'copy.txt'), 'replacement sentinel');
          } else writeFileSync(original, 'replacement sentinel');
        }
        return h.grant;
      });
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_ATTACHMENT_CHANGED') });
      const replaced = which.startsWith('source') ? source : destination;
      expect(fs.readFileSync(replaced, 'utf8')).toBe('replacement sentinel');
      const formerlyAttached = which.endsWith('parent') ? join(detached, which === 'source parent' ? 'safe.txt' : 'copy.txt') : detached;
      expect(fs.readFileSync(formerlyAttached, 'utf8')).toBe(which.startsWith('source') ? 'deep content' : 'destination sentinel');
      if (which.startsWith('source')) expect(fs.readFileSync(destination, 'utf8')).toBe('destination sentinel');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
    }
  });

  it('refuses a competing destination inserted at the actual create/copy call, never clobbering it', async () => {
    const h = fixture();
    const absolute = join(h.root, 'nested/collision.bin');
    const originalOpen = fs.openSync;
    const originalCopy = fs.copyFileSync;
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    let collided = false;
    function collide() {
      if (!collided) {
        collided = true;
        writeFileSync(absolute, 'competitor sentinel');
      }
    }
    // Reproduce the actual baseline copyFileSync race, but also inject at the
    // exclusive create boundary of a descriptor implementation. A test that
    // only spies on a new code path would not demonstrate the original bug.
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      if (typeof path === 'string' && path.endsWith('/collision.bin') &&
          typeof flags === 'number' && (flags & fs.constants.O_CREAT) !== 0) {
        collide();
      }
      return originalOpen(path, flags, mode);
    });
    const copySpy = vi.spyOn(fs, 'copyFileSync').mockImplementation((src, dest, mode) => {
      if (typeof dest === 'string' && dest.endsWith('/collision.bin')) collide();
      return originalCopy(src, dest, mode);
    });
    syncBuiltinESMExports();
    try {
      const result = await copy(h, 'binary', 'nested/collision.bin');
      expect(collided).toBe(true);
      expect(fs.readFileSync(absolute, 'utf8')).toBe('competitor sentinel');
      expect(result.ok).toBe(false);
      expect(result.execution).not.toBe('outcome_uncertain');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
    } finally {
      openSpy.mockRestore();
      copySpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('reports uncertainty when the destination is replaced after copying without touching its replacement', async () => {
    const h = fixture();
    const absolute = join(h.root, 'nested/copied.txt');
    const detached = join(h.parent, 'copied.txt');
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await copy(h, 'safe.txt', absolute, false, async () => {
      if (++checks === 3) {
        renameSync(absolute, detached);
        writeFileSync(absolute, 'replacement sentinel');
      }
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
    expect(result.data).toBeUndefined();
    expect(fs.readFileSync(absolute, 'utf8')).toBe('replacement sentinel');
    expect(fs.readFileSync(detached, 'utf8')).toBe('authoritative sentinel\nsecond line');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });

  it('rejects aliases, special entries and same-inode overwrite; preserves hard denials and unmanaged directory copy', async () => {
    const h = fixture();
    const fdCount = fs.readdirSync('/proc/self/fd').length;
    const safe = join(h.root, 'safe.txt');
    expect(await copy(h, 'safe.txt', 'safe.txt', true)).toMatchObject({
      ok: false, error: expect.stringContaining('WORKSPACE_ROOT_COPY_SAME_FILE'),
    });
    symlinkSync(safe, join(h.root, 'alias'));
    symlinkSync(join(h.root, 'nested'), join(h.root, 'nested-alias'), 'dir');
    fs.linkSync(safe, join(h.root, 'hardlink'));
    expect(await copy(h, 'binary', 'hardlink', true)).toMatchObject({
      ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF'),
    });
    execFileSync('mkfifo', [join(h.root, 'fifo')]);
    for (const path of ['alias', 'fifo']) {
      expect(await copy(h, path, 'copy')).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_ROOT_UNSAFE_LEAF') });
      expect(fs.existsSync(join(h.root, 'copy'))).toBe(false);
    }
    expect(await copy(h, 'nested', 'copy')).toMatchObject({ ok: false, error: expect.stringContaining('denied by policy') });
    expect(fs.existsSync(join(h.root, 'copy'))).toBe(false);
    expect(await copy(h, 'nested-alias/safe.txt', 'copy')).toMatchObject({ ok: false });
    expect(await copy(h, 'binary', 'alias', true)).toMatchObject({ ok: false });
    expect(await copy(h, 'binary', 'nested-alias/safe.txt', true)).toMatchObject({ ok: false });
    for (const target of ['safe.txt', 'hardlink']) {
      expect(await copy(h, 'safe.txt', target, true)).toMatchObject({ ok: false });
    }
    for (const path of ['.env', 'nested/.env']) {
      expect(await copy(h, path, 'copy')).toMatchObject({ ok: false, error: expect.stringContaining('denied by policy') });
      expect(await copy(h, 'binary', path, true)).toMatchObject({ ok: false, error: expect.stringContaining('denied by policy') });
    }
    expect(fs.readFileSync(safe, 'utf8')).toBe('authoritative sentinel\nsecond line');
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('nested content');
    expect(fs.readFileSync(join(h.root, '.env'), 'utf8')).toBe('denied sentinel');
    expect(fs.readFileSync(join(h.root, 'nested/.env'), 'utf8')).toBe('nested denied sentinel');
    // Keep unmanaged recursive copy of an ordinary directory compatible.
    mkdirSync(join(h.root, 'ordinary'));
    writeFileSync(join(h.root, 'ordinary/a'), Buffer.from([1, 0, 255]));
    expect(await h.registry.call('file_copy', { from: 'ordinary', to: 'ordinary-copy' })).toMatchObject({ ok: true, data: { directory: true } });
    expect(fs.readFileSync(join(h.root, 'ordinary-copy/a')).equals(Buffer.from([1, 0, 255]))).toBe(true);
    expect(fs.readdirSync('/proc/self/fd').length).toBe(fdCount);
  });
});


describe.skipIf(!supportsBackend)('managed file_delete authority', () => {
  function remove(h: ReturnType<typeof fixture>, path: string,
    workspaceAttachment: NonNullable<ToolCallControl['workspaceAttachment']> = async () => h.grant) {
    return h.registry.callAgent('file_delete', { path }, { principal: h.principal, workspaceAttachment });
  }

  it('returns the missing-file contract for an absent leaf under an existing directory', async () => {
    const h = fixture('danger');
    const result = await remove(h, 'nested/missing.txt');
    expect(result).toMatchObject({ ok: false, error: 'File does not exist.' });
    expect(result.data).toBeUndefined();
  });

  it('requires a distinct admin and consumes approval once for a managed delete', async () => {
    const h = fixture();
    const path = 'nested/safe.txt';
    const target = join(h.root, path);
    const pending = await remove(h, path);
    expect(pending).toMatchObject({ ok: false, approvalId: expect.any(String) });
    expect(fs.readFileSync(target, 'utf8')).toBe('nested content');

    const approval = { id: pending.approvalId, scope: 'once' };
    expect(await h.registry.call('approval_approve', approval, {
      principal: { id: h.principal.id, role: 'admin' },
    })).toMatchObject({ ok: false, error: expect.stringMatching(/cannot approve its own request/i) });
    expect(fs.readFileSync(target, 'utf8')).toBe('nested content');

    const admin = { id: 'principal:delete-approver', role: 'admin' } as const;
    expect(await h.registry.call('approval_approve', approval, { principal: admin }))
      .toMatchObject({ ok: true, data: { state: 'approved', approverId: admin.id } });
    expect(fs.readFileSync(target, 'utf8')).toBe('nested content');

    expect(await remove(h, path)).toMatchObject({ ok: true, data: { deleted: path } });
    expect(fs.existsSync(target)).toBe(false);

    writeFileSync(target, 'recreated content');
    const replay = await remove(h, path);
    expect(replay).toMatchObject({ ok: false, approvalId: expect.any(String) });
    expect(replay.approvalId).not.toBe(pending.approvalId);
    expect(fs.readFileSync(target, 'utf8')).toBe('recreated content');
  });

  it.each([
    { directory: 'root', phase: 'before', check: 2 },
    { directory: 'parent', phase: 'before', check: 2 },
    { directory: 'root', phase: 'after', check: 3 },
    { directory: 'parent', phase: 'after', check: 3 },
  ])('withholds success when the $directory drifts $phase unlink', async ({ directory, phase, check }) => {
    const h = fixture('danger');
    const path = 'nested/safe.txt';
    const target = join(h.root, path);
    const moved = join(h.parent, 'detached');
    const swappedDir = directory === 'root' ? h.root : join(h.root, 'nested');
    const movedTarget = join(moved, directory === 'root' ? path : 'safe.txt');
    const count = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;

    const result = await remove(h, path, async () => {
      if (++checks === check) {
        renameSync(swappedDir, moved);
        mkdirSync(join(h.root, 'nested'), { recursive: true });
        writeFileSync(target, 'replacement sentinel');
      }
      return h.grant;
    });

    expect(checks).toBe(check);
    expect(result).toMatchObject({ ok: false });
    expect(result.data).toBeUndefined();
    expect(fs.readFileSync(target, 'utf8')).toBe('replacement sentinel');
    if (phase === 'before') {
      expect(result.error).toContain('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
      expect(result.execution).not.toBe('outcome_uncertain');
      expect(fs.readFileSync(movedTarget, 'utf8')).toBe('nested content');
    } else {
      expect(result.execution).toBe('outcome_uncertain');
      expect(fs.existsSync(movedTarget)).toBe(false);
    }
    expect(fs.readdirSync('/proc/self/fd').length).toBe(count);
  });

  it('rejects an in-root alias without deleting its target', async () => {
    const h = fixture('danger');
    symlinkSync('safe.txt', join(h.root, 'alias'));
    const result = await remove(h, 'alias');
    expect(result).toMatchObject({ ok: false });
    expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toContain('authoritative sentinel');
    expect(fs.lstatSync(join(h.root, 'alias')).isSymbolicLink()).toBe(true);
  });

  it('refuses a replacement leaf during the pre-mutation authority check', async () => {
    const h = fixture('danger');
    const target = join(h.root, 'nested/safe.txt');
    const detached = join(h.parent, 'detached');
    let checks = 0;
    const result = await remove(h, 'nested/safe.txt', async () => {
      if (++checks === 2) {
        renameSync(target, detached);
        writeFileSync(target, 'replacement sentinel');
      }
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false });
    expect(fs.readFileSync(target, 'utf8')).toBe('replacement sentinel');
    expect(fs.readFileSync(detached, 'utf8')).toBe('nested content');
  });

  it('deletes a regular nested leaf and closes held descriptors', async () => {
    const h = fixture('danger');
    const count = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    expect(await remove(h, 'nested/safe.txt', async () => { checks++; return h.grant; }))
      .toMatchObject({ ok: true, data: { deleted: 'nested/safe.txt' } });
    expect(checks).toBe(3);
    expect(fs.existsSync(join(h.root, 'nested/safe.txt'))).toBe(false);
    expect(fs.readdirSync('/proc/self/fd').length).toBe(count);
  });

  it('rejects hard-denied paths, hardlinks and intermediate aliases', async () => {
    const h = fixture('danger');
    fs.linkSync(join(h.root, 'safe.txt'), join(h.root, 'hardlink'));
    symlinkSync('nested', join(h.root, 'nested-alias'));
    for (const path of ['.env', 'hardlink', 'nested-alias/safe.txt']) {
      expect(await remove(h, path)).toMatchObject({ ok: false });
    }
    expect(fs.readFileSync(join(h.root, '.env'), 'utf8')).toBe('denied sentinel');
    expect(fs.existsSync(join(h.root, 'hardlink'))).toBe(true);
    expect(fs.existsSync(join(h.root, 'safe.txt'))).toBe(true);
    expect(fs.readFileSync(join(h.root, 'nested/safe.txt'), 'utf8')).toBe('nested content');
  });

  it('does not unlink when authority is revoked before mutation', async () => {
    const h = fixture('danger');
    let checks = 0;
    expect(await remove(h, 'safe.txt', async () => {
      if (++checks === 2) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    })).toMatchObject({ ok: false, error: expect.stringContaining('WORKSPACE_BINDING_STALE') });
    expect(fs.readFileSync(join(h.root, 'safe.txt'), 'utf8')).toContain('authoritative sentinel');
  });

  it('withholds success if a competing leaf appears after unlink', async () => {
    const h = fixture('danger');
    const target = join(h.root, 'nested/safe.txt');
    const count = fs.readdirSync('/proc/self/fd').length;
    let checks = 0;
    const result = await remove(h, 'nested/safe.txt', async () => {
      if (++checks === 3) writeFileSync(target, 'replacement sentinel');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
    expect(result.data).toBeUndefined();
    expect(fs.readFileSync(target, 'utf8')).toBe('replacement sentinel');
    expect(fs.readdirSync('/proc/self/fd').length).toBe(count);
  });

  it('reports uncertain outcome when authority is revoked after unlink', async () => {
    const h = fixture('danger');
    let checks = 0;
    const result = await remove(h, 'nested/safe.txt', async () => {
      if (++checks === 3) throw new Error('WORKSPACE_BINDING_STALE');
      return h.grant;
    });
    expect(result).toMatchObject({ ok: false, execution: 'outcome_uncertain' });
    expect(result.data).toBeUndefined();
    expect(fs.existsSync(join(h.root, 'nested/safe.txt'))).toBe(false);
  });
});
