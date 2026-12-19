import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, statfsSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FleetInstance } from './fleet-manager.js';
import { readPrivateFleetFile, syncFleetDirectory, writePrivateFleetFile } from './fleet-profile-transaction.js';

export interface FleetRuntimeEpoch { host: string; boot: string }
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const refused = () => new Error('FLEET_RUNTIME_TEARDOWN_UNVERIFIED');
const recorded = 'FLEET_RUNTIME_BOOT_WITNESS_RECORDED';

/**
 * Host-local installations only. No timestamps, process scans, environment
 * overrides or request-provided boot/host IDs. A dashboard restart (or a
 * container restart under the same kernel) cannot prove prior children died.
 * Never persist or return machine identifiers in plaintext.
 */
// Known local disk filesystems: ext2/3/4, XFS, Btrfs. Unknown, shared,
// network-backed or ephemeral mounts do not establish local boot history.
export function isLocalFleetFilesystem(type: number): boolean {
  return [0xef53, 0x58465342, 0x9123683e].includes(type >>> 0);
}

export function linuxFleetRuntimeEpoch(dir: string): FleetRuntimeEpoch | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const local = lstatSync(dir);
    for (const path of [dir, dirname(dir), join(dirname(dir), 'fleet.json')]) {
      if (!isLocalFleetFilesystem(statfsSync(path).type) || lstatSync(path).dev !== local.dev) return undefined;
    }
    const source = '/proc/sys/kernel/random/boot_id';
    if (statfsSync(source).type !== 0x9fa0) return undefined; // procfs, not a substituted file
    for (const path of [source, '/etc/machine-id']) {
      const file = lstatSync(path);
      if (!file.isFile() || file.uid !== 0 || (file.mode & 0o022) !== 0) return undefined;
    }
    const machine = readFileSync('/etc/machine-id', 'utf8').trim();
    const boot = readFileSync(source, 'utf8').trim();
    if (!/^[0-9a-f]{32}$/.test(machine) || /^0+$/.test(machine) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(boot)) return undefined;
    return { host: digest('folderforge/host/' + machine), boot: digest('folderforge/boot/' + boot) };
  } catch { return undefined; }
}

interface Witness {
  version: 1;
  host: string;
  observedBoot: string;
  observedRecords: string[];
  verifiedBoot?: string;
  verifiedRecords?: string[];
}

/**
 * The owner's protected .folderforge/fleet directory (denied to workspace
 * tools) is the trust boundary, NOT a flag read from a caller or fleet.json.
 * Only the signed owner operation may create a witness. An observation is not
 * an attestation until a later, distinct Linux boot on this same installation.
 * The manager holds the shared Fleet writer lock for every mutation here.
 */
export class FleetRuntimeProof {
  constructor(
    private readonly dir: string,
    private readonly epoch: () => FleetRuntimeEpoch | undefined,
    private readonly protectedByPolicy: (id: string) => boolean,
  ) {}

  private path(id: string): string {
    if (!/^flt_[0-9a-f]{8}$/.test(id)) throw refused();
    return join(this.dir, id + '.runtime-proof.json');
  }

  private scope(): string {
    let reachable = 0o011;
    for (const folder of [dirname(dirname(this.dir)), dirname(this.dir), this.dir]) {
      const info = lstatSync(folder);
      if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw refused();
      // A 0700 parent also protects children created with group umask 0002.
      reachable &= info.mode;
      if ((info.mode & (reachable << 1)) !== 0) throw refused();
    }
    // Bind the witness to the local installation and exact control directory.
    return this.dir + ':' + lstatSync(this.dir, { bigint: true }).ino;
  }

