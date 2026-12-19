import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

export const BROKERED_CAPABILITIES = [
  'display',
  'desktop-input',
  'gpu',
  'blender',
  'godot',
  'media',
  'docker',
] as const;

export type BrokeredCapability = (typeof BROKERED_CAPABILITIES)[number];

export const MIN_CAPABILITY_TTL_MS = 1_000;
export const MAX_CAPABILITY_TTL_MS = 86_400_000; // 24 hours
export const DEFAULT_CAPABILITY_TTL_MS = 3_600_000; // 1 hour

export interface CapabilityConstraints {
  displayIds?: string[];
  allowedWindowIds?: string[];
  maxConcurrency?: number;
}

export interface CapabilityGrant {
  id: string;
  principalId: string;
  capabilities: BrokeredCapability[];
  constraints?: CapabilityConstraints;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
  reason?: string;
}

export interface CapabilityGrantView extends CapabilityGrant {
  expired: boolean;
  revoked: boolean;
  active: boolean;
}

export interface GrantCapabilityInput {
  principalId: string;
  capabilities: BrokeredCapability[];
  ttlMs?: number;
  constraints?: CapabilityConstraints;
  reason?: string;
}

export interface CapabilityCheckInput {
  principalId: string;
  capability: BrokeredCapability;
  displayId?: string;
  windowId?: string;
}

export interface CapabilityCheckResult {
  allowed: boolean;
  grantId?: string;
  reason?: string;
  expiresAt?: string;
  constraints?: CapabilityConstraints;
}

export interface ScopedCapabilityBrokerOptions {
  now?: () => number;
  defaultTtlMs?: number;
  maxTtlMs?: number;
  /** When true, broker enforcement is active even before the first grant is created. */
  enforce?: boolean;
}

interface PersistedGrantStore {
  version: 1;
  grants: CapabilityGrant[];
  digest: string;
}

const BrokeredCapabilitySchema = z.enum(BROKERED_CAPABILITIES);

const CapabilityConstraintsSchema = z
  .object({
    displayIds: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
    allowedWindowIds: z.array(z.string().trim().min(1).max(128)).max(256).optional(),
    maxConcurrency: z.number().int().min(1).max(64).optional(),
  })
  .strict();

const PersistedGrantSchema = z
  .object({
    id: z.string().regex(/^cap_[a-f0-9]{20}$/),
    principalId: z.string().trim().min(1).max(256),
    capabilities: z.array(BrokeredCapabilitySchema).min(1).max(16),
    constraints: CapabilityConstraintsSchema.optional(),
    createdAt: z.string().min(1),
    expiresAt: z.string().min(1),
    revokedAt: z.string().min(1).optional(),
    reason: z.string().max(1024).optional(),
  })
  .strict();

function normalizeConstraints(raw: unknown): CapabilityConstraints | undefined {
  if (raw === undefined) return undefined;
  const parsed = CapabilityConstraintsSchema.parse(raw);
  const displayIds = parsed.displayIds
    ? [...new Set(parsed.displayIds.map((d) => d.trim()).filter(Boolean))]
    : undefined;
  const allowedWindowIds = parsed.allowedWindowIds
    ? [...new Set(parsed.allowedWindowIds.map((w) => w.trim()).filter(Boolean))]
    : undefined;
  const maxConcurrency = parsed.maxConcurrency;
  if (
    displayIds === undefined &&
    allowedWindowIds === undefined &&
    maxConcurrency === undefined
  ) {
    return undefined;
  }
  return {
    ...(displayIds !== undefined ? { displayIds } : {}),
    ...(allowedWindowIds !== undefined ? { allowedWindowIds } : {}),
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
  };
}

function cloneGrant(grant: CapabilityGrant): CapabilityGrant {
  return {
    id: grant.id,
    principalId: grant.principalId,
    capabilities: [...grant.capabilities],
    ...(grant.constraints !== undefined
      ? {
          constraints: {
            ...(grant.constraints.displayIds !== undefined
              ? { displayIds: [...grant.constraints.displayIds] }
              : {}),
            ...(grant.constraints.allowedWindowIds !== undefined
              ? { allowedWindowIds: [...grant.constraints.allowedWindowIds] }
              : {}),
            ...(grant.constraints.maxConcurrency !== undefined
              ? { maxConcurrency: grant.constraints.maxConcurrency }
              : {}),
          },
        }
      : {}),
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
    ...(grant.revokedAt !== undefined ? { revokedAt: grant.revokedAt } : {}),
    ...(grant.reason !== undefined ? { reason: grant.reason } : {}),
  };
}

