import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ErrorCode, McpError, type Task } from '@modelcontextprotocol/sdk/types.js';
import type {
  ToolCallControl,
  ToolDefinition,
  ToolPrincipal,
  ToolResult,
} from '../core/types.js';
import type { AuditLog } from '../audit/audit-log.js';
import { logger } from '../core/logger.js';
import { FileRecordStore } from '../evidence/file-stores.js';
import type { RecordStore } from '../evidence/ports.js';

const SCHEMA_VERSION = 1;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MIN_TTL_MS = 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_POLL_MS = 1000;
const MIN_POLL_MS = 250;
const MAX_POLL_MS = 5000;
const PAGE_SIZE = 50;
const MAX_RESULT_BYTES = 1024 * 1024;
const MAX_STATUS_MESSAGE = 1000;

interface PersistedTaskRecord {
  schemaVersion: 1;
  task: Task;
  ownerId: string;
  /** Non-secret hash of the exact server-authorized grant/launch/session tuple. */
  authoritySha256?: string;
  tool: string;
  argsSha256: string;
  argsSummary: unknown;
  hasOutputSchema: boolean;
  result?: ToolResult;
}

export interface TaskToolExecutor {
  get(name: string): ToolDefinition | undefined;
  callAgent(
    name: string,
    args: Record<string, unknown>,
    control?: ToolCallControl,
  ): Promise<ToolResult>;
}

/** Server-private task authority; never construct from request arguments. */
export interface TaskAuthority {
  /** Stable canonical non-secret grant/launch/session identity; not a credential or operation ID. */
  readonly key: string;
  /** Re-resolve through the live authority broker and return the current canonical key. */
  revalidate(): string | Promise<string>;
  /** Private workflow identity, bound to the same broker-authorized launch. */
  readonly workflowAuthoritySha256?: string;
  /** Optional server-private, current workspace attachment for descriptor-backed operations. */
  workspaceAttachment?: () => Promise<{ canonicalRoot: string; workspaceFingerprint: string }>;
}

export interface CreateToolTaskOptions {
  registry: TaskToolExecutor;
  principal: ToolPrincipal;
  tool: string;
  args: Record<string, unknown>;
  ttl?: number;
  pollInterval?: number;
  notify?: (task: Task) => Promise<void>;
  authority?: TaskAuthority;
  /** Server-private expiration of the original verified HTTP OAuth credential. */
  credentialExpiresAtMs?: number;
}

const CREDENTIAL_EXPIRED = 'MCP task OAuth credential expired or unavailable; execution may have occurred. Do not replay automatically.';
const MAX_TIMEOUT_MS = 2_147_483_647;
const AUTHORITY_UNAVAILABLE = 'MCP task authority is unavailable or stale.';

function pinAuthority(authority: TaskAuthority): TaskAuthority {
  const key = authority.key;
  const revalidate = authority.revalidate.bind(authority);
  if (typeof key !== 'string' || key.length === 0) throw new Error(AUTHORITY_UNAVAILABLE);
  const workspaceAttachment = authority.workspaceAttachment?.bind(authority);
  const workflowAuthoritySha256 = authority.workflowAuthoritySha256;
  return Object.freeze({ key, revalidate, ...(workflowAuthoritySha256 ? { workflowAuthoritySha256 } : {}), ...(workspaceAttachment ? { workspaceAttachment } : {}) });
}

