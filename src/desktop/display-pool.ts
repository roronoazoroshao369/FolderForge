import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

export interface DisplayLease {
  id: string;
  ownerId: string;
  display: string; // e.g. ":100" or "native:0"
  kind: 'xvfb' | 'native';
  width: number;
  height: number;
  pid?: number;
  runtimeDir: string;
  env: Record<string, string>; // DISPLAY, XDG_RUNTIME_DIR, XAUTHORITY (when set)
  createdAt: string;
  expiresAt: string;
}

export interface SpawnedDisplayProcess {
  readonly pid?: number | undefined;
  readonly exitCode?: number | null | undefined;
  readonly killed?: boolean | undefined;
  kill?(signal?: NodeJS.Signals | number): boolean;
  unref?(): void;
  once?(event: 'exit' | 'error', listener: (...args: unknown[]) => void): unknown;
}

export interface DisplayPoolDeps {
  platform?: NodeJS.Platform;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    options: { env: NodeJS.ProcessEnv; stdio: 'ignore' },
  ) => SpawnedDisplayProcess;
  killProcess?: (pid: number, signal?: NodeJS.Signals | number) => void;
  whichBinary?: (name: string) => string | null;
  now?: () => number;
  baseTmpDir?: string;
  startupCheckMs?: number;
  minDisplayNum?: number;
  maxDisplayNum?: number;
  maxNativeConcurrent?: number;
  defaultTtlMs?: number;
  maxTtlMs?: number;
  nativeAuthorizedOwners?: ReadonlySet<string> | readonly string[];
}

export interface AllocateDisplayInput {
  ownerId: string;
  sessionId?: string;
  width?: number;
  height?: number;
  ttlMs?: number;
  preferNative?: boolean;
  mode?: 'auto' | 'xvfb' | 'native';
}

interface InternalLeaseRecord {
  lease: DisplayLease;
  sessionKey: string;
  displayNumber?: number;
  proc?: SpawnedDisplayProcess;
}

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 720;
const MIN_DIMENSION = 320;
const MAX_WIDTH = 7680;
const MIN_HEIGHT = 240;
const MAX_HEIGHT = 4320;
const DEFAULT_TTL_MS = 900_000; // 15 minutes
const MIN_TTL_MS = 1_000;
const MAX_TTL_MS = 86_400_000; // 24 hours
const MIN_DISPLAY_NUM = 100;
const MAX_DISPLAY_NUM = 199;

function defaultWhichBinary(name: string): string | null {
  if (!name || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    return null;
  }
  const rawPath = process.env.PATH ?? '';
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, `${name}${suffix}`);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        /* continue scanning PATH */
      }
    }
  }
  return null;
}

function defaultSpawnProcess(
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdio: 'ignore' },
): SpawnedDisplayProcess {
  const child = spawn(command, [...args], {
    env: options.env,
    stdio: 'ignore',
    detached: false,
    windowsHide: true,
  });
  child.unref();
  return child;
}

function defaultKillProcess(pid: number, signal: NodeJS.Signals | number = 'SIGTERM'): void {
  process.kill(pid, signal);
}

/**
 * Encode a binary Xauthority entry (FamilyWild = 0xffff, MIT-MAGIC-COOKIE-1)
 * understood directly by `Xvfb -auth <file>` and X11 clients without invoking `xauth`.
 */
function buildXauthorityRecord(displayNum: number, cookie: Buffer): Buffer {
  const displayBytes = Buffer.from(String(displayNum), 'ascii');
  const protoBytes = Buffer.from('MIT-MAGIC-COOKIE-1', 'ascii');
  const totalLength =
    2 + // family (uint16BE)
    2 + 0 + // address length + address (empty for FamilyWild)
    2 + displayBytes.byteLength +
    2 + protoBytes.byteLength +
    2 + cookie.byteLength;
  const buf = Buffer.alloc(totalLength);
  let offset = 0;
  buf.writeUInt16BE(0xffff, offset);
  offset += 2;
  buf.writeUInt16BE(0, offset);
  offset += 2;
  buf.writeUInt16BE(displayBytes.byteLength, offset);
  offset += 2;
  displayBytes.copy(buf, offset);
  offset += displayBytes.byteLength;
  buf.writeUInt16BE(protoBytes.byteLength, offset);
  offset += 2;
  protoBytes.copy(buf, offset);
  offset += protoBytes.byteLength;
  buf.writeUInt16BE(cookie.byteLength, offset);
  offset += 2;
  cookie.copy(buf, offset);
  return buf;
}

