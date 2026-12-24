/**
 * Multi-provider public tunnel manager (ADR-0012 + Free Tunnel Hub).
 *
 * Exposes a local port through 9 free tunnel modes (`auto` smart failover,
 * `cloudflare` quick tunnel with 1-click binary auto-setup, `localhost-run`,
 * `pinggy` over HTTPS port 443, `serveo`, pure-Node `localtunnel` bridge,
 * `bore`, `tailscale` Funnel, and `ngrok`), plus named Cloudflare DNS tunnels
 * (API-managed and direct Zero Trust connector tokens).
 * Tunnels are spawned through ProcessManager (injected here), so Mission Control
 * process containment applies unchanged.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CloudflareClient } from '../cloudflare/api-client.js';
import {
  extractCloudflareConnectorToken,
  normalizePublicHostname,
  type CloudflareConfig,
} from '../cloudflare/config-store.js';
import {
  autoFailoverOrder,
  buildProviderLaunchSpec,
  defaultTunnelBinDir,
  ensureProviderBinary,
  listTunnelProvidersStatus,
  quoteShellArg,
  stripAnsi,
  type TunnelProviderId,
  type TunnelProviderStatus,
} from './tunnel-providers.js';
import {
  verifyTunnelReachability,
  type TunnelReachabilityResult,
  type VerifyTunnelReachabilityOptions,
} from './tunnel-reachability.js';
import {
  loadPersistedTunnels,
  savePersistedTunnels,
  type PersistedTunnelEntry,
} from './tunnel-store.js';

export type TunnelState = 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';

export type TunnelKind = 'quick' | 'named';

export interface TunnelRecord {
  id: string;
  kind: TunnelKind;
  provider?: TunnelProviderId;
  authSource?: 'api-token' | 'connector-token';
  dnsUpserted?: boolean;
  autoReconnect?: boolean;
  reachabilityWarning?: string;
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

export type CloudflareTunnelClient = Pick<
  CloudflareClient,
  | 'createTunnel'
  | 'putTunnelIngress'
  | 'createDnsRecord'
  | 'deleteDnsRecord'
  | 'deleteTunnel'
  | 'findTunnelByName'
  | 'getTunnelToken'
>;

export interface CloudflareHook {
  loadConfig: () => CloudflareConfig | null;
  makeClient: (apiToken: string) => CloudflareTunnelClient;
}

export interface TunnelManagerOptions {
  /** Optional workspace root to persist Named/Connector tunnels across restarts (.folderforge/tunnels.json). */
  projectRoot?: string;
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
  /** Enable real-host binary detection, auto-download, and multi-provider launch specs. */
  enableProviderRuntime?: boolean;
  /** Verify live DNS + HTTP reachability before marking a tunnel running (default: true when enableProviderRuntime is true unless FOLDERFORGE_SKIP_TUNNEL_REACHABILITY_ON_START=1). */
  verifyReachabilityOnStart?: boolean;
  /** Custom reachability verifier hook for deterministic tests. */
  verifyReachabilityFn?: (
    publicUrl: string,
    options?: VerifyTunnelReachabilityOptions,
  ) => Promise<TunnelReachabilityResult>;
  /** Override managed tunnel binary cache directory. */
  binDir?: string;
  /** Override path to compiled localtunnel-bridge script. */
  bridgeScriptPath?: string;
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

export interface TunnelStartInput {
  targetPort: number;
  actor?: string;
  provider?: TunnelProviderId;
  subdomain?: string;
  ngrokAuthtoken?: string;
}

const QUICK_TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const NAMED_UP = /Registered tunnel connection|connection .* registered/i;

function defaultBridgeScriptPath(): string {
  try {
    return fileURLToPath(new URL('./localtunnel-bridge.js', import.meta.url));
  } catch {
    return 'dist/tunnels/localtunnel-bridge.js';
  }
}

