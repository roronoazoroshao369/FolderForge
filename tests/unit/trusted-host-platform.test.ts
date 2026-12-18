import { describe, expect, it, vi } from 'vitest';
import {
  checkLocalTerminal,
  detectConsentPlatform,
  requireSupportedLocalPlatform,
} from '../../src/operator/trusted-host-platform.js';
import { defaultHostConsentRoot, validateLinuxOperatorBase } from '../../src/operator/trusted-host-cli.js';
import { mkdtempSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { operatorStateOutsideProjects } from '../../src/operator/trusted-host-scope.js';
import { linuxOperatorTestHostQualified } from '../fixtures/linux-operator-test-host.js';

// Only sentinel fixture paths are synthetic. Calls for the real /var/tmp,
// linked paths, and ordinary fixture files still use the real filesystem.
const syntheticStats = vi.hoisted(() => new Map<string, {
  uid: number;
  mode: number;
  directory: boolean;
  symlink: boolean;
} | null>());

vi.mock('node:fs', async (loadOriginal) => {
  const real = await loadOriginal<typeof import('node:fs')>();
  return {
    ...real,
    lstatSync(...args: Parameters<typeof real.lstatSync>) {
      const path = args[0];
      if (typeof path === 'string' && syntheticStats.has(path)) {
        const stat = syntheticStats.get(path);
        if (!stat) throw new Error('Synthetic lstat failure');
        return {
          uid: stat.uid,
          mode: stat.mode,
          isDirectory: () => stat.directory,
          isSymbolicLink: () => stat.symlink,
        };
      }
      return real.lstatSync(...args);
    },
  };
});

describe('host operator consent platform boundary', () => {
  it('distinguishes macOS, Linux and unsupported platforms', () => {
    expect(detectConsentPlatform('darwin')).toBe('darwin');
    expect(detectConsentPlatform('linux')).toBe('linux');
    expect(detectConsentPlatform('win32')).toBe('unsupported');
    expect(detectConsentPlatform('freebsd')).toBe('unsupported');
  });

  it('fails closed on unsupported platforms', () => {
    expect(() => requireSupportedLocalPlatform('win32')).toThrow('LOCAL_CONFIRMATION_UNAVAILABLE');
    expect(() => requireSupportedLocalPlatform('unknown')).toThrow('LOCAL_CONFIRMATION_UNAVAILABLE');
    expect(() => requireSupportedLocalPlatform('darwin')).not.toThrow();
    expect(() => requireSupportedLocalPlatform('linux')).not.toThrow();
  });

  it.skipIf(process.platform !== 'linux')('uses a separate Linux operator root only on a qualified host', () => {
    if (!linuxOperatorTestHostQualified()) {
      expect(() => defaultHostConsentRoot()).toThrow('UNSAFE_LINUX_OPERATOR_PARENT');
      return;
    }
    const consentRoot = defaultHostConsentRoot();
    const uid = process.getuid?.();
    expect(uid).toEqual(expect.any(Number));
    expect(consentRoot).toBe(`/var/tmp/folderforge-operator-consent-${uid}`);
    expect(consentRoot.startsWith(process.env.HOME ?? '/home/')).toBe(false);
    expect(operatorStateOutsideProjects(consentRoot, [homedir()])).toBe(true);
  });

  it.skipIf(process.platform !== 'linux')('classifies the real Linux state parent and rejects a symlink and a private nonsticky directory', () => {
    const validate = () => validateLinuxOperatorBase('/var/tmp');
    if (linuxOperatorTestHostQualified()) expect(validate).not.toThrow();
    else expect(validate).toThrow('UNSAFE_LINUX_OPERATOR_PARENT');
    const tmp = mkdtempSync(join(tmpdir(), 'ff-linux-parent-test-'));
    try {
      const symlink = join(tmp, 'link');
      symlinkSync('/var/tmp', symlink);
      expect(() => validateLinuxOperatorBase(symlink)).toThrow('UNSAFE_LINUX_OPERATOR_PARENT');
      expect(() => validateLinuxOperatorBase(tmp)).toThrow('UNSAFE_LINUX_OPERATOR_PARENT');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  const safe = { uid: 0, mode: 0o1777, directory: true, symlink: false };
  it.each([
    { name: 'root-owned sticky writable directory', stat: safe, accepted: true },
    { name: 'wrong owner', stat: { ...safe, uid: 1000 }, accepted: false },
    { name: 'no sticky bit', stat: { ...safe, mode: 0o0777 }, accepted: false },
    { name: 'no world write', stat: { ...safe, mode: 0o1775 }, accepted: false },
    { name: 'symlink', stat: { ...safe, symlink: true }, accepted: false },
    { name: 'non-directory', stat: { ...safe, directory: false }, accepted: false },
    { name: 'missing or unreadable', stat: null, accepted: false },
  ])('requires qualified synthetic metadata: $name', ({ name, stat, accepted }) => {
    const path = `folderforge:synthetic-linux-state-parent:${name}`;
    syntheticStats.set(path, stat);
    try {
      const validate = () => validateLinuxOperatorBase(path);
      if (accepted) expect(validate).not.toThrow();
      else expect(validate).toThrow('UNSAFE_LINUX_OPERATOR_PARENT');
    } finally {
      syntheticStats.delete(path);
    }
  });

  it('requires both interactive input and output, never silently grants over a pipe', () => {
    expect(() => checkLocalTerminal({ stdinIsTTY: false, stdoutIsTTY: true })).toThrow('LOCAL_TERMINAL_REQUIRED');
    expect(() => checkLocalTerminal({ stdinIsTTY: true, stdoutIsTTY: false })).toThrow('LOCAL_TERMINAL_REQUIRED');
    expect(() => checkLocalTerminal({ stdinIsTTY: true, stdoutIsTTY: true })).not.toThrow();
  });
});