function cloneLease(lease: DisplayLease): DisplayLease {
  return {
    ...lease,
    env: { ...lease.env },
  };
}

function validateDimension(value: number | undefined, fallback: number, min: number, max: number, label: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < min || resolved > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  }
  return resolved;
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

export class VirtualDisplayPool {
  private readonly leases = new Map<string, InternalLeaseRecord>();
  private readonly activeDisplayNumbers = new Set<number>();
  private readonly platform: NodeJS.Platform;
  private readonly spawnProcess: NonNullable<DisplayPoolDeps['spawnProcess']>;
  private readonly killProcess: NonNullable<DisplayPoolDeps['killProcess']>;
  private readonly whichBinary: NonNullable<DisplayPoolDeps['whichBinary']>;
  private readonly hasCustomSpawn: boolean;
  private readonly now: () => number;
  private readonly baseTmpDir: string;
  private readonly startupCheckMs: number;
  private readonly minDisplayNum: number;
  private readonly maxDisplayNum: number;
  private readonly maxNativeConcurrent: number;
  private readonly defaultTtlMs: number;
  private readonly maxTtlMs: number;
  private readonly nativeAuthorizedOwners: ReadonlySet<string> | null;
  private allocationQueue: Promise<void> = Promise.resolve();

  constructor(deps: DisplayPoolDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.hasCustomSpawn = deps.spawnProcess !== undefined;
    this.spawnProcess = deps.spawnProcess ?? defaultSpawnProcess;
    this.killProcess = deps.killProcess ?? defaultKillProcess;
    this.whichBinary =
      deps.whichBinary ??
      (this.hasCustomSpawn ? (name: string) => name : defaultWhichBinary);
    this.now = deps.now ?? (() => Date.now());
    this.baseTmpDir = deps.baseTmpDir ?? tmpdir();
    this.startupCheckMs = deps.startupCheckMs ?? (this.hasCustomSpawn ? 5 : 25);
    this.minDisplayNum = deps.minDisplayNum ?? MIN_DISPLAY_NUM;
    this.maxDisplayNum = deps.maxDisplayNum ?? MAX_DISPLAY_NUM;
    const envNativeMax = Number(process.env.FOLDERFORGE_MAX_NATIVE_CONCURRENT);
    const defaultNativeMax =
      Number.isSafeInteger(envNativeMax) && envNativeMax >= 1 && envNativeMax <= 1024
        ? envNativeMax
        : 1;
    this.maxNativeConcurrent = deps.maxNativeConcurrent ?? defaultNativeMax;
    this.defaultTtlMs = deps.defaultTtlMs ?? DEFAULT_TTL_MS;
    this.maxTtlMs = deps.maxTtlMs ?? MAX_TTL_MS;
    this.nativeAuthorizedOwners = deps.nativeAuthorizedOwners
      ? new Set(deps.nativeAuthorizedOwners)
      : null;
  }

  async allocate(input: AllocateDisplayInput): Promise<DisplayLease> {
    // Serialize seat allocation so parallel callers never race on :100 or native:0.
    const prev = this.allocationQueue;
    let releaseLock!: () => void;
    this.allocationQueue = new Promise<void>((r) => {
      releaseLock = r;
    });
    await prev;
    try {
      return await this.allocateInternal(input);
    } finally {
      releaseLock();
    }
  }

  private async allocateInternal(input: AllocateDisplayInput): Promise<DisplayLease> {
    const ownerId = input.ownerId.trim();
    if (!ownerId || ownerId.includes('\0') || ownerId.length > 256) {
      throw new Error('ownerId must be a non-empty string up to 256 characters.');
    }
    const sessionPart = input.sessionId?.trim();
    if (sessionPart !== undefined && sessionPart.includes('\0')) {
      throw new Error('sessionId must not contain NUL characters.');
    }
    const width = validateDimension(input.width, DEFAULT_WIDTH, MIN_DIMENSION, MAX_WIDTH, 'width');
    const height = validateDimension(input.height, DEFAULT_HEIGHT, MIN_HEIGHT, MAX_HEIGHT, 'height');
    const ttlMs = input.ttlMs ?? this.defaultTtlMs;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < MIN_TTL_MS || ttlMs > this.maxTtlMs) {
      throw new Error(`ttlMs must be an integer between ${MIN_TTL_MS} and ${this.maxTtlMs}.`);
    }

    await this.pruneExpired();

    const requestedNative = input.mode === 'native' || input.preferNative === true;
    const requestedXvfb = input.mode === 'xvfb';
    const useNative =
      requestedNative || (!requestedXvfb && this.platform !== 'linux');

