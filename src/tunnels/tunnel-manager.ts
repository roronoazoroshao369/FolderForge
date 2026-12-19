/**
 * Quick-tunnel manager (ADR-0012, Phase 3).
 *
 * Exposes a local port through a `cloudflared` quick tunnel. Tunnels are
 * spawned through ProcessManager (injected here), so Mission Control process
 * containment applies unchanged. Quick tunnels are PUBLIC by nature: the
 * agent-facing tool that starts one is HIGH risk and policy-gated, and no
 * credentials are stored anywhere in tunnel state.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { CloudflareClient } from '../cloudflare/api-client.js';
import type { CloudflareConfig } from '../cloudflare/config-store.js';

export type TunnelState = 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';

export type TunnelKind = 'quick' | 'named';

export interface TunnelRecord {
  id: string;
  kind: TunnelKind;
  targetPort: number;
  targetUrl: string;
  publicUrl?: string;
  hostname?: string;
  cfTunnelId?: string;
  dnsRecordId?: string;
  zoneId?: string;
  state: TunnelState;
  sessionId?: string;
  pid?: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
  /** Acknowledgments for deletion of known provider IDs, not proof of external exposure absence. */
  providerCleanup?: 'pending' | 'acknowledged';
}

export interface TunnelSpawnResult {
  sessionId: string;
  pid: number | undefined;
}

export type TunnelSpawner = (command: string, cwd: string) => TunnelSpawnResult;
export type TunnelSessionStopper = (sessionId: string) => unknown;
export type TunnelLogReader = (sessionId: string) => string;
export type TunnelExitSubscribe = (sessionId: string, listener: () => void) => () => void;

export interface CloudflareHook {
  loadConfig: () => CloudflareConfig | null;
  makeClient: (apiToken: string) => CloudflareClient;
}

export interface TunnelManagerOptions {
  spawn?: TunnelSpawner;
  /** When wired, enables named tunnels backed by a linked Cloudflare account. */
  cloudflare?: CloudflareHook;
  stopSession?: TunnelSessionStopper;
  readSession?: TunnelLogReader;
  onExit?: TunnelExitSubscribe;
  /** Observe the exact in-memory supervisor session, not a reused raw PID. */
  hasObservedExit?: (sessionId: string) => boolean;
  /** cloudflared binary name or path (default: 'cloudflared'). */
  binary?: string;
  /** Max wait for the public URL to appear in tunnel output (default 15s). */
  urlTimeoutMs?: number;
  /** Poll interval while waiting for the public URL (default 250ms). */
  urlPollMs?: number;
  /**
   * Best-effort process-table scan used by the named-tunnel duplicate guard
   * (proposal 009). Default: `ps -eo pid,args` on POSIX, empty on Windows.
   */
  listProcessArgs?: () => Array<{ pid: number; args: string }>;
  /** Platform override for tests (the duplicate guard is POSIX-only). */
  platform?: NodeJS.Platform;
  now?: () => number;
}

const QUICK_TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

/**
 * Process-table snapshot for the named-tunnel duplicate guard. POSIX only —
 * Windows returns an empty list (the guard is skipped there).
 */
function defaultListProcessArgs(): Array<{ pid: number; args: string }> {
  if (process.platform === 'win32') return [];
  try {
    const res = spawnSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' });
    if (res.status !== 0 || typeof res.stdout !== 'string') return [];
    const out: Array<{ pid: number; args: string }> = [];
    for (const line of res.stdout.split('\n').slice(1)) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (match && match[1] !== undefined && match[2] !== undefined) {
        out.push({ pid: Number(match[1]), args: match[2] });
      }
    }
    return out;
  } catch {
    return []; // ps unavailable: the guard stays best-effort and proceeds
  }
}

export class TunnelManager {
  private readonly spawnFn: TunnelSpawner | undefined;
  private readonly stopFn: TunnelSessionStopper | undefined;
  private readonly readFn: TunnelLogReader | undefined;
  private readonly onExitFn: TunnelExitSubscribe | undefined;
  private readonly hasObservedExitFn: TunnelManagerOptions['hasObservedExit'];
  private readonly cloudflare: CloudflareHook | undefined;
  private readonly binary: string;
  private readonly listProcessArgs: () => Array<{ pid: number; args: string }>;
  private readonly platform: NodeJS.Platform;
  private readonly urlTimeoutMs: number;
  private readonly urlPollMs: number;
  private readonly now: () => number;
  private tunnels: TunnelRecord[] = [];
  private readonly providerAccounts = new Map<string, string>();
  private readonly provisioning = new Set<string>();
  private readonly providerCleanupTasks = new Map<string, Promise<void>>();