async function verifyAuthority(authority: TaskAuthority): Promise<string> {
  try {
    if (await authority.revalidate() !== authority.key) throw new Error(AUTHORITY_UNAVAILABLE);
    return createHash('sha256').update('folderforge-task-authority\0').update(authority.key).digest('hex');
  } catch {
    // Do not expose or persist broker details, grant material, or credentials.
    throw new Error(AUTHORITY_UNAVAILABLE);
  }
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function isTerminal(status: Task['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export class McpTaskManager {
  private readonly directory: string;
  private readonly store: RecordStore<PersistedTaskRecord>;
  private readonly records = new Map<string, PersistedTaskRecord>();
  private readonly controllers = new Map<string, AbortController>();
  // Execution is never replayed after restart, so only the live task needs
  // the original credential deadline. Renewed polling does not change it.
  private readonly credentialExpiries = new WeakMap<PersistedTaskRecord, number>();

  constructor(
    projectRoot: string,
    private readonly redact: (text: string) => string,
    private readonly audit: AuditLog,
    store?: RecordStore<PersistedTaskRecord>,
  ) {
    this.directory = join(projectRoot, '.folderforge', 'mcp-tasks');
    this.store =
      store ?? new FileRecordStore(this.directory, validateTaskRecord);
    this.load();
  }

  async createToolTask(options: CreateToolTaskOptions): Promise<Task> {
    const credentialExpiry = options.credentialExpiresAtMs;
    const authority = options.authority && pinAuthority(options.authority);
    const authoritySha256 = authority && await verifyAuthority(authority);
    if ((options.principal.authMode === 'oauth' || credentialExpiry !== undefined) &&
        (credentialExpiry === undefined || !Number.isFinite(credentialExpiry) || Date.now() >= credentialExpiry)) {
      throw new Error(CREDENTIAL_EXPIRED);
    }
    this.cleanupExpired();
    const definition = options.registry.get(options.tool);
    if (!definition || definition.audience !== 'agent') {
      throw new Error(`Unknown or unavailable agent tool: ${options.tool}`);
    }

    const now = new Date().toISOString();
    const ttl = clamp(options.ttl, DEFAULT_TTL_MS, MIN_TTL_MS, MAX_TTL_MS);
    const pollInterval = clamp(
      options.pollInterval,
      DEFAULT_POLL_MS,
      MIN_POLL_MS,
      MAX_POLL_MS,
    );
    const task: Task = {
      taskId: `task_${randomUUID()}`,
      status: 'working',
      ttl,
      createdAt: now,
      lastUpdatedAt: now,
      pollInterval,
      statusMessage: `Queued ${options.tool}`,
    };
    const argsSummary = this.redactJson(options.args);
    const argsText = stable(argsSummary);
    const record: PersistedTaskRecord = {
      schemaVersion: SCHEMA_VERSION,
      task,
      ownerId: options.principal.id,
      ...(authoritySha256 ? { authoritySha256 } : {}),
      tool: options.tool,
      argsSha256: createHash('sha256').update(argsText).digest('hex'),
      argsSummary,
      hasOutputSchema: Boolean(definition.outputSchema),
    };
    if (credentialExpiry !== undefined && Date.now() >= credentialExpiry) throw new Error(CREDENTIAL_EXPIRED);
    this.persist(record);
    if (credentialExpiry !== undefined) this.credentialExpiries.set(record, credentialExpiry);
    this.records.set(task.taskId, record);
    this.audit.record({
      type: 'task_event',
      tool: options.tool,
      summary: `created ${task.taskId}`,
      detail: { taskId: task.taskId, ownerId: options.principal.id, argsSha256: record.argsSha256 },
    });

    const controller = new AbortController();
    this.controllers.set(task.taskId, controller);
    void this.execute(record, options, controller, authority);
    return { ...task };
  }

  get(taskId: string, principal: ToolPrincipal): Task {
    this.cleanupExpired();
    const record = this.requireOwned(taskId, principal);
    return { ...record.task };
  }

  async getAuthorized(taskId: string, principal: ToolPrincipal, authority: TaskAuthority): Promise<Task> {
    const authoritySha256 = await verifyAuthority(pinAuthority(authority));
    this.cleanupExpired();
    return { ...this.requireOwned(taskId, principal, authoritySha256).task };
  }

  list(principal: ToolPrincipal, cursor?: string): { tasks: Task[]; nextCursor?: string } {
    return this.listOwned(principal, cursor);
  }

  async listAuthorized(principal: ToolPrincipal, authority: TaskAuthority, cursor?: string): Promise<{ tasks: Task[]; nextCursor?: string }> {
    const authoritySha256 = await verifyAuthority(pinAuthority(authority));
    return this.listOwned(principal, cursor, authoritySha256);
  }

  private listOwned(principal: ToolPrincipal, cursor?: string, authoritySha256?: string): { tasks: Task[]; nextCursor?: string } {
    this.cleanupExpired();
    const records = [...this.records.values()]
      .filter((record) => this.isOwned(record, principal, authoritySha256))
      .sort((a, b) => b.task.createdAt.localeCompare(a.task.createdAt));
    let start = 0;
    if (cursor) {
      const index = records.findIndex((record) => record.task.taskId === cursor);
      if (index < 0) throw new Error(`Invalid task cursor: ${cursor}`);
      start = index + 1;
    }
    const page = records.slice(start, start + PAGE_SIZE);
    const nextCursor = start + PAGE_SIZE < records.length ? page.at(-1)?.task.taskId : undefined;
    return {
      tasks: page.map((record) => ({ ...record.task })),
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  result(taskId: string, principal: ToolPrincipal): { result: ToolResult; hasOutputSchema: boolean } {
    this.cleanupExpired();
    return this.readResult(this.requireOwned(taskId, principal));
  }

  async resultAuthorized(taskId: string, principal: ToolPrincipal, authority: TaskAuthority): Promise<{ result: ToolResult; hasOutputSchema: boolean }> {
    const authoritySha256 = await verifyAuthority(pinAuthority(authority));
    this.cleanupExpired();
    return this.readResult(this.requireOwned(taskId, principal, authoritySha256));
  }

  private readResult(record: PersistedTaskRecord): { result: ToolResult; hasOutputSchema: boolean } {
    const taskId = record.task.taskId;
    if (!isTerminal(record.task.status)) {
      throw new Error(`Task ${taskId} is not complete (status=${record.task.status}).`);
    }
    if (!record.result) throw new Error(`Task ${taskId} has no stored result.`);
    return { result: record.result, hasOutputSchema: record.hasOutputSchema };
  }

  async cancel(
    taskId: string,
    principal: ToolPrincipal,
    notify?: (task: Task) => Promise<void>,
  ): Promise<Task> {
    this.cleanupExpired();
    const record = this.requireOwned(taskId, principal);
    return this.cancelOwned(record, notify);
  }

  async cancelAuthorized(
    taskId: string,
    principal: ToolPrincipal,
    authority: TaskAuthority,
    notify?: (task: Task) => Promise<void>,
  ): Promise<Task> {
    const pinned = pinAuthority(authority);
    const authoritySha256 = await verifyAuthority(pinned);
    this.cleanupExpired();
    const record = this.requireOwned(taskId, principal, authoritySha256);
    await this.cancelOwned(record, notify, pinned);
    // Notification delivery may have awaited arbitrary client/network work.
    return this.getAuthorized(taskId, principal, pinned);
  }

  private async cancelOwned(record: PersistedTaskRecord, notify?: (task: Task) => Promise<void>, authority?: TaskAuthority): Promise<Task> {
    const taskId = record.task.taskId;
    if (isTerminal(record.task.status)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Cannot cancel task in terminal status: ${record.task.status}`,
      );
    }
    this.controllers.get(taskId)?.abort(new Error('MCP task cancelled'));
    record.task.status = 'cancelled';
    record.task.statusMessage = 'Cancelled by caller';
    record.task.lastUpdatedAt = new Date().toISOString();
    record.result = { ok: false, error: 'Task cancelled by caller.' };
    this.persist(record);
    this.audit.record({
      type: 'task_event',
      tool: record.tool,
      ok: false,
      summary: `cancelled ${taskId}`,
      detail: { taskId, ownerId: record.ownerId },
    });
    await this.safeNotify(notify, record, authority);
    return { ...record.task };
  }

  snapshot(principal: ToolPrincipal): Array<Record<string, unknown>> {
    return this.list(principal).tasks.map((task) => ({ ...task }));
  }

  async snapshotAuthorized(principal: ToolPrincipal, authority: TaskAuthority): Promise<Array<Record<string, unknown>>> {
    return (await this.listAuthorized(principal, authority)).tasks.map((task) => ({ ...task }));
  }

  private async execute(
    record: PersistedTaskRecord,
    options: CreateToolTaskOptions,
    controller: AbortController,
    authority?: TaskAuthority,
  ): Promise<void> {
    let lastProgressWrite = 0;
    const credentialExpiry = this.credentialExpiries.get(record);
    const clearExpiryTimer = this.armCredentialExpiry(record, controller, credentialExpiry);
    try {
      if (authority && !await this.checkActiveAuthority(record, controller, authority)) return;
      if (!this.isActive(record, controller)) return;
      record.task.statusMessage = `Running ${record.tool}`;
      record.task.lastUpdatedAt = new Date().toISOString();
      this.persist(record);
      await this.safeNotify(options.notify, record, authority);
      if (authority && !await this.checkActiveAuthority(record, controller, authority)) return;
      if (!this.isActive(record, controller)) return;
      const assertAuthority = authority ? async () => {
        if (!await this.checkActiveAuthority(record, controller, authority) || !this.isActive(record, controller)) {
          throw new Error(AUTHORITY_UNAVAILABLE);
        }
      } : undefined;
      const resolveAttachment = authority?.workspaceAttachment;
      const result = await options.registry.callAgent(record.tool, options.args, {
        principal: options.principal,
        signal: controller.signal,
        ...(credentialExpiry !== undefined ? { credentialExpiresAtMs: credentialExpiry } : {}),
        ...(assertAuthority ? { assertAuthority } : {}),
        ...(assertAuthority && authority?.workflowAuthoritySha256 ? { workflowAuthoritySha256: async () => {
          await assertAuthority();
          return authority.workflowAuthoritySha256!;
        } } : {}),
        ...(assertAuthority && resolveAttachment ? { workspaceAttachment: async () => {
          try {
            await assertAuthority();
            const attachment = await resolveAttachment();
            await assertAuthority();
            return Object.freeze({ canonicalRoot: attachment.canonicalRoot, workspaceFingerprint: attachment.workspaceFingerprint });
          } catch {
            this.denyActiveAuthority(record, controller);
            throw new Error(AUTHORITY_UNAVAILABLE);
          }
        } } : {}),
        reportProgress: async (progress, total, message) => {
          if (authority && !await this.checkActiveAuthority(record, controller, authority)) return;
          if (!this.isActive(record, controller)) return;
          const statusMessage = this.redact(
            `${record.tool}: ${message ?? 'working'} (${progress}${total === undefined ? '' : `/${total}`})`,
          ).slice(0, MAX_STATUS_MESSAGE);
          if (!this.isActive(record, controller)) return;
          const now = Date.now();
          record.task.statusMessage = statusMessage;
          record.task.lastUpdatedAt = new Date(now).toISOString();
          if (now - lastProgressWrite >= 250) {
            lastProgressWrite = now;
            this.persist(record);
            await this.safeNotify(options.notify, record, authority);
          }
        },
      });

      if (authority && !await this.checkActiveAuthority(record, controller, authority)) return;
      if (!this.isActive(record, controller)) return;
      const storedResult = this.boundResult(result);
      const statusMessage = this.redact(
        storedResult.ok
          ? `Completed ${record.tool}`
          : storedResult.error ?? `Failed ${record.tool}`,
      ).slice(0, MAX_STATUS_MESSAGE);
      if (!this.isActive(record, controller)) return;
      record.result = storedResult;
      record.task.status = storedResult.ok ? 'completed' : 'failed';
      record.task.statusMessage = statusMessage;
      record.task.lastUpdatedAt = new Date().toISOString();
      this.persist(record);
      this.audit.record({
        type: 'task_event',
        tool: record.tool,
        ok: storedResult.ok,
        summary: `${record.task.status} ${record.task.taskId}`,
        detail: { taskId: record.task.taskId, ownerId: record.ownerId },
      });
      await this.safeNotify(options.notify, record, authority);
    } catch (error) {
      if (authority && !await this.checkActiveAuthority(record, controller, authority)) return;
      if (!this.isActive(record, controller)) return;
      const message = this.redact(error instanceof Error ? error.message : String(error));
      if (!this.isActive(record, controller)) return;
      record.result = { ok: false, error: message.slice(0, MAX_STATUS_MESSAGE) };
      record.task.status = 'failed';
      record.task.statusMessage = message.slice(0, MAX_STATUS_MESSAGE);
      record.task.lastUpdatedAt = new Date().toISOString();
      this.persist(record);
      this.audit.record({
        type: 'task_event',
        tool: record.tool,
        ok: false,
        summary: `${record.task.status} ${record.task.taskId}`,
        detail: { taskId: record.task.taskId, ownerId: record.ownerId },
      });
      await this.safeNotify(options.notify, record, authority);
    } finally {
      clearExpiryTimer();
      this.controllers.delete(record.task.taskId);
    }
  }

  private boundResult(result: ToolResult): ToolResult {
    const redacted = this.redactJson(result) as ToolResult;
    const bytes = Buffer.byteLength(JSON.stringify(redacted));
    if (bytes <= MAX_RESULT_BYTES) return redacted;
    return {
      ok: false,
      error: `Task result exceeded ${MAX_RESULT_BYTES} bytes after redaction and was not persisted.`,
      data: { truncated: true, originalBytes: bytes },
    };
  }

  private redactJson(value: unknown): unknown {
    let text: string;
    try {
      text = JSON.stringify(value);
    } catch {
      return '[unserializable]';
    }
    const redacted = this.redact(text);
    try {
      return JSON.parse(redacted);
    } catch {
      return redacted;
    }
  }

  private isOwned(record: PersistedTaskRecord, principal: ToolPrincipal, authoritySha256?: string): boolean {
    // Missing authority denotes an unversioned legacy task. Never let it be
    // implicitly adopted by a new grant, or expose a managed task on a legacy
    // endpoint (including an unbound admin caller).
    return record.authoritySha256 === authoritySha256 &&
      (principal.role === 'admin' || record.ownerId === principal.id);
  }

  private requireOwned(taskId: string, principal: ToolPrincipal, authoritySha256?: string): PersistedTaskRecord {
    const record = this.records.get(taskId);
    if (!record) throw new Error(`Task not found: ${taskId}`);
    if (!this.isOwned(record, principal, authoritySha256)) {
      throw new Error(`Task ${taskId} is not owned by principal ${principal.id}.`);
    }
    return record;
  }

  private async safeNotify(
    notify: ((task: Task) => Promise<void>) | undefined,
    record: PersistedTaskRecord,
    authority?: TaskAuthority,
  ): Promise<void> {
    if (!notify) return;
    const snapshot = { ...record.task };
    try {
      if (!this.hasFreshCredential(record)) return;
      if (authority) {
        try {
          if (await verifyAuthority(authority) !== record.authoritySha256) throw new Error(AUTHORITY_UNAVAILABLE);
        } catch {
          // A transport failure alone may be harmless, but an authority
          // failure is not. Abort active work when this checkpoint observes it.
          const controller = this.controllers.get(snapshot.taskId);
          if (controller) this.denyActiveAuthority(record, controller);
          return;
        }
        // An asynchronous authorization cannot permit a stale progress event
        // after a separate continuation cancelled, expired or updated the task.
        if (this.records.get(snapshot.taskId) !== record || this.expireIfNeeded(record, Date.now()) ||
            snapshot.status !== record.task.status || snapshot.statusMessage !== record.task.statusMessage ||
            snapshot.lastUpdatedAt !== record.task.lastUpdatedAt) return;
      }
      // A timer or clock jump may invalidate the original credential during
      // the broker await. Never start a new notification on expired work.
      if (!this.hasFreshCredential(record)) return;
      await notify(snapshot);
    } catch {
      // Tasks are durable and may outlive the connection that created them.
    }
  }

  private load(): void {
    for (const record of this.store.load()) {
      // Expire the persisted lifetime before restart handling can renew it.
      if (this.expireIfNeeded(record, Date.now())) continue;
      if (record.task.status === 'working' || record.task.status === 'input_required') {
        record.task.status = 'failed';
        record.task.statusMessage = 'Server restarted; task was not replayed.';
        record.task.lastUpdatedAt = new Date().toISOString();
        record.result = {
          ok: false,
          error: 'Server restarted while the task was active. FolderForge does not replay uncertain tool calls.',
        };
        this.persist(record);
      }
      this.records.set(record.task.taskId, record);
    }
    this.cleanupExpired();
  }

  private cleanupExpired(): void {
    const now = Date.now();
    for (const record of this.records.values()) {
      if (this.expireIfNeeded(record, now)) continue;
      const controller = this.controllers.get(record.task.taskId);
      if (controller) this.isActive(record, controller);
    }
  }

  /** A delayed continuation must not dispatch or persist after cancellation/expiry. */
  private isActive(record: PersistedTaskRecord, controller: AbortController): boolean {
    const taskId = record.task.taskId;
    if (this.records.get(taskId) !== record || controller.signal.aborted || isTerminal(record.task.status)) {
      return false;
    }
    if (this.expireIfNeeded(record, Date.now())) return false;
    if (!this.hasFreshCredential(record)) {
      this.failActiveTask(record, controller, CREDENTIAL_EXPIRED, 'credential expired');
      return false;
    }
    return true;
  }

  private hasFreshCredential(record: PersistedTaskRecord): boolean {
    const expiry = this.credentialExpiries.get(record);
    return expiry === undefined || Date.now() < expiry;
  }

  private armCredentialExpiry(record: PersistedTaskRecord, controller: AbortController, expiry: number | undefined): () => void {
    if (expiry === undefined) return () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      controller.signal.removeEventListener('abort', cleanup);
    };
    const schedule = () => {
      timer = setTimeout(() => {
        try {
          if (this.isActive(record, controller)) schedule();
        } catch {
          // In-memory denial and abort remain effective even on a durable
          // receipt write failure; never crash the server from this timer.
          logger.error('Unable to persist expired MCP task credential state');
        }
      }, Math.max(1, Math.min(MAX_TIMEOUT_MS, expiry - Date.now())));
      timer.unref();
    };
    controller.signal.addEventListener('abort', cleanup, { once: true });
    schedule();
    return cleanup;
  }

  /** Broker revalidation is dispatch/result fencing, not forced cancellation of arbitrary host work. */
  private async checkActiveAuthority(
    record: PersistedTaskRecord,
    controller: AbortController,
    authority: TaskAuthority,
  ): Promise<boolean> {
    if (!this.isActive(record, controller)) return false;
    try {
      if (await verifyAuthority(authority) !== record.authoritySha256) throw new Error(AUTHORITY_UNAVAILABLE);
      return true;
    } catch {
      this.denyActiveAuthority(record, controller);
      return false;
    }
  }

  private denyActiveAuthority(record: PersistedTaskRecord, controller: AbortController): void {
    if (!this.isActive(record, controller)) return;
    this.failActiveTask(record, controller, AUTHORITY_UNAVAILABLE, 'authority denied');
  }

  private failActiveTask(record: PersistedTaskRecord, controller: AbortController, reason: string, auditReason: string): void {
    // Set the terminal state before aborting: listeners may try to report
    // late progress synchronously. Retain only a generic denial receipt.
    record.task.status = 'failed';
    record.task.statusMessage = reason;
    record.task.lastUpdatedAt = new Date().toISOString();
    record.result = { ok: false, error: reason };
    try {
      this.persist(record);
      this.audit.record({
        type: 'task_event',
        tool: record.tool,
        ok: false,
        summary: `${auditReason} ${record.task.taskId}`,
        detail: { taskId: record.task.taskId, ownerId: record.ownerId },
      });
    } finally {
      controller.abort(new Error(reason));
    }
  }

  private expireIfNeeded(record: PersistedTaskRecord, now: number): boolean {
    if (record.task.ttl === null) return false;
    const updated = Date.parse(record.task.lastUpdatedAt);
    if (!Number.isFinite(updated) || updated + record.task.ttl > now) return false;
    const taskId = record.task.taskId;
    const controller = this.controllers.get(taskId);
    // Invalidate in-memory authority before abort listeners can invoke progress.
    this.controllers.delete(taskId);
    this.records.delete(taskId);
    try {
      this.store.delete(taskId);
    } finally {
      controller?.abort(new Error('MCP task expired'));
    }
    return true;
  }

  private persist(record: PersistedTaskRecord): void {
    this.store.write(record.task.taskId, record);
  }
}

function validateTaskRecord(value: unknown, location: string): PersistedTaskRecord {
  if (!value || typeof value !== 'object') {
    throw new Error(`${location} is not an MCP task record.`);
  }
  const record = value as Partial<PersistedTaskRecord>;
  if (
    record.schemaVersion !== SCHEMA_VERSION ||
    !record.task ||
    typeof record.task.taskId !== 'string' ||
    typeof record.ownerId !== 'string' ||
    (record.authoritySha256 !== undefined && (typeof record.authoritySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.authoritySha256))) ||
    typeof record.tool !== 'string' ||
    typeof record.argsSha256 !== 'string' ||
    typeof record.hasOutputSchema !== 'boolean'
  ) {
    throw new Error(`${location} does not match the MCP task record schema.`);
  }
  return record as PersistedTaskRecord;
}