function summarizeExitOutput(rawOutput: string): string | undefined {
  const cleaned = stripAnsi(rawOutput).trim();
  if (!cleaned) return undefined;
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[+|=-]{5,}$/.test(line));
  // Ignore pure readiness lines so an exited readiness fixture still reports the standard message
  const errorLines = lines.filter(
    (line) =>
      !/trycloudflare\.com|Your quick Tunnel has been created|LOCALTUNNEL_URL=|Welcome to localhost\.run/i.test(line),
  );
  const candidate = errorLines[errorLines.length - 1];
  if (!candidate) return undefined;
  return candidate.length > 220 ? `${candidate.slice(0, 217)}...` : candidate;
}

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
  private readonly projectRoot: string | undefined;
  private readonly spawnFn: TunnelSpawner | undefined;
  private readonly stopFn: TunnelSessionStopper | undefined;
  private readonly readFn: TunnelLogReader | undefined;
  private readonly onExitFn: TunnelExitSubscribe | undefined;
  private readonly hasObservedExitFn: TunnelManagerOptions['hasObservedExit'];
  private readonly cloudflare: CloudflareHook | undefined;
  private readonly binary: string;
  private readonly enableProviderRuntime: boolean;
  private readonly verifyReachabilityOnStart: boolean;
  private readonly verifyReachabilityFn: (
    publicUrl: string,
    options?: VerifyTunnelReachabilityOptions,
  ) => Promise<TunnelReachabilityResult>;
  private readonly binDir: string;
  private readonly bridgeScriptPath: string;
  private readonly listProcessArgs: () => Array<{ pid: number; args: string }>;
  private readonly platform: NodeJS.Platform;
  private readonly urlTimeoutMs: number;
  private readonly urlPollMs: number;
  private readonly now: () => number;
  private tunnels: TunnelRecord[] = [];
  private readonly providerAccounts = new Map<string, string>();
  private readonly tunnelTokens = new Map<string, string>();
  private readonly provisioning = new Set<string>();
  private readonly providerCleanupTasks = new Map<string, Promise<void>>();

  constructor(options: TunnelManagerOptions = {}) {
    this.projectRoot = options.projectRoot;
    this.spawnFn = options.spawn;
    this.stopFn = options.stopSession;
    this.readFn = options.readSession;
    this.onExitFn = options.onExit;
    this.hasObservedExitFn = options.hasObservedExit;
    this.cloudflare = options.cloudflare;
    this.binary = options.binary ?? 'cloudflared';
    this.enableProviderRuntime = options.enableProviderRuntime === true;
    this.verifyReachabilityOnStart =
      options.verifyReachabilityOnStart ??
      (this.enableProviderRuntime && process.env['FOLDERFORGE_SKIP_TUNNEL_REACHABILITY_ON_START'] !== '1');
    this.verifyReachabilityFn = options.verifyReachabilityFn ?? verifyTunnelReachability;
    this.platform = options.platform ?? process.platform;
    this.binDir = options.binDir ?? defaultTunnelBinDir(this.platform);
    this.bridgeScriptPath = options.bridgeScriptPath ?? defaultBridgeScriptPath();
    this.listProcessArgs = options.listProcessArgs ?? defaultListProcessArgs;
    this.urlTimeoutMs = options.urlTimeoutMs ?? 15_000;
    this.urlPollMs = options.urlPollMs ?? 250;
    this.now = options.now ?? (() => Date.now());
    this.hydratePersistedTunnels();
  }

  private hydratePersistedTunnels(): void {
    if (!this.projectRoot) return;
    const saved = loadPersistedTunnels(this.projectRoot);
    if (saved.length === 0) return;
    const cfAccountId = this.cloudflare?.loadConfig()?.accountId;
    for (const entry of saved) {
      if (this.tunnels.some((t) => t.id === entry.id)) continue;
      const hydrated: TunnelRecord = {
        id: entry.id,
        kind: 'named',
        provider: entry.provider,
        authSource: entry.authSource,
        targetPort: entry.targetPort,
        targetUrl: entry.targetUrl,
        ...(entry.hostname !== undefined ? { hostname: entry.hostname } : {}),
        ...(entry.publicUrl !== undefined ? { publicUrl: entry.publicUrl } : {}),
        ...(entry.zoneId !== undefined ? { zoneId: entry.zoneId } : {}),
        ...(entry.cfTunnelId !== undefined ? { cfTunnelId: entry.cfTunnelId } : {}),
        ...(entry.dnsRecordId !== undefined ? { dnsRecordId: entry.dnsRecordId } : {}),
        ...(entry.dnsUpserted === true ? { dnsUpserted: true } : {}),
        ...(entry.providerCleanup !== undefined ? { providerCleanup: entry.providerCleanup } : {}),
        autoReconnect: entry.autoReconnect ?? true,
        state: 'stopped',
        createdBy: entry.createdBy,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      };
      this.tunnels.push(hydrated);
      if (cfAccountId && entry.authSource === 'api-token') {
        this.providerAccounts.set(entry.id, cfAccountId);
      }
    }
  }

  private persistStore(): void {
    if (!this.projectRoot) return;
    try {
      const entries: PersistedTunnelEntry[] = this.tunnels
        .filter((t) => t.kind === 'named' && t.providerCleanup !== 'acknowledged')
        .map((t) => ({
          id: t.id,
          kind: 'named' as const,
          provider: t.provider ?? 'cloudflare',
          authSource: t.authSource ?? 'api-token',
          targetPort: t.targetPort,
          targetUrl: t.targetUrl,
          ...(t.hostname !== undefined ? { hostname: t.hostname } : {}),
          ...(t.publicUrl !== undefined ? { publicUrl: t.publicUrl } : {}),
          ...(t.zoneId !== undefined ? { zoneId: t.zoneId } : {}),
          ...(t.cfTunnelId !== undefined ? { cfTunnelId: t.cfTunnelId } : {}),
          ...(t.dnsRecordId !== undefined ? { dnsRecordId: t.dnsRecordId } : {}),
          ...(t.dnsUpserted === true ? { dnsUpserted: true } : {}),
          ...(t.providerCleanup !== undefined ? { providerCleanup: t.providerCleanup } : {}),
          autoReconnect: t.autoReconnect ?? true,
          createdBy: t.createdBy,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
        }));
      savePersistedTunnels(this.projectRoot, entries);
    } catch {
      // Best-effort persistence: read-only sandboxes or transient fs errors must not disrupt runtime
    }
  }

  list(): TunnelRecord[] {
    return this.tunnels.map((tunnel) => ({ ...tunnel }));
  }

  get(id: string): TunnelRecord {
    return { ...this.mutable(id) };
  }

  providers(): TunnelProviderStatus[] {
    return listTunnelProvidersStatus(this.binDir);
  }

  async verifyUrl(
    publicUrl: string,
    options?: VerifyTunnelReachabilityOptions,
  ): Promise<TunnelReachabilityResult> {
    return this.verifyReachabilityFn(publicUrl, options);
  }

  async verify(
    id: string,
    options?: VerifyTunnelReachabilityOptions,
  ): Promise<TunnelReachabilityResult> {
    const record = this.mutable(id);
    if (!record.publicUrl) {
      return {
        reachable: false,
        checkedUrl: '',
        hostname: '',
        latencyMs: 0,
        reason: 'INVALID_URL',
        messageVi: `Tunnel ${id} chưa có địa chỉ Public URL (state: ${record.state}).`,
        messageEn: `Tunnel ${id} does not have a public URL yet (state: ${record.state}).`,
      };
    }
    return this.verifyReachabilityFn(
      record.publicUrl,
      record.kind === 'named'
        ? { preferDohFirst: true, allowDohEdgeFallback: true, ...options }
        : options,
    );
  }

  async installProvider(provider: 'cloudflare' | 'bore'): Promise<{ provider: 'cloudflare' | 'bore'; binaryPath: string }> {
    const binaryPath = await ensureProviderBinary(provider, this.binDir);
    return { provider, binaryPath };
  }

  /**
   * Dismiss a settled tunnel record once its supervisor process has exited
   * and no external Cloudflare DNS/tunnel cleanup remains pending.
   */
  dismiss(id: string): { dismissed: string } {
    const record = this.mutable(id);
    if (this.processUnsettled(record)) {
      throw new Error(`Tunnel ${id} is still active or stopping; stop it and wait for process exit first.`);
    }
    if (record.cfTunnelId || record.dnsRecordId || record.providerCleanup === 'pending') {
      throw new Error(`Tunnel ${id} still has unverified Cloudflare DNS/tunnel resources; run provider cleanup first.`);
    }
    this.tunnels = this.tunnels.filter((item) => item.id !== id);
    this.tunnelTokens.delete(id);
    this.persistStore();
    return { dismissed: id };
  }

  /**
   * Start a public tunnel for a local port using any supported free provider
   * (or 'auto' smart multi-provider failover).
   */
  async start(input: TunnelStartInput): Promise<TunnelRecord> {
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

    const requestedProvider: TunnelProviderId = input.provider ?? 'cloudflare';
    if (requestedProvider === 'auto') {
      const candidates = autoFailoverOrder();
      const errors: string[] = [];
      let lastFailedRecordId: string | undefined;
      for (const candidate of candidates) {
        if (lastFailedRecordId) {
          const prev = this.tunnels.find((t) => t.id === lastFailedRecordId);
          if (prev && !this.processUnsettled(prev) && !prev.publicUrl) {
            this.tunnels = this.tunnels.filter((t) => t.id !== lastFailedRecordId);
          }
          lastFailedRecordId = undefined;
        }
        try {
          return await this.startSingleProvider({
            ...input,
            provider: candidate,
            timeoutOverrideMs: Math.min(this.urlTimeoutMs, 10_000),
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          errors.push(`${candidate}: ${msg}`);
          const latest = this.tunnels[this.tunnels.length - 1];
          if (latest && latest.targetPort === targetPort && latest.state !== 'running') {
            if (this.processUnsettled(latest)) {
              const settleStepMs = Math.max(5, Math.min(this.urlPollMs, 50));
              const settleAttempts = Math.ceil(2_000 / settleStepMs);
              for (let i = 0; i < settleAttempts && this.processUnsettled(latest); i += 1) {
                if (latest.sessionId !== undefined && this.hasObservedExitFn?.(latest.sessionId) === true) {
                  this.handleExit(latest.id, latest.sessionId);
                  break;
                }
                await new Promise((resolve) => setTimeout(resolve, settleStepMs));
              }
            }
            if (this.processUnsettled(latest)) {
              // Cannot try next provider while previous supervisor still holds unsettled process
              break;
            }
            lastFailedRecordId = latest.id;
          }
        }
      }
      const summary = `Auto-tunnel tried ${errors.length} free provider(s) and none succeeded — ${errors.join(' | ')}`;
      if (lastFailedRecordId) {
        const lastRec = this.tunnels.find((t) => t.id === lastFailedRecordId);
        if (lastRec) {
          lastRec.lastError = summary;
          this.touch(lastRec);
        }
      }
      throw new Error(summary);
    }

    return this.startSingleProvider({ ...input, provider: requestedProvider });
  }

  private async startSingleProvider(
    input: TunnelStartInput & { provider: Exclude<TunnelProviderId, 'auto'>; timeoutOverrideMs?: number },
  ): Promise<TunnelRecord> {
    const { targetPort, provider } = input;
    const timestamp = new Date(this.now()).toISOString();
    const record: TunnelRecord = {
      id: `tun_${randomUUID().slice(0, 8)}`,
      kind: 'quick',
      provider,
      targetPort,
      targetUrl: `http://127.0.0.1:${targetPort}`,
      state: 'starting',
      createdBy: input.actor?.trim() || 'unknown',
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.tunnels.push(record);

    try {
      let command: string;
      let extractUrl: (rawOutput: string) => string | undefined;

      if (!this.enableProviderRuntime && provider === 'cloudflare') {
        command = `${this.binary} tunnel --url ${JSON.stringify(record.targetUrl)} --no-autoupdate`;
        extractUrl = (rawOutput: string) => QUICK_TUNNEL_URL.exec(stripAnsi(rawOutput))?.[0];
      } else {
        let resolvedBinary: string | undefined;
        if (this.enableProviderRuntime && (provider === 'cloudflare' || provider === 'bore')) {
          resolvedBinary =
            provider === 'cloudflare' && this.binary !== 'cloudflared'
              ? this.binary
              : await ensureProviderBinary(provider, this.binDir);
        }
        const spec = buildProviderLaunchSpec({
          provider,
          port: targetPort,
          binDir: this.binDir,
          bridgeScriptPath: this.bridgeScriptPath,
          platform: this.platform,
          ...(resolvedBinary !== undefined ? { binaryPath: resolvedBinary } : {}),
          ...(input.subdomain !== undefined ? { subdomain: input.subdomain } : {}),
          ...(input.ngrokAuthtoken !== undefined ? { ngrokAuthtoken: input.ngrokAuthtoken } : {}),
        });
        command = spec.commandLine;
        extractUrl = spec.extractUrl;
      }

      const session = this.spawnFn!(command, process.cwd());
      record.sessionId = session.sessionId;
      if (session.pid !== undefined) record.pid = session.pid;
      if (this.onExitFn) {
        this.onExitFn(session.sessionId, () => this.handleExit(record.id, session.sessionId));
      }

      const waitBudget = input.timeoutOverrideMs ?? this.urlTimeoutMs;
      const deadline = this.now() + waitBudget;
      let accumulated = '';
      while (this.now() < deadline) {
        this.assertStarting(record);
        const chunk = record.sessionId && this.readFn ? this.readFn(record.sessionId) : '';
        if (chunk) {
          accumulated = chunk.length >= accumulated.length && chunk.includes(accumulated.slice(0, 32))
            ? chunk
            : (accumulated + '\n' + chunk).slice(-64_000);
        }
        const foundUrl = extractUrl(accumulated || chunk);
        if (foundUrl) {
          this.assertStarting(record);
          const normalizedUrl = foundUrl.replace(/\/+$/, '');
          if (this.verifyReachabilityOnStart) {
            if (provider === 'cloudflare' && !/registered tunnel connection/i.test(accumulated)) {
              const edgeDeadline = Math.min(deadline, this.now() + 3_500);
              while (this.now() < edgeDeadline && !/registered tunnel connection/i.test(accumulated)) {
                this.assertStarting(record);
                await new Promise((resolve) => setTimeout(resolve, Math.min(this.urlPollMs, 150)));
                const nextChunk = record.sessionId && this.readFn ? this.readFn(record.sessionId) : '';
                if (nextChunk) {
                  accumulated = nextChunk.length >= accumulated.length && nextChunk.includes(accumulated.slice(0, 32))
                    ? nextChunk
                    : (accumulated + '\n' + nextChunk).slice(-64_000);
                }
              }
            }
            const check = await this.verifyReachabilityFn(normalizedUrl, {
              retries: provider === 'cloudflare' ? 5 : 3,
              retryDelayMs: 900,
              timeoutMs: 3_500,
            });
            this.assertStarting(record);
            if (!check.reachable && check.reason !== 'ORIGIN_UNREACHABLE') {
              throw new Error(check.messageVi);
            }
          }
          record.publicUrl = normalizedUrl;
          record.state = 'running';
          this.touch(record);
          return { ...record };
        }
        await new Promise((resolve) => setTimeout(resolve, this.urlPollMs));
      }
      throw new Error(`Timed out after ${waitBudget}ms waiting for the ${provider} public tunnel URL.`);
    } catch (error) {
      this.failStartup(record, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /**
   * Best-effort duplicate guard (proposal 009): refuse when an EXTERNAL
   * cloudflared already serves this hostname via a `--config <file>` run.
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
        continue;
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
   * with the tunnel token.
   */
  async startNamed(input: {
    targetPort: number;
    hostname: string;
    actor?: string;
    reuseExisting?: boolean;
  }): Promise<TunnelRecord> {
    const { targetPort } = input;
    if (!Number.isInteger(targetPort) || targetPort < 1024 || targetPort > 65535) {
      throw new Error(`Invalid target port: ${targetPort} (expected an integer in 1024-65535).`);
    }
    const hostname = normalizePublicHostname(input.hostname);
    if (!hostname) {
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
    if (input.reuseExisting === true) {
      const reusable = this.tunnels.find(
        (tunnel) =>
          tunnel.hostname === hostname &&
          tunnel.kind === 'named' &&
          tunnel.authSource !== 'connector-token' &&
          !this.provisioning.has(tunnel.id),
      );
      if (reusable) {
        return this.resume(reusable.id, {
          targetPort,
          ...(input.actor !== undefined ? { actor: input.actor } : {}),
        });
      }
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
      provider: 'cloudflare',
      authSource: 'api-token',
      autoReconnect: true,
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
    let client: CloudflareTunnelClient | undefined;
    try {
      const cfBin =
        this.enableProviderRuntime && this.binary === 'cloudflared'
          ? quoteShellArg(await ensureProviderBinary('cloudflare', this.binDir), this.platform)
          : this.binary;
      client = this.cloudflare.makeClient(apiToken);
      const secret = randomBytes(32).toString('base64');
      const tunnel = await client.createTunnel(accountId, `ff-${hostname}`, secret);
      record.cfTunnelId = tunnel.id;
      this.tunnelTokens.set(record.id, tunnel.token);
      this.assertStarting(record);
      await client.putTunnelIngress(accountId, tunnel.id, hostname, record.targetUrl);
      this.assertStarting(record);
      const dns = await client.createDnsRecord(zoneId, hostname, tunnel.id);
      record.dnsRecordId = dns.id;
      if (dns.upserted === true) {
        record.dnsUpserted = true;
      }
      this.assertStarting(record);

      const protocolArg = this.enableProviderRuntime ? '--protocol http2 ' : '';
      const command = `${cfBin} tunnel ${protocolArg}--no-autoupdate run --token ${JSON.stringify(tunnel.token)}`;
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
        if (NAMED_UP.test(output)) {
          this.assertStarting(record);
          const publicUrl = `https://${hostname}`;
          if (this.verifyReachabilityOnStart) {
            const check = await this.verifyReachabilityFn(publicUrl, {
              preferDohFirst: true,
              allowDohEdgeFallback: true,
              retries: 5,
              retryDelayMs: 900,
              timeoutMs: 3_500,
            });
            this.assertStarting(record);
            if (!check.reachable && check.reason !== 'ORIGIN_UNREACHABLE') {
              record.reachabilityWarning = check.messageVi;
            } else if (check.localDnsPending === true) {
              record.reachabilityWarning = check.messageVi;
            }
          }
          record.publicUrl = publicUrl;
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
   * Resume a stopped/failed tunnel in 1 click (or retarget an existing Named Tunnel
   * to a new local port without deleting and recreating its Cloudflare DNS CNAME).
   */
  async resume(
    id: string,
    options?: { targetPort?: number; actor?: string; connectorToken?: string },
  ): Promise<TunnelRecord> {
    const inflightCleanup = this.providerCleanupTasks.get(id);
    if (inflightCleanup) {
      await inflightCleanup;
    }
    const record = this.mutable(id);
    if (this.provisioning.has(id)) {
      throw new Error(`Tunnel ${id} is currently provisioning; wait a moment and retry.`);
    }
    const nextPort = options?.targetPort ?? record.targetPort;
    if (!Number.isInteger(nextPort) || nextPort < 1024 || nextPort > 65535) {
      throw new Error(`Invalid target port: ${nextPort} (expected an integer in 1024-65535).`);
    }

    if (record.state === 'running' && nextPort === record.targetPort && !this.hasObservedExitFn?.(record.sessionId ?? '')) {
      return { ...record };
    }

    if (this.processUnsettled(record)) {
      this.stop(id);
      const settleStepMs = Math.max(5, Math.min(this.urlPollMs, 50));
      const settleAttempts = Math.ceil(2_000 / settleStepMs);
      for (let i = 0; i < settleAttempts && this.processUnsettled(record); i += 1) {
        if (record.sessionId !== undefined && this.hasObservedExitFn?.(record.sessionId) === true) {
          this.handleExit(record.id, record.sessionId);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, settleStepMs));
      }
      if (this.processUnsettled(record)) {
        throw new Error(`Tunnel ${id} is still stopping; wait a second and click Start again.`);
      }
    }

    const otherOnPort = this.tunnels.find(
      (t) => t.id !== id && t.targetPort === nextPort && this.processUnsettled(t),
    );
    if (otherOnPort) {
      throw new Error(`Port ${nextPort} is already exposed by tunnel ${otherOnPort.id}.`);
    }

    if (record.kind === 'quick') {
      const quickProvider = record.provider;
      this.dismiss(id);
      return this.start({
        targetPort: nextPort,
        ...(quickProvider !== undefined ? { provider: quickProvider } : {}),
        ...(options?.actor !== undefined ? { actor: options.actor } : { actor: record.createdBy }),
      });
    }

    if (!this.spawnFn) {
      throw new Error('No process spawner is wired; tunnel start is unavailable.');
    }

    record.targetPort = nextPort;
    record.targetUrl = `http://127.0.0.1:${nextPort}`;
    delete record.lastError;
    delete record.reachabilityWarning;

    if (record.authSource === 'connector-token') {
      let token = this.tunnelTokens.get(record.id);
      if (options?.connectorToken) {
        const extracted = extractCloudflareConnectorToken(options.connectorToken);
        if (extracted) {
          token = extracted.token;
          this.tunnelTokens.set(record.id, token);
        }
      }
      if (!token) {
        throw new Error(
          'connector_token_missing: Phiên Connector chưa lưu token trong bộ nhớ — hãy bấm Chạy Connector ở khung phía trên để khởi động lại.',
        );
      }
      record.state = 'starting';
      this.touch(record);
      this.provisioning.add(record.id);
      try {
        const cfBin =
          this.enableProviderRuntime && this.binary === 'cloudflared'
            ? quoteShellArg(await ensureProviderBinary('cloudflare', this.binDir), this.platform)
            : this.binary;
        this.assertStarting(record);
        const command = `${cfBin} tunnel --protocol http2 --no-autoupdate run --token ${JSON.stringify(token)}`;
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
          if (NAMED_UP.test(output)) {
            this.assertStarting(record);
            if (record.hostname !== undefined) {
              const publicUrl = `https://${record.hostname}`;
              if (this.verifyReachabilityOnStart) {
                const check = await this.verifyReachabilityFn(publicUrl, {
                  preferDohFirst: true,
                  allowDohEdgeFallback: true,
                  retries: 4,
                  retryDelayMs: 800,
                  timeoutMs: 3_500,
                });
                this.assertStarting(record);
                if (!check.reachable && check.reason !== 'ORIGIN_UNREACHABLE') {
                  record.reachabilityWarning = check.messageVi;
                } else if (check.localDnsPending === true) {
                  record.reachabilityWarning = check.messageVi;
                }
              }
              record.publicUrl = publicUrl;
            }
            record.state = 'running';
            this.touch(record);
            return { ...record };
          }
          await new Promise((resolve) => setTimeout(resolve, this.urlPollMs));
        }
        throw new Error(`Timed out after ${this.urlTimeoutMs}ms waiting for the connector tunnel connection.`);
      } catch (error) {
        this.failStartup(record, error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        this.provisioning.delete(record.id);
        if ((record.state as TunnelState) === 'stopping' && record.sessionId === undefined) {
          record.state = 'stopped';
          this.touch(record);
        }
      }
    }

    // API-managed Named Cloudflare Tunnel
    if (!this.cloudflare) {
      throw new Error('cloudflare_not_configured: link a Cloudflare account first (Settings → Cloudflare).');
    }
    const config = this.cloudflare.loadConfig();
    if (!config) {
      throw new Error('cloudflare_not_configured: link a Cloudflare account first (Settings → Cloudflare).');
    }
    const hostname = record.hostname;
    if (!hostname) {
      throw new Error(`Tunnel ${id} has no hostname configured.`);
    }
    this.assertHostnameFree(hostname);

    const accountId = this.providerAccounts.get(record.id) ?? config.accountId;
    const zoneId = record.zoneId ?? config.zoneId;
    this.providerAccounts.set(record.id, accountId);
    record.zoneId = zoneId;
    delete record.providerCleanup;
    record.state = 'starting';
    this.touch(record);
    this.provisioning.add(record.id);

    try {
      const cfBin =
        this.enableProviderRuntime && this.binary === 'cloudflared'
          ? quoteShellArg(await ensureProviderBinary('cloudflare', this.binDir), this.platform)
          : this.binary;
      const client = this.cloudflare.makeClient(config.apiToken);

      let tunnelId = record.cfTunnelId;
      let token = this.tunnelTokens.get(record.id);

      if (tunnelId && !token && client.getTunnelToken) {
        try {
          token = await client.getTunnelToken(accountId, tunnelId);
        } catch {
          tunnelId = undefined;
        }
      }

      if (tunnelId && token) {
        try {
          await client.putTunnelIngress(accountId, tunnelId, hostname, record.targetUrl);
        } catch {
          tunnelId = undefined;
          token = undefined;
        }
      }

      if (!tunnelId || !token) {
        const secret = randomBytes(32).toString('base64');
        const created = await client.createTunnel(accountId, `ff-${hostname}`, secret);
        tunnelId = created.id;
        token = created.token;
        record.cfTunnelId = tunnelId;
        this.assertStarting(record);
        await client.putTunnelIngress(accountId, tunnelId, hostname, record.targetUrl);
      }

      record.cfTunnelId = tunnelId;
      this.tunnelTokens.set(record.id, token);
      this.assertStarting(record);

      const dns = await client.createDnsRecord(zoneId, hostname, tunnelId);
      record.dnsRecordId = dns.id;
      if (dns.upserted === true) {
        record.dnsUpserted = true;
      }
      this.assertStarting(record);

      const protocolArg = this.enableProviderRuntime ? '--protocol http2 ' : '';
      const command = `${cfBin} tunnel ${protocolArg}--no-autoupdate run --token ${JSON.stringify(token)}`;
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
        if (NAMED_UP.test(output)) {
          this.assertStarting(record);
          const publicUrl = `https://${hostname}`;
          if (this.verifyReachabilityOnStart) {
            const check = await this.verifyReachabilityFn(publicUrl, {
              preferDohFirst: true,
              allowDohEdgeFallback: true,
              retries: 5,
              retryDelayMs: 900,
              timeoutMs: 3_500,
            });
            this.assertStarting(record);
            if (!check.reachable && check.reason !== 'ORIGIN_UNREACHABLE') {
              record.reachabilityWarning = check.messageVi;
            } else if (check.localDnsPending === true) {
              record.reachabilityWarning = check.messageVi;
            }
          }
          record.publicUrl = publicUrl;
          record.state = 'running';
          this.touch(record);
          return { ...record };
        }
        await new Promise((resolve) => setTimeout(resolve, this.urlPollMs));
      }
      throw new Error(`Timed out after ${this.urlTimeoutMs}ms waiting for the named tunnel connection.`);
    } catch (error) {
      this.failStartup(record, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.provisioning.delete(record.id);
      if ((record.state as TunnelState) === 'stopping' && record.sessionId === undefined) {
        record.state = 'stopped';
        this.touch(record);
      }
    }
  }

  /**
   * Start a direct Zero Trust connector tunnel using a pasted `eyJ...` token
   * (or `cloudflared service install eyJ...` command) without requiring a
   * Cloudflare API token or deleting user-managed Zero Trust resources on stop.
   */
  async startConnector(input: {
    targetPort: number;
    connectorToken: string;
    hostname?: string;
    actor?: string;
  }): Promise<TunnelRecord> {
    const { targetPort } = input;
    if (!Number.isInteger(targetPort) || targetPort < 1024 || targetPort > 65535) {
      throw new Error(`Invalid target port: ${targetPort} (expected an integer in 1024-65535).`);
    }
    const extracted = extractCloudflareConnectorToken(input.connectorToken);
    if (!extracted) {
      throw new Error(
        'invalid_connector_token: Không tìm thấy mã Cloudflare Tunnel Connector Token (bắt đầu bằng eyJ...). Hãy dán câu lệnh cloudflared service install eyJh... hoặc chuỗi token.',
      );
    }

    let normalizedHostname: string | undefined;
    if (input.hostname !== undefined && input.hostname.trim().length > 0) {
      const parsed = normalizePublicHostname(input.hostname);
      if (!parsed) {
        throw new Error(
          `Invalid hostname: ${input.hostname} (expected a DNS hostname like mcp.yourdomain.com).`,
        );
      }
      normalizedHostname = parsed;
    }

    const existingPort = this.tunnels.find(
      (t) => t.targetPort === targetPort && this.processUnsettled(t),
    );
    if (existingPort) {
      throw new Error(`Port ${targetPort} is already exposed by tunnel ${existingPort.id}.`);
    }
    if (normalizedHostname !== undefined) {
      const existingHost = this.tunnels.find(
        (t) => t.hostname === normalizedHostname && this.processUnsettled(t),
      );
      if (existingHost) {
        throw new Error(`Hostname ${normalizedHostname} is already exposed by tunnel ${existingHost.id}.`);
      }
      this.assertHostnameFree(normalizedHostname);
    }
    if (!this.spawnFn) {
      throw new Error('No process spawner is wired; tunnel start is unavailable.');
    }

    const timestamp = new Date(this.now()).toISOString();
    const record: TunnelRecord = {
      id: `tun_${randomUUID().slice(0, 8)}`,
      kind: 'named',
      provider: 'cloudflare',
      authSource: 'connector-token',
      autoReconnect: true,
      targetPort,
      targetUrl: `http://127.0.0.1:${targetPort}`,
      ...(normalizedHostname !== undefined ? { hostname: normalizedHostname } : {}),
      state: 'starting',
      createdBy: input.actor?.trim() || 'unknown',
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.tunnels.push(record);
    this.tunnelTokens.set(record.id, extracted.token);
    this.provisioning.add(record.id);

    try {
      const cfBin =
        this.enableProviderRuntime && this.binary === 'cloudflared'
          ? quoteShellArg(await ensureProviderBinary('cloudflare', this.binDir), this.platform)
          : this.binary;
      this.assertStarting(record);

      const command = `${cfBin} tunnel --protocol http2 --no-autoupdate run --token ${JSON.stringify(extracted.token)}`;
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
        if (NAMED_UP.test(output)) {
          this.assertStarting(record);
          const effectiveHostname = record.hostname ?? normalizedHostname;
          if (effectiveHostname !== undefined) {
            const publicUrl = `https://${effectiveHostname}`;
            if (this.verifyReachabilityOnStart) {
              const check = await this.verifyReachabilityFn(publicUrl, {
                preferDohFirst: true,
                allowDohEdgeFallback: true,
                retries: 4,
                retryDelayMs: 800,
                timeoutMs: 3_500,
              });
              this.assertStarting(record);
              if (!check.reachable && check.reason !== 'ORIGIN_UNREACHABLE') {
                record.reachabilityWarning = check.messageVi;
              } else if (check.localDnsPending === true) {
                record.reachabilityWarning = check.messageVi;
              }
            }
            record.publicUrl = publicUrl;
          }
          record.state = 'running';
          this.touch(record);
          return { ...record };
        }
        await new Promise((resolve) => setTimeout(resolve, this.urlPollMs));
      }
      throw new Error(`Timed out after ${this.urlTimeoutMs}ms waiting for the connector tunnel connection.`);
    } catch (error) {
      this.failStartup(record, error instanceof Error ? error.message : String(error));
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
   * Toggle whether a Named or Connector tunnel automatically resumes on host/control-plane startup.
   */
  setAutoReconnect(id: string, autoReconnect: boolean): TunnelRecord {
    const record = this.mutable(id);
    if (record.kind !== 'named') {
      throw new Error(`Tunnel ${id} is a quick tunnel; auto-reconnect applies only to named/connector tunnels.`);
    }
    record.autoReconnect = autoReconnect;
    this.touch(record);
    return { ...record };
  }

  /**
   * Best-effort auto-resume of persisted Named/Connector tunnels marked `autoReconnect: true`.
   */
  async autoStartSavedTunnels(options?: {
    connectorToken?: string;
    actor?: string;
  }): Promise<{ attempted: number; started: number; errors: Array<{ id: string; error: string }> }> {
    const candidates = this.tunnels.filter(
      (t) =>
        t.kind === 'named' &&
        t.autoReconnect !== false &&
        t.state === 'stopped' &&
        t.providerCleanup !== 'acknowledged',
    );
    let started = 0;
    const errors: Array<{ id: string; error: string }> = [];
    for (const candidate of candidates) {
      try {
        await this.resume(candidate.id, {
          ...(options?.actor !== undefined ? { actor: options.actor } : {}),
          ...(candidate.authSource === 'connector-token' && options?.connectorToken !== undefined
            ? { connectorToken: options.connectorToken }
            : {}),
        });
        started += 1;
      } catch (error) {
        errors.push({
          id: candidate.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { attempted: candidates.length, started, errors };
  }

  /**
   * Set or update the public hostname associated with a Zero Trust connector-token tunnel.
   */
  setConnectorHostname(id: string, rawHostname: string): TunnelRecord {
    const normalized = normalizePublicHostname(rawHostname);
    if (!normalized) {
      throw new Error(`Invalid hostname: ${rawHostname} (expected a DNS hostname like mcp.yourdomain.com).`);
    }
    const record = this.mutable(id);
    if (record.authSource !== 'connector-token') {
      throw new Error(`Tunnel ${id} is not a connector-token tunnel; hostname can only be updated on connector tunnels.`);
    }
    const dupe = this.tunnels.find(
      (t) => t.id !== id && t.hostname === normalized && this.processUnsettled(t),
    );
    if (dupe) {
      throw new Error(`Hostname ${normalized} is already exposed by tunnel ${dupe.id}.`);
    }
    record.hostname = normalized;
    record.publicUrl = `https://${normalized}`;
    this.touch(record);
    return { ...record };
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

  private async deleteKnownProviderResources(record: TunnelRecord, client: CloudflareTunnelClient, accountId: string): Promise<void> {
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
    if (!record.dnsRecordId && !record.cfTunnelId) {
      record.providerCleanup = 'acknowledged';
      this.tunnelTokens.delete(record.id);
    }
    this.touch(record);
  }

  /** Record the observed supervisor exit; include buffered diagnostic hint when available. */
  private handleExit(id: string, sessionId: string): void {
    const record = this.tunnels.find((tunnel) => tunnel.id === id);
    if (!record || record.sessionId !== sessionId) return; // stale session
    if (record.state === 'stopping') {
      record.state = 'stopped';
      if (record.lastError === 'TUNNEL_SUPERVISOR_STOP_UNVERIFIED') delete record.lastError;
    } else {
      let detail: string | undefined;
      try {
        detail = this.readFn ? summarizeExitOutput(this.readFn(sessionId)) : undefined;
      } catch {
        detail = undefined;
      }
      record.state = 'failed';
      record.lastError = detail
        ? `Tunnel process exited unexpectedly: ${detail}`
        : 'Tunnel process exited unexpectedly.';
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
    this.persistStore();
  }
}