function computeStoreDigest(grants: readonly CapabilityGrant[]): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(grants)).digest('hex')}`;
}

function writeAtomicSync0600(targetPath: string, payload: string): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* ignore chmod on synthetic filesystems */
    }
  }
  const tempPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  let fd: number | undefined;
  try {
    fd = openSync(
      tempPath,
      constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY,
      0o600,
    );
    writeFileSync(fd, payload, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (process.platform !== 'win32') {
      chmodSync(tempPath, 0o600);
    }
    renameSync(tempPath, targetPath);
    if (process.platform !== 'win32') {
      chmodSync(targetPath, 0o600);
    }
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close error during cleanup */
      }
    }
    rmSync(tempPath, { force: true });
    throw error;
  }
}

export class ScopedCapabilityBroker {
  readonly persistPath: string;
  private readonly grants = new Map<string, CapabilityGrant>();
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private readonly maxTtlMs: number;
  private readonly alwaysEnforce: boolean;

  constructor(projectRoot: string, options: ScopedCapabilityBrokerOptions = {}) {
    this.persistPath = resolve(projectRoot, '.folderforge', 'capability-grants.json');
    this.now = options.now ?? (() => Date.now());
    this.maxTtlMs = options.maxTtlMs ?? MAX_CAPABILITY_TTL_MS;
    if (
      !Number.isSafeInteger(this.maxTtlMs) ||
      this.maxTtlMs < MIN_CAPABILITY_TTL_MS ||
      this.maxTtlMs > MAX_CAPABILITY_TTL_MS
    ) {
      throw new Error(
        `maxTtlMs must be an integer between ${MIN_CAPABILITY_TTL_MS} and ${MAX_CAPABILITY_TTL_MS}.`,
      );
    }
    this.defaultTtlMs = options.defaultTtlMs ?? Math.min(DEFAULT_CAPABILITY_TTL_MS, this.maxTtlMs);
    if (
      !Number.isSafeInteger(this.defaultTtlMs) ||
      this.defaultTtlMs < MIN_CAPABILITY_TTL_MS ||
      this.defaultTtlMs > this.maxTtlMs
    ) {
      throw new Error(
        `defaultTtlMs must be an integer between ${MIN_CAPABILITY_TTL_MS} and ${this.maxTtlMs}.`,
      );
    }
    this.alwaysEnforce = options.enforce === true;
    this.load();
  }

  /**
   * True when explicit capability-grant enforcement is active (either configured
   * with `enforce: true` or once any capability grant has been issued in this workspace).
   */
  isEnforcementActive(): boolean {
    return this.alwaysEnforce || this.grants.size > 0;
  }

  grant(input: GrantCapabilityInput): CapabilityGrant {
    const principalId = input.principalId.trim();
    if (!principalId || principalId.length > 256 || principalId.includes('\0')) {
      throw new Error('principalId must be "*" or a non-empty principal identifier.');
    }

    if (!Array.isArray(input.capabilities) || input.capabilities.length === 0) {
      throw new Error('capabilities must contain at least one BrokeredCapability.');
    }
    const capabilities = [
      ...new Set(input.capabilities.map((cap) => BrokeredCapabilitySchema.parse(cap))),
    ];

    const ttlMs = input.ttlMs ?? this.defaultTtlMs;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < MIN_CAPABILITY_TTL_MS || ttlMs > this.maxTtlMs) {
      throw new Error(
        `ttlMs must be a finite integer between ${MIN_CAPABILITY_TTL_MS} and ${this.maxTtlMs} ms.`,
      );
    }

    const constraints = normalizeConstraints(input.constraints);
    const reason = input.reason?.trim();
    if (reason !== undefined && reason.length > 1024) {
      throw new Error('reason must be at most 1024 characters.');
    }

    const createdMs = this.now();
    const createdAt = new Date(createdMs).toISOString();
    const expiresAt = new Date(createdMs + ttlMs).toISOString();
    const record: CapabilityGrant = {
      id: `cap_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
      principalId,
      capabilities,
      ...(constraints !== undefined ? { constraints } : {}),
      createdAt,
      expiresAt,
      ...(reason ? { reason } : {}),
    };

    this.grants.set(record.id, record);
    this.persist();
    return cloneGrant(record);
  }

  revoke(grantId: string, reason?: string): CapabilityGrant | undefined {
    const trimmedId = grantId.trim();
    const existing = this.grants.get(trimmedId);
    if (!existing) return undefined;

    const cleanReason = reason?.trim();
    if (cleanReason !== undefined && cleanReason.length > 1024) {
      throw new Error('Revocation reason must be at most 1024 characters.');
    }

    const revokedAt = existing.revokedAt ?? new Date(this.now()).toISOString();
    const updated: CapabilityGrant = {
      ...existing,
      revokedAt,
      ...(cleanReason ? { reason: cleanReason } : {}),
    };
    this.grants.set(trimmedId, updated);
    this.persist();
    return cloneGrant(updated);
  }

  list(filter?: { principalId?: string; includeExpired?: boolean }): CapabilityGrantView[] {
    const nowMs = this.now();
    const principalFilter = filter?.principalId?.trim();
    const includeExpired = filter?.includeExpired === true;

    const views: CapabilityGrantView[] = [];
    for (const grant of this.grants.values()) {
      if (
        principalFilter !== undefined &&
        principalFilter !== '' &&
        grant.principalId !== principalFilter &&
        grant.principalId !== '*'
      ) {
        continue;
      }
      const expired = Date.parse(grant.expiresAt) <= nowMs;
      const revoked = grant.revokedAt !== undefined;
      const active = !expired && !revoked;
      if (!includeExpired && !active) {
        continue;
      }
      views.push({
        ...cloneGrant(grant),
        expired,
        revoked,
        active,
      });
    }

    return views.sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
    );
  }

  check(input: CapabilityCheckInput): CapabilityCheckResult {
    const principalId = input.principalId.trim();
    if (!principalId) {
      return { allowed: false, reason: 'principalId is required.' };
    }
    const parsedCap = BrokeredCapabilitySchema.safeParse(input.capability);
    if (!parsedCap.success) {
      return { allowed: false, reason: `Unknown capability: "${String(input.capability)}".` };
    }
    const capability = parsedCap.data;
    const nowMs = this.now();

    // Prefer exact principal grants over wildcard '*' grants, then newest first.
    const candidates = [...this.grants.values()]
      .filter(
        (g) =>
          (g.principalId === principalId || g.principalId === '*') &&
          g.capabilities.includes(capability),
      )
      .sort((a, b) => {
        const aExact = a.principalId === principalId ? 1 : 0;
        const bExact = b.principalId === principalId ? 1 : 0;
        if (aExact !== bExact) return bExact - aExact;
        return b.createdAt.localeCompare(a.createdAt);
      });

    if (candidates.length === 0) {
      return {
        allowed: false,
        reason: `No capability grant found for principal "${principalId}" on "${capability}".`,
      };
    }

    const activeCandidates = candidates.filter(
      (g) => g.revokedAt === undefined && Date.parse(g.expiresAt) > nowMs,
    );

    if (activeCandidates.length === 0) {
      const latest = candidates[0]!;
      if (latest.revokedAt !== undefined) {
        return {
          allowed: false,
          grantId: latest.id,
          expiresAt: latest.expiresAt,
          reason: `Capability grant "${latest.id}" was revoked at ${latest.revokedAt}${
            latest.reason ? ` (${latest.reason})` : ''
          }.`,
        };
      }
      return {
        allowed: false,
        grantId: latest.id,
        expiresAt: latest.expiresAt,
        reason: `Capability grant "${latest.id}" expired at ${latest.expiresAt}.`,
      };
    }

    let constraintMismatchReason: string | undefined;
    let firstMismatchGrant: CapabilityGrant | undefined;

    for (const grant of activeCandidates) {
      const c = grant.constraints;
      if (c?.displayIds !== undefined && c.displayIds.length > 0) {
        if (input.displayId === undefined || !c.displayIds.includes(input.displayId)) {
          firstMismatchGrant ??= grant;
          constraintMismatchReason ??=
            input.displayId === undefined
              ? `Capability grant "${grant.id}" requires an explicit displayId in [${c.displayIds.join(', ')}].`
              : `Display "${input.displayId}" is not permitted by capability grant "${grant.id}".`;
          continue;
        }
      }
      if (c?.allowedWindowIds !== undefined && c.allowedWindowIds.length > 0) {
        if (input.windowId !== undefined && !c.allowedWindowIds.includes(input.windowId)) {
          firstMismatchGrant ??= grant;
          constraintMismatchReason ??= `Window "${input.windowId}" is not permitted by capability grant "${grant.id}".`;
          continue;
        }
      }

      const cloned = cloneGrant(grant);
      return {
        allowed: true,
        grantId: cloned.id,
        expiresAt: cloned.expiresAt,
        ...(cloned.constraints !== undefined ? { constraints: cloned.constraints } : {}),
      };
    }

    const deniedGrant = cloneGrant(firstMismatchGrant ?? activeCandidates[0]!);
    return {
      allowed: false,
      grantId: deniedGrant.id,
      expiresAt: deniedGrant.expiresAt,
      ...(deniedGrant.constraints !== undefined ? { constraints: deniedGrant.constraints } : {}),
      reason: constraintMismatchReason ?? 'Capability grant constraints denied this request.',
    };
  }

  private sortedRawGrants(): CapabilityGrant[] {
    return [...this.grants.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(cloneGrant);
  }

  private load(): void {
    if (!existsSync(this.persistPath)) return;
    const rawText = readFileSync(this.persistPath, 'utf8');
    const parsed = JSON.parse(rawText) as Partial<PersistedGrantStore>;
    if (
      parsed.version !== 1 ||
      !Array.isArray(parsed.grants) ||
      typeof parsed.digest !== 'string'
    ) {
      throw new Error('Invalid capability-grants.json envelope.');
    }

    const validatedGrants: CapabilityGrant[] = [];
    const seenIds = new Set<string>();
    for (const item of parsed.grants) {
      const result = PersistedGrantSchema.parse(item);
      if (seenIds.has(result.id)) {
        throw new Error(`Duplicate capability grant id in store: ${result.id}`);
      }
      const createdMs = Date.parse(result.createdAt);
      const expiresMs = Date.parse(result.expiresAt);
      if (!Number.isFinite(createdMs) || !Number.isFinite(expiresMs) || expiresMs <= createdMs) {
        throw new Error(`Invalid capability grant timestamps on ${result.id}.`);
      }
      if (result.revokedAt !== undefined && !Number.isFinite(Date.parse(result.revokedAt))) {
        throw new Error(`Invalid revocation timestamp on ${result.id}.`);
      }
      const normalizedConstraints = normalizeConstraints(result.constraints);
      const cleanGrant: CapabilityGrant = {
        id: result.id,
        principalId: result.principalId,
        capabilities: [...new Set(result.capabilities)],
        ...(normalizedConstraints !== undefined ? { constraints: normalizedConstraints } : {}),
        createdAt: result.createdAt,
        expiresAt: result.expiresAt,
        ...(result.revokedAt !== undefined ? { revokedAt: result.revokedAt } : {}),
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      };
      seenIds.add(cleanGrant.id);
      validatedGrants.push(cleanGrant);
    }

    const expectedDigest = computeStoreDigest(validatedGrants);
    if (parsed.digest !== expectedDigest) {
      throw new Error('Capability grant store integrity digest mismatch.');
    }

    for (const grant of validatedGrants) {
      this.grants.set(grant.id, grant);
    }
  }

  private persist(): void {
    const grants = this.sortedRawGrants();
    const state: PersistedGrantStore = {
      version: 1,
      grants,
      digest: computeStoreDigest(grants),
    };
    writeAtomicSync0600(this.persistPath, `${JSON.stringify(state, null, 2)}\n`);
  }
}
