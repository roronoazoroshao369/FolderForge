import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PathPolicy } from '../../src/policy/path-policy.js';
import { isLocalFleetFilesystem, linuxFleetRuntimeEpoch } from '../../src/provisioner/fleet-runtime-proof.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { withLegacyFleetRuntime } from '../fixtures/fleet-legacy-runtime.js';

describe('Fleet recovery trust boundary', () => {
  it('requires a supported local filesystem, not NFS, SMB, overlay, tmpfs or unknown types', () => {
    for (const local of [0xef53, 0x58465342, 0x9123683e]) expect(isLocalFleetFilesystem(local)).toBe(true);
    for (const other of [0x6969, 0xff534d42, 0x794c7630, 0x01021994, 0]) {
      expect(isLocalFleetFilesystem(other)).toBe(false);
    }
  });

  it('retains a real native same-boot observation even after a controller restart', async () => {
    await withLegacyFleetRuntime(async ({ root, id, port }) => {
      const supported = !!linuxFleetRuntimeEpoch(join(root, '.folderforge', 'fleet'));
      for (let i = 0; i < 2; i++) {
        const container = new Container(defaultConfig(root));
        expect(() => container.fleet.recoverRuntime(id, port)).toThrow(
          supported ? 'FLEET_RUNTIME_BOOT_WITNESS_RECORDED' : 'FLEET_RUNTIME_TEARDOWN_UNVERIFIED');
        expect(container.fleet.hasVerifiedRuntimeRecovery(id)).toBe(false);
      }
    });
  });

  it('reserves control files even if workspace deny globs are replaced', async () => {
    await withLegacyFleetRuntime(async ({ root, id }) => {
      const policy = new PathPolicy([root], []);
      for (const path of ['fleet.json', 'fleet.json.random.tmp', 'fleet', 'fleet-profile.journal',
        'fleet-profile.lock', 'fleet-profile.lock.reclaim', 'fleet/' + id + '.runtime-proof.json',
        'fleet/' + id + '.openai-key', 'fleet/' + id + '.yaml']) {
        expect(policy.isDenied(join(root, '.folderforge', path), root)).toBe(true);
      }
      expect(policy.isDenied(join(root, 'fleet', 'docs.md'), root)).toBe(false);
      expect(policy.isDenied(join(root, '.folderforge', 'fleet-notes.md'), root)).toBe(false);
    });
  });

  it('does not admit native proof when the deployed control file exclusions are absent', async () => {
    await withLegacyFleetRuntime(async ({ root, id, port }) => {
      const config = defaultConfig(root);
      config.workspace.deniedGlobs = [];
      const container = new Container(config);
      expect(() => container.fleet.recoverRuntime(id, port)).toThrow('FLEET_RUNTIME_TEARDOWN_UNVERIFIED');
      expect(container.fleet.hasVerifiedRuntimeRecovery(id)).toBe(false);
    });
  });
});