    if (useNative) {
      return this.allocateNativeLease({
        ownerId,
        sessionKey: sessionPart ? `${ownerId}::${sessionPart}` : ownerId,
        width,
        height,
        ttlMs,
        explicitRequest: requestedNative,
      });
    }

    return this.allocateXvfbLease({
      ownerId,
      sessionKey: sessionPart ? `${ownerId}::${sessionPart}` : ownerId,
      width,
      height,
      ttlMs,
    });
  }

  private allocateNativeLease(params: {
    ownerId: string;
    sessionKey: string;
    width: number;
    height: number;
    ttlMs: number;
    explicitRequest: boolean;
  }): DisplayLease {
    if (
      params.explicitRequest &&
      this.nativeAuthorizedOwners !== null &&
      !this.nativeAuthorizedOwners.has('*') &&
      !this.nativeAuthorizedOwners.has(params.ownerId)
    ) {
      throw new Error(
        `Principal "${params.ownerId}" is not authorized to acquire a native host display seat.`,
      );
    }

    const activeNative = [...this.leases.values()].filter(
      (record) => record.lease.kind === 'native' && !this.isExpired(record.lease),
    );
    if (activeNative.length >= this.maxNativeConcurrent) {
      const holder = activeNative[0]?.lease;
      throw new Error(
        `Native display seat lock is already held by "${holder?.ownerId ?? 'unknown'}" (lease ${holder?.id ?? 'active'}); concurrent native desktop input is denied.`,
      );
    }

    const leaseId = `disp_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const runtimeDir = this.createSeatRuntimeDir(leaseId);
    const xdgRuntimeDir = join(runtimeDir, 'xdg');
    mkdirSync(xdgRuntimeDir, { recursive: true, mode: 0o700 });
    this.chmodPosix(xdgRuntimeDir, 0o700);

    const display =
      this.platform === 'linux' && process.env.DISPLAY
        ? process.env.DISPLAY
        : 'native:0';
    const createdMs = this.now();
    const lease: DisplayLease = {
      id: leaseId,
      ownerId: params.ownerId,
      display,
      kind: 'native',
      width: params.width,
      height: params.height,
      runtimeDir,
      env: {
        DISPLAY: display,
        XDG_RUNTIME_DIR: xdgRuntimeDir,
      },
      createdAt: new Date(createdMs).toISOString(),
      expiresAt: new Date(createdMs + params.ttlMs).toISOString(),
    };

    this.leases.set(leaseId, {
      lease,
      sessionKey: params.sessionKey,
    });
    return cloneLease(lease);
  }

  private async allocateXvfbLease(params: {
    ownerId: string;
    sessionKey: string;
    width: number;
    height: number;
    ttlMs: number;
  }): Promise<DisplayLease> {
    if (this.platform !== 'linux') {
      throw new Error(`Xvfb virtual displays are only supported on Linux (current platform: ${this.platform}).`);
    }
    const xvfbBin = this.whichBinary('Xvfb');
    if (!xvfbBin) {
      throw new Error('Xvfb binary not found on PATH; install xvfb or request a scoped native display seat.');
    }

    const displayNum = this.pickFreeDisplayNumber();
    const display = `:${displayNum}`;
    const leaseId = `disp_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const runtimeDir = this.createSeatRuntimeDir(leaseId);
    const xdgRuntimeDir = join(runtimeDir, 'xdg');
    const cookieFile = join(runtimeDir, 'Xauthority');

    try {
      mkdirSync(xdgRuntimeDir, { recursive: true, mode: 0o700 });
      this.chmodPosix(xdgRuntimeDir, 0o700);

      const cookieBytes = randomBytes(16);
      const authPayload = buildXauthorityRecord(displayNum, cookieBytes);
      writeFileSync(cookieFile, authPayload, { mode: 0o600 });
      this.chmodPosix(cookieFile, 0o600);

      const env: Record<string, string> = {
        DISPLAY: display,
        XDG_RUNTIME_DIR: xdgRuntimeDir,
        XAUTHORITY: cookieFile,
      };
      const argv = [
        display,
        '-screen',
        '0',
        `${params.width}x${params.height}x24`,
        '-nolisten',
        'tcp',
        '-noreset',
        '-auth',
        cookieFile,
      ];

      let spawnError: unknown;
      let exitedEarly = false;
      const proc = this.spawnProcess(xvfbBin, argv, {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          ...env,
        },
        stdio: 'ignore',
      });

      proc.once?.('error', (err) => {
        spawnError = err;
      });
      proc.once?.('exit', () => {
        exitedEarly = true;
      });

      await delay(this.startupCheckMs);

      if (spawnError !== undefined) {
        throw spawnError instanceof Error ? spawnError : new Error(String(spawnError));
      }
      if (
        exitedEarly ||
        proc.killed === true ||
        (proc.exitCode !== undefined && proc.exitCode !== null)
      ) {
        throw new Error(`Xvfb exited prematurely while starting display ${display}.`);
      }

      this.activeDisplayNumbers.add(displayNum);
      const createdMs = this.now();
      const lease: DisplayLease = {
        id: leaseId,
        ownerId: params.ownerId,
        display,
        kind: 'xvfb',
        width: params.width,
        height: params.height,
        ...(proc.pid !== undefined ? { pid: proc.pid } : {}),
        runtimeDir,
        env,
        createdAt: new Date(createdMs).toISOString(),
        expiresAt: new Date(createdMs + params.ttlMs).toISOString(),
      };

      this.leases.set(leaseId, {
        lease,
        sessionKey: params.sessionKey,
        displayNumber: displayNum,
        proc,
      });
      return cloneLease(lease);
    } catch (error) {
      rmSync(runtimeDir, { recursive: true, force: true });
      throw error;
    }
  }

  private pickFreeDisplayNumber(): number {
    for (let num = this.minDisplayNum; num <= this.maxDisplayNum; num += 1) {
      if (this.activeDisplayNumbers.has(num)) continue;
      if (!this.hasCustomSpawn && existsSync(`/tmp/.X${num}-lock`)) continue;
      return num;
    }
    throw new Error(
      `VirtualDisplayPool exhausted: all display numbers :${this.minDisplayNum}..:${this.maxDisplayNum} are in use.`,
    );
  }

  private createSeatRuntimeDir(leaseId: string): string {
    const rootDir = join(this.baseTmpDir, 'folderforge-displays');
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    const seatDir = join(rootDir, leaseId);
    mkdirSync(seatDir, { recursive: true, mode: 0o700 });
    this.chmodPosix(seatDir, 0o700);
    return seatDir;
  }

  private chmodPosix(targetPath: string, mode: number): void {
    if (this.platform !== 'win32' && process.platform !== 'win32') {
      try {
        chmodSync(targetPath, mode);
      } catch {
        /* ignore chmod errors on synthetic filesystems */
      }
    }
  }

  private isExpired(lease: DisplayLease): boolean {
    return Date.parse(lease.expiresAt) <= this.now();
  }

  get(id: string): DisplayLease | undefined {
    const record = this.leases.get(id);
    if (!record) return undefined;
    if (this.isExpired(record.lease)) return undefined;
    return cloneLease(record.lease);
  }

  list(ownerId?: string): DisplayLease[] {
    const trimmedOwner = ownerId?.trim();
    const out: DisplayLease[] = [];
    for (const record of this.leases.values()) {
      if (this.isExpired(record.lease)) continue;
      if (trimmedOwner !== undefined && trimmedOwner !== '' && record.lease.ownerId !== trimmedOwner) {
        continue;
      }
      out.push(cloneLease(record.lease));
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  async release(id: string, ownerId?: string): Promise<boolean> {
    const record = this.leases.get(id);
    if (!record) return false;
    if (ownerId !== undefined && record.lease.ownerId !== ownerId) {
      throw new Error(
        `Display lease "${id}" is owned by "${record.lease.ownerId}" and cannot be released by "${ownerId}".`,
      );
    }
    this.destroyRecord(id, record);
    return true;
  }

  async pruneExpired(): Promise<number> {
    let pruned = 0;
    for (const [id, record] of [...this.leases.entries()]) {
      if (this.isExpired(record.lease)) {
        this.destroyRecord(id, record);
        pruned += 1;
      }
    }
    return pruned;
  }

  async closeAll(): Promise<void> {
    for (const [id, record] of [...this.leases.entries()]) {
      this.destroyRecord(id, record);
    }
  }

  private destroyRecord(id: string, record: InternalLeaseRecord): void {
    this.leases.delete(id);
    if (record.displayNumber !== undefined) {
      this.activeDisplayNumbers.delete(record.displayNumber);
    }
    if (record.lease.pid !== undefined) {
      try {
        this.killProcess(record.lease.pid, 'SIGTERM');
      } catch {
        /* process may have already exited */
      }
    } else if (record.proc?.kill) {
      try {
        record.proc.kill('SIGTERM');
      } catch {
        /* process may have already exited */
      }
    }
    try {
      rmSync(record.lease.runtimeDir, { recursive: true, force: true });
    } catch {
      /* best-effort runtime dir cleanup */
    }
  }
}