  constructor(options: TunnelManagerOptions = {}) {
    this.spawnFn = options.spawn;
    this.stopFn = options.stopSession;
    this.readFn = options.readSession;
    this.onExitFn = options.onExit;
    this.hasObservedExitFn = options.hasObservedExit;
    this.cloudflare = options.cloudflare;
    this.binary = options.binary ?? 'cloudflared';
    this.listProcessArgs = options.listProcessArgs ?? defaultListProcessArgs;
    this.platform = options.platform ?? process.platform;
    this.urlTimeoutMs = options.urlTimeoutMs ?? 15_000;
    this.urlPollMs = options.urlPollMs ?? 250;
    this.now = options.now ?? (() => Date.now());
  }

  list(): TunnelRecord[] {
    return this.tunnels.map((tunnel) => ({ ...tunnel }));
  }

  get(id: string): TunnelRecord {
    return { ...this.mutable(id) };
  }

  /**
   * Start a quick tunnel for a local port. Resolves once cloudflared prints
   * the public trycloudflare URL, or throws when startup fails/times out.
   */
  async start(input: { targetPort: number; actor?: string }): Promise<TunnelRecord> {
    const { targetPort } = input;
    if (!Number.isInteger(targetPort) || targetPort < 1024 || targetPort > 65535) {
      throw new Error(`Invalid target port: ${targetPort} (expected an integer in 1024-65535).`);
    }
    const existing = this.tunnels.find(
      (tunnel) =>
        tunnel.targetPort === targetPort &&
        this.processUnsettled(tunnel),
    );
    if (existing) {
      throw new Error(`Port ${targetPort} is already exposed by tunnel ${existing.id}.`);
    }
    if (!this.spawnFn) {
      throw new Error('No process spawner is wired; tunnel start is unavailable.');
    }

    const timestamp = new Date(this.now()).toISOString();
    const record: TunnelRecord = {
      id: `tun_${randomUUID().slice(0, 8)}`,
      kind: 'quick',
      targetPort,
      targetUrl: `http://127.0.0.1:${targetPort}`,
      state: 'starting',
      createdBy: input.actor?.trim() || 'unknown',
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.tunnels.push(record);

    try {
      const command = `${this.binary} tunnel --url ${JSON.stringify(record.targetUrl)} --no-autoupdate`;
      const session = this.spawnFn(command, process.cwd());
      record.sessionId = session.sessionId;
      if (session.pid !== undefined) record.pid = session.pid;
      if (this.onExitFn) {
        this.onExitFn(session.sessionId, () => this.handleExit(record.id, session.sessionId));
      }
      const deadline = this.now() + this.urlTimeoutMs;
      while (this.now() < deadline) {
        this.assertStarting(record);
        const output = record.sessionId && this.readFn ? this.readFn(record.sessionId) : '';
        const match = QUICK_TUNNEL_URL.exec(output);
        if (match) {
          // The log can contain readiness text from an already-exited
          // supervisor, even if onExit subscribed too late.
          this.assertStarting(record);
          record.publicUrl = match[0];
          record.state = 'running';
          this.touch(record);
          return { ...record };
        }
        await new Promise((resolve) => setTimeout(resolve, this.urlPollMs));
      }
      throw new Error(`Timed out after ${this.urlTimeoutMs}ms waiting for the public tunnel URL.`);
    } catch (error) {
      this.failStartup(record, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /**
   * Best-effort duplicate guard (proposal 009): refuse when an EXTERNAL
   * cloudflared already serves this hostname via a `--config <file>` run —
   * parallel long-lived connections to one named tunnel are a known source
   * of intermittent origin_bad_gateway (502). Read-only: never signals or
   * kills anything; a scan failure proceeds (the in-state dupe check still
   * applies to tunnels this manager started).
   */
  private assertHostnameFree(hostname: string): void {
    if (this.platform === 'win32') return;
    let processes: Array<{ pid: number; args: string }>;
    try {
      processes = this.listProcessArgs();
    } catch {
      return;
    }
    const escaped = hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hostnamePattern = new RegExp(`hostname:\\s*${escaped}(?:\\s|$)`, 'i');
    for (const proc of processes) {
      if (!/cloudflared/.test(proc.args)) continue;
      const configMatch = /--config\s+(\S+)/.exec(proc.args);
      if (!configMatch || configMatch[1] === undefined) continue;
      let content: string;
      try {
        content = readFileSync(configMatch[1], 'utf8');
      } catch {
        continue; // unreadable config: nothing to match against
      }
      if (hostnamePattern.test(content)) {
        throw new Error(
          `cloudflared pid ${proc.pid} already serves hostname ${hostname} (config ${configMatch[1]}). ` +
            'Stop the duplicate first — parallel tunnel connections cause intermittent origin_bad_gateway (502).',
        );
      }
    }
  }

  /**
   * Start a NAMED tunnel: creates a Cloudflare tunnel + DNS record via the API
   * (hostname must sit under the linked zone domain), then runs cloudflared
   * with the tunnel token. publicUrl is https://<hostname> — stable across
   * restarts, unlike quick tunnels. Any failure rolls back created CF
   * resources best-effort.
   */
  async startNamed(input: {
    targetPort: number;
    hostname: string;
    actor?: string;
  }): Promise<TunnelRecord> {
    const { targetPort } = input;
    const hostname = input.hostname.trim().toLowerCase();
    if (!Number.isInteger(targetPort) || targetPort < 1024 || targetPort > 65535) {
      throw new Error(`Invalid target port: ${targetPort} (expected an integer in 1024-65535).`);
    }
    if (
      !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(hostname)
    ) {
      throw new Error(`Invalid hostname: ${input.hostname} (expected a DNS hostname like mcp1.example.com).`);
    }
    if (!this.cloudflare) {
      throw new Error('cloudflare_not_configured: link a Cloudflare account first (Settings → Cloudflare).');
    }
    const config = this.cloudflare.loadConfig();
    if (!config) {
      throw new Error('cloudflare_not_configured: link a Cloudflare account first (Settings → Cloudflare).');
    }
    const { accountId, zoneId, apiToken } = config;
    if (!hostname.endsWith(`.${config.domain}`) && hostname !== config.domain) {
      throw new Error(`Hostname must be under the linked domain ${config.domain}.`);
    }
    const dupe = this.tunnels.find(
      (tunnel) =>
        tunnel.hostname === hostname &&
        (this.processUnsettled(tunnel) || tunnel.cfTunnelId !== undefined || tunnel.dnsRecordId !== undefined),
    );
    if (dupe) {
      throw new Error(`Hostname ${hostname} is already exposed by tunnel ${dupe.id}.`);
    }
    this.assertHostnameFree(hostname);
    if (!this.spawnFn) {
      throw new Error('No process spawner is wired; tunnel start is unavailable.');
    }

    const timestamp = new Date(this.now()).toISOString();
    const record: TunnelRecord = {
      id: `tun_${randomUUID().slice(0, 8)}`,
      kind: 'named',
      targetPort,
      targetUrl: `http://127.0.0.1:${targetPort}`,
      hostname,
      zoneId,
      state: 'starting',
      createdBy: input.actor?.trim() || 'unknown',
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.tunnels.push(record);

    this.providerAccounts.set(record.id, accountId);
    this.provisioning.add(record.id);
    let client: CloudflareClient | undefined;
    try {
      client = this.cloudflare.makeClient(apiToken);
      const secret = randomBytes(32).toString('base64');
      const tunnel = await client.createTunnel(accountId, `ff-${hostname}`, secret);
      record.cfTunnelId = tunnel.id;
      this.assertStarting(record);
      await client.putTunnelIngress(accountId, tunnel.id, hostname, record.targetUrl);
      this.assertStarting(record);
      const dns = await client.createDnsRecord(zoneId, hostname, tunnel.id);
      record.dnsRecordId = dns.id;
      this.assertStarting(record);

      const command = `${this.binary} tunnel --no-autoupdate run --token ${JSON.stringify(tunnel.token)}`;
      const session = this.spawnFn(command, process.cwd());
      record.sessionId = session.sessionId;
      if (session.pid !== undefined) record.pid = session.pid;
      if (this.onExitFn) {
        this.onExitFn(session.sessionId, () => this.handleExit(record.id, session.sessionId));
      }

      const NAMED_UP = /Registered tunnel connection|connection .* registered/i;
      const deadline = this.now() + this.urlTimeoutMs;
      while (this.now() < deadline) {
        this.assertStarting(record);
        const output = record.sessionId && this.readFn ? this.readFn(record.sessionId) : '';
        if (NAMED_UP.test(output)) {
          this.assertStarting(record);
          record.publicUrl = `https://${hostname}`;
          record.state = 'running';
          this.touch(record);
          return { ...record };
        }
        await new Promise((resolve) => setTimeout(resolve, this.urlPollMs));
      }
      throw new Error(`Timed out after ${this.urlTimeoutMs}ms waiting for the named tunnel connection.`);
    } catch (error) {
      this.failStartup(record, error instanceof Error ? error.message : String(error));
      if (client && (record.dnsRecordId || record.cfTunnelId)) {
        await this.deleteKnownProviderResources(record, client, accountId);
      }
      throw error;
    } finally {
      this.provisioning.delete(record.id);
      if (record.state === 'stopping' && record.sessionId === undefined) {
        record.state = 'stopped';
        this.touch(record);
      }
    }
  }

  /**
   * Request supervisor stop and independently delete known provider resources.
   * Keep unresolved IDs for retry; API acknowledgment is not exposure proof.
   */
  async destroy(id: string): Promise<TunnelRecord> {
    const record = this.mutable(id);
    this.stop(id);
    if (record.kind !== 'named' || this.provisioning.has(id)) return { ...record };
    const previous = this.providerCleanupTasks.get(id);
    if (previous) {
      await previous;
      return { ...record };
    }
    if (record.dnsRecordId || record.cfTunnelId) {
      record.providerCleanup = 'pending';
      this.touch(record);
      const cleanup = async (): Promise<void> => {
        try {
          const config = this.cloudflare?.loadConfig();
          // A relinked account must not be allowed to retarget cleanup.
          if (!config || config.accountId !== this.providerAccounts.get(id) || !this.cloudflare) return;
          await this.deleteKnownProviderResources(record, this.cloudflare.makeClient(config.apiToken), config.accountId);
        } catch {
          // Leave providerCleanup pending for explicit retry.
        }
      };
      const task = cleanup();
      this.providerCleanupTasks.set(id, task);
      try {
        await task;
      } finally {
        this.providerCleanupTasks.delete(id);
      }
    }
    return { ...record };
  }

  stop(id: string): TunnelRecord {
    const record = this.mutable(id);
    if (record.state === 'stopped') return { ...record };
    if (record.sessionId !== undefined) {
      const sessionId = record.sessionId;
      record.state = 'stopping';
      record.lastError = 'TUNNEL_SUPERVISOR_STOP_UNVERIFIED';
      this.touch(record);
      // Fence first; a synchronous observed-exit callback can settle this request.
      try { this.stopFn?.(sessionId); } catch { /* retain uncertain identity */ }
      try {
        if (this.hasObservedExitFn?.(sessionId) === true) this.handleExit(id, sessionId);
      } catch { /* an unavailable observer is not exit evidence */ }
      return { ...record };
    }
    if (this.provisioning.has(id)) {
      record.state = 'stopping';
    } else {
      record.state = 'stopped';
    }
    this.touch(record);
    return { ...record };
  }

  /** Shutdown requests stop; it cannot attest descendant or external teardown. */
  stopAll(): void {
    for (const record of this.tunnels) {
      try { this.stop(record.id); } catch { /* the remaining tunnels still get their stop */ }
    }
  }

  private processUnsettled(record: TunnelRecord): boolean {
    return this.provisioning.has(record.id) || record.sessionId !== undefined || record.state === 'starting' ||
      record.state === 'running' || record.state === 'stopping';
  }

  private assertStarting(record: TunnelRecord): void {
    if (record.sessionId !== undefined && this.hasObservedExitFn?.(record.sessionId) === true) {
      this.handleExit(record.id, record.sessionId);
    }
    if (record.state === 'starting') return;
    throw new Error(record.state === 'failed' ? record.lastError ?? 'Tunnel process exited during startup.' : 'Tunnel startup stopped.');
  }

  private failStartup(record: TunnelRecord, diagnostic: string): void {
    if (record.sessionId !== undefined) this.stop(record.id);
    if (record.state !== 'stopping') record.state = 'failed';
    record.lastError = diagnostic;
    this.touch(record);
  }

  private async deleteKnownProviderResources(record: TunnelRecord, client: CloudflareClient, accountId: string): Promise<void> {
    record.providerCleanup = 'pending';
    this.touch(record);
    if (record.dnsRecordId && record.zoneId) {
      try {
        await client.deleteDnsRecord(record.zoneId, record.dnsRecordId);
        delete record.dnsRecordId;
      } catch { /* keep ID for retry */ }
    }
    if (record.cfTunnelId) {
      try {
        await client.deleteTunnel(accountId, record.cfTunnelId);
        delete record.cfTunnelId;
      } catch { /* keep ID for retry */ }
    }
    if (!record.dnsRecordId && !record.cfTunnelId) record.providerCleanup = 'acknowledged';
    this.touch(record);
  }

  /** Record the observed supervisor exit; this is NOT descendant/port proof. */
  private handleExit(id: string, sessionId: string): void {
    const record = this.tunnels.find((tunnel) => tunnel.id === id);
    if (!record || record.sessionId !== sessionId) return; // stale session
    if (record.state === 'stopping') {
      record.state = 'stopped';
      if (record.lastError === 'TUNNEL_SUPERVISOR_STOP_UNVERIFIED') delete record.lastError;
    } else {
      record.state = 'failed';
      record.lastError = 'Tunnel process exited unexpectedly.';
    }
    delete record.sessionId;
    delete record.pid;
    this.touch(record);
  }

  private mutable(id: string): TunnelRecord {
    const record = this.tunnels.find((tunnel) => tunnel.id === id);
    if (!record) throw new Error(`Unknown tunnel: ${id}`);
    return record;
  }

  private touch(record: TunnelRecord): void {
    record.updatedAt = new Date(this.now()).toISOString();
  }
}