  private read(id: string): Witness | undefined {
    const path = this.path(id);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile() || stat.size > 2048) throw refused();
    this.scope();
    const proof = JSON.parse(readPrivateFleetFile(path)) as Witness;
    const valid = (values: unknown) => Array.isArray(values) && values.length >= 1 &&
      values.length <= 2 && values.every(isDigest);
    if (proof.version !== 1 || !isDigest(proof.host) || !isDigest(proof.observedBoot) ||
        !valid(proof.observedRecords) || (proof.verifiedBoot !== undefined || proof.verifiedRecords !== undefined) &&
        (!isDigest(proof.verifiedBoot) || proof.verifiedBoot === proof.observedBoot ||
          !valid(proof.verifiedRecords))) throw refused();
    return proof;
  }

  private binding(record: FleetInstance, yaml?: string): string {
    const path = join(this.dir, record.id + '.yaml');
    if (!lstatSync(path).isFile()) throw refused();
    const keyFile = join(this.dir, record.id + '.openai-key');
    const keyInfo = lstatSync(keyFile, { throwIfNoEntry: false });
    if (keyInfo && !keyInfo.isFile()) throw refused();
    return digest(JSON.stringify([this.scope(), record, yaml ?? readPrivateFleetFile(path),
      keyInfo ? readPrivateFleetFile(keyFile) : null]));
  }

  private current(): FleetRuntimeEpoch {
    const epoch = this.epoch();
    if (!epoch || !isDigest(epoch.boot) || !isDigest(epoch.host)) throw refused();
    return epoch;
  }

  /** Caller also checks current raw inventory, active authorities and PIDs. */
  verified(record: FleetInstance): boolean {
    try {
      if (this.protectedByPolicy(record.id) !== true) return false;
      const proof = this.read(record.id);
      if (!proof?.verifiedRecords) return false;
      const epoch = this.current();
      return proof.host === epoch.host && proof.observedBoot !== epoch.boot &&
        proof.verifiedRecords.includes(this.binding(record));
    } catch { return false; }
  }

  pending(record: FleetInstance): boolean {
    try {
      if (this.protectedByPolicy(record.id) !== true) return false;
      const proof = this.read(record.id);
      return !!proof && proof.host === this.current().host &&
        proof.observedRecords.includes(this.binding(record));
    } catch { return false; }
  }

  /** Keep an unchanged legacy inventory on the initial observation. On a
   * subsequent boot, publish only the single matched row. A crash before the
   * inventory rename leaves the witnessed old row available for safe retry. */
  recover(snapshot: string, original: FleetInstance, cached: FleetInstance, next: FleetInstance): void {
    try {
      const { id } = original;
      if (this.protectedByPolicy(id) !== true) throw refused();
      const proof = this.read(id);
      const epoch = this.current();
      const statePath = join(dirname(this.dir), 'fleet.json');
      const raw = readPrivateFleetFile(statePath);
      const state = JSON.parse(raw) as { schemaVersion: number; instances: FleetInstance[] };
      if (state.schemaVersion !== 1 || JSON.stringify(state.instances) !== snapshot) throw refused();
      const prior = this.binding(original);
      const normalized = this.binding(cached);
      const path = this.path(id);
      if (proof && proof.host !== epoch.host) throw refused();
      if (!proof || !proof.observedRecords.includes(prior)) {
        const observation: Witness = {
          version: 1, host: epoch.host, observedBoot: epoch.boot, observedRecords: [prior, normalized],
        };
        writePrivateFleetFile(path, JSON.stringify(observation));
        throw new Error(recorded);
      }
      if (proof.observedBoot === epoch.boot) throw new Error(recorded);
      const verified = this.binding(next);
      writePrivateFleetFile(path, JSON.stringify({ ...proof, verifiedBoot: epoch.boot, verifiedRecords: [verified] }));
      if (readPrivateFleetFile(statePath) !== raw || this.binding(original) !== prior) throw refused();
      state.instances = state.instances.map(item => item.id === id ? next : item);
      writePrivateFleetFile(statePath, JSON.stringify(state, null, 2));
    } catch (error) {
      if (error instanceof Error && error.message === recorded) throw error;
      throw refused();
    }
  }

  /** Stage the only two outcomes of the guarded port journal. Neither a
   * rollback nor a roll-forward can authorize any other profile/generation. */
  preparePort(record: FleetInstance, yaml: string, port: number, updatedAt: string): void {
    if (!this.verified(record)) throw refused();
    const proof = this.read(record.id);
    if (!proof) throw refused();
    const after = yaml.replace(/^ {4}port: [0-9]+$/m, '    port: ' + port);
    const records = [this.binding(record, yaml), this.binding({ ...record, port, updatedAt }, after)];
    writePrivateFleetFile(this.path(record.id), JSON.stringify({ ...proof, verifiedRecords: records }));
  }

  /** Called before recording any new launch intent, even if spawning fails. */
  invalidate(id: string): void {
    const path = this.path(id);
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    if (this.protectedByPolicy(id) !== true) throw refused();
    this.read(id);
    unlinkSync(path);
    syncFleetDirectory(this.dir);
  }
}
